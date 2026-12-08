/**
 * Receiving an upload, as the console sends it, over HTTP: the start under the stream with its refusals, the file's
 * parts into the buffer at the offset the server holds, the 409 that says where the next part starts, the last part
 * waking the job, and the largest file a start takes. The job is the real `ImportService` on the in-memory store of
 * `support/importJobFakes.ts`; its wake on a whole file is counted rather than run, so no job runs under these requests.
 * `pnpm test`.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';

import {
  IMPORT_PART_MAX_BYTES,
  IMPORT_PATH,
  importFilePath,
  importPartSearch,
  REQUESTED_WITH_HEADER,
  REQUESTED_WITH_VALUE,
  streamImportPath,
  type ImportStartRequest,
  type ImportSummary,
} from '@streaming-monorepo/web2-admin-common';
import express, { type RequestHandler } from 'express';

import { errorHandler } from '../../src/api/middleware/errorHandler.js';
import { requireSameSite } from '../../src/api/middleware/requireSameSite.js';
import { createImportRouter } from '../../src/api/routes/imports.js';
import { createStreamsRouter } from '../../src/api/routes/streams.js';
import type { ExportService } from '../../src/domain/export/ExportService.js';
import { ImportReceiving, type ImportReceivingOptions } from '../../src/domain/import/ImportReceiving.js';
import { ImportService } from '../../src/domain/import/ImportService.js';
import type { ImportCreated, NewImport } from '../../src/domain/import/ImportStore.js';
import { RecordingWriter } from '../../src/domain/import/RecordingWriter.js';
import type { IngestService } from '../../src/domain/IngestService.js';
import type { PublishService } from '../../src/domain/PublishService.js';
import type { StreamFinishService } from '../../src/domain/StreamFinishService.js';
import type { StreamService } from '../../src/domain/StreamService.js';
import { userRow } from './support/authFixtures.js';
import { FakeStreams } from './support/exportFakes.js';
import { InMemoryAuditLog, streamRow, TEST_OPERATOR } from './support/fakes.js';
import { FakeMedia, FakeNode, FakePublisher, FakeTargets, InMemoryImportStore } from './support/importJobFakes.js';

const STAMP = 'a'.repeat(64);
const FULL_STAMP = 'f'.repeat(64);
/** In the form a key's address is written with a checksum: 0x and mixed case, which the import stores lower case and bare. */
const BRAND_OWNER = `0x${'Ab'.repeat(20)}`;
const NOW = new Date('2026-12-01T09:00:00.000Z');

/** The store, with what a start's insert replaced, as the database answers it when there was a kept export. */
class ReplacingStore extends InMemoryImportStore {
  replacedExport: string | null = null;
  /** Set, every count is answered as if the row held this many bytes: a row that did not move. */
  countAnswers: number | null | undefined = undefined;

  override async create(input: NewImport): Promise<ImportCreated> {
    const created = await super.create(input);
    return 'row' in created ? { ...created, replacedExport: this.replacedExport } : created;
  }

  override async countPart(id: string, offset: number, length: number, at: Date): Promise<number | null> {
    if (this.countAnswers !== undefined) return this.countAnswers;
    return super.countPart(id, offset, length, at);
  }
}

let dir: string;
let streams: FakeStreams;
let store: ReplacingStore;
let targets: FakeTargets;
let audit: InMemoryAuditLog;
let service: ImportService;
let receiving: ImportReceiving;
let wakes: string[];
let disk: { free: number; total: number } | null;
let now: Date;
let server: http.Server;
let url: string;

const signedIn: RequestHandler = (req, _res, next) => {
  req.user = userRow({ id: TEST_OPERATOR.userId, username: TEST_OPERATOR.username });
  req.sessionTokenHash = 'test-session';
  next();
};

