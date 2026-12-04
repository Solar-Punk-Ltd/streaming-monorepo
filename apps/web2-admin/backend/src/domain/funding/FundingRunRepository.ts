import { UUID_PATTERN } from '@streaming-monorepo/contracts';
import {
  FUNDING_RUNS_MAX,
  type FundingRunChoice,
  type FundingRunEventKind,
  type FundingRunHoldKind,
  type FundingRunKind,
  type FundingRunNeed,
  type FundingRunState,
} from '@streaming-monorepo/web2-admin-common';
import type { Pool, PoolClient } from 'pg';

import type { OperatorActor } from '../actor.js';

import {
  FUNDING_RUNS_LOCK,
  type FundingRunEventRow,
  type FundingRunRow,
  type FundingRunRowState,
  type FundingRunStartOutcome,
  type FundingRunStore,
  type FundingRunStored,
  type NewFundingRun,
} from './FundingRunStore.js';
import { inTransaction } from './FundingTransferRepository.js';

/** Anything that runs a query: the pool, or a transaction's connection. */
type Queryable = Pick<Pool, 'query'> | PoolClient;

interface RunRecord {
  id: string;
  kind: FundingRunKind;
  title: string;
  choice: FundingRunChoice;
  needs: FundingRunNeed[];
  state: FundingRunRowState;
  slot: number | null;
  failure: string | null;
  started_by_user_id: string | null;
  started_by: string;
  started_at: Date;
  finished_at: Date | null;
  dismissed_at: Date | null;
}

interface HoldRecord {
  run_id: string;
  kind: FundingRunHoldKind;
  key: string;
}

interface EventRecord {
  run_id: string;
  seq: number;
  kind: FundingRunEventKind;
  record_id: string | null;
  by_user_id: string | null;
  by: string | null;
  at: Date;
}

/** The runs the list answers: the open ones, then the finished ones nobody dismissed. */
const LISTED_SQL = `state = 'open' OR (state IN ('done', 'failed') AND dismissed_at IS NULL)`;

function runRow(record: RunRecord): FundingRunRow {
  return {
    id: record.id,
    kind: record.kind,
    title: record.title,
    choice: record.choice,
    needs: record.needs,
    state: record.state,
    slot: record.slot,
    failure: record.failure,
    startedByUserId: record.started_by_user_id,
    startedBy: record.started_by,
    startedAt: record.started_at,
    finishedAt: record.finished_at,
    dismissedAt: record.dismissed_at,
  };
}

function eventRow(record: EventRecord): FundingRunEventRow {
  return {
    seq: record.seq,
    kind: record.kind,
    recordId: record.record_id,
    byUserId: record.by_user_id,
    by: record.by,
    at: record.at,
  };
}

/** The runs `where` names, in the list's order, each with its holds and its events, oldest first. */
async function readRuns(db: Queryable, where: string, params: unknown[]): Promise<FundingRunStored[]> {
  const runs = await db.query<RunRecord>(
    `SELECT * FROM funding_runs WHERE ${where} ORDER BY (state = 'open') DESC, started_at, id`,
    params,
  );
  if (runs.rows.length === 0) return [];
  const ids = runs.rows.map((run) => run.id);
  const holds = await db.query<HoldRecord>(
    'SELECT run_id, kind, key FROM funding_run_holds WHERE run_id = ANY($1::uuid[]) ORDER BY kind, key',
    [ids],
  );
  const events = await db.query<EventRecord>(
    'SELECT * FROM funding_run_events WHERE run_id = ANY($1::uuid[]) ORDER BY run_id, seq',
    [ids],
  );
  return runs.rows.map((run) => ({
    run: runRow(run),
    holds: holds.rows.filter((hold) => hold.run_id === run.id).map(({ kind, key }) => ({ kind, key })),
    events: events.rows.filter((event) => event.run_id === run.id).map(eventRow),
  }));
}

/**
 * Locks the run's row for the rest of the transaction and answers its state, or null for an id never written. Every
 * write to a run takes this lock first, so the events of one run are appended one at a time and each `seq` is the next.
 */
async function lockRun(client: PoolClient, runId: string): Promise<{ state: FundingRunRowState } | null> {
  const result = await client.query<{ state: FundingRunRowState }>(
    'SELECT state FROM funding_runs WHERE id = $1 FOR UPDATE',
    [runId],
  );
  return result.rows[0] ?? null;
}

