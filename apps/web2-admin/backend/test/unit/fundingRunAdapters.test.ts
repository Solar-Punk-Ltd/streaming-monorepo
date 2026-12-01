import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { FundingInventory } from '@streaming-monorepo/contracts';
import type {
  ArchiveBuyChoice,
  BatchPurchaseRequest,
  FundingChequebookOperationsRequest,
  FundingTransferItem,
} from '@streaming-monorepo/web2-admin-common';

import type { ArchivePurchaseRow } from '../../src/domain/archive/ArchiveRepository.js';
import {
  ArchiveNotFoundError,
  FundingBulkNotFoundError,
  FundingManagerUnavailableError,
  FundingRefusedError,
} from '../../src/domain/errors/index.js';
import {
  fundingRunReadings,
  fundingRunRequests,
  type FundingRunAdapterDeps,
} from '../../src/domain/funding/fundingRunAdapters.js';
import {
  FUNDING_UNKNOWN_SETTLES_AFTER_MS,
  type FundingTransferRow,
} from '../../src/domain/funding/FundingTransferRepository.js';
import { FundingService, type FundingServiceDeps } from '../../src/domain/funding/FundingService.js';
import { ManagerFundingError } from '../../src/domain/funding/ManagerFundingClient.js';

import { InMemoryAuditLog, TEST_OPERATOR } from './support/fakes.js';

const BULK = '00000000-0000-4000-a000-000000000001';
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);

function item(settled: boolean): FundingTransferItem {
  return {
    requestId: '00000000-0000-4000-a000-000000000002',
    nodeId: 'stage-1:uploader',
    kind: 'xbzz',
    amount: '1000',
    state: settled ? 'confirmed' : 'submitted',
    txHash: null,
    blockNumber: null,
    error: null,
    settled,
    watched: false,
  };
}

function row(over: Partial<FundingTransferRow>): FundingTransferRow {
  return {
    state: 'confirmed',
    relayedAt: new Date(T0),
    createdAt: new Date(T0),
    updatedAt: new Date(T0),
    ...over,
  } as FundingTransferRow;
}

/** The services' stand-ins: each answers what the test set, and each call is recorded with its arguments. */
function stubs(over: Partial<{ [K in keyof FundingRunAdapterDeps]: unknown }> = {}) {
  const calls: [string, ...unknown[]][] = [];
  const record =
    (name: string, answer: unknown = undefined) =>
    async (...args: unknown[]) => {
      calls.push([name, ...args]);
      if (answer instanceof Error) throw answer;
      return answer;
    };
  const deps = {
    funding: {
      view: record('view'),
      bulk: record('bulk', { items: [item(true)] }),
      send: record('send'),
      stampBulk: record('stampBulk', { items: [] }),
      stampOperations: record('stampOperations'),
      chequebookBulk: record('chequebookBulk', { items: [] }),
      chequebookOperations: record('chequebookOperations'),
      batchPurchase: record('batchPurchase', null),
      startBatchPurchase: record('startBatchPurchase'),
    },
    transfers: { listBulk: record('listBulk', [row({})]) },
    archive: {
      purchase: record('purchase'),
      buy: record('buy'),
      confirmPurchase: record('confirmPurchase'),
    },
    archivePurchases: { listPurchases: record('listPurchases', []) },
    manager: { inventory: record('inventory', { archiveBatches: [] }) },
    ...over,
  } as unknown as FundingRunAdapterDeps;
  return { deps, calls };
}

describe('the readings of a run', () => {
  it('reads a send nothing was journalled under as never made, and rethrows anything else', async () => {
    const missing = stubs({ funding: { bulk: async () => Promise.reject(new FundingBulkNotFoundError(BULK)) } });
    assert.equal(await fundingRunReadings(missing.deps).send(BULK), null);

    const broken = stubs({ funding: { bulk: async () => Promise.reject(new Error('the database went away')) } });
    await assert.rejects(fundingRunReadings(broken.deps).send(BULK), /database went away/);
  });

  it('says when a send settled: never while a transfer is on its way, then when its last transfer did', async () => {
    const open = stubs({ funding: { bulk: async () => ({ items: [item(true), item(false)] }) } });
    assert.deepEqual((await fundingRunReadings(open.deps).send(BULK))?.settledAt, null);

    const settled = stubs({
      transfers: {
        listBulk: async () => [row({ updatedAt: new Date(T0 + 1_000) }), row({ updatedAt: new Date(T0 + 9_000) })],
      },
    });
    assert.equal((await fundingRunReadings(settled.deps).send(BULK))?.settledAt, T0 + 9_000);
  });

  it('counts an unknown transfer settled when its 30 minutes ran out, not when its row last changed', async () => {
    const { deps } = stubs({
      transfers: { listBulk: async () => [row({ state: 'unknown', relayedAt: new Date(T0) })] },
    });

    assert.equal((await fundingRunReadings(deps).send(BULK))?.settledAt, T0 + FUNDING_UNKNOWN_SETTLES_AFTER_MS);
  });

  it('reads a bulk or a purchase nothing was written under as never asked for', async () => {
    const { deps } = stubs({
      funding: {
        stampBulk: async () => Promise.reject(new FundingBulkNotFoundError(BULK, 'stamp bulk')),
        chequebookBulk: async () => Promise.reject(new FundingBulkNotFoundError(BULK, 'chequebook bulk')),
        batchPurchase: async () => Promise.reject(new FundingRefusedError('not_set_up', 'No purchases.')),
      },
      archive: { purchase: async () => Promise.reject(new ArchiveNotFoundError(BULK)) },
    });
    const readings = fundingRunReadings(deps);

    assert.deepEqual(
      await Promise.all([
        readings.stampBulk(BULK),
        readings.chequebookBulk(BULK),
        readings.batchPurchase(BULK),
        readings.archivePurchase(BULK),
      ]),
      [null, null, null, null],
    );
  });

  it('rethrows a purchase read that failed for another reason, so it never reads as not asked for', async () => {
    const { deps } = stubs({
      funding: { batchPurchase: async () => Promise.reject(new Error('the database went away')) },
    });

    await assert.rejects(fundingRunReadings(deps).batchPurchase(BULK), /database went away/);
  });

  it("takes an archive stamp's purchase under way as the archive stamps' turn", async () => {
    const purchase = (state: ArchivePurchaseRow['state']) => [{ state } as ArchivePurchaseRow];
    for (const [state, underWay] of [
      ['buying', true],
      ['waiting_usable', true],
      ['usable', false],
      ['failed', false],
    ] as const) {
      const { deps } = stubs({ archivePurchases: { listPurchases: async () => purchase(state) } });
      assert.equal(await fundingRunReadings(deps).archivePurchaseUnderWay(), underWay, state);
    }
    assert.equal(await fundingRunReadings(stubs().deps).archivePurchaseUnderWay(), false, 'none');
  });

  it('reads the archive stamps the manager lists, in lower case, and none without funding settings', async () => {
    const batch = `0x${'AB'.repeat(32)}`;
    const listed = stubs({
      manager: {
        inventory: async () => ({ archiveBatches: [{ nodeId: 'catalogue', batchId: batch }] }) as FundingInventory,
      },
    });
    assert.deepEqual(await fundingRunReadings(listed.deps).archiveBatches(), [
      { nodeId: 'catalogue', batchId: batch.toLowerCase() },
    ]);

    assert.deepEqual(await fundingRunReadings(stubs({ manager: null }).deps).archiveBatches(), []);

    const down = stubs({
      manager: { inventory: async () => Promise.reject(new ManagerFundingError('unreachable', null, 'down')) },
    });
    await assert.rejects(
      fundingRunReadings(down.deps).archiveBatches(),
      (error) =>
        error instanceof FundingManagerUnavailableError && error.message === 'The manager could not be reached.',
    );
  });
});

