/**
 * Migrations 034, 035 and 041 against the real database, through the repository stamp auto top-up keeps its state
 * with: the settings, the three jobs, the marks with their alerts, the warnings, a low chequebook's among them, the
 * notices row, the tick's lock, and the reads of the journals: the system's rows, and the confirmed top-ups. Needs
 * Postgres, like the rest of this suite; `DATABASE_URL` overrides the connection.
 *
 * Every row it writes is in a throwaway database: the suite's own, whose tables it empties before each test, and one
 * it makes to run migration 041 over rows saved before it, and drops.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, beforeEach, describe, it } from 'node:test';

import { AUTO_TOPUP_DEFAULTS } from '@streaming-monorepo/web2-admin-common';
import pg from 'pg';

import { Database } from '../../src/domain/Database.js';
import {
  FundingStampRepository,
  type NewFundingStampOperation,
} from '../../src/domain/funding/FundingStampRepository.js';
import {
  FundingTransferRepository,
  type NewFundingTransfer,
} from '../../src/domain/funding/FundingTransferRepository.js';
import { StampAutoTopUpRepository } from '../../src/domain/funding/StampAutoTopUpRepository.js';
import type { AutoTopUpAlert } from '../../src/domain/funding/StampAutoTopUpStore.js';

import { releaseStack, requireStack, stack } from './helpers.js';
import { ADMIN_DATABASE_URL, databaseNameFor } from './instance.js';

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'migrations');

let database: Database;
let store: StampAutoTopUpRepository;
let transfers: FundingTransferRepository;
let stamps: FundingStampRepository;

const batchOf = (byte: string) => `0x${byte.repeat(32)}`;
const BATCH_A = batchOf('a1');
const BATCH_B = batchOf('b2');
const AT = new Date('2026-11-24T10:00:00.000Z');
const LATER = new Date('2026-11-24T11:00:00.000Z');

function alert(over: Partial<AutoTopUpAlert> = {}): AutoTopUpAlert {
  return {
    days: 7,
    costPlur: '1000',
    costWithMarginPlur: '1100',
    sendPlur: '500',
    gasSend: true,
    recordedAt: AT,
    alertedAt: null,
    ...over,
  };
}

function transfer(over: Partial<NewFundingTransfer> = {}): NewFundingTransfer {
  return {
    requestId: randomUUID(),
    bulkId: randomUUID(),
    nodeId: 'stage-1:node-1',
    nodeLabel: 'Node 1',
    toAddress: '0x1111111111111111111111111111111111111111',
    kind: 'xbzz',
    amount: '1000',
    nonce: 1,
    rawTransaction: `0x02${'ab'.repeat(110)}`,
    txHash: `0x${'cd'.repeat(32)}`,
    requestedByUserId: null,
    requestedBy: 'stamp auto top-up',
    requestedByKind: 'system',
    ...over,
  };
}

function topUp(batchId: string, over: Partial<NewFundingStampOperation> = {}): NewFundingStampOperation {
  return {
    requestId: randomUUID(),
    bulkId: randomUUID(),
    position: 0,
    nodeId: 'stage-1:node-1',
    nodeLabel: 'Node 1',
    batchId,
    kind: 'topup',
    days: 7,
    steps: null,
    expectedDepth: 20,
    newDepth: null,
    amountPerChunkPlur: '12441600000',
    costPlur: '13045963161600000',
    requestedByUserId: null,
    requestedBy: 'stamp auto top-up',
    requestedByKind: 'system',
    ...over,
  };
}

/** Sets a journal row's moment, as an older row would carry it. */
async function journalledAt(table: 'funding_transfers' | 'funding_stamp_operations', requestId: string, at: Date) {
  await database.pool.query(`UPDATE ${table} SET created_at = $2 WHERE request_id = $1`, [requestId, at]);
}

before(async () => {
  await requireStack();
  database = new Database(stack().databaseUrl);
  store = new StampAutoTopUpRepository(database.pool);
  transfers = new FundingTransferRepository(database.pool);
  stamps = new FundingStampRepository(database.pool);
});

after(async () => {
  if (database) await database.close();
  await releaseStack();
});

