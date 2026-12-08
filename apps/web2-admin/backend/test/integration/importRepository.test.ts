/**
 * ImportRepository against the real database (migrations 040 and 042): every method of the import's store, as the in-memory
 * store of the unit tests holds them. One import at a time, the place it shares with the export and the archive taken
 * under one lock, the stream given the import's owner with the insert, parts counted only at the offset held, moves
 * that apply only from the state they name, a quality's reset and a new stamp clearing what was done and keeping the
 * plan, the folders both jobs keep, and the last step writing the stream's recording, renditions and archive rows in one
 * transaction or not at all.
 *
 * It creates its own users and streams on the suite's throwaway database and removes them in `after`.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, it } from 'node:test';

import type { ImportFileCheck } from '@streaming-monorepo/web2-admin-common';

import { ArchiveRepository } from '../../src/domain/archive/ArchiveRepository.js';
import { Database } from '../../src/domain/Database.js';
import { ImportRefusedError } from '../../src/domain/errors/index.js';
import { ExportRepository } from '../../src/domain/export/ExportRepository.js';
import { ImportRepository } from '../../src/domain/import/ImportRepository.js';
import type { ImportFinish, NewImport } from '../../src/domain/import/ImportStore.js';
import { newPublishKey } from '../../src/domain/StreamService.js';
import { StreamRepository } from '../../src/domain/StreamRepository.js';

import { releaseStack, requireStack, stack } from './helpers.js';

const STAGE_OWNER = '90f8bf6a479f320ead074411a4b0e7944ea8c9c1';
const BRAND_OWNER = 'ffcf8fdee72ac11b5c542428b35eef5769c409f0';
const BATCH = 'a'.repeat(64);
const OTHER_BATCH = 'b'.repeat(64);
const REF = (n: number) => n.toString(16).padStart(64, '0');

const CHECK: ImportFileCheck = {
  container: 'mov,mp4,m4a,3gp,3g2,mj2',
  durationSeconds: 6,
  width: 1920,
  height: 1080,
  fps: 30,
  videoCodec: 'h264',
  audioCodec: 'aac',
  madeBy: 'copy',
  reason: null,
} as unknown as ImportFileCheck;

let database: Database;
let store: ImportRepository;
let exportsStore: ExportRepository;
let archives: ArchiveRepository;
let streams: StreamRepository;
let userId: string;

async function user(): Promise<string> {
  const row = await database.pool.query<{ id: string }>(
    `INSERT INTO users (username, password_hash) VALUES ($1, 'scrypt$16384$8$1$aaaa$bbbb') RETURNING id`,
    [`itest-${randomUUID().slice(0, 8)}`],
  );
  return row.rows[0]!.id;
}

async function uploadStream(title = 'An itest upload stream'): Promise<string> {
  const row = await streams.insert({
    user_id: userId,
    topic: randomUUID(),
    owner: STAGE_OWNER,
    title,
    description: 'An itest stream for the import repository.',
    tags: [],
    media_type: 'video',
    scheduled_start_time: null,
    publish_key: newPublishKey(),
    stage_id: null,
    upload: true,
    links: [],
  });
  return row.id;
}

function newImport(streamId: string, fields: Partial<NewImport> = {}): NewImport {
  return {
    id: randomUUID(),
    streamId,
    file: { fileName: 'talk.mp4', sizeBytes: 3000, lastModified: 1_760_000_000_000 },
    batchId: BATCH,
    feedOwner: BRAND_OWNER,
    anchor: new Date('2026-12-01T10:00:00.000Z'),
    qualities: ['source', '360p'],
    publishWhenDone: false,
    startedByUserId: userId,
    startedBy: 'itest',
    ...fields,
  };
}

/** An import created and moved on to `verifying`, with its plan, as the job leaves it before the last step. */
async function verifying(streamId: string): Promise<string> {
  const created = await store.create(newImport(streamId));
  assert.ok('row' in created);
  const id = created.row.id;
  assert.equal(await store.countPart(id, 0, 3000, new Date()), 3000);
  assert.ok(await store.move(id, 'receiving', 'checking'));
  await store.saveCheck(id, CHECK, [
    { name: 'source', rendition: '1080p', madeBy: 'copy', width: 1920, height: 1080, feedTopic: randomUUID() },
    { name: '360p', rendition: '360p', madeBy: 'transcode', width: 640, height: 360, feedTopic: randomUUID() },
  ]);
  assert.ok(await store.move(id, 'checking', 'preparing'));
  assert.ok(await store.move(id, 'preparing', 'writing'));
  assert.ok(await store.move(id, 'writing', 'verifying'));
  return id;
}

