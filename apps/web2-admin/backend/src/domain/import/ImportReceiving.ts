import { randomUUID } from 'node:crypto';
import { mkdir, open, rm, truncate } from 'node:fs/promises';
import path from 'node:path';

import {
  IMPORT_PART_MAX_BYTES,
  type ImportOptionsResponse,
  type ImportStartRequest,
  type ImportSummary,
} from '@streaming-monorepo/web2-admin-common';

import type { StreamRow } from '../../types/index.js';
import { describeActor, type OperatorActor } from '../actor.js';
import { recordAudit, type AuditLog } from '../AuditLog.js';
import { ImportNotFoundError, ImportRefusedError, RequestShapeError } from '../errors/index.js';
import { formatBytes, statfsSpace, type DiskSpace } from '../export/ExportService.js';
import { Logger } from '../Logger.js';

import type { ImportJobs, ImportReceiver, ImportTargets } from './ImportService.js';
import type { ImportStore } from './ImportStore.js';

const logger = Logger.getInstance();

/** The share of the disk the import keeps free, as the export does. */
const DEFAULT_KEEP_FREE_FRACTION = 0.1;

/** How far back the receiving rate looks: the parts of the last half minute. */
const DEFAULT_RATE_WINDOW_MS = 30_000;

const BATCH_ID = /^[0-9a-f]{64}$/;
const UUID_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A part sent at another offset than the one the server holds: answered 409 with the offset the next part starts at. */
export class ImportOffsetError extends Error {
  constructor(readonly bytesReceived: number) {
    super(`The next part of the file starts at byte ${bytesReceived}.`);
    this.name = 'ImportOffsetError';
  }
}

/** What receiving asks of the import job, `ImportService`: the options, the import as a user sees it, and the wake. */
export interface ImportReceivingJob {
  optionsFor(streamId: string, userId: string | null): Promise<ImportOptionsResponse>;
  current(userId: string | null): Promise<ImportSummary | null>;
  importHoldingPlace(): Promise<string | null>;
  /** The file is whole: the import moves to `checking` and the job starts. */
  fileReceived(importId: string): Promise<void>;
}

export interface ImportReceivingPorts {
  store: Pick<ImportStore, 'get' | 'create' | 'countPart'>;
  streams: { findById(id: string): Promise<StreamRow | null> };
  targets: Pick<ImportTargets, 'stamp'>;
  jobs: Pick<ImportJobs, 'exportHoldingPlace' | 'archiveHoldingPlace'>;
  job: ImportReceivingJob;
  /** The brand key's address as it is now: the owner an import signs as. */
  feedOwner(): string;
  audit: AuditLog;
}

export interface ImportReceivingOptions {
  /** `EXPORT_DIR`: the buffer the import shares with the export. */
  dir: string;
  /** `IMPORT_MAX_BYTES`: a lower limit on the file than the disk's, or null for none. */
  maxBytes?: number | null;
  /** The share of the disk kept free, a tenth unless set. */
  keepFreeFraction?: number;
  /** How the room on the disk is read: statfs on `dir` unless set. */
  disk?: DiskSpace;
  rateWindowMs?: number;
  now?: () => Date;
}

/**
 * Receiving an upload: the start, the file's parts into the buffer, and the move to `checking` once the file is whole,
 * which wakes the job. Everything after that is the job's, `ImportService`. `docs/architecture/vod-upload.md`,
 * "Receiving the file", is the design.
 *
 * - A start is refused for what the job's options refuse, in the job's order, then for a file larger than the server
 *   takes now (`too_large`), a disk it cannot read (`disk`), and an archive stamp the manager does not list as writable
 *   (`no_stamp`). It deletes a done import's folder and the kept export's, and makes the import's own with an empty
 *   `upload`.
 * - A part lands at the offset the server holds and nowhere else. It is written into `upload` at that offset, then
 *   counted, and the file is cut back to what the row holds when the row did not move. One part of an import is written
 *   at a time.
 */
export class ImportReceiving implements ImportReceiver {
  private readonly keepFreeFraction: number;
  private readonly disk: DiskSpace;
  private readonly rateWindowMs: number;
  private readonly now: () => Date;
  /** The part being written of each import, which the next one waits for. */
  private readonly writing = new Map<string, Promise<unknown>>();
  /** The parts received of each import in the rate's window: when each landed and its bytes. */
  private readonly arrivals = new Map<string, Array<{ at: number; bytes: number }>>();

