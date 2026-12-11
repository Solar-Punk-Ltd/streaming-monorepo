import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

import {
  FUNDING_RUN_ARRIVAL_SLOW_MS,
  FUNDING_RUNS_FULL,
  type AdminFundingNode,
  type FundingRun,
  type FundingRunStartRequest,
  type FundingView,
  type StampOperationItemRequest,
} from '@streaming-monorepo/web2-admin-common';

import type { OperatorActor } from '../../src/domain/actor.js';
import { FundingRunNotFoundError, FundingRunRefusedError } from '../../src/domain/errors/index.js';
import {
  FUNDING_RUN_ASK_GRACE_MS,
  FUNDING_RUNS_READ_MS,
  FundingRunService,
} from '../../src/domain/funding/FundingRunService.js';

import { InMemoryAuditLog, TEST_OPERATOR } from './support/fakes.js';
import { FakeFundingRunReadings, FakeFundingRunRequests, InMemoryFundingRunStore } from './support/fundingRunFakes.js';

const OTHER_OPERATOR: OperatorActor = {
  kind: 'operator',
  userId: '00000000-0000-4000-8000-000000000002',
  username: 'other-operator',
};

const NODE = 'stage-1:uploader';
const CATALOGUE = 'catalogue';
const BATCH = `0x${'ab'.repeat(32)}`;
const OTHER_BATCH = `0x${'cd'.repeat(32)}`;
const ARCHIVE_BATCH = `0x${'ef'.repeat(32)}`;
const WALLET = '0x1111111111111111111111111111111111111111';
/** A send of another run, the Balance tab's or auto top-up's. */
const OTHER_SEND = '00000000-0000-4000-b000-000000000001';

function node(nodeId: string, label: string, xbzzPlur: string | null, batchId: string | null): AdminFundingNode {
  return {
    nodeId,
    label,
    role: 'uploader',
    walletAddress: WALLET,
    xdaiWei: '1000000000000000000',
    xbzzPlur,
    readError: null,
    batch:
      batchId === null
        ? null
        : {
            batchId,
            depth: 22,
            immutable: false,
            usable: true,
            ttlSeconds: 86_400,
            fillRatio: 0.1,
            readError: null,
          },
    pin: 'pinned',
    pinnedAddress: WALLET,
  };
}

function fundingView(): FundingView {
  return {
    configured: true,
    wallet: null,
    chainId: 100,
    stages: [{ stageId: 'stage-1', name: 'Stage 1', nodes: [node(NODE, 'Uploader', '500', BATCH)] }],
    catalogue: node(CATALOGUE, 'Catalogue', '0', null),
    postage: null,
    observedAt: null,
    managerError: null,
    openBulkId: null,
    openStampBulkId: null,
    openChequebookBulkId: null,
    addedBatches: [],
    addedChequebooks: [],
  };
}

const TOP_UP: FundingRunStartRequest = {
  choice: { kind: 'stamps', operation: 'topup', days: 10, batches: [{ nodeId: NODE, batchId: BATCH }] },
  title: 'Top up 1 batch',
  needs: [{ nodeId: NODE, fundPlur: '1000', noGas: false }],
};

const TOP_UP_ITEM: StampOperationItemRequest = {
  kind: 'topup',
  nodeId: NODE,
  batchId: BATCH,
  expectedDepth: 22,
  days: 10,
  pricePerChunkPerBlockPlur: '24000',
};

function archiveStamp(needs = true): FundingRunStartRequest {
  return {
    choice: { kind: 'archive_stamp', depth: 20, days: 30, label: null },
    title: 'Buy an archive stamp',
    needs: needs ? [{ nodeId: CATALOGUE, fundPlur: '1000', noGas: false }] : [],
  };
}

let clock: number;
let sequence: number;
let store: InMemoryFundingRunStore;
let readings: FakeFundingRunReadings;
let requests: FakeFundingRunRequests;
let audit: InMemoryAuditLog;
let service: FundingRunService;