function makeReceiving(over: Partial<ImportReceivingOptions> = {}): ImportReceiving {
  return new ImportReceiving(
    {
      store,
      streams,
      targets,
      jobs: { exportHoldingPlace: async () => null, archiveHoldingPlace: async () => null },
      job: {
        optionsFor: (streamId, userId) => service.optionsFor(streamId, userId),
        current: (userId) => service.current(userId),
        importHoldingPlace: () => service.importHoldingPlace(),
        fileReceived: async (importId) => {
          wakes.push(importId);
        },
      },
      feedOwner: () => BRAND_OWNER,
      audit,
    },
    {
      dir,
      disk: {
        space: async () => {
          if (!disk) throw new Error('statfs failed');
          return disk;
        },
      },
      now: () => now,
      ...over,
    },
  );
}

before(async () => {
  const app = express();
  app.use(requireSameSite);
  app.use(express.json());
  // The routers are built per request from the current service and receiver, so each test's own are used.
  app.use('/api/streams', (req, res, next) =>
    createStreamsRouter({
      streamService: {} as StreamService,
      publishService: {} as PublishService,
      ingestService: {} as IngestService,
      streamFinishService: {} as StreamFinishService,
      exportService: {} as ExportService,
      importService: service,
      importReceiving: receiving,
      requireAuth: signedIn,
    })(req, res, next),
  );
  app.use(IMPORT_PATH, (req, res, next) =>
    createImportRouter({ importService: service, importReceiving: receiving, requireAuth: signedIn })(req, res, next),
  );
  app.use(errorHandler);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('test server did not report a port');
  url = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
});

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'import-receiving-test-'));
  streams = new FakeStreams();
  store = new ReplacingStore(streams);
  targets = new FakeTargets();
  targets.stamps.set(STAMP, { capacityChunks: 1e6, label: 'Launch archive', problem: null });
  targets.stamps.set(FULL_STAMP, { capacityChunks: 0, label: 'Full', problem: 'The stamp is full.' });
  audit = new InMemoryAuditLog();
  wakes = [];
  disk = { free: 100_000_000, total: 200_000_000 };
  now = NOW;
  const node = new FakeNode();
  service = new ImportService(
    {
      store,
      streams,
      media: new FakeMedia(),
      node,
      writers: (admit) => new RecordingWriter(node, store, { admit }),
      targets,
      receiver: { maxBytes: () => receiving.maxBytes() },
      jobs: {
        exportHoldingPlace: async () => null,
        archiveHoldingPlace: async () => null,
        keptExport: async () => false,
      },
      audit,
      publisher: new FakePublisher(streams),
    },
    { dir, pushWindowChunks: 2000 },
  );
  receiving = makeReceiving();
});

afterEach(async () => {
  await service.shutdown();
  await rm(dir, { recursive: true, force: true });
});

function uploadStream(over: Parameters<typeof streamRow>[0] = {}) {
  const row = streamRow({ status: 'draft', stage_id: null, upload: true, title: 'Product launch', ...over });
  streams.rows.set(row.id, row);
  return row;
}

function startRequest(over: Partial<ImportStartRequest> = {}): ImportStartRequest {
  return {
    file: { fileName: 'launch.mp4', sizeBytes: 10, lastModified: 1_760_000_000_000 },
    batchId: STAMP,
    qualities: ['source', '360p'],
    ...over,
  };
}

function start(streamId: string, body: unknown): Promise<Response> {
  return fetch(`${url}${streamImportPath(streamId)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [REQUESTED_WITH_HEADER]: REQUESTED_WITH_VALUE },
    body: JSON.stringify(body),
  });
}

function part(importId: string, offset: number | string, body: Uint8Array): Promise<Response> {
  const search = typeof offset === 'number' ? importPartSearch(offset) : offset;
  return fetch(`${url}${importFilePath(importId)}${search}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/octet-stream', [REQUESTED_WITH_HEADER]: REQUESTED_WITH_VALUE },
    body: new Blob([new Uint8Array(body)]),
  });
}

