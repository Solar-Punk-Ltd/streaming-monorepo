import {
  type ArchiveBatchDesignation,
  BEE_GATEWAY_SERVICE,
  BEE_UPLOADER_SERVICE,
  BLOCK_TIME_SECONDS,
  type ChequebookBalance,
  fullestBucketFillRatio,
  getErrorMessage,
  isStampFull,
  LIGHT_NODE_MODE,
  MIN_STAMP_DEPTH,
  MINIMUM_STAMP_VALIDITY_SECONDS,
  gatewayNodeMode,
  isStageKind,
  ownsBeeNode,
  parseBeePublishers,
  rungOrder,
  stampHealthFrom,
  type StampLike,
  type StampState,
  suggestedRungDepth,
} from '@streaming-infra-manager/common';
import {
  ARCHIVE_BATCH_LABEL_MAX_LENGTH,
  FUNDING_CATALOGUE_PURCHASE_MIN_DEPTH,
  FUNDING_PURCHASE_MAX_DEPTH,
  FUNDING_PURCHASE_MIN_DEPTH,
  type FundingAddedBatch,
  type FundingAddedChequebook,
  type FundingArchiveBatch,
  type FundingBatch,
  type FundingChequebook,
  type FundingInventory,
  type FundingNode,
  type FundingNodeRole,
  type FundingPostage,
  type FundingReplacement,
  fundingInventorySchema,
  fundingNodeChainCurrent,
} from '@streaming-monorepo/contracts';

import type { Profile } from '../../types/index.js';
import type { BeeChainState, BeeChequebookAddress, BeeStamp, BeeWallet } from '../BeeClient.js';
import { tokenAddressForChain } from '../chequebook/transactionIdentity.js';
import { BeeHttpError } from '../errors/BeeHttpError.js';
import { Logger } from '../Logger.js';
import { readFailureFrom } from '../nodeReadFailure.js';
import type { ArchiveBatchReader } from '../stages/archiveBatchPorts.js';
import { archiveBatchWritable } from '../stages/ArchiveBatchService.js';
import { type CatalogueDesignationRow, isDesignated } from '../stages/CatalogueDesignationRepository.js';

const logger = Logger.getInstance();

/**
 * The chain the funding API answers for: Gnosis Chain, the chain the stack's Bee nodes run on, whose BZZ token's
 * address is the one the manager's chequebook checks already pin (`tokenAddressForChain` in
 * `chequebook/transactionIdentity.ts`). A node that reports another chain is answered with no wallet, so nothing is
 * sent to it for this chain.
 */
export const FUNDING_CHAIN_ID = 100;
export const FUNDING_BZZ_TOKEN = tokenAddressForChain(FUNDING_CHAIN_ID) as string;

/** Gnosis Chain's block time in seconds, five, as the manager's own stamp arithmetic counts it (`stampCost.ts`). */
export const FUNDING_BLOCK_SECONDS = Number(BLOCK_TIME_SECONDS);

/**
 * The postage contract's floor, the least life a batch may be bought or left with, in blocks: a day of them, 17280,
 * from the day the manager's own stamp checks hold a batch to (`MINIMUM_STAMP_VALIDITY_SECONDS`).
 */
export const FUNDING_MINIMUM_VALIDITY_BLOCKS = Number(MINIMUM_STAMP_VALIDITY_SECONDS / BLOCK_TIME_SECONDS);

/** What one wallet read came to, with no node address in it. */
type WalletReading =
  | { ok: true; walletAddress: string; xdaiWei: string; xbzzPlur: string }
  | { ok: false; readError: string };

/**
 * What a node is offered a new batch as, which decides the replacement the inventory recommends for it: a rung's
 * node, by the rung's name; a single-node stage's own node; or the catalogue node, with the depth its designation
 * recorded.
 */
type ReplacementOffer =
  | { kind: 'rung'; rung: string }
  | { kind: 'stage' }
  | { kind: 'catalogue'; designatedDepth: number | null };

/** One node to read: the inventory's own fields, how to reach it, which never leaves this service, and its batch. */
interface PlannedNode {
  nodeId: string;
  label: string;
  role: FundingNodeRole;
  apiUrl: () => Promise<string>;
  /**
   * The batch the manager uses for the node's uploads, 64 hex digits in lower case without `0x`, as the stage records
   * spell one, or null: a gateway's, and a node's with no batch set.
   */
  batchId: string | null;
  /** What a new batch is bought for on this node, or null when none is: a gateway's, or a pool stage's own node's. */
  offer: ReplacementOffer | null;
}

/** The depth and kind of a batch, as a node reported them. */
interface BatchShape {
  depth: number;
  immutable: boolean;
}

/** The most batches whose last shape the inventory keeps, far above what one manager's nodes hold. */
const LAST_SHAPES_KEPT = 500;

function clampDepth(depth: number, least: number): number {
  return Math.min(FUNDING_PURCHASE_MAX_DEPTH, Math.max(least, depth));
}

/**
 * What the inventory recommends for a batch bought in place of a node's own, `replacement` in the contract: the depth
 * and kind of the batch the node pays with now, as the node reports them, or as the inventory last read them while the
 * manager runs, once the node holds that batch no more; for a node with neither, the depth the manager's own Buy form
 * suggests, a rung's by its place in the ladder (`suggestedRungDepth`) and 17 otherwise, mutable as that form starts.
 * The catalogue node's is immutable, at the depth its designation recorded when nothing better is known, and never
 * under {@link FUNDING_CATALOGUE_PURCHASE_MIN_DEPTH}. Null for a node offered none.
 */
