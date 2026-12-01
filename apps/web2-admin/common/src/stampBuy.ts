/**
 * What buying a stamp checks of the wallet that pays for it, whichever stamp it is: Buy new's batch for a rung or the
 * catalogue, paid by that node, and an archive stamp, paid by the catalogue node. `batchBuyProblem` and
 * `archiveBuyProblem` each check their own choice first, then the wallet here.
 */

import { formatRoundedUnits, XBZZ_DECIMALS } from './funding.js';

/** The decimals a shortfall is said in, rounded up: three, as the funding wizard rounds what it sends. */
export const SHORTFALL_PLACES = 3;

/** Who pays for a stamp and what it is, as the wallet's sentences name them. */
export interface StampBuyWords {
  /** The paying node, as a sentence starts with it: `The node`, `The catalogue node`. */
  payer: string;
  /** What is bought, as "the …'s cost" names it: `batch`, `stamp`. */
  thing: string;
}

/** The paying wallet, each balance in base units, or null when it was not read. */
export interface StampBuyWallet {
  walletXbzzPlur: string | null;
  walletXdaiWei: string | null;
}

/** What the wallet is short of for a cost, in PLUR, or null when it holds the cost or was not read. */
export function walletShortfallPlur(costPlur: string, walletXbzzPlur: string | null): string | null {
  if (walletXbzzPlur === null) return null;
  const missing = BigInt(costPlur) - BigInt(walletXbzzPlur);
  return missing > 0n ? missing.toString() : null;
}

/**
 * Base units rounded up to `places` decimals, still in base units, such as 0.2184 xBZZ to 0.219: never less than the
 * amount, so a node funded with what a shortfall says is not left short by the rounding.
 */
export function roundUpBaseUnits(units: bigint, decimals: number, places: number): bigint {
  if (places >= decimals) return units;
  const step = 10n ** BigInt(decimals - places);
  return ((units + step - 1n) / step) * step;
}

/** A shortfall in PLUR as the sentences say it: in xBZZ, rounded up to {@link SHORTFALL_PLACES} decimals. */
export function shortfallXbzz(shortPlur: string): string {
  const rounded = roundUpBaseUnits(BigInt(shortPlur), XBZZ_DECIMALS, SHORTFALL_PLACES);
  return `${formatRoundedUnits(rounded.toString(), XBZZ_DECIMALS, SHORTFALL_PLACES)} xBZZ`;
}

/** Why the wallet cannot pay for the stamp: its xBZZ is short of the cost, in xBZZ rounded up. */
export function walletShortText(words: StampBuyWords, shortPlur: string): string {
  return `${words.payer}'s wallet is ${shortfallXbzz(shortPlur)} short of the ${words.thing}'s cost. Send it xBZZ on the Balance tab.`;
}

/** Why the wallet cannot pay for the stamp: it holds no xDAI for the gas. */
export function walletNoGasText(words: StampBuyWords): string {
  return `${words.payer}'s wallet holds no xDAI for the gas. Send it xDAI on the Balance tab.`;
}

/**
 * Why the paying wallet cannot buy a stamp of `costPlur`, one sentence, or null: it is short of the cost in xBZZ, or
 * it holds no xDAI for the gas. A balance that was not read refuses nothing here: the manager checks again.
 */
export function stampWalletProblem(words: StampBuyWords, costPlur: string, wallet: StampBuyWallet): string | null {
  const short = walletShortfallPlur(costPlur, wallet.walletXbzzPlur);
  if (short !== null) return walletShortText(words, short);
  if (wallet.walletXdaiWei !== null && BigInt(wallet.walletXdaiWei) === 0n) return walletNoGasText(words);
  return null;
}