beforeEach(async () => {
  await database.pool.query('DELETE FROM stamp_auto_topup_warnings');
  await database.pool.query('DELETE FROM stamp_auto_topup_marks');
  await database.pool.query('DELETE FROM stamp_auto_topup_settings');
  await database.pool.query(
    `UPDATE stamp_auto_topup_jobs SET paused = FALSE, paused_at = NULL, paused_by = NULL,
            last_run_at = NULL, last_ok = NULL, last_outcome = NULL`,
  );
  await database.pool.query('UPDATE stamp_auto_topup_notices SET last_coming_at = NULL, last_repeat_at = NULL');
  await database.pool.query('DELETE FROM funding_transfers');
  await database.pool.query('DELETE FROM funding_stamp_operations');
});

describe('stamp auto top-up settings', () => {
  it('reads null while none were saved, and the row once saved and saved again', async () => {
    assert.equal(await store.settings(), null);

    await store.saveSettings(AUTO_TOPUP_DEFAULTS, 'operator-a', AT);
    await store.saveSettings(
      { ...AUTO_TOPUP_DEFAULTS, marginPercent: 20, dailyCeilingPlur: '5000' },
      'operator-b',
      LATER,
    );

    assert.deepEqual(await store.settings(), {
      ...AUTO_TOPUP_DEFAULTS,
      marginPercent: 20,
      dailyCeilingPlur: '5000',
      updatedAt: LATER,
      updatedBy: 'operator-b',
    });
  });

  it('keeps an amount past a JavaScript number exactly', async () => {
    const big = (2n ** 200n).toString();
    await store.saveSettings(
      { ...AUTO_TOPUP_DEFAULTS, xdaiWarningWei: big, chequebookWarningPlur: big, dailyCeilingPlur: big },
      'operator-a',
      AT,
    );

    const read = await store.settings();
    assert.equal(read?.xdaiWarningWei, big);
    assert.equal(read?.chequebookWarningPlur, big);
    assert.equal(read?.dailyCeilingPlur, big);
  });

  it('is refused by the table when the level is not over the threshold', async () => {
    await assert.rejects(() =>
      store.saveSettings({ ...AUTO_TOPUP_DEFAULTS, topUpUnderDays: 14, topUpToDays: 14 }, 'operator-a', AT),
    );
  });
});

describe('stamp auto top-up jobs', () => {
  it('lists the three jobs in order, pauses one with who and when, and resumes it', async () => {
    assert.deepEqual(
      (await store.jobs()).map((job) => job.job),
      ['alert', 'wallet', 'stamp'],
    );

    await store.setPaused('wallet', true, 'operator-a', AT);
    const paused = (await store.jobs())[1]!;
    assert.deepEqual([paused.paused, paused.pausedBy, paused.pausedAt], [true, 'operator-a', AT]);

    await store.setPaused('wallet', false, 'operator-b', LATER);
    const resumed = (await store.jobs())[1]!;
    assert.deepEqual([resumed.paused, resumed.pausedBy, resumed.pausedAt], [false, null, null]);
  });

  it('records a run, which a pause keeps', async () => {
    await store.recordRun('stamp', AT, false, 'The manager could not be read.');
    await store.setPaused('stamp', true, 'operator-a', LATER);

    const job = (await store.jobs())[2]!;
    assert.deepEqual([job.lastRunAt, job.lastOk, job.lastOutcome], [AT, false, 'The manager could not be read.']);
  });
});

