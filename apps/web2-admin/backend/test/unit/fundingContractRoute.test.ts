/**
 * The contract route against fakes: the brand wallet signs for real with a key generated here, the manager journals
 * what it is relayed, and the journals are in memory. `pnpm test`.
 *
 * Pinned here: a top-up of an added batch is an approval of exactly its cost for the postage contract and then the
 * contract's `topUp`, with consecutive nonces, and the top-up is relayed only once the approval is confirmed, and never
 * after one that failed; a deposit by contract is one xBZZ transfer into the chequebook; the gas ceilings and the
 * wallet's balance refuse before anything is signed; a plan asked again is never signed again; which items take the
 * contract route; and how the stamp and chequebook checks read added batches, added chequebooks and gateways.
 */
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

import {
  FUNDING_POSTAGE_STAMP,
  type FundingAddedBatch,
  type FundingAddedChequebook,
} from '@streaming-monorepo/contracts';
import {
  addedFundingId,
  operationNeedsPassword,
  type StampOperationItemRequest,
  stampTopUpQuote,
} from '@streaming-monorepo/web2-admin-common';
import { decodeFunctionData, erc20Abi, getAddress, type Hex, parseTransaction } from 'viem';

import { FundingBusyError, FundingRefusedError } from '../../src/domain/errors/index.js';
import {
  checkChequebookFunds,
  chequebookTargetsOf,
  FundingChequebookService,
} from '../../src/domain/funding/FundingChequebookService.js';
import { fundingRouting } from '../../src/domain/funding/fundingRoutes.js';
import {
  FUNDING_MAX_GAS_POSTAGE_TOPUP,
  type FundingContractPlan,
  FundingService,
} from '../../src/domain/funding/FundingService.js';
import { checkStampFunds, FundingStampService, stampTargetsOf } from '../../src/domain/funding/FundingStampService.js';
import { ManagerFundingError } from '../../src/domain/funding/ManagerFundingClient.js';

import { TEST_OPERATOR, InMemoryAuditLog } from './support/fakes.js';
import {
  BZZ_TOKEN,
  DAY,
  FakeFundingManager,
  FakeFundingWallet,
  fundingAccount,
  fundingChequebook,
  fundingInventory,
  fundingNode,
  InMemoryFundingChequebookStore,
  InMemoryFundingPinStore,
  InMemoryFundingStampStore,
  InMemoryFundingTransferStore,
  managerFailure,
  NODE_A,
  ONE_XBZZ,
  POSTAGE,
} from './support/fundingFakes.js';

/** An added batch and an added chequebook: fixtures of one repeated byte, as the contract keeps them. */
const ADDED_BATCH = `0x${'e4'.repeat(32)}`;
const ADDED_CHEQUEBOOK = '0x2222222222222222222222222222222222222222';
const GATEWAY = 'stage-1:bee-gateway';
const GATEWAY_CHEQUEBOOK = '0x3333333333333333333333333333333333333333';
const BULK = '6f4e2d1c-0b9a-4876-9543-210fedcba987';

const TOPUP_ABI = [
  {
    type: 'function',
    name: 'topUp',
    stateMutability: 'nonpayable',
    inputs: [
      { name: '_batchId', type: 'bytes32' },
      { name: '_topupAmountPerChunk', type: 'uint256' },
    ],
    outputs: [],
  },
] as const;

/**
 * The account of a manager that relays contract calls: its suggested gas for an approval and a top-up, the manager's
 * own figures, since a top-up on Gnosis Chain can take over 600,000 gas.
 */
const CALLS_ACCOUNT = { gasBzzApprove: '65000', gasPostageTopUp: '1000000' };

function addedBatch(over: Partial<FundingAddedBatch> = {}): FundingAddedBatch {
  return {
    batchId: ADDED_BATCH,
    label: 'Partner batch',
    comment: null,
    owner: '0x1111111111111111111111111111111111111111',
    depth: 20,
    immutable: false,
    ttlSeconds: 10 * DAY,
    state: 'active',
    readError: null,
    addedAt: '2026-12-09T10:00:00.000Z',
    ...over,
  };
}