function finishOf(id: string, qualities: Awaited<ReturnType<ImportRepository['qualities']>>): ImportFinish {
  return {
    id,
    at: new Date('2026-12-01T11:00:00.000Z'),
    manifestIndex: 0,
    durationSeconds: 6,
    qualities: qualities.map((quality) => ({
      name: quality.name,
      rendition: quality.rendition!,
      width: quality.width!,
      height: quality.height!,
      feedTopic: quality.feed_topic!,
      manifestIndex: 0,
      durationSeconds: 6,
      bandwidth: 3_000_000.4,
      avgBandwidth: 2_500_000.6,
      segments: 3,
      chunks: 900,
      bytes: 3_000_000,
      bucketSumBefore: 10,
      bucketSumAfter: 910,
    })),
    completedByUserId: userId,
    completedBy: 'itest',
  };
}

before(async () => {
  await requireStack();
  database = new Database(stack().databaseUrl);
  store = new ImportRepository(database.pool);
  exportsStore = new ExportRepository(database.pool);
  archives = new ArchiveRepository(database.pool);
  streams = new StreamRepository(database.pool);
  userId = await user();
});

beforeEach(async () => {
  await database.pool.query('DELETE FROM stream_imports');
  await database.pool.query('DELETE FROM stream_exports');
  await database.pool.query('DELETE FROM archive_jobs');
});

after(async () => {
  if (database) {
    await database.pool.query('DELETE FROM stream_imports');
    await database.pool.query('DELETE FROM stream_exports');
    await database.pool.query('DELETE FROM archive_jobs');
    await database.pool.query('DELETE FROM streams WHERE user_id = $1', [userId]);
    await database.pool.query('DELETE FROM users WHERE id = $1', [userId]);
    await database.close();
  }
  await releaseStack();
});