async function started(over: Partial<ImportStartRequest> = {}): Promise<ImportSummary> {
  const res = await start(uploadStream().id, startRequest(over));
  assert.equal(res.status, 201, await res.clone().text());
  return (await res.json()) as ImportSummary;
}

const bytes = (text: string) => new Uint8Array(Buffer.from(text));

describe('receiving an upload', () => {
  it('starts an import receiving its file, with an empty buffer, signed as the brand key, and audits it', async () => {
    const stream = uploadStream({ scheduled_start_time: new Date('2026-12-24T18:00:00.000Z') });
    const res = await start(stream.id, startRequest());
    assert.equal(res.status, 201);
    const summary = (await res.json()) as ImportSummary;
    assert.equal(summary.state, 'receiving');
    assert.equal(summary.streamId, stream.id);

    const row = (await store.get())!;
    assert.equal(row.feed_owner, BRAND_OWNER.slice(2).toLowerCase());
    assert.equal(row.anchor.toISOString(), '2026-12-24T18:00:00.000Z', 'dated from the scheduled start');
    assert.equal(row.batch_id, STAMP);
    assert.deepEqual(
      (await store.qualities(row.id)).map((quality) => quality.name),
      ['source', '360p'],
    );
    assert.equal((await readFile(path.join(dir, row.id, 'upload'))).length, 0);
    const entry = audit.entries.find((one) => one.action === 'import.start');
    assert.ok(entry);
    assert.equal(entry.streamId, stream.id);
    assert.deepEqual(
      [entry.details?.importId, entry.details?.fileName, entry.details?.sizeBytes, entry.details?.batchId],
      [row.id, 'launch.mp4', 10, STAMP],
    );
  });

  it('keeps the choice to publish when done on the import, shows it and audits it', async () => {
    const summary = await started({ publishWhenDone: true });
    assert.equal(summary.publishWhenDone, true);
    assert.equal(summary.streamStatus, 'draft');
    const row = (await store.get())!;
    assert.equal(row.publish_when_done, true);
    const entry = audit.entries.find((one) => one.action === 'import.start');
    assert.equal(entry?.details?.publishWhenDone, true);
  });

  it('leaves the stream to be published by hand when the start leaves the choice out', async () => {
    const summary = await started();
    assert.equal(summary.publishWhenDone, false);
    assert.equal((await store.get())!.publish_when_done, false);
    const entry = audit.entries.find((one) => one.action === 'import.start');
    assert.equal(entry?.details?.publishWhenDone, false);
  });

  it('refuses a choice to publish when done that is no boolean with 400, and starts nothing', async () => {
    const stream = uploadStream();
    for (const publishWhenDone of ['true', 1, null, 'yes']) {
      const res = await start(stream.id, { ...startRequest(), publishWhenDone });
      assert.equal(res.status, 400, JSON.stringify(publishWhenDone));
      assert.equal(((await res.json()) as { error: string }).error, 'validation_error');
    }
    assert.equal(await store.get(), null);
    const res = await start(stream.id, startRequest({ publishWhenDone: false }));
    assert.equal(res.status, 201, await res.clone().text());
  });

  it('dates the import from its start when the stream has none, and writes the qualities in order', async () => {
    const stream = uploadStream({ scheduled_start_time: null });
    const res = await start(stream.id, startRequest({ qualities: ['360p', 'source', '720p'] }));
    assert.equal(res.status, 201);
    const row = (await store.get())!;
    assert.equal(row.anchor.toISOString(), NOW.toISOString());
    assert.deepEqual(
      (await store.qualities(row.id)).map((quality) => quality.name),
      ['source', '720p', '360p'],
      'the file’s own first, then the ladder tallest first',
    );
  });

  it('deletes the folders of a done import and of the kept export a start replaces', async () => {
    const keptExport = '11111111-2222-4333-8444-555555555555';
    const untouched = '22222222-2222-4333-8444-555555555555';
    await mkdir(path.join(dir, keptExport));
    await writeFile(path.join(dir, keptExport, 'export.mp4'), 'an MP4');
    await mkdir(path.join(dir, untouched));
    store.replacedExport = keptExport;
    const first = await started();
    assert.deepEqual((await readdir(dir)).sort(), [first.id, untouched].sort());
    assert.ok(audit.entries.some((entry) => entry.details?.replacedExport === keptExport));

    store.row!.state = 'done';
    store.replacedExport = null;
    const second = await started();
    assert.deepEqual((await readdir(dir)).sort(), [second.id, untouched].sort(), 'the done import’s folder goes');
  });

  it('refuses a start in the job’s order first, then for the stamp, the size and the disk', async () => {
    const refused = async (res: Response, problem: string, message?: RegExp) => {
      assert.equal(res.status, 409, await res.clone().text());
      const body = (await res.json()) as { error: string; problem: string; message: string };
      assert.equal(body.error, 'import_refused');
      assert.equal(body.problem, problem);
      if (message) assert.match(body.message, message);
    };
    const broadcast = streamRow({ status: 'draft' });
    streams.rows.set(broadcast.id, broadcast);
    await refused(await start(broadcast.id, startRequest()), 'not_upload_stream');
    await refused(await start(uploadStream({ manifest_index: 0 }).id, startRequest()), 'has_recording');

    const stream = uploadStream();
    await refused(await start(stream.id, startRequest({ batchId: FULL_STAMP })), 'no_stamp', /The stamp is full/);
    await refused(await start(stream.id, startRequest({ batchId: 'e'.repeat(64) })), 'no_stamp');
    // 100 MB free of 200 MB: 80 MB above the tenth kept, halved for the segments beside the file.
    const big = { fileName: 'big.mp4', sizeBytes: 40_000_001, lastModified: null };
    await refused(await start(stream.id, startRequest({ file: big })), 'too_large');
    disk = null;
    await refused(await start(stream.id, startRequest()), 'disk');
    assert.equal(await store.get(), null, 'no refusal started anything');
  });

  it('refuses a start while another upload holds the place, and one that names no file’s own quality', async () => {
    const first = await started();
    const res = await start(uploadStream().id, startRequest());
    assert.equal(res.status, 409);
    assert.equal(((await res.json()) as { problem: string }).problem, 'busy');

    store.row!.state = 'done';
    for (const qualities of [['360p'], ['source', 'source'], ['source', '4k']]) {
      const bad = await start(uploadStream().id, startRequest({ qualities }));
      assert.equal(bad.status, 400, JSON.stringify(qualities));
      assert.equal(((await bad.json()) as { error: string }).error, 'validation_error');
    }
    assert.equal((await store.get())?.id, first.id);
  });

  it('takes the parts at the offset it holds, answers 409 with the offset at any other, and wakes the job once', async () => {
    const { id } = await started();
    let res = await part(id, 0, bytes('0123'));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { bytesReceived: 4 });

    // A part sent again after a reload, and one sent ahead.
    for (const offset of [0, 6]) {
      res = await part(id, offset, bytes('xx'));
      assert.equal(res.status, 409);
      assert.deepEqual(await res.json(), { error: 'import_offset', bytesReceived: 4 });
    }
    assert.deepEqual(wakes, []);

    res = await part(id, 4, bytes('456789'));
    assert.deepEqual(await res.json(), { bytesReceived: 10 });
    assert.equal(await readFile(path.join(dir, id, 'upload'), 'utf8'), '0123456789');
    assert.deepEqual(wakes, [id], 'the last part wakes the job');
  });

  it('refuses a part past the size, an empty one, one above the most a part carries, and a bad offset', async () => {
    const { id } = await started();
    assert.equal((await part(id, 0, bytes('01234567890'))).status, 400);
    assert.equal((await part(id, 0, new Uint8Array())).status, 400);
    assert.equal((await part(id, '?offset=-1', bytes('0'))).status, 400);
    assert.equal((await part(id, '', bytes('0'))).status, 400);
    assert.equal((await part(id, 0, new Uint8Array(IMPORT_PART_MAX_BYTES + 1))).status, 413);
    assert.equal((await store.get())?.bytes_received, 0);
  });

  it('refuses a part for an import that is paused, and one for another import', async () => {
    const { id } = await started();
    await part(id, 0, bytes('0123'));
    await store.pause(id, 'user', 'Paused.', NOW);
    // At an offset it does not hold, too: a paused import says it takes no part, not where the next one starts.
    const res = await part(id, 0, bytes('0123'));
    assert.equal(res.status, 409);
    const body = (await res.json()) as { error: string; problem: string };
    assert.deepEqual([body.error, body.problem], ['import_refused', 'not_now']);
    assert.equal(await readFile(path.join(dir, id, 'upload'), 'utf8'), '0123', 'the file stays as it was');
    assert.equal((await part('c0ffee00-0000-4000-8000-000000000009', 0, bytes('0'))).status, 404);
  });

  it('makes the folder again when it is gone', async () => {
    const { id } = await started();
    await rm(path.join(dir, id), { recursive: true, force: true });
    const res = await part(id, 0, bytes('0123'));
    assert.equal(res.status, 200);
    assert.equal(await readFile(path.join(dir, id, 'upload'), 'utf8'), '0123');
  });

  it('cuts the file back to what the row holds when the row did not move', async () => {
    const { id } = await started();
    await part(id, 0, bytes('0123'));
    store.countAnswers = 4;
    const res = await part(id, 4, bytes('4567'));
    assert.equal(res.status, 409);
    assert.deepEqual(await res.json(), { error: 'import_offset', bytesReceived: 4 });
    assert.equal(await readFile(path.join(dir, id, 'upload'), 'utf8'), '0123');
  });

  it('writes two parts sent at once one after the other, so one lands and the other learns the offset', async () => {
    const { id } = await started();
    const [a, b] = await Promise.all([part(id, 0, bytes('aaaa')), part(id, 0, bytes('bbbb'))]);
    assert.deepEqual([a.status, b.status].sort(), [200, 409]);
    const file = await readFile(path.join(dir, id, 'upload'), 'utf8');
    assert.ok(file === 'aaaa' || file === 'bbbb', file);
    assert.equal((await store.get())?.bytes_received, 4);
  });

  it('takes the largest file from the disk above the tenth kept, halved, and IMPORT_MAX_BYTES when smaller', async () => {
    assert.equal(await receiving.maxBytes(), 40_000_000);
    receiving = makeReceiving({ maxBytes: 1_000_000 });
    assert.equal(await receiving.maxBytes(), 1_000_000);
    receiving = makeReceiving({ maxBytes: 90_000_000 });
    assert.equal(await receiving.maxBytes(), 40_000_000);
    disk = { free: 10_000_000, total: 200_000_000 };
    assert.equal(await receiving.maxBytes(), 0, 'less free than the tenth kept takes nothing');
    disk = null;
    assert.equal(await receiving.maxBytes(), null);
  });

  it('measures the rate the file arrives at over the parts of the last half minute', async () => {
    const { id } = await started({ file: { fileName: 'launch.mp4', sizeBytes: 100, lastModified: null } });
    assert.equal(receiving.bytesPerSecond(id), null);
    await part(id, 0, new Uint8Array(10));
    now = new Date(NOW.getTime() + 2_000);
    await part(id, 10, new Uint8Array(30));
    now = new Date(NOW.getTime() + 4_000);
    await part(id, 40, new Uint8Array(30));
    assert.equal(receiving.bytesPerSecond(id), 15, '60 bytes over the 4 seconds since the first part');
    now = new Date(NOW.getTime() + 60_000);
    assert.equal(receiving.bytesPerSecond(id), null, 'nothing in the window');
  });
});