function addedChequebook(over: Partial<FundingAddedChequebook> = {}): FundingAddedChequebook {
  return {
    address: ADDED_CHEQUEBOOK,
    label: 'Partner chequebook',
    comment: null,
    totalPlur: (2n * ONE_XBZZ).toString(),
    readError: null,
    addedAt: '2026-12-09T10:00:00.000Z',
    ...over,
  };
}

const QUOTE = stampTopUpQuote(7, 20, 10 * DAY, POSTAGE);

function topUpPlan(over: Partial<Extract<FundingContractPlan, { kind: 'stamp_topup' }>> = {}): FundingContractPlan {
  return {
    kind: 'stamp_topup',
    targetId: addedFundingId(ADDED_BATCH),
    targetLabel: 'Partner batch',
    batchId: ADDED_BATCH,
    amountPerChunkPlur: QUOTE.amountPerChunkPlur,
    costPlur: QUOTE.costPlur,
    ...over,
  };
}

let wallet: FakeFundingWallet;
let manager: FakeFundingManager;
let transfers: InMemoryFundingTransferStore;
let audit: InMemoryAuditLog;
let service: FundingService;
const clock = { now: 0 };

beforeEach(() => {
  clock.now = Date.parse('2026-12-09T12:00:00.000Z');
  wallet = new FakeFundingWallet();
  manager = new FakeFundingManager();
  manager.accountAnswer = (address) => fundingAccount(address, CALLS_ACCOUNT);
  transfers = new InMemoryFundingTransferStore();
  audit = new InMemoryAuditLog();
  service = new FundingService({
    wallet,
    manager,
    transfers,
    pins: new InMemoryFundingPinStore(),
    stamps: new FundingStampService({ manager, journal: new InMemoryFundingStampStore(), audit }),
    chequebooks: new FundingChequebookService({ manager, journal: new InMemoryFundingChequebookStore(), audit }),
    audit,
    now: () => clock.now,
  });
});

async function refusal(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  assert.fail('expected a refusal');
}

