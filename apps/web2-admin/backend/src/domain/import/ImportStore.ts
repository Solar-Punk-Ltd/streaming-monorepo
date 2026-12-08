/**
 * What an import keeps in Postgres (migrations 040 and 042): the one row of `stream_imports`, its qualities, the ledger of
 * segments posted, and the step that gives the stream its recording. `docs/architecture/vod-upload.md` is the design.
 */

import type {
  ImportFile,
  ImportFileCheck,
  ImportPauseReason,
  ImportQualityBy,
  ImportQualityState,
  ImportState,
  StreamStatus,
} from '@streaming-monorepo/web2-admin-common';

/** A state an import works in, which is what a pause returns to. */
export type ImportWorkingState = Exclude<ImportState, 'paused' | 'done'>;

/** A row of `stream_imports`. There is at most one. */
export interface ImportRow {
  id: string;
  stream_id: string;
  file_name: string;
  size_bytes: number;
  last_modified: number | null;
  bytes_received: number;
  last_part_at: Date | null;
  batch_id: string;
  feed_owner: string;
  anchor: Date;
  state: ImportState;
  pause_reason: ImportPauseReason | null;
  paused_in: ImportWorkingState | null;
  pause_message: string | null;
  paused_at: Date | null;
  checked: ImportFileCheck | null;
  duration_seconds: number | null;
  started_by_user_id: string | null;
  started_by: string;
  started_at: Date;
  updated_at: Date;
  finished_at: Date | null;
  /** Whether the import publishes the stream once it is done, as the start chose. */
  publish_when_done: boolean;
}

/** A row of `stream_import_qualities`. */
export interface ImportQualityRow {
  import_id: string;
  name: string;
  position: number;
  rendition: string | null;
  made_by: ImportQualityBy | null;
  width: number | null;
  height: number | null;
  feed_topic: string | null;
  state: ImportQualityState;
  prepared_seconds: number;
  segments_total: number | null;
  bytes: number | null;
  tag_uid: number | null;
  /**
   * The posts the import made under the tag, a segment or a playlist each: where the posting carries on. While the
   * quality is `writing` it is the segments posted so far, which is what the summary's `segmentsWritten` shows.
   */
  posts: number;
  /**
   * The tag's `split`, which counts chunks, many to a post, as last read. Once the last post is answered it is the
   * count a later reading is held against: a `split` under it means the node lost count.
   */
  chunks_posted: number;
  /** The tag's `synced` and `seen` together, as last read. The quality is on Swarm when it equals `chunks_posted`. */
  chunks_synced: number;
  bandwidth: number | null;
  avg_bandwidth: number | null;
  manifest_index: number | null;
  bucket_sum_before: number | null;
}

/** A row of `stream_import_segments`: one segment the node answered a reference for. */
export interface ImportSegmentRow {
  import_id: string;
  quality: string;
  sequence: number;
  reference: string;
  bytes: number;
  duration_seconds: number;
}

/**
 * The import as a user sees it: the row, its stream's title and status, its qualities in order, and that user's
 * dismissal.
 */
export interface ImportView extends ImportRow {
  stream_title: string;
  stream_status: StreamStatus;
  qualities: ImportQualityRow[];
  /** Whether the user asking closed the widget; false for no user. */
  dismissed: boolean;
}

export interface NewImport {
  id: string;
  streamId: string;
  file: ImportFile;
  batchId: string;
  /** The brand key's address as it is at the start: the import signs as it, and the stream takes it as its owner. */
  feedOwner: string;
  anchor: Date;
  /** The qualities named, the file's own first. */
  qualities: readonly string[];
  /** Whether the import publishes the stream once it is done. */
  publishWhenDone: boolean;
  startedByUserId: string | null;
  startedBy: string;
}

/**
 * What a create did. It runs under the one lock the jobs share (`TAKE_JOB_PLACE_LOCK_SQL`), looks at the export's
 * and the archive's tables under it, and inserts only when neither holds the place and no import does. With the
 * insert, in the same transaction, the stream takes `feedOwner` as its owner, which it may while it holds no
 * recording; a stream that holds one is refused before a create.
 */
export type ImportCreated =
  | {
      row: ImportRow;
      /** The done import the insert replaced, whose folder is deleted, or null. */
      replacedImport: string | null;
      /** The kept export the insert deleted with its row, whose folder is deleted, or null. */
      replacedExport: string | null;
    }
  /** Which job holds the place. */
  | { refused: 'import' | 'export' | 'archive' };

/** A quality as the check decided it. */
export interface ImportQualityPlan {
  name: string;
  rendition: string;
  madeBy: ImportQualityBy;
  width: number;
  height: number;
  feedTopic: string;
}

