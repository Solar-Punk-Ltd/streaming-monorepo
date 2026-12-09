/**
 * The import's writer against a Bee node of the tests' own (`support/fakeBee.ts`), through the real `BeeImportNode`,
 * read back through the export's own reader, `BeeRecordingSource` and `parseRecordingPlaylist`: a ladder's qualities
 * segment for segment with the top quality's lengths, the master, a single quality on the stream's own feed, and a
 * write that stopped at a node, an abort, a lost count or a forgotten tag carrying on with nothing written twice.
 * `pnpm test`.
 */
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';

import { ArchiveNodeError, type TagReading } from '../../src/domain/archive/ArchiveNode.js';
import { feedSlotAddress } from '../../src/domain/archive/chunkTree.js';
import { BeeRecordingSource } from '../../src/domain/export/RecordingSource.js';
import { parseRecordingPlaylist } from '../../src/domain/export/playlist.js';
import { BeeImportNode } from '../../src/domain/import/BeeImportNode.js';
import type { SegmentedRung } from '../../src/domain/import/ImportMedia.js';
import type { ImportFeedSlot, ImportNode } from '../../src/domain/import/ImportNode.js';
import type { ImportQualityRow } from '../../src/domain/import/ImportStore.js';
import { buildMasterPlaylist, rungTopicFor } from '../../src/domain/import/recordingLayout.js';
import {
  RECORDING_SLOT,
  RecordingWriteError,
  RecordingWriter,
  type ImportTarget,
} from '../../src/domain/import/RecordingWriter.js';
import { FakeBee } from './support/fakeBee.js';
import { cutRung, InMemoryImportStore, qualityRow, segmentBytes } from './support/importFakes.js';

const ANCHOR = new Date(Date.UTC(2026, 0, 1, 12, 0, 0));
/** Enough segments that a playlist is above 4096 bytes, so its slot wraps a chunk tree. */
const TOP_LENGTHS = [...Array.from({ length: 39 }, () => 2.002), 1.234];
/** The lower quality's own cut, a little off the top's: its playlist takes the top's lengths all the same. */
const LOWER_LENGTHS = [...Array.from({ length: 39 }, () => 2), 1.25];

/** The node, counting what is asked of it, and stopping at the segment post it is told to. */
class CountingNode implements ImportNode {
  readonly posted: string[] = [];
  playlists = 0;
  stopAt: number | null = null;
  abortAt: { at: number; controller: AbortController } | null = null;

  constructor(private readonly inner: ImportNode) {}

  createTag(url: string, signal: AbortSignal): Promise<number> {
    return this.inner.createTag(url, signal);
  }

  readTag(url: string, uid: number, signal: AbortSignal): Promise<TagReading | null> {
    return this.inner.readTag(url, uid, signal);
  }

  bucketSum(url: string, batchId: string, signal: AbortSignal): Promise<number> {
    return this.inner.bucketSum(url, batchId, signal);
  }

  async postSegment(url: string, batchId: string, tagUid: number, file: string, signal: AbortSignal): Promise<string> {
    if (this.stopAt !== null && this.posted.length === this.stopAt) {
      throw new ArchiveNodeError('node', 'The node could not be reached for a segment upload.');
    }
    if (this.abortAt !== null && this.posted.length === this.abortAt.at) this.abortAt.controller.abort();
    signal.throwIfAborted();
    const reference = await this.inner.postSegment(url, batchId, tagUid, file, signal);
    this.posted.push(file);
    return reference;
  }

  postPlaylist(
    url: string,
    batchId: string,
    tagUid: number,
    slot: ImportFeedSlot,
    text: string,
    signal: AbortSignal,
  ): Promise<string> {
    this.playlists += 1;
    return this.inner.postPlaylist(url, batchId, tagUid, slot, text, signal);
  }
}

interface Import {
  id: string;
  streamTopic: string;
  imported: { id: string; feed_owner: string; anchor: Date };
  rungs: SegmentedRung[];
}