describe('a top-up of an added batch by contract', () => {
  it('signs an approval of exactly its cost and the top-up, with consecutive nonces, and relays the approval alone', async () => {
    const rows = await service.callContracts(TEST_OPERATOR, topUpPlan(), BULK);

    assert.deepEqual(
      rows.map((row) => [row.kind, row.state, row.nonce, row.nodeId, row.nodeLabel]),
      [
        ['postage_approve', 'submitted', 7, addedFundingId(ADDED_BATCH), 'Partner batch'],
        ['postage_topup', 'queued', 8, addedFundingId(ADDED_BATCH), 'Partner batch'],
      ],
    );
    const [approve, topUp] = rows.map((row) => parseTransaction(row.rawTransaction as Hex));
    assert.equal(approve?.to, BZZ_TOKEN);
    assert.equal(approve?.value, undefined);
    assert.equal(approve?.gas, 65_000n);
    assert.deepEqual(decodeFunctionData({ abi: erc20Abi, data: approve?.data as Hex }), {
      functionName: 'approve',
      args: [getAddress(FUNDING_POSTAGE_STAMP), BigInt(QUOTE.costPlur)],
    });
    assert.equal(topUp?.to, FUNDING_POSTAGE_STAMP.toLowerCase());
    assert.equal(topUp?.gas, 1_000_000n);
    assert.deepEqual(decodeFunctionData({ abi: TOPUP_ABI, data: topUp?.data as Hex }), {
      functionName: 'topUp',
      args: [ADDED_BATCH, BigInt(QUOTE.amountPerChunkPlur)],
    });

    assert.deepEqual(manager.contractCalls, [
      {
        requestId: rows[0]?.requestId,
        kind: 'postage_approve',
        batchId: ADDED_BATCH,
        amountPerChunkPlur: QUOTE.amountPerChunkPlur,
        amount: QUOTE.costPlur,
        rawTransaction: rows[0]?.rawTransaction,
      },
    ]);
  });

  it('relays the top-up once the approval is confirmed, and answers both as they stand', async () => {
    const [approve] = await service.callContracts(TEST_OPERATOR, topUpPlan(), BULK);
    assert.ok(approve);

    // Still on its way: the top-up waits.
    assert.equal((await service.refreshCalls(BULK))[1]?.state, 'queued');
    assert.equal(manager.contractCalls.length, 1);

    manager.journalState.set(approve.requestId, 'confirmed');
    const rows = await service.refreshCalls(BULK);
    assert.deepEqual(
      rows.map((row) => row.state),
      ['confirmed', 'submitted'],
    );
    assert.deepEqual(
      manager.contractCalls.map((call) => call.kind),
      ['postage_approve', 'postage_topup'],
    );
    assert.deepEqual(manager.contractCalls[1], {
      requestId: rows[1]?.requestId,
      kind: 'postage_topup',
      batchId: ADDED_BATCH,
      amountPerChunkPlur: QUOTE.amountPerChunkPlur,
      rawTransaction: rows[1]?.rawTransaction,
    });
  });

  it('never relays the top-up after an approval that failed on the chain', async () => {
    const [approve] = await service.callContracts(TEST_OPERATOR, topUpPlan(), BULK);
    assert.ok(approve);
    manager.statusAnswers.set(approve.requestId, { state: 'failed', error: 'reverted', blockNumber: 5 });

    const rows = await service.refreshCalls(BULK);
    assert.deepEqual(
      rows.map((row) => row.state),
      ['failed', 'failed'],
    );
    assert.match(rows[1]?.error ?? '', /approval before it was not confirmed/);
    assert.equal(manager.contractCalls.length, 1);
  });

  it('never relays the top-up after an approval the manager refused', async () => {
    manager.relayErrors.set(0, managerFailure('bad_transaction', 400, 'The approval is not the one it names.'));
    const rows = await service.callContracts(TEST_OPERATOR, topUpPlan(), BULK);
    assert.deepEqual(
      rows.map((row) => row.state),
      ['failed', 'failed'],
    );
    assert.match(rows[1]?.error ?? '', /approval before it was not confirmed/);
    assert.equal(manager.calls.relay, 1);
  });

  it('answers a plan asked again under the same id as it stands, and never signs it again', async () => {
    await service.callContracts(TEST_OPERATOR, topUpPlan(), BULK);
    const signed = wallet.signed.length;
    const rows = await service.callContracts(TEST_OPERATOR, topUpPlan(), BULK);
    assert.equal(rows.length, 2);
    assert.equal(wallet.signed.length, signed);
  });

  it('refuses a manager that suggests no gas for the postage contract, signing nothing', async () => {
    manager.accountAnswer = (address) => fundingAccount(address);
    const error = await refusal(service.callContracts(TEST_OPERATOR, topUpPlan(), BULK));
    assert.ok(error instanceof FundingRefusedError);
    assert.equal(error.problem, 'not_set_up');
    assert.equal(wallet.signed.length, 0);
    assert.equal((await transfers.listBulk(BULK)).length, 0);
  });

  it('refuses a suggested top-up gas over the admin’s ceiling, signing nothing', async () => {
    manager.accountAnswer = (address) =>
      fundingAccount(address, { ...CALLS_ACCOUNT, gasPostageTopUp: (FUNDING_MAX_GAS_POSTAGE_TOPUP + 1n).toString() });
    const error = await refusal(service.callContracts(TEST_OPERATOR, topUpPlan(), BULK));
    assert.ok(error instanceof FundingRefusedError);
    assert.equal(error.problem, 'fee');
    assert.equal(wallet.signed.length, 0);
  });

  it('counts the cost once, the approval moving nothing, against the wallet’s xBZZ', async () => {
    const cost = BigInt(QUOTE.costPlur);
    manager.accountAnswer = (address) =>
      fundingAccount(address, { ...CALLS_ACCOUNT, xbzzPlur: (cost - 1n).toString() });
    const error = await refusal(service.callContracts(TEST_OPERATOR, topUpPlan(), BULK));
    assert.ok(error instanceof FundingRefusedError);
    assert.equal(error.problem, 'insufficient_funds');
    assert.equal(wallet.signed.length, 0);

    manager.accountAnswer = (address) => fundingAccount(address, { ...CALLS_ACCOUNT, xbzzPlur: cost.toString() });
    assert.equal((await service.callContracts(TEST_OPERATOR, topUpPlan(), BULK)).length, 2);
  });
});

