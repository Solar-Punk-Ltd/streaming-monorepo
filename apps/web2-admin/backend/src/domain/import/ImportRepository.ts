import type { ImportFile, ImportFileCheck, ImportPauseReason } from '@streaming-monorepo/web2-admin-common';
import type { Pool, PoolClient } from 'pg';

import { ImportRefusedError } from '../errors/index.js';
import {
  ARCHIVE_HOLDS_PLACE_SQL,
  EXPORT_HOLDS_PLACE_SQL,
  IMPORT_HOLDS_PLACE_SQL,
  JOB_FOLDER_IDS_SQL,
  TAKE_JOB_PLACE_LOCK_SQL,
} from '../jobPlace.js';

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
} from './ImportStore.js';

const UNIQUE_VIOLATION = '23505';

/** The states an import works in, which a pause takes it out of. */
const WORKING_STATES: readonly ImportWorkingState[] = ['receiving', 'checking', 'preparing', 'writing', 'verifying'];

/** What a quality's reset clears: everything it did and read of its segments. Its plan stays. */
const RESET_QUALITY_SET = `state = 'waiting', prepared_seconds = 0, segments_total = NULL, bytes = NULL,
  tag_uid = NULL, posts = 0, chunks_posted = 0, chunks_synced = 0, bandwidth = NULL, avg_bandwidth = NULL,
  manifest_index = NULL, bucket_sum_before = NULL`;

/** `ImportQualityProgress` field → column. */
const PROGRESS_COLUMNS: ReadonlyArray<[keyof ImportQualityProgress, string]> = [
  ['state', 'state'],
  ['preparedSeconds', 'prepared_seconds'],
  ['segmentsTotal', 'segments_total'],
  ['bytes', 'bytes'],
  ['tagUid', 'tag_uid'],
  ['posts', 'posts'],
  ['chunksPosted', 'chunks_posted'],
  ['chunksSynced', 'chunks_synced'],
  ['bandwidth', 'bandwidth'],
  ['avgBandwidth', 'avg_bandwidth'],
  ['manifestIndex', 'manifest_index'],
  ['bucketSumBefore', 'bucket_sum_before'],
];

async function inTransaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Thrown inside a transaction to roll it back and answer false. */
class NotApplied extends Error {}

/**
 * The import's store in Postgres (migrations 040 and 042): the one row of `stream_imports`, its qualities, its ledger and the
 * dismissals. `docs/architecture/vod-upload.md` is the design and `ImportStore` the port; every state move is one
 * conditional statement, so a user's action and the job's own move never both apply.
 */
export class ImportRepository implements ImportStore {
  constructor(private readonly pool: Pool) {}

  async get(): Promise<ImportRow | null> {
    const result = await this.pool.query<ImportRow>('SELECT * FROM stream_imports LIMIT 1');
    return result.rows[0] ? rowOf(result.rows[0]) : null;
  }

  async view(userId: string | null): Promise<ImportView | null> {
    const result = await this.pool.query<
      ImportRow & { stream_title: string; stream_status: ImportView['stream_status']; dismissed: boolean }
    >(
      `SELECT i.*, s.title AS stream_title, s.status AS stream_status,
              ($1::uuid IS NOT NULL AND EXISTS (
                SELECT 1 FROM stream_import_dismissals d WHERE d.import_id = i.id AND d.user_id = $1::uuid
              )) AS dismissed
         FROM stream_imports i
         JOIN streams s ON s.id = i.stream_id
        LIMIT 1`,
      [userId],
    );
    const row = result.rows[0];
    if (!row) return null;
    const { stream_title, stream_status, dismissed, ...rest } = row;
    return {
      ...rowOf(rest as ImportRow),
      stream_title,
      stream_status,
      dismissed,
      qualities: await this.qualities(row.id),
    };
  }

  async qualities(id: string): Promise<ImportQualityRow[]> {
    const result = await this.pool.query<ImportQualityRow>(
      'SELECT * FROM stream_import_qualities WHERE import_id = $1 ORDER BY position',
      [id],
    );
    return result.rows;
  }

  async segments(id: string, quality: string): Promise<ImportSegmentRow[]> {
    const result = await this.pool.query<ImportSegmentRow>(
      `SELECT import_id, quality, sequence, reference, bytes, duration_seconds
         FROM stream_import_segments
        WHERE import_id = $1 AND quality = $2
        ORDER BY sequence`,
      [id, quality],
    );
    return result.rows;
  }

