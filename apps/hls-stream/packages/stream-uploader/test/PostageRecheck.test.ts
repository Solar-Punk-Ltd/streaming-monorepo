/**
 * The postage batches read again after the boot, and the SRS publish webhook that refuses a new
 * broadcast while a rung's node answers that its batch cannot be stamped.
 *
 * ## The failure these cases pin
 *
 * The uploader read its batches once, at boot. A batch that expired while it ran was never read again,
 * so SRS admitted an encoder that authenticated, OBS streamed with no error, bee refused every segment,
 * and the viewer never showed the broadcast as live.
 *
 * Every clock is injected and stepped. Nothing here waits a minute or asserts a timing.
 */
import { BatchId, Duration, PostageBatch, Size } from '@ethersphere/bee-js';
import express from 'express';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createSrsEngine } from '../src/engines/srs.js';
import { AbrLadder, DEFAULT_LADDER_SPEC } from '../src/libs/AbrLadder.js';
import { AdminApiClient, AdminStreamDraft } from '../src/libs/AdminApiClient.js';
import { SINGLE_PUBLISHER } from '../src/libs/BeePublisherPool.js';
import { StampedPublisher } from '../src/libs/PostageGate.js';
import { PostageRecheck } from '../src/libs/PostageRecheck.js';
import { MEDIA_TYPE_VIDEO } from '../src/types.js';
import { derivePublishKey } from '../src/utils/publishKey.js';

import { FakeClock } from './helpers/fakeClock.js';
import { makeFakeOrchestrator, makeTestOrchestrator } from './helpers/fakes.js';
import { listenOnLoopback } from './helpers/loopbackServer.js';

const RECHECK_MS = 60_000;
const MAX_UTILIZATION = 0.9;
const HEALTHY_TTL_S = 7 * 24 * 3_600;
const BUCKET_DEPTH = 16;
const DEPTH = 24;
const STAMP_720P = 'b'.repeat(64);
const STAMP_1080P = 'c'.repeat(64);

/**
 * A batch as bee-js hands one over, typed as the library's own `PostageBatch`, the same way
 * `PostageGate.test.ts` builds one and for the same reason: bee's HTTP names are not what a caller sees.
 */
function batch(over: Partial<PostageBatch> = {}): PostageBatch {
  const usage = over.usage ?? 0.1;
  return {
    batchID: new BatchId('a'.repeat(64)),
    utilization: Math.round(usage * 2 ** (DEPTH - BUCKET_DEPTH)),
    usable: true,
    label: 'test',
    depth: DEPTH,
    amount: '58878000' as PostageBatch['amount'],
    bucketDepth: BUCKET_DEPTH,
    blockNumber: 1,
    immutableFlag: true,
    duration: Duration.fromSeconds(HEALTHY_TTL_S),
    usage,
    usageText: `${Math.round(usage * 100)}%`,
    size: Size.fromBytes(1),
    remainingSize: Size.fromBytes(1),
    theoreticalSize: Size.fromBytes(1),
    calculateSize: () => Size.fromBytes(1),
    calculateRemainingSize: () => Size.fromBytes(1),
    ...over,
  };
}

/** What bee-js throws for an answer the node gave with this status. */
function answered(status: number, message: string): Error {
  return Object.assign(new Error(message), { name: 'BeeResponseError', status });
}

/** A node whose batch answers whatever `answer` is at the moment of each read, and counts the reads. */
interface FakeNode {
  answer: unknown;
  reads: number;
  /** Set to hold a read open until the test releases it. */
  hold: Promise<void> | null;
}

function fakeNode(answer: unknown = batch()): FakeNode {
  return { answer, reads: 0, hold: null };
}

function publisher(rung: string, url: string, stamp: string, node: FakeNode): StampedPublisher {
  return {
    rung,
    url,
    stamp,
    bee: {
      stamp: {
        get: async () => {
          node.reads += 1;
          if (node.hold !== null) {
            await node.hold;
          }
          if (node.answer instanceof Error) {
            throw node.answer;
          }
          return node.answer as PostageBatch;
        },
      },
    },
  };
}

interface Logged {
  warn: string[];
  info: string[];
  debug: string[];
}

