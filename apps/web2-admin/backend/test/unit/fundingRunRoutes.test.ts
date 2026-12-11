/**
 * The funding runs' routes over HTTP: the real router, session gate, cross-site check, password check and error mapping
 * on a random port, mounted as `src/api/server.ts` mounts them, with the run service a fake that records what it was
 * asked and the users and sessions in memory. `pnpm test`.
 *
 * Pinned here: every route is behind the session; the answers' statuses and shapes; what reaches the service from each
 * body, batch ids in lower case and the title trimmed; a body of the wrong shape is 400 `validation_error` with a
 * sentence and never reaches the service; a send asks for the acting user's own password first, 401 and then 429, and
 * an operation asks for none; an unknown run is 404 `funding_run_not_found`; a refusal is 409 `funding_run_refused`
 * with its problem, its sentence and, for `in_run`, the run that holds what the start named; and no answer carries the
 * password.
 */
import http from 'node:http';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  FUNDING_RUNS_FULL,
  FUNDING_RUNS_MAX,
  FUNDING_RUNS_PATH,
  type FundingRun,
  type FundingRunActionRequest,
  type FundingRunNeedsRequest,
  type FundingRunOperationRequest,
  type FundingRunsResponse,
  type FundingRunStartRequest,
  fundingRunActionsPath,
  fundingRunNeedsPath,
  fundingRunOperationPath,
  fundingRunPath,
  fundingRunSendPath,
} from '@streaming-monorepo/web2-admin-common';
import { LoginLimiter } from '@streaming-monorepo/web-auth';
import express from 'express';

import { errorHandler } from '../../src/api/middleware/errorHandler.js';
import { notFound } from '../../src/api/middleware/notFound.js';
import { createRequireAuth } from '../../src/api/middleware/requireAuth.js';
import { requireSameSite } from '../../src/api/middleware/requireSameSite.js';
import { createAuthRouter } from '../../src/api/routes/auth.js';
import { createFundingRunsRouter } from '../../src/api/routes/fundingRuns.js';
import type { OperatorActor } from '../../src/domain/actor.js';
import { AuthService } from '../../src/domain/auth/AuthService.js';
import { FundingRunNotFoundError, FundingRunRefusedError } from '../../src/domain/errors/index.js';
import type { FundingRuns } from '../../src/domain/funding/FundingRunService.js';

import {
  InMemoryCredentialRepository,
  InMemorySessionRepository,
  InMemoryUserRepository,
  TEST_SETUP,
} from './support/authFixtures.js';
import { type AuthTestApp, call, signIn } from './support/authTestApp.js';
import { InMemoryAuditLog } from './support/fakes.js';

const USERNAME = 'alice';
const PASSWORD = 'a-long-enough-password';
const WRONG = 'not-the-password';

const RUN_ID = '0b5e4a3c-1d2f-4a6b-8c9d-0e1f2a3b4c5d';
const OTHER_RUN_ID = '7c6d5e4f-3a2b-4c1d-9e8f-7a6b5c4d3e2f';
const BATCH = `0x${'ab'.repeat(32)}`;
const NODE = 'stage-1:node-1';

/** A run as the service answers it: what the routes pass on as it is. */
function aRun(id = RUN_ID): FundingRun {
  return {
    id,
    kind: 'archive_stamp',
    title: 'Buy an archive stamp',
    choice: { kind: 'archive_stamp', depth: 20, days: 30, label: null },
    state: 'open',
    step: 'confirm',
    waitingFor: null,
    needs: [],
    missing: [],
    unread: false,
    readError: null,
    sends: [],
    slow: false,
    operation: null,
    holds: [],
    failure: null,
    events: [{ kind: 'started', by: USERNAME, at: '2026-12-01T12:00:00.000Z' }],
    startedBy: USERNAME,
    startedByYou: true,
    startedAt: '2026-12-01T12:00:00.000Z',
    finishedAt: null,
    actions: ['operation', 'needs', 'cancel'],
  };
}

type Call =
  | { method: 'list'; viewer: OperatorActor }
  | { method: 'get'; viewer: OperatorActor; runId: string }
  | { method: 'start'; actor: OperatorActor; request: FundingRunStartRequest }
  | { method: 'needs'; actor: OperatorActor; runId: string; request: FundingRunNeedsRequest }
  | { method: 'send'; actor: OperatorActor; runId: string }
  | { method: 'operation'; actor: OperatorActor; runId: string; request: FundingRunOperationRequest }
  | { method: 'act'; actor: OperatorActor; runId: string; request: FundingRunActionRequest };

