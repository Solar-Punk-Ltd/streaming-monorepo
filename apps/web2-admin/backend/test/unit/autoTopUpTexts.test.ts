/**
 * The words of stamp auto top-up: every notice and warning short, with a subject that says what is wrong and where, a
 * line of numbers and a line of what to do; every amount written to two decimals, rounded half up, so a notice reads
 * `0.19 xBZZ` rather than every digit of the PLUR behind it; a time left as `7 d 20 h`, a moment as `08 Dec 05:00 UTC`
 * and a batch as `0xefef…efef`.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { Notice } from '@streaming-monorepo/web2-admin-common';

import {
  chequebookLowWarningText,
  comingNotice,
  momentText,
  newWarningsNotice,
  shortBatchId,
  stampExpiredWarningText,
  standingWarningsNotice,
  timeLeftText,
  topUpFailedWarningText,
  walletXbzzWarningText,
  walletXdaiWarningText,
  xbzzText,
  xdaiText,
} from '../../src/domain/funding/autoTopUpTexts.js';
import type { ComingNodeText, ComingTopUpText } from '../../src/domain/funding/autoTopUpTexts.js';

/** PLUR of `amount` xBZZ, and wei of `amount` xDAI. */
const bzz = (amount: number) => (BigInt(Math.round(amount * 1e4)) * 10n ** 12n).toString();
const xdai = (amount: number) => (BigInt(Math.round(amount * 1e6)) * 10n ** 12n).toString();
const DAY = 86_400;
const HOUR = 3_600;
const BRAND = `0x${'11'.repeat(20)}`;

const rung = { batchId: `0x${'ab'.repeat(32)}`, title: 'Main stage, 720p', nodeLabel: 'rung-720p' };
const catalogue = { batchId: `0x${'cd'.repeat(32)}`, title: 'Catalogue batch', nodeLabel: 'catalogue' };
const archive = { batchId: `0x${'ef'.repeat(32)}`, title: 'Archive stamp "Keynotes"', nodeLabel: 'uploader-1' };

/** A notice as a mail shows it: the subject, then the text. */
const shown = (notice: Notice) => `${notice.title}\n${notice.text}`;
const lines = (...all: string[]) => `${all.join('\n')}\n`;

const rungTopUp: ComingTopUpText = {
  stamp: rung,
  ttlSeconds: 7 * DAY + 20 * HOUR,
  dueAt: new Date('2026-12-08T05:00:00Z'),
  due: false,
  days: 7,
  costPlur: bzz(0.42),
};
const catalogueTopUp: ComingTopUpText = {
  stamp: catalogue,
  ttlSeconds: 7 * DAY + 6 * HOUR,
  dueAt: new Date('2026-12-07T15:00:00Z'),
  due: false,
  days: 7,
  costPlur: bzz(0.18),
};
const rungNode: ComingNodeText = {
  nodeLabel: 'rung-720p',
  sendPlur: bzz(0.36),
  gasSendWei: null,
  when: { kind: 'at', at: new Date('2026-12-08T09:00:00Z') },
};
const catalogueNode: ComingNodeText = {
  nodeLabel: 'catalogue',
  sendPlur: '0',
  gasSendWei: null,
  when: { kind: 'now' },
};
const wallet = { address: BRAND, xbzzPlur: bzz(12.4), xdaiWei: xdai(0.8) };

