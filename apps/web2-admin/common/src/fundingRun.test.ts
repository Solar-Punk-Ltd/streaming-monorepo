import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { NODE_GAS_FUND_WEI } from './autoTopUp.js';
import type { BatchPurchase } from './batchPurchase.js';
import type { FundingStampItem } from './funding.js';
import {
  FUNDING_RUN_ARRIVAL_SLOW_MS,
  FUNDING_RUNS_FULL,
  FUNDING_RUNS_MAX,
  FUNDING_RUNS_PATH,
  fundingRunActionsPath,
  fundingRunArrival,
  fundingRunHolds,
  fundingRunNeeds,
  fundingRunPath,
  fundingRunProgress,
  fundingRunStanding,
  fundingRunTransfers,
  operationMatchesChoice,
  runHolding,
  type FundingRunChoice,
  type FundingRunFacts,
  type FundingRunNodeReading,
} from './fundingRun.js';

const RUN = '0b6f4c1e-3a52-4d0f-9c1b-7e2a5d8f9a10';
const BATCH_A = `0x${'a'.repeat(64)}`;
const BATCH_B = `0x${'b'.repeat(64)}`;
/** One xBZZ, in PLUR. */
const XBZZ = 10n ** 16n;

function node(nodeId: string, xbzz: bigint | null, xdai: bigint | null): FundingRunNodeReading {
  return { nodeId, label: `Node ${nodeId}`, xbzzPlur: xbzz?.toString() ?? null, xdaiWei: xdai?.toString() ?? null };
}

describe('the paths of a run', () => {
  it('are under the Funding page, by the run id in lower case', () => {
    assert.equal(FUNDING_RUNS_PATH, '/api/funding/runs');
    assert.equal(fundingRunPath(RUN.toUpperCase()), `/api/funding/runs/${RUN}`);
    assert.equal(fundingRunActionsPath(RUN), `/api/funding/runs/${RUN}/actions`);
  });

  it('refuse an id that is no UUID, so nothing else reaches a path', () => {
    assert.throws(() => fundingRunPath('../pins'));
  });

  it('say five in the sentence a sixth start is refused with', () => {
    assert.equal(FUNDING_RUNS_MAX, 5);
    assert.match(FUNDING_RUNS_FULL, /^All five funding runs are in use\./);
  });
});

describe('what a run holds', () => {
  it('is each ticked batch, once, and no node', () => {
    const choice: FundingRunChoice = {
      kind: 'stamps',
      operation: 'topup',
      days: 30,
      batches: [
        { nodeId: 'n1', batchId: BATCH_A },
        { nodeId: 'n1', batchId: BATCH_B },
      ],
    };
    assert.deepEqual(fundingRunHolds(choice), [
      { kind: 'batch', key: BATCH_A },
      { kind: 'batch', key: BATCH_B },
    ]);
  });

  it('is each ticked chequebook, by its node', () => {
    assert.deepEqual(fundingRunHolds({ kind: 'chequebooks', targetPlur: '10', nodeIds: ['n1'] }), [
      { kind: 'chequebook', key: 'n1' },
    ]);
  });

  it('is the row Buy new buys for, and the archive whose stamp is bought', () => {
    const buy: FundingRunChoice = {
      kind: 'batch_purchase',
      purpose: 'rung',
      nodeId: 'n1',
      depth: 22,
      immutable: false,
      days: 30,
    };
    assert.deepEqual(fundingRunHolds(buy), [{ kind: 'row', key: 'n1' }]);
    const job: FundingRunChoice = { kind: 'archive_job', jobId: RUN, depth: 22, days: 30, label: null };
    assert.deepEqual(fundingRunHolds(job), [{ kind: 'archive_job', key: RUN }]);
  });

  it('is nothing for an archive stamp bought on the Stamps tab, so several are funded at once', () => {
    assert.deepEqual(fundingRunHolds({ kind: 'archive_stamp', depth: 22, days: 30, label: null }), []);
  });

  it('lets a top-up, a chequebook move and a purchase on one node run side by side', () => {
    const topUp = fundingRunHolds({
      kind: 'stamps',
      operation: 'topup',
      days: 30,
      batches: [{ nodeId: 'n1', batchId: BATCH_A }],
    });
    const cheque = fundingRunHolds({ kind: 'chequebooks', targetPlur: '10', nodeIds: ['n1'] });
    const buy = fundingRunHolds({
      kind: 'batch_purchase',
      purpose: 'rung',
      nodeId: 'n1',
      depth: 22,
      immutable: false,
      days: 30,
    });
    const open = [{ id: 'top-up', state: 'open' as const, holds: topUp }];
    assert.equal(runHolding(open, cheque), null);
    assert.equal(runHolding(open, buy), null);
    assert.equal(runHolding(open, topUp)?.id, 'top-up');
  });

  it('finds the open run that holds a batch, and no finished one', () => {
    const holds = [{ kind: 'batch' as const, key: BATCH_A }];
    const open = { id: 'open', state: 'open' as const, holds };
    const done = { id: 'done', state: 'done' as const, holds };
    assert.equal(runHolding([done, open], holds)?.id, 'open');
    assert.equal(runHolding([done], holds), null);
    assert.equal(runHolding([open], [{ kind: 'row', key: BATCH_A }]), null);
  });
});

