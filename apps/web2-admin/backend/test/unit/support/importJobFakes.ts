import { createHash } from 'node:crypto';
import { access, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import type {
  ImportFile,
  ImportFileCheck,
  ImportPauseReason,
  ImportState,
} from '@streaming-monorepo/web2-admin-common';

import type { TagReading } from '../../../src/domain/archive/ArchiveNode.js';
import type {
  ImportMedia,
  LadderRung,
  SegmentedRung,
  SegmentOptions,
  SegmentResult,
  VideoProbe,
} from '../../../src/domain/import/ImportMedia.js';
import type { ImportFeedSlot, ImportNode } from '../../../src/domain/import/ImportNode.js';
import type { Actor } from '../../../src/domain/actor.js';
import type { ImportPublisher, ImportStamp, ImportTargets } from '../../../src/domain/import/ImportService.js';
import type { PublishOutcome } from '../../../src/domain/PublishService.js';
import type {
  ImportCreated,
  ImportFinish,
  ImportQualityPlan,
  ImportQualityProgress,
  ImportQualityRow,
  ImportRow,
  ImportSegmentRow,
  ImportStore,
  ImportView,
  ImportWorkingState,
  NewImport,
} from '../../../src/domain/import/ImportStore.js';
import { planRung } from '../../../src/domain/import/plan.js';
import type { FakeStreams } from './exportFakes.js';

/**
 * Fakes for the import job: the whole import store, ffprobe and ffmpeg, the media module's decisions, a Bee node, and
 * the catalogue node and its stamps, in memory. The recording writer is the real one, over the fake node and store.
 */

const WORKING: readonly ImportState[] = ['receiving', 'checking', 'preparing', 'writing', 'verifying'];

/** A save of a cut's progress alone, or of a tag's counts alone. */
function progressAlone(progress: ImportQualityProgress): boolean {
  const fields = Object.entries(progress)
    .filter(([, value]) => value !== undefined)
    .map(([field]) => field)
    .sort()
    .join(',');
  return fields === 'preparedSeconds' || fields === 'chunksPosted,chunksSynced';
}

/** A gate a fake call waits at until `open()`, which a test opens; an aborted signal lets the call go with an error. */
export class Gate {
  private release: (() => void) | null = null;
  private readonly opened: Promise<void>;
  /** How many calls are waiting at it now. */
  waiting = 0;

  constructor() {
    this.opened = new Promise((resolve) => {
      this.release = resolve;
    });
  }

  open(): void {
    this.release?.();
  }

  async pass(signal?: AbortSignal): Promise<void> {
    this.waiting += 1;
    try {
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(signal.reason ?? new Error('aborted'));
          return;
        }
        const onAbort = () => reject(signal?.reason ?? new Error('aborted'));
        signal?.addEventListener('abort', onAbort, { once: true });
        void this.opened.then(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        });
      });
    } finally {
      this.waiting -= 1;
    }
  }
}

/** The SQL of the import's store, in memory: one row, its qualities and its ledger, moves conditional on the state. */
export class InMemoryImportStore implements ImportStore {
  /** The export whose row holds a folder in the buffer, which `keptFolders` names beside the import's. */
  exportId: string | null = null;
  row: ImportRow | null = null;
  qualityRows: ImportQualityRow[] = [];
  ledger: ImportSegmentRow[] = [];
  readonly dismissals = new Set<string>();
  /** What the last step was given, when it ran. */
  finished: ImportFinish | null = null;
  /** The qualities `resetQuality` was asked for, in order. */
  readonly resets: string[] = [];
  /**
   * How long a save of a cut's progress or a tag's counts alone takes to land, as on a busy database: one of
   * `preparedSeconds` alone, or of `chunksPosted` and `chunksSynced` alone. Every other save lands at once.
   */
  slowProgressMs = 0;
  /** Every save of a quality that landed, in the order it landed. */
  readonly saves: Array<{ quality: string; progress: ImportQualityProgress }> = [];

  constructor(private readonly streams: FakeStreams) {}

