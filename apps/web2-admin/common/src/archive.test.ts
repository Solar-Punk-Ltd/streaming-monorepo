import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ARCHIVE_MAX_DEPTH, ARCHIVE_MIN_DEPTH, archiveEffectiveChunks } from '@streaming-monorepo/contracts';

import {
  ARCHIVE_ACTIONS,
  ARCHIVE_BADGE_TEXT,
  ARCHIVE_BUY_MIN_DAYS,
  ARCHIVE_PATH,
  ARCHIVE_PURCHASES_NOT_OFFERED,
  ARCHIVE_STAMP_PURCHASES_PATH,
  ARCHIVE_STAMPS_PATH,
  ARCHIVE_STREAMS_PATH,
  ARCHIVE_THUMBNAIL_TEXT,
  ARCHIVED_STATES,
  archiveActionPath,
  archiveBuyAmountPerChunkPlur,
  archiveBuyProblem,
  archiveBuyQuote,
  archiveConfirmPurchasePath,
  archivedOnStamp,
  archivedOnStampAlready,
  archiveHoldsPlace,
  archivePauseNeedsDecision,
  archiveStampFits,
  archiveStampPurchasePath,
  archiveThumbnailState,
  archiveWalletShortfallPlur,
  isArchived,
  orderArchiveCopies,
  streamArchiveListingPath,
  streamArchivePath,
  streamArchiveState,
  type ArchiveCopy,
  type ArchiveJobState,
  type ArchivePauseReason,
  type QualityArchiveState,
} from './archive.js';

const STREAM_ID = '0b8f6a3e-2c4d-4e5f-8a9b-1c2d3e4f5a6b';
const postage = () => ({ pricePerChunkPerBlockPlur: '24000', blockSeconds: 5, minimumValidityBlocks: 17280 });
// 30 days of 5 second blocks at 24000 PLUR a chunk a block.
const THIRTY_DAYS_AMOUNT = (24000n * 518400n).toString();

describe('the archive paths', () => {
  it('names the job, the stamps, the purchases and the Archive page under one prefix', () => {
    assert.equal(ARCHIVE_PATH, '/api/archive');
    assert.equal(ARCHIVE_STAMPS_PATH, '/api/archive/stamps');
    assert.equal(ARCHIVE_STAMP_PURCHASES_PATH, '/api/archive/stamp-purchases');
    assert.equal(ARCHIVE_STREAMS_PATH, '/api/archive/streams');
  });

  it("confirms the stamp an archive waits to buy at a path under the job's id, beside its actions", () => {
    assert.equal(archiveConfirmPurchasePath(STREAM_ID), `/api/archive/${STREAM_ID}/confirm-purchase`);
    assert.equal(archiveConfirmPurchasePath('../x'), '/api/archive/..%2Fx/confirm-purchase');
  });

  it("builds a stream's paths and a job's, each id escaped", () => {
    assert.equal(streamArchivePath(STREAM_ID), `/api/streams/${STREAM_ID}/archive`);
    assert.equal(streamArchiveListingPath(STREAM_ID), `/api/streams/${STREAM_ID}/archive/listing`);
    assert.equal(archiveActionPath(STREAM_ID), `/api/archive/${STREAM_ID}/actions`);
    assert.equal(archiveStampPurchasePath(STREAM_ID), `/api/archive/stamp-purchases/${STREAM_ID}`);
    assert.equal(streamArchivePath('a/b'), '/api/streams/a%2Fb/archive');
    assert.equal(archiveActionPath('../x'), '/api/archive/..%2Fx/actions');
  });
});

