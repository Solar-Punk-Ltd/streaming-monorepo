/**
 * The batches and chequebooks the web2 admin adds by hand: the checks an addition is held to, the list's readings from
 * the chain, the removal, and the funding API's routes for them.
 *
 * Unit test, no database and no chain: an in-memory store, a fake chain that answers the postage contract, the
 * chequebook factory and the token as they would, and a fake inventory. `pnpm test` in manager/.
 */
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { describe, it, type TestContext } from 'node:test';

import express from 'express';
import { encodeAbiParameters, toFunctionSelector } from 'viem';

import type { FundingInventory } from '@streaming-monorepo/contracts';

import { createFundingAddedRouter } from '../../src/api/routes/fundingAdded.js';
import { ChainReadError } from '../../src/domain/errors/ChainReadError.js';
import type {
  FundingAddedChange,
  FundingAddedRow,
  FundingAddedStore,
  FundingAddedUpdate,
} from '../../src/domain/funding/FundingAddedRepository.js';
import { type FundingAddedChain, FundingAddedService } from '../../src/domain/funding/FundingAddedService.js';
import { FundingApiError } from '../../src/domain/funding/FundingApiError.js';
import { FUNDING_BZZ_TOKEN } from '../../src/domain/funding/FundingInventoryService.js';
import {
  FUNDING_CHEQUEBOOK_FACTORY,
  FUNDING_POSTAGE_STAMP,
  postageTtlSeconds,
} from '../../src/domain/funding/postageStamp.js';

const BATCH = `0x${'c3'.repeat(32)}`;
const OWN_BATCH = `0x${'a1'.repeat(32)}`;
const ARCHIVE_BATCH = `0x${'b2'.repeat(32)}`;
const OWNER = '0x1111111111111111111111111111111111111111';
const CHEQUEBOOK = '0x3333333333333333333333333333333333333333';
const OWN_CHEQUEBOOK = '0x2222222222222222222222222222222222222222';
const AT = new Date('2026-12-09T10:00:00.000Z');

const BATCHES = toFunctionSelector('batches(bytes32)');
const REMAINING = toFunctionSelector('remainingBalance(bytes32)');
const LAST_PRICE = toFunctionSelector('lastPrice()');
const DEPLOYED = toFunctionSelector('deployedContracts(address)');

const word = (value: bigint) => encodeAbiParameters([{ type: 'uint256' }], [value]);

/** What the contracts hold, by batch id and by chequebook address. */
class FakeChain implements FundingAddedChain {
  batches = new Map<string, { depth: number; remaining: bigint }>([
    [BATCH, { depth: 20, remaining: 17_280n * 24_000n }],
  ]);
  deployed = new Set([CHEQUEBOOK]);
  price = 24_000n;
  down = false;
  readonly calls: Array<{ to: string; selector: string }> = [];

  async call(to: string, data: string): Promise<string> {
    if (this.down) throw new ChainReadError();
    const selector = data.slice(0, 10);
    this.calls.push({ to, selector });
    if (to === FUNDING_CHEQUEBOOK_FACTORY && selector === DEPLOYED) {
      return word(this.deployed.has(`0x${data.slice(-40)}`) ? 1n : 0n);
    }
    assert.equal(to, FUNDING_POSTAGE_STAMP);
    if (selector === LAST_PRICE) return word(this.price);
    const batch = this.batches.get(`0x${data.slice(10)}`);
    if (selector === BATCHES) {
      return encodeAbiParameters(
        [
          { type: 'address' },
          { type: 'uint8' },
          { type: 'uint8' },
          { type: 'bool' },
          { type: 'uint256' },
          { type: 'uint256' },
        ],
        [batch ? OWNER : `0x${'0'.repeat(40)}`, batch?.depth ?? 0, 16, false, 1n, 1n],
      );
    }
    if (selector === REMAINING) {
      if (!batch) throw new Error('remainingBalance reverts for a batch the contract does not hold');
      return word(batch.remaining);
    }
    throw new Error(`unexpected call ${selector}`);
  }

