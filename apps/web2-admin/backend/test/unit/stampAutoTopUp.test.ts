/**
 * Stamp auto top-up's settings view and its three writes, against the in-memory store and the fake manager. Unit test —
 * no database. `pnpm test`.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { FundingAddedBatch } from '@streaming-monorepo/contracts';
import {
  AUTO_TOPUP_DEFAULTS,
  autoTopUpMonthlyEstimatePlur,
  autoTopUpStampPlan,
  type AutoTopUpView,
} from '@streaming-monorepo/web2-admin-common';

import {
  AutoTopUpJobsRunningError,
  AutoTopUpNotMarkableError,
  FundingManagerUnavailableError,
  FundingRefusedError,
  RequestShapeError,
} from '../../src/domain/errors/index.js';
import { AutoTopUpTick } from '../../src/domain/funding/AutoTopUpTick.js';
import { markableOf, StampAutoTopUpService } from '../../src/domain/funding/StampAutoTopUpService.js';

import { InMemoryStampAutoTopUpStore, jobsThatRun } from './support/autoTopUpFakes.js';
import { InMemoryAuditLog, TEST_OPERATOR } from './support/fakes.js';
import {
  BATCH_CATALOGUE,
  BATCH_RUNG,
  BATCH_STAGE,
  DAY,
  FakeFundingManager,
  fundingBatch,
  fundingInventory,
  InMemoryFundingPinStore,
  InMemoryFundingStampStore,
  InMemoryFundingTransferStore,
  NODE_A,
  NODE_B,
  NODE_CATALOGUE,
  NODE_RUNG,
  POSTAGE,
  stampInventory,
} from './support/fundingFakes.js';
import { InMemoryNotificationStore } from './support/notificationFakes.js';

const NOW = Date.parse('2026-11-24T12:00:00.000Z');
const BATCH_ARCHIVE = `0x${'e4'.repeat(32)}`;

function setup(over: { manager?: FakeFundingManager | null } = {}) {
  const transfers = new InMemoryFundingTransferStore();
  const stamps = new InMemoryFundingStampStore();
  const store = new InMemoryStampAutoTopUpStore({ transfers, stamps });
  const manager = over.manager === undefined ? new FakeFundingManager() : over.manager;
  if (manager) manager.inventoryAnswer = stampInventory();
  const audit = new InMemoryAuditLog();
  const notifications = new InMemoryNotificationStore();
  const tick = new AutoTopUpTick({
    store,
    manager,
    wallet: null,
    pins: new InMemoryFundingPinStore(),
    jobs: jobsThatRun(),
    now: () => NOW,
  });
  const service = new StampAutoTopUpService({ store, manager, audit, notifications, tick, now: () => NOW });
  return { store, manager, audit, service, transfers, stamps, notifications };
}

describe("stamp auto top-up's view", () => {
  it('answers the defaults, the three jobs, no stamps, and every channel as never saved and off', async () => {
    const { service } = setup();

    const view = await service.view();

    assert.deepEqual(view.settings, AUTO_TOPUP_DEFAULTS);
    assert.equal(view.settingsSavedBy, null);
    assert.equal(view.settingsSavedAt, null);
    assert.deepEqual(
      view.jobs.map((job) => [job.job, job.paused, job.lastRunAt]),
      [
        ['alert', false, null],
        ['wallet', false, null],
        ['stamp', false, null],
      ],
    );
    assert.deepEqual(
      view.notifications,
      (['email', 'slack', 'telegram'] as const).map((kind) => ({
        kind,
        saved: false,
        enabled: false,
        lastSentAt: null,
        lastError: null,
        lastErrorAt: null,
        waiting: 0,
      })),
    );
    assert.deepEqual(view.stamps, []);
    assert.equal(view.monthlyEstimatePlur, '0');
    assert.equal(view.dailyCeilingPlur, '0');
    assert.equal(view.sentTodayPlur, '0');
    assert.deepEqual(view.warnings, []);
  });

  it("shows each saved channel's switch, its last notice and the notices that wait for it", async () => {
    const { service, notifications } = setup();
    const sealed = () => ({
      ciphertext: Buffer.from('sealed'),
      iv: Buffer.alloc(12),
      authTag: Buffer.alloc(16),
      keyVersion: 1,
    });
    await notifications.saveChannel({ kind: 'slack', settings: {}, secret: sealed() }, 'owner', new Date(NOW));
    await notifications.saveChannel(
      { kind: 'telegram', settings: { chatId: '@channelname' }, secret: sealed() },
      'owner',
      new Date(NOW),
    );
    await notifications.setEnabled('telegram', false);
    await notifications.recordSent('slack', new Date(NOW - 7200_000));
    await notifications.recordFailed('slack', new Date(NOW - 3600_000), 'Slack answered 500.');
    await notifications.addWaiting([
      {
        channel: 'slack',
        title: '[Funding] Brand wallet low on xDAI',
        text: 'A warning.',
        subjects: [],
        raisedAt: new Date(NOW),
        error: 'Slack answered 500.',
      },
    ]);

    const [email, slack, telegram] = (await service.view()).notifications;

    assert.deepEqual(email, {
      kind: 'email',
      saved: false,
      enabled: false,
      lastSentAt: null,
      lastError: null,
      lastErrorAt: null,
      waiting: 0,
    });
    assert.deepEqual(slack, {
      kind: 'slack',
      saved: true,
      enabled: true,
      lastSentAt: new Date(NOW - 7200_000).toISOString(),
      lastError: 'Slack answered 500.',
      lastErrorAt: new Date(NOW - 3600_000).toISOString(),
      waiting: 1,
    });
    assert.equal(telegram?.saved, true);
    assert.equal(telegram?.enabled, false);
  });

  it('has no estimate and no ceiling without a manager, or when it cannot be read, or without a price', async () => {
    assert.equal((await setup({ manager: null }).service.view()).monthlyEstimatePlur, null);

    const down = setup();
    down.manager!.inventoryError = new Error('the manager is down');
    const view = await down.service.view();
    assert.equal(view.monthlyEstimatePlur, null);
    assert.equal(view.dailyCeilingPlur, null);

    const unpriced = setup();
    unpriced.manager!.inventoryAnswer = { ...stampInventory(), chain: { ...stampInventory().chain, postage: null } };
    assert.equal((await unpriced.service.view()).dailyCeilingPlur, null);
  });

  it("shows each marked stamp's last top-up, its coming top-up and its problem, and the estimate and the ceiling", async () => {
    const { service, store, stamps, transfers, manager } = setup();
    const inventory = stampInventory();
    // The stage's batch with 7.5 days left: upcoming, within a look-ahead of the threshold.
    inventory.stages[0]!.nodes[0]!.batch = fundingBatch({ ttlSeconds: 7.5 * DAY });
    manager!.inventoryAnswer = inventory;
    await service.setMarks(TEST_OPERATOR, true, [
      { nodeId: NODE_A, batchId: BATCH_STAGE },
      { nodeId: NODE_CATALOGUE, batchId: BATCH_CATALOGUE },
    ]);
    const alertedAt = new Date(NOW - 3600_000);
    await store.setAlert(BATCH_STAGE, {
      days: 7,
      costPlur: '1000',
      costWithMarginPlur: '1100',
      sendPlur: '400',
      gasSend: false,
      recordedAt: alertedAt,
      alertedAt,
    });
    await store.raiseWarning({ kind: 'topup_failed', batchId: BATCH_CATALOGUE }, 'The top-up failed.', new Date(NOW));
    await stamps.insertAll([
      {
        requestId: '00000000-0000-4000-8000-000000000001',
        bulkId: '00000000-0000-4000-8000-0000000000b1',
        position: 0,
        nodeId: NODE_CATALOGUE,
        nodeLabel: 'Catalogue node',
        batchId: BATCH_CATALOGUE,
        kind: 'topup',
        days: 7,
        steps: null,
        expectedDepth: 18,
        newDepth: null,
        amountPerChunkPlur: '1',
        costPlur: '262144',
        requestedByUserId: null,
        requestedBy: 'stamp auto top-up',
        requestedByKind: 'system',
      },
    ]);
    await transfers.insertAll([
      {
        requestId: '00000000-0000-4000-8000-000000000002',
        bulkId: '00000000-0000-4000-8000-0000000000b2',
        nodeId: NODE_A,
        nodeLabel: 'Main stage uploader',
        toAddress: '0x1111111111111111111111111111111111111111',
        kind: 'xbzz',
        amount: '400',
        nonce: 1,
        rawTransaction: '0x02',
        txHash: `0x${'cd'.repeat(32)}`,
        requestedByUserId: null,
        requestedBy: 'stamp auto top-up',
        requestedByKind: 'system',
      },
    ]);

    const view = await service.view();

    const [stage, catalogue] = view.stamps;
    const plan = autoTopUpStampPlan({ depth: 20, ttlSeconds: 7.5 * DAY }, AUTO_TOPUP_DEFAULTS, POSTAGE);
    assert.equal(stage?.nodeLabel, 'Main stage uploader');
    assert.equal(stage?.markedBy, TEST_OPERATOR.username);
    assert.deepEqual(stage?.coming, {
      due: false,
      dueAt: new Date(NOW + plan.dueInSeconds * 1000).toISOString(),
      ttlSeconds: 7.5 * DAY,
      days: 7,
      costPlur: '1000',
      costWithMarginPlur: '1100',
      sendPlur: '400',
      gasSend: false,
      alertedAt: alertedAt.toISOString(),
      sendAt: new Date(alertedAt.getTime() + DAY * 1000).toISOString(),
    });
    assert.equal(stage?.problem, null);
    assert.equal(catalogue?.coming, null, 'no alert, nothing coming');
    assert.equal(catalogue?.problem, 'The top-up failed.');
    assert.deepEqual(catalogue?.lastTopUp?.days, 7);
    assert.equal(view.sentTodayPlur, '400');
    const estimate = autoTopUpMonthlyEstimatePlur([20, 18], POSTAGE);
    assert.equal(view.monthlyEstimatePlur, estimate);
    assert.equal(view.dailyCeilingPlur, (BigInt(estimate) / 2n).toString());
  });

  it('says the send goes once the stamp is due and its alert a look-ahead old, or under two look-aheads', async () => {
    const { service, store, manager } = setup();
    const inventory = stampInventory();
    // The stage's batch is due and has two look-aheads left in 12 hours. The catalogue's falls due in 36 hours.
    inventory.stages[0]!.nodes[0]!.batch = fundingBatch({ ttlSeconds: 2.5 * DAY });
    inventory.catalogue!.batch = fundingBatch({ batchId: BATCH_CATALOGUE, depth: 18, ttlSeconds: 8.5 * DAY });
    manager!.inventoryAnswer = inventory;
    await service.setMarks(TEST_OPERATOR, true, [
      { nodeId: NODE_A, batchId: BATCH_STAGE },
      { nodeId: NODE_CATALOGUE, batchId: BATCH_CATALOGUE },
    ]);
    const alertedAt = new Date(NOW - 3600_000);
    const alert = {
      days: 7,
      costPlur: '1000',
      costWithMarginPlur: '1100',
      sendPlur: '400',
      gasSend: false,
      recordedAt: alertedAt,
      alertedAt,
    };
    await store.setAlert(BATCH_STAGE, alert);
    await store.setAlert(BATCH_CATALOGUE, alert);

    const [stage, catalogue] = (await service.view()).stamps;
    assert.equal(stage?.coming?.sendAt, new Date(NOW + 0.5 * DAY * 1000).toISOString());
    assert.equal(catalogue?.coming?.sendAt, new Date(NOW + 1.5 * DAY * 1000).toISOString());
  });

  it("names the node of a low chequebook's warning, with its label while the manager lists it", async () => {
    const { service, store, manager } = setup();
    const at = new Date(NOW);
    await store.raiseWarning({ kind: 'chequebook_low', batchId: null, nodeId: NODE_CATALOGUE }, 'It is low.', at);
    await store.raiseWarning({ kind: 'chequebook_low', batchId: null, nodeId: 'gone:uploader' }, 'It was low.', at);
    await store.raiseWarning({ kind: 'wallet_xdai', batchId: null }, 'Low on xDAI.', at);

    const pick = (view: AutoTopUpView) =>
      view.warnings.map((warning) => [warning.kind, warning.batchId, warning.nodeId, warning.nodeLabel]);
    assert.deepEqual(pick(await service.view()), [
      ['chequebook_low', null, NODE_CATALOGUE, 'Catalogue node'],
      ['chequebook_low', null, 'gone:uploader', null],
      ['wallet_xdai', null, null, null],
    ]);

    manager!.inventoryError = new Error('down');
    assert.deepEqual(pick(await service.view())[0], ['chequebook_low', null, NODE_CATALOGUE, null]);
  });
});

describe("stamp auto top-up's settings", () => {
  it('saves the numbers with who saved them, audits it, and answers them', async () => {
    const { service, audit } = setup();
    const settings = {
      ...AUTO_TOPUP_DEFAULTS,
      marginPercent: 20,
      chequebookWarningPlur: '25000000000000000',
      dailyCeilingPlur: '5000',
    };

    const view = await service.saveSettings(TEST_OPERATOR, settings);

    assert.deepEqual(view.settings, settings);
    assert.equal(view.settingsSavedBy, TEST_OPERATOR.username);
    assert.equal(view.settingsSavedAt, new Date(NOW).toISOString());
    assert.equal(view.dailyCeilingPlur, '5000', 'the ceiling saved is the one in force');
    const [entry] = audit.withAction('funding.auto_topup.settings');
    assert.equal(entry?.actor, TEST_OPERATOR);
    assert.deepEqual(entry?.details, { settings });
  });

  it('refuses numbers autoTopUpSettingsProblems refuses, and saves nothing', async () => {
    const { service, store } = setup();

    await assert.rejects(
      () => service.saveSettings(TEST_OPERATOR, { ...AUTO_TOPUP_DEFAULTS, topUpToDays: 7 }),
      RequestShapeError,
    );
    await assert.rejects(
      () => service.saveSettings(TEST_OPERATOR, { ...AUTO_TOPUP_DEFAULTS, chequebookWarningPlur: '1.5' }),
      RequestShapeError,
    );
    assert.equal(store.settingsRow, null);
  });
});

describe("stamp auto top-up's marks", () => {
  it("marks a stage's batch, the catalogue batch and an archive stamp, each with its node's label", async () => {
    const { service, manager, audit } = setup();
    manager!.inventoryAnswer = {
      ...stampInventory(),
      archiveBatches: [
        {
          ...fundingBatch({ batchId: BATCH_ARCHIVE, ttlSeconds: 90 * DAY }),
          nodeId: NODE_CATALOGUE,
          nodeLabel: 'Catalogue node',
          label: 'Archive 1',
          writable: true,
        },
      ],
    };

    const view = await service.setMarks(TEST_OPERATOR, true, [
      { nodeId: NODE_A, batchId: BATCH_STAGE },
      { nodeId: NODE_CATALOGUE, batchId: BATCH_CATALOGUE },
      { nodeId: NODE_CATALOGUE, batchId: BATCH_ARCHIVE },
    ]);

    assert.deepEqual(
      view.stamps.map((stamp) => [stamp.batchId, stamp.nodeLabel]),
      [
        [BATCH_STAGE, 'Main stage uploader'],
        [BATCH_CATALOGUE, 'Catalogue node'],
        [BATCH_ARCHIVE, 'Catalogue node'],
      ],
    );
    assert.equal(audit.withAction('funding.auto_topup.mark').length, 1);
  });

  it('refuses the whole request, and marks nothing, when one stamp cannot be marked', async () => {
    const { service, store, manager } = setup();
    const inventory = stampInventory();
    inventory.stages[0]!.nodes[2]!.batch = fundingBatch({ batchId: BATCH_RUNG, ttlSeconds: 0 });
    manager!.inventoryAnswer = inventory;

    for (const bad of [
      { nodeId: 'stage-9:nobody', batchId: BATCH_ARCHIVE },
      { nodeId: NODE_B, batchId: BATCH_CATALOGUE },
      { nodeId: NODE_RUNG, batchId: BATCH_RUNG },
    ]) {
      await assert.rejects(
        () => service.setMarks(TEST_OPERATOR, true, [{ nodeId: NODE_A, batchId: BATCH_STAGE }, bad]),
        (err: unknown) => err instanceof AutoTopUpNotMarkableError && err.problems.length === 1,
        JSON.stringify(bad),
      );
    }
    assert.equal(store.markRows.size, 0);
  });

  it('refuses a mark without a manager, or when it cannot be read', async () => {
    await assert.rejects(
      () => setup({ manager: null }).service.setMarks(TEST_OPERATOR, true, [{ nodeId: NODE_A, batchId: BATCH_STAGE }]),
      FundingRefusedError,
    );
    const down = setup();
    down.manager!.inventoryError = new Error('the manager is down');
    await assert.rejects(
      () => down.service.setMarks(TEST_OPERATOR, true, [{ nodeId: NODE_A, batchId: BATCH_STAGE }]),
      FundingManagerUnavailableError,
    );
  });

  it('takes the mark off with its alert and its warnings, without asking the manager', async () => {
    const { service, store, manager, audit } = setup();
    await service.setMarks(TEST_OPERATOR, true, [{ nodeId: NODE_A, batchId: BATCH_STAGE }]);
    await store.raiseWarning({ kind: 'stamp_expired', batchId: BATCH_STAGE }, 'It expired.', new Date(NOW));
    manager!.inventoryError = new Error('the manager is down');

    const view = await service.setMarks(TEST_OPERATOR, false, [{ nodeId: NODE_A, batchId: BATCH_STAGE }]);

    assert.deepEqual(view.stamps, []);
    assert.deepEqual(view.warnings, []);
    assert.deepEqual(audit.withAction('funding.auto_topup.unmark')[0]?.details, { batchIds: [BATCH_STAGE] });
  });
});

describe("stamp auto top-up's pauses", () => {
  it('pauses a job with who and when, and resumes it', async () => {
    const { service, audit } = setup();

    const paused = await service.setJobPaused(TEST_OPERATOR, 'wallet', true);
    assert.deepEqual(paused.jobs[1], {
      job: 'wallet',
      paused: true,
      pausedBy: TEST_OPERATOR.username,
      pausedAt: new Date(NOW).toISOString(),
      lastRunAt: null,
      lastOk: null,
      lastOutcome: null,
    });

    const resumed = await service.setJobPaused(TEST_OPERATOR, 'wallet', false);
    assert.equal(resumed.jobs[1]?.paused, false);
    assert.equal(resumed.jobs[1]?.pausedBy, null);
    assert.deepEqual(
      audit.withAction('funding.auto_topup.job').map((entry) => entry.details),
      [
        { job: 'wallet', paused: true },
        { job: 'wallet', paused: false },
      ],
    );
  });
});

describe("stamp auto top-up's Run jobs now", () => {
  it('runs the jobs that are not paused at once, in order, and answers the view with their runs, audited', async () => {
    const { service, audit } = setup();
    await service.setJobPaused(TEST_OPERATOR, 'wallet', true);

    const view = await service.runJobs(TEST_OPERATOR);

    assert.deepEqual(
      view.jobs.map((job) => [job.job, job.lastOk, job.lastOutcome]),
      [
        ['alert', true, 'The alert job ran.'],
        ['wallet', null, null],
        ['stamp', true, 'The stamp job ran.'],
      ],
    );
    assert.equal(view.jobs[0]!.lastRunAt, new Date(NOW).toISOString());
    assert.deepEqual(audit.entries.at(-1), {
      actor: TEST_OPERATOR,
      action: 'funding.auto_topup.run',
      details: {
        outcome: 'ran',
        jobs: [
          { job: 'alert', ok: true },
          { job: 'stamp', ok: true },
        ],
      },
    });
  });

  it('shows on each job why none ran when funding is not set up, and audits that', async () => {
    const { service, audit } = setup({ manager: null });

    const view = await service.runJobs(TEST_OPERATOR);

    const problem = 'Funding is not set up: the admin has no MANAGER_API_URL and MANAGER_API_TOKEN.';
    assert.deepEqual(
      view.jobs.map((job) => [job.job, job.lastOk, job.lastOutcome]),
      [
        ['alert', false, problem],
        ['wallet', false, problem],
        ['stamp', false, problem],
      ],
    );
    assert.deepEqual(audit.entries.at(-1)?.details, { outcome: 'unread', problem, jobs: ['alert', 'wallet', 'stamp'] });
  });

  it('is refused while another backend runs the jobs, and runs none of them here', async () => {
    const { service, store, audit } = setup();
    let release!: () => void;
    store.lockGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Another backend's tick over the same database holds the lock while its run goes on.
    const elsewhere = new AutoTopUpTick({
      store,
      manager: null,
      wallet: null,
      pins: new InMemoryFundingPinStore(),
      jobs: [],
      now: () => NOW,
    });
    const theirs = elsewhere.tick();

    await assert.rejects(service.runJobs(TEST_OPERATOR), AutoTopUpJobsRunningError);

    release();
    await theirs;
    assert.deepEqual(audit.entries.at(-1)?.details, { outcome: 'locked' });
    assert.ok((await service.view()).jobs.every((job) => job.lastRunAt === null));
  });
});

describe('marking an added batch', () => {
  const ADDED = `0x${'ad'.repeat(32)}`;
  const added = (over: Partial<FundingAddedBatch> = {}): FundingAddedBatch => ({
    batchId: ADDED,
    label: 'Partner batch',
    comment: null,
    owner: null,
    depth: 20,
    immutable: false,
    ttlSeconds: 10 * 86_400,
    state: 'active',
    readError: null,
    addedAt: '2026-12-09T10:00:00.000Z',
    ...over,
  });
  const listing = (batch: FundingAddedBatch | null) => {
    const read = fundingInventory();
    read.addedBatches = batch ? [batch] : [];
    return read;
  };

  it('marks one the manager lists under its added id, by its label, and refuses one gone, expired or misnamed', () => {
    assert.deepEqual(markableOf({ batchId: ADDED, nodeId: `added:${ADDED}` }, listing(added())), {
      batchId: ADDED,
      nodeId: `added:${ADDED}`,
      nodeLabel: 'Partner batch',
    });
    assert.match(
      String(markableOf({ batchId: ADDED, nodeId: `added:${ADDED}` }, listing(null))),
      /not an added batch the manager lists/,
    );
    assert.match(
      String(markableOf({ batchId: ADDED, nodeId: `added:${ADDED}` }, listing(added({ state: 'expired' })))),
      /cannot be topped up now/,
    );
    assert.match(
      String(markableOf({ batchId: `0x${'be'.repeat(32)}`, nodeId: `added:${ADDED}` }, listing(added()))),
      /not an added batch the manager lists/,
    );
  });
});