describe("a stream's archive state", () => {
  it('is none for a stream with no quality copied', () => {
    assert.equal(streamArchiveState([]), 'none');
    assert.equal(streamArchiveState(['none', 'none']), 'none');
  });

  it('is its best quality: one archived quality makes the stream archived', () => {
    assert.equal(streamArchiveState(['none', 'partial', 'complete']), 'complete');
    assert.equal(streamArchiveState(['reduced', 'partial']), 'reduced');
    assert.equal(streamArchiveState(['complete', 'reduced', 'expired']), 'complete');
  });

  it('ranks what is left: outdated over expired over partial', () => {
    assert.equal(streamArchiveState(['partial', 'expired', 'outdated']), 'outdated');
    assert.equal(streamArchiveState(['partial', 'expired']), 'expired');
    assert.equal(streamArchiveState(['none', 'partial']), 'partial');
  });

  it('ranks unlisted under reduced and over outdated', () => {
    assert.equal(streamArchiveState(['unlisted', 'reduced']), 'reduced');
    assert.equal(streamArchiveState(['outdated', 'unlisted', 'expired']), 'unlisted');
  });

  it('counts complete, reduced and unlisted as archived, and nothing else', () => {
    assert.deepEqual(ARCHIVED_STATES, ['complete', 'reduced', 'unlisted']);
    const states: QualityArchiveState[] = ['none', 'partial', 'complete', 'reduced', 'unlisted', 'outdated', 'expired'];
    assert.deepEqual(states.filter(isArchived), ['complete', 'reduced', 'unlisted']);
  });

  it('has a badge for every state but none', () => {
    assert.equal(ARCHIVE_BADGE_TEXT.none, null);
    assert.equal(ARCHIVE_BADGE_TEXT.complete, 'Archived');
    assert.equal(ARCHIVE_BADGE_TEXT.reduced, 'Archived, reduced protection');
    assert.equal(ARCHIVE_BADGE_TEXT.partial, 'Archive incomplete');
    assert.equal(ARCHIVE_BADGE_TEXT.unlisted, 'Archive stamp not listed');
    assert.equal(ARCHIVE_BADGE_TEXT.outdated, 'Archive outdated');
    assert.equal(ARCHIVE_BADGE_TEXT.expired, 'Archive expired');
  });
});

describe("a quality's copies", () => {
  const copy = (batchId: string, over: Partial<ArchiveCopy> = {}): ArchiveCopy => ({
    batchId,
    batchLabel: null,
    state: 'complete',
    chunks: 300,
    bytes: 1_200_000,
    parityMissing: 0,
    completedAt: '2026-11-17T14:18:01.000Z',
    completedBy: 'operator',
    batchTtlSeconds: 86_400,
    ...over,
  });
  const A = 'a'.repeat(64);
  const B = 'b'.repeat(64);
  const C = 'c'.repeat(64);

  it('are listed the best first, by state as a stream ranks its qualities', () => {
    const ordered = orderArchiveCopies([
      copy(A, { state: 'partial' }),
      copy(B, { state: 'expired' }),
      copy(C, { state: 'reduced' }),
    ]);
    assert.deepEqual(
      ordered.map((one) => one.state),
      ['reduced', 'expired', 'partial'],
    );
    assert.equal(streamArchiveState(ordered.map((one) => one.state)), ordered[0]!.state);
  });

  it('are listed, among equals, by the stamp that lasts longer, one with no time read last, then by the stamp', () => {
    const ordered = orderArchiveCopies([
      copy(C, { batchTtlSeconds: null }),
      copy(B, { batchTtlSeconds: 86_400 }),
      copy(A, { batchTtlSeconds: 86_400 }),
      copy('d'.repeat(64), { batchTtlSeconds: 30 * 86_400 }),
    ]);
    assert.deepEqual(
      ordered.map((one) => one.batchId[0]),
      ['d', 'a', 'b', 'c'],
    );
  });

  it('leave the list they were given as it was', () => {
    const given = [copy(A, { state: 'partial' }), copy(B)];
    orderArchiveCopies(given);
    assert.deepEqual(
      given.map((one) => one.batchId),
      [A, B],
    );
  });

  it('refuse a further copy onto a stamp that holds an archived one, in any spelling of the stamp', () => {
    const quality = { copies: [copy(A), copy(B, { state: 'outdated' }), copy(C, { state: 'partial' })] };
    assert.equal(archivedOnStamp(quality, A), true);
    assert.equal(archivedOnStamp(quality, `0x${A.toUpperCase()}`), true);
    assert.equal(archivedOnStamp(quality, B), false, 'an outdated copy is made again on its stamp');
    assert.equal(archivedOnStamp(quality, C), false, 'a copy that stopped is carried on on its stamp');
    assert.equal(archivedOnStamp(quality, 'd'.repeat(64)), false);
    assert.equal(archivedOnStamp({ copies: [] }, A), false);
    for (const state of ARCHIVED_STATES) {
      assert.equal(archivedOnStamp({ copies: [copy(A, { state: state as ArchiveCopy['state'] })] }, A), true, state);
    }
  });

  it('name the quality in the sentence of a stamp that holds it already', () => {
    assert.equal(
      archivedOnStampAlready('1080p'),
      '1080p is archived on this stamp already. Choose another stamp for a further copy.',
    );
  });
});