function replacementOf(offer: ReplacementOffer | null, shape: BatchShape | null): FundingReplacement | null {
  if (offer === null) return null;
  if (offer.kind === 'catalogue') {
    const depth = shape?.depth ?? offer.designatedDepth ?? FUNDING_CATALOGUE_PURCHASE_MIN_DEPTH;
    return { depth: clampDepth(depth, FUNDING_CATALOGUE_PURCHASE_MIN_DEPTH), immutable: true };
  }
  if (shape) return { depth: clampDepth(shape.depth, FUNDING_PURCHASE_MIN_DEPTH), immutable: shape.immutable };
  const suggested = offer.kind === 'rung' ? suggestedRungDepth(offer.rung) : MIN_STAMP_DEPTH;
  return { depth: clampDepth(suggested, FUNDING_PURCHASE_MIN_DEPTH), immutable: false };
}

/** A node as the inventory answers it, and the price of postage its chain state names, kept where its wallet reads. */
interface NodeAnswer {
  node: FundingNode;
  /** PLUR per chunk per block, or null when the node's wallet or its chain state could not be read. */
  price: string | null;
}

/** What one read of a node's `/chainstate` says: the price it names, and how far its view is behind the tip. */
interface ChainReading {
  price: string | null;
  lagBlocks: number | null;
}

const UNREAD_CHAIN: ChainReading = { price: null, lagBlocks: null };

/**
 * One of a chequebook's two reads: what it read, the node saying it has no chequebook, or why it could not be read, in
 * a sentence with no address in it.
 */
type ChequebookPart<T> = { kind: 'read'; value: T } | { kind: 'none' } | { kind: 'unread'; readError: string };

/** A chequebook's balances as the contract takes them, PLUR as decimal strings. */
interface ChequebookBalances {
  availablePlur: string;
  totalPlur: string;
}

/** The reads of one inventory, each made once however many stages name the node: by its address, and its batch. */
interface Reads {
  wallets: Map<string, Promise<WalletReading>>;
  batches: Map<string, Promise<FundingBatch>>;
  chains: Map<string, Promise<ChainReading>>;
  /** The node's chequebook, null when it has none, both of its reads made once for an address. */
  chequebooks: Map<string, Promise<FundingChequebook | null>>;
}

export interface FundingInventoryDeps {
  profiles: { list(): Promise<Profile[]> };
  /** The catalogue designation, whose deployment and batch in force are the catalogue node and its batch. */
  catalogue: { read(): Promise<CatalogueDesignationRow> };
  /** The archive batches, each with the deployment whose node holds it, in the order they were designated. */
  archiveBatches: ArchiveBatchReader;
  /** The Bee API of a deployment's own `bee-uploader`, as the manager reaches it, `beeApiUrlFor`. */
  uploaderApiUrl(profile: Profile): string;
  /** The Bee API of a deployment's `bee-gateway`, from the port its next deploy gives it. */
  gatewayApiUrl(profile: Profile): Promise<string>;
  /** `GET /wallet` on the Bee API at this address, `BeeClient.getWallet()`. */
  wallet(apiUrl: string): Promise<BeeWallet>;
  /** `GET /stamps/{id}` on the Bee API at this address, for a batch id without `0x`, `BeeClient.getStamp()`. */
  stamp(apiUrl: string, batchId: string): Promise<BeeStamp>;
  /** `GET /chainstate` on the Bee API at this address, `BeeClient.getChainState()`. */
  chainState(apiUrl: string): Promise<BeeChainState>;
  /** `GET /chequebook/address` on the Bee API at this address, `BeeClient.getChequebookAddress()`. */
  chequebookAddress(apiUrl: string): Promise<BeeChequebookAddress>;
  /** `GET /chequebook/balance` on the Bee API at this address, `BeeClient.getChequebookBalance()`. */
  chequebookBalance(apiUrl: string): Promise<ChequebookBalance>;
  /**
   * The batches and chequebooks added by hand, each read from the chain, `FundingAddedService`. Without it the
   * inventory lists none.
   */
  added?: {
    batches(): Promise<FundingAddedBatch[]>;
    chequebooks(): Promise<FundingAddedChequebook[]>;
  };
  now?: () => Date;
}

/** A batch id as a stamp id records it, without `0x` and in lower case, as the stage records compare them. */
function batchIdOf(stampId: string): string {
  return stampId.replace(/^0x/i, '').toLowerCase();
}

const BATCH_ID = /^[0-9a-f]{64}$/;

/**
 * A recorded batch id as the inventory reads batches by, or null when none is recorded. The profile and designation
 * schemas take only batch ids, so one that is not is read as none rather than answered.
 */
function recordedBatchId(stampId: string | null | undefined): string | null {
  const recorded = stampId?.trim();
  if (!recorded) return null;
  const id = batchIdOf(recorded);
  return BATCH_ID.test(id) ? id : null;
}

const DIGITS = /^\d+$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** Why a wallet read failed, in a sentence with no address in it. */
function readErrorOf(error: unknown): string {
  switch (readFailureFrom(error, 0).reason) {
    case 'timeout':
      return 'The node did not answer in time.';
    case 'refused':
      return 'The node refused to say what its wallet holds.';
    case 'malformed':
      return 'The node answered something that is not a wallet.';
    default:
      return 'The node could not be reached.';
  }
}

/**
 * Why a node's address could not be worked out here, before it was asked anything: for a gateway, the port its next
 * deploy gives it, which `nextEnvFor` refuses while the deployment's stack version is not ready to deploy from.
 */
