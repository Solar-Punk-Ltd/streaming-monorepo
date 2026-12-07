/**
 * The words of stamp auto top-up: every amount written to two decimals, rounded half up, so a notice reads `0.19 xBZZ`
 * rather than every digit of the PLUR behind it, the warning of an expired stamp saying how it is switched off, and the
 * warning of a low chequebook saying where it is deposited into.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  chequebookLowWarningText,
  comingNotice,
  newWarningsNotice,
  stampExpiredWarningText,
  xbzzText,
  xdaiText,
} from '../../src/domain/funding/autoTopUpTexts.js';

describe('the amounts in the words of stamp auto top-up', () => {
  it('are written to two decimals, rounded half up', () => {
    assert.equal(xbzzText('1881572156375040'), '0.19 xBZZ');
    assert.equal(xbzzText(105020000000000000n), '10.50 xBZZ');
    assert.equal(xdaiText('999999999917648667'), '1.00 xDAI');
    assert.equal(xbzzText('0'), '0.00 xBZZ');
  });

  it('show an amount above zero that rounds to none as under a hundredth, never as zero', () => {
    assert.equal(xdaiText('1'), '<0.01 xDAI');
    assert.equal(xbzzText('49999999999999'), '<0.01 xBZZ');
    assert.equal(xbzzText('50000000000000'), '0.01 xBZZ');
  });

  it('are two decimals throughout a "top-ups coming up" notice', () => {
    const notice = comingNotice({
      topUps: [
        {
          stamp: { batchId: `0x${'ab'.repeat(32)}`, title: 'The catalogue batch', nodeLabel: 'the catalogue node' },
          ttlSeconds: 86_400,
          dueAt: new Date('2026-11-27T13:51:00Z'),
          due: true,
          days: 1,
          costPlur: '1881572156375040',
          costWithMarginPlur: '2069729372012544',
        },
      ],
      nodes: [
        {
          nodeLabel: 'the catalogue node',
          walletAddress: `0x${'11'.repeat(20)}`,
          xbzzPlur: '3533487652665900',
          xdaiWei: '9956406748032475',
          sendPlur: '0',
          gasSendWei: null,
          when: { kind: 'now' },
        },
      ],
      marginPercent: 10,
      lookAheadDays: 1,
      brandWallet: { address: `0x${'22'.repeat(20)}`, xbzzPlur: '105020000000000000', xdaiWei: '999999999917648667' },
    });

    assert.match(notice.text, /Adds 1 day for 0\.19 xBZZ, 0\.21 xBZZ with the 10% margin\./);
    assert.match(notice.text, /the catalogue node holds 0\.35 xBZZ and 0\.01 xDAI\./);
    assert.match(notice.text, /holds 10\.50 xBZZ and 1\.00 xDAI\. The sends above come to 0\.00 xBZZ and 0\.00 xDAI,/);
    assert.doesNotMatch(notice.text, /\d\.\d{3}/, 'no amount has a third decimal');
  });
});

describe('the warning of a marked stamp that expired', () => {
  it('says to buy a new batch, mark it, then disable auto top-up for the old one on the Auto top-up tab', () => {
    const text = stampExpiredWarningText({
      batchId: `0x${'ab'.repeat(32)}`,
      title: 'The catalogue batch',
      nodeLabel: 'the catalogue node',
    });
    assert.match(text, /^The catalogue batch \(batch 0xabababab…, on the catalogue node\) expired/);
    assert.match(
      text,
      /Buy a new batch with Buy new on its row of the Stamps tab, mark the new one, then disable auto top-up for this batch on the Auto top-up tab\. Batch: 0x(ab){32}\.$/,
    );
  });
});

describe('the warning of a low chequebook', () => {
  it('names the node, what it can pay out and the floor to two decimals, and points to the Chequebooks tab', () => {
    const text = chequebookLowWarningText({
      nodeLabel: 'Catalogue node',
      gateway: false,
      availablePlur: '4567000000000000',
      thresholdPlur: '10000000000000000',
    });
    assert.equal(
      text,
      'The chequebook of Catalogue node holds 0.46 xBZZ it can pay out, under the 1.00 xBZZ of the chequebook ' +
        "warning. It pays the node's peers for bandwidth. Deposit into it on the Chequebooks tab of the Funding page.",
    );
  });

  it("says of a gateway's that the manager does not move it, and points nowhere in the admin", () => {
    const text = chequebookLowWarningText({
      nodeLabel: 'Main stage gateway',
      gateway: true,
      availablePlur: '0',
      thresholdPlur: '10000000000000000',
    });
    assert.match(text, /^The chequebook of Main stage gateway holds 0\.00 xBZZ it can pay out, under the 1\.00 xBZZ/);
    assert.match(
      text,
      /The manager does not move a gateway's chequebook, so deposit into it through the node's own Bee API\.$/,
    );
    assert.doesNotMatch(text, /Chequebooks tab/);
  });

  it(`titles its first notice "a node's chequebook is low"`, () => {
    const notice = newWarningsNotice([{ kind: 'chequebook_low', message: 'It is low.', since: new Date(0) }]);
    assert.equal(notice.title, "Stamp auto top-up: a node's chequebook is low");
  });
});