  async tokenBalance(token: string, holder: string): Promise<string> {
    if (this.down) throw new ChainReadError();
    assert.equal(token, FUNDING_BZZ_TOKEN);
    return holder === CHEQUEBOOK ? '7000' : '0';
  }
}

class MemoryStore implements FundingAddedStore {
  readonly batchRows: FundingAddedRow[] = [];
  readonly chequebookRows: FundingAddedRow[] = [];
  async batches() {
    return [...this.batchRows];
  }
  async insertBatch(row: FundingAddedRow) {
    if (this.batchRows.some((each) => each.id === row.id)) return false;
    this.batchRows.push(row);
    return true;
  }
  async deleteBatch(id: string) {
    const index = this.batchRows.findIndex((each) => each.id === id);
    if (index < 0) return false;
    this.batchRows.splice(index, 1);
    return true;
  }
  async updateBatch(id: string, change: FundingAddedChange) {
    return updated(this.batchRows, id, change);
  }
  async chequebooks() {
    return [...this.chequebookRows];
  }
  async insertChequebook(row: FundingAddedRow) {
    if (this.chequebookRows.some((each) => each.id === row.id)) return false;
    this.chequebookRows.push(row);
    return true;
  }
  async deleteChequebook(id: string) {
    const index = this.chequebookRows.findIndex((each) => each.id === id);
    if (index < 0) return false;
    this.chequebookRows.splice(index, 1);
    return true;
  }
  async updateChequebook(id: string, change: FundingAddedChange) {
    return updated(this.chequebookRows, id, change);
  }
}

function updated(rows: FundingAddedRow[], id: string, change: FundingAddedChange): FundingAddedUpdate | null {
  const index = rows.findIndex((each) => each.id === id);
  const row = rows[index];
  if (!row) return null;
  const next = { ...row, ...change };
  rows[index] = next;
  return { row: next, previousLabel: row.label };
}

const INVENTORY: FundingInventory = {
  observedAt: AT.toISOString(),
  chain: { chainId: 100, bzzToken: FUNDING_BZZ_TOKEN },
  stages: [
    {
      stageId: '0b8f6a3e-2c4d-4e5f-8a9b-1c2d3e4f5a6b',
      name: 'stage-one',
      nodes: [
        {
          nodeId: 'gw:bee-gateway',
          label: 'gateway',
          role: 'gateway',
          walletAddress: OWNER,
          xdaiWei: '0',
          xbzzPlur: '0',
          readError: null,
          batch: {
            batchId: OWN_BATCH,
            depth: 20,
            immutable: false,
            usable: true,
            ttlSeconds: 1,
            fillRatio: 0,
            readError: null,
          },
          chequebook: { address: OWN_CHEQUEBOOK, availablePlur: '1', totalPlur: '1', readError: null },
        },
      ],
    },
  ],
  catalogue: null,
  archiveBatches: [
    {
      batchId: ARCHIVE_BATCH,
      depth: 20,
      immutable: true,
      usable: true,
      ttlSeconds: 1,
      fillRatio: 0,
      readError: null,
      nodeId: 'cat:bee-uploader',
      nodeLabel: 'catalogue',
      label: null,
      writable: true,
    },
  ],
};

function setup(options: { chain?: FakeChain | null } = {}) {
  const chain = options.chain === undefined ? new FakeChain() : options.chain;
  const store = new MemoryStore();
  const service = new FundingAddedService({
    store,
    chain,
    inventory: { inventory: async () => INVENTORY },
    now: () => AT,
  });
  return { chain: chain as FakeChain, store, service };
}

async function refusedWith(promise: Promise<unknown>, code: string, pattern?: RegExp): Promise<void> {
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof FundingApiError, String(err));
    assert.equal(err.code, code);
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
}

const add = (batchId: string, label = 'x', comment: string | null = null) => ({
  batchId,
  label,
  comment,
  requestedBy: 'alice',
});
const addCheque = (address: string, label = 'x', comment: string | null = null) => ({
  address,
  label,
  comment,
  requestedBy: 'alice',
});