function addressErrorOf(role: FundingNodeRole): string {
  return role === 'gateway'
    ? 'The gateway’s address could not be worked out on this manager.'
    : 'The node’s address could not be worked out on this manager.';
}

/** A node's `/wallet` answer as the inventory takes it, or why it does not. */
function readingOf(wallet: BeeWallet): WalletReading {
  if (wallet.chainID !== undefined && wallet.chainID !== FUNDING_CHAIN_ID) {
    return { ok: false, readError: `The node runs on chain ${wallet.chainID}, not Gnosis Chain.` };
  }
  if (!wallet.walletAddress || !ADDRESS.test(wallet.walletAddress)) {
    return { ok: false, readError: 'The node reported no wallet address.' };
  }
  if (!DIGITS.test(wallet.nativeTokenBalance ?? '') || !DIGITS.test(wallet.bzzBalance ?? '')) {
    return { ok: false, readError: 'The node reported balances that are not whole numbers.' };
  }
  return {
    ok: true,
    walletAddress: wallet.walletAddress.toLowerCase(),
    // Bee prints a balance with no leading zeros, but nothing else may reach the contract's pattern.
    xdaiWei: BigInt(wallet.nativeTokenBalance).toString(),
    xbzzPlur: BigInt(wallet.bzzBalance).toString(),
  };
}

const NOT_A_BATCH = 'The node answered something that is not this batch.';
const BATCH_NOT_HELD = 'The node does not hold this batch: it expired and was dropped, or it is another node’s.';
const BATCH_GONE = 'The batch is gone from the chain: it expired.';

/** Whether a failed batch read is the node's answer that it does not hold the batch, which Bee gives as 404. */
export function saysNotHeld(error: unknown): boolean {
  return error instanceof BeeHttpError && error.status === 404;
}

/** Why a batch read failed, in a sentence with no address in it. */
function batchReadErrorOf(error: unknown): string {
  // Bee answers 404 for a batch it does not own, which is an answer and not a failure to answer.
  if (saysNotHeld(error)) return BATCH_NOT_HELD;
  switch (readFailureFrom(error, 0).reason) {
    case 'timeout':
      return 'The node did not answer in time.';
    case 'refused':
      return 'The node refused to say how this batch stands.';
    case 'malformed':
      return NOT_A_BATCH;
    default:
      return 'The node could not be reached.';
  }
}

/**
 * A batch the node could not be read about: its id, no reading, and why in a sentence. Its verdict is `gone` when the
 * node answered that it holds the batch no more, and `unknown` when it did not answer about it.
 */
function unreadBatch(batchId: string, readError: string, state: StampState = 'unknown'): FundingBatch {
  return {
    batchId: `0x${batchId}`,
    depth: null,
    immutable: null,
    usable: null,
    ttlSeconds: null,
    fillRatio: null,
    readError,
    state,
  };
}

const HOLDER_GONE = 'The deployment whose node held this archive batch was removed, so no node can top it up.';

/**
 * How the inventory names the holder of an archive batch whose deployment was removed: by the name its row keeps for
 * that deployment, under an id no node of this manager has, so a stamp operation naming it finds no node.
 */
function removedHolderOf(designation: ArchiveBatchDesignation): { nodeId: string; nodeLabel: string } {
  const name = designation.profileName.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 180);
  return { nodeId: `${name}:${BEE_UPLOADER_SERVICE}`, nodeLabel: designation.profileName };
}

/**
 * An archive batch's reading as the state the catalogue stamp record names it by, so the inventory and the record
 * decide `writable` with the one rule, `archiveBatchWritable`: an unread batch is `unknown`, one with no time left
 * `expired`, one the node does not call usable `pending`, and a usable one `full` or `active` by its fullest bucket.
 */
export function archiveReadingState(batch: FundingBatch): StampState {
  if (batch.readError !== null) return 'unknown';
  if (batch.ttlSeconds === 0) return 'expired';
  if (batch.usable !== true) return 'pending';
  return isStampFull(batch.fillRatio, batch.immutable) ? 'full' : 'active';
}

/**
 * The deployment whose own Bee node holds an archive batch: the one its designation names, while it is still here and
 * still runs a Bee node of its own. A batch stays with the node that bought it, which is the catalogue node while the
 * batch is writable and a former catalogue node once another is designated.
 */
function holderOf(designation: ArchiveBatchDesignation, profiles: readonly Profile[]): Profile | null {
  return profiles.find((profile) => profile.name === designation.profileName && ownsBeeNode(profile)) ?? null;
}

/**
 * An archive batch's label as the contract takes one, or none: a label the contract would refuse is answered as none
 * rather than refusing the whole inventory over one batch.
 */
function archiveLabelOf(label: string | null): string | null {
  return label !== null && label.length >= 1 && label.length <= ARCHIVE_BATCH_LABEL_MAX_LENGTH ? label : null;
}

/** The deepest a batch can be: the postage contract keeps a batch's depth in a byte. */
const MAX_DEPTH = 255;

function isDepth(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_DEPTH;
}

/**
 * A node's `GET /stamps/{id}` answer as the inventory takes it, or the batch unread and why. The fill is the fullest
 * bucket's, worked out as the postage page works it out (`fullestBucketFillRatio`), and the verdict is the one the
 * manager's own pages give the batch (`stampHealthFrom`). The batch id is 64 hex digits without `0x`.
 */