  /** An import of `stream`, as a start makes it, with `qualities` named, the file's own first. */
  seed(input: {
    id: string;
    streamId: string;
    file?: ImportFile;
    batchId: string;
    feedOwner: string;
    anchor: Date;
    qualities: readonly string[];
    state?: ImportState;
    received?: number;
    /** Whether the start chose to publish the stream once the import is done; false unless given. */
    publishWhenDone?: boolean;
  }): ImportRow {
    const file = input.file ?? { fileName: 'talk.mp4', sizeBytes: 4000, lastModified: 1_760_000_000_000 };
    const now = new Date('2026-11-30T12:00:00.000Z');
    this.row = {
      id: input.id,
      stream_id: input.streamId,
      file_name: file.fileName,
      size_bytes: file.sizeBytes,
      last_modified: file.lastModified,
      bytes_received: input.received ?? file.sizeBytes,
      last_part_at: now,
      batch_id: input.batchId,
      feed_owner: input.feedOwner,
      anchor: input.anchor,
      state: input.state ?? 'receiving',
      pause_reason: null,
      paused_in: null,
      pause_message: null,
      paused_at: null,
      checked: null,
      duration_seconds: null,
      started_by_user_id: '00000000-0000-4000-8000-000000000001',
      started_by: 'test-operator',
      started_at: now,
      updated_at: now,
      finished_at: null,
      publish_when_done: input.publishWhenDone ?? false,
    };
    this.qualityRows = input.qualities.map((name, position) => emptyQuality(input.id, name, position));
    this.ledger = [];
    return { ...this.row };
  }

  async get(): Promise<ImportRow | null> {
    return this.row ? { ...this.row } : null;
  }

  async view(userId: string | null): Promise<ImportView | null> {
    if (!this.row) return null;
    const stream = this.streams.rows.get(this.row.stream_id);
    if (!stream) return null;
    return {
      ...this.row,
      stream_title: stream.title,
      stream_status: stream.status,
      qualities: (await this.qualities(this.row.id)).map((quality) => ({ ...quality })),
      dismissed: userId !== null && this.dismissals.has(`${this.row.id}:${userId}`),
    };
  }

  async qualities(id: string): Promise<ImportQualityRow[]> {
    if (!this.row || this.row.id !== id) return [];
    return this.qualityRows.map((quality) => ({ ...quality })).sort((a, b) => a.position - b.position);
  }

  async segments(id: string, quality: string): Promise<ImportSegmentRow[]> {
    return this.ledger
      .filter((segment) => segment.import_id === id && segment.quality === quality)
      .sort((a, b) => a.sequence - b.sequence)
      .map((segment) => ({ ...segment }));
  }

  async create(input: NewImport): Promise<ImportCreated> {
    if (this.row && this.row.state !== 'done') return { refused: 'import' };
    const replaced = this.row?.id ?? null;
    this.seed({ ...input, state: 'receiving', received: 0 });
    return { row: { ...this.row! }, replacedImport: replaced, replacedExport: null };
  }

  async countPart(id: string, offset: number, length: number, at: Date): Promise<number | null> {
    const row = this.row;
    if (!row || row.id !== id || row.state !== 'receiving') return null;
    if (row.bytes_received === offset && offset + length <= row.size_bytes) {
      row.bytes_received = offset + length;
      row.last_part_at = at;
    }
    return row.bytes_received;
  }

  async replaceFile(id: string, file: ImportFile): Promise<ImportRow | null> {
    const row = this.row;
    if (!row || row.id !== id) return null;
    if (!(row.state === 'receiving' || (row.state === 'paused' && row.pause_reason === 'file'))) return null;
    Object.assign(row, {
      file_name: file.fileName,
      size_bytes: file.sizeBytes,
      last_modified: file.lastModified,
      bytes_received: 0,
      state: 'receiving' as const,
      pause_reason: null,
      paused_in: null,
      pause_message: null,
      paused_at: null,
      checked: null,
      duration_seconds: null,
    });
    return { ...row };
  }

  async move(id: string, from: ImportWorkingState, to: ImportWorkingState): Promise<boolean> {
    const row = this.row;
    if (!row || row.id !== id || row.state !== from) return false;
    row.state = to;
    row.updated_at = new Date();
    return true;
  }

