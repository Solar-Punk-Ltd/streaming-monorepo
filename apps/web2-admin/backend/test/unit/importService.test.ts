import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { ArchiveNodeError } from '../../src/domain/archive/ArchiveNode.js';
import { MediaDiskFullError } from '../../src/domain/import/ImportMedia.js';
import { Logger } from '../../src/domain/Logger.js';
import { ImportService, importActionsFor, type ImportServiceOptions } from '../../src/domain/import/ImportService.js';
import { rungTopicFor } from '../../src/domain/import/recordingLayout.js';
import { RecordingWriter } from '../../src/domain/import/RecordingWriter.js';
import type { StreamRow } from '../../src/types/index.js';
import { FakeStreams } from './support/exportFakes.js';
import { InMemoryAuditLog, streamRow, TEST_OPERATOR } from './support/fakes.js';
import {
  FakeMedia,
  FakeNode,
  FakePublisher,
  FakeTargets,
  Gate,
  InMemoryImportStore,
  videoProbe,
} from './support/importJobFakes.js';

const IMPORT_ID = 'a1b2c3d4-0000-4000-8000-000000000001';
const EXPORT_ID = 'e0e0e0e0-0000-4000-8000-000000000009';
const STAMP = 'a'.repeat(64);
const OTHER_STAMP = 'b'.repeat(64);
const OWNER = 'c'.repeat(40);
const OTHER_OWNER = 'd'.repeat(40);

let dir: string;
let streams: FakeStreams;
let store: InMemoryImportStore;
let media: FakeMedia;
let node: FakeNode;
let targets: FakeTargets;
let audit: InMemoryAuditLog;
let publisher: FakePublisher;
let service: ImportService;
let stream: StreamRow;
let maxBytes: number | null;
/** The other jobs as the options read them: the sentence of an export or an archive holding the place, and a kept file. */
const others = { export: null as string | null, archive: null as string | null, kept: false };

function makeService(over: Partial<ImportServiceOptions> = {}): ImportService {
  return new ImportService(
    {
      store,
      streams,
      media,
      node,
      writers: (admit) => new RecordingWriter(node, store, { admit }),
      targets,
      receiver: { maxBytes: async () => maxBytes },
      jobs: {
        exportHoldingPlace: async () => others.export,
        archiveHoldingPlace: async () => others.archive,
        keptExport: async () => others.kept,
      },
      audit,
      publisher,
    },
    {
      dir,
      pushWindowChunks: 1_000_000,
      retryDelaysMs: [1, 1],
      pollMs: 2,
      tagStallMs: 5_000,
      fundsCheckMs: 0,
      progressSaveMs: 0,
      watchIntervalMs: 60_000,
      // A disk with room, so no run hangs on the machine's own; the test of the default reader leaves it out.
      disk: { space: async () => ({ free: 1e12, total: 2e12 }) },
      ...over,
    },
  );
}

/**
 * An upload stream and its import, its file whole in the buffer, with `qualities` named, the file's own first. The
 * stream belongs to the import's address, as the start makes it. With `publishWhenDone`, the start chose to publish it
 * once the import is done.
 */
async function upload(qualities: string[], choice: { publishWhenDone?: boolean } = {}): Promise<void> {
  stream = streamRow({
    status: 'draft',
    manifest_index: null,
    duration_seconds: null,
    stage_id: null,
    title: 'Launch',
    owner: OWNER,
  });
  streams.rows.set(stream.id, stream);
  store.seed({
    id: IMPORT_ID,
    streamId: stream.id,
    batchId: STAMP,
    feedOwner: OWNER,
    anchor: new Date('2026-12-01T10:00:00.000Z'),
    qualities,
    ...choice,
  });
  await mkdir(path.join(dir, IMPORT_ID), { recursive: true });
  await writeFile(path.join(dir, IMPORT_ID, 'upload'), 'the uploaded file');
}

async function runToEnd(): Promise<void> {
  await service.fileReceived(IMPORT_ID);
  await service.settled();
}

/** Where the import stands, for a wait that gave up. */
async function importNow(): Promise<string> {
  const row = await store.get();
  if (!row) return 'no import';
  const pause = row.pause_reason ? `, paused as ${row.pause_reason}: ${row.pause_message ?? ''}` : '';
  const qualities = store.qualityRows.map((quality) => `${quality.name} ${quality.state}`).join(', ');
  return `state ${row.state}${pause}; ${qualities}; ${node.posts.length} posts`;
}