describe('stamp auto top-up marks', () => {
  it('marks stamps the earliest first, and keeps a stamp marked already as it is', async () => {
    await store.mark([{ batchId: BATCH_B, nodeId: 'stage-1:node-2', nodeLabel: 'Node 2' }], 'operator-a', AT);
    await store.mark(
      [
        { batchId: BATCH_A, nodeId: 'stage-1:node-1', nodeLabel: 'Node 1' },
        { batchId: BATCH_B, nodeId: 'other', nodeLabel: 'Other' },
      ],
      'operator-b',
      LATER,
    );

    const marks = await store.marks();
    assert.deepEqual(
      marks.map((mark) => [mark.batchId, mark.nodeId, mark.markedBy, mark.markedAt.toISOString()]),
      [
        [BATCH_B, 'stage-1:node-2', 'operator-a', AT.toISOString()],
        [BATCH_A, 'stage-1:node-1', 'operator-b', LATER.toISOString()],
      ],
    );
    assert.ok(marks.every((mark) => mark.alert === null && mark.unreadSince === null));
  });

  it('records an alert whole, gives it once, and clears it', async () => {
    await store.mark([{ batchId: BATCH_A, nodeId: 'stage-1:node-1', nodeLabel: 'Node 1' }], 'operator-a', AT);

    await store.setAlert(BATCH_A, alert());
    assert.deepEqual((await store.marks())[0]?.alert, alert());

    await store.setAlerted([BATCH_A], AT);
    await store.setAlerted([BATCH_A], LATER);
    assert.deepEqual((await store.marks())[0]?.alert?.alertedAt, AT, 'an alert given keeps its moment');

    await store.setAlert(BATCH_A, null);
    assert.equal((await store.marks())[0]?.alert, null);
    await store.setAlerted([BATCH_A], LATER);
    assert.equal((await store.marks())[0]?.alert, null, 'no alert is given where none is recorded');
  });

  it('refuses an alert whose cost with margin is under its cost', async () => {
    await store.mark([{ batchId: BATCH_A, nodeId: 'stage-1:node-1', nodeLabel: 'Node 1' }], 'operator-a', AT);

    await assert.rejects(() => store.setAlert(BATCH_A, alert({ costWithMarginPlur: '999' })));
  });

  it('records since when a stamp reads badly, and clears it', async () => {
    await store.mark([{ batchId: BATCH_A, nodeId: 'stage-1:node-1', nodeLabel: 'Node 1' }], 'operator-a', AT);

    await store.setUnreadSince(BATCH_A, AT);
    assert.deepEqual((await store.marks())[0]?.unreadSince, AT);
    await store.setUnreadSince(BATCH_A, null);
    assert.equal((await store.marks())[0]?.unreadSince, null);
  });

  it('takes the mark off with its alert and its warnings, and leaves the wallet warnings', async () => {
    await store.mark(
      [
        { batchId: BATCH_A, nodeId: 'stage-1:node-1', nodeLabel: 'Node 1' },
        { batchId: BATCH_B, nodeId: 'stage-1:node-2', nodeLabel: 'Node 2' },
      ],
      'operator-a',
      AT,
    );
    await store.setAlert(BATCH_A, alert());
    await store.raiseWarning({ kind: 'topup_failed', batchId: BATCH_A }, 'The top-up failed.', AT);
    await store.raiseWarning({ kind: 'stamp_expired', batchId: BATCH_B }, 'It expired.', AT);
    await store.raiseWarning({ kind: 'wallet_xbzz', batchId: null }, 'The wallet is low.', AT);

    await store.unmark([BATCH_A]);

    assert.deepEqual(
      (await store.marks()).map((mark) => mark.batchId),
      [BATCH_B],
    );
    assert.deepEqual(
      (await store.warnings()).map((warning) => [warning.kind, warning.batchId]),
      [
        ['stamp_expired', BATCH_B],
        ['wallet_xbzz', null],
      ],
    );
  });

  it('refuses a batch id that is not 0x and 64 lower-case hex digits', async () => {
    await assert.rejects(() =>
      store.mark([{ batchId: BATCH_A.toUpperCase(), nodeId: 'stage-1:node-1', nodeLabel: 'Node 1' }], 'operator-a', AT),
    );
  });
});

