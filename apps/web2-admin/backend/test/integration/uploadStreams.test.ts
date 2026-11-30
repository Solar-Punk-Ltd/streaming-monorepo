/**
 * An upload stream against the RUNNING backend and its database: created in the console with its mark and no stage,
 * refused what no upload stream takes, closed to the stage's uploader, and published as a recording once it holds
 * one. See README.md for how the suite runs.
 *
 * No import runs here. Its last step is stood in for by the statement it makes on the stream's row: the slot of the
 * recording, its length and when it was written.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import {
  UPLOAD_STREAM_ERROR,
  UPLOAD_STREAM_REFUSALS,
  UPLOAD_STREAMS_PATH,
  streamArchivePath,
  type PublishResult,
  type Stream,
  type UploadStreamRefusal,
} from '@streaming-monorepo/web2-admin-common';
import pg from 'pg';

import { StreamRepository } from '../../src/domain/StreamRepository.js';
import { STAGE_ID } from '../unit/support/stageFakes.js';

import {
  api,
  login,
  raw,
  registerStage,
  releaseStack,
  requireStack,
  stack,
  UPLOADER_TOKEN,
  uploaderCall,
} from './helpers.js';

const created = new Set<string>();
let pool: pg.Pool;
let brandOwner: string;

const FORM = {
  title: 'itest uploaded video',
  description: 'A video that was never broadcast.',
  tags: ['itest'],
  scheduledStartTime: '2026-10-01T09:00:00.000Z',
};

before(async () => {
  await requireStack();
  await registerStage({}, UPLOADER_TOKEN);
  await login();
  pool = new pg.Pool({ connectionString: stack().databaseUrl, max: 2 });
  brandOwner = (await api<{ feed: { owner: string } }>('GET', '/api/config')).feed.owner;
});

after(async () => {
  await login();
  for (const id of created) {
    const status = ((await raw('GET', `/api/streams/${id}`)).body as Stream | undefined)?.status;
    if (status === 'vod') await raw('POST', `/api/streams/${id}/unpublish`);
    await raw('DELETE', `/api/streams/${id}`);
  }
  await pool?.end();
  await releaseStack();
});

async function createUpload(over: Record<string, unknown> = {}): Promise<Stream> {
  const stream = await api<Stream>('POST', UPLOAD_STREAMS_PATH, { body: { ...FORM, ...over } });
  created.add(stream.id);
  return stream;
}

/** What the import's last step writes on the stream's row. */
async function giveRecording(id: string): Promise<void> {
  await pool.query(
    `UPDATE streams SET manifest_index = 0, duration_seconds = 61, ended_at = NOW() - interval '2 hours' WHERE id = $1`,
    [id],
  );
}

function refusalOf(response: { status: number; body: unknown }, action: UploadStreamRefusal['action']): void {
  assert.equal(response.status, 409);
  assert.deepEqual(response.body, { error: UPLOAD_STREAM_ERROR, action, message: UPLOAD_STREAM_REFUSALS[action] });
}

describe('an upload stream in the console', () => {
  it('is created as a video draft with its mark, no stage and the brand key as its owner', async () => {
    const stream = await createUpload();

    assert.equal(stream.upload, true);
    assert.equal(stream.test, false);
    assert.equal(stream.status, 'draft');
    assert.equal(stream.stageId, null);
    assert.equal(stream.mediaType, 'video');
    assert.equal(stream.owner, brandOwner);
    assert.equal(stream.manifestIndex, null);

    const row = await pool.query<{ upload: boolean; stage_id: string | null }>(
      'SELECT upload, stage_id FROM streams WHERE id = $1',
      [stream.id],
    );
    assert.deepEqual(row.rows[0], { upload: true, stage_id: null });
    const audit = await pool.query<{ details: Record<string, unknown> }>(
      `SELECT details FROM audit_log WHERE action = 'stream.create' AND stream_id = $1`,
      [stream.id],
    );
    assert.equal(audit.rows[0]?.details.upload, true);

    const listed = await api<{ streams: Stream[] }>('GET', '/api/streams');
    assert.equal(listed.streams.find((one) => one.id === stream.id)?.upload, true);
  });

  it('refuses a form that names a stage or another media type', async () => {
    const staged = await raw('POST', UPLOAD_STREAMS_PATH, { body: { ...FORM, stageId: STAGE_ID } });
    const audio = await raw('POST', UPLOAD_STREAMS_PATH, { body: { ...FORM, mediaType: 'audio' } });

    assert.equal(staged.status, 400);
    assert.equal(audio.status, 400);
  });

  it('refuses a stage in an edit, and takes an edit without one', async () => {
    const stream = await createUpload();
    const form = { ...FORM, mediaType: 'video' };

    refusalOf(await raw('PUT', `/api/streams/${stream.id}`, { body: { ...form, stageId: STAGE_ID } }), 'stage');
    const edited = await api<Stream>('PUT', `/api/streams/${stream.id}`, { body: { ...form, title: 'itest edited' } });

    assert.equal(edited.title, 'itest edited');
    assert.equal(edited.stageId, null);
    assert.equal(edited.owner, brandOwner);
  });

  it('refuses Rotate key and Finish', async () => {
    const stream = await createUpload();
    const key = async () =>
      (await pool.query<{ publish_key: string }>('SELECT publish_key FROM streams WHERE id = $1', [stream.id])).rows[0]!
        .publish_key;
    const before = await key();

    refusalOf(await raw('POST', `/api/streams/${stream.id}/ingest/rotate-key`), 'key');
    refusalOf(await raw('POST', `/api/streams/${stream.id}/finish`), 'key');

    assert.equal(await key(), before);
  });
});