describe('what the nodes need and are to hold', () => {
  it('fixes each target from what the node holds now plus what it needs', () => {
    const needs = fundingRunNeeds(
      [node('n1', 2n * XBZZ, 0n)],
      [
        { nodeId: 'n1', fundPlur: (3n * XBZZ).toString(), noGas: true },
        { nodeId: 'n2', fundPlur: null, noGas: false },
      ],
    );
    assert.deepEqual(needs, [
      {
        nodeId: 'n1',
        nodeLabel: 'Node n1',
        fundPlur: (3n * XBZZ).toString(),
        noGas: true,
        targetXbzzPlur: (5n * XBZZ).toString(),
      },
    ]);
  });

  it('counts a node that could not be read from none', () => {
    const [need] = fundingRunNeeds([node('n1', null, null)], [{ nodeId: 'n1', fundPlur: '7', noGas: false }]);
    assert.equal(need?.targetXbzzPlur, '7');
  });

  it('misses nothing once every node holds its target and some xDAI', () => {
    const needs = fundingRunNeeds([node('n1', 0n, 0n)], [{ nodeId: 'n1', fundPlur: XBZZ.toString(), noGas: true }]);
    assert.deepEqual(fundingRunArrival([node('n1', XBZZ, 1n)], needs), { missing: [], unread: false });
  });

  it('misses the difference, rounded up to three decimals of xBZZ, and the gas', () => {
    const needs = fundingRunNeeds([node('n1', 0n, 0n)], [{ nodeId: 'n1', fundPlur: XBZZ.toString(), noGas: true }]);
    const arrival = fundingRunArrival([node('n1', XBZZ - 12_345n, 0n)], needs);
    assert.deepEqual(arrival, {
      missing: [{ nodeId: 'n1', fundPlur: (XBZZ / 1000n).toString(), noGas: true }],
      unread: false,
    });
  });

  it('counts a node it cannot read as lacking what it was to be sent', () => {
    const needs = fundingRunNeeds([node('n1', 0n, 5n)], [{ nodeId: 'n1', fundPlur: '9', noGas: false }]);
    assert.deepEqual(fundingRunArrival([], needs), {
      missing: [{ nodeId: 'n1', fundPlur: '9', noGas: false }],
      unread: true,
    });
  });

  it('sends each node the xBZZ it lacks and the gas, and nothing to a node that lacks nothing', () => {
    assert.deepEqual(
      fundingRunTransfers([
        { nodeId: 'n1', fundPlur: '9', noGas: true },
        { nodeId: 'n2', fundPlur: null, noGas: true },
      ]),
      [
        { nodeId: 'n1', kind: 'xdai', amount: NODE_GAS_FUND_WEI },
        { nodeId: 'n1', kind: 'xbzz', amount: '9' },
        { nodeId: 'n2', kind: 'xdai', amount: NODE_GAS_FUND_WEI },
      ],
    );
  });
});