describe('a deposit by contract', () => {
  it('signs one xBZZ transfer into the chequebook and relays it as a deposit', async () => {
    const amount = (3n * ONE_XBZZ).toString();
    const rows = await service.callContracts(
      TEST_OPERATOR,
      {
        kind: 'chequebook_deposit',
        targetId: GATEWAY,
        targetLabel: 'Main stage gateway',
        chequebook: GATEWAY_CHEQUEBOOK,
        amountPlur: amount,
      },
      BULK,
    );
    assert.deepEqual(
      rows.map((row) => [row.kind, row.state, row.toAddress, row.amount]),
      [['chequebook_deposit', 'submitted', GATEWAY_CHEQUEBOOK, amount]],
    );
    const deposit = parseTransaction(rows[0]?.rawTransaction as Hex);
    assert.equal(deposit.to, BZZ_TOKEN);
    assert.deepEqual(decodeFunctionData({ abi: erc20Abi, data: deposit.data as Hex }), {
      functionName: 'transfer',
      args: [getAddress(GATEWAY_CHEQUEBOOK), BigInt(amount)],
    });
    assert.deepEqual(manager.contractCalls, [
      {
        requestId: rows[0]?.requestId,
        kind: 'chequebook_deposit',
        to: GATEWAY_CHEQUEBOOK,
        amount,
        rawTransaction: rows[0]?.rawTransaction,
      },
    ]);
  });
});

