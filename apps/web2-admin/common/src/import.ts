/**
 * Uploading a video: the opposite of an export. A user uploads a video file into the buffer on the server, and the API
 * cuts it into the segments a recording is made of, writes them to Swarm under an archive stamp, and gives the stream
 * its recording, which viewers then play as they play any recorded stream. `docs/architecture/vod-upload.md` is the
 * design.
 *
 * The job is an import. One import exists at a time for the whole admin, and it shares the one place a job has with
 * the export and the archive. It also shares the export's buffer: starting an import deletes the kept export file.
 * Every signed-in user sees it and can act on it.
 */

import { DEFAULT_QUALITY_LADDER, type QualityRung } from '@streaming-monorepo/contracts';

import type { StreamInput, StreamStatus } from './api.js';

// --- upload streams ----------------------------------------------------------

/** POST an {@link UploadStreamInput}: creates an upload stream, answered 201 with the `Stream`, whose `upload` is true. */
export const UPLOAD_STREAMS_PATH = '/api/streams/upload';

/**
 * What an upload stream is created from: what any stream is, without a stage and a media type. An upload stream is a
 * stream of its own that holds an uploaded video in place of a broadcast. Its media type is `video`. It has no
 * stage and shows no encoder details, it is never live, and its owner on Swarm is the brand key's address.
 * `scheduledStartTime` is the video's date: what the catalogue entry carries, and the instant its first segment is
 * dated at.
 */
export type UploadStreamInput = Omit<StreamInput, 'stageId' | 'mediaType'>;

/** The `error` code of the 409 an upload stream answers an action it never takes with. */
export const UPLOAD_STREAM_ERROR = 'upload_stream';

/**
 * What an upload stream refuses, each with 409 {@link UPLOAD_STREAM_ERROR}:
 * - `stage`: taking a stage, in an edit. No stage broadcasts it.
 * - `key`: Rotate key and Finish. No encoder connects to it.
 * - `publish`: publish and republish while it holds no recording. Once an import has finished, it is published as any
 *   recorded stream is.
 */
export type UploadStreamAction = 'stage' | 'key' | 'publish';

/** The sentence the console shows for each refusal. */
export const UPLOAD_STREAM_REFUSALS: Readonly<Record<UploadStreamAction, string>> = {
  stage: 'An uploaded video has no stage: the admin writes it to Swarm itself.',
  key: 'No encoder connects to an uploaded video, so it has no key to change and no broadcast to finish.',
  publish: 'Upload the video first. The stream is published once it holds its recording.',
};

/** The body of that 409. */
export interface UploadStreamRefusal {
  error: typeof UPLOAD_STREAM_ERROR;
  action: UploadStreamAction;
  message: string;
}

// --- paths -------------------------------------------------------------------

/** Where the console reads the import on the server: GET answers an {@link ImportCurrentResponse}. */
export const IMPORT_PATH = '/api/import';

/** The options for one stream, and where an import into it starts: GET answers the options, POST starts. */
export function streamImportPath(streamId: string): string {
  return `/api/streams/${encodeURIComponent(streamId)}/import`;
}

/**
 * Where the file's bytes go: PUT one part, `application/octet-stream`, with `offset` in the query string saying how
 * many bytes the server holds already. {@link importPartSearch} builds the query. Answered with an
 * {@link ImportPartAnswer}; a part at any other offset is answered 409 with an {@link ImportOffsetAnswer}.
 */
export function importFilePath(importId: string): string {
  return `${IMPORT_PATH}/${encodeURIComponent(importId)}/file`;
}

/** The query string of one part: `?offset=<bytes>`. */
export function importPartSearch(offset: number): string {
  return `?offset=${offset}`;
}

/** POST an {@link ImportActionRequest}. */
export function importActionPath(importId: string): string {
  return `${IMPORT_PATH}/${encodeURIComponent(importId)}/actions`;
}

// --- the file ----------------------------------------------------------------

/**
 * The most one part carries: 4 MiB. A part is any length from one byte up to it. A part is one request body, and the
 * proxies in front of the API take a body of 6 MB at most (`client_max_body_size 6m`), so a full part passes them.
 */
export const IMPORT_PART_MAX_BYTES = 4 * 1024 * 1024;

/** The file a user picked, as the browser describes it. */
export interface ImportFile {
  /** The file's own name, shown in the console and kept in the audit log. No path on the server is made from it. */
  fileName: string;
  sizeBytes: number;
  /** The file's last change as the browser reads it, in milliseconds since 1970, or null when it gives none. */
  lastModified: number | null;
}

/**
 * Whether a file picked again is the one an import was started with: the same name, size and last change. The console
 * asks this before it carries on sending after a reload, from the offset the server holds.
 */