  async pause(id: string, reason: ImportPauseReason, message: string, at: Date): Promise<boolean> {
    const row = this.row;
    if (!row || row.id !== id || !WORKING.includes(row.state)) return false;
    row.paused_in = row.state as ImportWorkingState;
    row.state = 'paused';
    row.pause_reason = reason;
    row.pause_message = message;
    row.paused_at = at;
    return true;
  }

  async resume(id: string, to?: ImportWorkingState): Promise<ImportRow | null> {
    const row = this.row;
    if (!row || row.id !== id || row.state !== 'paused' || row.paused_in === null) return null;
    row.state = to ?? row.paused_in;
    row.pause_reason = null;
    row.paused_in = null;
    row.pause_message = null;
    row.paused_at = null;
    return { ...row };
  }

  async saveCheck(id: string, check: ImportFileCheck, plans: readonly ImportQualityPlan[]): Promise<void> {
    const row = this.row;
    if (!row || row.id !== id) return;
    row.checked = { ...check };
    row.duration_seconds = check.durationSeconds;
    const kept = new Set(plans.map((plan) => plan.name));
    this.qualityRows = this.qualityRows.filter((quality) => kept.has(quality.name));
    this.ledger = this.ledger.filter((segment) => segment.import_id !== id || kept.has(segment.quality));
    for (const plan of plans) {
      const quality = this.qualityRows.find((candidate) => candidate.name === plan.name)!;
      Object.assign(quality, {
        rendition: plan.rendition,
        made_by: plan.madeBy,
        width: plan.width,
        height: plan.height,
        feed_topic: plan.feedTopic,
      });
    }
  }

  async saveQuality(id: string, name: string, progress: ImportQualityProgress): Promise<void> {
    if (this.slowProgressMs > 0 && progressAlone(progress)) await delay(this.slowProgressMs);
    const quality = this.qualityRows.find((candidate) => candidate.import_id === id && candidate.name === name);
    if (!quality) return;
    this.saves.push({ quality: name, progress: { ...progress } });
    if (progress.state !== undefined) quality.state = progress.state;
    if (progress.preparedSeconds !== undefined) quality.prepared_seconds = progress.preparedSeconds;
    if (progress.segmentsTotal !== undefined) quality.segments_total = progress.segmentsTotal;
    if (progress.bytes !== undefined) quality.bytes = progress.bytes;
    if (progress.tagUid !== undefined) quality.tag_uid = progress.tagUid;
    if (progress.posts !== undefined) quality.posts = progress.posts;
    if (progress.chunksPosted !== undefined) quality.chunks_posted = progress.chunksPosted;
    if (progress.chunksSynced !== undefined) quality.chunks_synced = progress.chunksSynced;
    if (progress.bandwidth !== undefined) quality.bandwidth = progress.bandwidth;
    if (progress.avgBandwidth !== undefined) quality.avg_bandwidth = progress.avgBandwidth;
    if (progress.manifestIndex !== undefined) quality.manifest_index = progress.manifestIndex;
    if (progress.bucketSumBefore !== undefined) quality.bucket_sum_before = progress.bucketSumBefore;
    if (quality.state === 'done' && quality.manifest_index === null) {
      throw new Error(`stream_import_qualities_done_with_slot: ${name} is done with no slot`);
    }
  }

  async addSegment(segment: ImportSegmentRow): Promise<void> {
    const held = this.ledger.some(
      (row) =>
        row.import_id === segment.import_id && row.quality === segment.quality && row.sequence === segment.sequence,
    );
    if (!held) this.ledger.push({ ...segment });
  }

  async changeStamp(id: string, batchId: string): Promise<void> {
    const row = this.row;
    if (!row || row.id !== id) return;
    row.batch_id = batchId;
    for (const quality of this.qualityRows) this.clearQuality(quality);
    this.ledger = this.ledger.filter((segment) => segment.import_id !== id);
  }

  async resetQuality(id: string, name: string): Promise<void> {
    this.resets.push(name);
    const quality = this.qualityRows.find((candidate) => candidate.import_id === id && candidate.name === name);
    if (quality) this.clearQuality(quality);
    this.ledger = this.ledger.filter((segment) => !(segment.import_id === id && segment.quality === name));
  }

