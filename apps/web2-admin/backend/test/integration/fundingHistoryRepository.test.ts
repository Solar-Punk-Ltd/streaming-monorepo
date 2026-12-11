/**
 * The Funding page's History tab against the real database: `FundingHistoryRepository` reading the send, stamp and
 * chequebook journals, both purchase tables and the audit log, and `FundingHistoryService` paging over it. Needs
 * Postgres, like the rest of this suite; `DATABASE_URL` overrides the connection.
 *
 * What a fake cannot stand in for is the SQL: a line for each row of each source with its result, its actor and its
 * batch id written one way; a settings line's `before` read over every save whatever the page and the range; a
 * purchase's steps from the audit rows that name it; the group, result and range filters; the searches by target,
 * executing user and transaction; the order both ways, items of one request sharing their moment among them; and no
 * line on two pages.
 *
 * Every row it writes is in the suite's throwaway database; it empties the six tables before each test.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, it } from 'node:test';

import {
  AUTO_TOPUP_DEFAULTS,
  type AutoTopUpSettings,
  FUNDING_HISTORY_KINDS,
  type FundingHistoryKind,
  type FundingHistoryLine,
  fundingHistoryKindsOf,
} from '@streaming-monorepo/web2-admin-common';

import { Database } from '../../src/domain/Database.js';
import { FundingHistoryRepository } from '../../src/domain/funding/FundingHistoryRepository.js';
import {
  decodeFundingHistoryCursor,
  type FundingHistoryRequest,
  FundingHistoryService,
} from '../../src/domain/funding/FundingHistoryService.js';
import type { FundingHistorySourceQuery } from '../../src/domain/funding/FundingHistoryStore.js';

import { releaseStack, requireStack, stack } from './helpers.js';

let database: Database;
let repository: FundingHistoryRepository;

const hex = (byte: string, bytes: number) => byte.repeat(bytes);
const BATCH = `0x${hex('ab', 32)}`;
const BARE_BATCH = hex('cd', 32);
const OLD_BARE_BATCH = hex('ef', 32);
const TX = `0x${hex('12', 32)}`;

/** A moment of the day the rows are written on, at a minute and a second. */
const at = (minute: number, second = 0) => new Date(Date.UTC(2026, 10, 30, 12, minute, second));

async function sql(text: string, params: unknown[] = []): Promise<void> {
  await database.pool.query(text, params);
}

async function transfer(over: Record<string, unknown> = {}): Promise<string> {
  const row = {
    request_id: randomUUID(),
    bulk_id: randomUUID(),
    node_id: 'stage-1:node-1',
    kind: 'xbzz',
    nonce: 1,
    state: 'confirmed',
    error: null,
    requested_by: 'ada',
    requested_by_kind: 'operator',
    created_at: at(0),
    ...over,
  };
  await sql(
    `INSERT INTO funding_transfers (request_id, bulk_id, node_id, node_label, to_address, kind, amount, nonce,
       raw_transaction, tx_hash, state, error, requested_by, requested_by_kind, created_at)
     VALUES ($1, $2, $3, 'Node 1', '0x${hex('11', 20)}', $4, '1000', $5, '0x02${hex('ab', 110)}', '${TX}', $6, $7, $8,
       $9, $10)`,
    [
      row.request_id,
      row.bulk_id,
      row.node_id,
      row.kind,
      row.nonce,
      row.state,
      row.error,
      row.requested_by,
      row.requested_by_kind,
      row.created_at,
    ],
  );
  return `transfer:${String(row.request_id)}`;
}

async function stampOperation(kind: 'topup' | 'dilute', over: Record<string, unknown> = {}): Promise<string> {
  const row = {
    request_id: randomUUID(),
    state: 'confirmed',
    error: null,
    requested_by: 'ada',
    requested_by_kind: 'operator',
    created_at: at(0),
    ...over,
  };
  const topup = kind === 'topup';
  await sql(
    `INSERT INTO funding_stamp_operations (request_id, bulk_id, position, node_id, node_label, batch_id, kind, days,
       steps, expected_depth, new_depth, amount_per_chunk_plur, cost_plur, state, tx_hash, error, requested_by,
       requested_by_kind, created_at)
     VALUES ($1, $2, 0, 'stage-1:node-1', 'Node 1', '${BATCH}', $3, $4, $5, 20, $6, $7, $8, $9, '${TX}', $10, $11,
       $12, $13)`,
    [
      row.request_id,
      randomUUID(),
      kind,
      topup ? 7 : null,
      topup ? null : 2,
      topup ? null : 22,
      topup ? '12441600000' : null,
      topup ? '13045963161600000' : null,
      row.state,
      row.error,
      row.requested_by,
      row.requested_by_kind,
      row.created_at,
    ],
  );
  return `stamp:${String(row.request_id)}`;
}