beforeEach(() => {
  clock = 1_800_000_000_000;
  sequence = 0;
  store = new InMemoryFundingRunStore(() => clock);
  readings = new FakeFundingRunReadings(fundingView());
  requests = new FakeFundingRunRequests(readings, () => clock);
  audit = new InMemoryAuditLog();
  service = new FundingRunService({
    store,
    readings,
    requests,
    audit,
    now: () => clock,
    newId: () => {
      sequence += 1;
      return `00000000-0000-4000-a000-${String(sequence).padStart(12, '0')}`;
    },
  });
});

/** Sets what a node holds in the view the manager answers. */
function holds(nodeId: string, xbzzPlur: string | null): void {
  for (const one of [...readings.viewAnswer.stages.flatMap((stage) => stage.nodes), readings.viewAnswer.catalogue]) {
    if (one?.nodeId === nodeId) one.xbzzPlur = xbzzPlur;
  }
}

/** Settles every transfer of a send now, as the manager would answer them confirmed. */
function settle(bulkId: string): void {
  const send = readings.sends.get(bulkId)!;
  readings.sends.set(bulkId, {
    items: send.items.map((item) => ({ ...item, state: 'confirmed', settled: true })),
    settledAt: clock,
  });
}

/** Moves the clock past the shared reading, so the next read reads the manager again. */
function later(ms = FUNDING_RUNS_READ_MS): void {
  clock += ms;
}

async function read(runId: string, viewer: OperatorActor = TEST_OPERATOR): Promise<FundingRun> {
  later();
  return service.get(viewer, runId);
}

function refusedWith(problem: FundingRunRefusedError['problem']): (error: unknown) => boolean {
  return (error) => error instanceof FundingRunRefusedError && error.problem === problem;
}

describe('starting a run', () => {
  it('fixes each target from its own reading of the node and holds the batch it acts on, never the node', async () => {
    const run = await service.start(TEST_OPERATOR, TOP_UP);

    assert.deepEqual(run.needs, [
      { nodeId: NODE, nodeLabel: 'Uploader', fundPlur: '1000', noGas: false, targetXbzzPlur: '1500' },
    ]);
    assert.deepEqual(run.holds, [{ kind: 'batch', key: BATCH }]);
    assert.equal(run.step, 'needs');
    assert.deepEqual(run.actions, ['send', 'cancel']);
    assert.equal(run.startedByYou, true);
    assert.equal(audit.withAction('funding.run.start').length, 1);
  });

  it('starts at Run with nothing to fund', async () => {
    const run = await service.start(TEST_OPERATOR, archiveStamp(false));

    assert.equal(run.step, 'confirm');
    assert.deepEqual(run.actions, ['operation', 'needs', 'cancel']);
  });

  it('refuses a sixth open run with its sentence, and a run that names what an open run holds with that run', async () => {
    const first = await service.start(TEST_OPERATOR, TOP_UP);
    await assert.rejects(
      service.start(OTHER_OPERATOR, TOP_UP),
      (error) => refusedWith('in_run')(error) && (error as FundingRunRefusedError).runId === first.id,
    );
    for (let index = 0; index < 4; index += 1) await service.start(TEST_OPERATOR, archiveStamp());
    await assert.rejects(
      service.start(TEST_OPERATOR, archiveStamp()),
      (error) => refusedWith('limit')(error) && (error as Error).message === FUNDING_RUNS_FULL,
    );
  });

  it('refuses a batch or a node the manager does not list, and a need for a node the choice does not make pay', async () => {
    await assert.rejects(
      service.start(TEST_OPERATOR, {
        ...TOP_UP,
        choice: { kind: 'stamps', operation: 'topup', days: 10, batches: [{ nodeId: NODE, batchId: OTHER_BATCH }] },
      }),
      refusedWith('unknown'),
    );
    await assert.rejects(
      service.start(TEST_OPERATOR, { ...TOP_UP, choice: { kind: 'chequebooks', targetPlur: '1', nodeIds: ['gone'] } }),
      refusedWith('unknown'),
    );
    await assert.rejects(
      service.start(TEST_OPERATOR, { ...TOP_UP, needs: [{ nodeId: CATALOGUE, fundPlur: '1', noGas: false }] }),
      refusedWith('unknown'),
    );
    assert.equal(store.runs.size, 0);
  });

  it('takes an archive stamp the manager lists on the node that holds it', async () => {
    readings.archived = [{ nodeId: NODE, batchId: ARCHIVE_BATCH }];
    const run = await service.start(TEST_OPERATOR, {
      ...TOP_UP,
      choice: {
        kind: 'stamps',
        operation: 'topup',
        days: 10,
        batches: [{ nodeId: NODE, batchId: `0x${ARCHIVE_BATCH.slice(2).toUpperCase()}` }],
      },
    });

    assert.deepEqual(run.holds, [{ kind: 'batch', key: ARCHIVE_BATCH }]);
  });
});

