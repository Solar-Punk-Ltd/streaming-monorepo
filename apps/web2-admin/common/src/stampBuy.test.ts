import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ARCHIVE_BUY_WORDS } from './archive.js';
import { BATCH_BUY_WORDS } from './batchPurchase.js';
import { roundUpBaseUnits, shortfallXbzz, stampWalletProblem, walletShortfallPlur } from './stampBuy.js';

const COST = '39783543947134420';
const wallet = (xbzz: string | null, xdai: string | null = '1') => ({ walletXbzzPlur: xbzz, walletXdaiWei: xdai });

describe("a stamp's paying wallet", () => {
  it('is short of the cost by what it lacks, and not at all once it holds the cost or was not read', () => {
    assert.equal(walletShortfallPlur(COST, '0'), COST);
    assert.equal(walletShortfallPlur('100', '40'), '60');
    assert.equal(walletShortfallPlur('100', '100'), null);
    assert.equal(walletShortfallPlur('100', '250'), null);
    assert.equal(walletShortfallPlur('100', null), null);
  });

  it('says a shortfall in xBZZ rounded up to three decimals, never less than it is', () => {
    assert.equal(shortfallXbzz(COST), '3.979 xBZZ');
    assert.equal(shortfallXbzz('39780000000000000'), '3.978 xBZZ');
    assert.equal(shortfallXbzz('1'), '0.001 xBZZ');
    assert.equal(shortfallXbzz('2183852646400000'), '0.219 xBZZ');
    assert.equal(roundUpBaseUnits(2_183_852_646_400_000n, 16, 3), 2_190_000_000_000_000n);
    assert.equal(roundUpBaseUnits(2_190_000_000_000_000n, 16, 3), 2_190_000_000_000_000n);
    assert.equal(roundUpBaseUnits(0n, 16, 3), 0n);
    assert.equal(roundUpBaseUnits(123n, 2, 3), 123n);
  });

  it('names the payer and the thing when it is short of the cost, in xBZZ', () => {
    assert.equal(
      stampWalletProblem(ARCHIVE_BUY_WORDS, COST, wallet('0')),
      "The catalogue node's wallet is 3.979 xBZZ short of the stamp's cost. Send it xBZZ on the Balance tab.",
    );
    assert.equal(
      stampWalletProblem(BATCH_BUY_WORDS, '100', wallet('40')),
      "The node's wallet is 0.001 xBZZ short of the batch's cost. Send it xBZZ on the Balance tab.",
    );
  });

  it('says it holds no xDAI for the gas once it holds the cost, and refuses nothing for what it did not read', () => {
    assert.equal(
      stampWalletProblem(BATCH_BUY_WORDS, '100', wallet('100', '0')),
      "The node's wallet holds no xDAI for the gas. Send it xDAI on the Balance tab.",
    );
    assert.match(stampWalletProblem(BATCH_BUY_WORDS, '100', wallet('40', '0')) ?? '', /short of the batch's cost/);
    assert.equal(stampWalletProblem(ARCHIVE_BUY_WORDS, '100', wallet('100')), null);
    assert.equal(stampWalletProblem(ARCHIVE_BUY_WORDS, '100', wallet(null, null)), null);
  });
});