describe('adding a batch', () => {
  it('adds a batch the postage contract holds and lists it with its depth, owner and time left', async () => {
    const { service, store } = setup();
    const added = await service.addBatch(add(BATCH, 'Chat'));
    assert.deepEqual(added, {
      batchId: BATCH,
      label: 'Chat',
      comment: null,
      owner: OWNER,
      depth: 20,
      immutable: false,
      // A day of blocks at 5 seconds each: the remaining balance over the price.
      ttlSeconds: 17_280 * 5,
      state: 'active',
      readError: null,
      addedAt: AT.toISOString(),
    });
    assert.equal(store.batchRows[0]?.addedBy, 'alice');
    assert.deepEqual(await service.batches(), [added]);
  });

  it('refuses a batch the contract does not hold, an expired one, one of its own and one added already', async () => {
    const { service, chain, store } = setup();
    await refusedWith(service.addBatch(add(`0x${'d4'.repeat(32)}`)), 'added_refused', /holds no batch/);
    chain.batches.set(`0x${'e5'.repeat(32)}`, { depth: 20, remaining: 0n });
    await refusedWith(service.addBatch(add(`0x${'e5'.repeat(32)}`)), 'added_refused', /expired/);
    await refusedWith(service.addBatch(add(OWN_BATCH)), 'added_refused', /own/);
    await refusedWith(service.addBatch(add(ARCHIVE_BATCH)), 'added_refused', /own/);
    await service.addBatch(add(BATCH));
    await refusedWith(service.addBatch(add(BATCH, 'y')), 'added_refused', /already/);
    assert.equal(store.batchRows.length, 1);
  });

  it('answers chain_unreachable and adds nothing when the chain cannot be read or the manager has none', async () => {
    const down = setup();
    down.chain.down = true;
    await refusedWith(down.service.addBatch(add(BATCH)), 'chain_unreachable');
    assert.equal(down.store.batchRows.length, 0);
    await refusedWith(setup({ chain: null }).service.addBatch(add(BATCH)), 'chain_unreachable', /FUNDING_RPC_URL/);
  });

  it('lists a batch it cannot read as unknown with the reason, and one the contract dropped as gone', async () => {
    const { service, chain } = setup();
    await service.addBatch(add(BATCH, 'Chat'));
    chain.down = true;
    const [unread] = await service.batches();
    assert.equal(unread?.state, 'unknown');
    assert.equal(unread?.ttlSeconds, null);
    assert.match(unread?.readError ?? '', /did not answer/);
    chain.down = false;
    chain.batches.delete(BATCH);
    const [gone] = await service.batches();
    assert.equal(gone?.state, 'gone');
    assert.equal(gone?.depth, null);
  });

  it('removes a listed batch, and refuses one that is not listed', async () => {
    const { service, store } = setup();
    await service.addBatch(add(BATCH, 'Chat'));
    await service.removeBatch(BATCH, 'alice');
    assert.equal(store.batchRows.length, 0);
    await refusedWith(service.removeBatch(BATCH, 'alice'), 'added_refused', /not on the list/);
  });

  it('keeps the comment it was added with, and sets and clears it later, answering the batch as listed', async () => {
    const { service, store, chain } = setup();
    const added = await service.addBatch(add(BATCH, 'Chat', 'Paid by the events team'));
    assert.equal(added.comment, 'Paid by the events team');
    assert.equal(store.batchRows[0]?.comment, 'Paid by the events team');
    const changed = await service.editBatch(BATCH.toUpperCase().replace('0X', '0x'), {
      comment: 'Gateway batch',
      requestedBy: 'bob',
    });
    assert.deepEqual(changed, { ...added, comment: 'Gateway batch', previousLabel: 'Chat' });
    assert.equal((await service.batches())[0]?.comment, 'Gateway batch');
    chain.down = true;
    const cleared = await service.editBatch(BATCH, { comment: null, requestedBy: 'bob' });
    assert.equal(cleared.comment, null);
    assert.equal(cleared.state, 'unknown', 'a change answers even when the chain is silent');
    assert.equal(store.batchRows[0]?.comment, null);
    assert.equal(store.batchRows[0]?.label, 'Chat');
    await refusedWith(
      service.editBatch(`0x${'d4'.repeat(32)}`, { comment: 'x', requestedBy: 'bob' }),
      'added_refused',
      /not on the list/,
    );
  });

  it('renames a listed batch, alone or with its comment, answering the label it had before', async () => {
    const { service, store } = setup();
    await service.addBatch(add(BATCH, 'operator', 'Chat'));
    const renamed = await service.editBatch(BATCH, { label: 'Gateway', requestedBy: 'bob' });
    assert.equal(renamed.label, 'Gateway');
    assert.equal(renamed.previousLabel, 'operator');
    assert.equal(renamed.comment, 'Chat', 'a rename leaves the comment');
    assert.equal(renamed.depth, 20);
    const both = await service.editBatch(BATCH, { label: 'Events', comment: null, requestedBy: 'bob' });
    assert.equal(both.previousLabel, 'Gateway');
    assert.deepEqual(
      store.batchRows.map((row) => [row.label, row.comment]),
      [['Events', null]],
    );
    assert.equal((await service.batches())[0]?.label, 'Events');
    await refusedWith(
      service.editBatch(`0x${'d4'.repeat(32)}`, { label: 'x', requestedBy: 'bob' }),
      'added_refused',
      /not on the list/,
    );
  });

  it('answers the depth of a listed batch for the relay, and null for one not listed', async () => {
    const { service } = setup();
    assert.equal(await service.addedBatchDepth(BATCH), null);
    await service.addBatch(add(BATCH, 'Chat'));
    assert.equal(await service.addedBatchDepth(BATCH), 20);
  });
});