describe('the requests of a run', () => {
  it('asks each service for its send or operation under the id the run named', async () => {
    const { deps, calls } = stubs();
    const requests = fundingRunRequests(deps);
    const items = [{ nodeId: 'stage-1:uploader', kind: 'xbzz' as const, amount: '1' }];
    const stampItems = [
      {
        kind: 'dilute' as const,
        nodeId: 'stage-1:uploader',
        batchId: `0x${'ab'.repeat(32)}`,
        expectedDepth: 22,
        steps: 1 as const,
      },
    ];
    const chequebooks: FundingChequebookOperationsRequest = { targetPlur: '1', items: [] };
    const purchase = { nodeId: 'stage-1:uploader' } as BatchPurchaseRequest;
    const choice: ArchiveBuyChoice = { depth: 20, days: 30, label: null, costPlur: '1' };

    await requests.send(TEST_OPERATOR, 'id-1', items);
    await requests.stampOperations(TEST_OPERATOR, 'id-2', stampItems);
    await requests.chequebookOperations(TEST_OPERATOR, 'id-3', chequebooks);
    await requests.buyBatch(TEST_OPERATOR, 'id-4', purchase);
    await requests.buyArchiveStamp(TEST_OPERATOR, 'id-5', choice);
    await requests.confirmArchivePurchase(TEST_OPERATOR, 'id-6', 'job-1', choice);

    assert.deepEqual(calls, [
      ['send', TEST_OPERATOR, items, 'id-1'],
      ['stampOperations', TEST_OPERATOR, stampItems, 'id-2'],
      ['chequebookOperations', TEST_OPERATOR, chequebooks, 'id-3'],
      ['startBatchPurchase', TEST_OPERATOR, purchase, 'id-4'],
      ['buy', TEST_OPERATOR, choice, 'id-5'],
      ['confirmPurchase', TEST_OPERATOR, 'job-1', choice, 'id-6'],
    ]);
  });

  it("passes a service's refusal on as it is", async () => {
    const refusal = new FundingRefusedError('insufficient_funds', 'The brand wallet cannot pay for it.');
    const { deps } = stubs({ funding: { send: async () => Promise.reject(refusal) } });

    await assert.rejects(fundingRunRequests(deps).send(TEST_OPERATOR, 'id-1', []), (error) => error === refusal);
  });

  it('reaches the stamp, chequebook and purchase services through the Funding service with the id', async () => {
    const calls: [string, ...unknown[]][] = [];
    const take =
      (name: string) =>
      async (...args: unknown[]) => {
        calls.push([name, ...args]);
        return {};
      };
    const funding = new FundingService({
      wallet: null,
      manager: null,
      transfers: {},
      pins: {},
      stamps: { request: take('stamps.request') },
      chequebooks: { request: take('chequebooks.request') },
      purchases: { start: take('purchases.start') },
      audit: new InMemoryAuditLog(),
    } as unknown as FundingServiceDeps);
    const chequebooks: FundingChequebookOperationsRequest = { targetPlur: '1', items: [] };
    const purchase = { nodeId: 'stage-1:uploader' } as BatchPurchaseRequest;

    await funding.stampOperations(TEST_OPERATOR, [], 'id-2');
    await funding.chequebookOperations(TEST_OPERATOR, chequebooks, 'id-3');
    await funding.startBatchPurchase(TEST_OPERATOR, purchase, 'id-4');

    assert.deepEqual(calls, [
      ['stamps.request', TEST_OPERATOR, [], 'id-2'],
      ['chequebooks.request', TEST_OPERATOR, chequebooks, 'id-3'],
      ['purchases.start', TEST_OPERATOR, purchase, 'id-4'],
    ]);
  });
});