describe('an upload stream and the stage', () => {
  it('is answered to no uploader, and takes no report, with or without its recording', async () => {
    const stream = await createUpload();

    for (const step of ['draft', 'recorded']) {
      if (step === 'recorded') await giveRecording(stream.id);
      const lookup = await raw('GET', `/api/internal/streams/by-ingest/video/${stream.topic}`, uploaderCall());
      const live = await raw('POST', `/api/internal/streams/${stream.id}/state`, {
        ...uploaderCall(),
        body: { state: 'live' },
      });
      assert.equal(lookup.status, 404, `${step}: ${lookup.text}`);
      assert.ok(live.status === 404 || live.status === 409, `${step}: ${live.status} ${live.text}`);
    }
    assert.equal((await api<Stream>('GET', `/api/streams/${stream.id}`)).status, 'draft');
  });
});

describe('publishing an upload stream', () => {
  it('is refused before the recording, and lists the recording after, with no stage', async () => {
    const stream = await createUpload();

    refusalOf(await raw('POST', `/api/streams/${stream.id}/publish`), 'publish');
    assert.equal((await api<Stream>('GET', `/api/streams/${stream.id}`)).status, 'draft');

    await giveRecording(stream.id);
    const published = await api<PublishResult>('POST', `/api/streams/${stream.id}/publish`);

    assert.equal(published.stream.status, 'vod');
    assert.equal(published.stream.stageId, null);
    assert.equal(published.stream.owner, brandOwner);
    assert.equal(published.stream.restartUntil, null);
    const write = await pool.query<{ payload: unknown }>(
      'SELECT payload FROM feed_writes ORDER BY feed_index DESC LIMIT 1',
    );
    const entries = (
      typeof write.rows[0]!.payload === 'string' ? JSON.parse(write.rows[0]!.payload as string) : write.rows[0]!.payload
    ) as Array<Record<string, unknown>>;
    const entry = entries.find((one) => one.topic === stream.topic);
    assert.equal(entry?.owner, brandOwner);
    assert.equal(entry?.state, 'vod');
    assert.equal(entry?.index, 0);
    assert.equal(entry?.duration, 61);
  });

  it('comes off the catalogue as a draft with its recording, goes back on, and keeps its key past the sweep', async () => {
    const stream = await createUpload();
    await giveRecording(stream.id);
    await api<PublishResult>('POST', `/api/streams/${stream.id}/publish`);

    // Ended two hours ago and recorded: a broadcast stream's restart window would have run out, and Finish would
    // change its key.
    const key = async () =>
      (await pool.query<{ publish_key: string }>('SELECT publish_key FROM streams WHERE id = $1', [stream.id])).rows[0]!
        .publish_key;
    const before = await key();
    const repository = new StreamRepository(pool);
    assert.equal((await repository.listRestartWindowRunOut(30)).includes(stream.id), false);
    assert.equal(await repository.finishAfterWindow(stream.id, 'e'.repeat(32), 30), null);
    refusalOf(await raw('POST', `/api/streams/${stream.id}/finish`), 'key');
    refusalOf(await raw('POST', `/api/streams/${stream.id}/ingest/rotate-key`), 'key');
    assert.equal(await key(), before);

    const off = await api<PublishResult>('POST', `/api/streams/${stream.id}/unpublish`);
    assert.equal(off.stream.status, 'draft');
    assert.equal(off.stream.manifestIndex, 0);
    const on = await api<PublishResult>('POST', `/api/streams/${stream.id}/publish`);
    assert.equal(on.stream.status, 'vod');
  });

  it('offers the archive as for any recording', async () => {
    const stream = await createUpload();
    await giveRecording(stream.id);

    const options = await raw('GET', streamArchivePath(stream.id));

    assert.equal(options.status, 200, options.text);
  });
});