  async finish(input: ImportFinish): Promise<boolean> {
    const row = this.row;
    if (!row || row.id !== input.id || row.state !== 'verifying') return false;
    const stream = this.streams.rows.get(row.stream_id);
    if (!stream || stream.manifest_index !== null) return false;
    this.finished = input;
    stream.manifest_index = input.manifestIndex;
    stream.duration_seconds = input.durationSeconds;
    row.state = 'done';
    row.finished_at = input.at;
    return true;
  }

  async remove(id: string): Promise<void> {
    if (!this.row || this.row.id !== id) return;
    this.row = null;
    this.qualityRows = [];
    this.ledger = this.ledger.filter((segment) => segment.import_id !== id);
  }

  async dismiss(id: string, userId: string): Promise<void> {
    if (this.row?.id === id && this.row.state === 'done') this.dismissals.add(`${id}:${userId}`);
  }

  async keptFolders(): Promise<string[]> {
    return [this.exportId, this.row?.id ?? null].filter((id): id is string => id !== null);
  }

  private clearQuality(quality: ImportQualityRow): void {
    Object.assign(quality, {
      state: 'waiting' as const,
      prepared_seconds: 0,
      segments_total: null,
      bytes: null,
      tag_uid: null,
      posts: 0,
      chunks_posted: 0,
      chunks_synced: 0,
      bandwidth: null,
      avg_bandwidth: null,
      manifest_index: null,
      bucket_sum_before: null,
    });
  }
}

function emptyQuality(importId: string, name: string, position: number): ImportQualityRow {
  return {
    import_id: importId,
    name,
    position,
    rendition: null,
    made_by: null,
    width: null,
    height: null,
    feed_topic: null,
    state: 'waiting',
    prepared_seconds: 0,
    segments_total: null,
    bytes: null,
    tag_uid: null,
    posts: 0,
    chunks_posted: 0,
    chunks_synced: 0,
    bandwidth: null,
    avg_bandwidth: null,
    manifest_index: null,
    bucket_sum_before: null,
  };
}

/** What ffprobe reads of a 16:9 H.264 file that can be copied. */
export function videoProbe(
  over: Partial<VideoProbe> & { width?: number; height?: number; duration?: number } = {},
): VideoProbe {
  const { width = 1920, height = 1080, duration = 9.5, ...rest } = over;
  return {
    container: 'mov,mp4,m4a,3gp,3g2,mj2',
    duration,
    size: 4000,
    bitrate: 4_000_000,
    video: {
      codec: 'h264',
      profile: 'High',
      pixelFormat: 'yuv420p',
      width,
      height,
      rotation: 0,
      fps: 30,
      bitrate: 3_800_000,
      interlaced: false,
      keyframes: { count: 5, longestSegment: 2 },
    },
    audio: { codec: 'aac', profile: 'LC', sampleRate: 48_000, channels: 2, bitrate: 128_000 },
    copy: { possible: true, reason: null },
    ...rest,
  };
}

/** One call of `segment`: the rung, how it was cut, and what the buffer held when it began. */
export interface SegmentCall {
  rung: string;
  source: boolean;
  cuts: readonly number[] | undefined;
  /** The folders in the import's folder when the call began, the uploaded file and the records aside. */
  foldersBefore: string[];
}

/**
 * ffprobe and ffmpeg in memory. The file's own rung is cut into `sourceDurations`; a lower rung into one segment per
 * cut and one more, unless `segmentCounts` says otherwise. Every segment is a small file of its own bytes.
 */
export class FakeMedia implements ImportMedia {
  tools: string | null = null;
  probeResult: VideoProbe = videoProbe();
  probeError: Error | null = null;
  sourceDurations: number[] = [2, 2, 2, 2, 1.5];
  readonly segmentCounts = new Map<string, number>();
  /** Thrown by the next `segment` call, once. */
  failNext: Error | null = null;
  /** Held at by every `segment` call while set. */
  gate: Gate | null = null;
  /** What each rung is cut at, by its name, when the fake's own fit should not be used. */
  readonly sizes = new Map<string, { width: number; height: number }>();
  /** The variant every segment's bytes carry, so a cut made again can differ from the first. */
  variant = 0;
  /** What the cut's last progress report says, in seconds, when not the file's whole length. */
  progressSeconds: number | null = null;
  readonly calls: SegmentCall[] = [];
  readonly probes: string[] = [];