export function batchFrom(batchId: string, stamp: BeeStamp): FundingBatch {
  const answered: Partial<Record<keyof BeeStamp, unknown>> = typeof stamp === 'object' && stamp !== null ? stamp : {};
  if (typeof answered.batchID !== 'string' || batchIdOf(answered.batchID) !== batchId) {
    return unreadBatch(batchId, NOT_A_BATCH);
  }
  if (answered.exists === false) return unreadBatch(batchId, BATCH_GONE, 'gone');
  const { depth, usable, immutableFlag, batchTTL } = answered;
  if (!isDepth(depth) || typeof usable !== 'boolean' || typeof immutableFlag !== 'boolean') {
    return unreadBatch(batchId, NOT_A_BATCH);
  }
  const fillRatio = fullestBucketFillRatio(stamp);
  // The id the node answered with, in the spelling the verdict compares, which matched this batch above.
  const { state } = stampHealthFrom(batchId, [{ ...stamp, batchID: batchId } as StampLike]);
  return {
    batchId: `0x${batchId}`,
    depth,
    immutable: immutableFlag,
    usable,
    // Bee answers a negative time left when it cannot work one out, which is not expired.
    ttlSeconds: typeof batchTTL === 'number' && Number.isSafeInteger(batchTTL) && batchTTL >= 0 ? batchTTL : null,
    // A fullest bucket holding more than a bucket holds contradicts the depths, so it is read as not known.
    fillRatio: fillRatio !== null && fillRatio <= 1 ? fillRatio : null,
    readError: null,
    state,
  };
}

/** Base units as the contract takes them: decimal digits, 78 at most, the most a 256-bit number has. */
const PRICE_DIGITS = /^\d{1,78}$/;

/**
 * The price a node's `/chainstate` names, PLUR per chunk per block, or null when it names none above nothing. Bee
 * writes it as a decimal string; a whole number is taken as well.
 */
function priceFrom(state: BeeChainState): string | null {
  const price: unknown = (state as { currentPrice?: unknown } | null)?.currentPrice;
  let value: bigint | null = null;
  if (typeof price === 'string' && PRICE_DIGITS.test(price)) value = BigInt(price);
  if (typeof price === 'number' && Number.isSafeInteger(price)) value = BigInt(price);
  return value !== null && value > 0n ? value.toString() : null;
}

/**
 * How many blocks a node's view of the chain is behind the tip: its `/chainstate`'s `chainTip` less its `block`, taken
 * as the node's readiness read takes the two (`beeNodeObservation.ts`), whole numbers with the block not past the tip.
 * Null for anything else.
 */
function chainLagFrom(state: BeeChainState): number | null {
  const { block, chainTip } = (state ?? {}) as { block?: unknown; chainTip?: unknown };
  return typeof block === 'number' &&
    typeof chainTip === 'number' &&
    Number.isSafeInteger(block) &&
    Number.isSafeInteger(chainTip) &&
    block >= 0 &&
    chainTip >= block
    ? chainTip - block
    : null;
}

/** What one `/chainstate` answer says, the price it names and how far the node is behind the tip. */
function chainReadingFrom(state: BeeChainState): ChainReading {
  return { price: priceFrom(state), lagBlocks: chainLagFrom(state) };
}

/** What postage costs at this price on Gnosis Chain, or null for no price. */
function postageOf(price: string | null): FundingPostage | null {
  if (price === null) return null;
  return {
    pricePerChunkPerBlockPlur: price,
    blockSeconds: FUNDING_BLOCK_SECONDS,
    minimumValidityBlocks: FUNDING_MINIMUM_VALIDITY_BLOCKS,
  };
}

const NOT_A_CHEQUEBOOK = 'The node answered something that is not a chequebook.';

/** The address Bee answers for the chequebook it keeps in place of one while SWAP is off, which is on no chain. */
const NO_CHEQUEBOOK_ADDRESS = '0x0000000000000000000000000000000000000000';

/** A chequebook the node could not be read about: no reading, and why in a sentence. */
function unreadChequebook(readError: string): FundingChequebook {
  return { address: null, availablePlur: null, totalPlur: null, readError };
}

/**
 * Whether a refused read is the node saying it has no chequebook, in Bee 2.x's words: 403 "Chequebook is disabled" on
 * either read while its chequebook is off (`--chequebook-enable=false`), and 405 "chain disabled" on the balance while
 * SWAP is off, as on any ultra-light node, when the chequebook Bee keeps in place of one is on no chain. Any other
 * refusal is a refusal to say.
 */
function saysNoChequebook(error: unknown): boolean {
  if (!(error instanceof BeeHttpError)) return false;
  if (error.status === 403) return /chequebook is disabled/i.test(error.message);
  return error.status === 405 && /chain disabled/i.test(error.message);
}

/** Why a chequebook read failed, in a sentence with no address in it. */
function chequebookReadErrorOf(error: unknown): string {
  switch (readFailureFrom(error, 0).reason) {
    case 'timeout':
      return 'The node did not answer in time.';
    case 'refused':
      return 'The node refused to say how its chequebook stands.';
    case 'malformed':
      return NOT_A_CHEQUEBOOK;
    default:
      return 'The node could not be reached.';
  }
}

/**
 * A node's `GET /chequebook/address` answer as the inventory takes it. An answer that names no address, or the zero
 * address, which Bee answers while SWAP is off, says the node has no chequebook.
 */
function chequebookAddressFrom(answer: unknown): ChequebookPart<string> {
  if (typeof answer !== 'object' || answer === null) return { kind: 'unread', readError: NOT_A_CHEQUEBOOK };
  const { chequebookAddress: named } = answer as Partial<Record<keyof BeeChequebookAddress, unknown>>;
  if (named === undefined || named === null || named === '') return { kind: 'none' };
  if (typeof named !== 'string' || !ADDRESS.test(named)) return { kind: 'unread', readError: NOT_A_CHEQUEBOOK };
  const address = named.toLowerCase();
  return address === NO_CHEQUEBOOK_ADDRESS ? { kind: 'none' } : { kind: 'read', value: address };
}