/** What a quality's row takes while it is made. Absent fields stay as they are. */
export interface ImportQualityProgress {
  state?: ImportQualityState;
  preparedSeconds?: number;
  segmentsTotal?: number;
  bytes?: number;
  tagUid?: number | null;
  posts?: number;
  chunksPosted?: number;
  chunksSynced?: number;
  bandwidth?: number;
  avgBandwidth?: number;
  manifestIndex?: number;
  bucketSumBefore?: number;
}

/** What the last step writes for one quality. */
export interface ImportedQuality {
  name: string;
  rendition: string;
  width: number;
  height: number;
  feedTopic: string;
  manifestIndex: number;
  durationSeconds: number;
  bandwidth: number;
  avgBandwidth: number;
  segments: number;
  chunks: number;
  bytes: number;
  bucketSumBefore: number | null;
  bucketSumAfter: number | null;
}

export interface ImportFinish {
  id: string;
  at: Date;
  /** The slot the stream's own feed holds its recording at: the master's in a ladder, the one playlist's otherwise. */
  manifestIndex: number;
  durationSeconds: number;
  /** Every quality, the file's own first. */
  qualities: readonly ImportedQuality[];
  completedByUserId: string | null;
  completedBy: string;
}

export interface ImportStore {
  /** The row, or null. */
  get(): Promise<ImportRow | null>;
  /** The import as `userId` sees it, or null. */
  view(userId: string | null): Promise<ImportView | null>;
  qualities(id: string): Promise<ImportQualityRow[]>;
  /** A quality's ledger, in sequence. */
  segments(id: string, quality: string): Promise<ImportSegmentRow[]>;

  create(input: NewImport): Promise<ImportCreated>;
  /**
   * Counts a part: moves `bytes_received` from `offset` to `offset + length` and sets `last_part_at`, when the row is
   * `receiving` and holds exactly `offset`. Answers the bytes the row holds after the call, moved or not, or null
   * for no such import in `receiving`. The caller appends the part to the file before it calls, and cuts the file
   * back to the answer when the row did not move.
   */
  countPart(id: string, offset: number, length: number, at: Date): Promise<number | null>;
  /** Back to the first byte with another file, in `receiving`: after a `file` pause or while receiving. */
  replaceFile(id: string, file: ImportFile): Promise<ImportRow | null>;
  /** Moves a working import to another working state. Answers false when it was not in `from`. */
  move(id: string, from: ImportWorkingState, to: ImportWorkingState): Promise<boolean>;
  /** Pauses a working import, remembering the state it was in. Answers false when it was working no longer. */
  pause(id: string, reason: ImportPauseReason, message: string, at: Date): Promise<boolean>;
  /** Resumes a paused import into the state it paused in, or into `to` when given. */
  resume(id: string, to?: ImportWorkingState): Promise<ImportRow | null>;
  /** What the check read, the video's length and each quality's plan; the qualities the plan leaves out are deleted. */
  saveCheck(id: string, check: ImportFileCheck, plans: readonly ImportQualityPlan[]): Promise<void>;
  saveQuality(id: string, quality: string, progress: ImportQualityProgress): Promise<void>;
  /** Adds a segment to the ledger. A sequence already there keeps its row. */
  addSegment(segment: ImportSegmentRow): Promise<void>;
  /**
   * Forgets what one quality has done, so it is cut and posted again from its first segment: back to `waiting`, with
   * its tag, its counts, what was read of its segments (`prepared_seconds`, `segments_total`, `bytes`, the two
   * bandwidths, `bucket_sum_before`), its ledger and its slot cleared, as the archive's `restartItem` does. Its plan
   * stays: how it is made, its picture size, its name in the recording and its feed. The other qualities stay as they
   * are. For a tag the node no longer knows, for a node that lost count, and for segments the buffer no longer holds.
   */
  resetQuality(id: string, quality: string): Promise<void>;
  /**
   * Onto another archive stamp: sets the batch, and resets every quality as `resetQuality` does one, so the whole
   * recording is written to the one stamp.
   */
  changeStamp(id: string, batchId: string): Promise<void>;
  /**
   * The ids whose folders under `EXPORT_DIR` a sweep keeps: the export's row and the import's
   * (`JOB_FOLDER_IDS_SQL`). The import's sweep and the export's both delete an id-named folder only when it is none
   * of these.
   */
  keptFolders(): Promise<string[]>;
  /**
   * The last step, in one transaction: the stream takes `manifest_index`, `duration_seconds` and `ended_at`; a
   * ladder's qualities become its `stream_renditions`; each quality gets its complete `stream_archives` row on the
   * import's stamp, with the playlist slot it was written to; and the import becomes `done`. Answers false, and
   * writes nothing, when the import is not `verifying` any more or its stream holds a recording.
   */
  finish(input: ImportFinish): Promise<boolean>;
  /** Deletes the row with its qualities and ledger: a cancel. */
  remove(id: string): Promise<void>;
  /** Records that a user closed the finished import's widget. */
  dismiss(id: string, userId: string): Promise<void>;
}