  constructor(
    private readonly ports: ImportReceivingPorts,
    private readonly options: ImportReceivingOptions,
  ) {
    this.keepFreeFraction = options.keepFreeFraction ?? DEFAULT_KEEP_FREE_FRACTION;
    this.disk = options.disk ?? statfsSpace;
    this.rateWindowMs = options.rateWindowMs ?? DEFAULT_RATE_WINDOW_MS;
    this.now = options.now ?? (() => new Date());
  }

  /**
   * The largest file a start takes now: the disk's free bytes above the tenth it keeps free, halved, since the buffer
   * holds the file and one quality's segments beside it, and `IMPORT_MAX_BYTES` when that is set and smaller. Null when
   * the disk cannot be read.
   */
  async maxBytes(): Promise<number | null> {
    let room: { free: number; total: number };
    try {
      await mkdir(this.options.dir, { recursive: true });
      room = await this.disk.space(this.options.dir);
    } catch {
      return null;
    }
    const disk = Math.max(0, Math.floor((room.free - room.total * this.keepFreeFraction) / 2));
    const limit = this.options.maxBytes ?? null;
    return limit !== null && limit < disk ? limit : disk;
  }

  /** The bytes a second the file arrived at over the last parts, or null with fewer than two in the window. */
  bytesPerSecond(importId: string): number | null {
    const recent = this.recentArrivals(importId);
    if (recent.length < 2) return null;
    const seconds = (recent[recent.length - 1]!.at - recent[0]!.at) / 1000;
    if (seconds <= 0) return null;
    // The first part's bytes arrived before the window opened.
    const bytes = recent.slice(1).reduce((sum, arrival) => sum + arrival.bytes, 0);
    return bytes / seconds;
  }

  async start(actor: OperatorActor, streamId: string, request: ImportStartRequest): Promise<ImportSummary | null> {
    const options = await this.ports.job.optionsFor(streamId, actor.userId);
    if (options.refusal) throw new ImportRefusedError(options.refusal.problem, options.refusal.message);
    const qualities = checkedQualities(request.qualities, options);

    const batchId = request.batchId.replace(/^0x/i, '').toLowerCase();
    if (!BATCH_ID.test(batchId))
      throw new ImportRefusedError('no_stamp', 'An archive stamp is named by 64 hex digits.');
    const stamp = await this.ports.targets.stamp(batchId);
    if (!stamp || stamp.problem) {
      throw new ImportRefusedError(
        'no_stamp',
        `${stamp?.problem ?? 'The manager lists no such archive stamp.'} Choose another stamp.`,
      );
    }

    const maxBytes = await this.maxBytes();
    if (maxBytes === null) {
      throw new ImportRefusedError('disk', 'The folder uploads are kept in cannot be used. Check the server’s disk.');
    }
    if (request.file.sizeBytes > maxBytes) {
      throw new ImportRefusedError(
        'too_large',
        `The file is ${formatBytes(request.file.sizeBytes)}, and the server takes ${formatBytes(maxBytes)} now.`,
      );
    }

    const stream = await this.ports.streams.findById(streamId);
    const startedAt = this.now();
    const publishWhenDone = request.publishWhenDone === true;
    const created = await this.ports.store.create({
      id: randomUUID(),
      streamId,
      file: request.file,
      batchId,
      feedOwner: this.ports.feedOwner().replace(/^0x/i, '').toLowerCase(),
      anchor: stream?.scheduled_start_time ?? startedAt,
      qualities,
      publishWhenDone,
      startedByUserId: actor.userId,
      startedBy: describeActor(actor),
    });
    if ('refused' in created) {
      const holder =
        created.refused === 'import'
          ? await this.ports.job.importHoldingPlace()
          : created.refused === 'export'
            ? await this.ports.jobs.exportHoldingPlace()
            : await this.ports.jobs.archiveHoldingPlace();
      throw new ImportRefusedError('busy', holder ?? 'Another upload, export or archive started first.');
    }

    const id = created.row.id;
    for (const replaced of [created.replacedImport, created.replacedExport]) {
      if (replaced) await this.removeFolder(replaced);
    }
    await this.emptyUpload(id);
    logger.info(
      `[Import] ${describeActor(actor)} started uploading ${formatBytes(request.file.sizeBytes)} into "${options.title}"${
        created.replacedExport ? ', deleting the kept export' : ''
      }${publishWhenDone ? ', to be published when done' : ''}`,
    );
    await recordAudit(this.ports.audit, {
      actor,
      action: 'import.start',
      streamId,
      details: {
        importId: id,
        fileName: request.file.fileName,
        sizeBytes: request.file.sizeBytes,
        batchId,
        qualities,
        publishWhenDone,
        ...(created.replacedExport ? { replacedExport: created.replacedExport } : {}),
      },
    });
    return this.ports.job.current(actor.userId);
  }