async function chequebook(direction: 'deposit' | 'withdraw', over: Record<string, unknown> = {}): Promise<string> {
  const row = { request_id: randomUUID(), state: 'confirmed', error: null, created_at: at(0), ...over };
  const [target, available] =
    direction === 'deposit' ? ['20000000000000000', '15000000000000000'] : ['10000000000000000', '15000000000000000'];
  await sql(
    `INSERT INTO funding_chequebook_operations (request_id, bulk_id, position, node_id, node_label, direction,
       amount_plur, target_plur, available_plur, state, tx_hash, error, requested_by, created_at)
     VALUES ($1, $2, 0, 'stage-1:node-2', 'Node 2', $3, '5000000000000000', $4, $5, $6, '${TX}', $7, 'grace', $8)`,
    [row.request_id, randomUUID(), direction, target, available, row.state, row.error, row.created_at],
  );
  return `chequebook:${String(row.request_id)}`;
}

async function purchase(over: Record<string, unknown> = {}): Promise<string> {
  const row = {
    id: randomUUID(),
    state: 'done',
    batch_id: BARE_BATCH,
    error: null,
    started_at: at(0),
    node_id: 'stage-1:node-1',
    ...over,
  };
  const ended = row.state === 'done' || row.state === 'failed';
  await sql(
    `INSERT INTO batch_purchases (id, purpose, node_id, node_label, depth, immutable, days, amount_per_chunk_plur,
       cost_plur, replaces_batch_id, state, batch_id, tx_hash, error, started_by, started_at, finished_at)
     VALUES ($1, 'rung', $2, 'Node 1', 22, true, 30, '24000', '100000', '${OLD_BARE_BATCH}', $3, $4, $5, $6, 'ada',
       $7, $8)`,
    [
      row.id,
      row.node_id,
      row.state,
      row.batch_id,
      row.batch_id === null ? null : TX,
      row.error,
      row.started_at,
      ended ? row.started_at : null,
    ],
  );
  return String(row.id);
}

async function archivePurchase(over: Record<string, unknown> = {}): Promise<string> {
  const row = { id: randomUUID(), state: 'usable', batch_id: BARE_BATCH, error: null, started_at: at(0), ...over };
  await sql(
    `INSERT INTO archive_stamp_purchases (id, depth, days, amount_per_chunk_plur, cost_plur, label, state, batch_id,
       tx_hash, error, started_by, started_at)
     VALUES ($1, 24, 365, '30000', '200000', 'Talks', $2, $3, $4, $5, 'grace', $6)`,
    [row.id, row.state, row.batch_id, row.batch_id === null ? null : TX, row.error, row.started_at],
  );
  return String(row.id);
}

async function audit(action: string, details: Record<string, unknown>, moment: Date, actorKind = 'operator') {
  const result = await database.pool.query<{ id: string }>(
    `INSERT INTO audit_log (at, actor_kind, actor_name, action, details) VALUES ($1, $2, $3, $4, $5::jsonb)
     RETURNING id::text AS id`,
    [moment, actorKind, actorKind === 'system' ? 'stamp auto top-up' : 'ada', action, JSON.stringify(details)],
  );
  return `audit:${result.rows[0].id}`;
}

function settings(over: Partial<AutoTopUpSettings>): AutoTopUpSettings {
  return { ...AUTO_TOPUP_DEFAULTS, ...over };
}

function query(over: Partial<FundingHistorySourceQuery> = {}): FundingHistorySourceQuery {
  return {
    kinds: FUNDING_HISTORY_KINDS.filter((kind) => kind !== 'notice'),
    results: null,
    from: null,
    to: null,
    target: null,
    user: null,
    tx: null,
    order: 'newest',
    limit: 100,
    after: null,
    ...over,
  };
}

async function lines(over: Partial<FundingHistorySourceQuery> = {}): Promise<FundingHistoryLine[]> {
  return repository.lines(query(over));
}

function only<K extends FundingHistoryKind = FundingHistoryKind>(
  all: FundingHistoryLine[],
  id: string,
): Extract<FundingHistoryLine, { kind: K }> {
  const line = all.find((each) => each.id === id);
  assert.ok(line, `no line ${id}`);
  return line as Extract<FundingHistoryLine, { kind: K }>;
}

before(async () => {
  await requireStack();
  database = new Database(stack().databaseUrl);
  repository = new FundingHistoryRepository(database.pool);
});

after(async () => {
  if (database) await database.close();
  await releaseStack();
});

beforeEach(async () => {
  for (const table of [
    'funding_transfers',
    'funding_stamp_operations',
    'funding_chequebook_operations',
    'batch_purchases',
    'archive_stamp_purchases',
    'audit_log',
  ]) {
    await sql(`DELETE FROM ${table}`);
  }
});