export function sameImportFile(started: ImportFile, picked: ImportFile): boolean {
  return (
    started.fileName === picked.fileName &&
    started.sizeBytes === picked.sizeBytes &&
    started.lastModified === picked.lastModified
  );
}

/** `PUT` of a part: how many bytes of the file the server holds now. */
export interface ImportPartAnswer {
  bytesReceived: number;
}

/** The 409 a part at the wrong offset is answered with: the offset the next part has to start at. */
export interface ImportOffsetAnswer {
  error: 'import_offset';
  bytesReceived: number;
}

/** What the check read from the file, once it was received. */
export interface ImportFileCheck {
  /** The container as ffprobe names it, such as `mov,mp4,m4a,3gp,3g2,mj2`. */
  container: string;
  videoCodec: string;
  /** Null for a file with no sound. */
  audioCodec: string | null;
  width: number;
  height: number;
  durationSeconds: number;
  /** Degrees the picture is turned by, as a phone's portrait clip states it; 0 for none. */
  rotation: number;
  /** Frames a second, or null when the file states none. */
  frameRate: number | null;
  /** Bits a second over the whole file. */
  bitrate: number | null;
  /** Why the file's own quality is re-encoded, as the check says it, or null when it is copied. */
  transcodeReason: string | null;
}

// --- qualities -----------------------------------------------------------------

/**
 * The ladder an import cuts a file to, lowest first: the stack's default ladder, the one a stage encodes a broadcast
 * to when nothing else is configured.
 */
export const IMPORT_LADDER: readonly QualityRung[] = DEFAULT_QUALITY_LADDER;

/**
 * The name a start gives the file's own quality, before the file's picture size is known. Every import writes it. The
 * check turns it into the file's top rung ({@link importTopRung}).
 */
export const IMPORT_SOURCE_QUALITY = 'source';

/**
 * The top rung of a file: the smallest rung of {@link IMPORT_LADDER} whose box holds the picture, or the tallest rung
 * for a larger picture, which is then scaled down into it. No quality is ever scaled up.
 */
export function importTopRung(width: number, height: number): QualityRung {
  const holding = IMPORT_LADDER.find((rung) => width <= rung.width && height <= rung.height);
  return holding ?? IMPORT_LADDER[IMPORT_LADDER.length - 1]!;
}

/** The rungs under a file's top rung, tallest first: the lower qualities a start can add for that file. */
export function importRungsUnder(width: number, height: number): string[] {
  const top = importTopRung(width, height);
  return IMPORT_LADDER.filter((rung) => rung.height < top.height)
    .map((rung) => rung.name)
    .reverse();
}

/**
 * How a quality's segments are made:
 * - `copy`: the file's video and sound are cut into segments as they are. Only the file's own quality is ever copied,
 *   when the check finds it can be.
 * - `transcode`: ffmpeg re-encodes to H.264 and AAC, inside the rung's box and at its bitrate. Every lower quality
 *   is, and the file's own when it cannot be copied.
 */
export type ImportQualityBy = 'copy' | 'transcode';

/**
 * - `waiting`: its turn has not come.
 * - `preparing`: ffmpeg writes its segments into the buffer.
 * - `writing`: its segments are posted to the node under the archive stamp.
 * - `verifying`: the node pushes them to Swarm, and the import waits until it reports every chunk synced.
 * - `done`: complete on Swarm, with its playlist written.
 */
export type ImportQualityState = 'waiting' | 'preparing' | 'writing' | 'verifying' | 'done';

/** One quality of an import, as it stands. */
export interface ImportQuality {
  /** What the start named: {@link IMPORT_SOURCE_QUALITY} or a rung's name. */
  name: string;
  /** What the panel shows: the rung's name, such as `1080p`. Null for the file's own quality until the check. */
  label: string | null;
  /** Null until the check decided. */
  by: ImportQualityBy | null;
  width: number | null;
  height: number | null;
  state: ImportQualityState;
  /** How far ffmpeg is through the file, in seconds of video, while `preparing`. */
  preparedSeconds: number;
  /** Set once prepared. */
  segmentsTotal: number | null;
  /**
   * The segments posted so far: 0 before its turn, the posts under its tag while it is `writing`, and all of them,
   * `segmentsTotal`, from `verifying` on.
   */
  segmentsWritten: number;
  /** The bytes of its segments on the server, set once prepared. */
  bytes: number | null;
  /** The chunks the node counted under its tag, many to a segment, and how many of them reached Swarm. */
  chunksPosted: number;
  chunksSynced: number;
}

// --- the import ------------------------------------------------------------------