let bee: FakeBee;
let beeNode: BeeImportNode;
let node: CountingNode;
let store: InMemoryImportStore;
let writer: RecordingWriter;
let target: ImportTarget;
/** A batch of each test's own, so what the shared node holds under it is that test's alone. */
let BATCH: string;
let downloads: string;
const source = new BeeRecordingSource();
const live = () => new AbortController().signal;

before(async () => {
  bee = await new FakeBee().start();
  downloads = await mkdtemp(path.join(tmpdir(), 'import-read-'));
});

after(async () => {
  await bee.stop();
  await rm(downloads, { recursive: true, force: true });
});

beforeEach(() => {
  beeNode = new BeeImportNode(`0x${randomBytes(32).toString('hex')}`);
  node = new CountingNode(beeNode);
  store = new InMemoryImportStore();
  writer = new RecordingWriter(node, store);
  BATCH = randomBytes(32).toString('hex');
  target = { beeApiUrl: bee.url, batchId: BATCH };
});

/** A ladder of two: the file's own 1080p at position 0, and 480p, each with its row as the check leaves it. */
async function ladder(): Promise<Import> {
  const id = randomUUID();
  const streamTopic = randomUUID();
  const rungs = [await cutRung('1080p', 1920, 1080, TOP_LENGTHS), await cutRung('480p', 854, 480, LOWER_LENGTHS)];
  rungs.forEach((rung, position) =>
    store.put(
      qualityRow(id, rung.name, position, {
        width: rung.width,
        height: rung.height,
        feed_topic: rungTopicFor(streamTopic, rung.name),
        bandwidth: rung.bandwidth,
        avg_bandwidth: rung.avgBandwidth,
      }),
    ),
  );
  return { id, streamTopic, imported: { id, feed_owner: beeNode.owner, anchor: ANCHOR }, rungs };
}

async function single(): Promise<Import> {
  const id = randomUUID();
  const streamTopic = randomUUID();
  const rung = await cutRung('source', 1280, 720, [2, 2, 1.5]);
  store.put(qualityRow(id, 'source', 0, { width: 1280, height: 720, feed_topic: streamTopic }));
  return { id, streamTopic, imported: { id, feed_owner: beeNode.owner, anchor: ANCHOR }, rungs: [rung] };
}

function rowsOf(job: Import): ImportQualityRow[] {
  return job.rungs.map((rung) => store.row(job.id, rung.name));
}

async function postAll(job: Import): Promise<void> {
  for (const rung of job.rungs) await writer.postQuality(target, store.row(job.id, rung.name), rung, live());
}

async function writeAll(job: Import) {
  await postAll(job);
  return writer.writePlaylists(target, job.imported, job.streamTopic, rowsOf(job), live());
}

/**
 * Reads one quality back as the export reads a recording: its playlist from slot 0, parsed, then each segment it
 * names, which has to be that quality's own file at that place, said to last the top quality's length.
 */
async function readBack(job: Import, rung: SegmentedRung, topic: string, lengths: readonly number[]): Promise<string> {
  const text = await source.readPlaylist({ beeApiUrl: bee.url }, { owner: job.imported.feed_owner, topic, index: 0 });
  const playlist = parseRecordingPlaylist(text);
  assert.equal(playlist.segments.length, rung.segments.length);
  assert.equal(playlist.gaps, 0);
  for (const [at, segment] of playlist.segments.entries()) {
    assert.equal(segment.durationSeconds, lengths[at]);
    assert.equal(segment.discontinuity, false);
    const destination = path.join(downloads, `${randomUUID()}.ts`);
    await source.readSegment({ beeApiUrl: bee.url }, segment.reference, destination);
    assert.deepEqual(
      new Uint8Array(await readFile(destination)),
      segmentBytes(rung.name, at),
      `${rung.name} segment ${at}`,
    );
  }
  return text;
}

const datesOf = (text: string) => text.split('\n').filter((line) => line.startsWith('#EXT-X-PROGRAM-DATE-TIME:'));

