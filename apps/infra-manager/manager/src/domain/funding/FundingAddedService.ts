import type {
  FundingAddedBatch,
  FundingAddedBatchAdd,
  FundingAddedBatchEditAnswer,
  FundingAddedChequebook,
  FundingAddedChequebookAdd,
  FundingAddedChequebookEditAnswer,
  FundingAddedEdit,
  FundingInventory,
} from '@streaming-monorepo/contracts';

import { ChainEvidenceError } from '../errors/ChainEvidenceError.js';
import { ChainReadError } from '../errors/ChainReadError.js';
import { Logger } from '../Logger.js';
import type {
  FundingAddedChange,
  FundingAddedRow,
  FundingAddedStore,
  FundingAddedUpdate,
} from './FundingAddedRepository.js';
import { FundingApiError } from './FundingApiError.js';
import { FUNDING_BLOCK_SECONDS, FUNDING_BZZ_TOKEN } from './FundingInventoryService.js';
import {
  chequebookFactoryDeployed,
  type PostageBatchReading,
  type PostageContractReader,
  postageTtlSeconds,
  readPostageBatch,
  readPostageBatchNow,
} from './postageStamp.js';

const logger = Logger.getInstance();

/** What the added lists read on the chain: `ChainRpc` in production. */
export interface FundingAddedChain extends PostageContractReader {
  tokenBalance(token: string, holder: string): Promise<string>;
}

export interface FundingAddedDeps {
  store: FundingAddedStore;
  /** Null when the manager has no chain endpoint for funding, FUNDING_RPC_URL or BEE_RPC_ENDPOINT. */
  chain: FundingAddedChain | null;
  /**
   * The manager's own nodes, batches and archive batches, read now, `FundingInventoryService`, so nothing of its own is
   * added. Its `addedBatches` and `addedChequebooks` are not read here.
   */
  inventory: { inventory(): Promise<FundingInventory> };
  now?: () => Date;
}

function refused(message: string): FundingApiError {
  return new FundingApiError('added_refused', message);
}

/** Logs what a change did: a rename with the old and the new label, and a comment set or cleared. */
function logChange(request: FundingAddedEdit, kind: 'batch' | 'chequebook', id: string, update: FundingAddedUpdate) {
  if (request.label !== undefined && request.label !== update.previousLabel) {
    logger.info(
      `[Funding] ${request.requestedBy} renamed added ${kind} ${id} from "${update.previousLabel}" to "${request.label}"`,
    );
  }
  if (request.comment !== undefined) {
    const changed = request.comment === null ? 'cleared' : 'set';
    logger.info(`[Funding] ${request.requestedBy} ${changed} the comment of added ${kind} ${id}`);
  }
}

/** The fields of a change the store writes. */
function changeOf(request: FundingAddedEdit): FundingAddedChange {
  return {
    ...(request.label !== undefined ? { label: request.label } : {}),
    ...(request.comment !== undefined ? { comment: request.comment } : {}),
  };
}

function chainSilent(err: unknown): boolean {
  return err instanceof ChainReadError || err instanceof ChainEvidenceError;
}

const UNREAD = 'The chain did not answer the manager.';
const NO_ENDPOINT = 'This manager has no chain endpoint for funding.';

/** The state of an added batch by what the postage contract says of it now. */
function stateOf(reading: PostageBatchReading): FundingAddedBatch['state'] {
  if (reading.record.owner === null) return 'gone';
  if (reading.remainingPlur === 0n) return 'expired';
  return 'active';
}

/**
 * The batches and chequebooks the web2 admin added by hand, which no node of the manager holds: the brand wallet tops
 * an added batch up by a call of the postage contract, and deposits into an added chequebook by an xBZZ transfer, each
 * signed in the admin and relayed by `FundingChainService`. The manager keeps the list, reads each item from the chain
 * through its funding endpoint, and holds an addition to the rules below. A removal changes nothing on the chain.
 */
export class FundingAddedService {
  private readonly now: () => Date;

