import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { FfmpegImportMedia } from '../../src/domain/import/FfmpegImportMedia.js';
import type { SegmentedRung } from '../../src/domain/import/ImportMedia.js';

/**
 * The media port against the real ffprobe and ffmpeg, on clips of a few seconds ffmpeg makes here. Skipped where
 * ffmpeg is not installed, and each test that needs an H.264 clip where ffmpeg has no H.264 encoder.
 */
const ffmpegFound =
  spawnSync('ffmpeg', ['-hide_banner', '-version']).status === 0 &&
  spawnSync('ffprobe', ['-hide_banner', '-version']).status === 0;

const NO_H264 = 'ffmpeg here has no H.264 encoder to make a clip with';

let work: string;
let encoded = false;

function make(name: string, args: string[]): boolean {
  const out = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args, path.join(work, name)], {
    encoding: 'utf8',
  });
  return out.status === 0;
}

function picture(size: string, rate: number, seconds: number): string[] {
  return ['-f', 'lavfi', '-i', `testsrc=size=${size}:rate=${rate}:duration=${seconds}`];
}

function tone(seconds: number): string[] {
  return ['-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`];
}

/** H.264 High in 8-bit 4:2:0, keyed every `frames` frames and nowhere else. */
function h264(frames: number): string[] {
  const interval = String(frames);
  return [
    ...['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-profile:v', 'high'],
    ...['-g', interval, '-keyint_min', interval, '-sc_threshold', '0'],
  ];
}

/** Whether a segment starts on a keyframe, and its video's profile and size. */
function segmentVideo(file: string): { key: boolean; profile: string; width: number; height: number } {
  const first = spawnSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-read_intervals',
      '%+#1',
      '-show_entries',
      'packet=flags',
      '-of',
      'csv=p=0',
      file,
    ],
    { encoding: 'utf8' },
  );
  const stream = spawnSync(
    'ffprobe',
    ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=profile,width,height', '-of', 'json', file],
    { encoding: 'utf8' },
  );
  const info = (JSON.parse(stream.stdout) as { streams: Array<{ profile: string; width: number; height: number }> })
    .streams[0];
  return {
    key: first.stdout.trim().startsWith('K'),
    profile: info?.profile ?? '',
    width: info?.width ?? 0,
    height: info?.height ?? 0,
  };
}

function lengths(rung: SegmentedRung): number[] {
  return rung.segments.map((segment) => Number(segment.duration.toFixed(3)));
}

/** The start of every segment after the first, summed as the import sums its ledger. */
function startsAfterFirst(rung: SegmentedRung): number[] {
  const starts: number[] = [];
  let at = 0;
  for (const segment of rung.segments.slice(0, -1)) {
    at += segment.duration;
    starts.push(at);
  }
  return starts;
}

/** H.264 High in 8-bit 4:2:0 with a keyframe at the first frame at or after every `seconds`, and nowhere else. */
function keyedEvery(seconds: number): string[] {
  return [
    ...['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-g', '1000', '-sc_threshold', '0'],
    ...['-force_key_frames', `expr:gte(t,n_forced*${seconds})`],
  ];
}

/**
 * The file's own quality copied, as the import cuts it first, then a 160×90 rung cut at the starts of its segments,
 * as the import cuts each lower rung; with how far each start of the lower rung lies from the copy's, in seconds.
 */
async function copyThenLower(
  file: string,
  out: string,
): Promise<{ fps: number | null; top: SegmentedRung; lower: SegmentedRung; offsets: number[] }> {
  const media = new FfmpegImportMedia();
  const probe = await media.probe(file);
  assert.deepEqual(probe.copy, { possible: true, reason: null });
  const source = { name: 'source', width: 640, height: 360, kbps: 700, source: true as const };
  const top = (await media.segment(file, [source], out, { probe })).rungs[0];
  assert.ok(top?.copied);
  const cuts = startsAfterFirst(top);
  const lower = (await media.segment(file, [{ name: '90p', width: 160, height: 90, kbps: 200 }], out, { probe, cuts }))
    .rungs[0];
  assert.ok(lower);
  const offsets = startsAfterFirst(lower).map((start, index) => Math.abs(start - (cuts[index] ?? Number.NaN)));
  return { fps: probe.video.fps, top, lower, offsets };
}

