import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import {
  IMPORT_PATH,
  importActionPath,
  REQUESTED_WITH_HEADER,
  REQUESTED_WITH_VALUE,
  streamImportPath,
  type ImportCurrentResponse,
  type ImportOptionsResponse,
} from '@streaming-monorepo/web2-admin-common';
import express, { type RequestHandler } from 'express';

import { errorHandler } from '../../src/api/middleware/errorHandler.js';
import { requireSameSite } from '../../src/api/middleware/requireSameSite.js';
import { createImportRouter } from '../../src/api/routes/imports.js';
import { createStreamsRouter } from '../../src/api/routes/streams.js';
import type { ExportService } from '../../src/domain/export/ExportService.js';
import { ImportService } from '../../src/domain/import/ImportService.js';
import { RecordingWriter } from '../../src/domain/import/RecordingWriter.js';
import type { IngestService } from '../../src/domain/IngestService.js';
import type { PublishService } from '../../src/domain/PublishService.js';
import type { StreamFinishService } from '../../src/domain/StreamFinishService.js';
import type { StreamService } from '../../src/domain/StreamService.js';
import { userRow } from './support/authFixtures.js';
import { FakeStreams } from './support/exportFakes.js';
import { InMemoryAuditLog, streamRow, TEST_OPERATOR } from './support/fakes.js';
import { FakeMedia, FakeNode, FakePublisher, FakeTargets, InMemoryImportStore } from './support/importJobFakes.js';

/**
 * The import routes as the console calls them, over HTTP: the options under the stream, the import on the server, and
 * the actions with their refusals. Sign-in is stood in for by a middleware that signs every request in as the test
 * operator; the service runs with its store, ffmpeg and the node in memory. The import waits for the rest of its file,
 * so no job runs under these requests.
 */

const IMPORT_ID = 'b2c3d4e5-0000-4000-8000-000000000002';
const STAMP = 'a'.repeat(64);

const streams = new FakeStreams();
const store = new InMemoryImportStore(streams);
const node = new FakeNode();
const targets = new FakeTargets();
targets.stamps.set(STAMP, { capacityChunks: 1e6, label: 'Launch archive', problem: null });
let dir: string;
let service: ImportService;
let server: http.Server;
let url: string;

const signedIn: RequestHandler = (req, _res, next) => {
  req.user = userRow({ id: TEST_OPERATOR.userId, username: TEST_OPERATOR.username });
  req.sessionTokenHash = 'test-session';
  next();
};

const uploading = streamRow({ status: 'draft', stage_id: null, upload: true, title: 'Product launch' });
const waiting = streamRow({ status: 'draft', stage_id: null, upload: true, title: 'Trailer' });

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'import-routes-test-'));
  streams.rows.set(uploading.id, uploading);
  streams.rows.set(waiting.id, waiting);
  store.seed({
    id: IMPORT_ID,
    streamId: uploading.id,
    batchId: STAMP,
    feedOwner: 'c'.repeat(40),
    anchor: new Date('2026-12-01T10:00:00.000Z'),
    qualities: ['source'],
    received: 100,
  });
  await mkdir(path.join(dir, IMPORT_ID), { recursive: true });
  await writeFile(path.join(dir, IMPORT_ID, 'upload'), 'the first part');
  service = new ImportService(
    {
      store,
      streams,
      media: new FakeMedia(),
      node,
      writers: (admit) => new RecordingWriter(node, store, { admit }),
      targets,
      receiver: { maxBytes: async () => 40e9 },
      jobs: {
        exportHoldingPlace: async () => null,
        archiveHoldingPlace: async () => null,
        keptExport: async () => false,
      },
      audit: new InMemoryAuditLog(),
      publisher: new FakePublisher(streams),
    },
    { dir, pushWindowChunks: 2000 },
  );

  const app = express();
  app.use(requireSameSite);
  app.use(express.json());
  app.use(
    '/api/streams',
    createStreamsRouter({
      streamService: {} as StreamService,
      publishService: {} as PublishService,
      ingestService: {} as IngestService,
      streamFinishService: {} as StreamFinishService,
      exportService: {} as ExportService,
      importService: service,
      requireAuth: signedIn,
    }),
  );
  app.use(IMPORT_PATH, createImportRouter({ importService: service, requireAuth: signedIn }));
  app.use(errorHandler);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('test server did not report a port');
  url = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await service.shutdown();
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  await rm(dir, { recursive: true, force: true });
});

