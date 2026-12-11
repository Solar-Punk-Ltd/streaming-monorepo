import { randomUUID } from 'node:crypto';

import {
  type FundingAccountAnswer,
  type FundingAddedBatch,
  type FundingAddedBatchEditAnswer,
  type FundingAddedChequebook,
  type FundingAddedChequebookEditAnswer,
  type FundingContractCallKind,
  type FundingErrorCode,
  type FundingInventory,
  type FundingNode,
  type FundingRelayRequest,
  type FundingTransferAnswer,
  type FundingTransferStatus,
  FUNDING_POSTAGE_STAMP,
} from '@streaming-monorepo/contracts';
import {
  type AdminFundingNode,
  type BatchPurchase,
  type BatchPurchaseRequest,
  type BatchPurchasesResponse,
  type FundingBulkAnswer,
  type FundingChequebookBulkAnswer,
  type FundingChequebookOperationsAnswer,
  type FundingChequebookOperationsRequest,
  type FundingPinsAnswer,
  type FundingPinState,
  type FundingStampBulkAnswer,
  type FundingStampOperationsAnswer,
  type FundingTransferItem,
  type FundingTransferItemRequest,
  type FundingTransfersAnswer,
  type FundingView,
  formatBaseUnits,
  type StampOperationItemRequest,
  XBZZ_DECIMALS,
  XDAI_DECIMALS,
} from '@streaming-monorepo/web2-admin-common';
import { type Address, encodeFunctionData, erc20Abi, getAddress, type Hex, keccak256 } from 'viem';

import { getErrorMessage } from '../../utils/errorUtils.js';
import { quoteForLog } from '../../utils/logText.js';
import { describeActor, requesterColumns, type Actor, type FundingRequester, type OperatorActor } from '../actor.js';
import { recordAudit, type AuditAction, type AuditLog } from '../AuditLog.js';
import {
  FundingBulkNotFoundError,
  FundingBusyError,
  FundingManagerUnavailableError,
  FundingRefusedError,
  RequestShapeError,
} from '../errors/index.js';
import { Logger } from '../Logger.js';

import type { BatchPurchaseService } from './BatchPurchaseService.js';
import type { BrandWallet, BrandWalletTransaction } from './BrandWallet.js';
import type { FundingChequebookService } from './FundingChequebookService.js';
import type { FundingPinRow, FundingPinStore, NewFundingPin } from './FundingPinRepository.js';
import type { FundingStampService } from './FundingStampService.js';
import {
  holdsSend,
  isAsked,
  isOpen,
  type FundingSendKind,
  type FundingTransferRow,
  type FundingTransferStore,
  type FundingTransferUpdate,
  type NewFundingTransfer,
} from './FundingTransferRepository.js';
import { type FundingAddedChange, ManagerFundingError, type ManagerFundingClient } from './ManagerFundingClient.js';

/**
 * The Funding page's service (docs/architecture/funding.md): the brand wallet and every node the manager funds, the
 * pins that confirm each node's wallet, and sends from the brand wallet to node wallets, which the admin signs and the
 * manager relays to the chain. The admin has no chain connection: the nodes, the wallet's balances, nonce and fees
 * and every transfer's state come from the manager's funding API (`packages/contracts/src/funding.ts`).
 *
 * A send is refused, in this order: a password that is wrong (the route checks it first); a node named twice for one
 * kind; funding not set up; a node not pinned, whose wallet is not the pinned one or could not be read; an earlier
 * send with an item that still holds it up (`queued`, `submitted`, or `unknown` within the manager's 30 minutes), once
 * refreshed; a fee or gas limit over the admin's own ceilings; a
 * wallet that cannot pay for it, fees counted. Then every item is signed with consecutive nonces and journalled
 * (`funding_transfers`) before any is relayed, one send at a time under the store's send lock. What the manager does
 * not take for a reason that passes stays journalled, and `bulk` relays it again, the same bytes under the same
 * request id. Nothing is ever signed twice, and a failed item is never sent again. An `unknown` item older than the
 * manager's 30 minutes, and a `failed` one the chain's node refused with no block, hold up no send but stay watched
 * for a late receipt; a younger `unknown` one holds it up, since the chain may hold it at its nonce.
 *
 * Neither the signed transaction nor the wallet's key reaches an answer, a log line or the audit log.
 *
 * The page's stamp operations, the top-ups and dilutions of the nodes' batches, are the stamp service's
 * (`FundingStampService.ts`): this service answers their routes and the view's open stamp bulk through it. Its
 * chequebook operations, the deposits and withdrawals that bring the nodes' chequebooks to a target, are the
 * chequebook service's (`FundingChequebookService.ts`), answered through it in the same way.
 */

const logger = Logger.getInstance();

/** The chain the admin signs for, fixed in the admin: Gnosis Chain. */
export const ADMIN_FUNDING_CHAIN_ID = 100;

// The admin's own ceilings on what the manager suggests, held before anything is signed. The manager holds a transfer
// to three times its own suggestion, which guards it against a hostile admin; only these guard the brand wallet against
// a hostile or broken manager.

/** The most wei per gas the admin signs for, base fee and tip together: 100 gwei. */
export const FUNDING_MAX_FEE_PER_GAS_WEI = 100_000_000_000n;
/** The gas limit of an xDAI transfer, exactly: a plain transfer costs 21000 and no more. */
export const FUNDING_GAS_NATIVE = 21_000n;
/** The most gas an xBZZ transfer, the token's `transfer` call, is signed with. */
export const FUNDING_MAX_GAS_BZZ_TRANSFER = 100_000n;

/**
 * The most gas the admin signs a top-up of an added batch with, the postage contract's `topUp`: a ceiling on what the
 * manager may suggest, as {@link FUNDING_MAX_GAS_BZZ_TRANSFER} is for a transfer. A top-up on Gnosis Chain can take
 * over 600,000 gas, and the manager suggests 1,000,000. The token's `approve` before it, and a deposit into a
 * chequebook, are held to {@link FUNDING_MAX_GAS_BZZ_TRANSFER}.
 */
export const FUNDING_MAX_GAS_POSTAGE_TOPUP = 1_500_000n;