describe('stamp auto top-up warnings', () => {
  it('raises a warning once, words it anew keeping its since and its notifiedAt, and clears it', async () => {
    await store.raiseWarning({ kind: 'wallet_xdai', batchId: null }, 'Low on xDAI.', AT);
    await store.setWarningsNotified([{ kind: 'wallet_xdai', batchId: null }], AT);
    await store.raiseWarning({ kind: 'wallet_xdai', batchId: null }, 'Lower on xDAI.', LATER);

    assert.deepEqual(await store.warnings(), [
      { kind: 'wallet_xdai', batchId: null, nodeId: null, since: AT, message: 'Lower on xDAI.', notifiedAt: AT },
    ]);

    await store.clearWarning({ kind: 'wallet_xdai', batchId: null });
    assert.deepEqual(await store.warnings(), []);
  });

  it('marks as notified only the warnings named, a stamp warning among them', async () => {
    await store.mark([{ batchId: BATCH_A, nodeId: 'stage-1:node-1', nodeLabel: 'Node 1' }], 'operator-a', AT);
    await store.raiseWarning({ kind: 'topup_failed', batchId: BATCH_A }, 'The top-up failed.', AT);
    await store.raiseWarning({ kind: 'wallet_xbzz', batchId: null }, 'The wallet is low.', AT);

    await store.setWarningsNotified([{ kind: 'topup_failed', batchId: BATCH_A }], LATER);

    const notified = Object.fromEntries((await store.warnings()).map((row) => [row.kind, row.notifiedAt]));
    assert.deepEqual(notified, { topup_failed: LATER, wallet_xbzz: null });
  });

  it('refuses a stamp warning for a stamp that is not marked', async () => {
    await assert.rejects(() => store.raiseWarning({ kind: 'stamp_expired', batchId: BATCH_A }, 'It expired.', AT));
  });

  it("keeps one low chequebook's warning for each node, beside a wallet warning, and clears and notifies by node", async () => {
    const low = (nodeId: string) => ({ kind: 'chequebook_low' as const, batchId: null, nodeId });
    await store.raiseWarning(low('stage-1:node-1'), 'Node 1 is low.', AT);
    await store.raiseWarning(low('catalogue:node'), 'The catalogue node is low.', AT);
    await store.raiseWarning(low('stage-1:node-1'), 'Node 1 is lower.', LATER);
    await store.raiseWarning({ kind: 'wallet_xdai', batchId: null }, 'Low on xDAI.', LATER);

    await store.setWarningsNotified([low('catalogue:node')], LATER);
    assert.deepEqual(
      (await store.warnings()).map((row) => [
        row.kind,
        row.batchId,
        row.nodeId,
        row.message,
        row.since,
        row.notifiedAt,
      ]),
      [
        ['chequebook_low', null, 'catalogue:node', 'The catalogue node is low.', AT, LATER],
        ['chequebook_low', null, 'stage-1:node-1', 'Node 1 is lower.', AT, null],
        ['wallet_xdai', null, null, 'Low on xDAI.', LATER, null],
      ],
    );

    await store.clearWarning(low('stage-1:node-1'));
    await store.clearWarning({ kind: 'wallet_xdai', batchId: null });
    assert.deepEqual(
      (await store.warnings()).map((row) => row.nodeId),
      ['catalogue:node'],
    );
  });

  it('refuses a warning that names the wrong subject for its kind, or a kind that is not one', async () => {
    await store.mark([{ batchId: BATCH_A, nodeId: 'stage-1:node-1', nodeLabel: 'Node 1' }], 'operator-a', AT);
    const refused = async (sql: string, params: unknown[]) => {
      await assert.rejects(
        () => database.pool.query(sql, params),
        (error: unknown) => (error as { code?: string }).code === '23514',
      );
    };
    const insert = 'INSERT INTO stamp_auto_topup_warnings (kind, batch_id, node_id, message) VALUES ($1, $2, $3, $4)';
    await refused(insert, ['chequebook_low', null, null, 'No node.']);
    await refused(insert, ['chequebook_low', null, '', 'An empty node.']);
    await refused(insert, ['chequebook_low', BATCH_A, 'stage-1:node-1', 'A batch too.']);
    await refused(insert, ['wallet_xbzz', null, 'stage-1:node-1', 'A node on a wallet warning.']);
    await refused(insert, ['topup_failed', BATCH_A, 'stage-1:node-1', 'A node on a stamp warning.']);
    await refused(insert, ['node_low', null, 'stage-1:node-1', 'No such kind.']);
    assert.deepEqual(await store.warnings(), []);
  });
});