/** A balance as the contract takes one: decimal digits, no more than a 256-bit number has. */
const BALANCE_DIGITS = /^\d{1,78}$/;

function isBalance(value: unknown): value is string {
  return typeof value === 'string' && BALANCE_DIGITS.test(value);
}

/**
 * A node's `GET /chequebook/balance` answer as the inventory takes it: two whole numbers, the available balance no
 * more than the total, which also holds the cheques the node wrote that its peers have not cashed yet.
 */
function chequebookBalanceFrom(answer: unknown): ChequebookPart<ChequebookBalances> {
  const answered: Partial<Record<keyof ChequebookBalance, unknown>> =
    typeof answer === 'object' && answer !== null ? answer : {};
  const { availableBalance, totalBalance } = answered;
  if (!isBalance(availableBalance) || !isBalance(totalBalance) || BigInt(availableBalance) > BigInt(totalBalance)) {
    return { kind: 'unread', readError: NOT_A_CHEQUEBOOK };
  }
  // Bee prints a balance with no leading zeros, but nothing else may reach the contract's pattern.
  return {
    kind: 'read',
    value: { availablePlur: BigInt(availableBalance).toString(), totalPlur: BigInt(totalBalance).toString() },
  };
}

/** One of a chequebook's reads, as `from` takes its answer, or what its failure says. Never throws. */
async function chequebookPart<T>(
  read: () => Promise<unknown>,
  from: (answer: unknown) => ChequebookPart<T>,
): Promise<ChequebookPart<T>> {
  let answer: unknown;
  try {
    answer = await read();
  } catch (err) {
    return saysNoChequebook(err) ? { kind: 'none' } : { kind: 'unread', readError: chequebookReadErrorOf(err) };
  }
  return from(answer);
}

/**
 * The chequebook a node's two answers make, or null when it has none. The node's word that it has none stands when
 * its other read failed, but not against a chequebook its other read found, since the two cannot both be so. A
 * chequebook is answered whole or not at all: the first read that failed says why.
 */
function chequebookFrom(
  address: ChequebookPart<string>,
  balance: ChequebookPart<ChequebookBalances>,
): FundingChequebook | null {
  if (address.kind === 'none' || balance.kind === 'none') {
    return address.kind === 'read' || balance.kind === 'read' ? unreadChequebook(NOT_A_CHEQUEBOOK) : null;
  }
  if (address.kind === 'unread') return unreadChequebook(address.readError);
  if (balance.kind === 'unread') return unreadChequebook(balance.readError);
  return { address: address.value, ...balance.value, readError: null };
}

/**
 * `GET /api/admin-funding/inventory`: every stage's nodes and the brand's catalogue node, each with its wallet, its
 * batch and its chequebook as the node reports them now, or the reason they could not be read, and what postage costs
 * now.
 *
 * A stage is a deployment that runs a stream uploader. Its nodes are its own `bee-uploader`, its `bee-gateway` when
 * that runs light (an ultra-light gateway is on no chain and has no wallet), and the rungs of its ABR pool, lowest
 * first, each the deployment of this manager that stamps with that rung's batch, as the stage records find them. A
 * rung whose node this manager does not run is left out, since nothing could be sent to it through this manager.
 *
 * Each node's batch is the one the manager uses for its uploads: the stage's own batch (`stamp_id`) for the stage's
 * own node, the rung's batch for a rung, and the designated batch for the catalogue node, never the one a pending
 * move left. A gateway has none. The batch is read from the node's `GET /stamps/{id}`, and the price of postage from
 * the `/chainstate` of the first node listed whose wallet reads on Gnosis Chain and whose view of the chain is current
 * (`fundingNodeChainCurrent`), or of the first such node at all while none is current, since the price is the chain's.
 * The same `/chainstate` gives each node's `chainLagBlocks`, how many blocks its view is behind the tip, null when it
 * could not be read.
 *
 * The inventory also lists the brand's archive batches at its top, in the order they were designated and whether or
 * not a catalogue node is designated, each read with the same `GET /stamps/{id}` from the node that holds it and named
 * with that node's id and its deployment's name: the catalogue node for a batch bought through the funding API, and a
 * former catalogue node for one left there. `writable` is true only for a usable, unexpired batch on the designated
 * catalogue node. A batch whose deployment was removed is answered unread, with the reason, under the name its row
 * keeps for that deployment.
 *
 * Each node's chequebook, which pays its peers for bandwidth, is read with its wallet from its
 * `GET /chequebook/address` and `GET /chequebook/balance`, for every node listed, a gateway and the catalogue node
 * among them. It is null when the node says it has none, in Bee 2.x's words (`saysNoChequebook`), or names no address
 * or the zero address for it, as Bee does while SWAP is off. It is answered whole or not at all: an address, and two
 * balances that are whole numbers, the available one no more than the total. Otherwise every reading is null and a
 * sentence says why.
 *
 * Every batch carries `state`, the verdict the manager's own pages give it (`stampHealthFrom`): `gone` for one its
 * node answered it holds no more, and `unknown` for one the node did not answer about. Every node carries
 * `replacement`, what a batch bought in place of its own is recommended to be ({@link replacementOf}): for a rung's
 * node, a single-node stage's own node and the catalogue node. It is null for a gateway, and for the own node of a
 * stage that publishes through a pool, whose batch pays for nothing; a batch purchase for a rung names one of the
 * nodes offered one.
 *
 * A node is named by an opaque id, `<instance_id>:<service>`, and a label. Its Bee API address, its host, the chain
 * endpoint it reads and any key stay inside this service, and every answer passes the contract's schema before it
 * leaves, so a field nobody meant to send is dropped there as well.
 */
