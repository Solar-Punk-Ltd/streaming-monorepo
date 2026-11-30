/**
 * An upload as the opposite of the download, end to end: a clip ffmpeg makes here is cut by the import's media module
 * into its own quality and one lower rung, written by the import's writer through the real `BeeImportNode` into the
 * tests' Bee node (`support/fakeBee.ts`), read back as the export reads a recording (`BeeRecordingSource`,
 * `parseRecordingPlaylist`, `runsOf`), joined by the export's own `FfmpegJoiner` into an MP4 per quality, and probed:
 * each MP4 lasts the clip's length to within one segment and holds a picture of its quality's height and sound.
 * Skipped where ffmpeg, ffprobe or its H.264 encoder is missing, as the media module's own tests are. `pnpm test`.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { FfmpegJoiner } from '../../src/domain/export/Joiner.js';
import { BeeRecordingSource } from '../../src/domain/export/RecordingSource.js';
import { parseRecordingPlaylist, runsOf } from '../../src/domain/export/playlist.js';
import { BeeImportNode } from '../../src/domain/import/BeeImportNode.js';
import { FfmpegImportMedia } from '../../src/domain/import/FfmpegImportMedia.js';
import type { SegmentedRung } from '../../src/domain/import/ImportMedia.js';
import { rungTopicFor } from '../../src/domain/import/recordingLayout.js';
import { RecordingWriter } from '../../src/domain/import/RecordingWriter.js';
import { FakeBee } from './support/fakeBee.js';
import { InMemoryImportStore, qualityRow } from './support/importFakes.js';

const CLIP_SECONDS = 6;

const ffmpegFound =
  spawnSync('ffmpeg', ['-hide_banner', '-version']).status === 0 &&
  spawnSync('ffprobe', ['-hide_banner', '-version']).status === 0;

let work: string;
let clip: string;
let encoded = false;
let bee: FakeBee;

/** The video's length in seconds, and the kinds of stream the file holds with the video's height. */
function probe(file: string): { seconds: number; kinds: string[]; height: number | null } {
  const out = spawnSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,height', '-of', 'json', file],
    { encoding: 'utf8' },
  );
  const read = JSON.parse(out.stdout) as {
    format: { duration: string };
    streams: Array<{ codec_type: string; height?: number }>;
  };
  const video = read.streams.find((stream) => stream.codec_type === 'video');
  return {
    seconds: Number(read.format.duration),
    kinds: read.streams.map((stream) => stream.codec_type).sort(),
    height: video?.height ?? null,
  };
}

/** The start of every segment after the first: where the lower rung is cut, as the import cuts it. */
function startsAfterFirst(rung: SegmentedRung): number[] {
  const starts: number[] = [];
  let at = 0;
  for (const segment of rung.segments.slice(0, -1)) {
    at += segment.duration;
    starts.push(at);
  }
  return starts;
}