describe("a stream's image against its archive", () => {
  const REF = 'f'.repeat(64);
  const OLD = 'e'.repeat(64);

  it('is none for a stream that names no image, whatever was stamped', () => {
    assert.equal(archiveThumbnailState(null, []), 'none');
    assert.equal(archiveThumbnailState(null, [OLD]), 'none');
  });

  it('is unarchived while no archive stamp carries an image of the stream', () => {
    assert.equal(archiveThumbnailState(REF, []), 'unarchived');
  });

  it('is archived once a stamp carries the image the stream names, in any case of the reference', () => {
    assert.equal(archiveThumbnailState(REF, [REF]), 'archived');
    assert.equal(archiveThumbnailState(REF.toUpperCase(), [OLD, REF]), 'archived');
  });

  it('is changed when the stamps carry another image alone', () => {
    assert.equal(archiveThumbnailState(REF, [OLD]), 'changed');
  });

  it('has a line for every state but none', () => {
    assert.equal(ARCHIVE_THUMBNAIL_TEXT.none, null);
    assert.equal(ARCHIVE_THUMBNAIL_TEXT.unarchived, 'Thumbnail not archived');
    assert.equal(ARCHIVE_THUMBNAIL_TEXT.archived, 'Thumbnail archived');
    assert.equal(ARCHIVE_THUMBNAIL_TEXT.changed, 'The thumbnail changed since the archive');
  });
});

describe('the one place a job has', () => {
  const running: ArchiveJobState[] = ['measuring', 'buying', 'waiting_usable', 'copying', 'verifying', 'waiting'];

  it('is held while the archive works or waits by itself', () => {
    for (const state of running) assert.equal(archiveHoldsPlace(state, null), true, state);
  });

  it('is given up by a finished archive, one a user paused, and one waiting for a purchase confirm', () => {
    assert.equal(archiveHoldsPlace('done', null), false);
    assert.equal(archiveHoldsPlace('paused', 'user'), false);
    assert.equal(archiveHoldsPlace('awaiting_purchase', null), false);
  });

  it('is kept through every pause that is not a user’s own', () => {
    const reasons: ArchivePauseReason[] = ['unreadable', 'live', 'batch', 'node', 'funds', 'problem'];
    for (const reason of reasons) assert.equal(archiveHoldsPlace('paused', reason), true, reason);
  });

  it('asks for a decision on every pause but a user’s own', () => {
    assert.equal(archivePauseNeedsDecision(null), false);
    assert.equal(archivePauseNeedsDecision('user'), false);
    for (const reason of ['unreadable', 'live', 'batch', 'node', 'funds', 'problem'] as const) {
      assert.equal(archivePauseNeedsDecision(reason), true, reason);
    }
  });

  it('names every action once', () => {
    assert.deepEqual(ARCHIVE_ACTIONS, ['pause', 'resume', 'wait', 'use_stamp', 'buy_new', 'cancel', 'dismiss']);
  });
});