  async check(): Promise<string | null> {
    return this.tools;
  }

  async probe(file: string): Promise<VideoProbe> {
    this.probes.push(file);
    await access(file);
    if (this.probeError) throw this.probeError;
    return this.probeResult;
  }

  async segment(
    file: string,
    ladder: readonly LadderRung[],
    outDir: string,
    options: SegmentOptions = {},
  ): Promise<SegmentResult> {
    await access(file);
    const rung = ladder[0]!;
    const foldersBefore = (await readdir(outDir)).filter((name) => name !== 'upload' && !name.endsWith('.json')).sort();
    this.calls.push({ rung: rung.name, source: rung.source === true, cuts: options.cuts, foldersBefore });
    if (this.gate) await this.gate.pass(options.signal);
    if (this.failNext) {
      const failure = this.failNext;
      this.failNext = null;
      throw failure;
    }
    options.signal?.throwIfAborted();
    const durations = rung.source ? this.sourceDurations : this.lowerDurations(options.cuts, rung.name);
    const folder = path.join(outDir, rung.name);
    await mkdir(folder, { recursive: true });
    const segments: SegmentedRung['segments'] = [];
    for (const [n, duration] of durations.entries()) {
      const segmentFile = path.join(folder, `${rung.name}-${n}.ts`);
      const bytes = Buffer.from(`${rung.name} segment ${n} variant ${this.variant} `.repeat(40));
      await writeFile(segmentFile, bytes);
      segments.push({ file: segmentFile, duration, bytes: bytes.length });
    }
    const seconds = this.progressSeconds ?? this.probeResult.duration;
    options.onProgress?.({ seconds, fraction: seconds / this.probeResult.duration });
    // The media module's own decision, as the real cut makes it: copy or re-encode, and the picture size.
    const plan = planRung(this.probeResult, rung);
    const size = this.sizes.get(rung.name) ?? { width: plan.width, height: plan.height };
    return {
      rungs: [
        {
          name: rung.name,
          ...size,
          copied: plan.by === 'copy',
          playlist: path.join(folder, `${rung.name}.m3u8`),
          segments,
          duration: durations.reduce((sum, seconds) => sum + seconds, 0),
          bandwidth: rung.kbps * 1100,
          avgBandwidth: rung.kbps * 1000,
        },
      ],
    };
  }

  private lowerDurations(cuts: readonly number[] | undefined, name: string): number[] {
    const starts = [0, ...(cuts ?? [])];
    const end = this.sourceDurations.reduce((sum, seconds) => sum + seconds, 0);
    const durations = starts.map((start, at) => (starts[at + 1] ?? end) - start);
    const count = this.segmentCounts.get(name);
    return count === undefined ? durations : durations.slice(0, count);
  }
}

/** One post the node took: a segment's bytes or a playlist's text, under a batch and a tag. */
export interface NodePost {
  kind: 'segment' | 'playlist';
  batchId: string;
  tagUid: number;
  reference: string;
  slot?: ImportFeedSlot;
  text?: string;
}

/**
 * A Bee node in memory. A post splits into chunks a tag counts; `autoSync` pushes them at once, and `syncAll` pushes
 * what is waiting. `failPosts` says what the next posts do, one entry each.
 */
export class FakeNode implements ImportNode {
  readonly tags = new Map<number, TagReading>();
  readonly posts: NodePost[] = [];
  readonly bucketSums = new Map<string, number>();
  autoSync = true;
  /** What the next posts do, one per post, in order: throw the error, or go through for a null. */
  readonly failPosts: Array<Error | null> = [];
  /** Every post waits here while set, once `gateAfter` posts were taken. */
  gate: Gate | null = null;
  gateAfter = 0;
  private nextTag = 1;

  async createTag(): Promise<number> {
    const uid = this.nextTag++;
    this.tags.set(uid, { split: 0, seen: 0, stored: 0, sent: 0, synced: 0 });
    return uid;
  }

  async readTag(_url: string, uid: number): Promise<TagReading | null> {
    const tag = this.tags.get(uid);
    return tag ? { ...tag } : null;
  }

  async bucketSum(_url: string, batchId: string): Promise<number> {
    return this.bucketSums.get(batchId) ?? 0;
  }