describe('the amounts, times and batches in the words of stamp auto top-up', () => {
  it('write amounts to two decimals, rounded half up', () => {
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

  it('write a time left in days and hours, rounded down', () => {
    assert.equal(timeLeftText(7 * DAY + 20 * HOUR + 59 * 60), '7 d 20 h');
    assert.equal(timeLeftText(3 * DAY), '3 d');
    assert.equal(timeLeftText(5 * HOUR + 1), '5 h');
    assert.equal(timeLeftText(59 * 60), 'under 1 h');
    assert.equal(timeLeftText(0), '0 h');
  });

  it('write a moment as day, month and time in UTC, and a batch by its ends', () => {
    assert.equal(momentText(new Date('2026-12-08T05:00:00Z')), '08 Dec 05:00 UTC');
    assert.equal(momentText(new Date('2027-01-31T23:59:59Z')), '31 Jan 23:59 UTC');
    assert.equal(shortBatchId(`0x${'ef'.repeat(32)}`), '0xefef…efef');
  });
});

describe('the "top-ups coming up" notice', () => {
  it('lists each stamp, what its short node is sent and when, and the brand wallet, in a few lines', () => {
    const notice = comingNotice({
      topUps: [rungTopUp, catalogueTopUp],
      nodes: [rungNode, catalogueNode],
      lookAheadDays: 1,
      brandWallet: wallet,
    });
    assert.equal(
      shown(notice),
      lines(
        '[Funding] 2 stamp top-ups coming up',
        '- Main stage, 720p (rung-720p): 7 d 20 h left, due 08 Dec 05:00 UTC. +7 days for 0.42 xBZZ.',
        '  rung-720p is short: the brand wallet sends it 0.36 xBZZ from 08 Dec 09:00 UTC.',
        '- Catalogue batch (catalogue): 7 d 6 h left, due 07 Dec 15:00 UTC. +7 days for 0.18 xBZZ. Node has enough.',
        'Brand wallet: 12.40 xBZZ, 0.80 xDAI. Enough.',
        'To stop a top-up, unmark its stamp on Funding → Auto top-up.',
      ),
    );
    assert.doesNotMatch(notice.text, /\d\.\d{3}/, 'no amount has a third decimal');
  });

  it('says a due stamp is due now, and that a send under the floor goes without waiting', () => {
    const notice = comingNotice({
      topUps: [{ ...rungTopUp, due: true, days: 1, ttlSeconds: 30 * HOUR }],
      nodes: [{ ...rungNode, when: { kind: 'now' } }],
      lookAheadDays: 1,
      brandWallet: wallet,
    });
    assert.equal(notice.title, '[Funding] 1 stamp top-up coming up');
    assert.match(notice.text, /^- Main stage, 720p \(rung-720p\): 1 d 6 h left, due now\. \+1 day for 0\.42 xBZZ\.\n/);
    assert.match(
      notice.text,
      /\n {2}rung-720p is short: the brand wallet sends it 0\.36 xBZZ without waiting, as a stamp has under 2 d left\.\n/,
    );
  });

  it('says why nothing goes by itself to a node: the wallet job paused, its address unconfirmed, or no sends to it', () => {
    const text = (when: ComingNodeText['when']) =>
      comingNotice({ topUps: [rungTopUp], nodes: [{ ...rungNode, when }], lookAheadDays: 1, brandWallet: wallet }).text;
    assert.match(
      text({ kind: 'paused' }),
      /\n {2}rung-720p is short 0\.36 xBZZ, and the wallet job is paused: fund it on Funding → Balance, or resume the job\.\n/,
    );
    assert.match(
      text({ kind: 'unconfirmed' }),
      /\n {2}rung-720p is short 0\.36 xBZZ, and its address isn't confirmed: confirm it on Funding → Balance\.\n/,
    );
    assert.match(
      text({ kind: 'not_sendable' }),
      /\n {2}rung-720p is short 0\.36 xBZZ, and the brand wallet doesn't send to it: fund it by hand\.\n/,
    );
  });

  it('names a gas send, tells a short node once for all its stamps, and says when the brand wallet is not enough', () => {
    const notice = comingNotice({
      topUps: [rungTopUp, { ...rungTopUp, stamp: { ...rung, title: 'Main stage, 720p, second' } }],
      nodes: [{ ...rungNode, gasSendWei: xdai(0.01) }],
      lookAheadDays: 1,
      brandWallet: { address: BRAND, xbzzPlur: bzz(0.2), xdaiWei: xdai(0.8) },
    });
    assert.equal(
      notice.text,
      lines(
        '- Main stage, 720p (rung-720p): 7 d 20 h left, due 08 Dec 05:00 UTC. +7 days for 0.42 xBZZ.',
        '  rung-720p is short: the brand wallet sends it 0.36 xBZZ and 0.01 xDAI for gas from 08 Dec 09:00 UTC.',
        '- Main stage, 720p, second (rung-720p): 7 d 20 h left, due 08 Dec 05:00 UTC. +7 days for 0.42 xBZZ.',
        `Brand wallet: 0.20 xBZZ, 0.80 xDAI; the sends need 0.36 xBZZ and 0.01 xDAI. Not enough: send it the rest, to ${BRAND} on Gnosis Chain.`,
        'To stop a top-up, unmark its stamp on Funding → Auto top-up.',
      ),
    );
  });

  it('says when there is no brand wallet, or it could not be read', () => {
    const text = (brandWallet: Parameters<typeof comingNotice>[0]['brandWallet']) =>
      comingNotice({ topUps: [rungTopUp], nodes: [rungNode], lookAheadDays: 1, brandWallet }).text;
    assert.match(
      text(null),
      /\n {2}rung-720p is short 0\.36 xBZZ: fund it by hand\.\nNo brand wallet: fund the nodes by hand\.\n/,
    );
    assert.match(
      text({ address: BRAND, xbzzPlur: null, xdaiWei: xdai(1) }),
      new RegExp(`\\nBrand wallet ${BRAND}: could not be read\\.\\n`),
    );
  });
});

describe('the warnings, each as its first notice shows it', () => {
  const first = (kind: Parameters<typeof newWarningsNotice>[0][number]['kind'], message: string) =>
    shown(newWarningsNotice([{ kind, message, since: new Date('2026-12-07T09:00:00Z') }]));

  it('the brand wallet low on xBZZ: the balance, the month, how long it lasts, and how much to send where', () => {
    const message = walletXbzzWarningText({
      balancePlur: bzz(3.2),
      monthlyEstimatePlur: bzz(5.4),
      walletAddress: BRAND,
    });
    assert.equal(
      first('wallet_xbzz', message),
      lines(
        '[Funding] Brand wallet low on xBZZ',
        '3.20 xBZZ left; a month of top-ups needs 5.40 (lasts about 17 days).',
        `Send at least 2.20 xBZZ to ${BRAND} on Gnosis Chain.`,
      ),
    );
  });

  it('the brand wallet low on xDAI: the balance, the warning, and where to send', () => {
    const message = walletXdaiWarningText({ balanceWei: xdai(0.04), thresholdWei: xdai(0.1), walletAddress: BRAND });
    assert.equal(
      first('wallet_xdai', message),
      lines(
        '[Funding] Brand wallet low on xDAI',
        '0.04 xDAI left (warning at 0.10). Without it no node can be funded.',
        `Send xDAI to ${BRAND} on Gnosis Chain.`,
      ),
    );
  });

  it('a top-up that failed: the stamp, its time left and why, and what to do', () => {
    const message = topUpFailedWarningText({
      stamp: rung,
      ttlSeconds: 6 * DAY + 22 * HOUR,
      reason: 'rung-720p needs 0.36 xBZZ, over the daily ceiling (0.12 of 0.30 xBZZ used).',
      action: 'Fund rung-720p on Funding → Balance, or raise the daily ceiling.',
    });
    assert.equal(
      first('topup_failed', message),
      lines(
        '[Funding] Top-up failed: Main stage, 720p',
        '6 d 22 h left. rung-720p needs 0.36 xBZZ, over the daily ceiling (0.12 of 0.30 xBZZ used).',
        'Fund rung-720p on Funding → Balance, or raise the daily ceiling.',
      ),
    );
  });

  it('a top-up that failed while its node is unread says its time left is unread', () => {
    const message = topUpFailedWarningText({
      stamp: archive,
      ttlSeconds: null,
      reason: "uploader-1 can't be read, for an hour or more.",
      action: 'Check uploader-1; top the stamp up on Funding → Stamps once it reads.',
    });
    assert.match(message, /\nTime left unread\. uploader-1 can't be read, for an hour or more\.\n/);
  });

  it('a stamp that expired: where it was, and to buy a new one, mark it and unmark this one', () => {
    assert.equal(
      first('stamp_expired', stampExpiredWarningText(archive)),
      lines(
        '[Funding] Stamp expired: Archive stamp "Keynotes"',
        "On uploader-1, batch 0xefef…efef. It can't be topped up.",
        'Buy a new one (Funding → Stamps → Buy new), mark it, and unmark this one.',
      ),
    );
  });

  it('a low chequebook: what it holds, the warning, and the Chequebooks tab', () => {
    const message = chequebookLowWarningText({
      nodeLabel: 'uploader-1',
      gateway: false,
      availablePlur: bzz(0.42),
      thresholdPlur: bzz(1),
    });
    assert.equal(
      first('chequebook_low', message),
      lines(
        '[Funding] Chequebook low: uploader-1',
        '0.42 xBZZ left (warning at 1.00). Deposit on Funding → Chequebooks.',
      ),
    );
  });

  it("a gateway's low chequebook: deposited through its own Bee API, since the admin can't move it", () => {
    const message = chequebookLowWarningText({
      nodeLabel: 'gateway-1',
      gateway: true,
      availablePlur: bzz(0.75),
      thresholdPlur: bzz(1),
    });
    assert.equal(
      first('chequebook_low', message),
      lines(
        '[Funding] Chequebook low: gateway-1',
        "0.75 xBZZ left (warning at 1.00). Deposit through the gateway's own Bee API; the admin can't move it.",
      ),
    );
    assert.doesNotMatch(message, /Chequebooks/);
  });

  it('a message kept in the old one-paragraph form is named by its kind', () => {
    assert.equal(
      first('chequebook_low', 'The chequebook of uploader-1 holds 0.42 xBZZ.'),
      lines('[Funding] Chequebook low', 'The chequebook of uploader-1 holds 0.42 xBZZ.'),
    );
  });
});

describe('the notices of several warnings', () => {
  const xdaiLow = walletXdaiWarningText({ balanceWei: xdai(0.04), thresholdWei: xdai(0.1), walletAddress: BRAND });
  const chequebookLow = chequebookLowWarningText({
    nodeLabel: 'uploader-1',
    gateway: false,
    availablePlur: bzz(0.42),
    thresholdPlur: bzz(1),
  });

  it('several new at once: a count, then each warning by its subject and lines', () => {
    const notice = newWarningsNotice([
      { kind: 'wallet_xdai', message: xdaiLow, since: new Date(0) },
      { kind: 'chequebook_low', message: chequebookLow, since: new Date(0) },
      { kind: 'stamp_expired', message: stampExpiredWarningText(archive), since: new Date(0) },
    ]);
    assert.equal(
      shown(notice),
      lines(
        '[Funding] 3 new warnings',
        '- Brand wallet low on xDAI',
        '  0.04 xDAI left (warning at 0.10). Without it no node can be funded.',
        `  Send xDAI to ${BRAND} on Gnosis Chain.`,
        '- Chequebook low: uploader-1',
        '  0.42 xBZZ left (warning at 1.00). Deposit on Funding → Chequebooks.',
        '- Stamp expired: Archive stamp "Keynotes"',
        "  On uploader-1, batch 0xefef…efef. It can't be topped up.",
        '  Buy a new one (Funding → Stamps → Buy new), mark it, and unmark this one.',
      ),
    );
  });

  it('still open, once a day: each by its subject and since when, and where the details are', () => {
    const notice = standingWarningsNotice([
      { kind: 'wallet_xdai', message: xdaiLow, since: new Date('2026-12-05T09:10:00Z') },
      { kind: 'chequebook_low', message: chequebookLow, since: new Date('2026-12-06T14:20:00Z') },
    ]);
    assert.equal(
      shown(notice),
      lines(
        '[Funding] 2 warnings still open',
        '- Brand wallet low on xDAI, since 05 Dec 09:10 UTC',
        '- Chequebook low: uploader-1, since 06 Dec 14:20 UTC',
        'Details on Funding → Auto top-up.',
      ),
    );
    const one = standingWarningsNotice([{ kind: 'wallet_xdai', message: xdaiLow, since: new Date(0) }]);
    assert.equal(one.title, '[Funding] 1 warning still open');
  });
});