/**
 * - `receiving`: the browser sends the file, part by part, into the buffer.
 * - `checking`: ffprobe reads the file, and the import decides how each quality is made.
 * - `preparing`: ffmpeg cuts the quality in turn into segments in the buffer.
 * - `writing`: that quality's segments are posted to the catalogue node under the archive stamp.
 * - `verifying`: every quality is posted, and the import waits for the node to report every chunk synced. Then the
 *   playlists are written and the stream takes its recording.
 * - `paused`: stopped, with a reason, until someone decides.
 * - `done`: the stream holds its recording. The buffer is empty again.
 *
 * `preparing` and `writing` alternate, one quality at a time, so the buffer holds one quality's segments at once.
 */
export type ImportState = 'receiving' | 'checking' | 'preparing' | 'writing' | 'verifying' | 'paused' | 'done';

/** The states in which the import holds the one place a job has: every state but `done`, a user's pause included. */
export const IMPORT_ACTIVE_STATES: readonly ImportState[] = [
  'receiving',
  'checking',
  'preparing',
  'writing',
  'verifying',
  'paused',
];

/** Whether an import in this state holds the place, so that no export, archive or other import starts. */
export function importHoldsPlace(state: ImportState): boolean {
  return state !== 'done';
}

/**
 * Why an import paused:
 * - `user`: someone pressed Pause.
 * - `file`: the file is no video the admin can take, in `pauseMessage`: unreadable, no picture, no length.
 * - `disk`: the server ran short of free disk.
 * - `batch`: the archive stamp ran out, is full, lacks the room, or can be written no longer.
 * - `node`: the catalogue node does not answer. A node designated anew is a `batch` pause: the stamp is not on it.
 * - `funds`: the catalogue node's chequebook is under the archive's floor.
 * - `problem`: anything else, in `pauseMessage`: ffmpeg stopped, a tag that stopped moving.
 */
export type ImportPauseReason = 'user' | 'file' | 'disk' | 'batch' | 'node' | 'funds' | 'problem';

/** Whether a pause asks for a decision: every reason but a user's own Pause. */
export function importPauseNeedsDecision(reason: ImportPauseReason | null): boolean {
  return reason !== null && reason !== 'user';
}

/**
 * What a user can do to the import:
 * - `pause`: stop after the part, the segment or the ffmpeg run in flight. While `receiving`, parts are refused until
 *   it resumes.
 * - `resume`: carry on from where it stopped: the offset received, the segments posted.
 * - `replace_file`: start receiving again from the first byte, with another file. Offered after a `file` pause and
 *   while `receiving`. What the first file left in the buffer is deleted.
 * - `use_stamp`: after a `batch` pause, carry on onto another archive stamp. The qualities already complete are
 *   posted again there, so the whole recording sits on one stamp.
 * - `cancel`: stop, and delete the buffer. The chunks already posted stay on the stamp, and the stream stays without
 *   a recording.
 * - `dismiss`: close the widget of a finished import, for the user who asks only.
 */
export type ImportAction = 'pause' | 'resume' | 'replace_file' | 'use_stamp' | 'cancel' | 'dismiss';

export const IMPORT_ACTIONS: readonly ImportAction[] = [
  'pause',
  'resume',
  'replace_file',
  'use_stamp',
  'cancel',
  'dismiss',
];

export type ImportActionRequest =
  | { action: 'pause' | 'resume' | 'cancel' | 'dismiss' }
  | { action: 'replace_file'; file: ImportFile }
  | { action: 'use_stamp'; batchId: string };

/** The import on the server, as every user sees it. */
export interface ImportSummary {
  id: string;
  streamId: string;
  streamTitle: string;
  file: ImportFile;
  /** The archive stamp it writes onto: 64 hex digits, as the archive names one. */
  batchId: string;
  /** The stamp's label, or null when the manager lists it no longer. */
  batchLabel: string | null;
  state: ImportState;
  /** Set while `paused`, null otherwise. */
  pauseReason: ImportPauseReason | null;
  pauseMessage: string | null;
  pausedAt: string | null;
  /** The state a `resume` returns to, while `paused`. */
  pausedIn: Exclude<ImportState, 'paused' | 'done'> | null;
  bytesReceived: number;
  /** When the last part arrived, or null before the first. The console says how long an import has waited for one. */
  lastPartAt: string | null;
  /** The server's own measure over the last parts, while `receiving`; null otherwise. */
  receivingBytesPerSecond: number | null;
  /** What the check read, once it ran. */
  check: ImportFileCheck | null;
  /** The qualities in the order they are made: the file's own first. */
  qualities: ImportQuality[];
  /** Who started it, as the audit log names them. */
  startedBy: string;
  /** Whether the user asking started it: the panel comes to front for them when it pauses on a problem. */
  startedByYou: boolean;
  startedAt: string;
  finishedAt: string | null;
  /** Whether the user asking closed its widget. Only a finished import can be closed. */
  dismissed: boolean;
  /** What can be done to it now, as the API decides. */
  actions: ImportAction[];
  /** Whether the start asked for the stream to be published once the import is done. */
  publishWhenDone: boolean;
  /** The stream's status as it is now: {@link importStreamListed} says whether that is on the catalogue. */
  streamStatus: StreamStatus;
}

