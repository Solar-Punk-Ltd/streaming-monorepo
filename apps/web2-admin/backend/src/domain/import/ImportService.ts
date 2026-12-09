import { access, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { sameFeedOwner } from '@streaming-monorepo/contracts';
import {
  IMPORT_ACTIVE_STATES,
  IMPORT_LADDER,
  IMPORT_PART_MAX_BYTES,
  IMPORT_SOURCE_QUALITY,
  importChunksEstimate,
  importRungsUnder,
  importTopRung,
  type ImportAction,
  type ImportActionRequest,
  type ImportFileCheck,
  type ImportOptionsResponse,
  type ImportPauseReason,
  type ImportQuality,
  type ImportQualityBy,
  type ImportRefusal,
  type ImportState,
  type ImportSummary,
} from '@streaming-monorepo/web2-admin-common';

import type { StreamRow } from '../../types/index.js';
import { getErrorMessage } from '../../utils/errorUtils.js';
import { describeActor, type OperatorActor, type SystemActor } from '../actor.js';
import { ArchiveNodeError } from '../archive/ArchiveNode.js';
import { recordAudit, type AuditAction, type AuditLog } from '../AuditLog.js';
import { withoutCatalogueNode } from '../catalogueNodeText.js';
import { ImportNotFoundError, ImportRefusedError, StreamNotFoundError } from '../errors/index.js';
import { formatBytes, statfsSpace, type DiskSpace } from '../export/ExportService.js';
import { Logger } from '../Logger.js';
import type { PublishService } from '../PublishService.js';
import {
  IMPORT_SEGMENT_SETTINGS,
  MediaDiskFullError,
  type ImportMedia,
  type LadderRung,
  type SegmentedRung,
  type SegmentSettings,
  type VideoProbe,
} from './ImportMedia.js';
import type { ImportNode } from './ImportNode.js';
import type {
  ImportedQuality,
  ImportQualityPlan,
  ImportQualityRow,
  ImportRow,
  ImportStore,
  ImportView,
} from './ImportStore.js';
import { planRung } from './plan.js';
import { judgeUpload } from './probe.js';
import { rungTopicFor } from './recordingLayout.js';
import { RECORDING_SLOT, type ImportTarget, type RecordingWriter } from './RecordingWriter.js';

const logger = Logger.getInstance();

const SYSTEM_IMPORT: SystemActor = { kind: 'system', reason: 'import' };

const DEFAULT_RETRY_DELAYS_MS = [1_000, 2_000, 4_000];
const DEFAULT_WATCH_INTERVAL_MS = 10_000;
const DEFAULT_POLL_MS = 2_000;
const DEFAULT_TAG_STALL_MS = 10 * 60_000;
const DEFAULT_FUNDS_CHECK_MS = 60_000;
const DEFAULT_PROGRESS_SAVE_MS = 1_000;
/** The share of the disk kept free beside the buffer, as the export keeps it. */
const DEFAULT_KEEP_FREE_FRACTION = 0.1;
/** The sound a re-encoded quality carries when the file states none: the stack's AAC, `ABR_AUDIO_BITRATE`. */
const AUDIO_BITS_PER_SECOND = 128_000;
/** What MPEG-TS and a rate controller's overshoot add to a quality's bytes, for the room on the disk. */
const DISK_MARGIN = 1.1;

const UUID_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BATCH_ID = /^[0-9a-f]{64}$/;
/** What the job does while the import is in these states; the others wait for a part or for a user. */
const WORKING: readonly ImportState[] = ['checking', 'preparing', 'writing', 'verifying'];

// --- ports ---------------------------------------------------------------------

export interface ImportStreams {
  findById(id: string): Promise<StreamRow | null>;
}

/**
 * The recording writer (`RecordingWriter.ts`): posts a quality's segments in order under its tag and keeps the ledger,
 * and writes the playlists and the master once every quality is on Swarm. It carries on where it stopped.
 */
export type ImportWriter = Pick<RecordingWriter, 'postQuality' | 'writePlaylists'>;

/**
 * A writer whose every post waits on `admit` first, the job's push window: at wiring,
 * `(admit) => new RecordingWriter(node, store, { admit })`.
 */
export type ImportWriters = (admit: () => Promise<void>) => ImportWriter;

/** The archive stamp as the manager's last record holds it. */
export interface ImportStamp {
  /** The chunks the stamp holds in all, as the archive counts an immutable batch's room. */
  capacityChunks: number;
  label: string | null;
  /** Why it cannot be written now, in the sentence a pause shows, or null. */
  problem: string | null;
}

/** Where the import writes, read again at every step, so a new designation takes effect at once. */
export interface ImportTargets {
  /** The catalogue node's Bee API, or the sentence that says why there is none. */
  node(): Promise<{ beeApiUrl: string } | { problem: string }>;
  /** The archive stamp, or null when the manager lists it no longer. */
  stamp(batchId: string): Promise<ImportStamp | null>;
  /** Why the catalogue node's chequebook cannot pay for the push: under the archive's floor. Null passes. */
  fundsProblem(): Promise<string | null>;
  /** How many archive stamps the manager lists as writable: a start names one of them. */
  writableStamps(): Promise<number>;
}

/** The part of the import that receives the file. */
export interface ImportReceiver {
  /** The largest file a start takes now, in bytes, or null when the disk cannot be read. */
  maxBytes(): Promise<number | null>;
}

/**
 * The publish a person does with Publish on the stream's page, which the import does itself, as a system actor, once
 * it gave the stream its recording, when the start chose to.
 */
export type ImportPublisher = Pick<PublishService, 'publish'>;

/** The export and the archive, which share the one place, and the export's kept file, which a start deletes. */
export interface ImportJobs {
  exportHoldingPlace(): Promise<string | null>;
  archiveHoldingPlace(): Promise<string | null>;
  keptExport(): Promise<boolean>;
}

export interface ImportPorts {
  store: ImportStore;
  streams: ImportStreams;
  media: ImportMedia;
  node: ImportNode;
  writers: ImportWriters;
  targets: ImportTargets;
  receiver: ImportReceiver;
  jobs: ImportJobs;
  audit: AuditLog;
  publisher: ImportPublisher;
}

export interface ImportServiceOptions {
  /** `EXPORT_DIR`: the buffer the import shares with the export. Only folders named by an id are ever deleted. */
  dir: string;
  /** `ARCHIVE_PUSH_WINDOW_CHUNKS`: how far a tag's `split` may run ahead of what reached Swarm. */
  pushWindowChunks: number;
  settings?: Partial<SegmentSettings>;
  retryDelaysMs?: readonly number[];
  watchIntervalMs?: number;
  /** How often a tag is read while the job waits on it. */
  pollMs?: number;
  /** How long Bee may push nothing of a quality before the import pauses. */
  tagStallMs?: number;
  /** How often the chequebook is read while segments are posted. */
  fundsCheckMs?: number;
  progressSaveMs?: number;
  /** The share of the disk the import keeps free, a tenth unless set. */
  keepFreeFraction?: number;
  /** How the room on the disk is read: statfs on `dir` unless set, as the export reads it. */
  disk?: DiskSpace;
  now?: () => Date;
  /** The server's measure of the parts arriving, from the part of the import that receives them. */
  receiving?: { bytesPerSecond(importId: string): number | null };
}

// --- what the job decides ----------------------------------------------------

/** A pause the job decided on, with its reason and its sentence. */
class ImportPause extends Error {
  constructor(
    readonly reason: Exclude<ImportPauseReason, 'user'>,
    message: string,
  ) {
    super(message);
    this.name = 'ImportPause';
  }
}

/** The import moved on under the step, by a user or by another step: nothing to do but look again. */
class MovedOn extends Error {}

interface RunningJob {
  id: string;
  controller: AbortController;
  promise: Promise<void>;
}

/** What a user can do to the import in the state it is in. The console shows these, and `act` refuses anything else. */
export function importActionsFor(row: Pick<ImportRow, 'state' | 'pause_reason'>, dismissed: boolean): ImportAction[] {
  switch (row.state) {
    case 'receiving':
      return ['pause', 'replace_file', 'cancel'];
    case 'checking':
    case 'preparing':
    case 'writing':
    case 'verifying':
      return ['pause', 'cancel'];
    case 'paused':
      if (row.pause_reason === 'file') return ['replace_file', 'cancel'];
      if (row.pause_reason === 'batch') return ['use_stamp', 'resume', 'cancel'];
      return ['resume', 'cancel'];
    case 'done':
      return dismissed ? [] : ['dismiss'];
  }
}

/** The pause an error stands for: the job's own, the media's disk, a node's refusal, or anything else. */
function pauseOf(error: unknown): { reason: Exclude<ImportPauseReason, 'user'>; message: string } {
  if (error instanceof ImportPause) return { reason: error.reason, message: error.message };
  if (error instanceof MediaDiskFullError) {
    return {
      reason: 'disk',
      message: `The server ran out of disk while cutting the video. Free some disk, then try again.`,
    };
  }
  if (error instanceof ArchiveNodeError) {
    const said = withoutCatalogueNode(error.message);
    switch (error.problem) {
      case 'batch_full':
        return {
          reason: 'batch',
          message: `The archive stamp is full: ${said} Choose another stamp, or buy a new one.`,
        };
      case 'batch_unusable':
        return {
          reason: 'batch',
          message: `The catalogue node cannot write onto the archive stamp: ${said} Choose another stamp, or try again.`,
        };
      case 'node':
        return { reason: 'node', message: `The catalogue node does not answer: ${said} Try again once it does.` };
      case 'wrong_address':
        // The writer's own sentence: the brand key signs as another address than the stream's owner.
        return { reason: 'problem', message: said };
      default:
        return { reason: 'problem', message: `The upload stopped: ${said}` };
    }
  }
  return { reason: 'problem', message: `The upload stopped: ${withoutCatalogueNode(getErrorMessage(error))}` };
}

/** A node's answer worth asking again: it did not answer, or forgot a tag the next attempt replaces. */
function retryable(error: unknown): boolean {
  return error instanceof ArchiveNodeError && (error.problem === 'node' || error.problem === 'tag_gone');
}

function byPosition(a: ImportQualityRow, b: ImportQualityRow): number {
  return a.position - b.position;
}

function stateWords(state: ImportState): string {
  switch (state) {
    case 'receiving':
      return 'is receiving its file';
    case 'checking':
      return 'is checking its file';
    case 'preparing':
      return 'is cutting its video';
    case 'writing':
      return 'is writing to Swarm';
    case 'verifying':
      return 'waits for Swarm to confirm it';
    case 'paused':
      return 'is paused';
    case 'done':
      return 'is done';
  }
}

function actionWords(action: ImportAction): string {
  switch (action) {
    case 'pause':
      return 'be paused';
    case 'resume':
      return 'be resumed';
    case 'replace_file':
      return 'take another file';
    case 'use_stamp':
      return 'move to another stamp';
    case 'cancel':
      return 'be cancelled';
    case 'dismiss':
      return 'be closed';
  }
}

function busyMessage(view: Pick<ImportView, 'stream_title' | 'state' | 'started_by'>): string {
  return `The upload of "${view.stream_title}" ${stateWords(view.state)}, started by ${view.started_by}. One upload, export or archive runs at a time.`;
}

function stalledMessage(stallMs: number): string {
  return `The catalogue node has pushed none of the upload's chunks for ${Math.round(stallMs / 60_000)} minutes. Try again, or cancel.`;
}

/** What the panel calls a quality: its rung's name, the file's own once the check found its top rung. */
function labelOf(quality: Pick<ImportQualityRow, 'name'>, checked: ImportFileCheck | null): string | null {
  if (quality.name !== IMPORT_SOURCE_QUALITY) return quality.name;
  return checked ? importTopRung(checked.width, checked.height).name : null;
}

function sayLabel(quality: Pick<ImportQualityRow, 'name'>, checked: ImportFileCheck | null): string {
  return labelOf(quality, checked) ?? "the file's own";
}

/** The rung a quality is cut to: the file's top rung for its own quality, the ladder's rung for any other. */
function rungOf(name: string, checked: Pick<ImportFileCheck, 'width' | 'height'>): LadderRung {
  if (name === IMPORT_SOURCE_QUALITY) return { ...importTopRung(checked.width, checked.height), source: true };
  const rung = IMPORT_LADDER.find((candidate) => candidate.name === name);
  if (!rung) throw new ImportPause('problem', `The upload names a quality the ladder does not have: ${name}.`);
  return rung;
}

function bytesOfSegments(segments: readonly { bytes: number }[]): number {
  return segments.reduce((sum, segment) => sum + segment.bytes, 0);
}

/**
 * Uploading a video: the job that turns a file received into the buffer into a recording on Swarm, the opposite of
 * the export. `docs/architecture/vod-upload.md` is the design, `import.ts` of the admin's common types the shapes.
 *
 * Once the file is whole, the job checks it, then cuts and posts one quality at a time, the file's own first, then
 * waits until Bee reports every chunk synced, writes the playlists, waits for those, and gives the stream its
 * recording in one step. It never fails: anything that stops it pauses it with a reason, and a user decides. Each step
 * is saved as it ends, and the ledger keeps every segment posted, so a restart, a pause or a new stamp carries on
 * without doing a finished step again.
 *
 * State moves are conditional on the state they move from, so a user's action and the job's own move never both
 * apply: whichever lands first wins, and the other finds the import moved on.
 */
export class ImportService {
  private job: RunningJob | null = null;
  private watcher: NodeJS.Timeout | null = null;
  private stopping = false;
  private ticking: Promise<void> | null = null;
  private readonly progressSavedAt = new Map<string, number>();
  /** The cut's progress saves, one after another; the save that ends the cut waits for them. */
  private progressSaving: Promise<void> = Promise.resolve();
  private readonly settings: SegmentSettings;
  private readonly retryDelaysMs: readonly number[];
  private readonly watchIntervalMs: number;
  private readonly pollMs: number;
  private readonly tagStallMs: number;
  private readonly fundsCheckMs: number;
  private readonly progressSaveMs: number;
  private readonly keepFreeFraction: number;
  private readonly disk: DiskSpace;
  private readonly now: () => Date;

  constructor(
    private readonly ports: ImportPorts,
    private readonly options: ImportServiceOptions,
  ) {
    this.settings = { ...IMPORT_SEGMENT_SETTINGS, ...options.settings };
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.watchIntervalMs = options.watchIntervalMs ?? DEFAULT_WATCH_INTERVAL_MS;
    this.pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    this.tagStallMs = options.tagStallMs ?? DEFAULT_TAG_STALL_MS;
    this.fundsCheckMs = options.fundsCheckMs ?? DEFAULT_FUNDS_CHECK_MS;
    this.progressSaveMs = options.progressSaveMs ?? DEFAULT_PROGRESS_SAVE_MS;
    this.keepFreeFraction = options.keepFreeFraction ?? DEFAULT_KEEP_FREE_FRACTION;
    this.disk = options.disk ?? statfsSpace;
    this.now = options.now ?? (() => new Date());
  }

  private get store(): ImportStore {
    return this.ports.store;
  }

  // --- reads -----------------------------------------------------------------------

  /** The import on the server, as the user asking sees it, or null when there is none. */
  async current(userId: string | null): Promise<ImportSummary | null> {
    const view = await this.store.view(userId);
    if (!view) return null;
    const stamp = await this.ports.targets.stamp(view.batch_id).catch(() => null);
    const rate = view.state === 'receiving' ? (this.options.receiving?.bytesPerSecond(view.id) ?? null) : null;
    return summaryOf(view, userId, { batchLabel: stamp?.label ?? null, receivingBytesPerSecond: rate });
  }

  /** For the export and the archive: whether the import holds the place the three share, in the sentence that says which. */
  async importHoldingPlace(): Promise<string | null> {
    const view = await this.store.view(null);
    return view && IMPORT_ACTIVE_STATES.includes(view.state) ? busyMessage(view) : null;
  }

  /**
   * What the upload panel offers for one stream: the largest file a start takes now, the qualities it may name, whether
   * it deletes a kept export file, and why none can start now, if so. The start decides again.
   */
  async optionsFor(streamId: string, userId: string | null): Promise<ImportOptionsResponse> {
    const stream = await this.ports.streams.findById(streamId);
    if (!stream) throw new StreamNotFoundError(streamId);
    const [current, maxBytes, replacesExport] = await Promise.all([
      this.current(userId),
      this.ports.receiver.maxBytes().catch(() => null),
      this.ports.jobs.keptExport().catch(() => false),
    ]);
    const tallest = IMPORT_LADDER[IMPORT_LADDER.length - 1]!;
    return {
      streamId: stream.id,
      title: stream.title,
      refusal: await this.refusalFor(stream, current, maxBytes),
      current,
      maxBytes,
      partMaxBytes: IMPORT_PART_MAX_BYTES,
      // The file's own and every lower rung; the check drops the rungs that are not under the file's top rung.
      qualities: [
        { name: IMPORT_SOURCE_QUALITY, label: 'Source', required: true },
        ...importRungsUnder(tallest.width, tallest.height).map((name) => ({ name, label: name, required: false })),
      ],
      replacesExport,
    };
  }

  private async refusalFor(
    stream: StreamRow,
    current: ImportSummary | null,
    maxBytes: number | null,
  ): Promise<ImportRefusal | null> {
    if (!stream.upload) {
      return {
        problem: 'not_upload_stream',
        message: 'Only an upload stream takes an uploaded video; this stream is broadcast on a stage.',
      };
    }
    if (stream.manifest_index !== null) {
      return {
        problem: 'has_recording',
        message: 'This stream holds its recording already. Another video is another stream.',
      };
    }
    if (current && IMPORT_ACTIVE_STATES.includes(current.state)) {
      return {
        problem: 'busy',
        message: busyMessage({
          stream_title: current.streamTitle,
          state: current.state,
          started_by: current.startedBy,
        }),
      };
    }
    const other = (await this.ports.jobs.exportHoldingPlace()) ?? (await this.ports.jobs.archiveHoldingPlace());
    if (other) return { problem: 'busy', message: other };
    const tools = await this.ports.media.check();
    if (tools) return { problem: 'no_ffmpeg', message: tools };
    const node = await this.ports.targets.node();
    if ('problem' in node) return { problem: 'no_node', message: node.problem };
    if ((await this.ports.targets.writableStamps()) === 0) {
      return {
        problem: 'no_stamp',
        message: 'The manager lists no archive stamp that can be written. Buy one on the Stamps tab.',
      };
    }
    if (maxBytes !== null && maxBytes <= 0) {
      return { problem: 'disk', message: 'The server has no room for a file now. Free some disk, then try again.' };
    }
    return null;
  }

  // --- what a user does --------------------------------------------------------

  /**
   * Pause, resume, replace the file, carry on onto another stamp, cancel, or close the widget. Answers the import as it
   * now stands, or null once it is cancelled.
   */
  async act(actor: OperatorActor, importId: string, request: ImportActionRequest): Promise<ImportSummary | null> {
    const view = await this.store.view(actor.userId);
    if (!view || view.id !== importId) throw new ImportNotFoundError(importId);
    const action = request.action;
    const notNow = () =>
      new ImportRefusedError(
        'not_now',
        `The upload ${stateWords(view.state)}, so it cannot ${actionWords(action)} now.`,
      );
    if (!importActionsFor(view, view.dismissed).includes(action)) throw notNow();

    const audit = (auditAction: AuditAction, details: Record<string, unknown> = {}) =>
      recordAudit(this.ports.audit, {
        actor,
        action: auditAction,
        streamId: view.stream_id,
        details: {
          importId,
          fileName: view.file_name,
          sizeBytes: view.size_bytes,
          batchId: view.batch_id,
          ...details,
        },
      });

    switch (request.action) {
      case 'pause': {
        if (!(await this.store.pause(importId, 'user', `Paused by ${describeActor(actor)}.`, this.now()))) {
          throw notNow();
        }
        await this.stopJob(importId);
        logger.info(`[Import] ${describeActor(actor)} paused the upload of "${view.stream_title}"`);
        await audit('import.pause', { from: view.state });
        break;
      }
      case 'resume': {
        if (!(await this.store.resume(importId))) throw notNow();
        logger.info(`[Import] ${describeActor(actor)} resumed the upload of "${view.stream_title}"`);
        await audit('import.resume', { after: view.pause_reason });
        this.launch(importId);
        break;
      }
      case 'replace_file': {
        await this.stopJob(importId);
        if (!(await this.store.replaceFile(importId, request.file))) throw notNow();
        // What the first file left goes: the file, its cut and its records. The next parts start a new one.
        await this.removeFolder(importId);
        logger.info(`[Import] ${describeActor(actor)} replaced the file of the upload of "${view.stream_title}"`);
        await audit('import.replace_file', {
          fileName: request.file.fileName,
          sizeBytes: request.file.sizeBytes,
          replaced: { fileName: view.file_name, sizeBytes: view.size_bytes },
        });
        break;
      }
      case 'use_stamp': {
        const batchId = request.batchId.replace(/^0x/i, '').toLowerCase();
        if (!BATCH_ID.test(batchId))
          throw new ImportRefusedError('no_stamp', 'An archive stamp is named by 64 hex digits.');
        if (batchId === view.batch_id) {
          throw new ImportRefusedError(
            'no_stamp',
            'The upload writes onto that stamp already. Try again to carry on with it, or choose another.',
          );
        }
        const stamp = await this.ports.targets.stamp(batchId);
        if (!stamp || stamp.problem) {
          throw new ImportRefusedError(
            'no_stamp',
            `${stamp?.problem ?? 'The manager lists no such archive stamp.'} Choose another stamp.`,
          );
        }
        await this.stopJob(importId);
        // The whole recording goes onto the one stamp: every quality from its first segment, the file still in the
        // buffer. It goes back to the check wherever it paused, so the new stamp's room is held against the whole
        // recording before anything is posted onto it.
        await this.store.changeStamp(importId, batchId);
        if (!(await this.store.resume(importId, 'checking'))) throw notNow();
        await this.clearCuts(importId);
        logger.info(
          `[Import] ${describeActor(actor)} moved the upload of "${view.stream_title}" onto stamp ${batchId.slice(0, 8)}…`,
        );
        await audit('import.use_stamp', { batchId, replaced: view.batch_id });
        this.launch(importId);
        break;
      }
      case 'cancel': {
        // The row first, so a step still running finds the import gone, then the job, then the buffer.
        await this.store.remove(importId);
        await this.stopJob(importId);
        await this.removeFolder(importId);
        const chunks = view.qualities.reduce((sum, quality) => sum + quality.chunks_posted, 0);
        logger.info(`[Import] ${describeActor(actor)} cancelled the upload of "${view.stream_title}"`);
        await audit('import.cancel', { state: view.state, pausedIn: view.paused_in, chunksPosted: chunks });
        return null;
      }
      case 'dismiss': {
        await this.store.dismiss(importId, actor.userId);
        break;
      }
    }
    return this.current(actor.userId);
  }

  /**
   * Called by the part that receives the file once a part made it whole: the check follows by itself. The watch does
   * the same for a whole file a stopped process left in `receiving`.
   */
  async fileReceived(importId: string): Promise<void> {
    const row = await this.store.get();
    if (!row || row.id !== importId) return;
    if (row.state === 'receiving' && row.bytes_received === row.size_bytes) {
      if (!(await this.store.move(importId, 'receiving', 'checking'))) return;
      logger.info(`[Import] the file of upload ${importId} is whole; it is checked next`);
      this.launch(importId);
      return;
    }
    if (WORKING.includes(row.state) && !this.job) this.launch(importId);
  }

  // --- the process's own lifecycle -------------------------------------------------

  /**
   * At boot: deletes the folders no export or import names, empties the buffer of a finished import, carries on with
   * an import a stopped process left working, and starts the watch.
   */
  async boot(): Promise<void> {
    try {
      await mkdir(this.options.dir, { recursive: true });
      const row = await this.store.get();
      await this.sweep();
      if (row?.state === 'done') await this.removeFolder(row.id);
      await this.carryOn(row);
    } catch (error) {
      logger.error(`[Import] the buffer ${this.options.dir} cannot be used: ${getErrorMessage(error)}`);
    }
    this.watcher = setInterval(() => void this.tick(), this.watchIntervalMs);
    this.watcher.unref();
  }

  /** Stops the job after the call in flight, leaving the import in its state, so the next start carries on with it. */
  async shutdown(): Promise<void> {
    this.stopping = true;
    if (this.watcher) clearInterval(this.watcher);
    this.watcher = null;
    const job = this.job;
    if (job) {
      job.controller.abort();
      await job.promise.catch(() => undefined);
    }
    await this.ticking;
  }

  /** Resolves once no job is running. For the tests. */
  async settled(): Promise<void> {
    while (this.job) await this.job.promise.catch(() => undefined);
  }

  /**
   * One look at the import: a whole file left in `receiving` goes on to its check, a working import with no job gets
   * one, and with no import nothing of one stays: its stream was deleted, which deletes the row.
   */
  async tick(): Promise<void> {
    if (this.ticking) return this.ticking;
    this.ticking = (async () => {
      try {
        const row = await this.store.get();
        if (this.stopping) return;
        if (!row) {
          if (this.job) await this.stopJob(this.job.id);
          const removed = await this.sweep();
          if (removed > 0) logger.info('[Import] removed the files of an upload whose stream was deleted');
          return;
        }
        await this.carryOn(row);
      } catch (error) {
        logger.warn(`[Import] could not look at the upload: ${getErrorMessage(error)}`);
      } finally {
        this.ticking = null;
      }
    })();
    return this.ticking;
  }

  private async carryOn(row: ImportRow | null): Promise<void> {
    if (!row || this.job) return;
    if (row.state === 'receiving' && row.bytes_received === row.size_bytes) {
      await this.fileReceived(row.id);
      return;
    }
    if (WORKING.includes(row.state)) {
      logger.info(`[Import] carrying on with the upload left ${row.state}`);
      this.launch(row.id);
    }
  }

  // --- the job ---------------------------------------------------------------------

  /** Starts the job for the import, after the one before it has stopped, so two jobs never touch one buffer. */
  private launch(id: string): void {
    if (this.stopping) return;
    const before = this.job?.promise ?? Promise.resolve();
    const controller = new AbortController();
    const promise: Promise<void> = before
      .catch(() => undefined)
      .then(() => (controller.signal.aborted ? undefined : this.run(id, controller.signal)))
      .finally(() => {
        if (this.job?.promise === promise) this.job = null;
      });
    this.job = { id, controller, promise };
  }

  private async stopJob(id: string): Promise<void> {
    const job = this.job;
    if (!job || job.id !== id) return;
    job.controller.abort();
    await job.promise.catch(() => undefined);
  }

  /** Runs the steps the import's state calls for, one after another, until it is done, paused or moved on. */
  private async run(id: string, signal: AbortSignal): Promise<void> {
    try {
      for (;;) {
        signal.throwIfAborted();
        const row = await this.store.get();
        if (!row || row.id !== id) return;
        switch (row.state) {
          case 'checking':
            await this.checkStep(row, signal);
            break;
          case 'preparing':
            await this.prepareStep(row, signal);
            break;
          case 'writing':
            await this.writeStep(row, signal);
            break;
          case 'verifying':
            if (await this.verifyStep(row, signal)) return;
            break;
          default:
            return;
        }
      }
    } catch (error) {
      // Stopped from outside: whoever stopped it has moved the import already, or left it for the next start.
      if (signal.aborted || error instanceof MovedOn) return;
      const { reason, message } = pauseOf(error);
      if (reason === 'problem' && !(error instanceof ImportPause)) {
        logger.error(`[Import] the upload stopped on a problem: ${getErrorMessage(error)}`);
      }
      await this.pause(id, reason, message);
    }
  }

  /**
   * `checking`: ffprobe reads the file, the import decides how each quality named is made and at which size, and
   * whether the stamp has the room for all of them. A rung that is not under the file's top rung is dropped.
   */
  private async checkStep(row: ImportRow, signal: AbortSignal): Promise<void> {
    const stream = await this.streamOf(row);
    this.checkOwner(row, stream);
    const tools = await this.ports.media.check();
    if (tools) throw new ImportPause('problem', tools);
    let probe: VideoProbe;
    try {
      probe = await this.ports.media.probe(this.uploadPath(row.id), signal);
    } catch (error) {
      if (signal.aborted) throw error;
      throw new ImportPause('file', `This file cannot be uploaded: ${getErrorMessage(error)}`);
    }
    const verdict = judgeUpload(probe);
    if (verdict.verdict === 'refuse') throw new ImportPause('file', verdict.sentence);

    const picture = { width: probe.video.width, height: probe.video.height };
    const under = new Set(importRungsUnder(picture.width, picture.height));
    const kept = (await this.store.qualities(row.id))
      .sort(byPosition)
      .filter((quality) => quality.name === IMPORT_SOURCE_QUALITY || under.has(quality.name));
    const ladder = kept.length > 1;
    const plans: ImportQualityPlan[] = kept.map((quality) => {
      const rung = rungOf(quality.name, picture);
      const plan = planRung(probe, rung);
      return {
        name: quality.name,
        rendition: ladder ? rung.name : IMPORT_SOURCE_QUALITY,
        madeBy: plan.by,
        width: plan.width,
        height: plan.height,
        feedTopic: ladder ? rungTopicFor(stream.topic, rung.name) : stream.topic,
      };
    });
    const check: ImportFileCheck = {
      container: probe.container,
      videoCodec: probe.video.codec,
      audioCodec: probe.audio?.codec ?? null,
      width: picture.width,
      height: picture.height,
      durationSeconds: probe.duration,
      rotation: probe.video.rotation,
      frameRate: probe.video.fps,
      bitrate: probe.bitrate,
      transcodeReason: verdict.verdict === 'transcode' ? verdict.sentence : null,
    };

    // The room for every quality picked, together, before anything is cut or posted: a copied quality takes the file's
    // own bytes, a re-encoded one its rung's bitrate and the sound over the video's length. The console's figure
    // before a start is a guess from the file's size alone, so this is the check that keeps the stamp. Each quality is
    // held against the bytes of its own segments again before it is posted.
    const segments = Math.max(1, Math.ceil(probe.duration / this.settings.segmentSeconds));
    const sound = probe.audio ? (probe.audio.bitrate ?? AUDIO_BITS_PER_SECOND) : 0;
    const needed = plans.reduce((sum, plan) => {
      const kbps = rungOf(plan.name, picture).kbps;
      const bytes = plan.madeBy === 'copy' ? row.size_bytes : Math.ceil((probe.duration * (kbps * 1000 + sound)) / 8);
      return sum + importChunksEstimate(bytes, segments);
    }, 0);
    await this.checkRoom(row, await this.targetOf(row), needed, signal);

    await this.store.saveCheck(row.id, check, plans);
    if (!(await this.store.move(row.id, 'checking', 'preparing'))) throw new MovedOn();
    logger.info(
      `[Import] checked the file of "${stream.title}": ${picture.width}x${picture.height}, ${Math.round(probe.duration)} s, ${plans
        .map((plan) => `${plan.rendition} by ${plan.madeBy}`)
        .join(', ')}`,
    );
  }

  /**
   * `preparing`: cuts the next quality into the buffer. The file's own quality goes first; every lower one is cut
   * where the file's own segments start, so all of them have the same segments. Once every quality is posted, the
   * import goes on to verify.
   */
  private async prepareStep(row: ImportRow, signal: AbortSignal): Promise<void> {
    const qualities = (await this.store.qualities(row.id)).sort(byPosition);
    if (qualities.some((quality) => quality.state === 'writing')) {
      if (!(await this.store.move(row.id, 'preparing', 'writing'))) throw new MovedOn();
      return;
    }
    const next = qualities.find((quality) => quality.state === 'waiting' || quality.state === 'preparing');
    if (!next) {
      if (!(await this.store.move(row.id, 'preparing', 'verifying'))) throw new MovedOn();
      return;
    }
    const checked = row.checked;
    if (!checked) {
      // Never past a check without its reading; a row that is, is checked again.
      if (!(await this.store.move(row.id, 'preparing', 'checking'))) throw new MovedOn();
      return;
    }
    const label = sayLabel(next, checked);
    const rung = rungOf(next.name, checked);
    await this.checkDisk(this.diskBytes(next.made_by ?? 'transcode', rung, row, checked.durationSeconds), label);
    const top = qualities[0]!;
    const cuts = next.position === 0 ? undefined : await this.cutsOf(row.id, top, checked);

    await this.store.saveQuality(row.id, next.name, { state: 'preparing', preparedSeconds: 0 });
    await rm(this.cutPath(row.id, next.name), { force: true });
    let cut: SegmentedRung | undefined;
    try {
      const result = await this.ports.media.segment(this.uploadPath(row.id), [rung], this.folder(row.id), {
        signal,
        cuts,
        settings: this.settings,
        onProgress: (progress) => this.noteProgress(row.id, next.name, progress.seconds),
      });
      cut = result.rungs.find((candidate) => candidate.name === rung.name);
    } catch (error) {
      if (signal.aborted) throw error;
      if (error instanceof MediaDiskFullError) {
        throw new ImportPause(
          'disk',
          `The server ran out of disk cutting the ${label} quality. Free some disk, then try again.`,
        );
      }
      throw new ImportPause('problem', `Cutting the ${label} quality failed: ${getErrorMessage(error)}`);
    }
    if (!cut || cut.segments.length === 0) {
      throw new ImportPause('problem', `ffmpeg made no segment of the ${label} quality. Try again, or cancel.`);
    }
    const planned = { by: next.made_by, width: next.width, height: next.height };
    if (cut.copied !== (planned.by === 'copy') || cut.width !== planned.width || cut.height !== planned.height) {
      throw new ImportPause(
        'problem',
        `The ${label} quality came out ${cut.copied ? 'copied' : 're-encoded'} at ${cut.width}x${cut.height}, where the check planned it ${
          planned.by === 'copy' ? 'copied' : 're-encoded'
        } at ${planned.width}x${planned.height}. Try again, or cancel.`,
      );
    }
    if (next.position > 0 && cut.segments.length !== top.segments_total) {
      throw new ImportPause(
        'problem',
        `The ${label} quality came out with ${cut.segments.length} segments, where the file's own has ${top.segments_total}, so a player could not change between them. Try again, or cancel.`,
      );
    }

    await this.saveCut(row.id, next.name, cut);
    // The progress saves land first, so none leaves an earlier second behind the cut's own.
    await this.progressSaving;
    await this.store.saveQuality(row.id, next.name, {
      state: 'writing',
      preparedSeconds: cut.duration,
      segmentsTotal: cut.segments.length,
      bytes: bytesOfSegments(cut.segments),
      bandwidth: Math.round(cut.bandwidth),
      avgBandwidth: Math.round(cut.avgBandwidth),
    });
    if (!(await this.store.move(row.id, 'preparing', 'writing'))) throw new MovedOn();
    logger.info(
      `[Import] cut the ${label} quality: ${cut.segments.length} segments, ${formatBytes(bytesOfSegments(cut.segments))}`,
    );
  }

  /**
   * `writing`: posts the quality's segments that are not in the ledger yet, under its tag, through the push window,
   * once the stamp has the room for them. Its segments then leave the buffer, and the next quality is cut, or the
   * import goes on to verify.
   */
  private async writeStep(row: ImportRow, signal: AbortSignal): Promise<void> {
    const qualities = (await this.store.qualities(row.id)).sort(byPosition);
    const quality = qualities.find((candidate) => candidate.state === 'writing');
    if (!quality) {
      if (!(await this.store.move(row.id, 'writing', this.afterWriting(qualities)))) throw new MovedOn();
      return;
    }
    const label = sayLabel(quality, row.checked);
    const cut = await this.readCut(row.id, quality.name);
    if (!cut) {
      // The buffer no longer holds what was cut, such as after the disk was cleared: the quality is cut again, and
      // posted again from its first segment, so its ledger and its tag describe one cut.
      logger.warn(`[Import] the segments of the ${label} quality are no longer in the buffer; it is cut again`);
      await this.store.resetQuality(row.id, quality.name);
      if (!(await this.store.move(row.id, 'writing', 'preparing'))) throw new MovedOn();
      return;
    }

    const target = await this.targetOf(row);
    await this.checkFunds();
    const ledger = await this.store.segments(row.id, quality.name);
    const left = cut.segments.slice(ledger.length);
    const used = await this.checkRoom(row, target, importChunksEstimate(bytesOfSegments(left), left.length), signal);
    if (quality.bucket_sum_before === null) {
      await this.store.saveQuality(row.id, quality.name, { bucketSumBefore: used });
    }

    const writer = this.ports.writers(this.pushWindow(target, row.id, quality.name, signal));
    const posted = await this.withRetries(async () => {
      const fresh = (await this.store.qualities(row.id)).find((candidate) => candidate.name === quality.name);
      if (!fresh || fresh.state !== 'writing') throw new MovedOn();
      return writer.postQuality(target, fresh, cut, signal);
    }, signal);
    const tag = await this.withRetries(() => this.ports.node.readTag(target.beeApiUrl, posted.tagUid, signal), signal);
    await this.store.saveQuality(row.id, quality.name, {
      state: 'verifying',
      posts: posted.posts,
      chunksPosted: tag?.split ?? 0,
      chunksSynced: tag ? tag.synced + tag.seen : 0,
    });
    // One quality's segments in the buffer at a time: these are on Swarm now, under the tag the verify reads.
    await this.clearCut(row.id, quality.name, cut);
    if (!(await this.store.move(row.id, 'writing', this.afterWriting(qualities, quality.name)))) throw new MovedOn();
    logger.info(`[Import] posted the ${label} quality: ${posted.segments} segments under tag ${posted.tagUid}`);
  }

  /**
   * `verifying`: every quality is posted. Waits until Bee reports every chunk of every quality synced, writes the
   * playlists and the master, waits for those, and gives the stream its recording. Answers true once done.
   */
  private async verifyStep(row: ImportRow, signal: AbortSignal): Promise<boolean> {
    const stream = await this.streamOf(row);
    const target = await this.targetOf(row);
    if (!(await this.awaitSynced(row, target, signal))) return false;
    await this.checkFunds();
    const qualities = (await this.store.qualities(row.id)).sort(byPosition);
    // A few posts, so no push window: the playlists are written once every segment is on Swarm, and last, so an
    // upload that never finishes leaves no playlist a viewer could find.
    const writer = this.ports.writers(async () => undefined);
    await this.withRetries(() => writer.writePlaylists(target, row, stream.topic, qualities, signal), signal);
    if (!(await this.awaitSynced(row, target, signal))) return false;
    // The stream as it is at the last step, which takes the recording only while it belongs to the import's address.
    const current = await this.streamOf(row);
    this.checkOwner(row, current);
    await this.finish(row, current, target, signal);
    return true;
  }

  /**
   * Waits until every quality's tag reports all its chunks synced. Every post of a quality in `verifying` was
   * answered, and the tag's `split` counts chunks, many to a post: the quality is on Swarm once `synced` plus `seen`
   * equals `split`. A tag the node no longer knows, or one whose `split` is under the `chunks_posted` saved after the
   * last post, which means the node lost count, cannot say what reached Swarm, so that quality is cut and posted again
   * from its first segment under a new tag. Answers false then.
   */
  private async awaitSynced(row: ImportRow, target: ImportTarget, signal: AbortSignal): Promise<boolean> {
    const progress = new Map<string, { value: number; at: number }>();
    for (;;) {
      const qualities = (await this.store.qualities(row.id)).sort(byPosition);
      if (qualities.some((quality) => quality.state !== 'verifying' && quality.state !== 'done')) {
        if (!(await this.store.move(row.id, 'verifying', 'preparing'))) throw new MovedOn();
        return false;
      }
      let open = false;
      for (const quality of qualities) {
        const uid = quality.tag_uid;
        const tag =
          uid === null
            ? null
            : await this.withRetries(() => this.ports.node.readTag(target.beeApiUrl, uid, signal), signal);
        if (!tag || tag.split < quality.chunks_posted) {
          logger.warn(
            `[Import] the node lost track of the ${sayLabel(quality, row.checked)} quality's tag; it is cut and posted again under a new one`,
          );
          await this.store.resetQuality(row.id, quality.name);
          if (!(await this.store.move(row.id, 'verifying', 'preparing'))) throw new MovedOn();
          return false;
        }
        const reached = tag.synced + tag.seen;
        await this.store.saveQuality(row.id, quality.name, { chunksPosted: tag.split, chunksSynced: reached });
        if (reached === tag.split) continue;
        open = true;
        const at = this.now().getTime();
        const last = progress.get(quality.name);
        if (!last || last.value !== reached) progress.set(quality.name, { value: reached, at });
        else if (at - last.at > this.tagStallMs) throw new ImportPause('problem', stalledMessage(this.tagStallMs));
      }
      if (!open) return true;
      await delay(this.pollMs, undefined, { signal });
    }
  }

  /**
   * The last step: the stream takes its recording, a ladder's qualities become its renditions, each quality gets its
   * complete archive row on the stamp, and the import is done, in the store's one transaction. The buffer is emptied
   * after it.
   */
  private async finish(row: ImportRow, stream: StreamRow, target: ImportTarget, signal: AbortSignal): Promise<void> {
    const qualities = (await this.store.qualities(row.id)).sort(byPosition);
    const top = qualities[0]!;
    const lengths = (await this.store.segments(row.id, top.name)).map((segment) => segment.duration_seconds);
    const durationSeconds = lengths.reduce((sum, seconds) => sum + seconds, 0);
    const after = await this.withRetries(
      () => this.ports.node.bucketSum(target.beeApiUrl, row.batch_id, signal),
      signal,
    ).catch((error: unknown) => {
      if (signal.aborted) throw error;
      return null;
    });
    for (const quality of qualities) {
      if (quality.state !== 'done') await this.store.saveQuality(row.id, quality.name, { state: 'done' });
    }
    const imported: ImportedQuality[] = qualities.map((quality, at) => ({
      name: quality.name,
      rendition: quality.rendition ?? quality.name,
      width: quality.width ?? 0,
      height: quality.height ?? 0,
      feedTopic: quality.feed_topic ?? stream.topic,
      manifestIndex: quality.manifest_index ?? RECORDING_SLOT,
      durationSeconds,
      bandwidth: quality.bandwidth ?? 0,
      avgBandwidth: quality.avg_bandwidth ?? 0,
      segments: quality.segments_total ?? lengths.length,
      chunks: quality.chunks_posted,
      bytes: quality.bytes ?? 0,
      bucketSumBefore: quality.bucket_sum_before,
      bucketSumAfter: qualities[at + 1]?.bucket_sum_before ?? after,
    }));
    const finished = await this.store.finish({
      id: row.id,
      at: this.now(),
      manifestIndex: RECORDING_SLOT,
      durationSeconds,
      qualities: imported,
      completedByUserId: row.started_by_user_id,
      completedBy: row.started_by,
    });
    if (!finished) {
      const now = await this.store.get();
      if (now?.id === row.id && now.state === 'verifying') {
        throw new ImportPause(
          'problem',
          `"${stream.title}" holds a recording already, so this upload cannot give it one. Cancel it.`,
        );
      }
      throw new MovedOn();
    }
    await this.removeFolder(row.id);
    const chunks = qualities.reduce((sum, quality) => sum + quality.chunks_posted, 0);
    logger.info(
      `[Import] "${stream.title}" holds its recording: ${qualities.length} ${
        qualities.length === 1 ? 'quality' : 'qualities'
      }, ${Math.round(durationSeconds)} s, ${chunks} chunks`,
    );
    await recordAudit(this.ports.audit, {
      actor: SYSTEM_IMPORT,
      action: 'import.done',
      streamId: stream.id,
      topic: stream.topic,
      details: {
        importId: row.id,
        fileName: row.file_name,
        sizeBytes: row.size_bytes,
        batchId: row.batch_id,
        renditions: imported.map((quality) => quality.rendition),
        durationSeconds,
        chunks,
      },
    });
    if (row.publish_when_done) await this.publishDone(stream);
  }

  /**
   * Publishes the stream the import gave its recording to, as the start chose. A publish that fails leaves the import
   * done and the stream a draft that holds its recording, for Publish on its page: there is no pause and no retry.
   */
  private async publishDone(stream: StreamRow): Promise<void> {
    try {
      await this.ports.publisher.publish(SYSTEM_IMPORT, stream.id);
    } catch (error) {
      logger.warn(`[Import] "${stream.title}" holds its recording, but its publish failed: ${getErrorMessage(error)}`);
    }
  }

  /** Pauses the import on a problem and audits it; an import already moved on is left as it is. */
  private async pause(id: string, reason: Exclude<ImportPauseReason, 'user'>, message: string): Promise<void> {
    const row = await this.store.get();
    if (!row || row.id !== id) return;
    if (!(await this.store.pause(id, reason, message, this.now()))) return;
    logger.warn(`[Import] the upload paused (${reason}): ${message}`);
    await recordAudit(this.ports.audit, {
      actor: SYSTEM_IMPORT,
      action: 'import.pause',
      streamId: row.stream_id,
      details: {
        importId: id,
        fileName: row.file_name,
        sizeBytes: row.size_bytes,
        batchId: row.batch_id,
        reason,
        message,
        from: row.state,
      },
    });
  }

  // --- checks on the way -------------------------------------------------------------

  private async streamOf(row: ImportRow): Promise<StreamRow> {
    const stream = await this.ports.streams.findById(row.stream_id);
    if (!stream) throw new MovedOn();
    return stream;
  }

  /**
   * Pauses when the stream belongs to another address than the one the import writes its feeds under, which the start
   * made its owner: the stream would not find the recording.
   */
  private checkOwner(row: ImportRow, stream: StreamRow): void {
    if (sameFeedOwner(stream.owner, row.feed_owner)) return;
    throw new ImportPause(
      'problem',
      `"${stream.title}" now belongs to another address than the one this upload writes under, so the stream would not find its recording. Cancel the upload, and start it again.`,
    );
  }

  /** The node to write through now, or a pause that says why there is none. */
  private async targetOf(row: ImportRow): Promise<ImportTarget> {
    const node = await this.ports.targets.node();
    if ('problem' in node) throw new ImportPause('node', node.problem);
    return { beeApiUrl: node.beeApiUrl, batchId: row.batch_id };
  }

  /**
   * Pauses unless the stamp can be written and has the room for `needed` more chunks, by its capacity less the stamps
   * its buckets have used. Answers the bucket sum it read.
   */
  private async checkRoom(row: ImportRow, target: ImportTarget, needed: number, signal: AbortSignal): Promise<number> {
    const stamp = await this.ports.targets.stamp(row.batch_id);
    if (!stamp || stamp.problem) {
      throw new ImportPause(
        'batch',
        `${stamp?.problem ?? 'The manager lists the archive stamp no longer.'} Choose another stamp, or buy a new one.`,
      );
    }
    const used = await this.withRetries(
      () => this.ports.node.bucketSum(target.beeApiUrl, row.batch_id, signal),
      signal,
    );
    const room = Math.max(0, stamp.capacityChunks - used);
    if (room < needed) {
      const name = stamp.label ?? `${row.batch_id.slice(0, 8)}…`;
      throw new ImportPause(
        'batch',
        `The archive stamp ${name} has room for about ${room} more chunks, and this upload needs up to ${needed}. Choose another stamp, or buy a new one.`,
      );
    }
    return used;
  }

  private async checkFunds(): Promise<void> {
    const problem = await this.ports.targets.fundsProblem();
    if (problem) throw new ImportPause('funds', problem);
  }

  /** Pauses unless the disk holds `bytes` more above the share it keeps free. */
  private async checkDisk(bytes: number, label: string): Promise<void> {
    const { free, total } = await this.disk.space(this.options.dir);
    const keep = Math.round(total * this.keepFreeFraction);
    if (free - keep < bytes) {
      throw new ImportPause(
        'disk',
        `The server has ${formatBytes(free)} free and keeps ${formatBytes(keep)} of it free, ${Math.round(
          this.keepFreeFraction * 100,
        )}% of its disk. Cutting the ${label} quality needs about ${formatBytes(bytes)}. Free some disk, then try again.`,
      );
    }
  }

  /**
   * The disk a quality's segments take while they wait to be posted: the file itself when it is copied, its rung's
   * bitrate and the sound otherwise, with what MPEG-TS adds.
   */
  private diskBytes(
    by: ImportQualityBy,
    rung: LadderRung,
    row: Pick<ImportRow, 'size_bytes'>,
    seconds: number,
  ): number {
    if (by === 'copy') return Math.ceil(row.size_bytes * DISK_MARGIN);
    return Math.ceil((seconds * (rung.kbps * 1000 + AUDIO_BITS_PER_SECOND) * DISK_MARGIN) / 8);
  }

  /** Where a lower quality is cut: where every segment of the file's own quality after the first starts. */
  private async cutsOf(importId: string, top: ImportQualityRow, checked: ImportFileCheck): Promise<number[]> {
    const ledger = await this.store.segments(importId, top.name);
    if (top.segments_total === null || ledger.length !== top.segments_total) {
      throw new ImportPause(
        'problem',
        `The ${sayLabel(top, checked)} quality is not on Swarm whole, so the lower qualities cannot be cut where it was. Try again, or cancel.`,
      );
    }
    const cuts: number[] = [];
    let at = 0;
    for (const segment of ledger.slice(0, -1)) {
      at += segment.duration_seconds;
      cuts.push(at);
    }
    return cuts;
  }

  /**
   * The push window of one quality: before each post, the chunks its tag has split and not pushed stay under
   * `ARCHIVE_PUSH_WINDOW_CHUNKS`. Past it, the tag is read until Bee catches up, and a tag that pushes nothing for the
   * stall time pauses the import. The chequebook is read every `fundsCheckMs` on the way.
   */
  private pushWindow(
    target: ImportTarget,
    importId: string,
    quality: string,
    signal: AbortSignal,
  ): () => Promise<void> {
    let fundsCheckedAt = this.now().getTime();
    let progress = { value: -1, at: this.now().getTime() };
    return async () => {
      if (this.now().getTime() - fundsCheckedAt >= this.fundsCheckMs) {
        fundsCheckedAt = this.now().getTime();
        await this.checkFunds();
      }
      for (;;) {
        signal.throwIfAborted();
        const row = (await this.store.qualities(importId)).find((candidate) => candidate.name === quality);
        if (!row || row.tag_uid === null) return;
        const tag = await this.ports.node.readTag(target.beeApiUrl, row.tag_uid, signal);
        // A tag the node forgot: the writer takes a new one at its next call, and posts the quality again.
        if (!tag) return;
        const reached = tag.synced + tag.seen;
        // Awaited, so it lands before the post after it, and before the quality's own save once its posts are done.
        await this.noteCounters(importId, quality, tag.split, reached);
        if (tag.split - reached < this.options.pushWindowChunks) return;
        const at = this.now().getTime();
        if (reached !== progress.value) progress = { value: reached, at };
        else if (at - progress.at > this.tagStallMs) throw new ImportPause('problem', stalledMessage(this.tagStallMs));
        await delay(this.pollMs, undefined, { signal });
      }
    };
  }

  /** Runs `work`, asking again after a node that did not answer or forgot a tag, a few times. */
  private async withRetries<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await work();
      } catch (error) {
        if (signal.aborted || !retryable(error) || attempt >= this.retryDelaysMs.length) throw error;
        await delay(this.retryDelaysMs[attempt]!, undefined, { signal });
      }
    }
  }

  private afterWriting(qualities: readonly ImportQualityRow[], posted?: string): 'preparing' | 'verifying' {
    return qualities.some(
      (quality) => quality.name !== posted && (quality.state === 'waiting' || quality.state === 'preparing'),
    )
      ? 'preparing'
      : 'verifying';
  }

  /** Saves how far the cut is, at most every `progressSaveMs`, behind the progress saves before it. */
  private noteProgress(importId: string, quality: string, seconds: number): void {
    const key = `prepared:${quality}`;
    const at = this.now().getTime();
    if (at - (this.progressSavedAt.get(key) ?? 0) < this.progressSaveMs) return;
    this.progressSavedAt.set(key, at);
    this.progressSaving = this.progressSaving
      .then(() => this.store.saveQuality(importId, quality, { preparedSeconds: seconds }))
      .catch(() => undefined);
  }

  /** Saves the tag's counts as the push window reads them, at most every `progressSaveMs`. */
  private async noteCounters(importId: string, quality: string, posted: number, synced: number): Promise<void> {
    const key = `counters:${quality}`;
    const at = this.now().getTime();
    if (at - (this.progressSavedAt.get(key) ?? 0) < this.progressSaveMs) return;
    this.progressSavedAt.set(key, at);
    await this.store
      .saveQuality(importId, quality, { chunksPosted: posted, chunksSynced: synced })
      .catch(() => undefined);
  }

  // --- the buffer ------------------------------------------------------------------

  private folder(id: string): string {
    return path.join(this.options.dir, id);
  }

  private uploadPath(id: string): string {
    return path.join(this.folder(id), 'upload');
  }

  /** What a quality's cut gave, kept beside its segments, so a restart in `writing` posts them without cutting again. */
  private cutPath(id: string, quality: string): string {
    return path.join(this.folder(id), `cut-${quality}.json`);
  }

  private async saveCut(id: string, quality: string, cut: SegmentedRung): Promise<void> {
    const file = this.cutPath(id, quality);
    await writeFile(`${file}.tmp`, JSON.stringify(cut));
    await rename(`${file}.tmp`, file);
  }

  /** The quality's cut, or null when its record or any of its segments is gone from the buffer. */
  private async readCut(id: string, quality: string): Promise<SegmentedRung | null> {
    let cut: SegmentedRung;
    try {
      cut = JSON.parse(await readFile(this.cutPath(id, quality), 'utf8')) as SegmentedRung;
    } catch {
      return null;
    }
    try {
      await Promise.all(cut.segments.map((segment) => access(segment.file)));
    } catch {
      return null;
    }
    return cut;
  }

  /** A quality's segments and its record leave the buffer. */
  private async clearCut(id: string, quality: string, cut: SegmentedRung): Promise<void> {
    const folders = new Set(cut.segments.map((segment) => path.dirname(segment.file)));
    for (const folder of folders) {
      // Only a folder inside this import's own: the record is JSON from the buffer, never followed elsewhere.
      if (path.dirname(folder) === this.folder(id)) await rm(folder, { recursive: true, force: true });
    }
    await rm(this.cutPath(id, quality), { force: true });
  }

  /** Every cut and record in the import's folder; the uploaded file stays. */
  private async clearCuts(id: string): Promise<void> {
    const names = await readdir(this.folder(id)).catch(() => [] as string[]);
    await Promise.all(
      names
        .filter((name) => name !== 'upload')
        .map((name) => rm(path.join(this.folder(id), name), { recursive: true, force: true })),
    );
  }

  private async removeFolder(id: string): Promise<void> {
    if (!UUID_NAME.test(id)) return;
    await rm(this.folder(id), { recursive: true, force: true });
  }

  /**
   * Deletes the folders in the buffer that neither the export's row nor the import's names (`keptFolders`), the set the
   * export's sweep keeps too, and answers how many. Only names an id could have are touched.
   */
  private async sweep(): Promise<number> {
    const kept = new Set((await this.store.keptFolders()).map((id) => id.toLowerCase()));
    const names = await readdir(this.options.dir).catch(() => [] as string[]);
    const gone = names.filter((name) => UUID_NAME.test(name) && !kept.has(name.toLowerCase()));
    await Promise.all(gone.map((name) => this.removeFolder(name)));
    return gone.length;
  }
}