describe('RecordingWriter', () => {
  it('writes a ladder the export reads back segment for segment, every quality on the top quality’s lengths', async () => {
    const job = await ladder();
    const written = await writeAll(job);

    const top = await readBack(job, job.rungs[0]!, rungTopicFor(job.streamTopic, '1080p'), TOP_LENGTHS);
    const lower = await readBack(job, job.rungs[1]!, rungTopicFor(job.streamTopic, '480p'), TOP_LENGTHS);
    assert.deepEqual(datesOf(lower), datesOf(top), 'segment n has one date in every quality');
    assert.equal(datesOf(top)[0], `#EXT-X-PROGRAM-DATE-TIME:${ANCHOR.toISOString()}`);
    assert.ok(new TextEncoder().encode(top).length > 4096, 'the playlist is a wrapped slot');
    assert.equal(written.manifestIndex, 0);
    assert.deepEqual(
      rowsOf(job).map((row) => row.manifest_index),
      [0, 0],
    );

    const master = await source.readPlaylist(
      { beeApiUrl: bee.url },
      { owner: job.imported.feed_owner, topic: job.streamTopic, index: 0 },
    );
    assert.equal(
      master,
      buildMasterPlaylist(
        job.imported.feed_owner,
        rowsOf(job).map((row) => ({
          width: row.width!,
          height: row.height!,
          topic: row.feed_topic!,
          bandwidth: row.bandwidth!,
          avgBandwidth: row.avg_bandwidth!,
        })),
      ),
    );
    assert.deepEqual(
      master.split('\n').filter((line) => line.startsWith('swarm://')),
      [
        `swarm://${job.imported.feed_owner}/${rungTopicFor(job.streamTopic, '480p')}`,
        `swarm://${job.imported.feed_owner}/${rungTopicFor(job.streamTopic, '1080p')}`,
      ],
      'lowest first',
    );
    assert.equal(written.master?.address, feedSlotAddress(job.imported.feed_owner, job.streamTopic, 0));
  });

  it('posts every segment under the batch and its quality’s tag at redundancy level 1, and every playlist to slot 0', async () => {
    const job = await ladder();
    await writeAll(job);
    const [top, lower] = rowsOf(job);

    const segmentUploads = bee.dataUploads.filter((upload) => upload.batch === BATCH && upload.redundancy !== null);
    assert.equal(segmentUploads.length, TOP_LENGTHS.length + LOWER_LENGTHS.length);
    for (const upload of segmentUploads) {
      assert.equal(upload.batch, BATCH);
      assert.equal(upload.redundancy, '1');
      assert.equal(upload.deferred, null, 'no swarm-deferred-upload');
    }
    assert.equal(segmentUploads.filter((upload) => upload.tag === top!.tag_uid).length, TOP_LENGTHS.length);
    assert.equal(segmentUploads.filter((upload) => upload.tag === lower!.tag_uid).length, LOWER_LENGTHS.length);
    assert.notEqual(top!.tag_uid, lower!.tag_uid);

    const slots = bee.under(BATCH, 'soc');
    const owner = job.imported.feed_owner;
    assert.deepEqual(
      slots.map((slot) => slot.address).sort(),
      [job.streamTopic, top!.feed_topic!, lower!.feed_topic!].map((topic) => feedSlotAddress(owner, topic, 0)).sort(),
      'each feed takes slot 0 and nothing above it',
    );
    const master = slots.find((slot) => slot.address === feedSlotAddress(owner, job.streamTopic, 0))!;
    assert.equal(master.tag, top!.tag_uid, 'the master goes under the top quality’s tag');
    assert.ok(slots.every((slot) => slot.deferred === null));
    // Every post under a tag counted: the segments, the playlist, and for the top quality the master.
    assert.equal(top!.posts, TOP_LENGTHS.length + 2);
    assert.equal(lower!.posts, LOWER_LENGTHS.length + 1);
  });

  it('writes a single quality on the stream’s own feed, with no master', async () => {
    const job = await single();
    const written = await writeAll(job);
    assert.equal(written.master, null);
    assert.deepEqual(written.qualities, [
      {
        name: 'source',
        feedTopic: job.streamTopic,
        address: feedSlotAddress(job.imported.feed_owner, job.streamTopic, 0),
      },
    ]);
    await readBack(job, job.rungs[0]!, job.streamTopic, [2, 2, 1.5]);
  });

  it('carries on after a node that stopped answering, and posts no segment twice', async () => {
    const job = await ladder();
    node.stopAt = 5;
    await assert.rejects(
      writer.postQuality(target, store.row(job.id, '1080p'), job.rungs[0]!, live()),
      ArchiveNodeError,
    );
    assert.equal(store.row(job.id, '1080p').posts, 5);
    assert.equal((await store.segments(job.id, '1080p')).length, 5);

    node.stopAt = null;
    await writeAll(job);
    assert.equal(node.posted.length, TOP_LENGTHS.length + LOWER_LENGTHS.length);
    assert.equal(new Set(node.posted).size, node.posted.length, 'no segment posted twice');
    await readBack(job, job.rungs[0]!, rungTopicFor(job.streamTopic, '1080p'), TOP_LENGTHS);
  });

  it('carries on after an abort, and posts no segment twice', async () => {
    const job = await ladder();
    const controller = new AbortController();
    node.abortAt = { at: 7, controller };
    await assert.rejects(writer.postQuality(target, store.row(job.id, '1080p'), job.rungs[0]!, controller.signal), {
      name: 'AbortError',
    });
    assert.equal(node.posted.length, 7);

    node.abortAt = null;
    await writeAll(job);
    assert.equal(node.posted.length, TOP_LENGTHS.length + LOWER_LENGTHS.length);
    assert.equal(new Set(node.posted).size, node.posted.length);
  });

  it('posts once more the segment whose post was not counted, and finds it the same', async () => {
    const job = await ladder();
    node.stopAt = 5;
    await assert.rejects(writer.postQuality(target, store.row(job.id, '1080p'), job.rungs[0]!, live()));
    // A stop between the ledger's row and the count: the count is one behind the ledger.
    store.put({ ...store.row(job.id, '1080p'), posts: 4 });

    node.stopAt = null;
    const posted = await writer.postQuality(target, store.row(job.id, '1080p'), job.rungs[0]!, live());
    assert.equal(node.posted.length, TOP_LENGTHS.length + 1);
    assert.equal(node.posted.filter((file) => file === job.rungs[0]!.segments[4]!.file).length, 2);
    assert.equal(posted.posts, TOP_LENGTHS.length, 'the posts under the tag, the one posted again included');
  });

  it('posts a quality again from its first segment under a new tag when the node forgot its tag', async () => {
    const job = await ladder();
    node.stopAt = 5;
    await assert.rejects(writer.postQuality(target, store.row(job.id, '1080p'), job.rungs[0]!, live()));
    const forgotten = store.row(job.id, '1080p').tag_uid!;
    bee.tags.delete(forgotten);

    node.stopAt = null;
    const posted = await writer.postQuality(target, store.row(job.id, '1080p'), job.rungs[0]!, live());
    assert.notEqual(posted.tagUid, forgotten);
    assert.equal(store.row(job.id, '1080p').tag_uid, posted.tagUid);
    assert.equal(
      node.posted.length,
      5 + TOP_LENGTHS.length,
      'the five posted under the forgotten tag are posted again',
    );
    assert.equal(posted.posts, TOP_LENGTHS.length);
    assert.equal((await store.segments(job.id, '1080p')).length, TOP_LENGTHS.length);
  });

  it('refuses a segment that comes back as another reference than the ledger holds', async () => {
    const job = await ladder();
    node.stopAt = 5;
    await assert.rejects(writer.postQuality(target, store.row(job.id, '1080p'), job.rungs[0]!, live()));
    await writeFile(job.rungs[0]!.segments[2]!.file, Buffer.from('another cut of the same place'));
    bee.tags.delete(store.row(job.id, '1080p').tag_uid!);

    node.stopAt = null;
    await assert.rejects(
      writer.postQuality(target, store.row(job.id, '1080p'), job.rungs[0]!, live()),
      RecordingWriteError,
    );
  });

  it('refuses to carry on a ledger of another cut, before posting anything', async () => {
    const job = await ladder();
    node.stopAt = 5;
    await assert.rejects(writer.postQuality(target, store.row(job.id, '1080p'), job.rungs[0]!, live()));
    node.stopAt = null;
    const recut: SegmentedRung = {
      ...job.rungs[0]!,
      segments: job.rungs[0]!.segments.map((segment, at) => (at === 3 ? { ...segment, duration: 2.5 } : segment)),
    };
    await assert.rejects(writer.postQuality(target, store.row(job.id, '1080p'), recut, live()), RecordingWriteError);
    assert.equal(node.posted.length, 5);
  });

  it('writes no quality’s playlist twice, and the master again as the same chunk', async () => {
    const job = await ladder();
    const first = await writeAll(job);
    const playlists = node.playlists;
    const again = await writer.writePlaylists(target, job.imported, job.streamTopic, rowsOf(job), live());
    assert.equal(node.playlists, playlists + 1, 'the master alone');
    assert.deepEqual(again, first);
  });

  it('refuses playlists it cannot write, before writing any', async () => {
    const job = await ladder();
    await postAll(job);
    const rows = rowsOf(job);
    const call = (rowsGiven: ImportQualityRow[], owner = job.imported.feed_owner) =>
      writer.writePlaylists(target, { ...job.imported, feed_owner: owner }, job.streamTopic, rowsGiven, live());

    await assert.rejects(call(rows, `0x${job.imported.feed_owner}`), RecordingWriteError);
    await assert.rejects(call([rows[0]!, { ...rows[1]!, feed_topic: randomUUID() }]), RecordingWriteError);
    await assert.rejects(call([rows[0]!, { ...rows[1]!, width: null }]), RecordingWriteError);
    await assert.rejects(
      call([
        { ...rows[0]!, position: 1 },
        { ...rows[1]!, position: 2 },
      ]),
      RecordingWriteError,
    );
    const short = (await store.segments(job.id, '480p')).slice(0, -1);
    store.ledger.set(`${job.id}/480p`, short);
    await assert.rejects(call(rows), RecordingWriteError);
    assert.equal(node.playlists, 0, 'no refusal wrote anything');
  });

  it('writes every playlist under the import’s feed owner, and none when the key signs as another', async () => {
    const job = await ladder();
    await postAll(job);
    const another = new BeeImportNode(`0x${randomBytes(32).toString('hex')}`).owner;
    await assert.rejects(
      writer.writePlaylists(target, { ...job.imported, feed_owner: another }, job.streamTopic, rowsOf(job), live()),
      (error: unknown) => error instanceof ArchiveNodeError && error.problem === 'wrong_address',
    );
    assert.equal(bee.under(BATCH, 'soc').length, 0, 'no slot written');
    assert.deepEqual(
      rowsOf(job).map((row) => row.manifest_index),
      [null, null],
    );
  });

  it('uses no slot but 0', () => {
    assert.equal(RECORDING_SLOT, 0);
  });
});

