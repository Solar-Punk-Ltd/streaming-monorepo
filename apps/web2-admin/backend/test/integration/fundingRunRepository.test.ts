/**
 * The funding runs' store against the real database: `FundingRunRepository` over migration 038's `funding_runs`,
 * `funding_run_holds` and `funding_run_events`. Needs Postgres, like the rest of this suite; `DATABASE_URL` overrides
 * the connection.
 *
 * What a fake cannot stand in for is the locking: starts that race take one slot each under the runs' lock, and no
 * more than five; a hold another open run has refuses a start with that run's id; a finish, an arrival and a cancel
 * that race are written once; and one run's events are numbered in the order they were written.
 *
 * Every row it writes is in the suite's throwaway database; it empties the runs, with their holds and events, before
 * each test.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, it } from 'node:test';

import {
  FUNDING_RUNS_MAX,
  type FundingRunChoice,
  type FundingRunNeed,
  fundingRunHolds,
} from '@streaming-monorepo/web2-admin-common';

import type { OperatorActor } from '../../src/domain/actor.js';
import { Database } from '../../src/domain/Database.js';
import { FundingRunRepository } from '../../src/domain/funding/FundingRunRepository.js';
import type { FundingRunStored, NewFundingRun } from '../../src/domain/funding/FundingRunStore.js';

import { releaseStack, requireStack, stack } from './helpers.js';

let database: Database;
let runs: FundingRunRepository;
let ada: OperatorActor;
let grace: OperatorActor;

const batchId = (byte: string) => `0x${byte.repeat(32)}`;

const NEED: FundingRunNeed = {
  nodeId: 'stage-1:node-1',
  nodeLabel: 'Node 1',
  fundPlur: '1000',
  noGas: false,
  targetXbzzPlur: '5000',
};

function stamps(...bytes: string[]): FundingRunChoice {
  return {
    kind: 'stamps',
    operation: 'topup',
    days: 7,
    batches: bytes.map((byte) => ({ nodeId: 'stage-1:node-1', batchId: batchId(byte) })),
  };
}

const ARCHIVE_STAMP: FundingRunChoice = { kind: 'archive_stamp', depth: 20, days: 30, label: null };

function buyNew(depth: number): FundingRunChoice {
  return { kind: 'batch_purchase', purpose: 'rung', nodeId: 'stage-1:node-1', depth, immutable: false, days: 7 };
}

function newRun(choice: FundingRunChoice, needs: FundingRunNeed[] = [NEED]): NewFundingRun {
  return {
    id: randomUUID(),
    kind: choice.kind,
    title: 'Top up batches',
    choice,
    needs,
    holds: fundingRunHolds(choice),
  };
}

async function started(choice: FundingRunChoice = ARCHIVE_STAMP, actor = ada): Promise<FundingRunStored> {
  const outcome = await runs.start(newRun(choice), actor);
  assert.ok('started' in outcome, `refused: ${JSON.stringify(outcome)}`);
  return outcome.started;
}

async function stored(runId: string): Promise<FundingRunStored> {
  const run = (await runs.listed()).find((each) => each.run.id === runId);
  assert.ok(run, `run ${runId} is not listed`);
  return run;
}

async function kinds(runId: string): Promise<string[]> {
  return (await stored(runId)).events.map((event) => event.kind);
}

async function row(runId: string): Promise<Record<string, unknown>> {
  const result = await database.pool.query('SELECT * FROM funding_runs WHERE id = $1', [runId]);
  return result.rows[0] as Record<string, unknown>;
}

async function holdCount(runId: string): Promise<number> {
  const result = await database.pool.query<{ count: number }>(
    'SELECT COUNT(*)::int AS count FROM funding_run_holds WHERE run_id = $1',
    [runId],
  );
  return result.rows[0]!.count;
}

async function user(username: string): Promise<OperatorActor> {
  const result = await database.pool.query<{ id: string }>(
    `INSERT INTO users (username, password_hash) VALUES ($1, 'scrypt$16384$8$1$aaaa$bbbb') RETURNING id`,
    [username],
  );
  return { kind: 'operator', userId: result.rows[0]!.id, username };
}

const sorted = <T>(values: T[]): T[] => [...values].sort((a, b) => String(a).localeCompare(String(b)));

before(async () => {
  await requireStack();
  database = new Database(stack().databaseUrl);
  runs = new FundingRunRepository(database.pool);
  ada = await user(`itest-ada-${randomUUID().slice(0, 8)}`);
  grace = await user(`itest-grace-${randomUUID().slice(0, 8)}`);
});

beforeEach(async () => {
  // The holds and the events go with their runs.
  await database.pool.query('DELETE FROM funding_runs');
});

after(async () => {
  if (database) {
    await database.pool.query('DELETE FROM funding_runs');
    await database.pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [[ada.userId, grace.userId]]);
    await database.close();
  }
  await releaseStack();
});

describe('FundingRunRepository.start', () => {
  it('writes the run, its holds and its started event in the lowest free slot', async () => {
    const run = newRun(stamps('ab', 'cd'));
    const outcome = await runs.start(run, ada);
    assert.ok('started' in outcome);
    const { run: written, holds, events } = outcome.started;

    assert.equal(written.id, run.id);
    assert.equal(written.kind, 'stamps');
    assert.equal(written.title, 'Top up batches');
    assert.deepEqual(written.choice, run.choice);
    assert.deepEqual(written.needs, [NEED]);
    assert.equal(written.state, 'open');
    assert.equal(written.slot, 1);
    assert.equal(written.failure, null);
    assert.equal(written.startedBy, ada.username);
    assert.equal(written.startedByUserId, ada.userId);
    assert.ok(written.startedAt instanceof Date);
    assert.equal(written.finishedAt, null);
    assert.equal(written.dismissedAt, null);
    assert.deepEqual(holds, [
      { kind: 'batch', key: batchId('ab') },
      { kind: 'batch', key: batchId('cd') },
    ]);
    assert.deepEqual(
      events.map(({ seq, kind, recordId, byUserId, by }) => ({ seq, kind, recordId, byUserId, by })),
      [{ seq: 1, kind: 'started', recordId: null, byUserId: ada.userId, by: ada.username }],
    );

    assert.deepEqual(await runs.get(run.id), outcome.started);
  });

  it('gives starts that race one slot each under the lock, and refuses the sixth with limit', async () => {
    const outcomes = await Promise.all(
      Array.from({ length: FUNDING_RUNS_MAX + 1 }, () => runs.start(newRun(ARCHIVE_STAMP), ada)),
    );
    const slots = outcomes.flatMap((outcome) => ('started' in outcome ? [outcome.started.run.slot ?? 0] : []));
    assert.deepEqual(
      [...slots].sort((a, b) => a - b),
      [1, 2, 3, 4, 5],
    );
    assert.deepEqual(
      outcomes.filter((outcome) => 'refused' in outcome),
      [{ refused: 'limit' }],
    );
    assert.equal((await runs.listed()).length, FUNDING_RUNS_MAX);
  });

  it('refuses a sixth start with limit and writes nothing', async () => {
    for (let i = 0; i < FUNDING_RUNS_MAX; i++) await started();
    const sixth = newRun(stamps('ab'));
    assert.deepEqual(await runs.start(sixth, ada), { refused: 'limit' });
    assert.equal(await row(sixth.id), undefined);
    assert.equal(await holdCount(sixth.id), 0);
  });

  it('refuses a start on a hold another open run has, with that run, and writes nothing', async () => {
    const holder = await started(stamps('ab', 'cd'));
    const second = newRun(stamps('cd', 'ef'));
    assert.deepEqual(await runs.start(second, grace), { refused: 'in_run', runId: holder.run.id });
    assert.equal(await row(second.id), undefined);
    assert.equal(await holdCount(second.id), 0);

    // Another batch on the same node is not held: a run holds no node.
    await started(stamps('ef'));
  });

  it('answers in_run ahead of limit, so the console opens the run that holds it', async () => {
    const holder = await started(stamps('ab'));
    for (let i = 1; i < FUNDING_RUNS_MAX; i++) await started();
    assert.deepEqual(await runs.start(newRun(stamps('ab')), ada), { refused: 'in_run', runId: holder.run.id });
    assert.deepEqual(await runs.start(newRun(stamps('cd')), ada), { refused: 'limit' });
  });

  it('keeps a chequebook, a Buy new row and an archive each to one open run', async () => {
    const chequebooks = await started({ kind: 'chequebooks', targetPlur: '1000', nodeIds: ['stage-1:node-1'] });
    const purchase = await started(buyNew(20));
    const jobId = randomUUID();
    const archive = await started({ kind: 'archive_job', jobId, depth: 20, days: 30, label: null });

    assert.deepEqual(
      await runs.start(newRun({ kind: 'chequebooks', targetPlur: '2000', nodeIds: ['stage-1:node-1'] }), ada),
      { refused: 'in_run', runId: chequebooks.run.id },
    );
    assert.deepEqual(await runs.start(newRun(buyNew(22)), ada), { refused: 'in_run', runId: purchase.run.id });
    assert.deepEqual(await runs.start(newRun({ kind: 'archive_job', jobId, depth: 20, days: 7, label: null }), ada), {
      refused: 'in_run',
      runId: archive.run.id,
    });
    // An archive stamp bought on the Stamps tab holds nothing, so two run side by side.
    await started(ARCHIVE_STAMP);
    await started(ARCHIVE_STAMP);
  });
});

describe('FundingRunRepository.finish', () => {
  it('frees the slot and the holds with the state, so a start takes them again', async () => {
    const first = await started(stamps('ab'));
    for (let i = 1; i < FUNDING_RUNS_MAX; i++) await started();

    assert.equal(await runs.finish(first.run.id, 'failed', 'An item failed.', null), true);
    const finished = await stored(first.run.id);
    assert.equal(finished.run.state, 'failed');
    assert.equal(finished.run.failure, 'An item failed.');
    assert.equal(finished.run.slot, null);
    assert.ok(finished.run.finishedAt instanceof Date);
    assert.deepEqual(finished.holds, []);
    assert.deepEqual(
      finished.events.map(({ kind, by }) => ({ kind, by })),
      [
        { kind: 'started', by: ada.username },
        { kind: 'finished', by: null },
      ],
    );

    const again = await started(stamps('ab'));
    assert.equal(again.run.slot, first.run.slot);
  });

  it('finishes a run once when two reads find the same end', async () => {
    const run = await started(stamps('ab'));
    const outcomes = await Promise.all([
      runs.finish(run.run.id, 'done', null, null),
      runs.finish(run.run.id, 'done', null, null),
    ]);
    assert.deepEqual(sorted(outcomes), [false, true]);
    assert.equal((await stored(run.run.id)).run.state, 'done');
    assert.deepEqual(await kinds(run.run.id), ['started', 'finished']);
  });

  it('records an end by a user as ended, with the user', async () => {
    const run = await started();
    assert.equal(await runs.finish(run.run.id, 'failed', 'Ended before the operation was asked for.', grace), true);
    const ended = (await stored(run.run.id)).events.at(-1)!;
    assert.equal(ended.kind, 'ended');
    assert.equal(ended.by, grace.username);
    assert.equal(ended.byUserId, grace.userId);
  });

  it('answers false and writes nothing for a run that is not open or was never written', async () => {
    const run = await started();
    await runs.finish(run.run.id, 'done', null, null);
    assert.equal(await runs.finish(run.run.id, 'failed', 'Too late.', null), false);
    assert.equal((await row(run.run.id)).state, 'done');
    assert.deepEqual(await kinds(run.run.id), ['started', 'finished']);
    assert.equal(await runs.finish(randomUUID(), 'done', null, null), false);
    assert.equal(await runs.finish('not-a-uuid', 'done', null, null), false);
  });
});

describe('FundingRunRepository.cancel', () => {
  it('gives up an open run with no operation asked: no slot, no holds, and no route answers it', async () => {
    const run = await started(stamps('ab'));
    assert.equal(await runs.cancel(run.run.id, grace), true);

    const cancelled = await row(run.run.id);
    assert.equal(cancelled.state, 'cancelled');
    assert.equal(cancelled.slot, null);
    assert.ok(cancelled.finished_at instanceof Date);
    assert.equal(await holdCount(run.run.id), 0);
    assert.equal(await runs.get(run.run.id), null);
    assert.deepEqual(await runs.listed(), []);
    const events = await database.pool.query<{ kind: string; by: string }>(
      'SELECT kind, by FROM funding_run_events WHERE run_id = $1 ORDER BY seq',
      [run.run.id],
    );
    assert.deepEqual(events.rows, [
      { kind: 'started', by: ada.username },
      { kind: 'cancelled', by: grace.username },
    ]);

    await started(stamps('ab'));
  });

  it('refuses a run whose operation was asked for, and one that is not open', async () => {
    const asked = await started();
    assert.notEqual(await runs.nameRecord(asked.run.id, 'asked', randomUUID(), ada), null);
    assert.equal(await runs.cancel(asked.run.id, ada), false);
    assert.equal((await row(asked.run.id)).state, 'open');

    const done = await started();
    await runs.finish(done.run.id, 'done', null, null);
    assert.equal(await runs.cancel(done.run.id, ada), false);
    assert.equal(await runs.cancel(randomUUID(), ada), false);
  });

  it('cancels a run once when two users race', async () => {
    const run = await started();
    const outcomes = await Promise.all([runs.cancel(run.run.id, ada), runs.cancel(run.run.id, grace)]);
    assert.deepEqual(sorted(outcomes), [false, true]);
  });
});

describe('FundingRunRepository.dismiss', () => {
  it('takes a finished run off the list for everyone, once', async () => {
    const run = await started();
    await runs.finish(run.run.id, 'done', null, null);
    assert.equal(await runs.dismiss(run.run.id, grace), true);
    assert.equal(await runs.dismiss(run.run.id, ada), false);

    assert.equal(await runs.get(run.run.id), null);
    assert.deepEqual(await runs.listed(), []);
    assert.ok((await row(run.run.id)).dismissed_at instanceof Date);
    const events = await database.pool.query<{ kind: string; by: string | null }>(
      'SELECT kind, by FROM funding_run_events WHERE run_id = $1 ORDER BY seq',
      [run.run.id],
    );
    assert.deepEqual(events.rows.at(-1), { kind: 'dismissed', by: grace.username });
    assert.equal(events.rows.filter((event) => event.kind === 'dismissed').length, 1);
  });

  it('refuses an open run, a cancelled one and an unknown id', async () => {
    const open = await started();
    assert.equal(await runs.dismiss(open.run.id, ada), false);
    const cancelled = await started();
    await runs.cancel(cancelled.run.id, ada);
    assert.equal(await runs.dismiss(cancelled.run.id, ada), false);
    assert.equal(await runs.dismiss(randomUUID(), ada), false);
  });
});

describe('FundingRunRepository.listed', () => {
  it('answers the open runs oldest first, then the finished ones nobody dismissed, oldest first', async () => {
    const first = await started();
    const second = await started();
    const third = await started();
    const fourth = await started();
    const fifth = await started();
    await runs.finish(first.run.id, 'done', null, null);
    await runs.finish(third.run.id, 'failed', 'An item failed.', null);
    await runs.finish(fifth.run.id, 'done', null, null);
    await runs.dismiss(fifth.run.id, ada);
    await runs.cancel(fourth.run.id, ada);

    const sixth = await started();
    assert.deepEqual(
      (await runs.listed()).map((each) => each.run.id),
      [second.run.id, sixth.run.id, first.run.id, third.run.id],
    );
  });
});

describe('FundingRunRepository events', () => {
  it('numbers one run’s events in the order they were written, whoever wrote them', async () => {
    const run = await started();
    const sendId = randomUUID();
    const askId = randomUUID();
    assert.equal(await runs.nameRecord(run.run.id, 'sent', sendId, grace), 2);
    assert.equal(await runs.markArrived(run.run.id), true);
    assert.equal(await runs.nameRecord(run.run.id, 'asked', askId, ada), 4);
    assert.equal(await runs.finish(run.run.id, 'done', null, null), true);
    assert.equal(await runs.dismiss(run.run.id, grace), true);

    const events = await database.pool.query(
      'SELECT seq, kind, record_id, by FROM funding_run_events WHERE run_id = $1 ORDER BY seq',
      [run.run.id],
    );
    assert.deepEqual(events.rows, [
      { seq: 1, kind: 'started', record_id: null, by: ada.username },
      { seq: 2, kind: 'sent', record_id: sendId, by: grace.username },
      { seq: 3, kind: 'arrived', record_id: null, by: null },
      { seq: 4, kind: 'asked', record_id: askId, by: ada.username },
      { seq: 5, kind: 'finished', record_id: null, by: null },
      { seq: 6, kind: 'dismissed', record_id: null, by: grace.username },
    ]);
  });

  it('numbers events that race one after another', async () => {
    const run = await started();
    const seqs = await Promise.all(
      Array.from({ length: 8 }, () => runs.nameRecord(run.run.id, 'sent', randomUUID(), ada)),
    );
    assert.deepEqual(
      seqs.map((seq) => seq ?? 0).sort((a, b) => a - b),
      [2, 3, 4, 5, 6, 7, 8, 9],
    );
  });

  it('fixes the needs afresh with a needs event, on an open run alone', async () => {
    const run = await started();
    const needs: FundingRunNeed[] = [{ ...NEED, fundPlur: '2500', targetXbzzPlur: '9000' }];
    assert.equal(await runs.fixNeeds(run.run.id, needs, grace), true);
    const fixed = await stored(run.run.id);
    assert.deepEqual(fixed.run.needs, needs);
    assert.deepEqual(
      fixed.events.map(({ kind, by }) => ({ kind, by })),
      [
        { kind: 'started', by: ada.username },
        { kind: 'needs', by: grace.username },
      ],
    );

    await runs.finish(run.run.id, 'done', null, null);
    assert.equal(await runs.fixNeeds(run.run.id, [NEED], grace), false);
    assert.deepEqual((await stored(run.run.id)).run.needs, needs);
  });
});

describe('FundingRunRepository.nameRecord and dropEvent', () => {
  it('names a send and an operation under their record ids', async () => {
    const run = await started();
    const sendId = randomUUID();
    const askId = randomUUID();
    await runs.nameRecord(run.run.id, 'sent', sendId, ada);
    await runs.nameRecord(run.run.id, 'asked', askId, grace);
    const named = (await stored(run.run.id)).events.filter((event) => event.recordId !== null);
    assert.deepEqual(
      named.map(({ kind, recordId, by }) => ({ kind, recordId, by })),
      [
        { kind: 'sent', recordId: sendId, by: ada.username },
        { kind: 'asked', recordId: askId, by: grace.username },
      ],
    );
  });

  it('answers null and writes nothing for a second asked, and for a run that is not open', async () => {
    const run = await started();
    assert.equal(await runs.nameRecord(run.run.id, 'asked', randomUUID(), ada), 2);
    assert.equal(await runs.nameRecord(run.run.id, 'asked', randomUUID(), ada), null);
    assert.deepEqual(await kinds(run.run.id), ['started', 'asked']);

    const done = await started();
    await runs.finish(done.run.id, 'done', null, null);
    assert.equal(await runs.nameRecord(done.run.id, 'sent', randomUUID(), ada), null);
    assert.deepEqual(await kinds(done.run.id), ['started', 'finished']);
    assert.equal(await runs.nameRecord(randomUUID(), 'sent', randomUUID(), ada), null);
  });

  it('writes one asked when two race', async () => {
    const run = await started();
    const seqs = await Promise.all([
      runs.nameRecord(run.run.id, 'asked', randomUUID(), ada),
      runs.nameRecord(run.run.id, 'asked', randomUUID(), grace),
    ]);
    assert.deepEqual(sorted(seqs.map((seq) => seq === null)), [false, true]);
    assert.deepEqual(await kinds(run.run.id), ['started', 'asked']);
  });

  it('takes back the event a refusal left, so the run can ask again', async () => {
    const run = await started();
    const askedSeq = await runs.nameRecord(run.run.id, 'asked', randomUUID(), ada);
    assert.ok(askedSeq !== null);
    await runs.dropEvent(run.run.id, askedSeq);
    assert.deepEqual(await kinds(run.run.id), ['started']);
    assert.equal(await runs.nameRecord(run.run.id, 'asked', randomUUID(), ada), 2);
  });

  it('takes back no event but a send’s or an operation’s', async () => {
    const run = await started();
    await runs.dropEvent(run.run.id, 1);
    assert.deepEqual(await kinds(run.run.id), ['started']);
  });
});

describe('FundingRunRepository.markArrived', () => {
  it('records the arrival once since the needs were last fixed, and again after they are fixed afresh', async () => {
    const run = await started();
    await runs.nameRecord(run.run.id, 'sent', randomUUID(), ada);
    assert.equal(await runs.markArrived(run.run.id), true);
    assert.equal(await runs.markArrived(run.run.id), false);

    await runs.fixNeeds(run.run.id, [NEED], grace);
    assert.equal(await runs.markArrived(run.run.id), true);
    assert.equal(await runs.markArrived(run.run.id), false);
    assert.deepEqual(await kinds(run.run.id), ['started', 'sent', 'arrived', 'needs', 'arrived']);
  });

  it('records an arrival two reads find at once a single time', async () => {
    const run = await started();
    const outcomes = await Promise.all([runs.markArrived(run.run.id), runs.markArrived(run.run.id)]);
    assert.deepEqual(sorted(outcomes), [false, true]);
    assert.deepEqual(await kinds(run.run.id), ['started', 'arrived']);
  });

  it('records nothing for a run that is not open', async () => {
    const run = await started();
    await runs.finish(run.run.id, 'done', null, null);
    assert.equal(await runs.markArrived(run.run.id), false);
    assert.equal(await runs.markArrived(randomUUID()), false);
  });
});