describe('the rows of a buy dialog', () => {
  it('start at the smallest depth that holds the recording, and go on to the deepest, so a bigger one can be bought', () => {
    const quote = archiveBuyQuote({ chunks: 650_000, days: 30, postage: postage() });
    assert.equal(quote.chunksNeeded, 682_500);
    assert.equal(quote.defaultDepth, 22);
    assert.equal(quote.rows[0]!.depth, 22);
    assert.equal(quote.rows.at(-1)!.depth, ARCHIVE_MAX_DEPTH);
    assert.deepEqual(
      quote.rows.map((row) => row.depth),
      Array.from({ length: ARCHIVE_MAX_DEPTH - 22 + 1 }, (_, step) => 22 + step),
    );
  });

  it('are every depth when no recording is being sized, as on the Stamps tab', () => {
    const quote = archiveBuyQuote({ days: 30, postage: postage() });
    assert.equal(quote.chunksNeeded, null);
    assert.equal(quote.defaultDepth, ARCHIVE_MIN_DEPTH);
    assert.equal(quote.rows.length, ARCHIVE_MAX_DEPTH - ARCHIVE_MIN_DEPTH + 1);
    assert.deepEqual(archiveBuyQuote({ chunks: null, days: 30, postage: postage() }), quote);
  });

  it('give each row what its depth holds and what it costs for the days', () => {
    const [row] = archiveBuyQuote({ chunks: 650_000, days: 30, postage: postage() }).rows;
    assert.equal(row!.effectiveBytes, 7_730_000_000);
    assert.equal(row!.effectiveChunks, archiveEffectiveChunks(22));
    assert.equal(row!.amountPerChunkPlur, THIRTY_DAYS_AMOUNT);
    assert.equal(row!.costPlur, (BigInt(THIRTY_DAYS_AMOUNT) * 2n ** 22n).toString());
  });

  it('doubles the cost with each depth, at one amount for each chunk', () => {
    const { rows } = archiveBuyQuote({ days: 30, postage: postage() });
    for (let at = 1; at < rows.length; at++) {
      assert.equal(rows[at]!.amountPerChunkPlur, rows[0]!.amountPerChunkPlur);
      assert.equal(BigInt(rows[at]!.costPlur), BigInt(rows[at - 1]!.costPlur) * 2n, `depth ${rows[at]!.depth}`);
    }
  });

  it('rounds the blocks up, so the days are never short', () => {
    const quote = archiveBuyQuote({ days: 2, postage: { ...postage(), blockSeconds: 7 } });
    assert.equal(quote.rows[0]!.amountPerChunkPlur, (24000n * 24686n).toString());
  });

  it('has no row and no depth to start on for a recording no depth holds', () => {
    const quote = archiveBuyQuote({ chunks: archiveEffectiveChunks(ARCHIVE_MAX_DEPTH), days: 30, postage: postage() });
    assert.equal(quote.defaultDepth, null);
    assert.deepEqual(quote.rows, []);
  });

  it('refuses days under the least a stamp lasts, and days that are no whole number', () => {
    assert.equal(ARCHIVE_BUY_MIN_DAYS, 2);
    for (const days of [0, 1, 2.5, Number.NaN]) {
      assert.throws(() => archiveBuyQuote({ days, postage: postage() }), RangeError, String(days));
    }
  });
});