/** The run service, as the routes see it: it records each call, and throws `failWith` once when it is set. */
class FakeFundingRuns implements FundingRuns {
  readonly calls: Call[] = [];
  failWith: Error | null = null;

  private answer<T>(call: Call, value: T): Promise<T> {
    this.calls.push(call);
    const failure = this.failWith;
    this.failWith = null;
    return failure ? Promise.reject(failure) : Promise.resolve(value);
  }

  list(viewer: OperatorActor): Promise<FundingRunsResponse> {
    return this.answer({ method: 'list', viewer }, { runs: [aRun()], max: FUNDING_RUNS_MAX });
  }

  get(viewer: OperatorActor, runId: string): Promise<FundingRun> {
    return this.answer({ method: 'get', viewer, runId }, aRun(runId));
  }

  start(actor: OperatorActor, request: FundingRunStartRequest): Promise<FundingRun> {
    return this.answer({ method: 'start', actor, request }, aRun());
  }

  needs(actor: OperatorActor, runId: string, request: FundingRunNeedsRequest): Promise<FundingRun> {
    return this.answer({ method: 'needs', actor, runId, request }, aRun(runId));
  }

  send(actor: OperatorActor, runId: string): Promise<FundingRun> {
    return this.answer({ method: 'send', actor, runId }, { ...aRun(runId), step: 'sending' });
  }

  operation(actor: OperatorActor, runId: string, request: FundingRunOperationRequest): Promise<FundingRun> {
    return this.answer({ method: 'operation', actor, runId, request }, { ...aRun(runId), step: 'running' });
  }

  act(actor: OperatorActor, runId: string, request: FundingRunActionRequest): Promise<FundingRunsResponse> {
    return this.answer({ method: 'act', actor, runId, request }, { runs: [], max: FUNDING_RUNS_MAX });
  }
}

interface RunsTestApp extends AuthTestApp {
  runs: FakeFundingRuns;
  clock: { now: number };
}