describe('migration 041 on a database that holds the auto top-up settings and warnings', () => {
  const { admin, name, target } = databaseNameFor(ADMIN_DATABASE_URL);
  let adminPool: pg.Pool;
  let directory: string;

  before(async () => {
    adminPool = new pg.Pool({ connectionString: admin, max: 1 });
    await adminPool.query(`CREATE DATABASE "${name}"`);
    directory = await mkdtemp(join(tmpdir(), 'web2-admin-migrations-'));
  });

  after(async () => {
    try {
      await adminPool?.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    } finally {
      await adminPool?.end();
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  });

  it('gives the saved settings the 1 xBZZ chequebook warning, and leaves the standing warnings naming no node', async () => {
    const files = (await readdir(MIGRATIONS)).filter((file) => file.endsWith('.sql')).sort();
    const earlier = files.filter((file) => file < '041');
    assert.ok(files.includes('041_chequebook_low_warning.sql'));
    for (const file of earlier) await copyFile(join(MIGRATIONS, file), join(directory, file));

    const before041 = new Database(target, directory);
    try {
      await before041.migrate();
      await before041.pool.query(
        `INSERT INTO stamp_auto_topup_settings (top_up_under_days, top_up_to_days, look_ahead_days, margin_percent,
           xdai_warning_wei, daily_ceiling_plur, updated_by)
         VALUES (8, 16, 2, 15, 200000000000000000, NULL, 'operator-a')`,
      );
      await before041.pool.query(
        `INSERT INTO stamp_auto_topup_warnings (kind, batch_id, message) VALUES ('wallet_xbzz', NULL, 'Low.')`,
      );
    } finally {
      await before041.close();
    }

    for (const file of files) await copyFile(join(MIGRATIONS, file), join(directory, file));
    const after041 = new Database(target, directory);
    try {
      await after041.migrate();
      const migrated = new StampAutoTopUpRepository(after041.pool);
      const settings = await migrated.settings();
      assert.equal(settings?.chequebookWarningPlur, '10000000000000000');
      assert.equal(settings?.xdaiWarningWei, '200000000000000000');
      assert.equal(settings?.topUpUnderDays, 8);
      assert.deepEqual(
        (await migrated.warnings()).map((row) => [row.kind, row.batchId, row.nodeId, row.message]),
        [['wallet_xbzz', null, null, 'Low.']],
      );

      // The wallet warning raised again is the one that stands: the unique index covers the node as NULL.
      await migrated.raiseWarning({ kind: 'wallet_xbzz', batchId: null }, 'Lower.', AT);
      await migrated.raiseWarning({ kind: 'chequebook_low', batchId: null, nodeId: 'stage-1:node-1' }, 'Low.', AT);
      assert.deepEqual((await migrated.warnings()).map((row) => [row.kind, row.nodeId, row.message]).sort(), [
        ['chequebook_low', 'stage-1:node-1', 'Low.'],
        ['wallet_xbzz', null, 'Lower.'],
      ]);
    } finally {
      await after041.close();
    }
  });
});

describe('stamp auto top-up notices', () => {
  it('reads the row empty, and writes the columns named alone', async () => {
    assert.deepEqual(await store.notices(), { lastComingAt: null, lastRepeatAt: null });

    await store.recordNotices({ lastComingAt: AT });
    await store.recordNotices({ lastRepeatAt: LATER });
    await store.recordNotices({});
    assert.deepEqual(await store.notices(), { lastComingAt: AT, lastRepeatAt: LATER });

    await store.recordNotices({ lastComingAt: null });
    assert.deepEqual(await store.notices(), { lastComingAt: null, lastRepeatAt: LATER });
  });
});

describe("stamp auto top-up's tick lock", () => {
  it('is refused to a second taker while held, across connections, and taken again once the work is over', async () => {
    const otherDatabase = new Database(stack().databaseUrl);
    const other = new StampAutoTopUpRepository(otherDatabase.pool);
    try {
      let inner: unknown = null;
      const outer = await store.withTickLock(async () => {
        inner = await other.withTickLock(async () => 'ran');
        return 'held';
      });

      assert.deepEqual(outer, { locked: true, result: 'held' });
      assert.deepEqual(inner, { locked: false });
      assert.deepEqual(await other.withTickLock(async () => 'ran'), { locked: true, result: 'ran' });
    } finally {
      await otherDatabase.close();
    }
  });

  it('is released when the work fails', async () => {
    await assert.rejects(() =>
      store.withTickLock(async () => {
        throw new Error('the work failed');
      }),
    );

    assert.deepEqual(await store.withTickLock(async () => 'ran'), { locked: true, result: 'ran' });
  });
});

describe("the journals' system rows", () => {
  it("answers each stamp's latest system top-up that did not fail, and nothing of a person's", async () => {
    const older = topUp(BATCH_A, { days: 3 });
    const newer = topUp(BATCH_A, { days: 5 });
    const failed = topUp(BATCH_A, { days: 9 });
    const operators = topUp(BATCH_B, { requestedByKind: 'operator', requestedBy: 'operator-a' });
    await stamps.insertAll([older]);
    await stamps.insertAll([newer]);
    await stamps.insertAll([failed]);
    await stamps.insertAll([operators]);
    await journalledAt('funding_stamp_operations', older.requestId, AT);
    await journalledAt('funding_stamp_operations', newer.requestId, LATER);
    await journalledAt('funding_stamp_operations', failed.requestId, new Date(LATER.getTime() + 60_000));
    await stamps.update(failed.requestId, { state: 'failed', error: 'refused' });

    const topUps = await store.lastSystemTopUps([BATCH_A, BATCH_B]);

    assert.deepEqual(topUps, [
      { batchId: BATCH_A, at: LATER, days: 5, costPlur: '13045963161600000', state: 'queued' },
    ]);
  });

  it('sums the system xBZZ sent since a moment that did not fail, and names the nodes sent gas', async () => {
    const before = transfer({ amount: '7' });
    const xbzz = transfer({ amount: (2n ** 100n).toString() });
    const second = transfer({ amount: '3' });
    const failed = transfer({ amount: '1000' });
    const gas = transfer({ kind: 'xdai', nodeId: 'stage-1:node-9', amount: '10' });
    const operators = transfer({ requestedByKind: 'operator', requestedBy: 'operator-a', amount: '5' });
    await transfers.insertAll([before, xbzz, second, failed, gas, operators]);
    await journalledAt('funding_transfers', before.requestId, AT);
    for (const row of [xbzz, second, failed, gas, operators]) {
      await journalledAt('funding_transfers', row.requestId, LATER);
    }
    await transfers.update(failed.requestId, { state: 'failed', error: 'refused', watched: false });

    const sends = await store.systemSendsSince(new Date(AT.getTime() + 1));

    assert.deepEqual(sends, { xbzzPlur: (2n ** 100n + 3n).toString(), gasNodeIds: ['stage-1:node-9'] });
  });

  it("answers each stamp's latest confirmed top-up, whoever asked for it, by when it was recorded confirmed", async () => {
    const system = topUp(BATCH_A);
    const byHand = topUp(BATCH_A, { requestedByKind: 'operator', requestedBy: 'operator-a' });
    const submitted = topUp(BATCH_A);
    const failed = topUp(BATCH_A);
    const notYet = topUp(BATCH_B);
    await stamps.insertAll([system, byHand, submitted, failed, notYet]);
    await stamps.update(system.requestId, { state: 'confirmed', error: null });
    await stamps.update(byHand.requestId, { state: 'confirmed', error: null });
    await stamps.update(submitted.requestId, { state: 'submitted', error: null });
    await stamps.update(failed.requestId, { state: 'failed', error: 'refused' });
    const updatedAt = async (requestId: string, at: Date) =>
      database.pool.query('UPDATE funding_stamp_operations SET updated_at = $2 WHERE request_id = $1', [requestId, at]);
    await updatedAt(system.requestId, AT);
    await updatedAt(byHand.requestId, LATER);
    for (const row of [submitted, failed]) await updatedAt(row.requestId, new Date(LATER.getTime() + 60_000));

    assert.deepEqual(await store.lastConfirmedTopUps([BATCH_A, BATCH_B]), [{ batchId: BATCH_A, confirmedAt: LATER }]);
    assert.deepEqual(await store.lastConfirmedTopUps([]), []);
  });

  it('answers nothing sent when the system sent nothing', async () => {
    assert.deepEqual(await store.systemSendsSince(AT), { xbzzPlur: '0', gasNodeIds: [] });
    assert.deepEqual(await store.lastSystemTopUps([BATCH_A]), []);
  });
});