  /**
   * One part of the file at `offset`. Answers the bytes the server holds after it. Refused with
   * {@link ImportOffsetError} at another offset than the one held, and as `not_now` for an import that is paused or past
   * receiving. The part that makes the file whole wakes the job.
   */
  async receivePart(importId: string, offset: number, part: Uint8Array): Promise<number> {
    if (part.length === 0 || part.length > IMPORT_PART_MAX_BYTES) {
      throw new RequestShapeError([`A part carries from 1 to ${IMPORT_PART_MAX_BYTES} bytes.`]);
    }
    const before = this.writing.get(importId) ?? Promise.resolve();
    const turn = before.catch(() => undefined).then(() => this.writePart(importId, offset, part));
    this.writing.set(importId, turn);
    try {
      return await turn;
    } finally {
      if (this.writing.get(importId) === turn) this.writing.delete(importId);
    }
  }

  private async writePart(importId: string, offset: number, part: Uint8Array): Promise<number> {
    const row = await this.ports.store.get();
    if (!row || row.id !== importId) throw new ImportNotFoundError(importId);
    if (row.state !== 'receiving') {
      throw new ImportRefusedError('not_now', 'The upload is not receiving its file now, so it takes no part.');
    }
    if (offset !== row.bytes_received) throw new ImportOffsetError(row.bytes_received);
    if (offset + part.length > row.size_bytes) {
      throw new RequestShapeError([`The part runs past the file's ${row.size_bytes} bytes.`]);
    }

    // Replace file deletes the folder, so it is made again when it is gone.
    const file = this.uploadPath(importId);
    await mkdir(path.dirname(file), { recursive: true });
    await (await open(file, 'a')).close();
    const handle = await open(file, 'r+');
    try {
      // Whatever lies past the offset is a part that was never counted.
      await handle.truncate(offset);
      await handle.write(part, 0, part.length, offset);
    } finally {
      await handle.close();
    }

    const held = await this.ports.store.countPart(importId, offset, part.length, this.now());
    if (held !== offset + part.length) {
      await truncate(file, held ?? offset).catch(() => undefined);
      if (held === null) {
        throw new ImportRefusedError('not_now', 'The upload is not receiving its file now, so it takes no part.');
      }
      throw new ImportOffsetError(held);
    }

    this.arrived(importId, part.length);
    if (held === row.size_bytes) {
      logger.info(`[Import] the last part of upload ${importId} arrived`);
      await this.ports.job.fileReceived(importId);
    }
    return held;
  }

  private arrived(importId: string, bytes: number): void {
    const recent = this.recentArrivals(importId);
    recent.push({ at: this.now().getTime(), bytes });
    this.arrivals.set(importId, recent);
  }

  private recentArrivals(importId: string): Array<{ at: number; bytes: number }> {
    const since = this.now().getTime() - this.rateWindowMs;
    return (this.arrivals.get(importId) ?? []).filter((arrival) => arrival.at >= since);
  }

  private uploadPath(id: string): string {
    return path.join(this.options.dir, id, 'upload');
  }

  private async emptyUpload(id: string): Promise<void> {
    await mkdir(path.join(this.options.dir, id), { recursive: true });
    await (await open(this.uploadPath(id), 'w')).close();
  }

  private async removeFolder(id: string): Promise<void> {
    if (!UUID_NAME.test(id)) return;
    await rm(path.join(this.options.dir, id), { recursive: true, force: true });
  }
}

/**
 * The qualities a start names, in the order the job writes them: the file's own first, then the rest as the options
 * list them. Refused unless they hold the file's own, name each once, and name only what the options offer.
 */
function checkedQualities(named: readonly string[], options: ImportOptionsResponse): string[] {
  const offered = options.qualities.map((quality) => quality.name);
  const problems: string[] = [];
  for (const required of options.qualities.filter((quality) => quality.required)) {
    if (!named.includes(required.name)) problems.push(`qualities must include ${required.name}`);
  }
  if (new Set(named).size !== named.length) problems.push('qualities must name each quality once');
  const unknown = named.filter((name) => !offered.includes(name));
  if (unknown.length > 0) problems.push(`qualities names what the upload does not offer: ${unknown.join(', ')}`);
  if (problems.length > 0) throw new RequestShapeError(problems);
  return offered.filter((name) => named.includes(name));
}