describe('BeeImportNode', () => {
  it('refuses a slot of another owner than its key signs as, before the node sees any request', async () => {
    const tagUid = await beeNode.createTag(bee.url, live());
    const another = new BeeImportNode(`0x${randomBytes(32).toString('hex')}`).owner;
    const requests = () => bee.uploads.length + bee.dataUploads.length + bee.tags.get(tagUid)!;
    const before = requests();
    for (const text of ['#EXTM3U\n', `#EXTM3U\n${'#EXTINF:2,\n'.repeat(600)}`]) {
      await assert.rejects(
        beeNode.postPlaylist(bee.url, BATCH, tagUid, { owner: another, topic: randomUUID(), index: 0 }, text, live()),
        (error: unknown) => error instanceof ArchiveNodeError && error.problem === 'wrong_address',
      );
    }
    assert.equal(requests(), before, 'no upload and nothing under the tag');
  });

  it('takes the owner in any case', async () => {
    const tagUid = await beeNode.createTag(bee.url, live());
    const slot = { owner: beeNode.owner.toUpperCase(), topic: randomUUID(), index: 0 };
    const address = await beeNode.postPlaylist(bee.url, BATCH, tagUid, slot, '#EXTM3U\n', live());
    assert.equal(address, feedSlotAddress(beeNode.owner, slot.topic, 0));
  });

  it('refuses a playlist the node stored anywhere but its slot', async () => {
    const tagUid = await beeNode.createTag(bee.url, live());
    bee.answerSocAs = 'f'.repeat(64);
    await assert.rejects(
      beeNode.postPlaylist(
        bee.url,
        BATCH,
        tagUid,
        { owner: beeNode.owner, topic: randomUUID(), index: 0 },
        '#EXTM3U\n',
        live(),
      ),
      (error: unknown) => error instanceof ArchiveNodeError && error.problem === 'wrong_address',
    );
  });

  it('answers a post under a tag the node forgot as tag_gone', async () => {
    const tagUid = await beeNode.createTag(bee.url, live());
    bee.tags.delete(tagUid);
    const rung = await cutRung('source', 1280, 720, [2]);
    await assert.rejects(
      beeNode.postSegment(bee.url, BATCH, tagUid, rung.segments[0]!.file, live()),
      (error: unknown) => error instanceof ArchiveNodeError && error.problem === 'tag_gone',
    );
  });

  it('throws the file system’s own error for a segment file that is not there, before any request', async () => {
    const tagUid = await beeNode.createTag(bee.url, live());
    const before = bee.dataUploads.length;
    await assert.rejects(
      beeNode.postSegment(bee.url, BATCH, tagUid, path.join(downloads, 'missing.ts'), live()),
      (error: unknown) => !(error instanceof ArchiveNodeError) && (error as NodeJS.ErrnoException).code === 'ENOENT',
    );
    assert.equal(bee.dataUploads.length, before);
  });

  it('writes a slot as the same chunk, byte for byte, under another stamp', async () => {
    const other = randomBytes(32).toString('hex');
    const short = '#EXTM3U\n#EXT-X-VERSION:3\n';
    const long = `#EXTM3U\n${'#EXTINF:2,\n'.repeat(600)}`;
    for (const [index, text] of [short, long].entries()) {
      const slot = { owner: beeNode.owner, topic: randomUUID(), index: 0 };
      const first = await beeNode.postPlaylist(
        bee.url,
        BATCH,
        await beeNode.createTag(bee.url, live()),
        slot,
        text,
        live(),
      );
      const again = await beeNode.postPlaylist(
        bee.url,
        other,
        await beeNode.createTag(bee.url, live()),
        slot,
        text,
        live(),
      );
      assert.equal(again, first, `slot ${index}: the same address`);
      const under = (batch: string) => bee.under(batch, 'soc').find((upload) => upload.address === first)!.bytes;
      assert.deepEqual(under(other), under(BATCH), `slot ${index}: the same chunk, signature included`);
    }
    assert.ok(new TextEncoder().encode(long).length > 4096, 'the long one wraps a chunk tree');
    // The wrapped one's tree went under both stamps too: its root is the one chunk both slots wrap.
    const roots = (batch: string) =>
      bee.dataUploads.filter((upload) => upload.batch === batch && upload.redundancy === null);
    assert.equal(roots(BATCH).length, 1, 'the long playlist’s data, uploaded once under each stamp');
    assert.deepEqual(
      roots(other).map((upload) => upload.address),
      roots(BATCH).map((upload) => upload.address),
    );
  });

  it('signs as the brand key it was given', () => {
    assert.match(beeNode.owner, /^[0-9a-f]{40}$/);
  });
});