describe('whether a choice can be bought', () => {
  const cost = BigInt(THIRTY_DAYS_AMOUNT) * 2n ** 22n;
  const choice = () => ({ depth: 22, days: 30, label: 'Autumn event', costPlur: cost.toString() });
  const terms = () => ({ postage: postage(), walletXbzzPlur: cost.toString(), walletXdaiWei: '1' });

  it('prices a stamp as the dialog does: the price of every block of the days, for each chunk', () => {
    assert.equal(archiveBuyAmountPerChunkPlur(30, postage()), THIRTY_DAYS_AMOUNT);
    assert.equal(archiveBuyQuote({ days: 30, postage: postage() }).rows[0]!.amountPerChunkPlur, THIRTY_DAYS_AMOUNT);
    assert.throws(() => archiveBuyAmountPerChunkPlur(1, postage()), RangeError);
  });

  it('passes a choice the wallet covers, of a depth that holds the recording, for the least days or more', () => {
    assert.equal(archiveBuyProblem(choice(), terms()), null);
    assert.equal(archiveBuyProblem(choice(), terms(), archiveEffectiveChunks(22)), null);
    const deeper = { ...choice(), depth: 30, costPlur: (BigInt(THIRTY_DAYS_AMOUNT) * 2n ** 30n).toString() };
    assert.equal(archiveBuyProblem(deeper, { ...terms(), walletXbzzPlur: null }), null);
  });

  it('refuses a depth the table does not name, and one too shallow for the recording', () => {
    assert.match(archiveBuyProblem({ ...choice(), depth: 16 }, terms())!, /17 to 41/);
    assert.match(archiveBuyProblem({ ...choice(), depth: 42 }, terms())!, /17 to 41/);
    assert.match(archiveBuyProblem(choice(), terms(), archiveEffectiveChunks(22) + 1)!, /this recording needs/);
  });

  it('refuses days under the least a stamp lasts, and days that are no whole number', () => {
    for (const days of [0, 1, 2.5, Number.NaN]) {
      assert.match(archiveBuyProblem({ ...choice(), days }, terms())!, /2 days or more/, String(days));
    }
  });

  it('refuses a cost the price no longer gives, naming the cost now', () => {
    const moved = { ...terms(), postage: { ...postage(), pricePerChunkPerBlockPlur: '24001' } };
    const now = (24001n * 518400n * 2n ** 22n).toString();
    const problem = archiveBuyProblem(choice(), moved);
    assert.match(problem!, /price of postage moved/);
    assert.ok(problem!.includes(now));
  });

  it('says what the wallet is short of, and that it needs xDAI for the gas', () => {
    const short = archiveBuyProblem(choice(), { ...terms(), walletXbzzPlur: (cost - 5n).toString() });
    assert.match(short!, /^The catalogue node's wallet is 0\.001 xBZZ short of the stamp's cost\./);
    assert.match(archiveBuyProblem(choice(), { ...terms(), walletXdaiWei: '0' })!, /no xDAI/);
  });

  it('cannot price a stamp without the price of postage', () => {
    assert.match(archiveBuyProblem(choice(), { ...terms(), postage: null })!, /could not be read/);
  });

  it('works out what a wallet lacks of a cost, and nothing for one that holds it or was not read', () => {
    assert.equal(archiveWalletShortfallPlur('100', '40'), '60');
    assert.equal(archiveWalletShortfallPlur('100', '100'), null);
    assert.equal(archiveWalletShortfallPlur('100', '250'), null);
    assert.equal(archiveWalletShortfallPlur('100', null), null);
  });

  it('has a sentence for a manager that offers no purchases', () => {
    assert.match(ARCHIVE_PURCHASES_NOT_OFFERED, /does not offer stamp purchases/);
  });
});

describe('whether a stamp fits a recording', () => {
  it('needs the stamp writable and its room to hold the chunks with the margin', () => {
    assert.equal(archiveStampFits({ writable: true, roomChunks: 105 }, 100), true);
    assert.equal(archiveStampFits({ writable: true, roomChunks: 104 }, 100), false);
    assert.equal(archiveStampFits({ writable: false, roomChunks: 1_000_000 }, 100), false);
  });

  it('fits nothing while its room was not read', () => {
    assert.equal(archiveStampFits({ writable: true, roomChunks: null }, 1), false);
  });
});