describe('a run for what the brand wallet pays for by contract', () => {
  const ADDED = `0x${'e4'.repeat(32)}`;
  const ADDED_CHEQUEBOOK = '0x2222222222222222222222222222222222222222';
  const addedView = (): FundingView => ({
    ...fundingView(),
    addedBatches: [
      {
        batchId: ADDED,
        label: 'Partner batch',
        comment: null,
        owner: null,
        depth: 20,
        immutable: false,
        ttlSeconds: 864_000,
        state: 'active',
        readError: null,
        addedAt: '2026-12-09T10:00:00.000Z',
      },
    ],
    addedChequebooks: [
      {
        address: ADDED_CHEQUEBOOK,
        label: 'Partner chequebook',
        comment: null,
        totalPlur: '0',
        readError: null,
        addedAt: '2026-12-09T10:00:00.000Z',
      },
    ],
  });

  it('starts at Run with nothing to fund, holding the added batch or chequebook', async () => {
    readings.viewAnswer = addedView();
    const stamps = await service.start(TEST_OPERATOR, {
      choice: { kind: 'stamps', operation: 'topup', days: 10, batches: [{ nodeId: `added:${ADDED}`, batchId: ADDED }] },
      title: 'Top up 1 batch',
      needs: [],
    });
    assert.equal(stamps.step, 'confirm');
    assert.deepEqual(stamps.holds, [{ kind: 'batch', key: ADDED }]);

    const chequebooks = await service.start(TEST_OPERATOR, {
      choice: { kind: 'chequebooks', targetPlur: '1', nodeIds: [`added:${ADDED_CHEQUEBOOK}`] },
      title: 'Bring 1 chequebook to 1 xBZZ',
      needs: [],
    });
    assert.equal(chequebooks.step, 'confirm');
  });

  it('refuses an added batch or chequebook not on the list, and a dilution of an added batch', async () => {
    readings.viewAnswer = addedView();
    const other = `0x${'f5'.repeat(32)}`;
    await assert.rejects(
      service.start(TEST_OPERATOR, {
        choice: {
          kind: 'stamps',
          operation: 'topup',
          days: 10,
          batches: [{ nodeId: `added:${other}`, batchId: other }],
        },
        title: 'Top up 1 batch',
        needs: [],
      }),
      refusedWith('unknown'),
    );
    await assert.rejects(
      service.start(TEST_OPERATOR, {
        choice: {
          kind: 'stamps',
          operation: 'dilute',
          steps: 1,
          batches: [{ nodeId: `added:${ADDED}`, batchId: ADDED }],
        },
        title: 'Dilute 1 batch',
        needs: [],
      }),
      refusedWith('unknown'),
    );
    await assert.rejects(
      service.start(TEST_OPERATOR, {
        choice: { kind: 'chequebooks', targetPlur: '1', nodeIds: ['added:0x3333333333333333333333333333333333333333'] },
        title: 'Bring 1 chequebook to 1 xBZZ',
        needs: [],
      }),
      refusedWith('unknown'),
    );
    assert.equal(store.runs.size, 0);
  });
});

