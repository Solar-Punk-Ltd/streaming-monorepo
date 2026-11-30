/**
 * An upload stream, against the in-memory store: created with its mark and no stage, refused what no upload stream
 * takes, closed to every uploader, and published as a recording once it holds one. Unit test, no database.
 * `pnpm test`. docs/architecture/vod-upload.md.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  UPLOAD_STREAM_ERROR,
  UPLOAD_STREAM_REFUSALS,
  type FeedStreamEntry,
  type StreamStatus,
} from '@streaming-monorepo/web2-admin-common';

import { errorHandler } from '../../src/api/middleware/errorHandler.js';
import { toStream } from '../../src/api/presenters.js';
import { MediaTypeLockedError, StageRequiredError, UploadStreamError } from '../../src/domain/errors/index.js';
import { FakeFeedGateway } from '../../src/domain/FakeFeedGateway.js';
import type { FeedIdentity } from '../../src/domain/feedIdentity.js';
import { IngestService } from '../../src/domain/IngestService.js';
import { PublishService } from '../../src/domain/PublishService.js';
import { recordingJudgeInputOf } from '../../src/domain/recordings/recordingReads.js';
import { restartUntilOf, StreamFinishService } from '../../src/domain/StreamFinishService.js';
import { StreamService, type UploadStreamValues } from '../../src/domain/StreamService.js';
import { isOpenToUploader } from '../../src/domain/streamState.js';

import {
  FakeFeedWriteLog,
  FakeRenditionStore,
  FakeStreamStore,
  InMemoryAuditLog,
  noCatalogueStamp,
  streamRow,
  TEST_OPERATOR,
  TEST_OWNER,
} from './support/fakes.js';
import { STAGE_ID, stagesWithMain } from './support/stageFakes.js';

const feed: FeedIdentity = {
  owner: TEST_OWNER,
  topic: 'swarm-stream',
  topicHex: 'cfbbc155d709547b198638d0fb11d733359561538d8bd606a9ab257354d13bcc',
};

const FORM: UploadStreamValues = {
  title: 'A recorded talk',
  description: 'The talk, as the camera recorded it.',
  tags: ['talks'],
  scheduledStartTime: '2026-10-01T09:00:00.000Z',
};

/** A stage with a key of its own, so an owner taken from it would show. */
const STAGE_OWNER = 'ab'.repeat(20);

function setup() {
  const renditions = new FakeRenditionStore();
  const store = new FakeStreamStore(renditions);
  const audit = new InMemoryAuditLog();
  const gateway = new FakeFeedGateway();
  const stages = stagesWithMain(undefined, { owner: `0x${STAGE_OWNER}` });
  const streams = new StreamService(store, stages, feed, audit);
  const publish = new PublishService(
    store,
    renditions,
    stages,
    new FakeFeedWriteLog(),
    gateway,
    noCatalogueStamp(),
    feed,
    audit,
  );
  const ingest = new IngestService(store, stages, audit);
  const finish = new StreamFinishService(store, ingest, audit, 30, () => 'f'.repeat(32));
  return { store, audit, gateway, streams, publish, ingest, finish };
}

/** What the import's last step leaves on the row: the slot of the recording, its length and when it was written. */
const RECORDING = { manifest_index: 0, duration_seconds: 61, ended_at: new Date('2026-10-01T10:00:00.000Z') };

const entriesOf = (gateway: FakeFeedGateway): FeedStreamEntry[] =>
  (gateway.writes.at(-1)?.entries ?? []) as FeedStreamEntry[];

async function refusal(run: () => Promise<unknown>): Promise<UploadStreamError> {
  try {
    await run();
  } catch (error) {
    assert.ok(error instanceof UploadStreamError, `expected an UploadStreamError, got ${String(error)}`);
    return error;
  }
  return assert.fail('expected a refusal');
}

