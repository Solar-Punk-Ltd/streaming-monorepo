/**
 * The import writer's fakes: the slice of the import's store it uses, in memory, its quality rows, and a quality cut
 * into tiny segment files on disk as the media module leaves one, each segment's bytes its own so a segment read
 * back can be told from every other.
 */
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { SegmentedRung } from '../../../src/domain/import/ImportMedia.js';
import type {
  ImportQualityProgress,
  ImportQualityRow,
  ImportSegmentRow,
} from '../../../src/domain/import/ImportStore.js';
import type { RecordingWriterStore } from '../../../src/domain/import/RecordingWriter.js';

export class InMemoryImportStore implements RecordingWriterStore {
  readonly qualities = new Map<string, ImportQualityRow>();
  readonly ledger = new Map<string, ImportSegmentRow[]>();

  put(row: ImportQualityRow): ImportQualityRow {
    this.qualities.set(`${row.import_id}/${row.name}`, { ...row });
    return this.row(row.import_id, row.name);
  }

  /** The quality's row as it now stands. */
  row(importId: string, name: string): ImportQualityRow {
    const row = this.qualities.get(`${importId}/${name}`);
    if (!row) throw new Error(`no quality ${name}`);
    return { ...row };
  }

  async segments(id: string, quality: string): Promise<ImportSegmentRow[]> {
    return [...(this.ledger.get(`${id}/${quality}`) ?? [])]
      .sort((a, b) => a.sequence - b.sequence)
      .map((row) => ({ ...row }));
  }

  async addSegment(segment: ImportSegmentRow): Promise<void> {
    const key = `${segment.import_id}/${segment.quality}`;
    const rows = this.ledger.get(key) ?? [];
    if (rows.some((row) => row.sequence === segment.sequence)) return;
    rows.push({ ...segment });
    this.ledger.set(key, rows);
  }

  async saveQuality(id: string, quality: string, progress: ImportQualityProgress): Promise<void> {
    const row = this.qualities.get(`${id}/${quality}`);
    if (!row) throw new Error(`no quality ${quality}`);
    if (progress.tagUid !== undefined) row.tag_uid = progress.tagUid;
    if (progress.posts !== undefined) row.posts = progress.posts;
    if (progress.manifestIndex !== undefined) row.manifest_index = progress.manifestIndex;
  }
}

/** A quality's row as the check leaves it: planned, nothing posted. */
export function qualityRow(
  importId: string,
  name: string,
  position: number,
  fields: Partial<ImportQualityRow> = {},
): ImportQualityRow {
  return {
    import_id: importId,
    name,
    position,
    rendition: name,
    made_by: position === 0 ? 'copy' : 'transcode',
    width: null,
    height: null,
    feed_topic: null,
    state: 'writing',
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
    ...fields,
  };
}

/** The bytes of one segment: distinct for every quality and place, and a few hundred bytes long. */
export function segmentBytes(quality: string, sequence: number): Uint8Array {
  return new Uint8Array(Buffer.from(`${quality}#${sequence}:`.repeat(40 + sequence)));
}

/** A quality cut into `durations.length` segment files in a folder of its own, as `ImportMedia.segment` answers one. */
export async function cutRung(
  name: string,
  width: number,
  height: number,
  durations: readonly number[],
): Promise<SegmentedRung> {
  const folder = await mkdtemp(path.join(tmpdir(), `import-${name}-`));
  const segments: SegmentedRung['segments'] = [];
  for (const [at, duration] of durations.entries()) {
    const file = path.join(folder, `segment-${at}.ts`);
    const bytes = segmentBytes(name, at);
    await writeFile(file, bytes);
    segments.push({ file, duration, bytes: bytes.length });
  }
  return {
    name,
    width,
    height,
    copied: false,
    playlist: path.join(folder, 'index.m3u8'),
    segments,
    duration: durations.reduce((sum, value) => sum + value, 0),
    bandwidth: 1_000_000 + height,
    avgBandwidth: 800_000 + height,
  };
}