/** Appends an event to a run whose row this transaction has locked, and answers its `seq`. */
async function appendEvent(
  client: PoolClient,
  runId: string,
  kind: FundingRunEventKind,
  recordId: string | null,
  actor: OperatorActor | null,
): Promise<number> {
  const result = await client.query<{ seq: number }>(
    `INSERT INTO funding_run_events (run_id, seq, kind, record_id, by_user_id, by)
     SELECT $1, COALESCE(MAX(seq), 0) + 1, $2, $3::uuid, $4::uuid, $5 FROM funding_run_events WHERE run_id = $1
     RETURNING seq`,
    [runId, kind, recordId, actor?.userId ?? null, actor?.username ?? null],
  );
  return result.rows[0]!.seq;
}

/**
 * Takes an open run out of `open` in one statement: its state, its slot freed, `finished_at`, and its holds deleted.
 * False when the run is not open, with nothing written.
 */
async function leaveOpen(
  client: PoolClient,
  runId: string,
  state: Exclude<FundingRunRowState, 'open'>,
  failure: string | null,
): Promise<boolean> {
  const result = await client.query(
    `WITH left_open AS (
       UPDATE funding_runs SET state = $2, failure = $3, slot = NULL, finished_at = NOW()
        WHERE id = $1 AND state = 'open'
        RETURNING id
     ), released AS (
       DELETE FROM funding_run_holds WHERE run_id IN (SELECT id FROM left_open)
     )
     SELECT id FROM left_open`,
    [runId, state, failure],
  );
  return result.rowCount === 1;
}

/**
 * The funding runs in Postgres: migration 038's `funding_runs`, `funding_run_holds` and `funding_run_events`. A start
 * takes {@link FUNDING_RUNS_LOCK} for its transaction; every other write to a run locks its row first, so two reads
 * that find the same arrival or the same end write it once, and one run's events are numbered in the order they were
 * written.
 */
export class FundingRunRepository implements FundingRunStore {
  constructor(private readonly pool: Pool) {}

  listed(): Promise<FundingRunStored[]> {
    return readRuns(this.pool, LISTED_SQL, []);
  }

  async get(runId: string): Promise<FundingRunStored | null> {
    if (!UUID_PATTERN.test(runId)) return null;
    const [stored] = await readRuns(this.pool, `id = $1 AND state <> 'cancelled' AND dismissed_at IS NULL`, [runId]);
    return stored ?? null;
  }

