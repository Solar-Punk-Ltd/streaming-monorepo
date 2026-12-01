import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ARCHIVE_BUY_WORDS } from './archive.js';
import { BATCH_BUY_WORDS } from './batchPurchase.js';
import { stampWalletProblem, walletShortfallPlur } from './stampBuy.js';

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

  it('names the payer and the thing when it is short of the cost', () => {
    assert.equal(
      stampWalletProblem(ARCHIVE_BUY_WORDS, '100', wallet('40')),
      "The catalogue node's wallet is 60 PLUR short of the stamp's cost. Send it xBZZ on the Balance tab.",
    );
    assert.equal(
      stampWalletProblem(BATCH_BUY_WORDS, '100', wallet('40')),
      "The node's wallet is 60 PLUR short of the batch's cost. Send it xBZZ on the Balance tab.",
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