/** Polls `seen` until it answers true, and fails after `ms` saying what it waited for and where the import stood. */
async function until(seen: () => boolean | Promise<boolean>, what: string, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await seen())) {
    if (Date.now() > deadline) assert.fail(`waited ${ms} ms for ${what}; the import: ${await importNow()}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

/** Waits for the job to settle, and fails the test rather than hanging when it does not within `ms`. */
async function settledWithin(ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      void importNow().then((now) => reject(new Error(`the job did not settle within ${ms} ms; the import: ${now}`)));
    }, ms);
  });
  try {
    await Promise.race([service.settled(), late]);
  } finally {
    clearTimeout(timer);
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

/** How many times each segment reference was posted. */
function postsPerReference(): number[] {
  const counts = new Map<string, number>();
  for (const post of node.segmentPosts()) counts.set(post.reference, (counts.get(post.reference) ?? 0) + 1);
  return [...counts.values()];
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'import-service-test-'));
  streams = new FakeStreams();
  store = new InMemoryImportStore(streams);
  media = new FakeMedia();
  node = new FakeNode();
  targets = new FakeTargets();
  targets.stamps.set(STAMP, { capacityChunks: 1_000_000, label: 'Launch archive', problem: null });
  targets.stamps.set(OTHER_STAMP, { capacityChunks: 1_000_000, label: 'Second archive', problem: null });
  audit = new InMemoryAuditLog();
  publisher = new FakePublisher(streams);
  maxBytes = 50e9;
  others.export = null;
  others.archive = null;
  others.kept = false;
  service = makeService();
});

afterEach(async () => {
  await service.shutdown();
  await rm(dir, { recursive: true, force: true });
});

describe('ImportService: a whole run', () => {
  it("writes one quality: checks the file, cuts it by copy, posts it, writes its playlist into slot 0 of the stream's own feed, and gives the stream its recording", async () => {
    await upload(['source']);
    await runToEnd();

    const row = await store.get();
    assert.equal(row?.state, 'done', await importNow());
    assert.deepEqual(row?.checked?.width, 1920);
    assert.deepEqual(
      media.calls.map((call) => [call.rung, call.source, call.cuts]),
      [['1080p', true, undefined]],
    );
    assert.equal(node.segmentPosts(STAMP).length, 5);
    const playlists = node.playlistPosts();
    assert.deepEqual(
      playlists.map((post) => post.slot),
      [{ owner: OWNER, topic: stream.topic, index: 0 }],
      'one playlist, in slot 0 of the stream topic, and no master',
    );
    const tag = node.segmentPosts()[0]!.tagUid;
    assert.equal(playlists[0]!.tagUid, tag, 'the playlist goes under the quality tag');
    const refs = (await store.segments(IMPORT_ID, 'source')).map((segment) => segment.reference);
    assert.equal(
      playlists[0]!.text,
      [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:2',
        '#EXT-X-PLAYLIST-TYPE:VOD',
        '#EXT-X-MEDIA-SEQUENCE:0',
        '',
        '#EXT-X-PROGRAM-DATE-TIME:2026-12-01T10:00:00.000Z',
        '#EXTINF:2,',
        refs[0],
        '#EXT-X-PROGRAM-DATE-TIME:2026-12-01T10:00:02.000Z',
        '#EXTINF:2,',
        refs[1],
        '#EXT-X-PROGRAM-DATE-TIME:2026-12-01T10:00:04.000Z',
        '#EXTINF:2,',
        refs[2],
        '#EXT-X-PROGRAM-DATE-TIME:2026-12-01T10:00:06.000Z',
        '#EXTINF:2,',
        refs[3],
        '#EXT-X-PROGRAM-DATE-TIME:2026-12-01T10:00:08.000Z',
        '#EXTINF:1.5,',
        refs[4],
        '#EXT-X-ENDLIST',
        '',
      ].join('\n'),
      "the uploader's recording form, dated from the stream's date",
    );

    const finished = store.finished!;
    assert.equal(finished.manifestIndex, 0);
    assert.equal(finished.durationSeconds, 9.5);
    assert.deepEqual(
      finished.qualities.map((quality) => [
        quality.name,
        quality.rendition,
        quality.feedTopic,
        quality.width,
        quality.height,
        quality.segments,
        quality.manifestIndex,
      ]),
      [['source', 'source', stream.topic, 1920, 1080, 5, 0]],
    );
    assert.equal(finished.qualities[0]!.chunks, node.tags.get(tag)!.split);
    assert.equal(streams.rows.get(stream.id)!.manifest_index, 0, 'the stream holds its recording');
    assert.equal(await exists(path.join(dir, IMPORT_ID)), false, 'the buffer is empty once done');
    assert.equal(await service.importHoldingPlace(), null, 'a finished import holds the place no longer');
    assert.ok(audit.entries.some((entry) => entry.action === 'import.done' && entry.streamId === stream.id));
  });

  it("writes a ladder: the file's own quality first, each lower one cut where its segments start, one quality in the buffer at a time, and the master last", async () => {
    await upload(['source', '720p', '480p']);
    await runToEnd();

    assert.equal((await store.get())?.state, 'done', await importNow());
    assert.deepEqual(
      media.calls.map((call) => [call.rung, call.source, call.cuts]),
      [
        ['1080p', true, undefined],
        ['720p', false, [2, 4, 6, 8]],
        ['480p', false, [2, 4, 6, 8]],
      ],
    );
    assert.deepEqual(
      media.calls.map((call) => call.foldersBefore),
      [[], [], []],
      "a quality's segments leave the buffer before the next one is cut",
    );

    const finished = store.finished!;
    assert.deepEqual(
      finished.qualities.map((quality) => [
        quality.name,
        quality.rendition,
        quality.feedTopic,
        quality.width,
        quality.height,
      ]),
      [
        ['source', '1080p', rungTopicFor(stream.topic, '1080p'), 1920, 1080],
        ['720p', '720p', rungTopicFor(stream.topic, '720p'), 1280, 720],
        ['480p', '480p', rungTopicFor(stream.topic, '480p'), 854, 480],
      ],
    );
    assert.equal(finished.qualities[0]!.bucketSumAfter, finished.qualities[1]!.bucketSumBefore);
    assert.equal(finished.qualities[1]!.bucketSumAfter, finished.qualities[2]!.bucketSumBefore);
    assert.ok(finished.qualities[2]!.bucketSumAfter! > finished.qualities[2]!.bucketSumBefore!);

    assert.deepEqual(
      node.playlistPosts().map((post) => `${post.slot!.topic}@${post.slot!.index}`),
      [
        `${rungTopicFor(stream.topic, '1080p')}@0`,
        `${rungTopicFor(stream.topic, '720p')}@0`,
        `${rungTopicFor(stream.topic, '480p')}@0`,
        `${stream.topic}@0`,
      ],
    );
    assert.equal(
      node.playlistPosts()[3]!.text,
      [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-INDEPENDENT-SEGMENTS',
        '#EXT-X-STREAM-INF:BANDWIDTH=1320000,AVERAGE-BANDWIDTH=1200000,RESOLUTION=854x480',
        `swarm://${OWNER}/${rungTopicFor(stream.topic, '480p')}`,
        '#EXT-X-STREAM-INF:BANDWIDTH=3080000,AVERAGE-BANDWIDTH=2800000,RESOLUTION=1280x720',
        `swarm://${OWNER}/${rungTopicFor(stream.topic, '720p')}`,
        '#EXT-X-STREAM-INF:BANDWIDTH=5500000,AVERAGE-BANDWIDTH=5000000,RESOLUTION=1920x1080',
        `swarm://${OWNER}/${rungTopicFor(stream.topic, '1080p')}`,
        '',
      ].join('\n'),
      'the master names every quality, lowest first, with the sizes the check planned and the bitrates the cut measured',
    );
    const timelines = node
      .playlistPosts()
      .slice(0, 3)
      .map((post) => post.text!.split('\n').filter((line) => !/^[0-9a-f]{64}$/.test(line)));
    assert.deepEqual(timelines[1], timelines[0], 'segment n has one length and one date in every quality');
    assert.deepEqual(timelines[2], timelines[0]);
  });

  it("drops a quality named at or above the file's top rung, and records why the file's own quality is re-encoded", async () => {
    // A 720p picture whose video runs at 3800 kbit/s, above 720p's 2800: the media module re-encodes it.
    media.probeResult = videoProbe({ width: 1280, height: 720 });
    await upload(['source', '720p', '480p']);
    await runToEnd();

    assert.equal((await store.get())?.state, 'done', await importNow());
    assert.equal(
      (await store.get())?.checked?.transcodeReason,
      'The file is taken and re-encoded to H.264, because its video runs at 3800 kbit/s, above the 2800 of 720p.',
    );
    assert.deepEqual(
      media.calls.map((call) => call.rung),
      ['720p', '480p'],
    );
    assert.deepEqual(
      store.finished!.qualities.map((quality) => [quality.name, quality.rendition]),
      [
        ['source', '720p'],
        ['480p', '480p'],
      ],
    );
  });

  it('waits while a file is still arriving, and checks it once the watch finds it whole', async () => {
    await upload(['source']);
    store.row!.bytes_received = 100;
    await service.fileReceived(IMPORT_ID);
    await service.settled();
    assert.equal((await store.get())?.state, 'receiving');
    assert.equal(media.probes.length, 0);

    store.row!.bytes_received = store.row!.size_bytes;
    await service.tick();
    await service.settled();
    assert.equal((await store.get())?.state, 'done', await importNow());
  });

  it("lands the cut's progress and the tag's counts before the save that ends each step, so none leaves an older value behind", async () => {
    // Progress and count saves take a while to land; the cut's last report is short of the 9.5 s it ends at.
    store.slowProgressMs = 40;
    media.progressSeconds = 4;
    await upload(['source']);
    await runToEnd();
    assert.equal((await store.get())?.state, 'done', await importNow());

    const saves = store.saves.filter((save) => save.quality === 'source').map((save) => save.progress);
    const cut = saves.findIndex((progress) => progress.state === 'writing');
    const posted = saves.findIndex((progress) => progress.state === 'verifying');
    assert.ok(cut >= 0 && posted > cut, 'the cut ended, then the posts');
    assert.deepEqual(
      saves.slice(cut + 1).filter((progress) => progress.preparedSeconds !== undefined),
      [],
      "no progress lands after the cut's own save",
    );
    const final = saves[posted]!.chunksPosted!;
    assert.deepEqual(
      saves
        .slice(posted + 1)
        .filter((progress) => progress.chunksPosted !== undefined && progress.chunksPosted < final),
      [],
      'no count lands under the one saved after the last post',
    );
    // And both were saved on the way, so the two above hold of saves that happened.
    assert.ok(
      saves.slice(0, cut).some((progress) => progress.preparedSeconds === 4),
      'the cut saved its progress',
    );
    assert.ok(
      saves.slice(cut, posted).some((progress) => progress.state === undefined && progress.chunksPosted !== undefined),
      'the push window saved the counts',
    );
  });
});