describe('an uploaded video, end to end', { skip: ffmpegFound ? false : 'ffmpeg is not installed here' }, () => {
  before(async () => {
    work = await mkdtemp(path.join(os.tmpdir(), 'import-round-trip-'));
    clip = path.join(work, 'clip.mp4');
    // 1080p at 30 frames a second with a tone, H.264 High keyed every 2 seconds and AAC: a file the import copies.
    const made = spawnSync(
      'ffmpeg',
      [
        ...['-hide_banner', '-loglevel', 'error', '-y'],
        ...['-f', 'lavfi', '-i', `testsrc=size=1920x1080:rate=30:duration=${CLIP_SECONDS}`],
        ...['-f', 'lavfi', '-i', `sine=frequency=440:duration=${CLIP_SECONDS}`],
        ...['-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-profile:v', 'high'],
        ...['-b:v', '3000k', '-maxrate', '3500k', '-bufsize', '3500k'],
        ...['-g', '60', '-keyint_min', '60', '-sc_threshold', '0'],
        ...['-c:a', 'aac', '-shortest', clip],
      ],
      { encoding: 'utf8' },
    );
    encoded = made.status === 0;
    bee = await new FakeBee().start();
  });

  after(async () => {
    await bee?.stop();
    await rm(work, { recursive: true, force: true });
  });

  it('is cut, written, read back as the export reads it and joined into an MP4 per quality', async (t) => {
    if (!encoded) return t.skip('ffmpeg here has no H.264 encoder to make a clip with');
    const media = new FfmpegImportMedia();
    const joiner = new FfmpegJoiner();
    const key = `0x${randomBytes(32).toString('hex')}`;
    const node = new BeeImportNode(key);
    const store = new InMemoryImportStore();
    const writer = new RecordingWriter(node, store);
    const signal = new AbortController().signal;
    const target = { beeApiUrl: bee.url, batchId: randomBytes(32).toString('hex') };
    const importId = randomUUID();
    const streamTopic = randomUUID();
    const imported = { id: importId, feed_owner: node.owner, anchor: new Date(Date.UTC(2026, 0, 1, 12)) };

    // 1. Cut: the file's own quality first, then a lower rung at the starts of its segments.
    const probed = await media.probe(clip);
    const cut = path.join(work, 'cut');
    await mkdir(cut);
    const top = (
      await media.segment(clip, [{ name: '1080p', width: 1920, height: 1080, kbps: 5000, source: true }], cut, {
        probe: probed,
      })
    ).rungs[0]!;
    const lower = (
      await media.segment(clip, [{ name: '360p', width: 640, height: 360, kbps: 700 }], cut, {
        probe: probed,
        cuts: startsAfterFirst(top),
      })
    ).rungs[0]!;
    assert.equal(lower.segments.length, top.segments.length, 'the lower rung is cut where the top one is');
    const longest = Math.max(...top.segments.map((segment) => segment.duration));

    // 2. Write: each quality's segments under its own tag, then the playlists and the master.
    for (const [position, rung] of [top, lower].entries()) {
      store.put(
        qualityRow(importId, rung.name, position, {
          width: rung.width,
          height: rung.height,
          feed_topic: rungTopicFor(streamTopic, rung.name),
          bandwidth: rung.bandwidth,
          avg_bandwidth: rung.avgBandwidth,
        }),
      );
      await writer.postQuality(target, store.row(importId, rung.name), rung, signal);
    }
    const rows = [top, lower].map((rung) => store.row(importId, rung.name));
    const written = await writer.writePlaylists(target, imported, streamTopic, rows, signal);
    assert.ok(written.master, 'a ladder has its master');

    // 3–5. Read each quality back as the export does, join it, and probe the MP4.
    const source = new BeeRecordingSource();
    for (const rung of [top, lower]) {
      const text = await source.readPlaylist(
        { beeApiUrl: bee.url },
        { owner: imported.feed_owner, topic: rungTopicFor(streamTopic, rung.name), index: 0 },
      );
      const playlist = parseRecordingPlaylist(text);
      assert.equal(playlist.segments.length, rung.segments.length, `${rung.name}: every segment is in its playlist`);
      assert.equal(playlist.gaps, 0);

      const folder = path.join(work, `read-${rung.name}`);
      await mkdir(path.join(folder, 'segments'), { recursive: true });
      const present = new Set<string>();
      for (const [at, segment] of playlist.segments.entries()) {
        const destination = path.join(folder, 'segments', `${segment.reference}.ts`);
        await source.readSegment({ beeApiUrl: bee.url }, segment.reference, destination, signal);
        assert.deepEqual(
          await readFile(destination),
          await readFile(rung.segments[at]!.file),
          `${rung.name} segment ${at} reads back as it was cut`,
        );
        present.add(segment.reference);
      }
      const runs = runsOf(playlist.segments, present).map((run) => ({
        files: run.map((segment) => path.join('segments', `${segment.reference}.ts`)),
        durations: run.map((segment) => segment.durationSeconds),
      }));
      assert.equal(runs.length, 1, `${rung.name}: one stretch, with no seam and no hole`);
      const output = path.join(folder, `${rung.name}.mp4`);
      await joiner.join(runs, output, folder, signal);

      const mp4 = probe(output);
      assert.ok(
        Math.abs(mp4.seconds - probed.duration) <= longest,
        `${rung.name}: the MP4 lasts ${mp4.seconds} s against the clip's ${probed.duration} s`,
      );
      assert.deepEqual(mp4.kinds, ['audio', 'video'], `${rung.name}: picture and sound`);
      assert.equal(mp4.height, rung.height);
    }
  });
});
