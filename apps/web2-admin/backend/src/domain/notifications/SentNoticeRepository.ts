import { NOTIFICATION_WAIT_SECONDS, type NotificationChannelKind } from '@streaming-monorepo/web2-admin-common';
import { Pool } from 'pg';

import type { SentNoticeQuery, SentNoticeRow, SentNoticeStore, SentNoticeTry } from './SentNoticeStore.js';

interface SendDbRow {
  id: string;
  channel: NotificationChannelKind;
  title: string;
  body: string;
  subjects: string[];
  raised_at: Date;
  state: SentNoticeRow['state'];
  error: string | null;
  attempts: number;
  first_at: Date;
  at: Date;
}

const COLUMNS = 'id::text AS id, channel, title, body, subjects, raised_at, state, error, attempts, first_at, at';

/** The name of the lock a channel's tries are recorded under, one at a time, for the length of one transaction. */
export function sentNoticeLockName(channel: NotificationChannelKind): string {
  return `web2-admin:notification-sends:${channel}`;
}

function rowOf(row: SendDbRow): SentNoticeRow {
  return {
    id: row.id,
    channel: row.channel,
    title: row.title,
    text: row.body,
    subjects: row.subjects,
    raisedAt: row.raised_at,
    state: row.state,
    error: row.error,
    attempts: row.attempts,
    firstAt: row.first_at,
    at: row.at,
  };
}

/**
 * Whether two lists name the same subjects, whatever their order: the rule `recordTry` finds a try's row by, which
 * its SQL keeps with `@>` and `<@`, and which the record in memory of the unit tests keeps with this.
 */
export function sameSubjects(a: readonly string[], b: readonly string[]): boolean {
  const left = [...new Set(a)].sort();
  const right = [...new Set(b)].sort();
  return left.length === right.length && left.every((subject, index) => subject === right[index]);
}

/**
 * The record of sent notices in Postgres: `notification_sends`, migration 037 (docs/architecture/funding-history.md,
 * "Notices"). A try is recorded in one transaction, under a lock of its channel taken for that transaction, so two
 * tries on one channel at once count as the merge rule says rather than each making a row. A try's row is looked up
 * among the channel's rows tried in the last day, newest first, by `notification_sends_channel_at_idx`. A try counted
 * on a row never moves its `at` to before its `first_at`, which the table's check holds it to.
 *
 * Every moment is written from the try's own `Date`, as a parameter, never from the database's clock: a row's `at`
 * and `first_at` then read back to the millisecond, so a page that ends on a row's moment goes on from exactly there.
 */
export class SentNoticeRepository implements SentNoticeStore {
  constructor(private readonly pool: Pool) {}

  async recordTry(tried: SentNoticeTry): Promise<void> {
    const state: SentNoticeRow['state'] = tried.error === null ? 'sent' : 'failed';
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [sentNoticeLockName(tried.channel)]);
      // The channel's latest row with the same subjects, in any order, last tried less than a day before this try.
      const latest = await client.query<Pick<SendDbRow, 'id' | 'state'>>(
        `SELECT id::text AS id, state
           FROM notification_sends
          WHERE channel = $1
            AND at > $2
            AND subjects @> $3::text[]
            AND subjects <@ $3::text[]
          ORDER BY at DESC, id DESC
          LIMIT 1`,
        [tried.channel, new Date(tried.at.getTime() - NOTIFICATION_WAIT_SECONDS * 1000), [...tried.subjects]],
      );
      const row = latest.rows[0];
      if (row !== undefined && row.state === 'failed') {
        await client.query(
          `UPDATE notification_sends
              SET title = $2,
                  body = $3,
                  raised_at = $4,
                  state = $5,
                  error = $6,
                  attempts = attempts + 1,
                  at = GREATEST($7::timestamptz, first_at)
            WHERE id = $1::bigint`,
          [row.id, tried.title, tried.text, tried.raisedAt, state, tried.error, tried.at],
        );
      } else {
        await client.query(
          `INSERT INTO notification_sends (channel, title, body, subjects, raised_at, state, error, first_at, at)
           VALUES ($1, $2, $3, $4::text[], $5, $6, $7, $8, $8)`,
          [tried.channel, tried.title, tried.text, [...tried.subjects], tried.raisedAt, state, tried.error, tried.at],
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async page(query: SentNoticeQuery): Promise<SentNoticeRow[]> {
    const params: unknown[] = [];
    const param = (value: unknown): string => {
      params.push(value);
      return `$${params.length}`;
    };
    const where: string[] = [];
    if (query.states !== null) where.push(`state = ANY(${param([...query.states])}::text[])`);
    if (query.from !== null) where.push(`at >= ${param(query.from)}`);
    if (query.to !== null) where.push(`at < ${param(query.to)}`);
    const newest = query.order === 'newest';
    if (query.after !== null) {
      // Row comparison: past the cursor's moment, or at that moment past its id, in the order asked for.
      where.push(
        `(at, id) ${newest ? '<' : '>'} (${param(query.after.at)}::timestamptz, ${param(query.after.id)}::bigint)`,
      );
    }
    const direction = newest ? 'DESC' : 'ASC';
    const result = await this.pool.query<SendDbRow>(
      `SELECT ${COLUMNS}
         FROM notification_sends
        ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY at ${direction}, id ${direction}
        LIMIT ${param(query.limit)}`,
      params,
    );
    return result.rows.map(rowOf);
  }
}