  async postSegment(_url: string, batchId: string, tagUid: number, file: string, signal: AbortSignal): Promise<string> {
    await this.beforePost(signal);
    const bytes = await readFile(file);
    const reference = createHash('sha256').update(bytes).digest('hex');
    this.take(batchId, tagUid, Math.ceil(bytes.length / 4096) + 1);
    this.posts.push({ kind: 'segment', batchId, tagUid, reference });
    return reference;
  }

  async postPlaylist(
    _url: string,
    batchId: string,
    tagUid: number,
    slot: ImportFeedSlot,
    text: string,
    signal: AbortSignal,
  ): Promise<string> {
    await this.beforePost(signal);
    this.take(batchId, tagUid, text.length > 4096 ? 3 : 1);
    const reference = createHash('sha256').update(`${slot.topic}:${slot.index}`).digest('hex');
    this.posts.push({ kind: 'playlist', batchId, tagUid, reference, slot: { ...slot }, text });
    return reference;
  }

  /** Pushes everything the tags hold. */
  syncAll(): void {
    for (const tag of this.tags.values()) tag.synced = tag.split - tag.seen;
  }

  /** The node forgets a tag, as a node that lost its state does. */
  forget(uid: number): void {
    this.tags.delete(uid);
  }

  /** The node loses count of a tag: its split falls by `chunks`, under what the import saved after its last post. */
  loseCount(uid: number, chunks: number): void {
    const tag = this.tags.get(uid);
    if (!tag) return;
    tag.split = Math.max(0, tag.split - chunks);
    tag.synced = Math.min(tag.synced, tag.split);
  }

  segmentPosts(batchId?: string): NodePost[] {
    return this.posts.filter((post) => post.kind === 'segment' && (batchId === undefined || post.batchId === batchId));
  }

  playlistPosts(): NodePost[] {
    return this.posts.filter((post) => post.kind === 'playlist');
  }

  private async beforePost(signal: AbortSignal): Promise<void> {
    if (this.gate && this.posts.length >= this.gateAfter) await this.gate.pass(signal);
    signal.throwIfAborted();
    const failure = this.failPosts.shift();
    if (failure) throw failure;
  }

  private take(batchId: string, tagUid: number, chunks: number): void {
    const tag = this.tags.get(tagUid);
    if (!tag) throw new Error(`tag ${tagUid} is unknown`);
    tag.split += chunks;
    if (this.autoSync) tag.synced += chunks;
    this.bucketSums.set(batchId, (this.bucketSums.get(batchId) ?? 0) + chunks);
  }
}

/** The catalogue node, the archive stamps the manager lists, and the chequebook's reading, as a test sets them. */
export class FakeTargets implements ImportTargets {
  nodeProblem: string | null = null;
  readonly stamps = new Map<string, ImportStamp>();
  funds: string | null = null;

  async node(): Promise<{ beeApiUrl: string } | { problem: string }> {
    return this.nodeProblem ? { problem: this.nodeProblem } : { beeApiUrl: 'http://catalogue-node.test:1633' };
  }

  async stamp(batchId: string): Promise<ImportStamp | null> {
    return this.stamps.get(batchId) ?? null;
  }

  async fundsProblem(): Promise<string | null> {
    return this.funds;
  }

  async writableStamps(): Promise<number> {
    return [...this.stamps.values()].filter((stamp) => stamp.problem === null).length;
  }
}

/**
 * The publish the import calls once it is done, when the start chose to: each call is kept, and the stream turns
 * `vod` in `streams`, as a publish of a stream that holds its recording leaves it. With `failure` set, it throws that
 * and changes nothing.
 */
export class FakePublisher implements ImportPublisher {
  readonly calls: Array<{ actor: Actor; id: string }> = [];
  failure: Error | null = null;

  constructor(private readonly streams: FakeStreams) {}

  async publish(actor: Actor, id: string): Promise<PublishOutcome> {
    this.calls.push({ actor, id });
    if (this.failure) throw this.failure;
    const row = this.streams.rows.get(id)!;
    const stream = { ...row, status: 'vod' as const };
    this.streams.rows.set(id, stream);
    // The import reads nothing of the answer.
    return { stream } as unknown as PublishOutcome;
  }
}