describe('the routes', () => {
  const nodeManager = {
    stampOperation: () => Promise.reject(new Error('the node route was asked')),
    stampOperationStatus: () => Promise.reject(new Error('the node route was asked')),
    chequebookOperation: () => Promise.reject(new Error('the node route was asked')),
    chequebookOperationStatus: () => Promise.reject(new Error('the node route was asked')),
  };

  it('takes the contract route for added items and gateway chequebooks, the node route otherwise', () => {
    const routing = fundingRouting(
      nodeManager,
      () => service,
      () => Promise.resolve(GATEWAY_CHEQUEBOOK),
    );
    const stamp = (nodeId: string) => routing.stamps({ nodeId } as never).route;
    const chequebook = (nodeId: string) => routing.chequebooks({ nodeId } as never).route;
    assert.equal(stamp(addedFundingId(ADDED_BATCH)), 'contract');
    assert.equal(stamp(NODE_A), 'node');
    assert.equal(stamp(GATEWAY), 'node');
    assert.equal(chequebook(addedFundingId(ADDED_CHEQUEBOOK)), 'contract');
    assert.equal(chequebook(GATEWAY), 'contract');
    assert.equal(chequebook(NODE_A), 'node');
  });

  it('refuses a dilution of an added batch and a withdrawal by contract for good', async () => {
    const routing = fundingRouting(
      nodeManager,
      () => service,
      () => Promise.resolve(GATEWAY_CHEQUEBOOK),
    );
    const stampRoute = routing.stamps({ nodeId: addedFundingId(ADDED_BATCH) } as never);
    const dilution = await refusal(
      stampRoute.relay({ nodeId: addedFundingId(ADDED_BATCH), kind: 'dilute', amountPerChunkPlur: null } as never),
    );
    assert.ok(dilution instanceof ManagerFundingError);
    assert.equal(dilution.code, 'stamp_refused');

    const chequebookRoute = routing.chequebooks({ nodeId: GATEWAY } as never);
    const withdrawal = await refusal(chequebookRoute.relay({ nodeId: GATEWAY, direction: 'withdraw' } as never));
    assert.ok(withdrawal instanceof ManagerFundingError);
    assert.equal(withdrawal.code, 'chequebook_refused');
    assert.equal(wallet.signed.length, 0);
  });

  it('fails an item the brand wallet refuses, and holds one while another send holds the wallet', async () => {
    const refusing = {
      callContracts: () => Promise.reject(new FundingRefusedError('insufficient_funds', 'Too little xBZZ.')),
      refreshCalls: () => Promise.resolve([]),
    };
    const busy = {
      callContracts: () => Promise.reject(new FundingBusyError()),
      refreshCalls: () => Promise.resolve([]),
    };
    const row = {
      nodeId: addedFundingId(ADDED_BATCH),
      nodeLabel: 'Partner batch',
      kind: 'topup',
      batchId: ADDED_BATCH,
      amountPerChunkPlur: QUOTE.amountPerChunkPlur,
      costPlur: QUOTE.costPlur,
      requestId: BULK,
      requestedByUserId: TEST_OPERATOR.userId,
      requestedBy: TEST_OPERATOR.username,
    } as never;
    const refused = await refusal(
      fundingRouting(
        nodeManager,
        () => refusing as never,
        () => Promise.resolve(''),
      )
        .stamps(row)
        .relay(row),
    );
    assert.ok(refused instanceof ManagerFundingError);
    assert.equal(refused.code, 'stamp_refused');
    const held = await refusal(
      fundingRouting(
        nodeManager,
        () => busy as never,
        () => Promise.resolve(''),
      )
        .stamps(row)
        .relay(row),
    );
    assert.ok(held instanceof Error);
    assert.ok(!(held instanceof ManagerFundingError));
  });
});

describe('added items in the stamp checks', () => {
  const inventory = (batch: FundingAddedBatch = addedBatch()) =>
    fundingInventory({ chain: { chainId: 100, bzzToken: BZZ_TOKEN, postage: POSTAGE }, addedBatches: [batch] });
  const topUp = (over: Partial<StampOperationItemRequest> = {}): StampOperationItemRequest =>
    ({
      kind: 'topup',
      nodeId: addedFundingId(ADDED_BATCH),
      batchId: ADDED_BATCH,
      expectedDepth: 20,
      days: 7,
      pricePerChunkPerBlockPlur: POSTAGE.pricePerChunkPerBlockPlur,
      ...over,
    }) as StampOperationItemRequest;

  it('prices a top-up of an added batch on the contract route, and leaves its cost out of the nodes’ funds', () => {
    const [target] = stampTargetsOf([topUp()], inventory());
    assert.equal(target?.route, 'contract');
    assert.equal(target?.node.nodeId, addedFundingId(ADDED_BATCH));
    assert.equal(target?.node.label, 'Partner batch');
    assert.equal(target?.amountPerChunkPlur, QUOTE.amountPerChunkPlur);
    assert.equal(target?.costPlur, QUOTE.costPlur);
    assert.doesNotThrow(() => checkStampFunds(target ? [target] : []));
  });

  it('refuses a dilution, an expired batch, another depth and one not on the list', () => {
    const cases: [StampOperationItemRequest, FundingAddedBatch, RegExp][] = [
      [
        { kind: 'dilute', nodeId: addedFundingId(ADDED_BATCH), batchId: ADDED_BATCH, expectedDepth: 20, steps: 1 },
        addedBatch(),
        /top-ups only/,
      ],
      [topUp(), addedBatch({ state: 'expired', ttlSeconds: 0 }), /./],
      [topUp({ expectedDepth: 21 }), addedBatch(), /depth 20 now/],
      [topUp(), addedBatch({ batchId: `0x${'f5'.repeat(32)}` }), /not on the list of added batches/],
    ];
    for (const [item, batch, sentence] of cases) {
      assert.throws(
        () => stampTargetsOf([item], inventory(batch)),
        (error: unknown) => error instanceof FundingRefusedError && sentence.test(error.message),
        JSON.stringify(item),
      );
    }
  });
});