describe('adding a chequebook', () => {
  it('adds a chequebook Swarm’s factory deployed and lists its total', async () => {
    const { service, chain } = setup();
    const added = await service.addChequebook(addCheque(CHEQUEBOOK, 'Viewer'));
    assert.deepEqual(added, {
      address: CHEQUEBOOK,
      label: 'Viewer',
      comment: null,
      totalPlur: '7000',
      readError: null,
      addedAt: AT.toISOString(),
    });
    assert.ok(chain.calls.some((call) => call.to === FUNDING_CHEQUEBOOK_FACTORY && call.selector === DEPLOYED));
    assert.ok(await service.hasChequebook(CHEQUEBOOK));
  });

  it('refuses an address the factory did not deploy, a node’s own chequebook and one added already', async () => {
    const { service, store } = setup();
    await refusedWith(service.addChequebook(addCheque(OWNER)), 'added_refused', /did not deploy/);
    await refusedWith(service.addChequebook(addCheque(OWN_CHEQUEBOOK)), 'added_refused', /node of the manager/);
    await service.addChequebook(addCheque(CHEQUEBOOK));
    await refusedWith(service.addChequebook(addCheque(CHEQUEBOOK)), 'added_refused', /already/);
    assert.equal(store.chequebookRows.length, 1);
  });

  it('lists a chequebook it cannot read with a null total and the reason, and removes one', async () => {
    const { service, chain, store } = setup();
    await service.addChequebook(addCheque(CHEQUEBOOK, 'Viewer'));
    chain.down = true;
    const [unread] = await service.chequebooks();
    assert.equal(unread?.totalPlur, null);
    assert.match(unread?.readError ?? '', /did not answer/);
    await service.removeChequebook(CHEQUEBOOK, 'alice');
    assert.equal(store.chequebookRows.length, 0);
    await refusedWith(service.removeChequebook(CHEQUEBOOK, 'alice'), 'added_refused');
  });

  it('keeps the comment it was added with, and sets and clears it later', async () => {
    const { service, store } = setup();
    assert.equal((await service.addChequebook(addCheque(CHEQUEBOOK, 'Viewer', 'Viewer node'))).comment, 'Viewer node');
    const changed = await service.editChequebook(CHEQUEBOOK, { comment: 'Second viewer', requestedBy: 'bob' });
    assert.equal(changed.comment, 'Second viewer');
    assert.equal(changed.totalPlur, '7000');
    assert.equal(changed.previousLabel, 'Viewer');
    assert.equal((await service.chequebooks())[0]?.comment, 'Second viewer');
    assert.equal((await service.editChequebook(CHEQUEBOOK, { comment: null, requestedBy: 'bob' })).comment, null);
    assert.equal(store.chequebookRows[0]?.comment, null);
    await refusedWith(
      service.editChequebook(OWNER, { comment: 'x', requestedBy: 'bob' }),
      'added_refused',
      /not on the list/,
    );
  });

  it('renames a listed chequebook, answering the label it had before, and refuses one not listed', async () => {
    const { service, store } = setup();
    await service.addChequebook(addCheque(CHEQUEBOOK, 'operator', 'Stream watching'));
    const renamed = await service.editChequebook(CHEQUEBOOK, { label: 'Viewer', requestedBy: 'bob' });
    assert.equal(renamed.label, 'Viewer');
    assert.equal(renamed.previousLabel, 'operator');
    assert.equal(renamed.comment, 'Stream watching');
    assert.equal(store.chequebookRows[0]?.label, 'Viewer');
    await refusedWith(
      service.editChequebook(OWNER, { label: 'x', requestedBy: 'bob' }),
      'added_refused',
      /not on the list/,
    );
  });
});