describe('ImportRepository', () => {
  it('creates the one import with its qualities, and gives the stream the brand key’s owner', async () => {
    const streamId = await uploadStream();
    const input = newImport(streamId);
    const created = await store.create(input);
    assert.ok('row' in created);
    assert.equal(created.row.state, 'receiving');
    assert.equal(created.row.bytes_received, 0);
    assert.equal(created.row.size_bytes, 3000);
    assert.equal(created.row.last_modified, 1_760_000_000_000);
    assert.equal(created.row.feed_owner, BRAND_OWNER);
    assert.equal(created.row.anchor.toISOString(), '2026-12-01T10:00:00.000Z');
    assert.equal(created.replacedImport, null);
    assert.equal(created.replacedExport, null);
    assert.deepEqual(
      (await store.qualities(created.row.id)).map((quality) => [quality.name, quality.position, quality.state]),
      [
        ['source', 0, 'waiting'],
        ['360p', 1, 'waiting'],
      ],
    );
    assert.equal((await streams.findById(streamId))?.owner, BRAND_OWNER);
    assert.deepEqual(await store.get(), created.row);
  });

  it('keeps the choice to publish when done, false unless given, and reads the stream’s status with the view', async () => {
    const byHand = await store.create(newImport(await uploadStream()));
    assert.ok('row' in byHand);
    assert.equal(byHand.row.publish_when_done, false);
    await database.pool.query('DELETE FROM stream_imports');

    const streamId = await uploadStream();
    const whenDone = await store.create(newImport(streamId, { publishWhenDone: true }));
    assert.ok('row' in whenDone);
    assert.equal(whenDone.row.publish_when_done, true);
    assert.equal((await store.get())?.publish_when_done, true);
    const view = await store.view(null);
    assert.equal(view?.publish_when_done, true);
    assert.equal(view?.stream_status, 'draft');
  });

  it('refuses a second import while one holds the place, and replaces a done one', async () => {
    const streamId = await uploadStream();
    const first = await store.create(newImport(streamId));
    assert.ok('row' in first);
    assert.deepEqual(await store.create(newImport(await uploadStream())), { refused: 'import' });

    await database.pool.query(
      `UPDATE stream_imports SET state = 'done', finished_at = NOW(), bytes_received = size_bytes WHERE id = $1`,
      [first.row.id],
    );
    const second = await store.create(newImport(await uploadStream()));
    assert.ok('row' in second);
    assert.equal(second.replacedImport, first.row.id);
    assert.equal((await store.get())?.id, second.row.id);
  });

  it('two starts at once leave one import', async () => {
    const [a, b] = await Promise.all([uploadStream(), uploadStream()]);
    const outcomes = await Promise.all([store.create(newImport(a)), store.create(newImport(b))]);
    assert.equal(outcomes.filter((outcome) => 'row' in outcome).length, 1);
    assert.deepEqual(
      outcomes.find((outcome) => 'refused' in outcome),
      { refused: 'import' },
    );
  });

  it('is refused while an export or an archive holds the place, and deletes a kept export’s row', async () => {
    const streamId = await uploadStream();
    const exportStream = await uploadStream();
    const exported = await exportsStore.create({
      id: randomUUID(),
      streamId: exportStream,
      rendition: '1080p',
      quality: '1080p',
      feedOwner: STAGE_OWNER,
      feedTopic: randomUUID(),
      manifestIndex: 0,
      estimatedBytes: 1000,
      durationSeconds: 6,
      startedByUserId: userId,
      startedBy: 'itest',
    });
    assert.ok(exported);
    assert.deepEqual(await store.create(newImport(streamId)), { refused: 'export' });
    assert.equal((await streams.findById(streamId))?.owner, STAGE_OWNER, 'a refused start leaves the owner');

    await database.pool.query(
      `UPDATE stream_exports SET state = 'done', file_name = 'kept.mp4', size_bytes = 10, finished_at = NOW() WHERE id = $1`,
      [exported.row.id],
    );
    const created = await store.create(newImport(streamId));
    assert.ok('row' in created);
    assert.equal(created.replacedExport, exported.row.id);
    assert.equal((await database.pool.query('SELECT 1 FROM stream_exports')).rowCount, 0);

    await store.remove(created.row.id);
    const job = await archives.createJob({
      id: randomUUID(),
      streamId: exportStream,
      batchId: BATCH,
      buyNew: false,
      startedByUserId: userId,
      startedBy: 'itest',
      items: [],
    });
    assert.ok('row' in job);
    assert.deepEqual(await store.create(newImport(streamId)), { refused: 'archive' });
  });

  it('holds the place against an export and an archive in every state but done, a pause included', async () => {
    const streamId = await uploadStream();
    const other = await uploadStream();
    const created = await store.create(newImport(streamId));
    assert.ok('row' in created);
    const exportInput = () => ({
      id: randomUUID(),
      streamId: other,
      rendition: '1080p',
      quality: '1080p',
      feedOwner: STAGE_OWNER,
      feedTopic: randomUUID(),
      manifestIndex: 0,
      estimatedBytes: 1000,
      durationSeconds: 6,
      startedByUserId: userId,
      startedBy: 'itest',
    });
    const archiveInput = () => ({
      id: randomUUID(),
      streamId: other,
      batchId: BATCH,
      buyNew: false,
      startedByUserId: userId,
      startedBy: 'itest',
      items: [],
    });
    assert.equal(await exportsStore.create(exportInput()), null);
    assert.deepEqual(await archives.createJob(archiveInput()), { refused: 'import' });
    await store.pause(created.row.id, 'user', 'Paused.', new Date());
    assert.equal(await exportsStore.create(exportInput()), null, 'a paused upload holds the place');

    await database.pool.query(
      `UPDATE stream_imports SET state = 'done', finished_at = NOW(), bytes_received = size_bytes,
                                 pause_reason = NULL, paused_in = NULL WHERE id = $1`,
      [created.row.id],
    );
    const exported = await exportsStore.create(exportInput());
    assert.ok(exported, 'a done upload holds none');
    await database.pool.query('DELETE FROM stream_exports');
    assert.ok('row' in (await archives.createJob(archiveInput())));
  });

  it('holds the place against an archive taking it again', async () => {
    const other = await uploadStream();
    const job = await archives.createJob({
      id: randomUUID(),
      streamId: other,
      batchId: BATCH,
      buyNew: false,
      startedByUserId: userId,
      startedBy: 'itest',
      items: [],
    });
    assert.ok('row' in job);
    await database.pool.query(`UPDATE archive_jobs SET state = 'paused', pause_reason = 'user' WHERE id = $1`, [
      job.row.id,
    ]);
    const created = await store.create(newImport(await uploadStream()));
    assert.ok('row' in created, 'a user’s pause gives the archive’s place up');
    assert.deepEqual(await archives.transitionTakingPlace(job.row.id, ['paused'], { state: 'measuring' }), {
      refused: 'import',
    });
  });

  it('refuses a stream that holds a recording, and writes nothing', async () => {
    const streamId = await uploadStream();
    await database.pool.query('UPDATE streams SET manifest_index = 0 WHERE id = $1', [streamId]);
    await assert.rejects(store.create(newImport(streamId)), (error: unknown) => {
      return error instanceof ImportRefusedError && error.problem === 'has_recording';
    });
    assert.equal(await store.get(), null);
    assert.equal((await streams.findById(streamId))?.owner, STAGE_OWNER);
  });

  it('counts a part only at the offset it holds, and never past the size', async () => {
    const created = await store.create(newImport(await uploadStream()));
    assert.ok('row' in created);
    const id = created.row.id;
    const at = new Date('2026-12-01T10:05:00.000Z');
    assert.equal(await store.countPart(id, 0, 1000, at), 1000);
    assert.equal(await store.countPart(id, 0, 1000, at), 1000, 'a part at another offset moves nothing');
    assert.equal(await store.countPart(id, 1000, 2500, at), 1000, 'nor one past the size');
    assert.equal(await store.countPart(id, 1000, 2000, at), 3000);
    assert.equal((await store.get())?.last_part_at?.toISOString(), at.toISOString());
    assert.ok(await store.move(id, 'receiving', 'checking'));
    assert.equal(await store.countPart(id, 3000, 1, at), null, 'none past receiving');
    assert.equal(await store.countPart(randomUUID(), 0, 1, at), null);
  });

  it('takes another file from the first byte, while receiving or after a file pause alone', async () => {
    const created = await store.create(newImport(await uploadStream()));
    assert.ok('row' in created);
    const id = created.row.id;
    await store.countPart(id, 0, 3000, new Date());
    const file = { fileName: 'other.mov', sizeBytes: 5000, lastModified: null };
    assert.ok(await store.move(id, 'receiving', 'checking'));
    assert.equal(await store.replaceFile(id, file), null, 'not while checking');

    assert.ok(await store.pause(id, 'file', 'No video.', new Date()));
    const replaced = await store.replaceFile(id, file);
    assert.equal(replaced?.state, 'receiving');
    assert.equal(replaced?.file_name, 'other.mov');
    assert.equal(replaced?.size_bytes, 5000);
    assert.equal(replaced?.last_modified, null);
    assert.equal(replaced?.bytes_received, 0);
    assert.equal(replaced?.pause_reason, null);
    assert.equal(replaced?.checked, null);
  });

  it('moves, pauses and resumes only from the states they name', async () => {
    const created = await store.create(newImport(await uploadStream()));
    assert.ok('row' in created);
    const id = created.row.id;
    assert.equal(await store.move(id, 'checking', 'preparing'), false);
    const at = new Date('2026-12-01T10:10:00.000Z');
    assert.ok(await store.pause(id, 'user', 'Paused by itest.', at));
    assert.equal(await store.pause(id, 'user', 'again', at), false);
    const paused = await store.get();
    assert.deepEqual(
      [paused?.state, paused?.paused_in, paused?.pause_reason, paused?.pause_message, paused?.paused_at?.toISOString()],
      ['paused', 'receiving', 'user', 'Paused by itest.', at.toISOString()],
    );
    const resumed = await store.resume(id);
    assert.deepEqual([resumed?.state, resumed?.paused_in, resumed?.pause_reason], ['receiving', null, null]);
    assert.equal(await store.resume(id), null);

    await store.countPart(id, 0, 3000, at);
    assert.ok(await store.move(id, 'receiving', 'checking'));
    assert.ok(await store.pause(id, 'batch', 'The stamp is full.', at));
    assert.equal((await store.resume(id, 'checking'))?.state, 'checking');
  });

  it('saves the check, drops the qualities the plan leaves out, and saves a quality’s progress', async () => {
    const created = await store.create(newImport(await uploadStream(), { qualities: ['source', '720p', '360p'] }));
    assert.ok('row' in created);
    const id = created.row.id;
    const topic = randomUUID();
    await store.addSegment({
      import_id: id,
      quality: '720p',
      sequence: 0,
      reference: REF(9),
      bytes: 10,
      duration_seconds: 2,
    });
    await store.saveCheck(id, CHECK, [
      { name: 'source', rendition: '1080p', madeBy: 'copy', width: 1920, height: 1080, feedTopic: topic },
      { name: '360p', rendition: '360p', madeBy: 'transcode', width: 640, height: 360, feedTopic: randomUUID() },
    ]);
    const row = await store.get();
    assert.deepEqual(row?.checked, CHECK);
    assert.equal(row?.duration_seconds, 6);
    const qualities = await store.qualities(id);
    assert.deepEqual(
      qualities.map((quality) => [quality.name, quality.rendition, quality.made_by, quality.width, quality.feed_topic]),
      [
        ['source', '1080p', 'copy', 1920, topic],
        ['360p', '360p', 'transcode', 640, qualities[1]!.feed_topic],
      ],
    );
    assert.deepEqual(await store.segments(id, '720p'), [], 'the left-out quality’s ledger goes with it');

    await store.saveQuality(id, 'source', {
      state: 'writing',
      preparedSeconds: 6,
      segmentsTotal: 3,
      bytes: 3_000_000,
      tagUid: 41,
      posts: 2,
      chunksPosted: 900,
      chunksSynced: 450,
      bandwidth: 3_000_000,
      avgBandwidth: 2_500_000,
      manifestIndex: 0,
      bucketSumBefore: 10,
    });
    const saved = (await store.qualities(id))[0]!;
    assert.deepEqual(
      [
        saved.state,
        saved.prepared_seconds,
        saved.segments_total,
        saved.bytes,
        saved.tag_uid,
        saved.posts,
        saved.chunks_posted,
        saved.chunks_synced,
        saved.bandwidth,
        saved.avg_bandwidth,
        saved.manifest_index,
        saved.bucket_sum_before,
      ],
      ['writing', 6, 3, 3_000_000, 41, 2, 900, 450, 3_000_000, 2_500_000, 0, 10],
    );
    await store.saveQuality(id, 'source', { posts: 3 });
    assert.equal((await store.qualities(id))[0]!.tag_uid, 41, 'an absent field stays as it is');
  });

  it('keeps the first row of a sequence in the ledger, in order', async () => {
    const created = await store.create(newImport(await uploadStream()));
    assert.ok('row' in created);
    const id = created.row.id;
    const segment = (sequence: number, reference: string, bytes: number) => ({
      import_id: id,
      quality: 'source',
      sequence,
      reference,
      bytes,
      duration_seconds: 2,
    });
    for (const sequence of [1, 0, 2]) await store.addSegment(segment(sequence, REF(sequence + 1), 100));
    await store.addSegment(segment(1, REF(99), 5));
    assert.deepEqual(
      (await store.segments(id, 'source')).map((row) => [row.sequence, row.reference, row.bytes]),
      [
        [0, REF(1), 100],
        [1, REF(2), 100],
        [2, REF(3), 100],
      ],
    );
  });

  it('resets one quality and keeps its plan, and moves every quality onto another stamp', async () => {
    const id = await verifying(await uploadStream());
    const progress = {
      state: 'verifying' as const,
      preparedSeconds: 6,
      segmentsTotal: 3,
      bytes: 3000,
      tagUid: 7,
      posts: 4,
      chunksPosted: 90,
      chunksSynced: 90,
      bandwidth: 1000,
      avgBandwidth: 900,
      manifestIndex: 0,
      bucketSumBefore: 5,
    };
    for (const quality of ['source', '360p']) {
      await store.saveQuality(id, quality, progress);
      await store.addSegment({
        import_id: id,
        quality,
        sequence: 0,
        reference: REF(1),
        bytes: 10,
        duration_seconds: 2,
      });
    }
    const cleared = ['waiting', 0, null, null, null, 0, 0, 0, null, null, null, null];
    const counts = (quality: Awaited<ReturnType<ImportRepository['qualities']>>[number]) => [
      quality.state,
      quality.prepared_seconds,
      quality.segments_total,
      quality.bytes,
      quality.tag_uid,
      quality.posts,
      quality.chunks_posted,
      quality.chunks_synced,
      quality.bandwidth,
      quality.avg_bandwidth,
      quality.manifest_index,
      quality.bucket_sum_before,
    ];

    await store.resetQuality(id, '360p');
    const [source, lower] = await store.qualities(id);
    assert.deepEqual(counts(lower!), cleared);
    assert.deepEqual(
      [lower!.made_by, lower!.width, lower!.height, lower!.rendition, lower!.feed_topic !== null],
      ['transcode', 640, 360, '360p', true],
      'its plan stays',
    );
    assert.deepEqual(await store.segments(id, '360p'), []);
    assert.equal(source!.tag_uid, 7, 'the other quality stays');
    assert.equal((await store.segments(id, 'source')).length, 1);

    await store.changeStamp(id, OTHER_BATCH);
    assert.equal((await store.get())?.batch_id, OTHER_BATCH);
    for (const quality of await store.qualities(id)) assert.deepEqual(counts(quality), cleared);
    assert.deepEqual(await store.segments(id, 'source'), []);
  });

  it('names the export’s and the import’s folders to keep', async () => {
    assert.deepEqual(await store.keptFolders(), []);
    const created = await store.create(newImport(await uploadStream()));
    assert.ok('row' in created);
    await store.pause(created.row.id, 'user', 'p', new Date());
    const exported = await database.pool.query<{ id: string }>(
      `INSERT INTO stream_exports (id, stream_id, rendition, quality, feed_owner, feed_topic, manifest_index, state,
                                   file_name, size_bytes, finished_at, started_by)
       VALUES ($1, $2, 'source', 'source', $3, $4, 0, 'done', 'kept.mp4', 10, NOW(), 'itest') RETURNING id`,
      [randomUUID(), await uploadStream(), STAGE_OWNER, randomUUID()],
    );
    assert.deepEqual((await store.keptFolders()).sort(), [created.row.id, exported.rows[0]!.id].sort());
  });

  it('gives the stream its recording, a ladder its renditions, and each quality its complete archive row', async () => {
    const streamId = await uploadStream();
    const id = await verifying(streamId);
    const input = finishOf(id, await store.qualities(id));
    assert.ok(await store.finish(input));

    const stream = await streams.findById(streamId);
    assert.deepEqual(
      [stream?.manifest_index, stream?.duration_seconds, stream?.ended_at?.toISOString()],
      [0, 6, '2026-12-01T11:00:00.000Z'],
    );
    const row = await store.get();
    assert.deepEqual([row?.state, row?.finished_at?.toISOString()], ['done', '2026-12-01T11:00:00.000Z']);
    assert.deepEqual(
      (await store.qualities(id)).map((quality) => [quality.state, quality.manifest_index]),
      [
        ['done', 0],
        ['done', 0],
      ],
    );
    const renditions = await database.pool.query(
      `SELECT name, height, bandwidth, manifest_index FROM stream_renditions WHERE stream_id = $1 ORDER BY height DESC`,
      [streamId],
    );
    assert.deepEqual(
      renditions.rows.map((rendition) => [
        rendition.name,
        rendition.height,
        rendition.bandwidth,
        rendition.manifest_index,
      ]),
      [
        ['1080p', 1080, 3_000_000, 0],
        ['360p', 360, 3_000_000, 0],
      ],
    );
    const archived = await database.pool.query(
      `SELECT rendition, batch_id, feed_owner, state, chunks FROM stream_archives WHERE stream_id = $1 ORDER BY rendition`,
      [streamId],
    );
    assert.deepEqual(
      archived.rows.map((archive) => [
        archive.rendition,
        archive.batch_id,
        archive.feed_owner,
        archive.state,
        archive.chunks,
      ]),
      [
        ['1080p', BATCH, BRAND_OWNER, 'complete', 900],
        ['360p', BATCH, BRAND_OWNER, 'complete', 900],
      ],
    );
  });

  it('writes one quality with no rendition rows, and nothing when not verifying or the stream holds a recording', async () => {
    const streamId = await uploadStream();
    const id = await verifying(streamId);
    const all = finishOf(id, await store.qualities(id));
    const single = {
      ...all,
      qualities: all.qualities.slice(0, 1).map((quality) => ({ ...quality, rendition: 'source' })),
    };
    const count = async (table: string) =>
      (await database.pool.query(`SELECT 1 FROM ${table} WHERE stream_id = $1`, [streamId])).rowCount;

    await database.pool.query('UPDATE streams SET manifest_index = 3 WHERE id = $1', [streamId]);
    assert.equal(await store.finish(single), false, 'the stream holds a recording');
    assert.equal((await store.get())?.state, 'verifying', 'nothing written');
    assert.equal(await count('stream_archives'), 0);

    await database.pool.query('UPDATE streams SET manifest_index = NULL WHERE id = $1', [streamId]);
    assert.ok(await store.finish(single));
    assert.equal(await count('stream_renditions'), 0);
    const archived = await database.pool.query('SELECT rendition FROM stream_archives WHERE stream_id = $1', [
      streamId,
    ]);
    assert.deepEqual(archived.rows, [{ rendition: 'source' }]);
    assert.equal(await store.finish(single), false, 'done already');
  });

  it('views the import with its stream’s title, its qualities and a dismissal, which only a done import takes', async () => {
    const streamId = await uploadStream('The view’s stream');
    const id = await verifying(streamId);
    await store.dismiss(id, userId);
    let view = await store.view(userId);
    assert.deepEqual([view?.stream_title, view?.qualities.length, view?.dismissed], ['The view’s stream', 2, false]);

    assert.ok(await store.finish(finishOf(id, await store.qualities(id))));
    await store.dismiss(id, userId);
    await store.dismiss(id, userId);
    view = await store.view(userId);
    assert.equal(view?.dismissed, true);
    assert.equal((await store.view(null))?.dismissed, false);
  });

  it('removes the import with its qualities and ledger', async () => {
    const created = await store.create(newImport(await uploadStream()));
    assert.ok('row' in created);
    await store.addSegment({
      import_id: created.row.id,
      quality: 'source',
      sequence: 0,
      reference: REF(1),
      bytes: 1,
      duration_seconds: 2,
    });
    await store.remove(created.row.id);
    assert.equal(await store.get(), null);
    assert.equal((await database.pool.query('SELECT 1 FROM stream_import_qualities')).rowCount, 0);
    assert.equal((await database.pool.query('SELECT 1 FROM stream_import_segments')).rowCount, 0);
  });

  it('goes with its stream', async () => {
    const streamId = await uploadStream();
    const created = await store.create(newImport(streamId));
    assert.ok('row' in created);
    await database.pool.query('DELETE FROM streams WHERE id = $1', [streamId]);
    assert.equal(await store.get(), null);
  });
});

describe('migration 042', () => {
  it('adds publish_when_done, not null and false by default', async () => {
    const column = await database.pool.query<{ data_type: string; is_nullable: string; column_default: string }>(
      `SELECT data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_name = 'stream_imports' AND column_name = 'publish_when_done'`,
    );
    assert.deepEqual(column.rows, [{ data_type: 'boolean', is_nullable: 'NO', column_default: 'false' }]);
  });
});
