/**
 * Uploading a video against the RUNNING backend: the import wired into the start beside the export and the archive,
 * its routes mounted with the part that receives a file, and its job taking a whole file, from the last part or from
 * the watch its boot starts. Booting needs no ffmpeg.
 * Nothing reaches a Bee node: the fresh instance has no catalogue node, so a start is refused, and the job pauses at
 * its check, for want of ffmpeg or because the file is no video. See README.md for how the suite runs.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import {
  IMPORT_PATH,
  UPLOAD_STREAMS_PATH,
  importActionPath,
  importFilePath,
  streamArchivePath,
  streamExportPath,
  streamImportPath,
  type ImportCurrentResponse,
  type ImportOptionsResponse,
  type Stream,
} from '@streaming-monorepo/web2-admin-common';

import { Database } from '../../src/domain/Database.js';
import { ImportRepository } from '../../src/domain/import/ImportRepository.js';

import { api, cleanup, login, raw, releaseStack, requireStack, stack } from './helpers.js';

/** Why no upload starts on a fresh instance: no ffmpeg on the machine the suite runs on, or no catalogue node. */
const FRESH_REFUSALS = ['no_ffmpeg', 'no_node'];
/** The stand-in for a video: a few bytes that are none. */
const FILE = Buffer.from('not a video, in two parts');

const created = new Set<string>();
let buffer: string;
/** The instance's database, read as the backend reads it: BIGINT as a number. */
let database: Database;
let pool: Database['pool'];
let brandOwner: string;
let upload: Stream;

async function createUpload(title: string): Promise<Stream> {
  const stream = await api<Stream>('POST', UPLOAD_STREAMS_PATH, {
    body: {
      title,
      description: 'A video uploaded into the admin.',
      tags: ['itest'],
      scheduledStartTime: '2026-12-01T09:00:00.000Z',
    },
  });
  created.add(stream.id);
  return stream;
}

async function importNow(): Promise<ImportCurrentResponse['import']> {
  return (await api<ImportCurrentResponse>('GET', IMPORT_PATH)).import;
}

/** What a start makes, which the fresh instance refuses: the import's row, receiving, and its folder in the buffer. */
async function madeImport(): Promise<string> {
  const id = randomUUID();
  const made = await new ImportRepository(pool).create({
    id,
    streamId: upload.id,
    file: { fileName: 'talk.mp4', sizeBytes: FILE.length, lastModified: null },
    batchId: 'a'.repeat(64),
    feedOwner: brandOwner,
    anchor: new Date(),
    qualities: ['source'],
    publishWhenDone: false,
    startedByUserId: null,
    startedBy: 'itest',
  });
  assert.ok('row' in made, JSON.stringify(made));
  await mkdir(path.join(buffer, id), { recursive: true });
  return id;
}

/** The import once it is paused, or as it stands after `ms`. */
async function pausedWithin(ms: number): Promise<ImportCurrentResponse['import']> {
  const deadline = Date.now() + ms;
  let now = await importNow();
  while (now?.state !== 'paused' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    now = await importNow();
  }
  return now;
}

before(async () => {
  // A buffer of the suite's own, so the export's and the import's sweeps at boot touch no other backend's folders.
  buffer = await mkdtemp(path.join(os.tmpdir(), 'import-boot-itest-'));
  process.env.EXPORT_DIR = buffer;
  await requireStack();
  await login();
  database = new Database(stack().databaseUrl);
  pool = database.pool;
  brandOwner = (await api<{ feed: { owner: string } }>('GET', '/api/config')).feed.owner;
  upload = await createUpload('itest upload');
});

after(async () => {
  await cleanup(created);
  await database?.close();
  await releaseStack();
  delete process.env.EXPORT_DIR;
  await rm(buffer, { recursive: true, force: true });
});