  constructor(private readonly deps: FundingAddedDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  /** Every added batch, in the order it was added, each read from the postage contract now. */
  async batches(): Promise<FundingAddedBatch[]> {
    const rows = await this.deps.store.batches();
    return Promise.all(rows.map((row) => this.batchOf(row)));
  }

  /** Every added chequebook, in the order it was added, each with the xBZZ it holds now. */
  async chequebooks(): Promise<FundingAddedChequebook[]> {
    const rows = await this.deps.store.chequebooks();
    return Promise.all(rows.map((row) => this.chequebookOf(row)));
  }

  /**
   * Adds a batch: one the postage contract holds, that has not expired, that is none of the manager's own (a stage's
   * node's, the catalogue node's or an archive batch), and that is not on the list already.
   */
  async addBatch(request: FundingAddedBatchAdd): Promise<FundingAddedBatch> {
    const batchId = request.batchId.toLowerCase();
    if ((await this.deps.store.batches()).some((row) => row.id === batchId)) {
      throw refused('This batch is on the list of added batches already.');
    }
    const inventory = await this.deps.inventory.inventory();
    const own = [
      ...inventory.stages.flatMap((stage) => stage.nodes),
      ...(inventory.catalogue ? [inventory.catalogue] : []),
    ].some((node) => node.batch?.batchId === batchId);
    if (own || (inventory.archiveBatches ?? []).some((batch) => batch.batchId === batchId)) {
      throw refused('This batch is one of the manager’s own, which its node tops up.');
    }
    const reading = await this.readOrRefuse(() => readPostageBatchNow(this.chainOrRefuse(), batchId));
    if (reading.record.owner === null) throw refused('The postage contract holds no batch with this id.');
    if (reading.remainingPlur === 0n) throw refused('This batch has expired, and an expired batch takes no top-up.');
    const row: FundingAddedRow = {
      id: batchId,
      label: request.label,
      comment: request.comment,
      addedAt: this.now(),
      addedBy: request.requestedBy,
    };
    if (!(await this.deps.store.insertBatch(row))) {
      throw refused('This batch is on the list of added batches already.');
    }
    logger.info(`[Funding] ${request.requestedBy} added batch ${batchId} (${request.label})`);
    return this.listedBatch(row, reading);
  }

  /**
   * Adds a chequebook: one Swarm's chequebook factory deployed, that is not the chequebook of a node of the manager's,
   * gateways included, and that is not on the list already.
   */
  async addChequebook(request: FundingAddedChequebookAdd): Promise<FundingAddedChequebook> {
    const address = request.address.toLowerCase();
    if ((await this.deps.store.chequebooks()).some((row) => row.id === address)) {
      throw refused('This chequebook is on the list of added chequebooks already.');
    }
    const inventory = await this.deps.inventory.inventory();
    const own = [
      ...inventory.stages.flatMap((stage) => stage.nodes),
      ...(inventory.catalogue ? [inventory.catalogue] : []),
    ].some((node) => node.chequebook?.address === address);
    if (own) throw refused('This chequebook belongs to a node of the manager, and is listed under its node.');
    const deployed = await this.readOrRefuse(() => chequebookFactoryDeployed(this.chainOrRefuse(), address));
    if (!deployed) throw refused('Swarm’s chequebook factory did not deploy a chequebook at this address.');
    const row: FundingAddedRow = {
      id: address,
      label: request.label,
      comment: request.comment,
      addedAt: this.now(),
      addedBy: request.requestedBy,
    };
    if (!(await this.deps.store.insertChequebook(row))) {
      throw refused('This chequebook is on the list of added chequebooks already.');
    }
    logger.info(`[Funding] ${request.requestedBy} added chequebook ${address} (${request.label})`);
    return this.chequebookOf(row);
  }

  async removeBatch(batchId: string, requestedBy: string): Promise<void> {
    if (!(await this.deps.store.deleteBatch(batchId.toLowerCase()))) {
      throw refused('This batch is not on the list of added batches.');
    }
    logger.info(`[Funding] ${requestedBy} removed added batch ${batchId.toLowerCase()}`);
  }

  async removeChequebook(address: string, requestedBy: string): Promise<void> {
    if (!(await this.deps.store.deleteChequebook(address.toLowerCase()))) {
      throw refused('This chequebook is not on the list of added chequebooks.');
    }
    logger.info(`[Funding] ${requestedBy} removed added chequebook ${address.toLowerCase()}`);
  }

  /**
   * Changes the label of a listed batch, sets or clears its comment, or both in one write, and answers the batch as the
   * inventory lists it, read from the postage contract now, with the label it had before. Nothing changes on the chain.
   * One that is not on the list is refused.
   */
  async editBatch(batchId: string, request: FundingAddedEdit): Promise<FundingAddedBatchEditAnswer> {
    const id = batchId.toLowerCase();
    const update = await this.deps.store.updateBatch(id, changeOf(request));
    if (!update) throw refused('This batch is not on the list of added batches.');
    logChange(request, 'batch', id, update);
    return { ...(await this.batchOf(update.row)), previousLabel: update.previousLabel };
  }

  /** As {@link editBatch}, for a listed chequebook, answered with the xBZZ it holds now. */
  async editChequebook(address: string, request: FundingAddedEdit): Promise<FundingAddedChequebookEditAnswer> {
    const id = address.toLowerCase();
    const update = await this.deps.store.updateChequebook(id, changeOf(request));
    if (!update) throw refused('This chequebook is not on the list of added chequebooks.');
    logChange(request, 'chequebook', id, update);
    return { ...(await this.chequebookOf(update.row)), previousLabel: update.previousLabel };
  }

  /** Whether a chequebook is on the list, for the relay of a deposit. */
  async hasChequebook(address: string): Promise<boolean> {
    const wanted = address.toLowerCase();
    return (await this.deps.store.chequebooks()).some((row) => row.id === wanted);
  }

  /**
   * The depth the postage contract holds now for an added batch, for the relay of its approval and its top-up: null
   * when the batch is not on the list or the contract holds it no more. Throws whatever the chain read throws.
   */
  async addedBatchDepth(batchId: string): Promise<number | null> {
    const wanted = batchId.toLowerCase();
    if (!(await this.deps.store.batches()).some((row) => row.id === wanted)) return null;
    const record = await readPostageBatch(this.chainOrRefuse(), wanted);
    return record.owner === null ? null : record.depth;
  }

  private async batchOf(row: FundingAddedRow): Promise<FundingAddedBatch> {
    const chain = this.deps.chain;
    if (!chain) return this.unreadBatch(row, NO_ENDPOINT);
    try {
      return this.listedBatch(row, await readPostageBatchNow(chain, row.id));
    } catch (err) {
      if (!chainSilent(err)) throw err;
      return this.unreadBatch(row, UNREAD);
    }
  }

  private listedBatch(row: FundingAddedRow, reading: PostageBatchReading): FundingAddedBatch {
    const gone = reading.record.owner === null;
    return {
      batchId: row.id,
      label: row.label,
      comment: row.comment,
      owner: reading.record.owner,
      depth: gone ? null : reading.record.depth,
      immutable: gone ? null : reading.record.immutable,
      ttlSeconds: gone ? null : postageTtlSeconds(reading, FUNDING_BLOCK_SECONDS),
      state: stateOf(reading),
      readError: null,
      addedAt: row.addedAt.toISOString(),
    };
  }

  private unreadBatch(row: FundingAddedRow, readError: string): FundingAddedBatch {
    return {
      batchId: row.id,
      label: row.label,
      comment: row.comment,
      owner: null,
      depth: null,
      immutable: null,
      ttlSeconds: null,
      state: 'unknown',
      readError,
      addedAt: row.addedAt.toISOString(),
    };
  }

  private async chequebookOf(row: FundingAddedRow): Promise<FundingAddedChequebook> {
    const base = { address: row.id, label: row.label, comment: row.comment, addedAt: row.addedAt.toISOString() };
    const chain = this.deps.chain;
    if (!chain) return { ...base, totalPlur: null, readError: NO_ENDPOINT };
    try {
      return { ...base, totalPlur: await chain.tokenBalance(FUNDING_BZZ_TOKEN, row.id), readError: null };
    } catch (err) {
      if (!chainSilent(err)) throw err;
      return { ...base, totalPlur: null, readError: UNREAD };
    }
  }

  private chainOrRefuse(): PostageContractReader {
    if (!this.deps.chain) {
      throw new FundingApiError(
        'chain_unreachable',
        'This manager has no chain endpoint for funding: set FUNDING_RPC_URL, or BEE_RPC_ENDPOINT.',
      );
    }
    return this.deps.chain;
  }

  private async readOrRefuse<T>(read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (err) {
      if (chainSilent(err)) throw new FundingApiError('chain_unreachable', UNREAD);
      throw err;
    }
  }
}