  /**
   * Under the job place's lock: refused while an export, an archive or an import holds the place, and otherwise the kept
   * export's row and a done import's row are deleted, the import and its qualities inserted, and the stream given the
   * import's feed owner, all in one transaction. A stream that holds a recording, or is no upload stream, is refused
   * as `has_recording` with nothing written: the start looked before, so only a race reaches it.
   */
  async create(input: NewImport): Promise<ImportCreated> {
    try {
      return await inTransaction(this.pool, async (client) => {
        await client.query(TAKE_JOB_PLACE_LOCK_SQL);
        if ((await client.query(EXPORT_HOLDS_PLACE_SQL)).rowCount) return { refused: 'export' as const };
        if ((await client.query(ARCHIVE_HOLDS_PLACE_SQL)).rowCount) return { refused: 'archive' as const };
        if ((await client.query(IMPORT_HOLDS_PLACE_SQL)).rowCount) return { refused: 'import' as const };

        const owned = await client.query(
          `UPDATE streams SET owner = $1, updated_at = NOW()
            WHERE id = $2 AND upload AND manifest_index IS NULL`,
          [input.feedOwner, input.streamId],
        );
        if (owned.rowCount !== 1) {
          throw new ImportRefusedError(
            'has_recording',
            'This stream holds its recording already, or takes no upload. Another video is another stream.',
          );
        }

        const keptExport = await client.query<{ id: string }>(
          `DELETE FROM stream_exports WHERE state = 'done' RETURNING id`,
        );
        const doneImport = await client.query<{ id: string }>(
          `DELETE FROM stream_imports WHERE state = 'done' RETURNING id`,
        );
        const inserted = await client.query<ImportRow>(
          `INSERT INTO stream_imports
             (id, stream_id, file_name, size_bytes, last_modified, batch_id, feed_owner, anchor,
              started_by_user_id, started_by, publish_when_done)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           RETURNING *`,
          [
            input.id,
            input.streamId,
            input.file.fileName,
            input.file.sizeBytes,
            input.file.lastModified,
            input.batchId,
            input.feedOwner,
            input.anchor,
            input.startedByUserId,
            input.startedBy,
            input.publishWhenDone,
          ],
        );
        for (const [position, name] of input.qualities.entries()) {
          await client.query(`INSERT INTO stream_import_qualities (import_id, name, position) VALUES ($1, $2, $3)`, [
            input.id,
            name,
            position,
          ]);
        }
        return {
          row: rowOf(inserted.rows[0]!),
          replacedImport: doneImport.rows[0]?.id ?? null,
          replacedExport: keptExport.rows[0]?.id ?? null,
        };
      });
    } catch (error) {
      // The one-row slot: another start's insert landed first.
      if ((error as { code?: string }).code === UNIQUE_VIOLATION) return { refused: 'import' };
      throw error;
    }
  }

  async countPart(id: string, offset: number, length: number, at: Date): Promise<number | null> {
    const moved = await this.pool.query<{ bytes_received: number }>(
      `UPDATE stream_imports
          SET bytes_received = bytes_received + $3, last_part_at = $4, updated_at = NOW()
        WHERE id = $1 AND state = 'receiving' AND bytes_received = $2 AND $2::bigint + $3 <= size_bytes
        RETURNING bytes_received`,
      [id, offset, length, at],
    );
    if (moved.rows[0]) return moved.rows[0].bytes_received;
    const held = await this.pool.query<{ bytes_received: number }>(
      `SELECT bytes_received FROM stream_imports WHERE id = $1 AND state = 'receiving'`,
      [id],
    );
    return held.rows[0]?.bytes_received ?? null;
  }

  async replaceFile(id: string, file: ImportFile): Promise<ImportRow | null> {
    const result = await this.pool.query<ImportRow>(
      `UPDATE stream_imports
          SET file_name = $2, size_bytes = $3, last_modified = $4, bytes_received = 0, last_part_at = NULL,
              state = 'receiving', pause_reason = NULL, paused_in = NULL, pause_message = NULL, paused_at = NULL,
              checked = NULL, duration_seconds = NULL, updated_at = NOW()
        WHERE id = $1 AND (state = 'receiving' OR (state = 'paused' AND pause_reason = 'file'))
        RETURNING *`,
      [id, file.fileName, file.sizeBytes, file.lastModified],
    );
    return result.rows[0] ? rowOf(result.rows[0]) : null;
  }