describe('the time a batch lasts', () => {
  it('is its remaining balance over the price, in blocks of the block time, 0 once expired', () => {
    const record = { owner: OWNER, depth: 20, immutable: false, normalisedBalance: 1n };
    assert.equal(postageTtlSeconds({ record, remainingPlur: 48_000n, pricePlur: 24_000n }, 5), 10);
    assert.equal(postageTtlSeconds({ record, remainingPlur: 0n, pricePlur: 24_000n }, 5), 0);
    assert.equal(postageTtlSeconds({ record, remainingPlur: null, pricePlur: null }, 5), null);
  });
});

describe('the routes for added batches and chequebooks', () => {
  async function api(t: TestContext) {
    const { service, store } = setup();
    const app = express();
    app.use(express.json());
    app.use('/api/admin-funding', createFundingAddedRouter(service));
    app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      if (err instanceof FundingApiError) {
        res.status(err.status).json({ error: err.code, message: err.message });
        return;
      }
      res.status(500).json({ error: String(err) });
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/admin-funding`;
    const call = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(`${base}${path}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      return {
        status: response.status,
        body: (text.startsWith('{') ? JSON.parse(text) : {}) as Record<string, unknown>,
      };
    };
    return { call, store };
  }

  it('adds a batch with 201, and refuses a body the contract does not take with 422 naming the field', async (t) => {
    const { call } = await api(t);
    const added = await call('POST', '/added-batches', add(BATCH, 'Chat'));
    assert.equal(added.status, 201);
    assert.equal(added.body.batchId, BATCH);
    const bad = await call('POST', '/added-batches', add(BATCH, ''));
    assert.equal(bad.status, 422);
    assert.equal(bad.body.error, 'added_refused');
    assert.match(String(bad.body.message), /label/);
  });

  it('adds and removes a chequebook, and leaves a path that is no address to the 404', async (t) => {
    const { call, store } = await api(t);
    assert.equal((await call('POST', '/added-chequebooks', addCheque(CHEQUEBOOK, 'V'))).status, 201);
    const removed = await call('DELETE', `/added-chequebooks/${CHEQUEBOOK}`, { requestedBy: 'alice' });
    assert.deepEqual(removed, { status: 200, body: { address: CHEQUEBOOK } });
    assert.equal(store.chequebookRows.length, 0);
    assert.equal((await call('DELETE', '/added-chequebooks/not-an-address', { requestedBy: 'alice' })).status, 404);
  });

  it('sets and clears a comment with 200 and the item, and refuses one not listed or a body without comment', async (t) => {
    const { call, store } = await api(t);
    await call('POST', '/added-batches', add(BATCH, 'Chat', '  First  '));
    assert.equal(store.batchRows[0]?.comment, 'First');
    const set = await call('PATCH', `/added-batches/${BATCH}`, { comment: ' Gateway ', requestedBy: 'alice' });
    assert.equal(set.status, 200);
    assert.equal(set.body.batchId, BATCH);
    assert.equal(set.body.comment, 'Gateway');
    const cleared = await call('PATCH', `/added-batches/${BATCH}`, { comment: '', requestedBy: 'alice' });
    assert.equal(cleared.body.comment, null);
    assert.equal(set.body.previousLabel, 'Chat');
    const noComment = await call('PATCH', `/added-batches/${BATCH}`, { requestedBy: 'alice' });
    assert.equal(noComment.status, 422);
    assert.match(String(noComment.body.message), /a label, a comment or both/);
    const long = await call('PATCH', `/added-batches/${BATCH}`, { comment: 'x'.repeat(121), requestedBy: 'alice' });
    assert.equal(long.status, 422);
    await call('POST', '/added-chequebooks', addCheque(CHEQUEBOOK, 'V'));
    const cheque = await call('PATCH', `/added-chequebooks/${CHEQUEBOOK}`, { comment: 'Viewer', requestedBy: 'alice' });
    assert.equal(cheque.status, 200);
    assert.equal(cheque.body.address, CHEQUEBOOK);
    assert.equal(cheque.body.comment, 'Viewer');
    const other = await call('PATCH', `/added-chequebooks/${OWNER}`, { comment: 'x', requestedBy: 'alice' });
    assert.equal(other.status, 422);
    assert.equal(other.body.error, 'added_refused');
    assert.equal(
      (await call('PATCH', '/added-chequebooks/not-an-address', { comment: null, requestedBy: 'a' })).status,
      404,
    );
    assert.equal((await call('PATCH', '/added-batches/not-a-batch', { comment: null, requestedBy: 'a' })).status, 404);
  });

  it('renames with 200, the item and the label it had before, and refuses a label the contract does not take', async (t) => {
    const { call, store } = await api(t);
    await call('POST', '/added-batches', add(BATCH, 'operator', 'Chat'));
    const renamed = await call('PATCH', `/added-batches/${BATCH}`, { label: ' Gateway ', requestedBy: 'alice' });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.body.label, 'Gateway');
    assert.equal(renamed.body.previousLabel, 'operator');
    assert.equal(renamed.body.comment, 'Chat');
    const empty = await call('PATCH', `/added-batches/${BATCH}`, { label: '  ', requestedBy: 'alice' });
    assert.equal(empty.status, 422);
    assert.match(String(empty.body.message), /label/);
    assert.equal(store.batchRows[0]?.label, 'Gateway');
    await call('POST', '/added-chequebooks', addCheque(CHEQUEBOOK, 'operator'));
    const cheque = await call('PATCH', `/added-chequebooks/${CHEQUEBOOK}`, {
      label: 'Viewer',
      comment: 'Stream watching',
      requestedBy: 'alice',
    });
    assert.equal(cheque.status, 200);
    assert.deepEqual(
      [cheque.body.label, cheque.body.comment, cheque.body.previousLabel],
      ['Viewer', 'Stream watching', 'operator'],
    );
  });

  it('removes a batch, and refuses one that is not listed with 422', async (t) => {
    const { call } = await api(t);
    await call('POST', '/added-batches', add(BATCH, 'Chat'));
    assert.equal((await call('DELETE', `/added-batches/${BATCH}`, { requestedBy: 'alice' })).status, 200);
    const again = await call('DELETE', `/added-batches/${BATCH}`, { requestedBy: 'alice' });
    assert.equal(again.status, 422);
    assert.match(String(again.body.message), /not on the list/);
  });
});