describe("the history's lines", () => {
  it('answers one line for each row of each source, with its kind and its result', async () => {
    const queued = await transfer({ state: 'queued', created_at: at(1) });
    const submitted = await transfer({ state: 'submitted', created_at: at(2), kind: 'xdai' });
    const failed = await transfer({ state: 'failed', error: 'nonce too low', created_at: at(3) });
    const unknown = await transfer({ state: 'unknown', error: 'no receipt yet', created_at: at(4) });
    const topup = await stampOperation('topup', { created_at: at(5) });
    const dilute = await stampOperation('dilute', { state: 'failed', error: 'depth changed', created_at: at(6) });
    const deposit = await chequebook('deposit', { created_at: at(7) });
    const withdraw = await chequebook('withdraw', { state: 'submitted', created_at: at(8) });
    const restarting = `purchase:${await purchase({ state: 'restarting', started_at: at(9) })}`;
    const boughtFailed = `purchase:${await purchase({
      state: 'failed',
      error: 'out of funds',
      node_id: 'stage-2:node-1',
      started_at: at(10),
    })}`;
    const usable = `archive-purchase:${await archivePurchase({ started_at: at(11) })}`;
    const settingsSaved = await audit('funding.auto_topup.settings', { settings: settings({}) }, at(12));
    const marked = await audit(
      'funding.auto_topup.mark',
      { stamps: [{ batchId: BATCH, nodeId: 'stage-1:node-1' }] },
      at(13),
    );
    const unmarked = await audit('funding.auto_topup.unmark', { batchIds: [BATCH, `0x${hex('aa', 32)}`] }, at(14));
    const paused = await audit('funding.auto_topup.job', { job: 'wallet', paused: true }, at(15));
    const ranWell = await audit(
      'funding.auto_topup.run',
      { outcome: 'ran', jobs: [{ job: 'alert', ok: true }] },
      at(16),
    );
    const ranBadly = await audit(
      'funding.auto_topup.run',
      {
        outcome: 'ran',
        jobs: [
          { job: 'alert', ok: true },
          { job: 'stamp', ok: false },
        ],
      },
      at(17),
    );
    const unread = await audit(
      'funding.auto_topup.run',
      { outcome: 'unread', problem: 'The manager could not be reached.', jobs: ['alert'] },
      at(18),
    );
    const locked = await audit('funding.auto_topup.run', { outcome: 'locked' }, at(19));
    const idle = await audit('funding.auto_topup.run', { outcome: 'idle' }, at(19, 30));
    const testSent = await audit('notification.channel.test', { kind: 'email', sent: true, error: null }, at(20));
    const testFailed = await audit(
      'notification.channel.test',
      { kind: 'telegram', sent: false, error: 'Telegram answered with status 401.' },
      at(21),
    );
    // Neither the history's own nor a purchase's: not shown.
    await audit('funding.pin', { nodeId: 'stage-1:node-1' }, at(22));
    await audit('stream.create', {}, at(23));

    const all = await lines();
    assert.deepEqual(
      all.map((line) => [line.id, line.kind, line.result, line.reason]),
      [
        [testFailed, 'test_notice', 'failed', 'Telegram answered with status 401.'],
        [testSent, 'test_notice', 'done', null],
        [idle, 'auto_topup_run', 'failed', 'No job ran: every job was paused, or the run stopped on an error.'],
        [locked, 'auto_topup_run', 'failed', 'Another backend was running the jobs.'],
        [unread, 'auto_topup_run', 'failed', 'The manager could not be reached.'],
        [ranBadly, 'auto_topup_run', 'failed', "The stamp job's run did not go through."],
        [ranWell, 'auto_topup_run', 'done', null],
        [paused, 'auto_topup_job', 'done', null],
        [unmarked, 'auto_topup_unmark', 'done', null],
        [marked, 'auto_topup_mark', 'done', null],
        [settingsSaved, 'auto_topup_settings', 'done', null],
        [usable, 'stamp_buy', 'done', null],
        [boughtFailed, 'stamp_buy', 'failed', 'out of funds'],
        [restarting, 'stamp_buy', 'pending', null],
        [withdraw, 'chequebook_withdraw', 'pending', null],
        [deposit, 'chequebook_deposit', 'done', null],
        [dilute, 'stamp_dilute', 'failed', 'depth changed'],
        [topup, 'stamp_topup', 'done', null],
        [unknown, 'wallet_send', 'unknown', null],
        [failed, 'wallet_send', 'failed', 'nonce too low'],
        [submitted, 'wallet_send', 'pending', null],
        [queued, 'wallet_send', 'pending', null],
      ],
    );

    assert.deepEqual(only(all, submitted).amount, { value: '1000', unit: 'xDAI' });
    assert.deepEqual(only(all, topup).amount, { value: '13045963161600000', unit: 'xBZZ' });
    const diluted = only<'stamp_dilute'>(all, dilute);
    assert.deepEqual(diluted.detail, { bulkId: diluted.detail.bulkId, fromDepth: 20, toDepth: 22, state: 'failed' });
    assert.equal(diluted.amount, null);
    assert.deepEqual(only(all, deposit).amount, { value: '5000000000000000', unit: 'xBZZ' });
    assert.deepEqual(only(all, deposit).node, { id: 'stage-1:node-2', label: 'Node 2' });
    assert.equal(only<'auto_topup_unmark'>(all, unmarked).detail.stamps.length, 2);
    assert.equal(only(all, unmarked).stamp, null);
    assert.deepEqual(only(all, marked).stamp, { batchId: BATCH, label: null });
    assert.deepEqual(only<'auto_topup_run'>(all, ranBadly).detail, {
      outcome: 'ran',
      jobs: [
        { job: 'alert', ok: true },
        { job: 'stamp', ok: false },
      ],
    });
    assert.deepEqual(only<'auto_topup_run'>(all, unread).detail, { outcome: 'unread', jobs: [] });
    assert.deepEqual(only<'auto_topup_run'>(all, idle).detail, { outcome: 'idle', jobs: [] });
    assert.deepEqual(only<'test_notice'>(all, testFailed).detail, { channel: 'telegram' });
    assert.deepEqual(only<'auto_topup_job'>(all, paused).detail, { job: 'wallet', paused: true });
  });

  it('names the system Auto top-up and a user by the name the row kept, and every batch id 0x and 64 hex', async () => {
    const byJob = await transfer({ requested_by: 'stamp auto top-up', requested_by_kind: 'system', created_at: at(1) });
    const topupByJob = await stampOperation('topup', {
      requested_by: 'stamp auto top-up',
      requested_by_kind: 'system',
      created_at: at(2),
    });
    const byPerson = await transfer({ requested_by: 'ada', created_at: at(3) });
    const rung = `purchase:${await purchase({ started_at: at(4) })}`;
    const archive = `archive-purchase:${await archivePurchase({ started_at: at(5) })}`;
    const waiting = `archive-purchase:${await archivePurchase({ state: 'buying', batch_id: null, started_at: at(6) })}`;

    const all = await lines();
    assert.deepEqual(only(all, byJob).actor, { kind: 'system', name: 'Auto top-up' });
    assert.deepEqual(only(all, topupByJob).actor, { kind: 'system', name: 'Auto top-up' });
    assert.deepEqual(only(all, byPerson).actor, { kind: 'user', name: 'ada' });
    assert.deepEqual(only(all, rung).actor, { kind: 'user', name: 'ada' });

    const bought = only<'stamp_buy'>(all, rung);
    assert.deepEqual(bought.stamp, { batchId: `0x${BARE_BATCH}`, label: null });
    assert.equal(bought.detail.replacesBatchId, `0x${OLD_BARE_BATCH}`);
    assert.deepEqual(bought.node, { id: 'stage-1:node-1', label: 'Node 1' });
    assert.equal(bought.txHash, TX);
    assert.deepEqual(only(all, archive).stamp, { batchId: `0x${BARE_BATCH}`, label: 'Talks' });
    assert.equal(only(all, archive).node, null);
    assert.equal(only<'stamp_buy'>(all, archive).detail.purpose, 'archive');
    assert.equal(only<'stamp_buy'>(all, archive).detail.immutable, null);
    assert.equal(only(all, waiting).stamp, null);
    assert.equal(only(all, waiting).result, 'pending');
    for (const line of all) {
      if (line.stamp) assert.match(line.stamp.batchId, /^0x[0-9a-f]{64}$/, line.id);
    }
  });

  it('shows a settings save against the save before it, on any page and in any range, the first against the defaults', async () => {
    const first = await audit('funding.auto_topup.settings', { settings: settings({ topUpUnderDays: 10 }) }, at(1));
    const second = await audit(
      'funding.auto_topup.settings',
      { settings: settings({ topUpUnderDays: 10, dailyCeilingPlur: '5000' }) },
      at(2),
    );
    const third = await audit(
      'funding.auto_topup.settings',
      { settings: settings({ topUpUnderDays: 10, dailyCeilingPlur: '5000' }) },
      at(3),
    );

    const [onItsOwn] = await lines({ order: 'oldest', limit: 1, after: { at: at(1), id: first } });
    assert.equal(onItsOwn.id, second);
    assert.deepEqual(onItsOwn.kind === 'auto_topup_settings' && onItsOwn.detail, {
      before: settings({ topUpUnderDays: 10 }),
      after: settings({ topUpUnderDays: 10, dailyCeilingPlur: '5000' }),
      changed: ['dailyCeilingPlur'],
    });

    const inRange = await lines({ from: at(3) });
    assert.deepEqual(
      inRange.map((line) => line.id),
      [third],
    );
    assert.deepEqual(inRange[0].kind === 'auto_topup_settings' && inRange[0].detail.changed, []);

    const [firstLine] = await lines({ to: at(2) });
    assert.deepEqual(firstLine.kind === 'auto_topup_settings' && firstLine.detail, {
      before: AUTO_TOPUP_DEFAULTS,
      after: settings({ topUpUnderDays: 10 }),
      changed: ['topUpUnderDays'],
    });
  });

  it("lists a purchase's steps from the audit rows that name it, the earliest first", async () => {
    const id = await purchase({ started_at: at(1) });
    const other = await purchase({ node_id: 'stage-2:node-1', started_at: at(1) });
    await audit(
      'funding.purchase.request',
      { purchaseId: id, purpose: 'rung', depth: 22, days: 30, nodeId: 'stage-1:node-1' },
      at(1),
    );
    await audit('funding.purchase.bought', { purchaseId: id, batchId: BARE_BATCH, txHash: TX }, at(2), 'system');
    await audit('funding.purchase.restart', { purchaseId: id, stageName: 'Main hall' }, at(3));
    await audit('funding.purchase.skip', { purchaseId: id, stageName: 'Side hall' }, at(3, 30));
    await audit('funding.purchase.done', { purchaseId: id }, at(4), 'system');
    await audit('funding.purchase.request', { purchaseId: other, purpose: 'catalogue', depth: 20, days: 7 }, at(5));
    const archive = await archivePurchase({ state: 'failed', batch_id: null, error: 'no funds', started_at: at(6) });
    await audit('archive.purchase.request', { purchaseId: archive, depth: 24, days: 365 }, at(6));
    await audit('archive.purchase.failed', { purchaseId: archive, error: 'no funds' }, at(7), 'system');

    const all = await lines({ kinds: ['stamp_buy'] });
    assert.deepEqual(only<'stamp_buy'>(all, `purchase:${id}`).detail.steps, [
      { at: at(1).toISOString(), text: "Asked for a stage's batch of depth 22 for 30 days." },
      { at: at(2).toISOString(), text: `Bought the batch 0x${BARE_BATCH.slice(0, 8)}….` },
      { at: at(3).toISOString(), text: 'Restarted the stage "Main hall".' },
      { at: at(3, 30).toISOString(), text: 'Skipped the restart of the stage "Side hall".' },
      { at: at(4).toISOString(), text: 'Done.' },
    ]);
    assert.deepEqual(only<'stamp_buy'>(all, `purchase:${other}`).detail.steps, [
      { at: at(5).toISOString(), text: "Asked for the catalogue's batch of depth 20 for 7 days." },
    ]);
    assert.deepEqual(only<'stamp_buy'>(all, `archive-purchase:${archive}`).detail.steps, [
      { at: at(6).toISOString(), text: 'Asked for an archive stamp of depth 24 for 365 days.' },
      { at: at(7).toISOString(), text: 'Failed: no funds' },
    ]);
  });
});