async function startRunsTestApp(): Promise<RunsTestApp> {
  const clock = { now: 1_700_000_000_000 };
  const users = new InMemoryUserRepository();
  const sessions = new InMemorySessionRepository(users);
  const audit = new InMemoryAuditLog();
  const authService = new AuthService(
    users,
    sessions,
    new InMemoryCredentialRepository(users, sessions),
    audit,
    new LoginLimiter(() => clock.now),
  );
  const runs = new FakeFundingRuns();
  const requireAuth = createRequireAuth(authService);

  const app = express();
  app.use(requireSameSite);
  app.use(express.json({ limit: '256kb' }));
  app.use('/api/auth', createAuthRouter(authService, requireAuth));
  app.use(FUNDING_RUNS_PATH, createFundingRunsRouter({ fundingRuns: runs, authService, requireAuth }));
  app.use(notFound);
  app.use(errorHandler);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('test server did not report a port');

  return {
    url: `http://127.0.0.1:${address.port}`,
    authService,
    users,
    sessions,
    audit,
    runs,
    clock,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

let app: RunsTestApp;
let cookie: string;
let userId: string;

/** Every body answered during a test, so a test can prove none carried the password. */
const answered: unknown[] = [];

async function runsCall(method: string, path: string, body?: unknown, withCookie = true) {
  const res = await call(app, method, path, { cookie: withCookie ? cookie : null, body });
  answered.push(res.body);
  return res;
}

const ME = (): OperatorActor => ({ kind: 'operator', userId, username: USERNAME });

const START: FundingRunStartRequest = {
  choice: { kind: 'stamps', operation: 'topup', days: 7, batches: [{ nodeId: NODE, batchId: BATCH }] },
  title: 'Top up 1 batch',
  needs: [{ nodeId: NODE, fundPlur: '1000', noGas: true }],
};

/** The sentences of a 400 `validation_error`, after checking it is one. */
function sentencesOf(res: { status: number; body: unknown }): string[] {
  assert.equal(res.status, 400, JSON.stringify(res.body));
  const body = res.body as { error: string; errors: string[] };
  assert.equal(body.error, 'validation_error');
  return body.errors;
}

beforeEach(async () => {
  app = await startRunsTestApp();
  userId = (await app.authService.addUser(TEST_SETUP, USERNAME, PASSWORD)).id;
  cookie = (await signIn(app, USERNAME, PASSWORD)).cookie;
  answered.length = 0;
});

afterEach(async () => {
  assert.ok(!JSON.stringify(answered).includes(PASSWORD), 'no answer carries the password');
  assert.ok(!JSON.stringify(app.runs.calls).includes(PASSWORD), 'the service is never handed the password');
  assert.ok(!JSON.stringify(app.audit.entries).includes(PASSWORD), 'no audit row carries the password');
  await app.close();
});

describe('the session', () => {
  it('answers 401 for every route without one, and asks the service nothing', async () => {
    const routes: [string, string, unknown?][] = [
      ['GET', FUNDING_RUNS_PATH],
      ['POST', FUNDING_RUNS_PATH, START],
      ['GET', fundingRunPath(RUN_ID)],
      ['POST', fundingRunNeedsPath(RUN_ID), { needs: [] }],
      ['POST', fundingRunSendPath(RUN_ID), { password: PASSWORD }],
      ['POST', fundingRunOperationPath(RUN_ID), { kind: 'archive_stamp', request: {} }],
      ['POST', fundingRunActionsPath(RUN_ID), { action: 'cancel' }],
    ];
    for (const [method, path, body] of routes) {
      const res = await runsCall(method, path, body, false);
      assert.equal(res.status, 401, `${method} ${path}`);
    }
    assert.deepEqual(app.runs.calls, []);
  });
});

describe('GET /api/funding/runs', () => {
  it('answers the runs as the service read them for the viewer, not to be stored', async () => {
    const res = await fetch(`${app.url}${FUNDING_RUNS_PATH}`, { headers: { cookie } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), { runs: [aRun()], max: FUNDING_RUNS_MAX });
    assert.deepEqual(app.runs.calls, [{ method: 'list', viewer: ME() }]);
  });
});

describe('POST /api/funding/runs', () => {
  it('starts a run with 201, the batch ids in lower case and the title trimmed', async () => {
    const res = await runsCall('POST', FUNDING_RUNS_PATH, {
      ...START,
      title: '  Top up 1 batch ',
      choice: { ...START.choice, batches: [{ nodeId: NODE, batchId: `0x${'AB'.repeat(32)}` }] },
    });
    assert.equal(res.status, 201);
    assert.deepEqual(res.body, aRun());
    assert.deepEqual(app.runs.calls, [{ method: 'start', actor: ME(), request: START }]);
  });

  it('takes each kind of choice, and a run with nothing to fund', async () => {
    const choices = [
      { kind: 'stamps', operation: 'dilute', steps: 2, batches: [{ nodeId: NODE, batchId: BATCH }] },
      { kind: 'chequebooks', targetPlur: '10000000000000000', nodeIds: [NODE] },
      { kind: 'batch_purchase', purpose: 'catalogue', nodeId: NODE, depth: 22, immutable: true, days: 30 },
      { kind: 'archive_stamp', depth: 20, days: 30, label: 'Season 1' },
      { kind: 'archive_job', jobId: OTHER_RUN_ID, depth: 20, days: 30, label: null },
    ];
    for (const choice of choices) {
      const res = await runsCall('POST', FUNDING_RUNS_PATH, { choice, title: 'A run', needs: [] });
      assert.equal(res.status, 201, JSON.stringify(res.body));
    }
    assert.deepEqual(
      app.runs.calls.map((each) => (each.method === 'start' ? each.request.choice : null)),
      choices,
    );
  });

  it('refuses a body of the wrong shape with 400 and a sentence, and never asks the service', async () => {
    const cases: [unknown, string][] = [
      [{ ...START, choice: { kind: 'wallet' } }, 'choice.kind must be one of'],
      [
        { ...START, choice: { kind: 'stamps', operation: 'move', batches: [] } },
        'choice.operation must be topup or dilute',
      ],
      [{ ...START, choice: { ...START.choice, days: 0 } }, 'choice: days must be 1 or more'],
      [
        { ...START, choice: { ...START.choice, steps: 1 } },
        'choice: a top-up has kind, operation, days and batches alone',
      ],
      [{ ...START, choice: { ...START.choice, batches: [{ nodeId: NODE, batchId: '0x12' }] } }, 'batchId must be 0x'],
      [{ ...START, choice: { kind: 'chequebooks', targetPlur: '1', nodeIds: [NODE] } }, 'targetPlur must be at least'],
      [
        { ...START, choice: { kind: 'archive_job', jobId: 'job-1', depth: 20, days: 30, label: null } },
        'jobId must be a UUID',
      ],
      [{ ...START, choice: 'stamps' }, 'choice must be an object'],
      [{ ...START, title: '   ' }, 'title must be 1 to 120 characters'],
      [{ ...START, title: 'x'.repeat(121) }, 'title must be 1 to 120 characters'],
      [{ ...START, needs: [{ nodeId: NODE, fundPlur: 1000, noGas: false }] }, 'fundPlur'],
      [
        { ...START, needs: [{ nodeId: NODE, fundPlur: '0', noGas: false }] },
        'fundPlur must be a whole number of PLUR above 0',
      ],
      [
        {
          ...START,
          needs: [
            { nodeId: NODE, fundPlur: '1', noGas: false },
            { nodeId: NODE, fundPlur: '2', noGas: false },
          ],
        },
        'needs names a node once',
      ],
      [{ choice: START.choice, title: START.title }, 'needs is required'],
    ];
    for (const [body, sentence] of cases) {
      const sentences = sentencesOf(await runsCall('POST', FUNDING_RUNS_PATH, body));
      assert.ok(
        sentences.some((each) => each.includes(sentence)),
        `${JSON.stringify(body)}: ${JSON.stringify(sentences)} names "${sentence}"`,
      );
    }
    assert.deepEqual(app.runs.calls, []);
  });

  it('answers 409 limit with its sentence and no run when five runs are open', async () => {
    app.runs.failWith = new FundingRunRefusedError('limit', FUNDING_RUNS_FULL);
    const res = await runsCall('POST', FUNDING_RUNS_PATH, START);
    assert.equal(res.status, 409);
    assert.deepEqual(res.body, { error: 'funding_run_refused', problem: 'limit', message: FUNDING_RUNS_FULL });
  });

  it('answers 409 in_run with the run that holds what the start named', async () => {
    app.runs.failWith = new FundingRunRefusedError('in_run', 'A funding run holds this batch.', OTHER_RUN_ID);
    const res = await runsCall('POST', FUNDING_RUNS_PATH, START);
    assert.equal(res.status, 409);
    assert.deepEqual(res.body, {
      error: 'funding_run_refused',
      problem: 'in_run',
      message: 'A funding run holds this batch.',
      runId: OTHER_RUN_ID,
    });
  });
});

describe('GET /api/funding/runs/:id', () => {
  it('answers the run, the id read in lower case', async () => {
    const res = await runsCall('GET', `${FUNDING_RUNS_PATH}/${RUN_ID.toUpperCase()}`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, aRun());
    assert.deepEqual(app.runs.calls, [{ method: 'get', viewer: ME(), runId: RUN_ID }]);
  });

  it('answers 404 funding_run_not_found for a run the admin does not answer', async () => {
    app.runs.failWith = new FundingRunNotFoundError(RUN_ID);
    const res = await runsCall('GET', fundingRunPath(RUN_ID));
    assert.equal(res.status, 404);
    assert.deepEqual(res.body, { error: 'funding_run_not_found', id: RUN_ID });
  });

  it('refuses an id that is not a UUID with 400', async () => {
    assert.deepEqual(sentencesOf(await runsCall('GET', `${FUNDING_RUNS_PATH}/run-1`)), ['id must be a UUID']);
    assert.deepEqual(app.runs.calls, []);
  });
});

describe('POST /api/funding/runs/:id/needs', () => {
  it('passes the needs on and answers the run', async () => {
    const needs = [{ nodeId: NODE, fundPlur: null, noGas: true }];
    const res = await runsCall('POST', fundingRunNeedsPath(RUN_ID), { needs });
    assert.equal(res.status, 200);
    assert.deepEqual(app.runs.calls, [{ method: 'needs', actor: ME(), runId: RUN_ID, request: { needs } }]);
  });

  it('answers 409 not_now where the run does not stand at confirm', async () => {
    app.runs.failWith = new FundingRunRefusedError('not_now', 'The run is not at its confirm.');
    const res = await runsCall('POST', fundingRunNeedsPath(RUN_ID), { needs: [] });
    assert.equal(res.status, 409);
    assert.equal((res.body as { problem: string }).problem, 'not_now');
  });
});

describe('POST /api/funding/runs/:id/send', () => {
  it('checks the acting user’s password, then sends, with 202', async () => {
    const res = await runsCall('POST', fundingRunSendPath(RUN_ID), { password: PASSWORD });
    assert.equal(res.status, 202);
    assert.equal((res.body as FundingRun).step, 'sending');
    assert.deepEqual(app.runs.calls, [{ method: 'send', actor: ME(), runId: RUN_ID }]);
  });

  it('answers 401 invalid_credentials for a wrong password and never asks the service', async () => {
    const res = await runsCall('POST', fundingRunSendPath(RUN_ID), { password: WRONG });
    assert.equal(res.status, 401);
    assert.deepEqual(res.body, { error: 'invalid_credentials' });
    assert.deepEqual(app.runs.calls, []);
  });

  it('answers 429 too_many_attempts once locked out, the right password among them', async () => {
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      assert.equal((await runsCall('POST', fundingRunSendPath(RUN_ID), { password: WRONG })).status, 401);
    }
    const locked = await runsCall('POST', fundingRunSendPath(RUN_ID), { password: PASSWORD });
    assert.equal(locked.status, 429);
    assert.equal(locked.retryAfter, '60');
    assert.deepEqual(locked.body, { error: 'too_many_attempts', retryAfterSeconds: 60 });
    assert.deepEqual(app.runs.calls, []);

    app.clock.now += 60_000;
    assert.equal((await runsCall('POST', fundingRunSendPath(RUN_ID), { password: PASSWORD })).status, 202);
  });

  it('refuses a send with no password with 400', async () => {
    assert.deepEqual(sentencesOf(await runsCall('POST', fundingRunSendPath(RUN_ID), {})), ['password is required']);
    assert.deepEqual(app.runs.calls, []);
  });

  it('answers 409 turn while another send holds the brand wallet', async () => {
    app.runs.failWith = new FundingRunRefusedError('turn', 'Waits for another send from the brand wallet.');
    const res = await runsCall('POST', fundingRunSendPath(RUN_ID), { password: PASSWORD });
    assert.equal(res.status, 409);
    assert.deepEqual(res.body, {
      error: 'funding_run_refused',
      problem: 'turn',
      message: 'Waits for another send from the brand wallet.',
    });
  });
});

describe('POST /api/funding/runs/:id/operation', () => {
  it('asks for no password, and passes the operation’s own request on with 202', async () => {
    const request = {
      items: [
        {
          kind: 'topup',
          nodeId: NODE,
          batchId: BATCH,
          expectedDepth: 20,
          days: 7,
          pricePerChunkPerBlockPlur: '24000',
        },
      ],
    };
    const res = await runsCall('POST', fundingRunOperationPath(RUN_ID), { kind: 'stamps', request });
    assert.equal(res.status, 202);
    assert.equal((res.body as FundingRun).step, 'running');
    assert.deepEqual(app.runs.calls, [
      { method: 'operation', actor: ME(), runId: RUN_ID, request: { kind: 'stamps', request } },
    ]);
  });

  it('checks the password of an operation the brand wallet pays for, and never passes the password on', async () => {
    const added = `added:${BATCH}`;
    const request = {
      items: [
        {
          kind: 'topup',
          nodeId: added,
          batchId: BATCH,
          expectedDepth: 20,
          days: 7,
          pricePerChunkPerBlockPlur: '24000',
        },
      ],
    };
    assert.deepEqual(
      sentencesOf(await runsCall('POST', fundingRunOperationPath(RUN_ID), { kind: 'stamps', request })),
      ['password is required: the brand wallet pays for this operation'],
    );
    const wrong = await runsCall('POST', fundingRunOperationPath(RUN_ID), { kind: 'stamps', request, password: WRONG });
    assert.equal(wrong.status, 401);
    assert.deepEqual(app.runs.calls, []);

    const deposit = {
      kind: 'chequebooks',
      request: { targetPlur: '10000000000000000', items: [{ nodeId: 'stage-1:bee-gateway', availablePlur: '0' }] },
    };
    assert.equal((await runsCall('POST', fundingRunOperationPath(RUN_ID), deposit)).status, 400);

    const res = await runsCall('POST', fundingRunOperationPath(RUN_ID), {
      kind: 'stamps',
      request,
      password: PASSWORD,
    });
    assert.equal(res.status, 202);
    assert.equal(
      (await runsCall('POST', fundingRunOperationPath(RUN_ID), { ...deposit, password: PASSWORD })).status,
      202,
    );
    assert.deepEqual(app.runs.calls, [
      { method: 'operation', actor: ME(), runId: RUN_ID, request: { kind: 'stamps', request } },
      { method: 'operation', actor: ME(), runId: RUN_ID, request: deposit },
    ]);
  });

  it('reads each kind’s request with the schema of its own route', async () => {
    const operations = [
      {
        kind: 'chequebooks',
        request: { targetPlur: '10000000000000000', items: [{ nodeId: NODE, availablePlur: '0' }] },
      },
      {
        kind: 'batch_purchase',
        request: {
          purpose: 'rung',
          nodeId: NODE,
          depth: 22,
          immutable: false,
          days: 7,
          costPlur: '1000',
          replacesBatchId: BATCH,
        },
      },
      { kind: 'archive_stamp', request: { depth: 20, days: 30, label: null, costPlur: '1000' } },
      { kind: 'archive_job', request: { depth: 20, days: 30, label: 'Season 1', costPlur: '1000' } },
    ];
    for (const operation of operations) {
      const res = await runsCall('POST', fundingRunOperationPath(RUN_ID), operation);
      assert.equal(res.status, 202, JSON.stringify(res.body));
    }
    assert.deepEqual(
      app.runs.calls.map((each) => (each.method === 'operation' ? each.request : null)),
      operations,
    );
  });

  it('refuses a request its kind’s schema refuses, and an unknown kind, with 400', async () => {
    const cases: [unknown, string][] = [
      [{ kind: 'stamps', request: { items: [] } }, 'request: items must hold an operation'],
      [
        { kind: 'archive_stamp', request: { depth: 20, days: 1, label: null, costPlur: '1000' } },
        'request: days must be 2 or more',
      ],
      [{ kind: 'batch_purchase', request: { purpose: 'archive' } }, 'request: purpose must be rung or catalogue'],
      [{ kind: 'wallet', request: {} }, 'kind must be one of'],
      [{ kind: 'stamps' }, 'request is required'],
    ];
    for (const [body, sentence] of cases) {
      const sentences = sentencesOf(await runsCall('POST', fundingRunOperationPath(RUN_ID), body));
      assert.ok(
        sentences.some((each) => each.includes(sentence)),
        `${JSON.stringify(body)}: ${JSON.stringify(sentences)} names "${sentence}"`,
      );
    }
    assert.deepEqual(app.runs.calls, []);
  });

  it('answers 409 not_chosen for a request that names what the run did not choose', async () => {
    app.runs.failWith = new FundingRunRefusedError('not_chosen', 'The request names a batch the run did not choose.');
    const res = await runsCall('POST', fundingRunOperationPath(RUN_ID), {
      kind: 'archive_stamp',
      request: { depth: 20, days: 30, label: null, costPlur: '1000' },
    });
    assert.equal(res.status, 409);
    assert.equal((res.body as { problem: string }).problem, 'not_chosen');
  });
});

describe('POST /api/funding/runs/:id/actions', () => {
  it('passes cancel, end and dismiss on and answers the runs', async () => {
    for (const action of ['cancel', 'end', 'dismiss'] as const) {
      const res = await runsCall('POST', fundingRunActionsPath(RUN_ID), { action });
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { runs: [], max: FUNDING_RUNS_MAX });
    }
    assert.deepEqual(
      app.runs.calls.map((each) => (each.method === 'act' ? each.request.action : null)),
      ['cancel', 'end', 'dismiss'],
    );
  });

  it('refuses another action with 400', async () => {
    assert.deepEqual(sentencesOf(await runsCall('POST', fundingRunActionsPath(RUN_ID), { action: 'send' })), [
      'action must be cancel, end or dismiss',
    ]);
    assert.deepEqual(app.runs.calls, []);
  });

  it('answers 409 not_now for an action that does not apply where the run stands', async () => {
    app.runs.failWith = new FundingRunRefusedError('not_now', 'The run has moved: it cannot be cancelled now.');
    const res = await runsCall('POST', fundingRunActionsPath(RUN_ID), { action: 'cancel' });
    assert.equal(res.status, 409);
    assert.deepEqual(res.body, {
      error: 'funding_run_refused',
      problem: 'not_now',
      message: 'The run has moved: it cannot be cancelled now.',
    });
  });

  it('answers 404 for a run the admin does not answer', async () => {
    app.runs.failWith = new FundingRunNotFoundError(RUN_ID);
    const res = await runsCall('POST', fundingRunActionsPath(RUN_ID), { action: 'dismiss' });
    assert.equal(res.status, 404);
    assert.deepEqual(res.body, { error: 'funding_run_not_found', id: RUN_ID });
  });
});