function post(route: string, body: unknown): Promise<Response> {
  return fetch(`${url}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [REQUESTED_WITH_HEADER]: REQUESTED_WITH_VALUE },
    body: JSON.stringify(body),
  });
}

describe('the import routes', () => {
  it('answers the options under the stream, busy while another upload holds the place', async () => {
    const res = await fetch(`${url}${streamImportPath(waiting.id)}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const options = (await res.json()) as ImportOptionsResponse;
    assert.equal(options.streamId, waiting.id);
    assert.equal(options.maxBytes, 40e9);
    assert.equal(options.refusal?.problem, 'busy');
    assert.match(options.refusal?.message ?? '', /The upload of "Product launch" is receiving its file/);
    assert.equal(options.current?.id, IMPORT_ID);
  });

  it('answers the import on the server, with the actions it allows now', async () => {
    const res = await fetch(`${url}${IMPORT_PATH}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const body = (await res.json()) as ImportCurrentResponse;
    assert.equal(body.import?.state, 'receiving');
    assert.equal(body.import?.bytesReceived, 100);
    assert.deepEqual(body.import?.actions, ['pause', 'replace_file', 'cancel']);
  });

  it('pauses and resumes it, and answers 409 with the sentence for an action it does not take now', async () => {
    let res = await post(importActionPath(IMPORT_ID), { action: 'pause' });
    assert.equal(res.status, 200);
    let body = (await res.json()) as ImportCurrentResponse;
    assert.equal(body.import?.state, 'paused');
    assert.equal(body.import?.pauseReason, 'user');

    res = await post(importActionPath(IMPORT_ID), { action: 'use_stamp', batchId: 'b'.repeat(64) });
    assert.equal(res.status, 409);
    const refused = (await res.json()) as { error: string; problem: string; message: string };
    assert.equal(refused.error, 'import_refused');
    assert.equal(refused.problem, 'not_now');
    assert.match(refused.message, /The upload is paused, so it cannot move to another stamp now/);

    res = await post(importActionPath(IMPORT_ID), { action: 'resume' });
    assert.equal(res.status, 200);
    body = (await res.json()) as ImportCurrentResponse;
    assert.equal(body.import?.state, 'receiving');
  });

  it('refuses a body that is not an action, and an action without what it takes, with 400', async () => {
    for (const body of [
      {},
      { action: 'archive' },
      { action: 'replace_file' },
      { action: 'replace_file', file: { fileName: 'talk.mp4', sizeBytes: 0, lastModified: null } },
      { action: 'use_stamp' },
      { action: 'use_stamp', batchId: 'not a stamp' },
    ]) {
      const res = await post(importActionPath(IMPORT_ID), body);
      assert.equal(res.status, 400, JSON.stringify(body));
    }
    assert.equal((await post(importActionPath('not-an-id'), { action: 'pause' })).status, 400);
  });

  it('answers 404 for an import that is not on the server', async () => {
    const res = await post(importActionPath('99999999-0000-4000-8000-000000000009'), { action: 'pause' });
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: 'import_not_found', id: '99999999-0000-4000-8000-000000000009' });
  });

  it('takes another file, and cancels: the import is gone and the buffer with it', async () => {
    let res = await post(importActionPath(IMPORT_ID), {
      action: 'replace_file',
      file: { fileName: 'talk-final.mp4', sizeBytes: 9000, lastModified: 1_760_000_000_000 },
    });
    assert.equal(res.status, 200);
    const replaced = (await res.json()) as ImportCurrentResponse;
    assert.deepEqual(replaced.import?.file, {
      fileName: 'talk-final.mp4',
      sizeBytes: 9000,
      lastModified: 1_760_000_000_000,
    });
    assert.equal(replaced.import?.bytesReceived, 0);

    res = await post(importActionPath(IMPORT_ID), { action: 'cancel' });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { import: null });
    assert.deepEqual(await (await fetch(`${url}${IMPORT_PATH}`)).json(), { import: null });
  });
});