describe('the upload, wired into the running backend', () => {
  it('answers the import on the server: none on a fresh start, and not cached', async () => {
    const res = await raw('GET', IMPORT_PATH);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(res.body, { import: null });
  });

  it("answers an upload stream's options: the largest file the disk takes, the qualities, and why none starts", async () => {
    const options = await api<ImportOptionsResponse>('GET', streamImportPath(upload.id));
    assert.equal(options.streamId, upload.id);
    assert.equal(typeof options.maxBytes, 'number', 'the part that receives the file read the disk');
    assert.equal(options.qualities[0]?.name, 'source');
    assert.ok(FRESH_REFUSALS.includes(options.refusal?.problem ?? ''), JSON.stringify(options.refusal));
    assert.equal(options.current, null);
  });

  it('refuses a start with the same reason, and a part for an import the server does not hold', async () => {
    const start = await raw('POST', streamImportPath(upload.id), {
      body: {
        file: { fileName: 'talk.mp4', sizeBytes: FILE.length, lastModified: null },
        batchId: 'a'.repeat(64),
        qualities: ['source'],
      },
    });
    assert.equal(start.status, 409, start.text);
    const refused = start.body as { error: string; problem: string };
    assert.equal(refused.error, 'import_refused');
    assert.ok(FRESH_REFUSALS.includes(refused.problem), start.text);

    const unknown = randomUUID();
    const part = await raw('PUT', `${importFilePath(unknown)}?offset=0`, { raw: FILE });
    assert.equal(part.status, 404, part.text);
    assert.deepEqual(part.body, { error: 'import_not_found', id: unknown });
  });

  it('takes a file in parts, hands the whole file to the job, and holds the place the export and the archive share', async () => {
    const id = await madeImport();
    const half = 10;
    const first = await raw('PUT', `${importFilePath(id)}?offset=0`, { raw: FILE.subarray(0, half) });
    assert.equal(first.status, 200, first.text);
    assert.deepEqual(first.body, { bytesReceived: half });
    const astray = await raw('PUT', `${importFilePath(id)}?offset=3`, { raw: FILE.subarray(3, half) });
    assert.equal(astray.status, 409, astray.text);
    assert.deepEqual(astray.body, { error: 'import_offset', bytesReceived: half });
    const last = await raw('PUT', `${importFilePath(id)}?offset=${half}`, { raw: FILE.subarray(half) });
    assert.equal(last.status, 200, last.text);
    assert.deepEqual(last.body, { bytesReceived: FILE.length });

    // The last part wakes the job, which pauses at its check: no ffmpeg here, or ffprobe finds no video.
    const now = await pausedWithin(20_000);
    assert.equal(now?.state, 'paused', JSON.stringify(now));
    assert.equal(now?.streamId, upload.id);
    assert.ok(['problem', 'file'].includes(now?.pauseReason ?? ''), JSON.stringify(now));
    assert.doesNotMatch(
      now?.pauseMessage ?? '',
      /belongs to another address/,
      'the stream took the brand key as owner',
    );

    // The paused upload holds the place: a recording is neither exported nor archived until it is done or cancelled.
    const recorded = await createUpload('itest recorded');
    await pool.query(
      `UPDATE streams SET manifest_index = 0, duration_seconds = 61, ended_at = NOW() - interval '2 hours' WHERE id = $1`,
      [recorded.id],
    );
    const busy = /The upload of "itest upload" is paused/;
    const exporting = await api<{ refusal: { problem: string; message: string } | null }>(
      'GET',
      streamExportPath(recorded.id),
    );
    assert.equal(exporting.refusal?.problem, 'busy', JSON.stringify(exporting.refusal));
    assert.match(exporting.refusal?.message ?? '', busy);
    const archiving = await api<{ refusal: { problem: string; message: string } | null }>(
      'GET',
      streamArchivePath(recorded.id),
    );
    assert.equal(archiving.refusal?.problem, 'busy', JSON.stringify(archiving.refusal));
    assert.match(archiving.refusal?.message ?? '', busy);

    const cancelled = await api<ImportCurrentResponse>('POST', importActionPath(id), { body: { action: 'cancel' } });
    assert.deepEqual(cancelled, { import: null });
    await assert.rejects(stat(path.join(buffer, id)), { code: 'ENOENT' }, 'the buffer is emptied');
  });

  it('carries on with a whole file left receiving: the watch the boot starts hands it to the job', async () => {
    // As a stopped process can leave it: the whole file in the buffer and counted, and no part left to wake the job.
    const id = await madeImport();
    await writeFile(path.join(buffer, id, 'upload'), FILE);
    assert.equal(await new ImportRepository(pool).countPart(id, 0, FILE.length, new Date()), FILE.length);

    // The watch looks every ten seconds.
    const now = await pausedWithin(30_000);
    assert.equal(now?.state, 'paused', JSON.stringify(now));
    assert.ok(['problem', 'file'].includes(now?.pauseReason ?? ''), JSON.stringify(now));

    const cancelled = await api<ImportCurrentResponse>('POST', importActionPath(id), { body: { action: 'cancel' } });
    assert.deepEqual(cancelled, { import: null });
  });
});