describe('the send', () => {
  it('writes its id before it asks for the send, and sends the needs themselves first', async () => {
    const run = await service.start(TEST_OPERATOR, TOP_UP);
    requests.before = (ask) => {
      const event = store.runs.get(run.id)!.events.at(-1)!;
      assert.deepEqual([event.kind, event.recordId], ['sent', ask.id], 'the id is written before the send');
    };

    const sent = await service.send(OTHER_OPERATOR, run.id);

    assert.deepEqual(requests.asked, [
      { kind: 'send', id: sent.sends[0]!.bulkId, items: [{ nodeId: NODE, kind: 'xbzz', amount: '1000' }] },
    ]);
    assert.equal(sent.step, 'sending');
    assert.equal(sent.sends[0]!.sentBy, OTHER_OPERATOR.username);
    assert.equal(audit.withAction('funding.run.send').length, 1);
  });

  it('takes its event back when the send is refused before anything was journalled', async () => {
    const run = await service.start(TEST_OPERATOR, TOP_UP);
    requests.refusal = new Error('The brand wallet cannot pay for it.');

    await assert.rejects(service.send(TEST_OPERATOR, run.id), /cannot pay/);

    assert.deepEqual(store.kindsOf(run.id), ['started']);
    const again = await read(run.id);
    assert.deepEqual([again.step, again.actions], ['needs', ['send', 'cancel']]);
  });

  it('keeps its event when the send was journalled before the refusal', async () => {
    const run = await service.start(TEST_OPERATOR, TOP_UP);
    requests.refusal = new Error('The manager could not be reached.');
    requests.writeBeforeRefusal = true;

    await assert.rejects(service.send(TEST_OPERATOR, run.id));

    assert.deepEqual(store.kindsOf(run.id), ['started', 'sent']);
    assert.equal((await read(run.id)).step, 'sending');
  });

  it('waits its turn while another send from the brand wallet is on its way', async () => {
    readings.viewAnswer.openBulkId = OTHER_SEND;
    const run = await service.start(TEST_OPERATOR, TOP_UP);

    assert.deepEqual([run.waitingFor, run.actions], ['send', ['cancel']]);
    await assert.rejects(service.send(TEST_OPERATOR, run.id), refusedWith('turn'));
    assert.deepEqual(requests.asked, []);
    assert.deepEqual(store.kindsOf(run.id), ['started']);

    readings.viewAnswer.openBulkId = null;
    assert.deepEqual((await read(run.id)).actions, ['send', 'cancel']);
  });
});