  start(run: NewFundingRun, actor: OperatorActor): Promise<FundingRunStartOutcome> {
    return inTransaction(this.pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [FUNDING_RUNS_LOCK]);

      // A hold another open run has is answered before the limit, so the console opens that run.
      if (run.holds.length > 0) {
        const held = await client.query<{ run_id: string }>(
          `SELECT h.run_id
             FROM funding_run_holds h
             JOIN unnest($1::text[], $2::text[]) AS wanted(kind, key) ON wanted.kind = h.kind AND wanted.key = h.key
             JOIN funding_runs r ON r.id = h.run_id
            ORDER BY r.started_at, r.id
            LIMIT 1`,
          [run.holds.map((hold) => hold.kind), run.holds.map((hold) => hold.key)],
        );
        const holder = held.rows[0];
        if (holder) return { refused: 'in_run', runId: holder.run_id };
      }

      const free = await client.query<{ slot: number }>(
        `SELECT slot FROM generate_series(1, $1::int) AS slot
          WHERE slot NOT IN (SELECT f.slot FROM funding_runs f WHERE f.slot IS NOT NULL)
          ORDER BY slot
          LIMIT 1`,
        [FUNDING_RUNS_MAX],
      );
      const slot = free.rows[0]?.slot;
      if (slot === undefined) return { refused: 'limit' };

      await client.query(
        `INSERT INTO funding_runs (id, kind, title, choice, needs, slot, started_by_user_id, started_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          run.id,
          run.kind,
          run.title,
          JSON.stringify(run.choice),
          JSON.stringify(run.needs),
          slot,
          actor.userId,
          actor.username,
        ],
      );
      if (run.holds.length > 0) {
        await client.query(
          `INSERT INTO funding_run_holds (kind, key, run_id)
           SELECT kind, key, $3 FROM unnest($1::text[], $2::text[]) AS hold(kind, key)`,
          [run.holds.map((hold) => hold.kind), run.holds.map((hold) => hold.key), run.id],
        );
      }
      await appendEvent(client, run.id, 'started', null, actor);
      const [stored] = await readRuns(client, 'id = $1', [run.id]);
      return { started: stored! };
    });
  }

  fixNeeds(runId: string, needs: readonly FundingRunNeed[], actor: OperatorActor): Promise<boolean> {
    return this.onOpenRun(
      runId,
      async (client) => {
        await client.query('UPDATE funding_runs SET needs = $2 WHERE id = $1', [runId, JSON.stringify(needs)]);
        await appendEvent(client, runId, 'needs', null, actor);
        return true;
      },
      false,
    );
  }

  nameRecord(runId: string, kind: 'sent' | 'asked', recordId: string, actor: OperatorActor): Promise<number | null> {
    return this.onOpenRun<number | null>(
      runId,
      async (client) => {
        if (kind === 'asked' && (await hasAsked(client, runId))) return null;
        return appendEvent(client, runId, kind, recordId, actor);
      },
      null,
    );
  }

  async dropEvent(runId: string, seq: number): Promise<void> {
    if (!UUID_PATTERN.test(runId)) return;
    // Only a send's or an operation's event is ever taken back: the one a refusal left behind.
    await this.pool.query(
      `DELETE FROM funding_run_events WHERE run_id = $1 AND seq = $2 AND kind IN ('sent', 'asked')`,
      [runId, seq],
    );
  }

  markArrived(runId: string): Promise<boolean> {
    return this.onOpenRun(
      runId,
      async (client) => {
        const recorded = await client.query(
          `SELECT 1 FROM funding_run_events
            WHERE run_id = $1 AND kind = 'arrived'
              AND seq > (SELECT COALESCE(MAX(seq), 0) FROM funding_run_events
                          WHERE run_id = $1 AND kind IN ('started', 'needs'))`,
          [runId],
        );
        if (recorded.rowCount !== 0) return false;
        await appendEvent(client, runId, 'arrived', null, null);
        return true;
      },
      false,
    );
  }

  finish(
    runId: string,
    state: Exclude<FundingRunState, 'open'>,
    failure: string | null,
    endedBy: OperatorActor | null,
  ): Promise<boolean> {
    return this.onOpenRun(
      runId,
      async (client) => {
        await leaveOpen(client, runId, state, failure);
        await appendEvent(client, runId, endedBy ? 'ended' : 'finished', null, endedBy);
        return true;
      },
      false,
    );
  }

  cancel(runId: string, actor: OperatorActor): Promise<boolean> {
    return this.onOpenRun(
      runId,
      async (client) => {
        if (await hasAsked(client, runId)) return false;
        await leaveOpen(client, runId, 'cancelled', null);
        await appendEvent(client, runId, 'cancelled', null, actor);
        return true;
      },
      false,
    );
  }

  async dismiss(runId: string, actor: OperatorActor): Promise<boolean> {
    if (!UUID_PATTERN.test(runId)) return false;
    return inTransaction(this.pool, async (client) => {
      const dismissed = await client.query(
        `UPDATE funding_runs SET dismissed_at = NOW()
          WHERE id = $1 AND state IN ('done', 'failed') AND dismissed_at IS NULL`,
        [runId],
      );
      if (dismissed.rowCount !== 1) return false;
      await appendEvent(client, runId, 'dismissed', null, actor);
      return true;
    });
  }

  /**
   * Runs `work` in one transaction with the run's row locked, while the run is open; answers `otherwise`, with nothing
   * written, for a run that is not open or was never written.
   */
  private async onOpenRun<T>(runId: string, work: (client: PoolClient) => Promise<T>, otherwise: T): Promise<T> {
    if (!UUID_PATTERN.test(runId)) return otherwise;
    return inTransaction(this.pool, async (client) => {
      const run = await lockRun(client, runId);
      if (run?.state !== 'open') return otherwise;
      return work(client);
    });
  }
}

/** Whether the run has asked for its operation. */
async function hasAsked(client: PoolClient, runId: string): Promise<boolean> {
  const asked = await client.query(`SELECT 1 FROM funding_run_events WHERE run_id = $1 AND kind = 'asked'`, [runId]);
  return asked.rowCount !== 0;
}