describe('creating an upload stream', () => {
  it('marks the row, gives it no stage, makes it video and signs it as the brand key', async () => {
    const { streams, audit } = setup();

    const created = await streams.createUpload(TEST_OPERATOR, FORM);

    assert.equal(created.upload, true);
    assert.equal(created.test, false);
    assert.equal(created.stage_id, null);
    assert.equal(created.media_type, 'video');
    assert.equal(created.owner, TEST_OWNER);
    assert.equal(created.status, 'draft');
    assert.equal(created.manifest_index, null);
    assert.equal(created.title, FORM.title);
    assert.deepEqual(created.tags, ['talks']);
    assert.equal(created.scheduled_start_time?.toISOString(), FORM.scheduledStartTime);

    const [entry] = audit.withAction('stream.create');
    assert.equal(entry?.streamId, created.id);
    assert.deepEqual(entry?.details, { title: FORM.title, mediaType: 'video', stageId: null, upload: true });
  });

  it('shows the mark on the stream the console reads, and none on a broadcast stream', async () => {
    const { streams } = setup();
    const created = await streams.createUpload(TEST_OPERATOR, FORM);

    assert.equal(toStream(created).upload, true);
    assert.equal(toStream(created).stageId, null);
    assert.equal(toStream(streamRow()).upload, false);
  });

  it('records the mark on its delete', async () => {
    const { streams, audit } = setup();
    const created = await streams.createUpload(TEST_OPERATOR, FORM);

    await streams.remove(TEST_OPERATOR, created.id);

    assert.deepEqual(audit.withAction('stream.delete')[0]?.details, { title: FORM.title, upload: true });
  });
});

describe('what an upload stream refuses', () => {
  it('refuses a stage in an edit, and keeps its owner', async () => {
    const { streams, store } = setup();
    const created = await streams.createUpload(TEST_OPERATOR, FORM);

    const error = await refusal(() =>
      streams.update(TEST_OPERATOR, created.id, { ...FORM, mediaType: 'video', stageId: STAGE_ID }),
    );

    assert.equal(error.action, 'stage');
    assert.equal(error.message, UPLOAD_STREAM_REFUSALS.stage);
    const row = await store.findById(created.id);
    assert.equal(row?.stage_id, null);
    assert.equal(row?.owner, TEST_OWNER);
  });

  it('takes an edit that names no stage', async () => {
    const { streams } = setup();
    const created = await streams.createUpload(TEST_OPERATOR, FORM);

    const named = await streams.update(TEST_OPERATOR, created.id, {
      ...FORM,
      title: 'A better title',
      mediaType: 'video',
      stageId: null,
    });
    const left = await streams.update(TEST_OPERATOR, created.id, { ...FORM, title: 'A third', mediaType: 'video' });

    assert.equal(named.title, 'A better title');
    assert.equal(left.title, 'A third');
    assert.equal(left.stage_id, null);
  });

  it('stays video, as a draft too', async () => {
    const { streams } = setup();
    const created = await streams.createUpload(TEST_OPERATOR, FORM);

    await assert.rejects(
      streams.update(TEST_OPERATOR, created.id, { ...FORM, mediaType: 'audio' }),
      MediaTypeLockedError,
    );
  });

  it('refuses Rotate key and leaves the key as it was', async () => {
    const { streams, ingest, store, audit } = setup();
    const created = await streams.createUpload(TEST_OPERATOR, FORM);

    const error = await refusal(() => ingest.rotateKey(TEST_OPERATOR, created.id));

    assert.equal(error.action, 'key');
    assert.equal((await store.findById(created.id))?.publish_key, created.publish_key);
    assert.equal(audit.withAction('stream.key.rotate').length, 0);
  });

  it('refuses Finish once it is a recording, and the sweep leaves it alone', async () => {
    const { streams, finish, store, audit } = setup();
    const created = await streams.createUpload(TEST_OPERATOR, FORM);
    store.add({ ...created, ...RECORDING, status: 'vod' });

    const error = await refusal(() => finish.finish(TEST_OPERATOR, created.id));
    const swept = await finish.finishEnded();

    assert.equal(error.action, 'key');
    assert.equal(swept, 0);
    const row = await store.findById(created.id);
    assert.equal(row?.publish_key, created.publish_key);
    assert.equal(row?.finished_at, null);
    assert.equal(audit.withAction('stream.finish.window').length, 0);
  });

  it('has no restart window', () => {
    const recorded = streamRow({ ...RECORDING, status: 'vod', ended_at: new Date() });

    assert.notEqual(restartUntilOf(recorded, 30), null);
    assert.equal(restartUntilOf({ ...recorded, upload: true }, 30), null);
    assert.equal(toStream({ ...recorded, upload: true, stage_id: null }).restartUntil, null);
  });

  it('answers 409 upload_stream with the action and its sentence', () => {
    let status = 0;
    let body: unknown = null;
    const res = {
      status(code: number) {
        status = code;
        return this;
      },
      json(value: unknown) {
        body = value;
        return this;
      },
    };

    errorHandler(
      new UploadStreamError('00000000-0000-4000-8000-000000000001', 'publish'),
      {} as never,
      res as never,
      () => {},
    );

    assert.equal(status, 409);
    assert.deepEqual(body, { error: UPLOAD_STREAM_ERROR, action: 'publish', message: UPLOAD_STREAM_REFUSALS.publish });
  });
});