/** The import as the user asking sees it. */
function summaryOf(
  view: ImportView,
  userId: string | null,
  extras: { batchLabel: string | null; receivingBytesPerSecond: number | null },
): ImportSummary {
  const qualities: ImportQuality[] = [...view.qualities].sort(byPosition).map((quality) => ({
    name: quality.name,
    label: labelOf(quality, view.checked),
    by: quality.made_by,
    width: quality.width,
    height: quality.height,
    state: quality.state,
    preparedSeconds: quality.prepared_seconds,
    segmentsTotal: quality.segments_total,
    // While a quality is written its posts are its segments posted, since its playlist goes out later.
    segmentsWritten:
      quality.state === 'verifying' || quality.state === 'done'
        ? (quality.segments_total ?? 0)
        : quality.state === 'writing'
          ? Math.min(quality.posts, quality.segments_total ?? quality.posts)
          : 0,
    bytes: quality.bytes,
    chunksPosted: quality.chunks_posted,
    chunksSynced: quality.chunks_synced,
  }));
  return {
    id: view.id,
    streamId: view.stream_id,
    streamTitle: view.stream_title,
    file: { fileName: view.file_name, sizeBytes: view.size_bytes, lastModified: view.last_modified },
    batchId: view.batch_id,
    batchLabel: extras.batchLabel,
    state: view.state,
    pauseReason: view.pause_reason,
    pauseMessage: view.pause_message,
    pausedAt: view.paused_at?.toISOString() ?? null,
    pausedIn: view.paused_in,
    bytesReceived: view.bytes_received,
    lastPartAt: view.last_part_at?.toISOString() ?? null,
    receivingBytesPerSecond: extras.receivingBytesPerSecond,
    check: view.checked,
    qualities,
    startedBy: view.started_by,
    startedByYou: userId !== null && view.started_by_user_id === userId,
    startedAt: view.started_at.toISOString(),
    finishedAt: view.finished_at?.toISOString() ?? null,
    dismissed: view.dismissed,
    actions: importActionsFor(view, view.dismissed),
    publishWhenDone: view.publish_when_done,
    streamStatus: view.stream_status,
  };
}