describe('a reload after the send', () => {
  it('reads Arrival once the send settled and offers no send for 2 minutes, then the difference alone', async () => {
    const run = await service.start(TEST_OPERATOR, TOP_UP);
    const bulkId = (await service.send(TEST_OPERATOR, run.id)).sends[0]!.bulkId;
    settle(bulkId);

    // Read again, as a reload does, with the funds not on the node yet.
    const arriving = await read(run.id, OTHER_OPERATOR);
    assert.deepEqual([arriving.step, arriving.slow, arriving.actions], ['arriving', false, ['end']]);
    assert.equal(arriving.startedByYou, false);

    clock = readings.sends.get(bulkId)!.settledAt! + FUNDING_RUN_ARRIVAL_SLOW_MS - 1;
    assert.deepEqual((await service.get(TEST_OPERATOR, run.id)).actions, ['end'], 'no send before 2 minutes');

    later(1);
    const slow = await service.get(TEST_OPERATOR, run.id);
    assert.deepEqual([slow.step, slow.slow, slow.actions], ['arriving', true, ['send', 'end']]);
    await service.send(TEST_OPERATOR, run.id);
    assert.deepEqual(requests.asked.at(-1), {
      kind: 'send',
      id: requests.asked.at(-1)!.id,
      items: [{ nodeId: NODE, kind: 'xbzz', amount: slow.missing[0]!.fundPlur! }],
    });
    assert.notEqual(slow.missing[0]!.fundPlur, '1000', 'the difference, rounded up, not the need again');
  });

  it('records the arrival once, and stays at Run when another operation pays from the same wallet after', async () => {
    const run = await service.start(TEST_OPERATOR, TOP_UP);
    settle((await service.send(TEST_OPERATOR, run.id)).sends[0]!.bulkId);
    holds(NODE, '1500');

    assert.equal((await read(run.id)).step, 'confirm');
    assert.equal((await read(run.id)).step, 'confirm');
    assert.deepEqual(store.kindsOf(run.id), ['started', 'sent', 'arrived']);

    holds(NODE, '200');
    const paidDown = await read(run.id);
    assert.deepEqual([paidDown.step, paidDown.actions], ['confirm', ['operation', 'needs', 'end']]);
  });

  it('fixes the needs afresh at Run, and then sends the new needs themselves', async () => {
    const run = await service.start(TEST_OPERATOR, TOP_UP);
    settle((await service.send(TEST_OPERATOR, run.id)).sends[0]!.bulkId);
    holds(NODE, '1500');
    await read(run.id);
    holds(NODE, '200');

    const fixed = await service.needs(TEST_OPERATOR, run.id, {
      needs: [{ nodeId: NODE, fundPlur: '800', noGas: false }],
    });
    assert.equal(fixed.needs[0]!.targetXbzzPlur, '1000');
    assert.deepEqual([fixed.step, fixed.actions], ['needs', ['send', 'end']]);
    await service.send(TEST_OPERATOR, run.id);
    const last = requests.asked.at(-1)!;
    assert.deepEqual(last.kind === 'send' ? last.items : null, [{ nodeId: NODE, kind: 'xbzz', amount: '800' }]);
  });
});