describe('FfmpegImportMedia', { skip: ffmpegFound ? false : 'ffmpeg is not installed here' }, () => {
  before(async () => {
    work = await mkdtemp(path.join(os.tmpdir(), 'import-media-test-'));
    encoded =
      make('keyed2s.mp4', [...picture('320x180', 30, 6), ...tone(6), ...h264(60), '-c:a', 'aac', '-shortest']) &&
      make('keyed1.2s.mp4', [...picture('320x180', 30, 9), ...tone(9), ...h264(36), '-c:a', 'aac', '-shortest']) &&
      make('long.mp4', [
        ...picture('1280x720', 30, 60),
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
      ]);
    // MPEG-4 Part 2 and MP2 come with every ffmpeg, and neither goes into a segment as it is.
    make('mpeg4.mkv', [
      ...picture('320x180', 25, 5),
      ...tone(5),
      '-c:v',
      'mpeg4',
      '-q:v',
      '5',
      '-c:a',
      'mp2',
      '-shortest',
    ]);
    make('sound.m4a', [...tone(2), '-c:a', 'aac']);
  });

  after(async () => {
    await rm(work, { recursive: true, force: true });
  });

  it('finds ffmpeg and its H.264 encoder, and says so when ffmpeg is missing', async (t) => {
    if (!encoded) return t.skip(NO_H264);
    assert.equal(await new FfmpegImportMedia().check(), null);
    assert.match((await new FfmpegImportMedia({ ffmpeg: 'no-such-ffmpeg' }).check()) ?? '', /ffmpeg is not installed/);
  });

  it('probes a file that can be copied', async (t) => {
    if (!encoded) return t.skip(NO_H264);
    const probe = await new FfmpegImportMedia().probe(path.join(work, 'keyed2s.mp4'));
    assert.equal(probe.container, 'mov,mp4,m4a,3gp,3g2,mj2');
    assert.ok(Math.abs(probe.duration - 6) < 0.1);
    const { codec, profile, width, height, fps, keyframes, bitrate } = probe.video;
    assert.deepEqual([codec, profile, width, height, fps, keyframes.count], ['h264', 'High', 320, 180, 30, 3]);
    assert.ok(Math.abs(keyframes.longestSegment - 2) < 0.1);
    assert.ok((bitrate ?? 0) > 0);
    assert.deepEqual([probe.audio?.codec, probe.audio?.profile, probe.audio?.sampleRate], ['aac', 'LC', 44_100]);
    assert.deepEqual(probe.copy, { possible: true, reason: null });
  });

  it('refuses a file with no picture track, a playlist sent as a video, and bytes that are no video', async (t) => {
    if (!encoded) return t.skip(NO_H264);
    const media = new FfmpegImportMedia();
    await assert.rejects(media.probe(path.join(work, 'sound.m4a')), /^Error: The file has no picture track\.$/);
    // A playlist naming a segment ffmpeg reads: opened as HLS, it would pass as a video.
    assert.ok(make('segment.ts', ['-i', path.join(work, 'keyed2s.mp4'), '-c', 'copy', '-f', 'mpegts']));
    const playlist = path.join(work, 'upload.m3u8');
    await writeFile(playlist, '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\nsegment.ts\n#EXT-X-ENDLIST\n');
    await assert.rejects(media.probe(playlist), {
      message: 'ffprobe cannot read the file: its format, hls, is not one an import opens.',
    });
    const text = path.join(work, 'notes.mp4');
    await writeFile(text, 'not a video at all\n');
    await assert.rejects(media.probe(text), {
      message: 'ffprobe cannot read the file: Invalid data found when processing input.',
    });
  });

  it('copies a file into segments at its own keyframes, video and sound as they are, and reports progress', async (t) => {
    if (!encoded) return t.skip(NO_H264);
    const out = path.join(work, 'copy');
    const seen: Array<{ seconds: number; fraction: number }> = [];
    const { rungs } = await new FfmpegImportMedia().segment(
      path.join(work, 'keyed2s.mp4'),
      [{ name: 'source', width: 640, height: 360, kbps: 700, source: true }],
      out,
      { onProgress: (progress) => seen.push(progress) },
    );
    assert.equal(rungs.length, 1);
    const [rung] = rungs;
    assert.deepEqual([rung?.name, rung?.width, rung?.height, rung?.copied], ['source', 320, 180, true]);
    assert.ok(rung);
    assert.deepEqual(lengths(rung).map(Math.round), [2, 2, 2]);
    assert.equal(rung.playlist, path.join(out, 'source', 'index.m3u8'));
    for (const segment of rung.segments) {
      assert.equal(path.dirname(segment.file), path.join(out, 'source'));
      assert.ok(segment.bytes > 0);
      // Still the file's own High profile: a rung the admin encodes is Main.
      assert.deepEqual(segmentVideo(segment.file), { key: true, profile: 'High', width: 320, height: 180 });
    }
    assert.ok(rung.avgBandwidth > 0 && rung.bandwidth >= rung.avgBandwidth);
    assert.ok(seen.length > 0);
    assert.ok(Math.abs((seen.at(-1)?.fraction ?? 0) - 1) < 0.02);
  });

  it('cuts a lower rung exactly where the copied rung was cut, off the segment grid', async (t) => {
    if (!encoded) return t.skip(NO_H264);
    const media = new FfmpegImportMedia();
    const file = path.join(work, 'keyed1.2s.mp4');
    const probe = await media.probe(file);
    assert.equal(probe.copy.possible, true);
    const out = path.join(work, 'cuts');
    const top = (
      await media.segment(file, [{ name: 'source', width: 640, height: 360, kbps: 700, source: true }], out, { probe })
    ).rungs[0];
    assert.ok(top?.copied);
    // Keyed every 1.2 seconds, the copy is cut at 2.4, 4.8, 6.0 and 8.4.
    assert.deepEqual(lengths(top).slice(0, 4), [2.4, 2.4, 1.2, 2.4]);
    assert.equal(top.segments.length, 5);

    const lower = (
      await media.segment(file, [{ name: '90p', width: 160, height: 90, kbps: 200 }], out, {
        probe,
        cuts: startsAfterFirst(top),
      })
    ).rungs[0];
    assert.ok(lower);
    assert.equal(lower.copied, false);
    assert.deepEqual(lengths(lower).slice(0, 4), lengths(top).slice(0, 4));
    assert.equal(lower.segments.length, top.segments.length);
    for (const segment of lower.segments) {
      assert.deepEqual(segmentVideo(segment.file), { key: true, profile: 'Main', width: 160, height: 90 });
    }
    // The second call left the first rung's folder as it was.
    assert.equal((await readdir(path.join(out, 'source'))).length, top.segments.length + 1);
  });

  it('cuts a lower rung at the very instants of the copy for a file of variable frame rate', async (t) => {
    if (!encoded) return t.skip(NO_H264);
    // Thirty frames a second with every seventh dropped and the rest moved by up to 8 ms, as a phone stamps them.
    const jitter = ['-vf', 'select=not(eq(mod(n\\,7)\\,3)),setpts=PTS+0.004*mod(N\\,3)/TB', '-fps_mode', 'vfr'];
    assert.ok(
      make('variable.mp4', [
        ...picture('320x180', 30, 9),
        ...tone(9),
        ...jitter,
        ...keyedEvery(0.75),
        '-c:a',
        'aac',
        '-shortest',
      ]),
    );
    const { fps, top, lower, offsets } = await copyThenLower(
      path.join(work, 'variable.mp4'),
      path.join(work, 'variable'),
    );
    assert.ok(fps !== null && fps < 27, `the clip averages ${fps} frames a second`);
    assert.equal(lower.segments.length, top.segments.length);
    assert.ok(Math.max(...offsets) < 0.001, `a lower segment starts ${Math.max(...offsets)} s from the copy's`);
  });

  it('cuts a lower rung of a 60 fps file, run at 30, within one of its frames of each instant', async (t) => {
    if (!encoded) return t.skip(NO_H264);
    // Keyed every 0.75 s, the copy is cut at 2.25 and 8.25, between two frames of 30 a second.
    assert.ok(
      make('sixty.mp4', [...picture('320x180', 60, 9), ...tone(9), ...keyedEvery(0.75), '-c:a', 'aac', '-shortest']),
    );
    const { fps, top, lower, offsets } = await copyThenLower(path.join(work, 'sixty.mp4'), path.join(work, 'sixty'));
    assert.equal(fps, 60);
    assert.deepEqual(lengths(top).slice(0, 4), [2.25, 2.25, 1.5, 2.25]);
    assert.equal(lower.segments.length, top.segments.length);
    assert.ok(
      Math.max(...offsets) <= 1 / 30 + 0.001,
      `a lower segment starts ${Math.max(...offsets)} s from the copy's`,
    );
    const first = lower.segments[0]?.file ?? '';
    const rate = spawnSync(
      'ffprobe',
      ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=r_frame_rate', '-of', 'csv=p=0', first],
      { encoding: 'utf8' },
    );
    assert.equal(rate.stdout.trim().split('\n')[0], '30/1');
  });

  it('cuts a rung at the instants given and nowhere else, even where a copy would not cut', async (t) => {
    if (!encoded) return t.skip(NO_H264);
    const rung = { name: '90p', width: 160, height: 90, kbps: 200 };
    const { rungs } = await new FfmpegImportMedia().segment(
      path.join(work, 'keyed2s.mp4'),
      [rung],
      path.join(work, 'any'),
      {
        cuts: [1, 3, 5],
      },
    );
    assert.ok(rungs[0]);
    assert.deepEqual(lengths(rungs[0]).map(Math.round), [1, 2, 2, 1]);
    // Nothing is left beside the segments, such as the file the instants went to ffmpeg in.
    const names = await readdir(path.join(work, 'any', '90p'));
    assert.deepEqual(
      names.filter((name) => !name.endsWith('.ts')),
      ['index.m3u8'],
    );
  });

  it('re-encodes on the segment grid, every rung of one run keyed alike, and its sound to AAC', async (t) => {
    if (!encoded) return t.skip(NO_H264);
    const media = new FfmpegImportMedia();
    const file = path.join(work, 'mpeg4.mkv');
    const probe = await media.probe(file);
    assert.equal(probe.copy.reason, 'its video is MPEG-4 Part 2, not H.264');
    const { rungs } = await media.segment(
      file,
      [
        { name: 'source', width: 640, height: 360, kbps: 700, source: true },
        { name: '90p', width: 160, height: 90, kbps: 200 },
      ],
      path.join(work, 'grid'),
      { probe },
    );
    assert.deepEqual(
      rungs.map((rung) => [rung.name, rung.copied, rung.width, rung.height]),
      [
        ['source', false, 320, 180],
        ['90p', false, 160, 90],
      ],
    );
    for (const rung of rungs) {
      assert.deepEqual(lengths(rung).map(Math.round), [2, 2, 1]);
      for (const segment of rung.segments) assert.equal(segmentVideo(segment.file).key, true);
    }
    const first = rungs[0]?.segments[0]?.file ?? '';
    const sound = spawnSync(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'a:0',
        '-show_entries',
        'stream=codec_name,sample_rate,channels',
        '-of',
        'csv=p=0',
        first,
      ],
      { encoding: 'utf8' },
    );
    // MPEG-TS lists its streams under its program as well, so ffprobe prints the line twice.
    assert.equal(sound.stdout.trim().split('\n')[0], 'aac,44100,2');
  });

  it('stops when aborted, and leaves no rung folder behind', async (t) => {
    if (!encoded) return t.skip(NO_H264);
    const media = new FfmpegImportMedia();
    const file = path.join(work, 'long.mp4');
    const probe = await media.probe(file);
    const out = path.join(work, 'abort');
    const controller = new AbortController();
    await assert.rejects(
      media.segment(
        file,
        [
          { name: '360p', width: 640, height: 360, kbps: 700 },
          { name: '180p', width: 320, height: 180, kbps: 300 },
        ],
        out,
        {
          probe,
          signal: controller.signal,
          onProgress: ({ seconds }) => {
            if (seconds > 0) controller.abort();
          },
        },
      ),
      /ffmpeg was stopped/,
    );
    assert.deepEqual(await readdir(out), []);
  });
});