describe('two runs that fund one node', () => {
  // The node holds nothing. Run A tops a batch up for 10 xBZZ, run B buys a stamp for 20, each with its margin.
  const needA = { nodeId: 'n1', fundPlur: (11n * XBZZ).toString(), noGas: false };
  const needB = { nodeId: 'n1', fundPlur: (22n * XBZZ).toString(), noGas: false };

  it('each count their own operation, at their own reading', () => {
    const [a] = fundingRunNeeds([node('n1', 0n, 1n)], [needA]);
    const [b] = fundingRunNeeds([node('n1', 0n, 1n)], [needB]);
    assert.equal(a?.targetXbzzPlur, (11n * XBZZ).toString());
    assert.equal(b?.targetXbzzPlur, (22n * XBZZ).toString());
  });

  it("send their whole need at the first send, whatever the other's send brought the node", () => {
    const needs = fundingRunNeeds([node('n1', 0n, 1n)], [needB]);
    // A's 11 xBZZ arrived before B sends: B's first send is still its own 22.
    assert.deepEqual(fundingRunTransfers(needs), [{ nodeId: 'n1', kind: 'xbzz', amount: (22n * XBZZ).toString() }]);
    assert.deepEqual(fundingRunArrival([node('n1', 33n * XBZZ, 1n)], needs), { missing: [], unread: false });
  });

  it('read the other paying from the wallet as something missing, which a further send makes up', () => {
    // B fixed its needs with A's 11 xBZZ on the node: it sends 11 to reach 22, then A's top-up pays 10.
    const needs = fundingRunNeeds([node('n1', 11n * XBZZ, 1n)], [{ ...needB, fundPlur: (11n * XBZZ).toString() }]);
    assert.equal(needs[0]?.targetXbzzPlur, (22n * XBZZ).toString());
    const arrival = fundingRunArrival([node('n1', 12n * XBZZ, 1n)], needs);
    assert.deepEqual(arrival.missing, [{ nodeId: 'n1', fundPlur: (10n * XBZZ).toString(), noGas: false }]);
    assert.deepEqual(fundingRunTransfers(arrival.missing), [
      { nodeId: 'n1', kind: 'xbzz', amount: (10n * XBZZ).toString() },
    ]);
  });
});

