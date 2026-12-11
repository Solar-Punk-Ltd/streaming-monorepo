import { FUNDING_CHEQUEBOOK_FACTORY, FUNDING_POSTAGE_STAMP } from '@streaming-monorepo/contracts';
import { decodeFunctionResult, encodeFunctionData, type Hex } from 'viem';

import { ChainEvidenceError } from '../errors/ChainEvidenceError.js';

/** Swarm's postage contract on Gnosis Chain, pinned in the funding API's contract: `FUNDING_POSTAGE_STAMP` there. */
export { FUNDING_CHEQUEBOOK_FACTORY, FUNDING_POSTAGE_STAMP };

/**
 * The contract's public getter of its `batches` mapping, which answers the members of a `Batch` in their order
 * (storage-incentives, `src/PostageStamp.sol`, read 2026-10-08).
 */
const POSTAGE_STAMP_ABI = [
  {
    type: 'function',
    name: 'batches',
    stateMutability: 'view',
    inputs: [{ name: 'batchId', type: 'bytes32' }],
    outputs: [
      { name: 'owner', type: 'address' },
      { name: 'depth', type: 'uint8' },
      { name: 'bucketDepth', type: 'uint8' },
      { name: 'immutableFlag', type: 'bool' },
      { name: 'normalisedBalance', type: 'uint256' },
      { name: 'lastUpdatedBlockNumber', type: 'uint256' },
    ],
  },
  {
    type: 'function',
    name: 'remainingBalance',
    stateMutability: 'view',
    inputs: [{ name: '_batchId', type: 'bytes32' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
  { type: 'function', name: 'lastPrice', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'uint64' }] },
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
 * The postage contract's call that tops up a batch, `topUp(batchId, amountPerChunk)` of storage-incentives'
 * `src/PostageStamp.sol` (read 2026-12-09). Anyone may call it, and it takes `amountPerChunk × 2^depth` from the caller
 * with the xBZZ token's `transferFrom`, so the caller approves the contract for that amount first. It reverts for a
 * batch the contract does not hold (`BatchDoesNotExist`), one that has expired (`BatchExpired`), one no deeper than
 * the contract's `minimumBucketDepth` (`BatchTooSmall`), and a top-up that would leave the batch's remaining balance
 * per chunk under `minimumValidityBlocks × lastPrice`, a day of blocks at today's price (`InsufficientBalance`). It is
 * also refused while the contract is paused.
 */
export function postageTopUpData(batchId: string, amountPerChunk: bigint): string {
  return encodeFunctionData({
    abi: POSTAGE_STAMP_ABI,
    functionName: 'topUp',
    args: [batchId as Hex, amountPerChunk],
  }).toLowerCase();
}

/** Swarm's chequebook factory's public `deployedContracts(address)` mapping: true for each chequebook it deployed. */
const CHEQUEBOOK_FACTORY_ABI = [
  {
    type: 'function',
    name: 'deployedContracts',
    stateMutability: 'view',
    inputs: [{ name: '', type: 'address' }],
    outputs: [{ name: '', type: 'bool' }],
  },
] as const;

/** One 32-byte word, the answer of a getter of one value. */
const WORD_ANSWER = /^0x[0-9a-f]{64}$/;

/** The zero address, the owner the contract answers for a batch it does not hold. */
const NO_OWNER = '0x0000000000000000000000000000000000000000';

/** Six 32-byte words, the getter's whole answer. */
const BATCH_ANSWER = /^0x[0-9a-f]{384}$/;

/**
 * A batch as the postage contract holds it. `owner` is the wallet that bought it, or null when the contract holds no
 * such batch: one never bought, or one that expired and was removed. `normalisedBalance` is the balance each chunk
 * has paid in all, counted against the contract's running total of what a chunk has cost: a top-up adds its amount
 * per chunk to it, a dilution lowers it, since the balance left then pays for twice the chunks a step, and nothing
 * else raises it.
 */
export interface PostageBatchRecord {
  owner: string | null;
  depth: number;
  immutable: boolean;
  normalisedBalance: bigint;
}

/** What the funding API reads the postage contract through: `ChainRpc.call` in production. */
export interface PostageContractReader {
  call(to: string, data: string): Promise<string>;
}

/**
 * The postage contract's record of a batch, by its id, `0x` and 64 hex digits. Throws `ChainEvidenceError` for an
 * answer that is not the getter's, and whatever the reader throws when the chain does not answer.
 */
export async function readPostageBatch(chain: PostageContractReader, batchId: string): Promise<PostageBatchRecord> {
  const data = encodeFunctionData({ abi: POSTAGE_STAMP_ABI, functionName: 'batches', args: [batchId as Hex] });
  const answer = (await chain.call(FUNDING_POSTAGE_STAMP, data)).toLowerCase();
  if (!BATCH_ANSWER.test(answer)) throw new ChainEvidenceError();
  let owner: string;
  let depth: number;
  let immutable: boolean;
  let normalisedBalance: bigint;
  try {
    [owner, depth, , immutable, normalisedBalance] = decodeFunctionResult({
      abi: POSTAGE_STAMP_ABI,
      functionName: 'batches',
      data: answer as Hex,
    });
  } catch {
    throw new ChainEvidenceError();
  }
  // A byte in the contract, so a word above one is no answer of the getter's.
  if (!Number.isInteger(depth) || depth < 0 || depth > 255) throw new ChainEvidenceError();
  const holder = owner.toLowerCase();
  return { owner: holder === NO_OWNER ? null : holder, depth, immutable, normalisedBalance };
}

/** A word as a number, or `ChainEvidenceError` for an answer that is not one word. */
function wordOf(answer: string): bigint {
  const word = answer.toLowerCase();
  if (!WORD_ANSWER.test(word)) throw new ChainEvidenceError();
  return BigInt(word);
}

/**
 * What the postage contract says of a batch now: its record, and for a batch it holds, its remaining balance per chunk
 * (`remainingBalance`, 0 once it has expired) and the price of a chunk for a block (`lastPrice`). The remaining
 * balance over the price is the blocks the batch lasts. `remainingPlur` and `pricePlur` are null for a batch the
 * contract does not hold, whose `remainingBalance` reverts.
 */
export interface PostageBatchReading {
  record: PostageBatchRecord;
  remainingPlur: bigint | null;
  pricePlur: bigint | null;
}

export async function readPostageBatchNow(chain: PostageContractReader, batchId: string): Promise<PostageBatchReading> {
  const record = await readPostageBatch(chain, batchId);
  if (record.owner === null) return { record, remainingPlur: null, pricePlur: null };
  const remainingData = encodeFunctionData({
    abi: POSTAGE_STAMP_ABI,
    functionName: 'remainingBalance',
    args: [batchId as Hex],
  });
  const priceData = encodeFunctionData({ abi: POSTAGE_STAMP_ABI, functionName: 'lastPrice' });
  const [remaining, price] = await Promise.all([
    chain.call(FUNDING_POSTAGE_STAMP, remainingData),
    chain.call(FUNDING_POSTAGE_STAMP, priceData),
  ]);
  return { record, remainingPlur: wordOf(remaining), pricePlur: wordOf(price) };
}

/** The seconds a batch lasts at the price now: its remaining balance per chunk over the price, in blocks. */
export function postageTtlSeconds(reading: PostageBatchReading, blockSeconds: number): number | null {
  if (reading.remainingPlur === null || reading.pricePlur === null) return null;
  if (reading.remainingPlur === 0n) return 0;
  if (reading.pricePlur === 0n) return null;
  return Number(reading.remainingPlur / reading.pricePlur) * blockSeconds;
}

/**
 * Whether Swarm's chequebook factory deployed the contract at `address`: its `deployedContracts(address)`. Throws
 * `ChainEvidenceError` for an answer that is not a boolean word, and whatever the reader throws when the chain does
 * not answer.
 */
export async function chequebookFactoryDeployed(chain: PostageContractReader, address: string): Promise<boolean> {
  const data = encodeFunctionData({
    abi: CHEQUEBOOK_FACTORY_ABI,
    functionName: 'deployedContracts',
    args: [address as Hex],
  });
  const word = wordOf(await chain.call(FUNDING_CHEQUEBOOK_FACTORY, data));
  if (word > 1n) throw new ChainEvidenceError();
  return word === 1n;
}