describe("the history's filters, order and pages", () => {
  /** A send of three transfers sharing their moment, and a line of each other source, a minute apart. */
  async function seed(): Promise<string[]> {
    const bulkId = randomUUID();
    const send = [
      await transfer({ bulk_id: bulkId, nonce: 1, node_id: 'stage-1:node-1', created_at: at(1) }),
      await transfer({ bulk_id: bulkId, nonce: 2, node_id: 'stage-1:node-2', created_at: at(1) }),
      await transfer({ bulk_id: bulkId, nonce: 3, node_id: 'stage-1:node-3', created_at: at(1) }),
    ];
    return [
      ...send,
      await stampOperation('topup', { created_at: at(2) }),
      await stampOperation('dilute', { state: 'failed', error: 'no', created_at: at(3) }),
      await chequebook('deposit', { state: 'unknown', created_at: at(4) }),
      `purchase:${await purchase({ started_at: at(5) })}`,
      await audit('funding.auto_topup.job', { job: 'alert', paused: false }, at(6)),
      await audit('notification.channel.test', { kind: 'email', sent: false, error: 'refused' }, at(7)),
    ];
  }

  it('filters by group, by result and by a range that holds its start and not its end', async () => {
    await seed();
    const kinds = (each: FundingHistoryLine[]) => each.map((line) => line.kind);

    assert.deepEqual(kinds(await lines({ kinds: fundingHistoryKindsOf(['dilute', 'chequebook_deposit']) })), [
      'chequebook_deposit',
      'stamp_dilute',
    ]);
    assert.deepEqual(kinds(await lines({ kinds: fundingHistoryKindsOf(['chequebook_withdraw']) })), []);
    assert.deepEqual(kinds(await lines({ kinds: fundingHistoryKindsOf(['notification']) })), ['test_notice']);
    assert.deepEqual(kinds(await lines({ results: ['failed'] })), ['test_notice', 'stamp_dilute']);
    assert.deepEqual(kinds(await lines({ results: ['unknown', 'pending'] })), ['chequebook_deposit']);
    assert.deepEqual(kinds(await lines({ from: at(2), to: at(4) })), ['stamp_dilute', 'stamp_topup']);
    assert.deepEqual(kinds(await lines({ kinds: ['stamp_topup'], results: ['failed'] })), []);
  });

  it('searches the target, the executing user and the transaction, in any case, and nothing for a line without one', async () => {
    const send = await transfer({ node_id: 'stage-1:node-7', created_at: at(1) });
    const topup = await stampOperation('topup', {
      requested_by: 'stamp auto top-up',
      requested_by_kind: 'system',
      created_at: at(2),
    });
    const deposit = await chequebook('deposit', { created_at: at(3) });
    const bought = `purchase:${await purchase({ started_at: at(4) })}`;
    const archive = `archive-purchase:${await archivePurchase({ started_at: at(5) })}`;
    const marked = await audit(
      'funding.auto_topup.mark',
      { stamps: [{ batchId: OLD_BARE_BATCH, nodeId: 'stage-3:node-1' }] },
      at(6),
    );
    const unmarked = await audit('funding.auto_topup.unmark', { batchIds: [`0x${OLD_BARE_BATCH}`] }, at(7));
    const job = await audit('funding.auto_topup.job', { job: 'alert', paused: true }, at(8), 'system');
    const otherTx = `0x${hex('3c', 32)}`;
    await sql('UPDATE funding_chequebook_operations SET tx_hash = $1', [otherTx]);
    const ids = async (over: Partial<FundingHistorySourceQuery>) => (await lines(over)).map((line) => line.id);

    // The target: the node's label and id, a send's wallet, a batch id with 0x however its table keeps it, a stamp's
    // label, and the stamps a mark names.
    assert.deepEqual(await ids({ target: 'node 2' }), [deposit]);
    assert.deepEqual(await ids({ target: 'NODE-7' }), [send]);
    assert.deepEqual(await ids({ target: `0x${hex('11', 4)}` }), [send]);
    assert.deepEqual(await ids({ target: `0X${hex('AB', 4)}` }), [topup]);
    assert.deepEqual(await ids({ target: `0x${hex('cd', 4)}` }), [archive, bought]);
    assert.deepEqual(await ids({ target: 'talks' }), [archive]);
    assert.deepEqual(await ids({ target: `0x${hex('ef', 4)}` }), [unmarked, marked]);
    assert.deepEqual(await ids({ target: 'stage-3' }), [marked]);
    assert.deepEqual(await ids({ target: '0x' }), [unmarked, marked, archive, bought, topup, send]);
    // Its own wildcards stand for themselves, and no text is found across two of a line's texts.
    assert.deepEqual(await ids({ target: 'node_1' }), []);
    assert.deepEqual(await ids({ target: '%' }), []);
    assert.deepEqual(await ids({ target: '\\' }), []);
    assert.deepEqual(await ids({ target: 'node 1 stage' }), []);

    // The executing user: the username, or Auto top-up for the system's, never the name its row kept.
    assert.deepEqual(await ids({ user: 'ADA' }), [unmarked, marked, bought, send]);
    assert.deepEqual(await ids({ user: 'top-up' }), [job, topup]);
    assert.deepEqual(await ids({ user: 'stamp auto' }), []);

    // The transaction hash.
    assert.deepEqual(await ids({ tx: hex('3C', 4) }), [deposit]);
    assert.deepEqual(await ids({ tx: TX }), [archive, bought, topup, send]);
    assert.deepEqual(await ids({ tx: '0x' }), [archive, bought, deposit, topup, send]);

    // The searches hold together, and with the filters.
    assert.deepEqual(await ids({ target: 'node 1', user: 'ada' }), [bought, send]);
    assert.deepEqual(await ids({ target: 'node 1', user: 'ada', kinds: ['wallet_send'] }), [send]);
    assert.deepEqual(await ids({ user: 'grace', tx: TX }), [archive]);
  });

  it('orders by moment then id both ways, the items of one send by their ids', async () => {
    const ids = await seed();
    const sendIds = ids.slice(0, 3).sort();
    const oldest = (await lines({ order: 'oldest' })).map((line) => line.id);
    assert.deepEqual(oldest, [...sendIds, ...ids.slice(3)]);
    const newest = (await lines()).map((line) => line.id);
    assert.deepEqual(newest, [...oldest].reverse());
  });

  it('puts no line on two pages, and leaves none out, newest and oldest', async () => {
    const ids = await seed();
    const service = new FundingHistoryService({ journals: repository, notices: null });
    for (const order of ['newest', 'oldest'] as const) {
      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const request: FundingHistoryRequest = {
          kinds: [...FUNDING_HISTORY_KINDS],
          results: null,
          from: null,
          to: null,
          target: null,
          user: null,
          tx: null,
          order,
          limit: 2,
          after: cursor === null ? null : decodeFundingHistoryCursor(cursor),
        };
        const view = await service.page(request);
        seen.push(...view.lines.map((line) => line.id));
        cursor = view.nextCursor;
        pages += 1;
      } while (cursor !== null && pages < 20);
      assert.equal(pages, 5, order);
      assert.equal(new Set(seen).size, seen.length, `${order}: a line on two pages`);
      assert.deepEqual([...seen].sort(), [...ids].sort(), order);
    }
  });
});