describe('an id with no record', () => {
  it('reads a send nothing was journalled under as never made', async () => {
    const run = await service.start(TEST_OPERATOR, TOP_UP);
    await store.nameRecord(run.id, 'sent', OTHER_SEND, TEST_OPERATOR);

    const again = await read(run.id);
    assert.deepEqual([again.sends, again.step, again.actions], [[], 'needs', ['send', 'cancel']]);
  });

  it('reads an operation with no record as never asked for', async () => {
    const run = await service.start(TEST_OPERATOR, archiveStamp(false));
    await store.nameRecord(run.id, 'asked', OTHER_SEND, TEST_OPERATOR);

    const again = await read(run.id);
    assert.deepEqual([again.operation, again.step], [null, 'confirm']);
  });

  it('keeps an operation id with no record while its request may still be in flight', async () => {
    const run = await service.start(TEST_OPERATOR, archiveStamp(false));
    await store.nameRecord(run.id, 'asked', OTHER_SEND, TEST_OPERATOR);

    clock += FUNDING_RUN_ASK_GRACE_MS - 1;
    await service.get(TEST_OPERATOR, run.id);

    assert.equal(store.kindsOf(run.id).includes('asked'), true);
    await assert.rejects(service.act(TEST_OPERATOR, run.id, { action: 'cancel' }), refusedWith('not_now'));
    assert.deepEqual(audit.withAction('funding.run.ask_dropped'), []);
  });

  it('drops an operation id left with no record past the grace, so the run may be cancelled or ask again', async () => {
    const cancelled = await service.start(TEST_OPERATOR, archiveStamp(false));
    const asking = await service.start(TEST_OPERATOR, TOP_UP);
    await store.nameRecord(cancelled.id, 'asked', OTHER_SEND, TEST_OPERATOR);
    settle((await service.send(TEST_OPERATOR, asking.id)).sends[0]!.bulkId);
    holds(NODE, '1500');
    await read(asking.id);
    await store.nameRecord(asking.id, 'asked', '00000000-0000-4000-b000-000000000002', TEST_OPERATOR);

    clock += FUNDING_RUN_ASK_GRACE_MS;
    const listed = await service.list(TEST_OPERATOR);

    assert.deepEqual(
      listed.runs.map((one) => [one.id, one.step, one.actions]),
      [
        [cancelled.id, 'confirm', ['operation', 'needs', 'cancel']],
        [asking.id, 'confirm', ['operation', 'needs', 'end']],
      ],
    );
    // The runs are read side by side, so their entries come in either order.
    assert.deepEqual(
      audit
        .withAction('funding.run.ask_dropped')
        .map((entry) => [entry.actor, String(entry.details?.['runId'])])
        .sort((a, b) => String(a[1]).localeCompare(String(b[1]))),
      [
        [{ kind: 'system', reason: 'funding run' }, cancelled.id],
        [{ kind: 'system', reason: 'funding run' }, asking.id],
      ],
    );
    await service.act(TEST_OPERATOR, cancelled.id, { action: 'cancel' });
    const running = await service.operation(TEST_OPERATOR, asking.id, {
      kind: 'stamps',
      request: { items: [TOP_UP_ITEM] },
    });
    assert.equal(running.step, 'running');
  });

  it('never drops an operation id whose record was written, however long ago', async () => {
    const run = await service.start(TEST_OPERATOR, archiveStamp(false));
    await service.operation(TEST_OPERATOR, run.id, {
      kind: 'archive_stamp',
      request: { depth: 20, days: 30, label: null, costPlur: '1' },
    });

    clock += 10 * FUNDING_RUN_ASK_GRACE_MS;
    const again = await service.get(TEST_OPERATOR, run.id);

    assert.equal(again.step, 'running');
    assert.equal(store.kindsOf(run.id).includes('asked'), true);
    assert.deepEqual(audit.withAction('funding.run.ask_dropped'), []);
  });
});