describe('added and gateway chequebooks in the chequebook checks', () => {
  const inventory = () =>
    fundingInventory({
      stages: [
        {
          stageId: 'stage-1',
          name: 'Main stage',
          nodes: [
            fundingNode(),
            fundingNode({
              nodeId: GATEWAY,
              label: 'Main stage gateway',
              role: 'gateway',
              chequebook: fundingChequebook({ address: GATEWAY_CHEQUEBOOK, availablePlur: ONE_XBZZ.toString() }),
            }),
          ],
        },
      ],
      addedChequebooks: [addedChequebook()],
    });

  it('deposits into an added chequebook up to the target against its total, by contract', () => {
    const targets = chequebookTargetsOf(
      {
        targetPlur: (5n * ONE_XBZZ).toString(),
        items: [{ nodeId: addedFundingId(ADDED_CHEQUEBOOK), availablePlur: (2n * ONE_XBZZ).toString() }],
      },
      inventory(),
    );
    assert.deepEqual(
      targets.map((target) => [target.route, target.move]),
      [['contract', { direction: 'deposit', amountPlur: (3n * ONE_XBZZ).toString() }]],
    );
    assert.doesNotThrow(() => checkChequebookFunds(targets));
  });

  it('deposits into a gateway’s chequebook by contract, from the balance its node answers', () => {
    const [target] = chequebookTargetsOf(
      { targetPlur: (4n * ONE_XBZZ).toString(), items: [{ nodeId: GATEWAY, availablePlur: ONE_XBZZ.toString() }] },
      inventory(),
    );
    assert.equal(target?.route, 'contract');
    assert.deepEqual(target?.move, { direction: 'deposit', amountPlur: (3n * ONE_XBZZ).toString() });
  });

  it('refuses a target under the balance, since only a chequebook’s own node withdraws', () => {
    assert.throws(
      () =>
        chequebookTargetsOf(
          {
            targetPlur: ONE_XBZZ.toString(),
            items: [{ nodeId: addedFundingId(ADDED_CHEQUEBOOK), availablePlur: (2n * ONE_XBZZ).toString() }],
          },
          inventory(),
        ),
      (error: unknown) => error instanceof FundingRefusedError && /deposits only/.test(error.message),
    );
  });
});

describe('the password of an operation', () => {
  it('is asked for an operation that holds an added batch, an added chequebook or a gateway', () => {
    const stamps = (nodeId: string) =>
      operationNeedsPassword({
        kind: 'stamps',
        request: {
          items: [
            {
              kind: 'topup',
              nodeId,
              batchId: ADDED_BATCH,
              expectedDepth: 20,
              days: 7,
              pricePerChunkPerBlockPlur: '1',
            },
          ],
        },
      });
    const chequebooks = (nodeId: string) =>
      operationNeedsPassword({
        kind: 'chequebooks',
        request: { targetPlur: '1', items: [{ nodeId, availablePlur: '0' }] },
      });
    assert.equal(stamps(addedFundingId(ADDED_BATCH)), true);
    assert.equal(stamps(NODE_A), false);
    assert.equal(chequebooks(addedFundingId(ADDED_CHEQUEBOOK)), true);
    assert.equal(chequebooks(GATEWAY), true);
    assert.equal(chequebooks(NODE_A), false);
  });
});
