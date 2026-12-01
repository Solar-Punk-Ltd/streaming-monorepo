/**
 * The funding runs on a running admin: the routes are mounted and wired to the run service and its tables, and they
 * answer as `docs/architecture/funding-runs.md` says while no manager is set up. What a run does is tested with fakes
 * under test/unit; this suite checks the pieces meet.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import {
  FUNDING_RUNS_MAX,
  type FundingRunStartRequest,
  type FundingRunsResponse,
} from '@streaming-monorepo/web2-admin-common';

import { api, forgetCookie, login, raw, releaseStack, requireStack } from './helpers.js';

/** A top-up of one batch, with nothing to fund: a start the admin can only refuse while funding is not set up. */
const START: FundingRunStartRequest = {
  choice: {
    kind: 'stamps',
    operation: 'topup',
    days: 7,
    batches: [{ nodeId: 'stage-1:720p', batchId: `0x${'ab'.repeat(32)}` }],
  },
  title: 'Top up 1 batch',
  needs: [],
};

before(async () => {
  await requireStack();
  await login();
});

after(async () => {
  await releaseStack();
});

describe('funding runs on a running admin', () => {
  it('lists no run on a fresh database, with the most that may be open', async () => {
    const answer = await api<FundingRunsResponse>('GET', '/api/funding/runs');
    assert.deepEqual(answer.runs, []);
    assert.equal(answer.max, FUNDING_RUNS_MAX);
  });

  it('refuses a start while funding is not set up, and keeps no run', async () => {
    const res = await raw('POST', '/api/funding/runs', { body: START });
    assert.equal(res.status, 409);
    const body = res.body as { error?: string; problem?: string };
    assert.deepEqual(
      { error: body.error, problem: body.problem },
      { error: 'funding_run_refused', problem: 'not_set_up' },
    );

    const answer = await api<FundingRunsResponse>('GET', '/api/funding/runs');
    assert.deepEqual(answer.runs, []);
  });

  it('answers 404 for a run that does not exist', async () => {
    const res = await raw('GET', '/api/funding/runs/00000000-0000-4000-8000-000000000000');
    assert.equal(res.status, 404);
    assert.equal((res.body as { error?: string }).error, 'funding_run_not_found');
  });

  it('refuses the runs without a session', async () => {
    forgetCookie();
    try {
      const res = await raw('GET', '/api/funding/runs');
      assert.equal(res.status, 401);
    } finally {
      await login();
    }
  });
});