/**
 * Whether a stream of that status is on the catalogue, as the stream list shows it: published, live or recorded. A
 * draft is not, and neither is a stream still being published.
 */
export function importStreamListed(status: StreamStatus): boolean {
  return status !== 'draft' && status !== 'publishing';
}

/** `GET /api/import`: the import on the server, or null when there is none. */
export interface ImportCurrentResponse {
  import: ImportSummary | null;
}

// --- starting --------------------------------------------------------------------

/** One quality the start can name. */
export interface ImportQualityOption {
  /** {@link IMPORT_SOURCE_QUALITY} or a rung's name. */
  name: string;
  label: string;
  /** The file's own quality is always written. */
  required: boolean;
}

/**
 * Why no import of this stream can start now:
 * - `busy`: an import, an export or an archive holds the place.
 * - `not_upload_stream`: the stream is no upload stream.
 * - `has_recording`: the stream holds its recording already. Another video is another stream.
 * - `no_node`: the manager designated no catalogue node.
 * - `no_stamp`: the manager lists no archive stamp that can be written.
 * - `no_ffmpeg`: the server has no ffmpeg or ffprobe.
 * - `disk`: the folder cannot be used, or holds no room.
 * - `too_large`: the file is larger than the server takes now, a start's answer alone.
 * - `not_now`: the action does not fit the import's state.
 */
export type ImportRefusalProblem =
  | 'busy'
  | 'not_upload_stream'
  | 'has_recording'
  | 'no_node'
  | 'no_stamp'
  | 'no_ffmpeg'
  | 'disk'
  | 'too_large'
  | 'not_now';

export interface ImportRefusal {
  problem: ImportRefusalProblem;
  message: string;
}

/** `GET /api/streams/:id/import`: what the panel offers for one stream. */
export interface ImportOptionsResponse {
  streamId: string;
  title: string;
  /** Why no import of this stream can start now, or null. */
  refusal: ImportRefusal | null;
  /** The import on the server, of this stream or another. */
  current: ImportSummary | null;
  /**
   * The largest file a start takes now: what the disk holds above the share it keeps free, less the room the
   * segments need beside the file, and `IMPORT_MAX_BYTES` when that is set and smaller. Null when the disk cannot be
   * read.
   */
  maxBytes: number | null;
  partMaxBytes: number;
  /**
   * What a start may name: the file's own quality and every lower rung. The check drops the rungs that are not under
   * the file's top rung, so a 720p file that named `720p` and `480p` is written as its own quality and 480p.
   */
  qualities: ImportQualityOption[];
  /** Whether a kept export file is on the server, which a start deletes. The confirm says so. */
  replacesExport: boolean;
}

/** The archive stamps a start can name are read from `ARCHIVE_STAMPS_PATH`, as the archive panel reads them. */
export interface ImportStartRequest {
  file: ImportFile;
  /** The archive stamp to write onto: one the catalogue stamp record calls writable. */
  batchId: string;
  /** The qualities to write, {@link IMPORT_SOURCE_QUALITY} among them. */
  qualities: string[];
  /**
   * Whether the import publishes the stream once it is done, as a system actor: the stream is listed as soon as the
   * video is on Swarm. False when left out, and the stream waits as a draft for Publish on its page. A publish that
   * fails leaves the import done and the stream a draft that holds its recording.
   */
  publishWhenDone?: boolean;
}

/** The 409 the API answers when an import cannot start or an action cannot be done now. */
export interface ImportRefusedAnswer {
  error: 'import_refused';
  problem: ImportRefusalProblem;
  message: string;
}

// --- room on the stamp -------------------------------------------------------------

/** The bytes one chunk carries. */
const CHUNK_BYTES = 4096;

/**
 * An upper bound of the chunks a quality takes on a stamp, from the bytes of its segments: the data chunks, the tree
 * above them, and the parity of redundancy level 1, taken together as a quarter more, plus one chunk for each segment
 * that ends inside a chunk. The panel sizes the stamp with it before a start, from the file's size, and the import
 * checks the room with it again once a quality is prepared.
 */
export function importChunksEstimate(bytes: number, segments: number): number {
  return Math.ceil((Math.ceil(bytes / CHUNK_BYTES) + segments) * 1.25);
}

/** Whether a stream takes an import: an upload stream that holds no recording. The API decides again at a start. */
export function takesImport(stream: { upload?: boolean; manifestIndex?: number | null }): boolean {
  return stream.upload === true && stream.manifestIndex == null;
}