describe('where a run stands', () => {
  const NOW = 1_800_000_000_000;
  const fresh: FundingRunFacts = {
    state: 'open',
    sent: false,
    send: null,
    arrived: false,
    missing: 0,
    unread: false,
    operation: 'none',
    otherSend: false,
    otherOperation: false,
    now: NOW,
  };
  const standing = (facts: Partial<FundingRunFacts>) => fundingRunStanding({ ...fresh, ...facts });

  it('is at Run with nothing to fund, and can still be cancelled', () => {
    assert.deepEqual(standing({}), {
      step: 'confirm',
      waitingFor: null,
      slow: false,
      actions: ['operation', 'needs', 'cancel'],
    });
  });

  it("is at What's needed while nodes lack funds and nothing was sent", () => {
    assert.deepEqual(standing({ missing: 2 }), {
      step: 'needs',
      waitingFor: null,
      slow: false,
      actions: ['send', 'cancel'],
    });
  });

  it('waits its turn while another send holds the brand wallet', () => {
    assert.deepEqual(standing({ missing: 2, otherSend: true }), {
      step: 'needs',
      waitingFor: 'send',
      slow: false,
      actions: ['cancel'],
    });
  });

  it('is at Send while its own send has not settled, and takes nothing', () => {
    const sending = standing({ missing: 2, sent: true, send: { settled: false, settledAt: null } });
    assert.deepEqual(sending, { step: 'sending', waitingFor: null, slow: false, actions: [] });
  });

  it('is at Arrival once the send settled, which a reload cannot take back to a second send', () => {
    const arriving = standing({ missing: 1, sent: true, send: { settled: true, settledAt: NOW - 1_000 } });
    assert.deepEqual(arriving, { step: 'arriving', waitingFor: null, slow: false, actions: ['end'] });
  });

  it('offers a further send only once the arrival is slow', () => {
    const settledAt = NOW - FUNDING_RUN_ARRIVAL_SLOW_MS;
    const slow = standing({ missing: 1, sent: true, send: { settled: true, settledAt } });
    assert.deepEqual(slow, { step: 'arriving', waitingFor: null, slow: true, actions: ['send', 'end'] });
    const justBefore = standing({ missing: 1, sent: true, send: { settled: true, settledAt: settledAt + 1 } });
    assert.deepEqual(justBefore.actions, ['end']);
  });

  it('offers no send while a node cannot be read', () => {
    assert.deepEqual(standing({ missing: 1, unread: true }).actions, ['cancel']);
    assert.equal(standing({ missing: 0, unread: true }).step, 'needs');
  });

  it('is at Run once the nodes hold their targets, and then ends in place of a cancel', () => {
    const arrived = standing({ sent: true, send: { settled: true, settledAt: NOW - 5_000 } });
    assert.deepEqual(arrived, {
      step: 'confirm',
      waitingFor: null,
      slow: false,
      actions: ['operation', 'needs', 'end'],
    });
  });

  it('stays at Run once its funds were read arrived, when another run then pays from the same wallet', () => {
    const settled = { settled: true, settledAt: NOW - 60_000 };
    const paidDown = standing({ sent: true, send: settled, arrived: true, missing: 1 });
    assert.deepEqual(paidDown, {
      step: 'confirm',
      waitingFor: null,
      slow: false,
      actions: ['operation', 'needs', 'end'],
    });
    assert.equal(standing({ sent: true, send: settled, arrived: false, missing: 1 }).step, 'arriving');
    assert.equal(standing({ arrived: true, missing: 1, unread: true }).step, 'confirm');
  });

  it("is back at What's needed once the needs were fixed afresh after a send", () => {
    const again = standing({ missing: 1, sent: true, send: null });
    assert.deepEqual(again, { step: 'needs', waitingFor: null, slow: false, actions: ['send', 'end'] });
  });

  it('waits its turn at Run while another operation of its kind is on its way', () => {
    assert.deepEqual(standing({ otherOperation: true }), {
      step: 'confirm',
      waitingFor: 'operation',
      slow: false,
      actions: ['needs', 'cancel'],
    });
  });

  it('takes nothing while its operation runs', () => {
    assert.deepEqual(standing({ operation: 'running', missing: 3 }), {
      step: 'running',
      waitingFor: null,
      slow: false,
      actions: [],
    });
  });

  it('is done once finished, and only then dismissed', () => {
    assert.deepEqual(standing({ state: 'failed', operation: 'failed' }).actions, ['dismiss']);
    assert.deepEqual(standing({ state: 'done', operation: 'done' }).actions, ['dismiss']);
    assert.deepEqual(standing({ state: 'open', operation: 'done' }), {
      step: 'done',
      waitingFor: null,
      slow: false,
      actions: [],
    });
  });
});

describe("where a run's operation stands", () => {
  const item = (state: FundingStampItem['state'], settled: boolean) => ({ state, settled }) as FundingStampItem;
  const bulk = (...items: FundingStampItem[]) => fundingRunProgress({ kind: 'stamps', bulkId: RUN, items });

  it('is none until its record exists', () => {
    assert.equal(fundingRunProgress(null), 'none');
  });

  it('runs while an item of its bulk is not settled', () => {
    assert.equal(bulk(item('confirmed', true), item('submitted', false)), 'running');
  });

  it('is done with every item confirmed, and failed with one that is not', () => {
    assert.equal(bulk(item('confirmed', true), item('confirmed', true)), 'done');
    assert.equal(bulk(item('confirmed', true), item('failed', true)), 'failed');
    assert.equal(bulk(item('unknown', true)), 'failed');
  });

  it('follows a batch purchase through what comes after the batch is bought', () => {
    const purchase = (state: BatchPurchase['state']) =>
      fundingRunProgress({ kind: 'batch_purchase', purchase: { state } as BatchPurchase });
    assert.equal(purchase('buying'), 'running');
    assert.equal(purchase('restarting'), 'running');
    assert.equal(purchase('moving'), 'running');
    assert.equal(purchase('done'), 'done');
    assert.equal(purchase('failed'), 'failed');
  });

  it('fails for an archive that holds no purchase any more', () => {
    assert.equal(fundingRunProgress({ kind: 'archive_job', jobId: RUN, purchase: null }), 'failed');
  });
});

