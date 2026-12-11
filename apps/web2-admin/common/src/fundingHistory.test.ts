/** The History tab's groups, results and query string: what the console's filters and the backend's route agree on. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { FUNDING_ITEM_STATES } from './funding.js';
import {
  FUNDING_HISTORY_GROUP_NAMES,
  FUNDING_HISTORY_GROUPS,
  FUNDING_HISTORY_KIND_GROUP,
  FUNDING_HISTORY_KIND_NAMES,
  FUNDING_HISTORY_KINDS,
  FUNDING_HISTORY_PAGE_MAX,
  FUNDING_HISTORY_PAGE_SIZE,
  FUNDING_HISTORY_PATH,
  FUNDING_HISTORY_RESULTS,
  fundingHistoryKindsOf,
  fundingHistoryResultOfItem,
  fundingHistorySearch,
  isFundingHistoryGroup,
  isFundingHistoryKind,
  isFundingHistoryResult,
} from './fundingHistory.js';

describe('the history kinds and groups', () => {
  it('give every kind a name and a group, and every group a name and a kind', () => {
    for (const kind of FUNDING_HISTORY_KINDS) {
      assert.notEqual(FUNDING_HISTORY_KIND_NAMES[kind], '', kind);
      assert.equal(isFundingHistoryGroup(FUNDING_HISTORY_KIND_GROUP[kind]), true, kind);
    }
    for (const group of FUNDING_HISTORY_GROUPS) {
      assert.notEqual(FUNDING_HISTORY_GROUP_NAMES[group], '', group);
      assert.notEqual(fundingHistoryKindsOf([group]).length, 0, group);
    }
    assert.equal(isFundingHistoryKind('stamp_topup'), true);
    assert.equal(isFundingHistoryKind('topup'), false);
  });

  it('filter chequebook deposits and chequebook withdrawals as a group each', () => {
    assert.deepEqual(fundingHistoryKindsOf(['chequebook_deposit']), ['chequebook_deposit', 'contract_deposit']);
    assert.deepEqual(fundingHistoryKindsOf(['chequebook_withdraw']), ['chequebook_withdraw']);
    assert.deepEqual(fundingHistoryKindsOf(['chequebook_deposit', 'chequebook_withdraw']), [
      'chequebook_deposit',
      'chequebook_withdraw',
      'contract_deposit',
    ]);
    assert.equal(FUNDING_HISTORY_GROUP_NAMES.chequebook_deposit, FUNDING_HISTORY_KIND_NAMES.chequebook_deposit);
    assert.equal(FUNDING_HISTORY_GROUP_NAMES.chequebook_withdraw, FUNDING_HISTORY_KIND_NAMES.chequebook_withdraw);
    assert.equal(isFundingHistoryGroup('chequebook'), false);
    assert.deepEqual(fundingHistoryKindsOf(['topup', 'dilute']), [
      'stamp_topup',
      'stamp_dilute',
      'contract_approve',
      'contract_topup',
    ]);
    assert.deepEqual(fundingHistoryKindsOf(['added']), ['added_add', 'added_remove', 'added_label', 'added_comment']);
    assert.equal(FUNDING_HISTORY_KIND_NAMES.added_comment, 'Comment changed');
    assert.equal(FUNDING_HISTORY_KIND_NAMES.added_label, 'Renamed');
    assert.deepEqual(fundingHistoryKindsOf(['notification']), ['notice', 'test_notice']);
  });

  it('show every kind for no choice of groups', () => {
    assert.deepEqual(fundingHistoryKindsOf([]), [...FUNDING_HISTORY_KINDS]);
  });
});

describe('the history results', () => {
  it("read an item's state as pending, done, failed or unknown", () => {
    assert.deepEqual(FUNDING_ITEM_STATES.map(fundingHistoryResultOfItem), [
      'pending',
      'pending',
      'done',
      'failed',
      'unknown',
    ]);
    assert.equal(isFundingHistoryResult('done'), true);
    assert.equal(isFundingHistoryResult('confirmed'), false);
    assert.deepEqual([...FUNDING_HISTORY_RESULTS], ['pending', 'done', 'failed', 'unknown']);
  });
});

describe('the history query', () => {
  it('sits under the Funding API, and its first page of everything has no query string', () => {
    assert.equal(FUNDING_HISTORY_PATH, '/api/funding/history');
    assert.equal(fundingHistorySearch({}), '');
    assert.equal(
      fundingHistorySearch({ groups: [], results: [], order: 'newest', limit: FUNDING_HISTORY_PAGE_SIZE }),
      '',
    );
  });

  it('joins the groups and the results by commas, and names what differs from the first page', () => {
    assert.equal(
      fundingHistorySearch({
        groups: ['wallet', 'chequebook_deposit'],
        results: ['failed'],
        from: '2026-11-01T00:00:00.000Z',
        to: '2026-12-01T00:00:00.000Z',
        order: 'oldest',
        limit: FUNDING_HISTORY_PAGE_MAX,
        cursor: 'abc',
      }),
      '?group=wallet%2Cchequebook_deposit&result=failed&from=2026-11-01T00%3A00%3A00.000Z&to=2026-12-01T00%3A00%3A00.000Z&order=oldest&limit=200&cursor=abc',
    );
  });

  it('sends each search trimmed, and leaves out one that is empty', () => {
    assert.equal(
      fundingHistorySearch({ target: '  Node 1 ', user: 'ada', tx: '0xAB&c', order: 'oldest' }),
      '?target=Node+1&user=ada&tx=0xAB%26c&order=oldest',
    );
    assert.equal(fundingHistorySearch({ target: '', user: '   ' }), '');
  });
});