export class FundingInventoryService {
  private readonly now: () => Date;
  /**
   * The depth and kind of each batch as last read while the manager runs, by its id, which a node's `replacement`
   * falls back on once the node holds that batch no more. Lost with the process; the oldest goes first past
   * {@link LAST_SHAPES_KEPT}.
   */
  private readonly lastShapes = new Map<string, BatchShape>();

  constructor(private readonly deps: FundingInventoryDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  async inventory(): Promise<FundingInventory> {
    const observedAt = this.now().toISOString();
    const profiles = (await this.deps.profiles.list()).filter((profile) => profile.status !== 'REMOVING');
    const reads: Reads = { wallets: new Map(), batches: new Map(), chains: new Map(), chequebooks: new Map() };
    const read = (planned: PlannedNode) => this.nodeOf(planned, reads);

    const stages = await Promise.all(
      profiles
        .filter((profile) => isStageKind(profile.kind))
        .map(async (stage) => ({ stage, answers: await Promise.all(this.nodesOf(stage, profiles).map(read)) })),
    );
    const designation = await this.deps.catalogue.read();
    const catalogueNode = this.catalogueNodeOf(designation, profiles);
    const added = this.deps.added;
    const [catalogue, archiveBatches, addedBatches, addedChequebooks] = await Promise.all([
      catalogueNode ? read(catalogueNode) : null,
      this.archiveBatchesOf(isDesignated(designation) ? designation.profileName : null, profiles, reads),
      added ? added.batches() : undefined,
      added ? added.chequebooks() : undefined,
    ]);
    const listed = [...stages.flatMap(({ answers }) => answers), ...(catalogue ? [catalogue] : [])];
    // The price of a node whose view of the chain is current, and of the first that names one when none is.
    const priced = listed.filter((answer) => answer.price !== null);
    const price = (priced.find((answer) => fundingNodeChainCurrent(answer.node) === true) ?? priced[0])?.price ?? null;

    const answer: FundingInventory = {
      observedAt,
      chain: { chainId: FUNDING_CHAIN_ID, bzzToken: FUNDING_BZZ_TOKEN, postage: postageOf(price) },
      stages: stages.map(({ stage, answers }) => ({
        stageId: stage.instance_id,
        name: stage.name,
        nodes: answers.map(({ node }) => node),
      })),
      catalogue: catalogue?.node ?? null,
      archiveBatches,
      ...(addedBatches ? { addedBatches } : {}),
      ...(addedChequebooks ? { addedChequebooks } : {}),
    };
    return fundingInventorySchema.parse(answer);
  }

  /**
   * The node that holds an archive batch, by the batch's id as the inventory answers it: the own Bee node of the
   * deployment the batch stays with, its wallet read now as the inventory reads one, with no batch. A stamp operation
   * names an archive batch with this node, which carries it out and pays for it from its wallet; for a former catalogue
   * node, which the inventory lists nowhere else, this is how its wallet is read. Null when no archive batch has this
   * id, or its deployment is gone.
   */
  async archiveBatchHolder(batchId: string): Promise<FundingNode | null> {
    const wanted = batchIdOf(batchId);
    const designation = (await this.deps.archiveBatches.list()).find((each) => batchIdOf(each.batchId) === wanted);
    if (!designation) return null;
    const profiles = (await this.deps.profiles.list()).filter((profile) => profile.status !== 'REMOVING');
    const holder = holderOf(designation, profiles);
    if (!holder) return null;
    const planned = this.ownNodeOf(holder, null);
    const reads: Reads = { wallets: new Map(), batches: new Map(), chains: new Map(), chequebooks: new Map() };
    const { nodeId, label, role } = planned;
    let reading: WalletReading;
    try {
      reading = await this.walletOf(planned, await planned.apiUrl(), reads);
    } catch (err) {
      logger.debug(`[Funding] could not work out the address of ${planned.label}: ${getErrorMessage(err)}`);
      reading = { ok: false, readError: addressErrorOf(role) };
    }
    if (!reading.ok) {
      const { readError } = reading;
      return { nodeId, label, role, walletAddress: null, xdaiWei: null, xbzzPlur: null, readError, batch: null };
    }
    return { nodeId, label, role, ...pick(reading), readError: null, batch: null };
  }

  /** A stage's nodes, before any is read. */
  private nodesOf(stage: Profile, profiles: readonly Profile[]): PlannedNode[] {
    const nodes: PlannedNode[] = [];
    if (ownsBeeNode(stage)) {
      nodes.push({
        nodeId: `${stage.instance_id}:${BEE_UPLOADER_SERVICE}`,
        label: `${stage.name} Bee node`,
        role: 'uploader',
        apiUrl: async () => this.deps.uploaderApiUrl(stage),
        batchId: recordedBatchId(stage.stamp_id),
        // A stage with a pool string publishes through the pool, so its own batch pays for nothing.
        offer: stage.bee_publishers?.trim() ? null : { kind: 'stage' },
      });
    }
    if (gatewayNodeMode(stage) === LIGHT_NODE_MODE) {
      nodes.push({
        nodeId: `${stage.instance_id}:${BEE_GATEWAY_SERVICE}`,
        label: `${stage.name} gateway`,
        role: 'gateway',
        apiUrl: () => this.deps.gatewayApiUrl(stage),
        batchId: null,
        offer: null,
      });
    }
    const entries = stage.bee_publishers ? (parseBeePublishers(stage.bee_publishers) ?? []) : [];
    const stamping = profiles.filter((candidate) => ownsBeeNode(candidate) && candidate.stamp_id);
    for (const entry of [...entries].sort((a, b) => rungOrder(a.rung) - rungOrder(b.rung))) {
      const node = stamping.find((candidate) => batchIdOf(candidate.stamp_id ?? '') === entry.batchId.toLowerCase());
      if (!node) continue;
      nodes.push({
        nodeId: `${node.instance_id}:${BEE_UPLOADER_SERVICE}`,
        label: `${stage.name} ${entry.rung} rung, ${node.name}`,
        role: 'rung',
        apiUrl: async () => this.deps.uploaderApiUrl(node),
        // The pool string's batch, which is the rung's own, since that is how its node was found.
        batchId: recordedBatchId(entry.batchId),
        offer: { kind: 'rung', rung: entry.rung },
      });
    }
    return nodes;
  }

  /**
   * The catalogue node, when a designation is in force and its deployment is still here, with the designated batch.
   * While a move is pending, the batch the catalogue moved from is the row's `movingFrom` one, which is not read.
   */
  private catalogueNodeOf(row: CatalogueDesignationRow, profiles: readonly Profile[]): PlannedNode | null {
    if (!isDesignated(row)) return null;
    const node = profiles.find((profile) => profile.name === row.profileName);
    if (!node) return null;
    return {
      nodeId: `${node.instance_id}:${BEE_UPLOADER_SERVICE}`,
      label: `${node.name} catalogue node`,
      role: 'uploader',
      apiUrl: async () => this.deps.uploaderApiUrl(node),
      batchId: recordedBatchId(row.batchId),
      offer: { kind: 'catalogue', designatedDepth: row.batchDepth },
    };
  }

  /** A deployment's own Bee node, before it is read, as the node that holds an archive batch. */
  private ownNodeOf(profile: Profile, batchId: string | null): PlannedNode {
    return {
      nodeId: `${profile.instance_id}:${BEE_UPLOADER_SERVICE}`,
      label: `${profile.name} Bee node`,
      role: 'uploader',
      apiUrl: async () => this.deps.uploaderApiUrl(profile),
      batchId,
      offer: null,
    };
  }

  /** The depth and kind of the node's batch, as read now, or as last read; null when neither is known. */
  private shapeOf(batchId: string | null, batch: FundingBatch | null): BatchShape | null {
    if (batch && batch.depth !== null && batch.immutable !== null) {
      return { depth: batch.depth, immutable: batch.immutable };
    }
    return batchId === null ? null : (this.lastShapes.get(batchId) ?? null);
  }

  /** Keeps a batch's depth and kind as read now, for once the node holds it no more. */
  private remember(batchId: string, batch: FundingBatch): void {
    if (batch.depth === null || batch.immutable === null) return;
    this.lastShapes.delete(batchId);
    this.lastShapes.set(batchId, { depth: batch.depth, immutable: batch.immutable });
    if (this.lastShapes.size > LAST_SHAPES_KEPT) {
      const oldest = this.lastShapes.keys().next().value;
      if (oldest !== undefined) this.lastShapes.delete(oldest);
    }
  }

  /**
   * The archive batches, in the order they were designated, each read from the node that holds it and named with that
   * node's id and its deployment's name, with its label and whether the admin can write with it: `writable` only for a
   * usable, unexpired batch whose deployment is the designated catalogue node, `designatedName`, null while none is. A
   * batch whose deployment was removed, or whose node's address could not be worked out, is answered unread with the
   * reason, and is not writable.
   */
  private async archiveBatchesOf(
    designatedName: string | null,
    profiles: readonly Profile[],
    reads: Reads,
  ): Promise<FundingArchiveBatch[]> {
    const designations = await this.deps.archiveBatches.list();
    const answers = await Promise.all(
      designations.map(async (designation): Promise<FundingArchiveBatch | null> => {
        // The table keeps batch ids alone, so a row that is not one is never answered.
        const batchId = recordedBatchId(designation.batchId);
        if (batchId === null) return null;
        const label = archiveLabelOf(designation.label);
        const holder = holderOf(designation, profiles);
        if (!holder) {
          const named = { ...removedHolderOf(designation), label };
          return { ...unreadBatch(batchId, HOLDER_GONE), ...named, writable: false };
        }
        const planned = this.ownNodeOf(holder, batchId);
        const named = { nodeId: planned.nodeId, nodeLabel: holder.name, label };
        let apiUrl: string;
        try {
          apiUrl = await planned.apiUrl();
        } catch (err) {
          logger.debug(`[Funding] could not work out the address of ${planned.label}: ${getErrorMessage(err)}`);
          return { ...unreadBatch(batchId, addressErrorOf(planned.role)), ...named, writable: false };
        }
        const reading = await this.batchOf(planned, batchId, apiUrl, reads);
        const writable = archiveBatchWritable(holder.name, designatedName, archiveReadingState(reading));
        return { ...reading, ...named, writable };
      }),
    );
    return answers.filter((answer): answer is FundingArchiveBatch => answer !== null);
  }

  /**
   * One node with its wallet, its batch, its chain state, the price and how far its view of the chain is behind, and its
   * chequebook, each read once however many stages name it.
   */
  private async nodeOf(planned: PlannedNode, reads: Reads): Promise<NodeAnswer> {
    let apiUrl: string;
    try {
      apiUrl = await planned.apiUrl();
    } catch (err) {
      logger.debug(`[Funding] could not work out the address of ${planned.label}: ${getErrorMessage(err)}`);
      const readError = addressErrorOf(planned.role);
      const batch = planned.batchId === null ? null : unreadBatch(planned.batchId, readError);
      return { node: this.unread(planned, readError, batch, unreadChequebook(readError), null), price: null };
    }
    const [reading, batch, chain, chequebook] = await Promise.all([
      this.walletOf(planned, apiUrl, reads),
      planned.batchId === null ? null : this.batchOf(planned, planned.batchId, apiUrl, reads),
      this.chainOf(planned, apiUrl, reads),
      this.chequebookOf(planned, apiUrl, reads),
    ]);
    const chainLagBlocks = chain.lagBlocks;
    if (!reading.ok) {
      return { node: this.unread(planned, reading.readError, batch, chequebook, chainLagBlocks), price: null };
    }
    const { nodeId, label, role } = planned;
    const replacement = replacementOf(planned.offer, this.shapeOf(planned.batchId, batch));
    return {
      node: { nodeId, label, role, ...pick(reading), readError: null, batch, chequebook, replacement, chainLagBlocks },
      price: chain.price,
    };
  }

  /** The node's wallet, or why it could not be read. Never throws. */
  private async walletOf(planned: PlannedNode, apiUrl: string, reads: Reads): Promise<WalletReading> {
    try {
      let pending = reads.wallets.get(apiUrl);
      if (!pending) {
        pending = this.deps.wallet(apiUrl).then(readingOf, (err: unknown) => {
          logger.debug(`[Funding] could not read the wallet of ${planned.label}: ${readErrorOf(err)}`);
          return { ok: false, readError: readErrorOf(err) } as const;
        });
        reads.wallets.set(apiUrl, pending);
      }
      return await pending;
    } catch (err) {
      return { ok: false, readError: readErrorOf(err) };
    }
  }

  /** The node's batch as it reports it, or unread and why. Never throws. */
  private async batchOf(planned: PlannedNode, batchId: string, apiUrl: string, reads: Reads): Promise<FundingBatch> {
    const key = `${apiUrl} ${batchId}`;
    try {
      let pending = reads.batches.get(key);
      if (!pending) {
        pending = this.deps.stamp(apiUrl, batchId).then(
          (stamp) => {
            const batch = batchFrom(batchId, stamp);
            this.remember(batchId, batch);
            return batch;
          },
          (err: unknown) => {
            logger.debug(`[Funding] could not read batch ${batchId} of ${planned.label}: ${batchReadErrorOf(err)}`);
            return unreadBatch(batchId, batchReadErrorOf(err), saysNotHeld(err) ? 'gone' : 'unknown');
          },
        );
        reads.batches.set(key, pending);
      }
      return await pending;
    } catch (err) {
      return unreadBatch(batchId, batchReadErrorOf(err), saysNotHeld(err) ? 'gone' : 'unknown');
    }
  }

  /**
   * What the node's chain state says, the price and how far its view is behind the tip, each null when it could not be
   * read. Never throws.
   */
  private async chainOf(planned: PlannedNode, apiUrl: string, reads: Reads): Promise<ChainReading> {
    try {
      let pending = reads.chains.get(apiUrl);
      if (!pending) {
        pending = this.deps.chainState(apiUrl).then(chainReadingFrom, (err: unknown) => {
          logger.debug(
            `[Funding] could not read the chain state of ${planned.label}: ${readFailureFrom(err, 0).reason}`,
          );
          return UNREAD_CHAIN;
        });
        reads.chains.set(apiUrl, pending);
      }
      return await pending;
    } catch {
      return UNREAD_CHAIN;
    }
  }

  /** The node's chequebook, null when it says it has none, or unread and why. Never throws. */
  private async chequebookOf(planned: PlannedNode, apiUrl: string, reads: Reads): Promise<FundingChequebook | null> {
    try {
      let pending = reads.chequebooks.get(apiUrl);
      if (!pending) {
        pending = Promise.all([
          chequebookPart(() => this.deps.chequebookAddress(apiUrl), chequebookAddressFrom),
          chequebookPart(() => this.deps.chequebookBalance(apiUrl), chequebookBalanceFrom),
        ]).then(([address, balance]) => {
          const chequebook = chequebookFrom(address, balance);
          if (chequebook?.readError) {
            logger.debug(`[Funding] could not read the chequebook of ${planned.label}: ${chequebook.readError}`);
          }
          return chequebook;
        });
        reads.chequebooks.set(apiUrl, pending);
      }
      return await pending;
    } catch (err) {
      return unreadChequebook(chequebookReadErrorOf(err));
    }
  }

  /**
   * A node answered with no wallet, and why in a sentence, with its batch and its chequebook as they were read, and the
   * replacement recommended for it, which does not hang on its wallet.
   */
  private unread(
    planned: PlannedNode,
    readError: string,
    batch: FundingBatch | null,
    chequebook: FundingChequebook | null,
    chainLagBlocks: number | null,
  ): FundingNode {
    const { nodeId, label, role } = planned;
    const replacement = replacementOf(planned.offer, this.shapeOf(planned.batchId, batch));
    return {
      nodeId,
      label,
      role,
      walletAddress: null,
      xdaiWei: null,
      xbzzPlur: null,
      readError,
      batch,
      chequebook,
      replacement,
      chainLagBlocks,
    };
  }
}

function pick(reading: Extract<WalletReading, { ok: true }>) {
  return { walletAddress: reading.walletAddress, xdaiWei: reading.xdaiWei, xbzzPlur: reading.xbzzPlur };
}