  async move(id: string, from: ImportWorkingState, to: ImportWorkingState): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE stream_imports SET state = $3, updated_at = NOW() WHERE id = $1 AND state = $2`,
      [id, from, to],
    );
    return result.rowCount === 1;
  }

  async pause(id: string, reason: ImportPauseReason, message: string, at: Date): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE stream_imports
          SET paused_in = state, state = 'paused', pause_reason = $2, pause_message = $3, paused_at = $4,
              updated_at = NOW()
        WHERE id = $1 AND state = ANY($5::text[])`,
      [id, reason, message, at, WORKING_STATES],
    );
    return result.rowCount === 1;
  }

  async resume(id: string, to?: ImportWorkingState): Promise<ImportRow | null> {
    const result = await this.pool.query<ImportRow>(
      `UPDATE stream_imports
          SET state = COALESCE($2, paused_in), pause_reason = NULL, paused_in = NULL, pause_message = NULL,
              paused_at = NULL, updated_at = NOW()
        WHERE id = $1 AND state = 'paused' AND paused_in IS NOT NULL
        RETURNING *`,
      [id, to ?? null],
    );
    return result.rows[0] ? rowOf(result.rows[0]) : null;
  }

  async saveCheck(id: string, check: ImportFileCheck, plans: readonly ImportQualityPlan[]): Promise<void> {
    await inTransaction(this.pool, async (client) => {
      await client.query(
        `UPDATE stream_imports SET checked = $2::jsonb, duration_seconds = $3, updated_at = NOW() WHERE id = $1`,
        [id, JSON.stringify(check), check.durationSeconds],
      );
      // The ledger rows of the qualities left out go with their rows (ON DELETE CASCADE).
      await client.query(`DELETE FROM stream_import_qualities WHERE import_id = $1 AND NOT (name = ANY($2::text[]))`, [
        id,
        plans.map((plan) => plan.name),
      ]);
      for (const plan of plans) {
        await client.query(
          `UPDATE stream_import_qualities
              SET rendition = $3, made_by = $4, width = $5, height = $6, feed_topic = $7
            WHERE import_id = $1 AND name = $2`,
          [id, plan.name, plan.rendition, plan.madeBy, plan.width, plan.height, plan.feedTopic],
        );
      }
    });
  }

  async saveQuality(id: string, quality: string, progress: ImportQualityProgress): Promise<void> {
    const values: unknown[] = [id, quality];
    const sets: string[] = [];
    for (const [field, column] of PROGRESS_COLUMNS) {
      const value = progress[field];
      if (value === undefined) continue;
      values.push(value);
      sets.push(`${column} = $${values.length}`);
    }
    if (sets.length === 0) return;
    await this.pool.query(
      `UPDATE stream_import_qualities SET ${sets.join(', ')} WHERE import_id = $1 AND name = $2`,
      values,
    );
  }

  async addSegment(segment: ImportSegmentRow): Promise<void> {
    await this.pool.query(
      `INSERT INTO stream_import_segments (import_id, quality, sequence, reference, bytes, duration_seconds)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (import_id, quality, sequence) DO NOTHING`,
      [
        segment.import_id,
        segment.quality,
        segment.sequence,
        segment.reference.toLowerCase(),
        segment.bytes,
        segment.duration_seconds,
      ],
    );
  }

  async resetQuality(id: string, quality: string): Promise<void> {
    await inTransaction(this.pool, async (client) => {
      await client.query(`DELETE FROM stream_import_segments WHERE import_id = $1 AND quality = $2`, [id, quality]);
      await client.query(`UPDATE stream_import_qualities SET ${RESET_QUALITY_SET} WHERE import_id = $1 AND name = $2`, [
        id,
        quality,
      ]);
    });
  }

  async changeStamp(id: string, batchId: string): Promise<void> {
    await inTransaction(this.pool, async (client) => {
      await client.query(`UPDATE stream_imports SET batch_id = $2, updated_at = NOW() WHERE id = $1`, [id, batchId]);
      await client.query(`DELETE FROM stream_import_segments WHERE import_id = $1`, [id]);
      await client.query(`UPDATE stream_import_qualities SET ${RESET_QUALITY_SET} WHERE import_id = $1`, [id]);
    });
  }

  async keptFolders(): Promise<string[]> {
    const result = await this.pool.query<{ id: string }>(JOB_FOLDER_IDS_SQL);
    return result.rows.map((row) => row.id);
  }

  async finish(input: ImportFinish): Promise<boolean> {
    try {
      return await inTransaction(this.pool, async (client) => {
        const done = await client.query<{ stream_id: string; batch_id: string; feed_owner: string }>(
          `UPDATE stream_imports SET state = 'done', finished_at = $2, updated_at = NOW()
            WHERE id = $1 AND state = 'verifying'
            RETURNING stream_id, batch_id, feed_owner`,
          [input.id, input.at],
        );
        const imported = done.rows[0];
        if (!imported) throw new NotApplied();
        const stream = await client.query(
          `UPDATE streams SET manifest_index = $2, duration_seconds = $3, ended_at = $4, updated_at = NOW()
            WHERE id = $1 AND manifest_index IS NULL`,
          [imported.stream_id, input.manifestIndex, input.durationSeconds, input.at],
        );
        if (stream.rowCount !== 1) throw new NotApplied();

        const ladder = input.qualities.length > 1;
        for (const quality of input.qualities) {
          await client.query(
            `UPDATE stream_import_qualities SET state = 'done', manifest_index = $3 WHERE import_id = $1 AND name = $2`,
            [input.id, quality.name, quality.manifestIndex],
          );
          if (ladder) {
            await client.query(
              `INSERT INTO stream_renditions
                 (stream_id, name, width, height, topic, bandwidth, avg_bandwidth, manifest_index, duration_seconds,
                  updated_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())
               ON CONFLICT (stream_id, name) DO UPDATE
                  SET width = EXCLUDED.width, height = EXCLUDED.height, topic = EXCLUDED.topic,
                      bandwidth = EXCLUDED.bandwidth, avg_bandwidth = EXCLUDED.avg_bandwidth,
                      manifest_index = EXCLUDED.manifest_index, duration_seconds = EXCLUDED.duration_seconds,
                      updated_at = NOW()`,
              [
                imported.stream_id,
                quality.rendition,
                quality.width,
                quality.height,
                quality.feedTopic,
                Math.round(quality.bandwidth),
                Math.round(quality.avgBandwidth),
                quality.manifestIndex,
                quality.durationSeconds,
              ],
            );
          }
          await client.query(
            `INSERT INTO stream_archives
               (stream_id, rendition, batch_id, feed_owner, feed_topic, manifest_index, state, segments, chunks, bytes,
                bucket_sum_before, bucket_sum_after, completed_at, completed_by_user_id, completed_by)
             VALUES ($1, $2, $3, $4, $5, $6, 'complete', $7, $8, $9, $10, $11, $12, $13, $14)
             ON CONFLICT (stream_id, rendition, batch_id) DO UPDATE SET
               feed_owner = EXCLUDED.feed_owner, feed_topic = EXCLUDED.feed_topic,
               manifest_index = EXCLUDED.manifest_index, state = 'complete', segments = EXCLUDED.segments,
               chunks = EXCLUDED.chunks, bytes = EXCLUDED.bytes, bucket_sum_before = EXCLUDED.bucket_sum_before,
               bucket_sum_after = EXCLUDED.bucket_sum_after, completed_at = EXCLUDED.completed_at,
               completed_by_user_id = EXCLUDED.completed_by_user_id, completed_by = EXCLUDED.completed_by,
               updated_at = NOW()`,
            [
              imported.stream_id,
              quality.rendition,
              imported.batch_id,
              imported.feed_owner,
              quality.feedTopic,
              quality.manifestIndex,
              quality.segments,
              quality.chunks,
              quality.bytes,
              quality.bucketSumBefore,
              quality.bucketSumAfter,
              input.at,
              input.completedByUserId,
              input.completedBy,
            ],
          );
        }
        return true;
      });
    } catch (error) {
      if (error instanceof NotApplied) return false;
      throw error;
    }
  }

  async remove(id: string): Promise<void> {
    // The qualities, the ledger and the dismissals go with the row.
    await this.pool.query('DELETE FROM stream_imports WHERE id = $1', [id]);
  }

  /** Only a finished import's widget is closed, as `InMemoryImportStore` holds it. */
  async dismiss(id: string, userId: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO stream_import_dismissals (import_id, user_id)
       SELECT id, $2 FROM stream_imports WHERE id = $1 AND state = 'done'
       ON CONFLICT DO NOTHING`,
      [id, userId],
    );
  }
}

/** The row without the one-row slot column, which no reader of the port takes. */
function rowOf(row: ImportRow & { slot?: boolean }): ImportRow {
  const { slot: _slot, ...rest } = row;
  return rest;
}