/** The postage contract's `topUp`, the one call of it the brand wallet signs. */
const POSTAGE_TOPUP_ABI = [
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
 * What the brand wallet pays for itself by contract, with no node between (docs/architecture/funding.md, "One top-up,
 * two routes"). `targetId` names what it is for, `added:` and the batch id or the chequebook's address, or a stage
 * gateway's node id, and `targetLabel` its label:
 * - `stamp_topup`: a top-up of an added batch, two calls: the xBZZ token's `approve` of exactly `costPlur` for the
 *   postage contract, then the contract's `topUp(batchId, amountPerChunkPlur)`, relayed once the approval is
 *   confirmed. `costPlur` is `amountPerChunkPlur × 2^depth`.
 * - `chequebook_deposit`: an xBZZ `transfer` of `amountPlur` into the chequebook at `chequebook`.
 */
export type FundingContractPlan =
  | {
      kind: 'stamp_topup';
      targetId: string;
      targetLabel: string;
      batchId: string;
      amountPerChunkPlur: string;
      costPlur: string;
    }
  | { kind: 'chequebook_deposit'; targetId: string; targetLabel: string; chequebook: string; amountPlur: string };

/** One signed call of a plan, before it is journalled. */
interface PlannedCall {
  kind: FundingContractCallKind;
  to: string;
  amount: string;
  batchId: string | null;
  amountPerChunkPlur: string | null;
}

/** The calls of a plan, in the order they are signed and relayed. */
function callsOf(plan: FundingContractPlan): PlannedCall[] {
  if (plan.kind === 'chequebook_deposit') {
    return [
      {
        kind: 'chequebook_deposit',
        to: plan.chequebook.toLowerCase(),
        amount: plan.amountPlur,
        batchId: null,
        amountPerChunkPlur: null,
      },
    ];
  }
  const postage = { batchId: plan.batchId.toLowerCase(), amountPerChunkPlur: plan.amountPerChunkPlur };
  return [
    { kind: 'postage_approve', to: FUNDING_POSTAGE_STAMP, amount: plan.costPlur, ...postage },
    { kind: 'postage_topup', to: FUNDING_POSTAGE_STAMP, amount: plan.costPlur, ...postage },
  ];
}

/** The error of a top-up never relayed because the approval before it did not come to `confirmed`. */
const TOPUP_NOT_SENT =
  'Not sent: the approval before it was not confirmed, so the postage contract could not take the top-up. Ask for it again.';

/** How many sends a refresh of the Funding page, or of a send refused for an open one, goes through at most. */
export const FUNDING_REFRESH_LIMIT = 3;

/** Who settles an item when a refresh, rather than an operator's send, learns how it ended. */
export const FUNDING_SYSTEM: Actor = { kind: 'system', reason: 'funding' };

/** What the service uses of the brand wallet: its address, null while it has no key, and a signature. */
export type FundingWallet = Pick<BrandWallet, 'address' | 'signTransaction'>;

/** What the service uses of the client of the manager's funding API. */
export type FundingManager = Pick<ManagerFundingClient, 'inventory' | 'account' | 'relay' | 'status'> &
  Partial<
    Pick<
      ManagerFundingClient,
      'addBatch' | 'removeBatch' | 'addChequebook' | 'removeChequebook' | 'editBatch' | 'editChequebook'
    >
  >;

/** What is added by hand: a batch, by its id, or a chequebook, by its address. */
export type FundingAddedKind = 'batch' | 'chequebook';

/** What the service uses of the stamp service: the stamp routes it answers, and what the view says of stamp bulks. */
export type FundingStamps = Pick<FundingStampService, 'request' | 'bulk' | 'refreshAsked' | 'openBulkId'>;

/**
 * What the service uses of the chequebook service: the chequebook routes it answers, and what the view says of
 * chequebook bulks.
 */
export type FundingChequebooks = Pick<FundingChequebookService, 'request' | 'bulk' | 'refreshAsked' | 'openBulkId'>;

/** What the service uses of the purchase service: the batch purchase routes it answers. */
export type FundingPurchases = Pick<BatchPurchaseService, 'list' | 'get' | 'start' | 'restart' | 'skip' | 'check'>;

/**
 * The codes a relay is refused with for good: the manager checked the transfer and will refuse the same bytes again.
 * The item fails. Any other failure (the manager or the chain out of reach, the funding API off, a token refused, an
 * answer that cannot be read) leaves it as journalled, for a refresh to relay again.
 */
const RELAY_REFUSALS: readonly FundingErrorCode[] = ['bad_transaction', 'unknown_node', 'conflict'];

/**
 * The error of an item the manager answered `failed` when it relayed it: the chain's node refused the broadcast. It
 * stays watched, since the manager reads it again for a late receipt.
 */
const REFUSED_AT_RELAY =
  "The chain's node refused it when the manager sent it. If it is mined anyway, this row will say so: check the node's balance before sending to it again.";

/**
 * The error of an item never relayed because one before it in the send failed or was lost: its nonce comes after one
 * that may never be used, so it would wait on the chain for good.
 */
const NOT_SENT_AFTER_FAILURE =
  'Not sent: a transfer before it in this send failed or was lost, so its nonce might never be reached. Send it again.';

/** The code of a failed manager call, or null for any other error. */
export function managerCode(error: unknown): ManagerFundingError['code'] | null {
  return error instanceof ManagerFundingError ? error.code : null;
}

/**
 * Why the manager could not be read, in the admin's own sentence. Never the manager's address or token, nor its own
 * text, which names its routes.
 */
export function managerProblem(error: unknown): string {
  switch (managerCode(error)) {
    case 'unreachable':
      return 'The manager could not be reached.';
    case 'timeout':
      return 'The manager did not answer in time.';
    case 'funding_off':
      return "The manager's funding API is off: the manager has no MANAGER_API_TOKEN.";
    case 'unauthorized':
      return "The manager refused the admin's token: the admin's MANAGER_API_TOKEN is not the manager's.";
    case 'chain_unreachable':
      return 'The manager could not reach the chain.';
    default:
      return "The manager's answer could not be read. Is MANAGER_API_URL the manager's address, and does it run the funding API?";
  }
}

/**
 * A node's pin state against the pin stored for it. A node whose wallet could not be read keeps the state its pin
 * gives it, `pinned` or `new`, and is never `changed` for it: its `readError` says why it was not read.
 */
export function pinStateOf(node: FundingNode, pin: FundingPinRow | undefined): FundingPinState {
  if (!pin) return 'new';
  if (node.walletAddress === null) return 'pinned';
  return pin.walletAddress === node.walletAddress ? 'pinned' : 'changed';
}

/**
 * A node as the page shows it: the manager's node with its pin state, and its batch and its chequebook as the manager
 * read them, each null for a node with none. A manager older than the Stamps tab names no batch at all, and one older
 * than the Chequebooks tab no chequebook, and then the node has no `batch` or no `chequebook`, so the page can tell
 * such a manager from one whose nodes have none.
 */
function withPin(node: FundingNode, pins: Map<string, FundingPinRow>): AdminFundingNode {
  const pin = pins.get(node.nodeId);
  return { ...node, pin: pinStateOf(node, pin), pinnedAddress: pin?.walletAddress ?? null };
}

/** Every node of the inventory, the catalogue node included, by its id. */
function nodesOf(inventory: FundingInventory): Map<string, FundingNode> {
  const nodes = [
    ...inventory.stages.flatMap((stage) => stage.nodes),
    ...(inventory.catalogue ? [inventory.catalogue] : []),
  ];
  return new Map(nodes.map((node) => [node.nodeId, node]));
}

/** How a sentence names a node: its label and its id. */
export function nodeName(node: { label: string; nodeId: string }): string {
  return `${node.label} (${node.nodeId})`;
}

/**
 * An item as the console reads it at `now`, never with the signed transaction. The one place `settled` and `watched`
 * are worked out: `settled` is false while the item holds up a new send ({@link holdsSend}: open, or `unknown` within
 * the manager's 30 minutes), and `watched` is the journal's own column, true while an `unknown` item, or a `failed` one
 * the chain's node refused with no block, is still asked about for a late receipt.
 */
export function toFundingTransferItem(row: FundingTransferRow, now: number): FundingTransferItem {
  return {
    requestId: row.requestId,
    nodeId: row.nodeId,
    // A contract call moves xBZZ, or lets the postage contract move it.
    kind: row.kind === 'xdai' ? 'xdai' : 'xbzz',
    amount: row.amount,
    state: row.state,
    txHash: row.txHash,
    blockNumber: row.blockNumber,
    error: row.error,
    settled: !holdsSend(row, now),
    watched: row.watched,
  };
}

/** What an audit row says of an item: never the signed transaction. */
function itemDetails(row: FundingTransferRow): Record<string, unknown> {
  return {
    bulkId: row.bulkId,
    requestId: row.requestId,
    nodeId: row.nodeId,
    nodeLabel: row.nodeLabel,
    kind: row.kind,
    amount: row.amount,
    to: row.toAddress,
    nonce: row.nonce,
    txHash: row.txHash,
    state: row.state,
    error: row.error,
    blockNumber: row.blockNumber,
  };
}

function unit(kind: FundingSendKind): string {
  return kind === 'xdai' ? 'xDAI' : 'xBZZ';
}

/** What a log line calls a row: a transfer, or the contract call it is. */
export function callName(kind: FundingSendKind): string {
  switch (kind) {
    case 'postage_approve':
      return 'approval for the postage contract';
    case 'postage_topup':
      return 'top-up by the postage contract';
    case 'chequebook_deposit':
      return 'deposit';
    default:
      return 'transfer';
  }
}

/** One item of a send, checked against the inventory and the pins: the node, and the pinned wallet it goes to. */
interface SendTarget {
  item: FundingTransferItemRequest;
  node: FundingNode;
  to: string;
}

/** How one relay ended: the manager took it, it failed for good, or it is held as journalled. */
type RelayOutcome = 'taken' | 'failed' | 'held';

export interface FundingServiceDeps {
  /** The brand wallet, or null where none is wired. Its `address()` is null while it has no key. */
  wallet: FundingWallet | null;
  /** The client of the manager's funding API, or null while the admin has no manager funding settings. */
  manager: FundingManager | null;
  transfers: FundingTransferStore;
  pins: FundingPinStore;
  /** The stamp operations of the page, which it answers the stamp routes with and reads the open stamp bulk from. */
  stamps: FundingStamps;
  /**
   * The chequebook operations of the page, which it answers the chequebook routes with and reads the open chequebook
   * bulk from.
   */
  chequebooks: FundingChequebooks;
  /** The batch purchases of the Stamps tab, which it answers the purchase routes with. */
  purchases?: FundingPurchases;
  audit: AuditLog;
  /** A new request id or bulk id: `randomUUID` by default. */
  newId?: () => string;
  /**
   * The admin's clock, in ms: `Date.now` by default, a fake in the unit tests. It stamps when the manager's answer to
   * a relay came back (`relayed_at`), and an `unknown` item's 30 minutes are read against it.
   */
  now?: () => number;
}

export class FundingService {
  private readonly wallet: FundingWallet | null;
  private readonly manager: FundingManager | null;
  private readonly transfers: FundingTransferStore;
  private readonly pins: FundingPinStore;
  private readonly stamps: FundingStamps;
  private readonly chequebooks: FundingChequebooks;
  private readonly purchases: FundingPurchases | null;
  private readonly audit: AuditLog;
  private readonly newId: () => string;
  private readonly now: () => number;
  /** The refresh of each send running now, so overlapping reads of one send share it rather than relay twice. */
  private readonly refreshing = new Map<string, Promise<void>>();

  constructor(deps: FundingServiceDeps) {
    this.wallet = deps.wallet;
    this.manager = deps.manager;
    this.transfers = deps.transfers;
    this.pins = deps.pins;
    this.stamps = deps.stamps;
    this.chequebooks = deps.chequebooks;
    this.purchases = deps.purchases ?? null;
    this.audit = deps.audit;
    this.newId = deps.newId ?? randomUUID;
    this.now = deps.now ?? Date.now;
  }

  /** The items of a send as the console reads them now. */
  private async itemsOf(bulkId: string): Promise<FundingTransferItem[]> {
    const now = this.now();
    return (await this.transfers.listBulk(bulkId)).map((row) => toFundingTransferItem(row, now));
  }

  /**
   * `GET /api/funding`. Not configured, it asks the manager nothing. Otherwise it first refreshes the latest sends with
   * an item still asked about, {@link FUNDING_REFRESH_LIMIT} at most, and the latest stamp bulks and chequebook bulks
   * likewise, then reads the inventory and the wallet's account together; when either cannot be read, `managerError`
   * says why and every reading of the manager is empty. Each node comes with its batch and its chequebook and the chain
   * with the price of postage, as the manager read them, null where it read none; a node has no batch at all from a
   * manager that names none, one older than the Stamps tab, and no chequebook from one older than the Chequebooks tab.
   * `openBulkId` names the send that still holds up a new one, `openStampBulkId` the stamp bulk and
   * `openChequebookBulkId` the chequebook bulk, so the page resumes each after a reload.
   */
  async view(): Promise<FundingView> {
    const address = this.wallet?.address() ?? null;
    const manager = this.manager;
    if (manager) {
      for (const bulkId of await this.transfers.askedBulkIds(FUNDING_REFRESH_LIMIT)) {
        await this.refreshBulk(manager, bulkId);
      }
      // Each waits on its own bulks for a moment at most, so the two wait side by side.
      await Promise.all([this.stamps.refreshAsked(), this.chequebooks.refreshAsked()]);
    }
    const [openBulkId = null] = await this.transfers.openBulkIds(1, new Date(this.now()));
    const openStampBulkId = await this.stamps.openBulkId();
    const openChequebookBulkId = await this.chequebooks.openBulkId();
    const view: FundingView = {
      configured: this.manager !== null,
      wallet: address ? { address, xdaiWei: null, xbzzPlur: null } : null,
      chainId: ADMIN_FUNDING_CHAIN_ID,
      stages: [],
      catalogue: null,
      postage: null,
      observedAt: null,
      managerError: null,
      openBulkId,
      openStampBulkId,
      openChequebookBulkId,
      addedBatches: [],
      addedChequebooks: [],
    };
    if (!manager) return view;

    const pins = await this.pins.all();
    let inventory: FundingInventory;
    let account: FundingAccountAnswer | null;
    try {
      [inventory, account] = await Promise.all([
        manager.inventory(),
        address ? manager.account(address) : Promise.resolve(null),
      ]);
    } catch (error) {
      logger.warn(`[Funding] could not read the manager for the Funding page: ${getErrorMessage(error)}`);
      return { ...view, managerError: managerProblem(error) };
    }
    if (inventory.chain.chainId !== ADMIN_FUNDING_CHAIN_ID) {
      return { ...view, managerError: this.otherChain(inventory.chain.chainId) };
    }
    return {
      ...view,
      wallet: address && account ? { address, xdaiWei: account.xdaiWei, xbzzPlur: account.xbzzPlur } : view.wallet,
      stages: inventory.stages.map((stage) => ({
        stageId: stage.stageId,
        name: stage.name,
        nodes: stage.nodes.map((node) => withPin(node, pins)),
      })),
      catalogue: inventory.catalogue ? withPin(inventory.catalogue, pins) : null,
      postage: inventory.chain.postage ?? null,
      observedAt: inventory.observedAt,
      addedBatches: inventory.addedBatches ?? [],
      addedChequebooks: inventory.addedChequebooks ?? [],
    };
  }

  /**
   * `POST /api/funding/added-batches` or `/added-chequebooks`, which asks for no password: adds a batch or a
   * chequebook the brand wallet pays for by contract to the manager's list, which checks it on the chain first. A
   * refusal of the manager's is answered as `FundingRefusedError` with its sentence, and the manager out of reach as
   * `FundingManagerUnavailableError`. Audited as `funding.added.add`.
   */
  async addBatch(
    actor: OperatorActor,
    batchId: string,
    label: string,
    comment: string | null = null,
  ): Promise<FundingAddedBatch> {
    const manager = this.requireManager();
    if (!manager.addBatch) throw this.noAddedList();
    const added = await this.onManager(
      () => manager.addBatch?.(batchId.toLowerCase(), label, comment, actor.username),
      'batch',
    );
    if (!added) throw this.noAddedList();
    await this.auditAdded(actor, 'funding.added.add', 'batch', added.batchId, added.label);
    return added;
  }

  /** As {@link addBatch}, for a chequebook. */
  async addChequebook(
    actor: OperatorActor,
    address: string,
    label: string,
    comment: string | null = null,
  ): Promise<FundingAddedChequebook> {
    const manager = this.requireManager();
    if (!manager.addChequebook) throw this.noAddedList();
    const added = await this.onManager(
      () => manager.addChequebook?.(address.toLowerCase(), label, comment, actor.username),
      'chequebook',
    );
    if (!added) throw this.noAddedList();
    await this.auditAdded(actor, 'funding.added.add', 'chequebook', added.address, added.label);
    return added;
  }

  /**
   * `DELETE /api/funding/added-batches/:batchId` or `/added-chequebooks/:address`, once the operator's password passed:
   * takes an added item off the manager's list. Nothing changes on the chain. Audited as `funding.added.remove`, with
   * the label it had.
   */
  async removeAdded(actor: OperatorActor, kind: FundingAddedKind, id: string): Promise<void> {
    const manager = this.requireManager();
    const wanted = id.toLowerCase();
    const inventory = await this.readInventory(manager);
    const label =
      kind === 'batch'
        ? (inventory.addedBatches ?? []).find((one) => one.batchId === wanted)?.label
        : (inventory.addedChequebooks ?? []).find((one) => one.address === wanted)?.label;
    const remove = kind === 'batch' ? manager.removeBatch : manager.removeChequebook;
    if (!remove) throw this.noAddedList();
    await this.onManager(() => remove.call(manager, wanted, actor.username), kind);
    await this.auditAdded(actor, 'funding.added.remove', kind, wanted, label ?? null);
  }

  /**
   * `PATCH /api/funding/added-batches/:batchId` or `/added-chequebooks/:address`: changes the label of an added item,
   * sets its comment or clears it with null, or both, in one call of the manager. It asks for no password: nothing
   * changes on the chain, and nothing is paid. A label that differs from the one the manager had is audited as
   * `funding.added.label`, with the new label and the one before; a comment as `funding.added.comment`, with the item's
   * label and the comment as it was set. A change of both writes both, the label's first.
   */
  async editAdded(
    actor: OperatorActor,
    kind: FundingAddedKind,
    id: string,
    change: FundingAddedChange,
  ): Promise<FundingAddedBatch | FundingAddedChequebook> {
    const manager = this.requireManager();
    const wanted = id.toLowerCase();
    if (!(kind === 'batch' ? manager.editBatch : manager.editChequebook)) throw this.noAddedList();
    const edited = await this.onManager<FundingAddedBatchEditAnswer | FundingAddedChequebookEditAnswer | undefined>(
      () =>
        kind === 'batch'
          ? manager.editBatch?.(wanted, change, actor.username)
          : manager.editChequebook?.(wanted, change, actor.username),
      kind,
    );
    if (!edited) throw this.noAddedList();
    const { previousLabel, ...item } = edited;
    if (change.label !== undefined && item.label !== previousLabel) {
      logger.info(
        `[Funding] ${describeActor(actor)} renamed the ${kind} ${wanted} from ${quoteForLog(previousLabel)} to ${quoteForLog(item.label)}`,
      );
      await recordAudit(this.audit, {
        actor,
        action: 'funding.added.label',
        details: { kind, id: wanted, label: item.label, previousLabel },
      });
    }
    if (change.comment !== undefined) {
      const comment = change.comment;
      logger.info(
        `[Funding] ${describeActor(actor)} ${comment === null ? 'cleared the comment of' : 'set the comment of'} the ${kind} ${wanted} (${quoteForLog(item.label)})`,
      );
      await recordAudit(this.audit, {
        actor,
        action: 'funding.added.comment',
        details: { kind, id: wanted, label: item.label, comment },
      });
    }
    return item;
  }

  private noAddedList(): FundingRefusedError {
    return new FundingRefusedError('not_set_up', 'This manager keeps no list of added batches and chequebooks.');
  }

  /** A call of the manager's list, its refusal in the admin's words. */
  private async onManager<T>(call: () => Promise<T> | undefined, kind: FundingAddedKind): Promise<T | undefined> {
    try {
      return await call();
    } catch (error) {
      if (error instanceof ManagerFundingError && error.code === 'added_refused') {
        throw new FundingRefusedError(kind === 'batch' ? 'batch' : 'chequebook', error.message);
      }
      if (error instanceof ManagerFundingError && error.code === 'chain_unreachable') {
        throw new FundingManagerUnavailableError(`${managerProblem(error)} Nothing was changed.`);
      }
      logger.warn(`[Funding] the manager's list of added ${kind}s could not be changed: ${getErrorMessage(error)}`);
      throw new FundingManagerUnavailableError(`${managerProblem(error)} Nothing was changed.`);
    }
  }

  private async auditAdded(
    actor: OperatorActor,
    action: Extract<AuditAction, 'funding.added.add' | 'funding.added.remove'>,
    kind: FundingAddedKind,
    id: string,
    label: string | null,
  ): Promise<void> {
    logger.info(
      `[Funding] ${describeActor(actor)} ${action === 'funding.added.add' ? 'added' : 'removed'} the ${kind} ${id}${
        label === null ? '' : ` (${quoteForLog(label)})`
      }`,
    );
    await recordAudit(this.audit, { actor, action, details: { kind, id, label } });
  }

  /**
   * `POST /api/funding/pins`, once the operator's password passed: pins the address each node answers now, read from
   * the manager's inventory. A node the inventory does not hold, or whose wallet could not be read, refuses the whole
   * request, and nothing is pinned. A node named twice is pinned once.
   */
  async pin(actor: OperatorActor, nodeIds: readonly string[]): Promise<FundingPinsAnswer> {
    const manager = this.requireManager();
    const wanted = [...new Set(nodeIds)];
    const nodes = nodesOf(await this.readInventory(manager));
    const pins: NewFundingPin[] = [];
    const named: FundingNode[] = [];
    for (const nodeId of wanted) {
      const node = nodes.get(nodeId);
      if (!node) {
        throw new FundingRefusedError('node', `The manager has no node ${nodeId}, so nothing was pinned.`);
      }
      if (node.walletAddress === null) {
        throw new RequestShapeError([
          `The wallet of ${nodeName(node)} could not be read, so there is no address to pin. Nothing was pinned.`,
        ]);
      }
      pins.push({ nodeId, walletAddress: node.walletAddress });
      named.push(node);
    }

    const before = await this.pins.all();
    await this.pins.pin(pins, actor.username);
    logger.info(
      `[Funding] ${describeActor(actor)} pinned the wallets of ${named
        .map((node) => `${quoteForLog(node.label)} (${node.nodeId}) at ${node.walletAddress}`)
        .join(', ')}`,
    );
    await recordAudit(this.audit, {
      actor,
      action: 'funding.pin',
      details: {
        pins: named.map((node) => ({
          nodeId: node.nodeId,
          nodeLabel: node.label,
          walletAddress: node.walletAddress,
          previousAddress: before.get(node.nodeId)?.walletAddress ?? null,
        })),
      },
    });
    return { pinned: wanted };
  }

  /**
   * `POST /api/funding/transfers`, once the operator's password passed: signs every item, journals them all, then
   * relays them in nonce order. Refused, nothing signed, for a node named twice for one kind (`RequestShapeError`),
   * funding not set up, a node not pinned, changed or unreadable (`FundingRefusedError`), an earlier send still open
   * once refreshed or another send at the same moment (`FundingBusyError`), a fee or gas limit over the admin's
   * ceilings, and a wallet that cannot pay (`FundingRefusedError`).
   *
   * A relay the manager refuses for good fails its item, and the items after it are not relayed and fail too, since
   * their nonces would wait behind one never used. A relay that fails for any other reason leaves its item and the
   * ones after it `queued`, for `bulk` to relay again.
   *
   * `bulkId` is the id the send is journalled under, named first by the caller that keeps it, a funding run; a new one
   * by default. A send refused before it is journalled leaves nothing under it.
   */
  async send(
    actor: FundingRequester,
    items: readonly FundingTransferItemRequest[],
    bulkId: string = this.newId(),
  ): Promise<FundingTransfersAnswer> {
    const seen = new Set<string>();
    for (const item of items) {
      const key = `${item.kind}:${item.nodeId}`;
      if (seen.has(key)) {
        throw new RequestShapeError([
          `${item.nodeId} is named twice for ${unit(item.kind)}: a send takes one transfer of each kind to a node.`,
        ]);
      }
      seen.add(key);
    }

    const manager = this.requireManager();
    const wallet = this.wallet;
    const from = wallet?.address() ?? null;
    if (!wallet || !from) {
      throw new FundingRefusedError(
        'not_set_up',
        'There is no brand wallet to send from: BRAND_WALLET_SECRET is unset.',
      );
    }

    const inventory = await this.readInventory(manager);
    if (inventory.chain.chainId !== ADMIN_FUNDING_CHAIN_ID) {
      throw new FundingRefusedError('chain', this.otherChain(inventory.chain.chainId));
    }
    const targets = this.targetsOf(items, nodesOf(inventory), await this.pins.all());

    const locked = await this.transfers.withSendLock(async () => {
      // Asked first, whatever the clock says: an `unknown` item past its 30 minutes may sit in the pool after all, and
      // the manager then answers it `submitted`; a client that never reads the page would otherwise sign over its
      // nonce. The page that sent an open one may be gone as well: refreshed here, it never holds the wallet for good.
      const asked = new Set([
        ...(await this.transfers.askedBulkIds(FUNDING_REFRESH_LIMIT)),
        ...(await this.transfers.openBulkIds(FUNDING_REFRESH_LIMIT, new Date(this.now()))),
      ]);
      for (const bulkId of asked) await this.refreshBulk(manager, bulkId);
      if (await this.transfers.hasUnsettled(new Date(this.now()))) throw new FundingBusyError();
      const account = await this.readAccount(manager, from);
      checkCeilings(account, targets);
      checkBalance(account, targets);
      const journal: NewFundingTransfer[] = [];
      for (const [index, target] of targets.entries()) {
        const nonce = account.nonce + index;
        const rawTransaction = (
          await wallet.signTransaction(transactionFor(target, account, inventory.chain.bzzToken, nonce))
        ).toLowerCase() as Hex;
        journal.push({
          requestId: this.newId(),
          bulkId,
          nodeId: target.node.nodeId,
          nodeLabel: target.node.label,
          toAddress: target.to,
          kind: target.item.kind,
          amount: target.item.amount,
          nonce,
          rawTransaction,
          txHash: keccak256(rawTransaction),
          ...requesterColumns(actor),
        });
      }
      await this.transfers.insertAll(journal);
      return bulkId;
    });
    if (!locked.locked) throw new FundingBusyError();

    const journalled = await this.transfers.listBulk(locked.result);
    logger.info(
      `[Funding] ${describeActor(actor)} signed ${journalled.length} transfer(s) from the brand wallet ${from} (send ${bulkId}): ${journalled
        .map(
          (row) =>
            `${formatBaseUnits(row.amount, row.kind === 'xdai' ? XDAI_DECIMALS : XBZZ_DECIMALS)} ${unit(row.kind)} to ${quoteForLog(row.nodeLabel)} (${row.nodeId}), nonce ${row.nonce}`,
        )
        .join('; ')}`,
    );
    await recordAudit(this.audit, {
      actor,
      action: 'funding.transfer.request',
      details: {
        bulkId,
        from,
        items: journalled.map((row) => ({
          requestId: row.requestId,
          nodeId: row.nodeId,
          nodeLabel: row.nodeLabel,
          kind: row.kind,
          amount: row.amount,
          to: row.toAddress,
          nonce: row.nonce,
          txHash: row.txHash,
        })),
      },
    });

    let stopped: 'failed' | 'held' | null = null;
    for (const row of journalled) {
      if (stopped === 'held') break;
      if (stopped === 'failed') {
        await this.settle(row, { state: 'failed', error: NOT_SENT_AFTER_FAILURE, watched: false }, actor);
        continue;
      }
      const outcome = await this.relay(manager, row, actor);
      if (outcome !== 'taken') stopped = outcome;
    }

    return { bulkId, items: await this.itemsOf(bulkId) };
  }

  /**
   * Signs and relays what the brand wallet pays for by contract itself ({@link FundingContractPlan}): a top-up of an
   * added batch, or a deposit into an added chequebook or a stage gateway's. The calls are journalled in
   * `funding_transfers` under `bulkId`, the stamp or chequebook item's own request id, and go the way a send goes:
   * under the send lock, once every earlier send is settled, within the admin's ceilings and the wallet's balance, with
   * consecutive nonces, relayed through the manager in order. A top-up's call waits, `queued`, until the approval
   * before it is `confirmed`, and a later refresh relays it ({@link refreshCalls}); one whose approval failed or was
   * lost is never sent. The refusals are a send's: `FundingBusyError` while another send holds the wallet, and
   * `FundingRefusedError` for a fee over the ceilings, a manager that relays no contract calls, or a wallet that cannot
   * pay. A plan journalled already under `bulkId` is answered as it stands and signed again never.
   */
  async callContracts(
    actor: FundingRequester,
    plan: FundingContractPlan,
    bulkId: string,
  ): Promise<FundingTransferRow[]> {
    const manager = this.requireManager();
    const known = await this.transfers.listBulk(bulkId);
    if (known.length > 0) {
      await this.refreshBulk(manager, bulkId);
      return this.transfers.listBulk(bulkId);
    }
    const wallet = this.wallet;
    const from = wallet?.address() ?? null;
    if (!wallet || !from) {
      throw new FundingRefusedError(
        'not_set_up',
        'There is no brand wallet to pay from: BRAND_WALLET_SECRET is unset.',
      );
    }
    const inventory = await this.readInventory(manager);
    if (inventory.chain.chainId !== ADMIN_FUNDING_CHAIN_ID) {
      throw new FundingRefusedError('chain', this.otherChain(inventory.chain.chainId));
    }
    const calls = callsOf(plan);
    const locked = await this.transfers.withSendLock(async () => {
      const asked = new Set([
        ...(await this.transfers.askedBulkIds(FUNDING_REFRESH_LIMIT)),
        ...(await this.transfers.openBulkIds(FUNDING_REFRESH_LIMIT, new Date(this.now()))),
      ]);
      for (const each of asked) await this.refreshBulk(manager, each);
      if (await this.transfers.hasUnsettled(new Date(this.now()))) throw new FundingBusyError();
      const account = await this.readAccount(manager, from);
      checkCallCeilings(account, calls);
      checkCallBalance(account, calls);
      const journal: NewFundingTransfer[] = [];
      for (const [index, call] of calls.entries()) {
        const nonce = account.nonce + index;
        const rawTransaction = (
          await wallet.signTransaction(callTransaction(call, account, inventory.chain.bzzToken, nonce))
        ).toLowerCase() as Hex;
        journal.push({
          requestId: this.newId(),
          bulkId,
          nodeId: plan.targetId,
          nodeLabel: plan.targetLabel,
          toAddress: call.to,
          kind: call.kind,
          amount: call.amount,
          batchId: call.batchId,
          amountPerChunkPlur: call.amountPerChunkPlur,
          nonce,
          rawTransaction,
          txHash: keccak256(rawTransaction),
          ...requesterColumns(actor),
        });
      }
      await this.transfers.insertAll(journal);
      return bulkId;
    });
    if (!locked.locked) throw new FundingBusyError();

    const journalled = await this.transfers.listBulk(bulkId);
    logger.info(
      `[Funding] ${describeActor(actor)} signed ${journalled.length} contract call(s) from the brand wallet ${from} for ${quoteForLog(
        plan.targetLabel,
      )} (${plan.targetId}, ${bulkId}): ${journalled
        .map((row) => `${callName(row.kind)} of ${formatBaseUnits(row.amount, XBZZ_DECIMALS)} xBZZ, nonce ${row.nonce}`)
        .join('; ')}`,
    );
    await recordAudit(this.audit, {
      actor,
      action: 'funding.transfer.request',
      details: {
        bulkId,
        from,
        items: journalled.map((row) => ({
          requestId: row.requestId,
          nodeId: row.nodeId,
          nodeLabel: row.nodeLabel,
          kind: row.kind,
          amount: row.amount,
          to: row.toAddress,
          batchId: row.batchId ?? null,
          amountPerChunkPlur: row.amountPerChunkPlur ?? null,
          nonce: row.nonce,
          txHash: row.txHash,
        })),
      },
    });

    let stopped: 'failed' | 'held' | null = null;
    for (const row of journalled) {
      if (stopped === 'held') break;
      if (stopped === 'failed') {
        const error = row.kind === 'postage_topup' ? TOPUP_NOT_SENT : NOT_SENT_AFTER_FAILURE;
        await this.settle(row, { state: 'failed', error, watched: false }, actor);
        continue;
      }
      // A top-up waits for its approval to be confirmed, which a refresh finds.
      if (row.kind === 'postage_topup') break;
      const outcome = await this.relay(manager, row, actor);
      if (outcome !== 'taken') stopped = outcome;
    }
    return this.transfers.listBulk(bulkId);
  }

  /**
   * The calls journalled under `bulkId` by {@link callContracts}, refreshed from the manager first, which relays a
   * top-up whose approval is now confirmed. Empty when nothing is journalled under it. Without manager settings, the
   * calls are answered as stored.
   */
  async refreshCalls(bulkId: string): Promise<FundingTransferRow[]> {
    const rows = await this.transfers.listBulk(bulkId);
    if (rows.length > 0 && this.manager && rows.some(isAsked)) await this.refreshBulk(this.manager, bulkId);
    return rows.length > 0 ? this.transfers.listBulk(bulkId) : rows;
  }

  /**
   * `GET /api/funding/transfers?bulkId=`: the items of a send, refreshed from the manager first. Without manager
   * settings, the items are answered as stored.
   */
  async bulk(bulkId: string): Promise<FundingBulkAnswer> {
    const rows = await this.transfers.listBulk(bulkId);
    if (rows.length === 0) throw new FundingBulkNotFoundError(bulkId);
    if (this.manager && rows.some(isAsked)) await this.refreshBulk(this.manager, bulkId);
    return { items: await this.itemsOf(bulkId) };
  }

  /**
   * `POST /api/funding/stamp-operations`, behind the page's confirm dialog and no password: the stamp service's
   * request, which tops up or dilutes the nodes' batches, each paid from its node's own wallet. `bulkId` is the id the
   * caller named first, as for {@link FundingStampService.request}.
   */
  stampOperations(
    actor: FundingRequester,
    items: readonly StampOperationItemRequest[],
    bulkId?: string,
  ): Promise<FundingStampOperationsAnswer> {
    return this.stamps.request(actor, items, bulkId);
  }

  /** `GET /api/funding/stamp-operations?bulkId=`: the items of a stamp bulk, refreshed from the manager. */
  stampBulk(bulkId: string): Promise<FundingStampBulkAnswer> {
    return this.stamps.bulk(bulkId);
  }

  /**
   * `POST /api/funding/chequebook-operations`, behind the page's confirm dialog and no password: the chequebook
   * service's request, which brings the nodes' chequebooks to a target, each move paid from or into its node's own
   * wallet. `bulkId` is the id the caller named first, as for {@link FundingChequebookService.request}.
   */
  chequebookOperations(
    actor: OperatorActor,
    request: FundingChequebookOperationsRequest,
    bulkId?: string,
  ): Promise<FundingChequebookOperationsAnswer> {
    return this.chequebooks.request(actor, request, bulkId);
  }

  /** `GET /api/funding/chequebook-operations?bulkId=`: the items of a chequebook bulk, refreshed from the manager. */
  chequebookBulk(bulkId: string): Promise<FundingChequebookBulkAnswer> {
    return this.chequebooks.bulk(bulkId);
  }

  /** `GET /api/funding/batch-purchases`: the purchases under way, and those that ended in the last day. */
  batchPurchases(): Promise<BatchPurchasesResponse> {
    return this.requirePurchases().list();
  }

  /**
   * `POST /api/funding/batch-purchases`, behind the page's confirm dialog and no password: the purchase service's
   * start, which buys a new batch on a node, paid from its own wallet. `purchaseId` is the id the caller named first,
   * as for {@link BatchPurchaseService.start}.
   */
  startBatchPurchase(actor: OperatorActor, request: BatchPurchaseRequest, purchaseId?: string): Promise<BatchPurchase> {
    return this.requirePurchases().start(actor, request, purchaseId);
  }

  /** `GET /api/funding/batch-purchases/:id`: one purchase, or null for none. */
  batchPurchase(id: string): Promise<BatchPurchase | null> {
    return this.requirePurchases().get(id);
  }

  /** `POST /api/funding/batch-purchases/:id/restart`, behind the page's confirm dialog. Null for no such purchase. */
  restartBatchPurchase(actor: OperatorActor, id: string, stageId: string): Promise<BatchPurchase | null> {
    return this.requirePurchases().restart(actor, id, stageId);
  }

  /** `POST /api/funding/batch-purchases/:id/skip`. Null for no such purchase. */
  skipBatchPurchase(actor: OperatorActor, id: string, stageId: string): Promise<BatchPurchase | null> {
    return this.requirePurchases().skip(actor, id, stageId);
  }

  /** `POST /api/funding/batch-purchases/:id/check`. Null for no such purchase. */
  checkBatchPurchase(actor: OperatorActor, id: string): Promise<BatchPurchase | null> {
    return this.requirePurchases().check(actor, id);
  }

  private requirePurchases(): FundingPurchases {
    if (!this.purchases) {
      throw new FundingRefusedError('not_set_up', 'The admin was started without batch purchases.');
    }
    return this.purchases;
  }

  /**
   * Refreshes one send, sharing the refresh already running for it in this process, so overlapping reads of a send
   * relay nothing twice and audit nothing twice.
   */
  private refreshBulk(manager: FundingManager, bulkId: string): Promise<void> {
    const running = this.refreshing.get(bulkId);
    if (running) return running;
    const refresh = (async () => {
      const rows = await this.transfers.listBulk(bulkId);
      if (rows.some(isAsked)) await this.refresh(manager, rows);
    })().finally(() => this.refreshing.delete(bulkId));
    this.refreshing.set(bulkId, refresh);
    return refresh;
  }

  /**
   * In nonce order, reads where each item still asked about stands on the manager, and records it. An open item the
   * manager never received is relayed again, the journalled bytes under the same request id, unless an item before it
   * failed or was lost, and then it fails as never sent. A watched item is only read, never relayed: the manager may
   * still find its receipt. An item settled for good is never asked about again, and a failed one is never sent again.
   * The refresh stops at the first item the manager cannot answer for, and leaves it and those after it as they are.
   */
  private async refresh(manager: FundingManager, rows: readonly FundingTransferRow[]): Promise<void> {
    let earlierFailed = false;
    /** The state of the row before, as this refresh leaves it: a top-up is relayed once its approval is confirmed. */
    let before: FundingTransferRow['state'] | null = null;
    for (const row of rows) {
      if (!isAsked(row)) {
        if (row.state === 'failed') earlierFailed = true;
        before = row.state;
        continue;
      }
      if (row.kind === 'postage_topup' && row.state === 'queued' && before !== 'confirmed') {
        if (earlierFailed || before === 'failed' || before === 'unknown') {
          await this.settle(row, { state: 'failed', error: TOPUP_NOT_SENT, watched: false }, FUNDING_SYSTEM);
          earlierFailed = true;
          before = 'failed';
          continue;
        }
        // Its approval is still on its way: the top-up waits, and a later refresh relays it.
        return;
      }

      let status: FundingTransferStatus;
      try {
        status = await manager.status(row.requestId);
      } catch (error) {
        // `unknown_request`, not `unknown_node`: the manager journalled nothing under this id, so a relay is safe.
        if (managerCode(error) !== 'unknown_request') {
          logger.warn(
            `[Funding] could not read transfer ${row.requestId} on the manager, it stays ${row.state}: ${getErrorMessage(error)}`,
          );
          return;
        }
        if (!isOpen(row.state)) {
          // Watched, and the manager no longer knows it: it is never sent again, and stays as it is.
          logger.warn(`[Funding] the manager has no transfer ${row.requestId}, which stays ${row.state}`);
          earlierFailed = true;
          continue;
        }
        // The manager never received it: relayed again as journalled, unless a nonce before it may never be used.
        if (earlierFailed) {
          await this.settle(row, { state: 'failed', error: NOT_SENT_AFTER_FAILURE, watched: false }, FUNDING_SYSTEM);
          continue;
        }
        const outcome = await this.relay(manager, row, FUNDING_SYSTEM);
        if (outcome === 'held') return;
        if (outcome === 'failed') earlierFailed = true;
        before = outcome === 'failed' ? 'failed' : 'submitted';
        continue;
      }

      const refusedByNode = status.state === 'failed' && status.blockNumber === null;
      const watched = status.state === 'unknown' || refusedByNode;
      // A refusal by the chain's node is told in the admin's sentence, which says what to do about it.
      const error = refusedByNode ? REFUSED_AT_RELAY : status.error;
      const moved =
        status.state !== row.state ||
        error !== row.error ||
        status.blockNumber !== row.blockNumber ||
        watched !== row.watched;
      if (moved) {
        const updated = await this.transfers.update(row.requestId, {
          state: status.state,
          error,
          blockNumber: status.blockNumber,
          watched,
          // A queued row the manager answers for was relayed after all, its answer lost: the manager journalled it no
          // later than now, so an `unknown` item's window starts here, as after an answered relay.
          ...(row.state === 'queued' ? { relayedAt: new Date(this.now()) } : {}),
        });
        if (updated) await this.auditMove(row, updated, FUNDING_SYSTEM, true);
      }
      if (status.state === 'failed' || status.state === 'unknown') earlierFailed = true;
      before = status.state;
    }
  }

  /**
   * Relays one journalled item, byte for byte, and records what the manager answered. One the chain's node refused is
   * `failed` with no block, and watched; one the manager refused for good is `failed`, and settled for good.
   */
  private async relay(manager: FundingManager, row: FundingTransferRow, actor: Actor): Promise<RelayOutcome> {
    let answer: FundingTransferAnswer;
    try {
      answer = await manager.relay(relayRequestOf(row));
    } catch (error) {
      const failure = error instanceof ManagerFundingError ? error : null;
      if (failure && (RELAY_REFUSALS as readonly string[]).includes(failure.code)) {
        await this.settle(
          row,
          { state: 'failed', error: `The manager refused it: ${failure.message}`, watched: false },
          actor,
        );
        return 'failed';
      }
      logger.warn(
        `[Funding] transfer ${row.requestId} to ${row.nodeId} was not relayed, it stays ${row.state}: ${getErrorMessage(error)}`,
      );
      return 'held';
    }
    const updated = await this.transfers.update(row.requestId, {
      state: answer.state,
      error: answer.state === 'failed' ? REFUSED_AT_RELAY : null,
      watched: answer.state === 'failed' || answer.state === 'unknown',
      // Once the answer is back, so at or after the manager's own journal moment: an unknown item's window starts here.
      relayedAt: new Date(this.now()),
    });
    if (updated) await this.auditMove(row, updated, actor, true);
    return answer.state === 'failed' ? 'failed' : 'taken';
  }

  /** Fails an item for a reason of the admin's own, or a refusal of the manager's, and audits it. */
  private async settle(row: FundingTransferRow, update: FundingTransferUpdate, actor: Actor): Promise<void> {
    const updated = await this.transfers.update(row.requestId, update);
    if (updated) await this.auditMove(row, updated, actor, false);
  }

  /**
   * The audit rows of an item that moved: `funding.transfer.sent` when the manager answered for a `queued` one, which
   * it has taken by then, and `funding.transfer.confirmed` or `funding.transfer.failed` when it came to that state,
   * once each: a watched item read again in the same state writes nothing. Each with a log line. `fromManager` is
   * false for the admin's own refusal, which the manager never saw.
   */
  private async auditMove(
    before: FundingTransferRow,
    after: FundingTransferRow,
    actor: Actor,
    fromManager: boolean,
  ): Promise<void> {
    const actions: AuditAction[] = [];
    if (fromManager && before.state === 'queued') actions.push('funding.transfer.sent');
    if (after.state !== before.state && after.state === 'confirmed') actions.push('funding.transfer.confirmed');
    if (after.state !== before.state && after.state === 'failed') actions.push('funding.transfer.failed');
    for (const action of actions) {
      logger.info(
        `[Funding] ${describeActor(actor)}: ${callName(after.kind)} ${after.requestId} of ${formatBaseUnits(
          after.amount,
          after.kind === 'xdai' ? XDAI_DECIMALS : XBZZ_DECIMALS,
        )} ${unit(after.kind)} to ${quoteForLog(after.nodeLabel)} (${after.nodeId}) is ${after.state}${
          after.error ? `: ${after.error}` : ''
        } [${action}]`,
      );
      await recordAudit(this.audit, { actor, action, details: itemDetails(after) });
    }
  }

  private requireManager(): FundingManager {
    if (!this.manager) {
      throw new FundingRefusedError(
        'not_set_up',
        'Funding is not set up: the admin has no MANAGER_API_URL and MANAGER_API_TOKEN.',
      );
    }
    return this.manager;
  }

  private async readInventory(manager: FundingManager): Promise<FundingInventory> {
    try {
      return await manager.inventory();
    } catch (error) {
      logger.warn(`[Funding] could not read the manager's inventory: ${getErrorMessage(error)}`);
      throw new FundingManagerUnavailableError(`${managerProblem(error)} Nothing was changed.`);
    }
  }

  private async readAccount(manager: FundingManager, address: string): Promise<FundingAccountAnswer> {
    let account: FundingAccountAnswer;
    try {
      account = await manager.account(address);
    } catch (error) {
      logger.warn(`[Funding] could not read the brand wallet's account on the manager: ${getErrorMessage(error)}`);
      throw new FundingManagerUnavailableError(`${managerProblem(error)} Nothing was sent.`);
    }
    if (account.chainId !== ADMIN_FUNDING_CHAIN_ID) {
      throw new FundingRefusedError('chain', this.otherChain(account.chainId));
    }
    return account;
  }

  private otherChain(chainId: number): string {
    return `The manager's nodes are on chain ${chainId}, not Gnosis Chain (${ADMIN_FUNDING_CHAIN_ID}), which the admin signs for. Nothing is sent.`;
  }

  /** Each item's node, which must be in the inventory with a wallet, pinned, and answering the pinned address. */
  private targetsOf(
    items: readonly FundingTransferItemRequest[],
    nodes: Map<string, FundingNode>,
    pins: Map<string, FundingPinRow>,
  ): SendTarget[] {
    return items.map((item) => {
      const node = nodes.get(item.nodeId);
      if (!node) {
        throw new FundingRefusedError('node', `The manager has no node ${item.nodeId}, so nothing was sent.`);
      }
      if (node.walletAddress === null) {
        throw new FundingRefusedError(
          'node',
          `${nodeName(node)}: its address could not be read, so it cannot be checked against the pin. Nothing was sent.`,
        );
      }
      const pin = pins.get(node.nodeId);
      if (!pin) {
        throw new FundingRefusedError(
          'node',
          `${nodeName(node)} is not pinned: confirm its wallet before sending to it. Nothing was sent.`,
        );
      }
      if (pin.walletAddress !== node.walletAddress) {
        throw new FundingRefusedError(
          'node',
          `${nodeName(node)} now answers another wallet than the pinned one: check it, and pin it again before sending to it. Nothing was sent.`,
        );
      }
      return { item, node, to: pin.walletAddress };
    });
  }
}

/**
 * Refuses to sign what the manager suggested over the admin's own ceilings: a fee cap over
 * {@link FUNDING_MAX_FEE_PER_GAS_WEI}, a tip over the fee cap, an xDAI transfer's gas limit other than
 * {@link FUNDING_GAS_NATIVE}, or an xBZZ transfer's of 0 or over {@link FUNDING_MAX_GAS_BZZ_TRANSFER}. Only the gas of
 * the kinds the send carries is held to its ceiling.
 */
export function checkCeilings(
  account: FundingAccountAnswer,
  targets: readonly { item: FundingTransferItemRequest }[],
): void {
  const gwei = (wei: bigint) => formatBaseUnits(wei.toString(), 9);
  const refuse = (reason: string) =>
    new FundingRefusedError('fee', `The manager suggested ${reason}, so nothing was signed. Nothing was sent.`);
  const maxFee = BigInt(account.maxFeePerGasWei);
  const tip = BigInt(account.maxPriorityFeePerGasWei);
  if (maxFee > FUNDING_MAX_FEE_PER_GAS_WEI) {
    throw refuse(
      `a fee cap of ${gwei(maxFee)} gwei, over the admin's ceiling of ${gwei(FUNDING_MAX_FEE_PER_GAS_WEI)} gwei`,
    );
  }
  if (tip > maxFee) {
    throw refuse(`a priority fee of ${gwei(tip)} gwei, over its own fee cap of ${gwei(maxFee)} gwei`);
  }
  const kinds = new Set(targets.map(({ item }) => item.kind));
  const gasNative = BigInt(account.gasNative);
  if (kinds.has('xdai') && gasNative !== FUNDING_GAS_NATIVE) {
    throw refuse(`a gas limit of ${gasNative} for an xDAI transfer, which takes exactly ${FUNDING_GAS_NATIVE}`);
  }
  const gasBzz = BigInt(account.gasBzzTransfer);
  if (kinds.has('xbzz') && (gasBzz === 0n || gasBzz > FUNDING_MAX_GAS_BZZ_TRANSFER)) {
    throw refuse(
      `a gas limit of ${gasBzz} for an xBZZ transfer, outside the admin's ceiling of 1 to ${FUNDING_MAX_GAS_BZZ_TRANSFER}`,
    );
  }
}

/**
 * Refuses a send the wallet cannot pay for: the xDAI sent and, for every item, its gas limit at the fee cap must fit
 * the xDAI balance, and the xBZZ sent the xBZZ balance. The sentence names each shortfall.
 */
export function checkBalance(
  account: FundingAccountAnswer,
  targets: readonly { item: FundingTransferItemRequest }[],
): void {
  const maxFee = BigInt(account.maxFeePerGasWei);
  let xdai = 0n;
  let xbzz = 0n;
  for (const { item } of targets) {
    const amount = BigInt(item.amount);
    if (item.kind === 'xdai') {
      xdai += amount + BigInt(account.gasNative) * maxFee;
    } else {
      xbzz += amount;
      xdai += BigInt(account.gasBzzTransfer) * maxFee;
    }
  }
  const shortfalls: string[] = [];
  const xdaiHeld = BigInt(account.xdaiWei);
  const xbzzHeld = BigInt(account.xbzzPlur);
  const read = (value: bigint, decimals: number) => formatBaseUnits(value.toString(), decimals);
  if (xdai > xdaiHeld) {
    shortfalls.push(
      `${read(xdai - xdaiHeld, XDAI_DECIMALS)} xDAI short: it needs ${read(xdai, XDAI_DECIMALS)} xDAI with the fees, and the wallet holds ${read(xdaiHeld, XDAI_DECIMALS)}`,
    );
  }
  if (xbzz > xbzzHeld) {
    shortfalls.push(
      `${read(xbzz - xbzzHeld, XBZZ_DECIMALS)} xBZZ short: it needs ${read(xbzz, XBZZ_DECIMALS)} xBZZ, and the wallet holds ${read(xbzzHeld, XBZZ_DECIMALS)}`,
    );
  }
  if (shortfalls.length > 0) {
    throw new FundingRefusedError(
      'insufficient_funds',
      `The brand wallet cannot pay for this send: ${shortfalls.join('; ')}. Nothing was sent.`,
    );
  }
}

/** The transaction of one item: xDAI straight to the node's wallet, xBZZ as the token's `transfer` to it. */
function transactionFor(
  target: SendTarget,
  account: FundingAccountAnswer,
  bzzToken: string,
  nonce: number,
): BrandWalletTransaction {
  const fees = {
    chainId: ADMIN_FUNDING_CHAIN_ID,
    nonce,
    maxFeePerGas: BigInt(account.maxFeePerGasWei),
    maxPriorityFeePerGas: BigInt(account.maxPriorityFeePerGasWei),
  };
  const amount = BigInt(target.item.amount);
  if (target.item.kind === 'xdai') {
    return { ...fees, to: target.to as Address, value: amount, data: '0x', gas: BigInt(account.gasNative) };
  }
  return {
    ...fees,
    to: bzzToken as Address,
    value: 0n,
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [getAddress(target.to), amount] }),
    gas: BigInt(account.gasBzzTransfer),
  };
}