describe('the operation', () => {
  async function atRun(): Promise<FundingRun> {
    const run = await service.start(TEST_OPERATOR, TOP_UP);
    settle((await service.send(TEST_OPERATOR, run.id)).sends[0]!.bulkId);
    holds(NODE, '1500');
    return read(run.id);
  }

  it('writes its id before it asks, and the read that finds its end finishes the run once', async () => {
    const run = await atRun();
    requests.before = (ask) => {
      const event = store.runs.get(run.id)!.events.at(-1)!;
      assert.deepEqual([event.kind, event.recordId], ['asked', ask.id], 'the id is written before the operation');
    };

    const running = await service.operation(TEST_OPERATOR, run.id, {
      kind: 'stamps',
      request: { items: [TOP_UP_ITEM] },
    });
    assert.deepEqual([running.step, running.actions], ['running', []]);
    const recordId = requests.asked.at(-1)!.id;

    readings.stampBulks.set(
      recordId,
      readings.stampBulks.get(recordId)!.map((item) => ({ ...item, state: 'confirmed', settled: true })),
    );
    later();
    const listed = (await service.list(OTHER_OPERATOR)).runs;
    later();
    await service.list(TEST_OPERATOR);
    assert.deepEqual(
      listed.map((one) => [one.state, one.step, one.actions, one.holds]),
      [['done', 'done', ['dismiss'], []]],
    );
    assert.equal(audit.withAction('funding.run.finish').length, 1, 'finished once');
    assert.deepEqual(store.holdsOf(run.id), [], 'what it held is free');
  });

  it('fails the run with the reason its record failed with', async () => {
    const run = await atRun();
    await service.operation(TEST_OPERATOR, run.id, { kind: 'stamps', request: { items: [TOP_UP_ITEM] } });
    const recordId = requests.asked.at(-1)!.id;
    readings.stampBulks.set(
      recordId,
      readings.stampBulks.get(recordId)!.map((item) => ({
        ...item,
        state: 'failed',
        settled: true,
        error: 'The batch expired.',
      })),
    );

    const failed = await read(run.id);
    assert.deepEqual(
      [failed.state, failed.failure],
      ['failed', `A stamp operation on ${NODE} failed: The batch expired.`],
    );
  });

  it('refuses an operation that names something the run did not choose, and asks for nothing', async () => {
    const run = await atRun();

    await assert.rejects(
      service.operation(TEST_OPERATOR, run.id, {
        kind: 'stamps',
        request: { items: [{ ...TOP_UP_ITEM, days: 11 }] },
      }),
      refusedWith('not_chosen'),
    );
    assert.equal(requests.asked.filter((ask) => ask.kind === 'stamps').length, 0);
    assert.equal(store.kindsOf(run.id).includes('asked'), false);
  });

  it('takes its event back when the operation is refused before its record was written', async () => {
    const run = await atRun();
    requests.refusal = new Error('The price of postage moved.');

    await assert.rejects(
      service.operation(TEST_OPERATOR, run.id, { kind: 'stamps', request: { items: [TOP_UP_ITEM] } }),
      /price of postage moved/,
    );
    assert.equal(store.kindsOf(run.id).includes('asked'), false);
    requests.refusal = null;
    const running = await service.operation(TEST_OPERATOR, run.id, {
      kind: 'stamps',
      request: { items: [TOP_UP_ITEM] },
    });
    assert.equal(running.step, 'running', 'a confirm again is taken');
  });

  it('waits its turn while another stamp operation or another archive stamp purchase is on its way', async () => {
    readings.viewAnswer.openStampBulkId = OTHER_SEND;
    const run = await atRun();
    assert.deepEqual([run.waitingFor, run.actions], ['operation', ['needs', 'end']]);
    await assert.rejects(
      service.operation(TEST_OPERATOR, run.id, { kind: 'stamps', request: { items: [TOP_UP_ITEM] } }),
      refusedWith('turn'),
    );

    readings.archiveTurn = true;
    const archive = await service.start(TEST_OPERATOR, archiveStamp(false));
    assert.equal(archive.waitingFor, 'operation');
    const choice = { depth: 20, days: 30, label: null, costPlur: '1' };
    await assert.rejects(
      service.operation(TEST_OPERATOR, archive.id, { kind: 'archive_stamp', request: choice }),
      refusedWith('turn'),
    );
    assert.equal(requests.asked.filter((ask) => ask.kind !== 'send').length, 0);

    readings.archiveTurn = false;
    later();
    await service.operation(TEST_OPERATOR, archive.id, { kind: 'archive_stamp', request: choice });
    assert.equal(requests.asked.at(-1)!.kind, 'archive_stamp');
  });

  it("confirms an archive's purchase with the archive the run is for", async () => {
    const run = await service.start(TEST_OPERATOR, {
      choice: { kind: 'archive_job', jobId: 'job-1', depth: 20, days: 30, label: 'Alps' },
      title: 'Buy a stamp for the archive',
      needs: [],
    });
    const choice = { depth: 20, days: 30, label: 'Alps', costPlur: '1' };

    const running = await service.operation(TEST_OPERATOR, run.id, { kind: 'archive_job', request: choice });

    assert.deepEqual(requests.asked, [{ kind: 'archive_job', id: requests.asked[0]!.id, jobId: 'job-1', choice }]);
    assert.equal(running.step, 'running');
    assert.deepEqual(run.holds, [{ kind: 'archive_job', key: 'job-1' }]);
  });
});