describe('an upload stream and the uploaders', () => {
  it('is open to no uploader, in every status', () => {
    const statuses: StreamStatus[] = ['draft', 'publishing', 'published', 'live', 'vod'];
    for (const status of statuses) {
      assert.equal(isOpenToUploader({ status, test: false, stage_id: null, upload: true }), false, status);
      // Whatever a row says of a stage: the mark alone closes it.
      assert.equal(isOpenToUploader({ status, test: false, stage_id: STAGE_ID, upload: true }), false, status);
    }
    assert.equal(isOpenToUploader({ status: 'vod', test: false, stage_id: STAGE_ID, upload: false }), true);
    assert.equal(isOpenToUploader({ status: 'vod', test: false, stage_id: STAGE_ID }), true);
  });
});

describe('publishing an upload stream', () => {
  it('is refused while it holds no recording, with nothing written', async () => {
    const { streams, publish, gateway, store } = setup();
    const created = await streams.createUpload(TEST_OPERATOR, FORM);

    const error = await refusal(() => publish.publish(TEST_OPERATOR, created.id));

    assert.equal(error.action, 'publish');
    assert.equal(gateway.writes.length, 0);
    assert.equal((await store.findById(created.id))?.status, 'draft');
  });

  it('lists it as a recording once it holds one, with no stage, under the brand key', async () => {
    const { streams, publish, gateway, store } = setup();
    const created = await streams.createUpload(TEST_OPERATOR, FORM);
    store.add({ ...created, ...RECORDING });

    const outcome = await publish.publish(TEST_OPERATOR, created.id);

    assert.equal(outcome.stream.status, 'vod');
    assert.equal(outcome.stream.stage_id, null);
    assert.equal(outcome.stream.owner, TEST_OWNER);
    const [entry] = entriesOf(gateway);
    assert.equal(entry?.owner, TEST_OWNER);
    assert.equal(entry?.topic, created.topic);
    assert.equal(entry?.state, 'vod');
    assert.equal(entry?.index, 0);
    assert.equal(entry?.duration, 61);
  });

  it('comes off the catalogue as a draft that keeps its recording, and goes back on', async () => {
    const { streams, publish, store } = setup();
    const created = await streams.createUpload(TEST_OPERATOR, FORM);
    store.add({ ...created, ...RECORDING });
    await publish.publish(TEST_OPERATOR, created.id);

    const off = await publish.unpublish(TEST_OPERATOR, created.id);
    const on = await publish.publish(TEST_OPERATOR, created.id);

    assert.equal(off.stream.status, 'draft');
    assert.equal(off.stream.manifest_index, 0);
    assert.equal(on.stream.status, 'vod');
  });

  it('still asks a broadcast stream with no stage for one', async () => {
    const { publish, store } = setup();
    const row = store.add(streamRow({ stage_id: null }));

    await assert.rejects(publish.publish(TEST_OPERATOR, row.id), StageRequiredError);
  });
});

describe('an upload stream and the recordings check', () => {
  it('is judged as any recording: no test mark, no restart window', async () => {
    const recorded = streamRow({ ...RECORDING, status: 'vod', upload: true, stage_id: null, ended_at: new Date() });

    const input = recordingJudgeInputOf(recorded, new Set(), 30, new Map());

    assert.deepEqual(input, { status: 'vod', restartUntil: null, hasOpenJob: false, test: false, unlisted: false });
  });
});