/**
 * Refuses to sign a contract call over the admin's ceilings: the fee ceilings of a send ({@link checkCeilings}), and
 * for each kind of call the gas the manager suggests for it: an approval and a deposit at most
 * {@link FUNDING_MAX_GAS_BZZ_TRANSFER}, a top-up at most {@link FUNDING_MAX_GAS_POSTAGE_TOPUP}, none of them 0. A
 * manager that suggests no gas for an approval or a top-up relays none, and is refused as well.
 */
export function checkCallCeilings(
  account: FundingAccountAnswer,
  calls: readonly { kind: FundingContractCallKind }[],
): void {
  checkCeilings(account, []);
  const refuse = (reason: string) =>
    new FundingRefusedError('fee', `The manager suggested ${reason}, so nothing was signed. Nothing was sent.`);
  for (const kind of new Set(calls.map((call) => call.kind))) {
    const suggested = callGas(account, kind);
    if (suggested === null) {
      throw new FundingRefusedError(
        'not_set_up',
        'The manager does not relay the brand wallet’s calls of the postage contract: update the manager. Nothing was sent.',
      );
    }
    const ceiling = kind === 'postage_topup' ? FUNDING_MAX_GAS_POSTAGE_TOPUP : FUNDING_MAX_GAS_BZZ_TRANSFER;
    if (suggested === 0n || suggested > ceiling) {
      throw refuse(`a gas limit of ${suggested} for ${callName(kind)}, outside the admin's ceiling of 1 to ${ceiling}`);
    }
  }
}