/** A contract call of the brand wallet's, as funding_transfers keeps it beside its sends. */
async function contractCall(
  kind: 'postage_approve' | 'postage_topup' | 'chequebook_deposit',
  over: Record<string, unknown> = {},
): Promise<string> {
  const postage = kind !== 'chequebook_deposit';
  const row = {
    request_id: randomUUID(),
    bulk_id: randomUUID(),
    node_id: postage ? `added:${BATCH}` : 'stage-1:bee-gateway',
    node_label: postage ? 'Partner batch' : 'Main stage gateway',
    state: 'confirmed',
    error: null,
    requested_by: 'ada',
    requested_by_kind: 'operator',
    created_at: at(0),
    ...over,
  };
  await sql(
    `INSERT INTO funding_transfers (request_id, bulk_id, node_id, node_label, to_address, kind, amount, nonce,
       raw_transaction, tx_hash, state, error, requested_by, requested_by_kind, created_at, batch_id,
       amount_per_chunk_plur)
     VALUES ($1, $2, $3, $4, '0x${hex('22', 20)}', $5, '2048', 3, '0x02${hex('ab', 110)}', '${TX}', $6, $7, $8, $9,
       $10, $11, $12)`,
    [
      row.request_id,
      row.bulk_id,
      row.node_id,
      row.node_label,
      kind,
      row.state,
      row.error,
      row.requested_by,
      row.requested_by_kind,
      row.created_at,
      postage ? BATCH : null,
      postage ? '1' : null,
    ],
  );
  return `transfer:${String(row.request_id)}`;
}