describe('cancel, end and dismiss', () => {
  it('cancels only while nothing has moved, and frees what the run held', async () => {
    const sent = await service.start(TEST_OPERATOR, TOP_UP);
    await service.send(TEST_OPERATOR, sent.id);
    await assert.rejects(service.act(TEST_OPERATOR, sent.id, { action: 'cancel' }), refusedWith('not_now'));

    const fresh = await service.start(TEST_OPERATOR, archiveStamp());
    const after = await service.act(OTHER_OPERATOR, fresh.id, { action: 'cancel' });

    assert.deepEqual(
      after.runs.map((one) => one.id),
      [sent.id],
    );
    await assert.rejects(service.get(TEST_OPERATOR, fresh.id), FundingRunNotFoundError);
    assert.equal(audit.withAction('funding.run.cancel').length, 1);
  });

  it('ends only once a send has settled, before the operation, with the sentence of who ended it', async () => {
    const run = await service.start(TEST_OPERATOR, TOP_UP);
    await assert.rejects(service.act(TEST_OPERATOR, run.id, { action: 'end' }), refusedWith('not_now'));
    const bulkId = (await service.send(TEST_OPERATOR, run.id)).sends[0]!.bulkId;
    await assert.rejects(service.act(TEST_OPERATOR, run.id, { action: 'end' }), refusedWith('not_now'));
    settle(bulkId);
    later();

    const after = await service.act(OTHER_OPERATOR, run.id, { action: 'end' });

    assert.deepEqual(
      after.runs.map((one) => [one.state, one.failure, one.actions]),
      [
        [
          'failed',
          `Ended by ${OTHER_OPERATOR.username} before the operation was asked for. What was sent stays on the nodes.`,
          ['dismiss'],
        ],
      ],
    );
    assert.deepEqual(store.holdsOf(run.id), []);
  });

  it('dismisses only once the run has finished, for everyone', async () => {
    const run = await service.start(TEST_OPERATOR, archiveStamp(false));
    await assert.rejects(service.act(TEST_OPERATOR, run.id, { action: 'dismiss' }), refusedWith('not_now'));
    await service.operation(TEST_OPERATOR, run.id, {
      kind: 'archive_stamp',
      request: { depth: 20, days: 30, label: null, costPlur: '1' },
    });
    const recordId = requests.asked.at(-1)!.id;
    readings.archivePurchases.set(recordId, { ...readings.archivePurchases.get(recordId)!, state: 'usable' });
    assert.equal((await read(run.id)).state, 'done');

    const after = await service.act(OTHER_OPERATOR, run.id, { action: 'dismiss' });

    assert.deepEqual(after.runs, []);
    assert.deepEqual((await service.list(TEST_OPERATOR)).runs, []);
  });
});

describe('reading the manager', () => {
  it('asks the manager nothing while no run is open', async () => {
    assert.deepEqual(await service.list(TEST_OPERATOR), { runs: [], max: 5 });
    const run = await service.start(TEST_OPERATOR, TOP_UP);
    settle((await service.send(TEST_OPERATOR, run.id)).sends[0]!.bulkId);
    later();
    await service.act(TEST_OPERATOR, run.id, { action: 'end' });
    const before = { ...readings.calls };

    later();
    const listed = await service.list(TEST_OPERATOR);

    assert.equal(listed.runs[0]!.state, 'failed');
    assert.equal(readings.calls.view, before.view, 'no view of the manager');
    assert.equal(readings.calls.archivePurchaseUnderWay, before.archivePurchaseUnderWay);
  });

  it('shares one reading of the manager for 5 s, and a step reads afresh', async () => {
    const run = await service.start(TEST_OPERATOR, archiveStamp());
    const started = readings.calls.view;

    await service.list(TEST_OPERATOR);
    later(FUNDING_RUNS_READ_MS - 1);
    await service.list(OTHER_OPERATOR);
    await service.get(TEST_OPERATOR, run.id);
    assert.equal(readings.calls.view, started, 'every read within 5 s shares one reading');

    later(1);
    await service.list(TEST_OPERATOR);
    assert.equal(readings.calls.view, started + 1);

    await service.send(TEST_OPERATOR, run.id);
    assert.ok(readings.calls.view > started + 1, 'a step reads afresh');
  });
});