/**
 * Refuses contract calls the brand wallet cannot pay for: every call's gas limit at the fee cap must fit its xDAI, and
 * the xBZZ the calls move its xBZZ: a top-up's cost, once, since its approval moves nothing, and a deposit's amount.
 */
export function checkCallBalance(
  account: FundingAccountAnswer,
  calls: readonly { kind: FundingContractCallKind; amount: string }[],
): void {
  const maxFee = BigInt(account.maxFeePerGasWei);
  let xdai = 0n;
  let xbzz = 0n;
  for (const call of calls) {
    xdai += (callGas(account, call.kind) ?? 0n) * maxFee;
    if (call.kind !== 'postage_approve') xbzz += BigInt(call.amount);
  }
  const read = (value: bigint, decimals: number) => formatBaseUnits(value.toString(), decimals);
  const shortfalls: string[] = [];
  const xdaiHeld = BigInt(account.xdaiWei);
  const xbzzHeld = BigInt(account.xbzzPlur);
  if (xdai > xdaiHeld) {
    shortfalls.push(
      `${read(xdai - xdaiHeld, XDAI_DECIMALS)} xDAI short: the gas takes up to ${read(xdai, XDAI_DECIMALS)} xDAI, and the wallet holds ${read(xdaiHeld, XDAI_DECIMALS)}`,
    );
  }
  if (xbzz > xbzzHeld) {
    shortfalls.push(
      `${read(xbzz - xbzzHeld, XBZZ_DECIMALS)} xBZZ short: it costs ${read(xbzz, XBZZ_DECIMALS)} xBZZ, and the wallet holds ${read(xbzzHeld, XBZZ_DECIMALS)}`,
    );
  }
  if (shortfalls.length > 0) {
    throw new FundingRefusedError(
      'insufficient_funds',
      `The brand wallet cannot pay for this: ${shortfalls.join('; ')}. Nothing was sent.`,
    );
  }
}