describe("the history's lines of the brand wallet's contract calls and of added items", () => {
  it('answers each call as its own line, apart from the sends, and each add and removal with its user', async () => {
    const send = await transfer({ created_at: at(1) });
    const approve = await contractCall('postage_approve', {
      created_at: at(2),
      requested_by: 'stamp auto top-up',
      requested_by_kind: 'system',
    });
    const topup = await contractCall('postage_topup', {
      created_at: at(2),
      state: 'failed',
      error: 'reverted',
      requested_by: 'stamp auto top-up',
      requested_by_kind: 'system',
    });
    const deposit = await contractCall('chequebook_deposit', { created_at: at(3) });
    const added = await audit('funding.added.add', { kind: 'batch', id: BATCH, label: 'Partner batch' }, at(4));
    const removed = await audit(
      'funding.added.remove',
      { kind: 'chequebook', id: `0x${hex('33', 20)}`, label: 'Partner chequebook' },
      at(5),
    );

    const all = await lines();
    assert.equal(only(all, send).kind, 'wallet_send');

    const approveLine = only<'contract_approve'>(all, approve);
    assert.equal(approveLine.kind, 'contract_approve');
    assert.deepEqual(approveLine.actor, { kind: 'system', name: 'Auto top-up' });
    assert.deepEqual(approveLine.node, { id: `added:${BATCH}`, label: 'Partner batch' });
    assert.deepEqual(approveLine.stamp, { batchId: BATCH, label: 'Partner batch' });
    assert.deepEqual(approveLine.amount, { value: '2048', unit: 'xBZZ' });
    assert.equal(approveLine.txHash, TX);
    assert.equal(approveLine.result, 'done');
    assert.equal(approveLine.detail.amountPerChunkPlur, '1');
    assert.equal(approveLine.detail.toAddress, `0x${hex('22', 20)}`);

    const topupLine = only<'contract_topup'>(all, topup);
    assert.equal(topupLine.kind, 'contract_topup');
    assert.equal(topupLine.result, 'failed');
    assert.equal(topupLine.reason, 'reverted');

    const depositLine = only<'contract_deposit'>(all, deposit);
    assert.equal(depositLine.kind, 'contract_deposit');
    assert.equal(depositLine.stamp, null);
    assert.equal(depositLine.detail.amountPerChunkPlur, null);
    assert.deepEqual(depositLine.actor, { kind: 'user', name: 'ada' });

    const addedLine = only<'added_add'>(all, added);
    assert.equal(addedLine.kind, 'added_add');
    assert.deepEqual(addedLine.actor, { kind: 'user', name: 'ada' });
    assert.deepEqual(addedLine.stamp, { batchId: BATCH, label: 'Partner batch' });
    assert.deepEqual(addedLine.detail, { added: 'batch', id: BATCH });
    const removedLine = only<'added_remove'>(all, removed);
    assert.equal(removedLine.kind, 'added_remove');
    assert.deepEqual(removedLine.node, { id: `added:0x${hex('33', 20)}`, label: 'Partner chequebook' });
    assert.equal(removedLine.stamp, null);

    // The groups: the calls with the top-ups and the deposits, the adds and removals as their own.
    const ids = async (over: Partial<FundingHistorySourceQuery>) => (await lines(over)).map((line) => line.id);
    assert.deepEqual(await ids({ kinds: fundingHistoryKindsOf(['added']) }), [removed, added]);
    assert.deepEqual((await ids({ kinds: fundingHistoryKindsOf(['topup']) })).sort(), [approve, topup].sort());
    assert.deepEqual(await ids({ kinds: fundingHistoryKindsOf(['chequebook_deposit']) }), [deposit]);
    assert.deepEqual(await ids({ kinds: fundingHistoryKindsOf(['wallet']) }), [send]);

    // The searches: the label and the id, and the system's name.
    assert.deepEqual(await ids({ target: 'partner chequebook' }), [removed]);
    assert.deepEqual(await ids({ target: 'gateway' }), [deposit]);
    assert.deepEqual((await ids({ user: 'auto top-up' })).sort(), [approve, topup].sort());
  });
  it('answers a comment change as its line in the added group, with the comment as set or cleared, found by label', async () => {
    const CHEQUEBOOK = `0x${hex('33', 20)}`;
    const set = await audit(
      'funding.added.comment',
      { kind: 'batch', id: BATCH, label: 'Partner batch', comment: 'Paid by the events team' },
      at(1),
    );
    const cleared = await audit(
      'funding.added.comment',
      { kind: 'chequebook', id: CHEQUEBOOK, label: 'Partner chequebook', comment: null },
      at(2),
    );

    const all = await lines();
    const setLine = only<'added_comment'>(all, set);
    assert.equal(setLine.kind, 'added_comment');
    assert.equal(setLine.result, 'done');
    assert.deepEqual(setLine.actor, { kind: 'user', name: 'ada' });
    assert.deepEqual(setLine.node, { id: `added:${BATCH}`, label: 'Partner batch' });
    assert.deepEqual(setLine.stamp, { batchId: BATCH, label: 'Partner batch' });
    assert.deepEqual(setLine.detail, { added: 'batch', id: BATCH, comment: 'Paid by the events team' });
    const clearedLine = only<'added_comment'>(all, cleared);
    assert.deepEqual(clearedLine.node, { id: `added:${CHEQUEBOOK}`, label: 'Partner chequebook' });
    assert.equal(clearedLine.stamp, null);
    assert.deepEqual(clearedLine.detail, { added: 'chequebook', id: CHEQUEBOOK, comment: null });

    const ids = async (over: Partial<FundingHistorySourceQuery>) => (await lines(over)).map((line) => line.id);
    assert.deepEqual(await ids({ kinds: fundingHistoryKindsOf(['added']) }), [cleared, set]);
    assert.deepEqual(await ids({ kinds: fundingHistoryKindsOf(['topup']) }), []);
    assert.deepEqual(await ids({ target: 'partner batch' }), [set]);
    assert.deepEqual(await ids({ target: CHEQUEBOOK }), [cleared]);
  });
  it('answers a rename as its line in the added group, with the label before and after, found by the new label', async () => {
    const CHEQUEBOOK = `0x${hex('33', 20)}`;
    const renamed = await audit(
      'funding.added.label',
      { kind: 'chequebook', id: CHEQUEBOOK, label: 'Viewer', previousLabel: 'operator' },
      at(1),
    );
    const comment = await audit(
      'funding.added.comment',
      { kind: 'chequebook', id: CHEQUEBOOK, label: 'Viewer', comment: 'Stream watching' },
      at(2),
    );

    const all = await lines();
    const line = only<'added_label'>(all, renamed);
    assert.equal(line.kind, 'added_label');
    assert.equal(line.result, 'done');
    assert.deepEqual(line.actor, { kind: 'user', name: 'ada' });
    assert.deepEqual(line.node, { id: `added:${CHEQUEBOOK}`, label: 'Viewer' });
    assert.equal(line.stamp, null);
    assert.deepEqual(line.detail, { added: 'chequebook', id: CHEQUEBOOK, previousLabel: 'operator', label: 'Viewer' });

    const ids = async (over: Partial<FundingHistorySourceQuery>) => (await lines(over)).map((each) => each.id);
    assert.deepEqual(await ids({ kinds: fundingHistoryKindsOf(['added']) }), [comment, renamed]);
    assert.deepEqual(await ids({ target: 'viewer' }), [comment, renamed]);
  });
});