function recorder() {
  const logged: Logged = { warn: [], info: [], debug: [] };
  const logger = {
    info: (message: string) => logged.info.push(message),
    warn: (message: string) => logged.warn.push(message),
    debug: (message: string) => logged.debug.push(message),
  };
  return { logger, logged };
}

/** Lets a read the timer started finish: the fake node answers within a few turns of the event loop. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 5; turn++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function recheckOver(publishers: readonly StampedPublisher[], clock = new FakeClock()) {
  const { logger, logged } = recorder();
  const recheck = new PostageRecheck({
    publishers,
    maxUtilization: MAX_UTILIZATION,
    logger,
    intervalMs: RECHECK_MS,
    clock,
  });
  return { recheck, clock, logged };
}

describe('PostageRecheck', () => {
  it('refuses nothing before it has read, and nothing while every batch can be stamped', async () => {
    const node = fakeNode();
    const { recheck } = recheckOver([publisher('720p', 'http://rung-720p.test:1633', STAMP_720P, node)]);

    assert.equal(recheck.refusal(), null, 'nothing has been read yet');
    recheck.start();
    await settle();

    assert.equal(node.reads, 1, 'the first read runs at start');
    assert.equal(recheck.refusal(), null);
    recheck.stop();
  });

  const refusing: { name: string; answer: unknown; reason: RegExp }[] = [
    { name: 'it is not usable', answer: batch({ usable: false }), reason: /is not usable/ },
    {
      name: 'its time has run out, which bee-js reports as one second',
      answer: batch({ duration: Duration.fromSeconds(1) }),
      reason: /has expired/,
    },
    {
      name: 'its node does not hold it, a 404',
      answer: answered(404, 'issuer does not exist'),
      reason: /is not held by its node/,
    },
    {
      name: 'it is immutable and over the utilization ceiling',
      answer: batch({ usage: 0.95, immutableFlag: true }),
      reason: /immutable and 95\.0% full, over the 90\.0% ceiling/,
    },
  ];

  for (const { name, answer, reason } of refusing) {
    it(`refuses a new broadcast once a rung's node answers that its batch cannot be stamped: ${name}`, async () => {
      const node = fakeNode();
      const { recheck, clock, logged } = recheckOver([
        publisher('720p', 'http://rung-720p.test:1633', STAMP_720P, node),
      ]);
      recheck.start();
      await settle();
      assert.equal(recheck.refusal(), null);

      node.answer = answer;
      await clock.advance(RECHECK_MS);
      await settle();

      const refusal = recheck.refusal();
      assert.ok(refusal !== null, 'a batch that cannot be stamped refuses');
      assert.match(refusal, /^rung 720p: batch /);
      assert.match(refusal, reason);
      assert.equal(logged.warn.length, 1, 'the change is said once, as a warning');

      await clock.advance(RECHECK_MS);
      await settle();
      assert.equal(logged.warn.length, 1, 'the same refusal a minute later is not news');
      recheck.stop();
    });
  }

  it('does not refuse a batch that can still carry a broadcast: a mutable one over the ceiling, one with an hour left', async () => {
    const mutableFull = fakeNode(batch({ usage: 0.99, immutableFlag: false }));
    const hourLeft = fakeNode(batch({ duration: Duration.fromSeconds(3_600) }));
    const { recheck } = recheckOver([
      publisher('720p', 'http://rung-720p.test:1633', STAMP_720P, mutableFull),
      publisher('1080p', 'http://rung-1080p.test:1633', STAMP_1080P, hourLeft),
    ]);

    recheck.start();
    await settle();

    assert.equal(recheck.refusal(), null);
    recheck.stop();
  });

  it('refuses nothing for a node that could not be read: a 5xx, a transport failure, an answer with nothing in it', async () => {
    const serverError = fakeNode(answered(502, 'bad gateway'));
    const refused = fakeNode(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
    const empty = fakeNode({});
    const { recheck } = recheckOver([
      publisher('480p', 'http://rung-480p.test:1633', 'd'.repeat(64), serverError),
      publisher('720p', 'http://rung-720p.test:1633', STAMP_720P, refused),
      publisher('1080p', 'http://rung-1080p.test:1633', STAMP_1080P, empty),
    ]);

    recheck.start();
    await settle();

    assert.equal(recheck.refusal(), null);
    recheck.stop();
  });

  it('clears a rung once a read finds its batch stamping again, or once its node can no longer be read', async () => {
    const node720 = fakeNode(batch({ usable: false }));
    const node1080 = fakeNode(batch({ usable: false }));
    const { recheck, clock, logged } = recheckOver([
      publisher('720p', 'http://rung-720p.test:1633', STAMP_720P, node720),
      publisher('1080p', 'http://rung-1080p.test:1633', STAMP_1080P, node1080),
    ]);
    recheck.start();
    await settle();
    assert.match(recheck.refusal() ?? '', /^rung 720p: .*; rung 1080p: /);

    node720.answer = batch();
    node1080.answer = answered(503, 'service unavailable');
    await clock.advance(RECHECK_MS);
    await settle();

    assert.equal(recheck.refusal(), null, 'each read replaces the last verdict whole');
    assert.ok(logged.info.some((line) => /rung 720p, rung 1080p no longer refuses/.test(line)));
    recheck.stop();
  });

  it('names a single-node deployment as the node, and reads a batch two rungs share once a pass', async () => {
    const shared = fakeNode(batch({ usable: false }));
    const { recheck, clock } = recheckOver([
      publisher(SINGLE_PUBLISHER, 'http://node.test:1633', STAMP_720P, shared),
      publisher(SINGLE_PUBLISHER, 'http://node.test:1633', STAMP_720P, shared),
    ]);
    recheck.start();
    await settle();
    assert.equal(shared.reads, 1);
    assert.match(recheck.refusal() ?? '', /^the node: batch /);

    await clock.advance(RECHECK_MS);
    await settle();
    assert.equal(shared.reads, 2, 'one read per interval');
    recheck.stop();
  });

  it('starts the next read only once the last has answered, so two never overlap', async () => {
    const node = fakeNode();
    let release: () => void = () => {};
    node.hold = new Promise((resolve) => {
      release = resolve;
    });
    const { recheck, clock } = recheckOver([publisher('720p', 'http://rung-720p.test:1633', STAMP_720P, node)]);
    recheck.start();
    await settle();

    await clock.advance(RECHECK_MS * 3);
    await settle();
    assert.equal(node.reads, 1, 'no second read while the first is open');

    node.hold = null;
    release();
    await settle();
    await clock.advance(RECHECK_MS);
    await settle();
    assert.equal(node.reads, 2);
    recheck.stop();
  });

  it('stops reading on stop(), and a read in flight when it stops changes nothing', async () => {
    const node = fakeNode();
    const { recheck, clock } = recheckOver([publisher('720p', 'http://rung-720p.test:1633', STAMP_720P, node)]);
    recheck.start();
    await settle();

    let release: () => void = () => {};
    node.hold = new Promise((resolve) => {
      release = resolve;
    });
    node.answer = batch({ usable: false });
    await clock.advance(RECHECK_MS);
    await settle();
    assert.equal(node.reads, 2, 'a second read is in flight');

    recheck.stop();
    release();
    await settle();
    assert.equal(recheck.refusal(), null, 'the read that finished after stop() changed nothing');

    await clock.advance(RECHECK_MS * 5);
    await settle();
    assert.equal(node.reads, 2, 'no read after stop()');
  });
});

// ---------------------------------------------------------------------------------------------------

const SRS_TOKEN = 'srs-webhook-token-0123456789abcdef';
const PUBLISH_SECRET = 'publish-key-secret-0123456789abcdef';
const APP = 'video';
const STREAM = '5f0c7b9e-3a1d-4e8f-9b2c-6d4a1e7f0c3b';
const STREAM_ID = `${APP}/${STREAM}`;
const OTHER_STREAM = '6a1d8c0f-4b2e-4f9a-8c3d-7e5b2f8a1d4c';
const BROADCASTER = '203.0.113.10';
const LADDER_SPEC = '720p:1280:720:2800 360p:640:360:700';
const ABR_VHOST = 'abr';
const INGEST_VHOST = '__defaultVhost__';
const FEED_OWNER = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const DECLARED_KEY = 'declared-publish-key-0123456789';

interface SrsBody {
  action: 'on_publish' | 'on_unpublish';
  app: string;
  stream: string;
  vhost: string;
  ip?: string;
  param?: string;
  client_id?: string;
}

interface Harness {
  /** The SRS answer for each body posted: 0 admits, 1 refuses. */
  post: (body: SrsBody) => Promise<number>;
  starts: string[];
  /** What the orchestrator says about whether it still holds a broadcast, per id. */
  held: Set<string>;
  /** Moves the batch's answer and has the recheck read it. */
  batchAnswers: (answer: unknown) => Promise<void>;
}