/** The gas limit the manager suggests for a kind of call, or null when it names none. */
function callGas(account: FundingAccountAnswer, kind: FundingContractCallKind): bigint | null {
  switch (kind) {
    case 'postage_approve':
      return account.gasBzzApprove === undefined ? null : BigInt(account.gasBzzApprove);
    case 'postage_topup':
      return account.gasPostageTopUp === undefined ? null : BigInt(account.gasPostageTopUp);
    case 'chequebook_deposit':
      return BigInt(account.gasBzzTransfer);
  }
}

/** The transaction of one contract call. None sends a value. */
function callTransaction(
  call: PlannedCall,
  account: FundingAccountAnswer,
  bzzToken: string,
  nonce: number,
): BrandWalletTransaction {
  const fees = {
    chainId: ADMIN_FUNDING_CHAIN_ID,
    nonce,
    maxFeePerGas: BigInt(account.maxFeePerGasWei),
    maxPriorityFeePerGas: BigInt(account.maxPriorityFeePerGasWei),
    value: 0n,
    gas: callGas(account, call.kind) ?? 0n,
  };
  const amount = BigInt(call.amount);
  switch (call.kind) {
    case 'postage_approve':
      return {
        ...fees,
        to: getAddress(bzzToken) as Address,
        data: encodeFunctionData({
          abi: erc20Abi,
          functionName: 'approve',
          args: [getAddress(FUNDING_POSTAGE_STAMP), amount],
        }),
      };
    case 'postage_topup':
      return {
        ...fees,
        to: getAddress(FUNDING_POSTAGE_STAMP) as Address,
        data: encodeFunctionData({
          abi: POSTAGE_TOPUP_ABI,
          functionName: 'topUp',
          args: [call.batchId as Hex, BigInt(call.amountPerChunkPlur ?? '0')],
        }),
      };
    case 'chequebook_deposit':
      return {
        ...fees,
        to: getAddress(bzzToken) as Address,
        data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [getAddress(call.to), amount] }),
      };
  }
}

/** The relay request of a journalled row: a transfer to a node's wallet, or the contract call it is. */
function relayRequestOf(row: FundingTransferRow): FundingRelayRequest {
  const base = { requestId: row.requestId, rawTransaction: row.rawTransaction };
  switch (row.kind) {
    case 'xdai':
    case 'xbzz':
      return { ...base, nodeId: row.nodeId, kind: row.kind, to: row.toAddress, amount: row.amount };
    case 'postage_approve':
      return {
        ...base,
        kind: 'postage_approve',
        batchId: row.batchId ?? '',
        amountPerChunkPlur: row.amountPerChunkPlur ?? '',
        amount: row.amount,
      };
    case 'postage_topup':
      return {
        ...base,
        kind: 'postage_topup',
        batchId: row.batchId ?? '',
        amountPerChunkPlur: row.amountPerChunkPlur ?? '',
      };
    case 'chequebook_deposit':
      return { ...base, kind: 'chequebook_deposit', to: row.toAddress, amount: row.amount };
  }
}