describe("whether an operation's request names what the run chose", () => {
  const topUp: FundingRunChoice = {
    kind: 'stamps',
    operation: 'topup',
    days: 30,
    batches: [
      { nodeId: 'n1', batchId: BATCH_A },
      { nodeId: 'n2', batchId: BATCH_B },
    ],
  };
  const topUpItem = (nodeId: string, batchId: string, days = 30) => ({
    kind: 'topup' as const,
    nodeId,
    batchId,
    expectedDepth: 22,
    days,
    pricePerChunkPerBlockPlur: '24000',
  });

  it('takes the same batches with the same days', () => {
    const request = { items: [topUpItem('n1', BATCH_A), topUpItem('n2', BATCH_B.toUpperCase().replace('0X', '0x'))] };
    assert.equal(operationMatchesChoice(topUp, { kind: 'stamps', request }), true);
  });

  it('refuses other days, a batch left out, one named twice, and a batch on another node', () => {
    const refuses = (items: ReturnType<typeof topUpItem>[]) =>
      assert.equal(operationMatchesChoice(topUp, { kind: 'stamps', request: { items } }), false);
    refuses([topUpItem('n1', BATCH_A, 31), topUpItem('n2', BATCH_B)]);
    refuses([topUpItem('n1', BATCH_A)]);
    refuses([topUpItem('n1', BATCH_A), topUpItem('n1', BATCH_A)]);
    refuses([topUpItem('n1', BATCH_A), topUpItem('n1', BATCH_B)]);
  });

  it('refuses a dilution for a run that chose a top-up', () => {
    const dilute = { kind: 'dilute' as const, nodeId: 'n1', batchId: BATCH_A, expectedDepth: 22, steps: 1 as const };
    const one: FundingRunChoice = { ...topUp, batches: [{ nodeId: 'n1', batchId: BATCH_A }] };
    assert.equal(operationMatchesChoice(one, { kind: 'stamps', request: { items: [dilute] } }), false);
  });

  it('takes fewer chequebooks than chosen, never another one or another target', () => {
    const choice: FundingRunChoice = { kind: 'chequebooks', targetPlur: '50', nodeIds: ['n1', 'n2'] };
    const moves = (targetPlur: string, ...nodeIds: string[]) =>
      operationMatchesChoice(choice, {
        kind: 'chequebooks',
        request: { targetPlur, items: nodeIds.map((nodeId) => ({ nodeId, availablePlur: '1' })) },
      });
    assert.equal(moves('50', 'n1', 'n2'), true);
    assert.equal(moves('50', 'n2'), true);
    assert.equal(moves('50'), false);
    assert.equal(moves('50', 'n3'), false);
    assert.equal(moves('51', 'n1'), false);
  });

  it('refuses a request of another kind than the run', () => {
    const request = { depth: 22, days: 30, label: null, costPlur: '1' };
    const stamp: FundingRunChoice = { kind: 'archive_stamp', depth: 22, days: 30, label: null };
    assert.equal(operationMatchesChoice(stamp, { kind: 'archive_stamp', request }), true);
    assert.equal(operationMatchesChoice(stamp, { kind: 'archive_job', request }), false);
    assert.equal(operationMatchesChoice(stamp, { kind: 'archive_stamp', request: { ...request, depth: 23 } }), false);
  });
});