/** An admin that has declared `STREAM` with `DECLARED_KEY` under this deployment's feed key. */
function adminAnswering(): AdminApiClient {
  const draft: AdminStreamDraft = {
    id: 'str_01HZY',
    topic: STREAM,
    owner: FEED_OWNER,
    mediaType: MEDIA_TYPE_VIDEO,
    title: 'A declared broadcast',
    status: 'draft',
    publishKey: DECLARED_KEY,
  };
  const fetcher = (async (_input: string | URL | Request, init?: RequestInit) =>
    (init?.method ?? 'GET') === 'POST'
      ? new Response('{}', { status: 200 })
      : new Response(JSON.stringify(draft), { status: 200 })) as typeof globalThis.fetch;
  return new AdminApiClient({ baseUrl: 'http://admin.test:9877', token: 'admin-api-token-0123456789abcdef', fetcher });
}

/**
 * The SRS engine over a fake orchestrator, with the real `PostageRecheck` reading one rung's batch
 * through a fake node, wired the way `index.ts` wires the two.
 */
async function withSrs(
  options: { ladder?: boolean; admin?: boolean },
  drive: (harness: Harness) => Promise<void>,
): Promise<void> {
  const node = fakeNode();
  const clock = new FakeClock();
  const { recheck } = recheckOver([publisher('720p', 'http://rung-720p.test:1633', STAMP_720P, node)], clock);
  recheck.start();
  await settle();

  const starts: string[] = [];
  const held = new Set<string>();
  const orchestrator = makeFakeOrchestrator({
    startStream: (streamId: string) => {
      starts.push(streamId);
      return true;
    },
    holdsBroadcast: (streamId: string) => held.has(streamId),
  });
  const engine = createSrsEngine('/srv/media', {
    webhookToken: SRS_TOKEN,
    publishKeySecret: PUBLISH_SECRET,
    ...(options.admin ? { adminApi: adminAnswering(), signerOwner: FEED_OWNER } : {}),
    ...(options.ladder ? { abr: { vhost: ABR_VHOST, ladder: AbrLadder.parse(LADDER_SPEC) } } : {}),
    publishRefusal: () => recheck.refusal(),
  });
  const app = express();
  app.use(express.json());
  app.use(engine.prefix, engine.createRouter(orchestrator));
  const { server, baseUrl } = await listenOnLoopback(app);

  const post = async (body: SrsBody): Promise<number> => {
    const response = await fetch(`${baseUrl}${engine.prefix}/streams?token=${SRS_TOKEN}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return (await response.json()) as number;
  };
  const batchAnswers = async (answer: unknown) => {
    node.answer = answer;
    await clock.advance(RECHECK_MS);
    await settle();
  };

  try {
    await drive({ post, starts, held, batchAnswers });
  } finally {
    recheck.stop();
    server.close();
    engine.stopIngest?.();
  }
}

const keyFor = (stream: string) => `?key=${derivePublishKey(PUBLISH_SECRET, `${APP}/${stream}`)}`;

const publish = (stream = STREAM, extra: Partial<SrsBody> = {}): SrsBody => ({
  action: 'on_publish',
  app: APP,
  stream,
  vhost: INGEST_VHOST,
  ip: BROADCASTER,
  param: keyFor(stream),
  client_id: 'c-1',
  ...extra,
});

const EXPIRED = batch({ duration: Duration.fromSeconds(1) });
const ACCEPT = 0;
const REJECT = 1;

describe('the SRS publish webhook while a batch cannot be stamped', () => {
  it('refuses a new single publish once a batch expires after the boot, and starts nothing', async () => {
    await withSrs({}, async ({ post, starts, batchAnswers }) => {
      assert.equal(await post(publish()), ACCEPT, 'a batch that stamps admits the broadcast');

      await batchAnswers(EXPIRED);
      assert.equal(await post(publish(OTHER_STREAM)), REJECT, 'a new broadcast is refused');
      assert.deepEqual(starts, [STREAM_ID], 'nothing started for the refused publish');
    });
  });

  it('refuses a new ladder source publish once a batch expires after the boot', async () => {
    await withSrs({ ladder: true }, async ({ post, batchAnswers }) => {
      await batchAnswers(EXPIRED);
      assert.equal(await post(publish()), REJECT);
    });
  });

  it('refuses a new publish in admin mode too, once its declaration authenticates', async () => {
    await withSrs({ admin: true }, async ({ post, starts, batchAnswers }) => {
      assert.equal(await post(publish(STREAM, { param: `?key=${DECLARED_KEY}` })), ACCEPT, 'admitted while it stamps');

      await batchAnswers(EXPIRED);
      assert.equal(await post(publish(STREAM, { param: `?key=${DECLARED_KEY}`, client_id: 'c-2' })), REJECT);
      assert.deepEqual(starts, [STREAM_ID]);
    });
  });

  it('admits a publish that resumes a broadcast the uploader still holds, and cuts nothing', async () => {
    await withSrs({}, async ({ post, starts, held, batchAnswers }) => {
      assert.equal(await post(publish()), ACCEPT);
      held.add(STREAM_ID);

      await batchAnswers(EXPIRED);
      assert.equal(await post(publish(STREAM, { client_id: 'c-2' })), ACCEPT, 'the encoder back inside the window');
      assert.deepEqual(starts, [STREAM_ID, STREAM_ID]);
    });
  });

  it('admits a ladder source taking over a connection SRS still holds, and the rungs it transcodes from loopback', async () => {
    await withSrs({ ladder: true }, async ({ post, starts, batchAnswers }) => {
      assert.equal(await post(publish()), ACCEPT, 'the source authenticates while the batch stamps');

      await batchAnswers(EXPIRED);
      assert.equal(await post(publish(STREAM, { client_id: 'c-2' })), ACCEPT, 'a takeover of the held source');
      assert.equal(
        await post({ action: 'on_publish', app: APP, stream: `${STREAM}_720p`, vhost: ABR_VHOST, ip: '127.0.0.1' }),
        ACCEPT,
        'a rung from loopback is untouched',
      );
      assert.deepEqual(starts, [`${STREAM_ID}_720p`]);
    });
  });

  it('admits a new broadcast again once the batch stamps', async () => {
    await withSrs({}, async ({ post, batchAnswers }) => {
      await batchAnswers(EXPIRED);
      assert.equal(await post(publish()), REJECT);

      await batchAnswers(batch());
      assert.equal(await post(publish()), ACCEPT);
    });
  });

  it('admits a new broadcast while the node could not be read, whatever it said before', async () => {
    await withSrs({}, async ({ post, batchAnswers }) => {
      await batchAnswers(EXPIRED);
      await batchAnswers(answered(504, 'gateway timeout'));
      assert.equal(await post(publish()), ACCEPT);
    });
  });
});

describe('StreamOrchestrator.holdsBroadcast, which tells a resume from a new broadcast', () => {
  it('holds a live session, and a ladder base while any of its rungs is live, and nothing else', () => {
    const orchestrator = makeTestOrchestrator({ ladder: AbrLadder.parse(DEFAULT_LADDER_SPEC) });
    const base = 'video/ladder-base';

    assert.equal(orchestrator.holdsBroadcast(base), false, 'nothing has started');
    assert.equal(orchestrator.startStream(`${base}_720p`, MEDIA_TYPE_VIDEO), true);

    assert.equal(orchestrator.holdsBroadcast(`${base}_720p`), true, 'the rung itself');
    assert.equal(orchestrator.holdsBroadcast(base), true, 'its source, which a returning encoder publishes');
    assert.equal(orchestrator.holdsBroadcast('video/another-base'), false);
  });

  it('does not hold a session that is finalizing, since a publish on its id starts a broadcast of its own', async () => {
    const orchestrator = makeTestOrchestrator();
    const streamId = 'video/single-broadcast';
    orchestrator.startStream(streamId, MEDIA_TYPE_VIDEO);
    assert.equal(orchestrator.holdsBroadcast(streamId), true);

    const stopping = orchestrator.stopStream(streamId);
    assert.equal(orchestrator.holdsBroadcast(streamId), false, 'draining');
    await stopping;
    assert.equal(orchestrator.holdsBroadcast(streamId), false, 'ended');
  });
});