describe('ImportService: it pauses, and a user decides', () => {
  it("pauses as file, with ffprobe's finding, when the file is no video it can take, and offers another file or cancel", async () => {
    media.probeError = new Error('There is no picture in this file.');
    await upload(['source']);
    await runToEnd();

    const row = await store.get();
    assert.equal(row?.state, 'paused');
    assert.equal(row?.pause_reason, 'file');
    assert.match(row?.pause_message ?? '', /There is no picture in this file\./);
    assert.equal(media.calls.length, 0);
    assert.deepEqual((await service.current(null))?.actions, ['replace_file', 'cancel']);
  });

  it("pauses as file with the verdict's sentence when the media module refuses the file", async () => {
    const probe = videoProbe();
    probe.video.keyframes = { count: 0, longestSegment: 0 };
    media.probeResult = probe;
    await upload(['source']);
    await runToEnd();
    const row = await store.get();
    assert.equal(row?.pause_reason, 'file');
    assert.equal(row?.pause_message, 'The file cannot be taken, because its video has no keyframe to start from.');
  });

  it('pauses as disk before cutting when the disk lacks the room, and when ffmpeg runs out of it, and carries on after Try again', async () => {
    let free = 1_000;
    service = makeService({ disk: { space: async () => ({ free, total: 100_000 }) } });
    await upload(['source']);
    await runToEnd();
    let row = await store.get();
    assert.equal(row?.pause_reason, 'disk');
    assert.equal(row?.paused_in, 'preparing');
    assert.equal(media.calls.length, 0, 'nothing is cut while the disk lacks the room');

    free = 1e9;
    media.failNext = new MediaDiskFullError('No space left on device');
    await service.act(TEST_OPERATOR, IMPORT_ID, { action: 'resume' });
    await service.settled();
    row = await store.get();
    assert.equal(row?.pause_reason, 'disk');
    assert.match(row?.pause_message ?? '', /ran out of disk cutting the 1080p quality/);

    await service.act(TEST_OPERATOR, IMPORT_ID, { action: 'resume' });
    await service.settled();
    assert.equal((await store.get())?.state, 'done', await importNow());
    assert.equal(media.calls.length, 2);
  });

  it('reads the disk itself when it is given no reader, and keeps its share free before a cut', async () => {
    // The share kept free is the whole disk, so the machine's own disk lacks the room, whatever it holds.
    service = makeService({ disk: undefined, keepFreeFraction: 1 });
    await upload(['source']);
    await runToEnd();
    const row = await store.get();
    assert.equal(row?.pause_reason, 'disk', await importNow());
    assert.equal(row?.paused_in, 'preparing');
    assert.match(row?.pause_message ?? '', /free and keeps .+ of it free, 100% of its disk/);
    assert.equal(media.calls.length, 0, 'nothing is cut');
  });

  it("pauses as problem with ffmpeg's words when the cut fails otherwise", async () => {
    media.failNext = new Error('ffmpeg exited with code 1: Invalid data found when processing input');
    await upload(['source']);
    await runToEnd();
    const row = await store.get();
    assert.equal(row?.pause_reason, 'problem');
    assert.match(row?.pause_message ?? '', /Cutting the 1080p quality failed: ffmpeg exited with code 1/);
  });

  it("pauses as problem when a lower quality comes out with another number of segments than the file's own", async () => {
    media.segmentCounts.set('720p', 3);
    await upload(['source', '720p']);
    await runToEnd();
    const row = await store.get();
    assert.equal(row?.pause_reason, 'problem');
    assert.match(row?.pause_message ?? '', /720p quality came out with 3 segments, where the file's own has 5/);
    assert.equal(node.segmentPosts().length, 5, 'nothing of the 720p quality is posted');
  });

  it('pauses as problem when a quality comes out at another size than the check planned', async () => {
    media.sizes.set('720p', { width: 1280, height: 716 });
    await upload(['source', '720p']);
    await runToEnd();
    const row = await store.get();
    assert.equal(row?.pause_reason, 'problem');
    assert.match(row?.pause_message ?? '', /at 1280x716, where the check planned it re-encoded at 1280x720/);
  });

  it('pauses as batch at the check when the stamp lacks the room, before anything is cut or posted, and writes everything onto another stamp', async () => {
    targets.stamps.set(STAMP, { capacityChunks: 3, label: 'Small archive', problem: null });
    await upload(['source', '720p']);
    await runToEnd();

    let row = await store.get();
    assert.equal(row?.pause_reason, 'batch');
    assert.equal(row?.paused_in, 'checking');
    assert.match(row?.pause_message ?? '', /Small archive has room for about 3 more chunks/);
    assert.equal(media.calls.length, 0);
    assert.equal(node.posts.length, 0);
    assert.deepEqual((await service.current(null))?.actions, ['use_stamp', 'resume', 'cancel']);

    await service.act(TEST_OPERATOR, IMPORT_ID, { action: 'use_stamp', batchId: OTHER_STAMP });
    await service.settled();
    row = await store.get();
    assert.equal(row?.state, 'done', await importNow());
    assert.equal(row?.batch_id, OTHER_STAMP);
    assert.equal(node.segmentPosts(OTHER_STAMP).length, 10);
    assert.equal(node.segmentPosts(STAMP).length, 0);
    assert.ok(audit.entries.some((entry) => entry.action === 'import.use_stamp'));
  });

  it('pauses as batch when the node finds the stamp full mid-way, and writes the whole recording onto another stamp from its first segment', async () => {
    node.failPosts.push(null, null, new ArchiveNodeError('batch_full', 'The batch is full.', 402));
    await upload(['source']);
    await runToEnd();

    let row = await store.get();
    assert.equal(row?.pause_reason, 'batch');
    assert.equal(row?.paused_in, 'writing');
    assert.equal(node.segmentPosts(STAMP).length, 2);

    await service.act(TEST_OPERATOR, IMPORT_ID, { action: 'use_stamp', batchId: OTHER_STAMP });
    await service.settled();
    row = await store.get();
    assert.equal(row?.state, 'done', await importNow());
    assert.equal(node.segmentPosts(OTHER_STAMP).length, 5, 'every segment from the first onto the new stamp');
    assert.ok(node.playlistPosts().every((post) => post.batchId === OTHER_STAMP));
  });

  it('checks the room for the whole recording on another stamp before anything is posted onto it, after a pause mid-way too', async () => {
    node.failPosts.push(null, null, new ArchiveNodeError('batch_full', 'The batch is full.', 402));
    await upload(['source', '720p']);
    await runToEnd();
    let row = await store.get();
    assert.equal(row?.pause_reason, 'batch');
    assert.equal(row?.paused_in, 'writing');

    // Room for the file's own quality, 8 chunks by the check's measure, and not for the 720p beside it: 1076 in all.
    targets.stamps.set(OTHER_STAMP, { capacityChunks: 100, label: 'Second archive', problem: null });
    await service.act(TEST_OPERATOR, IMPORT_ID, { action: 'use_stamp', batchId: OTHER_STAMP });
    await service.settled();
    row = await store.get();
    assert.equal(row?.pause_reason, 'batch', await importNow());
    assert.equal(row?.paused_in, 'checking');
    assert.equal(
      row?.pause_message,
      'The archive stamp Second archive has room for about 100 more chunks, and this upload needs up to 1076. Choose another stamp, or buy a new one.',
    );
    assert.equal(node.segmentPosts(OTHER_STAMP).length, 0, 'nothing goes onto a stamp that cannot hold it all');
  });

  it('refuses another stamp that the manager does not list as writable', async () => {
    targets.stamps.set(STAMP, { capacityChunks: 3, label: 'Small archive', problem: null });
    targets.stamps.set(OTHER_STAMP, { capacityChunks: 1e6, label: 'Old', problem: 'The archive stamp has run out.' });
    await upload(['source']);
    await runToEnd();
    await assert.rejects(
      service.act(TEST_OPERATOR, IMPORT_ID, { action: 'use_stamp', batchId: OTHER_STAMP }),
      /The archive stamp has run out\. Choose another stamp\./,
    );
    assert.equal((await store.get())?.batch_id, STAMP);
  });

  it('asks a node that does not answer again, then pauses as node, and carries on once it answers', async () => {
    const silent = () => new ArchiveNodeError('node', 'The catalogue node did not answer.');
    node.failPosts.push(silent(), silent(), silent());
    await upload(['source']);
    await runToEnd();
    let row = await store.get();
    assert.equal(row?.pause_reason, 'node');
    assert.equal(node.failPosts.length, 0, 'asked once and twice again');

    await service.act(TEST_OPERATOR, IMPORT_ID, { action: 'resume' });
    await service.settled();
    row = await store.get();
    assert.equal(row?.state, 'done', await importNow());
  });

  it('pauses as node when there is no catalogue node, and as funds when its chequebook is under the floor', async () => {
    targets.nodeProblem = 'The manager has not designated a catalogue node yet.';
    await upload(['source']);
    await runToEnd();
    let row = await store.get();
    assert.equal(row?.pause_reason, 'node');
    assert.equal(row?.pause_message, 'The manager has not designated a catalogue node yet.');

    targets.nodeProblem = null;
    targets.funds = "The catalogue node's chequebook is under the archive's floor.";
    await service.act(TEST_OPERATOR, IMPORT_ID, { action: 'resume' });
    await service.settled();
    row = await store.get();
    assert.equal(row?.pause_reason, 'funds');
    assert.equal(row?.paused_in, 'writing');
    assert.equal(node.posts.length, 0, 'nothing is posted while the chequebook cannot pay');
  });

  it('waits in the push window while the node pushes, and pauses as problem when the tag stops moving', async () => {
    node.autoSync = false;
    service = makeService({ pushWindowChunks: 1, tagStallMs: 40 });
    await upload(['source']);
    await service.fileReceived(IMPORT_ID);
    await settledWithin(2_000);
    const row = await store.get();
    assert.equal(row?.pause_reason, 'problem');
    assert.match(row?.pause_message ?? '', /has pushed none of the upload's chunks/);
    assert.equal(node.segmentPosts().length, 1, 'no post past the window');
  });

  it('carries on past the push window once the node pushes', async () => {
    node.autoSync = false;
    service = makeService({ pushWindowChunks: 1 });
    await upload(['source']);
    await service.fileReceived(IMPORT_ID);
    await until(() => node.segmentPosts().length === 1, 'the first post');
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(node.segmentPosts().length, 1, 'the second post waits for the first to be pushed');

    node.autoSync = true;
    node.syncAll();
    await service.settled();
    assert.equal((await store.get())?.state, 'done', await importNow());
    assert.equal(node.segmentPosts().length, 5);
  });

  it('cuts and posts a quality again under a new tag when the node forgot its tag before it was confirmed', async () => {
    node.autoSync = false;
    await upload(['source']);
    await service.fileReceived(IMPORT_ID);
    await until(async () => (await store.get())?.state === 'verifying', 'the verify');
    const forgotten = store.qualityRows[0]!.tag_uid!;
    node.forget(forgotten);
    node.autoSync = true;
    await service.settled();

    assert.equal((await store.get())?.state, 'done', await importNow());
    assert.deepEqual(store.resets, ['source']);
    assert.equal(media.calls.length, 2, 'cut again');
    assert.notEqual(store.finished!.qualities[0]!.chunks, 0);
    assert.ok(node.playlistPosts().every((post) => post.tagUid !== forgotten));
  });

  it('cuts and posts a quality again under a new tag when the node lost count of it after its last post', async () => {
    node.autoSync = false;
    await upload(['source']);
    await service.fileReceived(IMPORT_ID);
    await until(async () => (await store.get())?.state === 'verifying', 'the verify');
    const quality = store.qualityRows[0]!;
    assert.equal(quality.chunks_posted, node.tags.get(quality.tag_uid!)!.split, 'the split read after the last post');
    node.loseCount(quality.tag_uid!, 3);
    node.autoSync = true;
    await service.settled();

    assert.equal((await store.get())?.state, 'done', await importNow());
    assert.deepEqual(store.resets, ['source']);
    assert.equal(media.calls.length, 2, 'cut again');
  });

  it("checks the room for every quality picked, together, at the check: the file's bytes for a copied one, its bitrate and the sound over the length for a re-encoded one", async () => {
    targets.stamps.set(STAMP, { capacityChunks: 100, label: 'Small archive', problem: null });
    await upload(['source', '720p']);
    await runToEnd();
    const row = await store.get();
    assert.equal(row?.pause_reason, 'batch');
    assert.equal(row?.paused_in, 'checking');
    // 9.5 s in segments of 2 s is 5. The copied 1080p is the file's 4000 bytes: (1 + 5) x 1.25, 8 chunks. The
    // re-encoded 720p is 9.5 s of 2800 kbit/s and the file's 128 kbit/s of sound, 3,477,000 bytes: (849 + 5) x 1.25,
    // 1068 chunks.
    assert.equal(
      row?.pause_message,
      'The archive stamp Small archive has room for about 100 more chunks, and this upload needs up to 1076. Choose another stamp, or buy a new one.',
    );
    assert.equal(node.posts.length, 0);
  });

  it('writes the file alone onto a stamp that holds it but not a lower quality too', async () => {
    targets.stamps.set(STAMP, { capacityChunks: 100, label: 'Small archive', problem: null });
    await upload(['source']);
    await runToEnd();
    assert.equal((await store.get())?.state, 'done', await importNow());
  });

  it("pauses as problem with the writer's sentence when the key signs as another address than the stream's owner", async () => {
    const sentence = "The brand key signs as another address than the stream's owner.";
    node.failPosts.push(null, null, null, null, null, new ArchiveNodeError('wrong_address', sentence));
    await upload(['source']);
    await runToEnd();
    const row = await store.get();
    assert.equal(row?.pause_reason, 'problem');
    assert.equal(row?.paused_in, 'verifying');
    assert.equal(row?.pause_message, sentence);
    assert.equal(node.playlistPosts().length, 0);
  });

  it('pauses as problem when the stream holds a recording by the last step', async () => {
    await upload(['source']);
    streams.rows.get(stream.id)!.manifest_index = 7;
    await runToEnd();
    const row = await store.get();
    assert.equal(row?.pause_reason, 'problem');
    assert.match(row?.pause_message ?? '', /holds a recording already/);
  });

  it('pauses as problem at the check when the stream belongs to another address than the upload writes under, before anything is cut or posted', async () => {
    await upload(['source']);
    streams.rows.get(stream.id)!.owner = OTHER_OWNER;
    await runToEnd();
    const row = await store.get();
    assert.equal(row?.pause_reason, 'problem', await importNow());
    assert.equal(row?.paused_in, 'checking');
    assert.equal(
      row?.pause_message,
      '"Launch" now belongs to another address than the one this upload writes under, so the stream would not find its recording. Cancel the upload, and start it again.',
    );
    assert.equal(media.calls.length, 0);
    assert.equal(node.posts.length, 0);
  });

  it('pauses as problem before the last step when the stream came to belong to another address while the upload was written', async () => {
    node.autoSync = false;
    await upload(['source']);
    await service.fileReceived(IMPORT_ID);
    await until(async () => (await store.get())?.state === 'verifying', 'the verify');
    streams.rows.get(stream.id)!.owner = OTHER_OWNER;
    node.autoSync = true;
    node.syncAll();
    await service.settled();

    const row = await store.get();
    assert.equal(row?.pause_reason, 'problem', await importNow());
    assert.equal(row?.paused_in, 'verifying');
    assert.match(row?.pause_message ?? '', /now belongs to another address than the one this upload writes under/);
    assert.equal(store.finished, null, 'the last step did not run');
    assert.equal(streams.rows.get(stream.id)!.manifest_index, null, 'the stream holds no recording');
  });

  it("takes the stream's owner written with 0x and in capitals as the address the upload writes under", async () => {
    await upload(['source']);
    streams.rows.get(stream.id)!.owner = `0x${OWNER.toUpperCase()}`;
    await runToEnd();
    assert.equal((await store.get())?.state, 'done', await importNow());
  });
});

describe('ImportService: restarts, a pause by hand and a cancel', () => {
  it("carries on after a restart in writing, posting none of the ledger's segments again", async () => {
    node.gate = new Gate();
    node.gateAfter = 3;
    await upload(['source']);
    await service.fileReceived(IMPORT_ID);
    await until(() => node.gate!.waiting === 1, 'the fourth post');
    await service.shutdown();
    assert.equal((await store.get())?.state, 'writing');

    node.gate = null;
    service = makeService();
    await service.boot();
    await service.settled();
    assert.equal((await store.get())?.state, 'done', await importNow());
    assert.equal(node.segmentPosts().length, 5);
    assert.deepEqual(postsPerReference(), [1, 1, 1, 1, 1], 'each segment posted once');
  });

  it('cuts a quality again from its start after a restart while it was being cut', async () => {
    media.gate = new Gate();
    await upload(['source']);
    await service.fileReceived(IMPORT_ID);
    await until(() => media.gate!.waiting === 1, 'the cut');
    await service.shutdown();
    assert.equal((await store.get())?.state, 'preparing');

    media.gate = null;
    service = makeService();
    await service.boot();
    await service.settled();
    assert.equal((await store.get())?.state, 'done', await importNow());
    assert.equal(media.calls.length, 2);
  });

  it('writes the playlists once after a restart while it waited for Swarm', async () => {
    node.autoSync = false;
    await upload(['source', '720p']);
    await service.fileReceived(IMPORT_ID);
    await until(async () => (await store.get())?.state === 'verifying', 'the verify');
    await service.shutdown();

    node.autoSync = true;
    node.syncAll();
    service = makeService();
    await service.boot();
    await service.settled();
    assert.equal((await store.get())?.state, 'done', await importNow());
    assert.equal(node.playlistPosts().length, 3, 'two playlists and the master, once');
  });

  it('keeps the place while a user paused it, and carries on after resume', async () => {
    node.gate = new Gate();
    node.gateAfter = 2;
    await upload(['source']);
    await service.fileReceived(IMPORT_ID);
    await until(() => node.gate!.waiting === 1, 'the third post');

    const paused = await service.act(TEST_OPERATOR, IMPORT_ID, { action: 'pause' });
    assert.equal(paused?.state, 'paused');
    assert.equal(paused?.pauseReason, 'user');
    assert.equal(paused?.pausedIn, 'writing');
    assert.deepEqual(paused?.actions, ['resume', 'cancel']);
    assert.match((await service.importHoldingPlace()) ?? '', /The upload of "Launch" is paused/);

    node.gate = null;
    await service.act(TEST_OPERATOR, IMPORT_ID, { action: 'resume' });
    await service.settled();
    assert.equal((await store.get())?.state, 'done', await importNow());
    assert.deepEqual(postsPerReference(), [1, 1, 1, 1, 1]);
  });

  it('cancels: the row and the buffer go, the job stops, and nothing more is posted', async () => {
    node.gate = new Gate();
    node.gateAfter = 2;
    await upload(['source']);
    await service.fileReceived(IMPORT_ID);
    await until(() => node.gate!.waiting === 1, 'the third post');

    assert.equal(await service.act(TEST_OPERATOR, IMPORT_ID, { action: 'cancel' }), null);
    node.gate.open();
    await service.settled();
    assert.equal(await store.get(), null);
    assert.equal(await exists(path.join(dir, IMPORT_ID)), false);
    assert.equal(node.segmentPosts().length, 2);
    const cancelled = audit.entries.find((entry) => entry.action === 'import.cancel');
    assert.equal(cancelled?.details?.['fileName'], 'talk.mp4');
  });

  it('stops and empties the buffer when its stream was deleted under it', async () => {
    node.gate = new Gate();
    node.gateAfter = 1;
    await upload(['source']);
    await service.fileReceived(IMPORT_ID);
    await until(() => node.gate!.waiting === 1, 'the second post');

    // Deleting the stream deletes the import's row with it.
    await store.remove(IMPORT_ID);
    await service.tick();
    node.gate.open();
    await service.settled();
    assert.equal(await exists(path.join(dir, IMPORT_ID)), false);
    assert.equal(node.segmentPosts().length, 1);
  });

  it("at boot deletes the folders neither the import nor the export names, and empties a finished import's", async () => {
    await upload(['source']);
    store.row!.state = 'done';
    store.row!.finished_at = new Date();
    store.exportId = EXPORT_ID;
    for (const name of [EXPORT_ID, 'f1f1f1f1-0000-4000-8000-000000000003', 'notes']) {
      await mkdir(path.join(dir, name), { recursive: true });
    }
    await service.boot();
    assert.deepEqual((await readdir(dir)).sort(), [EXPORT_ID, 'notes']);
  });
});

describe('ImportService: what the panel reads', () => {
  it('shows each quality with its label, how it is made and the segments written so far', async () => {
    node.gate = new Gate();
    node.gateAfter = 2;
    await upload(['source', '720p']);
    await service.fileReceived(IMPORT_ID);
    await until(() => node.gate!.waiting === 1, 'the third post');

    const summary = await service.current(TEST_OPERATOR.userId);
    assert.equal(summary?.state, 'writing');
    assert.equal(summary?.batchLabel, 'Launch archive');
    assert.deepEqual(
      summary?.qualities.map((quality) => [
        quality.name,
        quality.label,
        quality.by,
        quality.state,
        quality.segmentsWritten,
        quality.segmentsTotal,
      ]),
      [
        ['source', '1080p', 'copy', 'writing', 2, 5],
        ['720p', '720p', 'transcode', 'waiting', 0, null],
      ],
    );
    assert.deepEqual(summary?.actions, ['pause', 'cancel']);
    node.gate.open();
    await service.settled();
  });

  it('offers each pause the choices the design gives it', () => {
    type Row = Parameters<typeof importActionsFor>[0];
    const offered = (state: Row['state'], reason: Row['pause_reason'] = null) =>
      importActionsFor({ state, pause_reason: reason }, false);
    assert.deepEqual(offered('receiving'), ['pause', 'replace_file', 'cancel']);
    assert.deepEqual(offered('writing'), ['pause', 'cancel']);
    assert.deepEqual(offered('paused', 'user'), ['resume', 'cancel']);
    assert.deepEqual(offered('paused', 'file'), ['replace_file', 'cancel']);
    assert.deepEqual(offered('paused', 'batch'), ['use_stamp', 'resume', 'cancel']);
    for (const reason of ['disk', 'node', 'funds', 'problem'] as const) {
      assert.deepEqual(offered('paused', reason), ['resume', 'cancel']);
    }
    assert.deepEqual(offered('done'), ['dismiss']);
    assert.deepEqual(importActionsFor({ state: 'done', pause_reason: null }, true), []);
  });
});

describe('ImportService: what the upload panel offers before a start', () => {
  /** An upload stream with no import, as "Upload a video" creates one. */
  function uploadStream(over: Partial<StreamRow> = {}): StreamRow {
    const row = streamRow({
      status: 'draft',
      manifest_index: null,
      stage_id: null,
      upload: true,
      title: 'Trailer',
      ...over,
    });
    streams.rows.set(row.id, row);
    return row;
  }

  it("offers the file's own quality and every lower rung, the largest file, and says a start deletes a kept export file", async () => {
    others.kept = true;
    const options = await service.optionsFor(uploadStream().id, TEST_OPERATOR.userId);
    assert.equal(options.refusal, null);
    assert.equal(options.title, 'Trailer');
    assert.equal(options.maxBytes, 50e9);
    assert.equal(options.partMaxBytes, 4 * 1024 * 1024);
    assert.deepEqual(
      options.qualities.map((quality) => [quality.name, quality.required]),
      [
        ['source', true],
        ['720p', false],
        ['480p', false],
        ['360p', false],
      ],
    );
    assert.equal(options.replacesExport, true);
    assert.equal(options.current, null);
  });

  it('says why none can start, in order: the stream, the place, ffmpeg, the node, the stamps, the disk', async () => {
    const refusal = async (row: StreamRow) => (await service.optionsFor(row.id, null)).refusal?.problem ?? null;
    assert.equal(await refusal(uploadStream({ upload: false })), 'not_upload_stream');
    assert.equal(await refusal(uploadStream({ manifest_index: 0 })), 'has_recording');

    const free = uploadStream();
    others.archive = 'The archive of "Keynote" is copying, started by test-operator.';
    assert.deepEqual((await service.optionsFor(free.id, null)).refusal, {
      problem: 'busy',
      message: 'The archive of "Keynote" is copying, started by test-operator.',
    });
    others.archive = null;
    media.tools = 'The server has no ffmpeg.';
    assert.equal(await refusal(free), 'no_ffmpeg');
    media.tools = null;
    targets.nodeProblem = 'The manager has not designated a catalogue node yet.';
    assert.equal(await refusal(free), 'no_node');
    targets.nodeProblem = null;
    for (const [batch, stamp] of targets.stamps) targets.stamps.set(batch, { ...stamp, problem: 'It has run out.' });
    assert.equal(await refusal(free), 'no_stamp');
    targets.stamps.set(STAMP, { capacityChunks: 1e6, label: 'Launch archive', problem: null });
    maxBytes = 0;
    assert.equal(await refusal(free), 'disk');
    maxBytes = null;
    assert.equal(await refusal(free), null, 'a disk that cannot be read refuses nothing here; the start decides');
  });

  it('is busy while an upload holds the place, and names it', async () => {
    node.gate = new Gate();
    await upload(['source']);
    await service.fileReceived(IMPORT_ID);
    await until(() => node.gate!.waiting === 1, 'the first post');
    const options = await service.optionsFor(uploadStream().id, null);
    assert.equal(options.refusal?.problem, 'busy');
    assert.match(options.refusal?.message ?? '', /The upload of "Launch" is writing to Swarm/);
    assert.equal(options.current?.state, 'writing');
    node.gate.open();
    await service.settled();
  });

  it('answers that the stream is not found for an id no stream has', async () => {
    await assert.rejects(service.optionsFor('00000000-0000-4000-8000-00000000ffff', null), /Stream not found/);
  });
});

describe('ImportService: publishing when done', () => {
  it('publishes the stream as the import, once it holds its recording and the done is audited, when the start chose to', async () => {
    await upload(['source'], { publishWhenDone: true });
    let auditedFirst = false;
    const publish = publisher.publish.bind(publisher);
    publisher.publish = async (actor, id) => {
      auditedFirst = audit.entries.some((entry) => entry.action === 'import.done');
      return publish(actor, id);
    };
    await runToEnd();

    assert.equal((await store.get())?.state, 'done', await importNow());
    assert.deepEqual(publisher.calls, [{ actor: { kind: 'system', reason: 'import' }, id: stream.id }]);
    assert.equal(auditedFirst, true, 'the publish comes after the done is audited');
    const summary = await service.current(null);
    assert.equal(summary?.publishWhenDone, true);
    assert.equal(summary?.streamStatus, 'vod');
  });

  it('publishes nothing when the start left the choice out, and the stream stays a draft', async () => {
    await upload(['source']);
    await runToEnd();

    assert.equal((await store.get())?.state, 'done', await importNow());
    assert.deepEqual(publisher.calls, []);
    const summary = await service.current(null);
    assert.equal(summary?.publishWhenDone, false);
    assert.equal(summary?.streamStatus, 'draft');
  });

  it('leaves the import done and the stream a draft holding its recording when the publish fails, and logs why', async () => {
    await upload(['source'], { publishWhenDone: true });
    publisher.failure = new Error('No catalogue batch to write with.');
    const warn = mock.method(Logger.getInstance(), 'warn', () => undefined);
    try {
      await runToEnd();
    } finally {
      warn.mock.restore();
    }

    const row = await store.get();
    assert.equal(row?.state, 'done', await importNow());
    assert.equal(row?.pause_reason, null);
    assert.equal(publisher.calls.length, 1, 'tried once, and not again');
    const now = streams.rows.get(stream.id)!;
    assert.equal(now.status, 'draft');
    assert.equal(now.manifest_index, 0, 'the stream holds its recording');
    assert.ok(
      warn.mock.calls.some(
        (call) =>
          String(call.arguments[0]) ===
          '[Import] "Launch" holds its recording, but its publish failed: No catalogue batch to write with.',
      ),
      warn.mock.calls.map((call) => String(call.arguments[0])).join('\n'),
    );
    const summary = await service.current(null);
    assert.equal(summary?.publishWhenDone, true);
    assert.equal(summary?.streamStatus, 'draft');
  });
});
