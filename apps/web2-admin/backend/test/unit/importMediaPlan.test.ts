import assert from 'node:assert/strict';
import { chmod, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import {
  FfmpegImportMedia,
  keyframeList,
  keyframeTimes,
  ladderProblem,
  playlistEntries,
  progressSeconds,
  readsOptionFiles,
  rungBandwidths,
  segmentArgs,
  type CutRun,
} from '../../src/domain/import/FfmpegImportMedia.js';
import { IMPORT_SEGMENT_SETTINGS, MediaDiskFullError, type VideoProbe } from '../../src/domain/import/ImportMedia.js';
import { fittedSize, planRung, rungRate } from '../../src/domain/import/plan.js';
import {
  addPacketLine,
  copyCuts,
  emptyPackets,
  judgeUpload,
  readProbe,
  type PacketSummary,
} from '../../src/domain/import/probe.js';

/** What ffprobe prints for a ten-second 1080p30 H.264 file with AAC-LC stereo, with parts replaced. */
function ffprobeJson(
  parts: {
    video?: Record<string, unknown> | null;
    audio?: Record<string, unknown> | null;
    format?: Record<string, unknown>;
    before?: Array<Record<string, unknown>>;
  } = {},
): unknown {
  const video = {
    index: 0,
    codec_type: 'video',
    codec_name: 'h264',
    profile: 'High',
    pix_fmt: 'yuv420p',
    width: 1920,
    height: 1080,
    sample_aspect_ratio: '1:1',
    avg_frame_rate: '30/1',
    r_frame_rate: '30/1',
    field_order: 'progressive',
    disposition: { default: 1, attached_pic: 0 },
    ...parts.video,
  };
  const audio = {
    index: 1,
    codec_type: 'audio',
    codec_name: 'aac',
    profile: 'LC',
    sample_rate: '48000',
    channels: 2,
    bit_rate: '128000',
    ...parts.audio,
  };
  return {
    streams: [
      ...(parts.before ?? []),
      ...(parts.video === null ? [] : [video]),
      ...(parts.audio === null ? [] : [audio]),
    ],
    format: {
      format_name: 'mov,mp4,m4a,3gp,3g2,mj2',
      duration: '10.000000',
      size: '5160000',
      bit_rate: '4128000',
      start_time: '0.000000',
      ...parts.format,
    },
  };
}

/** Three hundred frames of five megabytes in all: four megabits a second over ten seconds. */
function packets(keyframes = [0, 2, 4, 6, 8], bytes = 5_000_000): PacketSummary {
  return { count: 300, bytes, keyframes };
}

const STACK = { segmentSeconds: 2, segmentMaxSeconds: 2.5 };

function probeOf(parts: Parameters<typeof ffprobeJson>[0] = {}, read = packets()): VideoProbe {
  return readProbe(ffprobeJson(parts), read, STACK);
}

describe('reading a probe', () => {
  it('reads the container, the picture, the rate, the measured bitrate and the sound, and finds a copy possible', () => {
    const probe = probeOf();
    assert.equal(probe.container, 'mov,mp4,m4a,3gp,3g2,mj2');
    assert.equal(probe.duration, 10);
    assert.equal(probe.size, 5_160_000);
    assert.equal(probe.bitrate, 4_128_000);
    assert.deepEqual(probe.video, {
      codec: 'h264',
      profile: 'High',
      pixelFormat: 'yuv420p',
      width: 1920,
      height: 1080,
      rotation: 0,
      fps: 30,
      bitrate: 4_000_000,
      interlaced: false,
      keyframes: { count: 5, longestSegment: 2 },
    });
    assert.deepEqual(probe.audio, { codec: 'aac', profile: 'LC', sampleRate: 48_000, channels: 2, bitrate: 128_000 });
    assert.deepEqual(probe.copy, { possible: true, reason: null });
  });

  it('shows the picture as a player does: its sample aspect ratio applied, a quarter turn swapping its sides', () => {
    assert.equal(probeOf({ video: { width: 1440, sample_aspect_ratio: '4:3' } }).video.width, 1920);
    const turned = probeOf({ video: { side_data_list: [{ side_data_type: 'Display Matrix', rotation: -90 }] } });
    assert.deepEqual([turned.video.width, turned.video.height, turned.video.rotation], [1080, 1920, 90]);
    assert.equal(turned.copy.reason, 'its picture is stored turned by 90°, which a segment cannot carry');
    assert.equal(probeOf({ video: { tags: { rotate: '180' } } }).video.rotation, 180);
  });

  it('takes the first picture track that is no cover picture, and the rate the file averages', () => {
    const cover = {
      index: 0,
      codec_type: 'video',
      codec_name: 'mjpeg',
      width: 600,
      height: 600,
      disposition: { attached_pic: 1 },
    };
    const probe = probeOf({ before: [cover], video: { avg_frame_rate: '30000/1001' } });
    assert.equal(probe.video.codec, 'h264');
    assert.ok(Math.abs((probe.video.fps ?? 0) - 29.97) < 0.001);
    assert.equal(probeOf({ video: { avg_frame_rate: '0/0', r_frame_rate: '25/1' } }).video.fps, 25);
  });

  it('throws for a file with no picture track and for one that does not say how long it runs', () => {
    assert.throws(() => probeOf({ video: null }), /The file has no picture track\./);
    const coverOnly = { index: 0, codec_type: 'video', codec_name: 'png', disposition: { attached_pic: 1 } };
    assert.throws(() => probeOf({ video: null, before: [coverOnly] }), /no picture track/);
    assert.throws(() => probeOf({ format: { duration: 'N/A' } }), /The file does not say how long it runs\./);
  });

  it('says why a file cannot be copied', () => {
    const cases: Array<[Parameters<typeof ffprobeJson>[0], string]> = [
      [{ video: { codec_name: 'hevc', profile: 'Main' } }, 'its video is HEVC, not H.264'],
      [{ video: { profile: 'High 10' } }, 'its H.264 is in the High 10 profile, which not every browser plays'],
      [{ video: { pix_fmt: 'yuv422p' } }, 'its pictures are yuv422p, not 8-bit 4:2:0'],
      [{ video: { field_order: 'tt' } }, 'its video is interlaced'],
      [{ audio: { codec_name: 'mp3', profile: null } }, 'its sound is MP3, not AAC-LC in mono or stereo'],
      [{ audio: { profile: 'HE-AAC' } }, 'its sound is HE-AAC, not AAC-LC in mono or stereo'],
      [{ audio: { channels: 6 } }, 'its sound is AAC in 6 channels, not AAC-LC in mono or stereo'],
    ];
    for (const [parts, reason] of cases) assert.deepEqual(probeOf(parts).copy, { possible: false, reason });
    assert.equal(probeOf({ audio: null }).copy.possible, true);
  });

  it('measures how long a copy would cut, counting keyframes from the file start, and refuses one too long', () => {
    const late = probeOf({ format: { start_time: '1.400000' } }, packets([1.4, 3.4, 5.4, 7.4, 9.4]));
    assert.equal(late.video.keyframes.longestSegment, 2);
    const sparse = probeOf({}, packets([0, 5]));
    assert.equal(sparse.video.keyframes.longestSegment, 5);
    assert.deepEqual(sparse.copy, {
      possible: false,
      reason:
        'its keyframes are too far apart: cut as it is, a segment would run 5 seconds, above the 2.5 seconds a segment may',
    });
  });
});

describe('where a copy is cut', () => {
  it('at the first keyframe at or after each segment length, as ffmpeg cut a file keyed every 1.5 seconds', () => {
    // ffmpeg 9 cut that twelve-second file into 3, 1.5, 1.5, 3, 1.5 and 1.5 seconds.
    const keyframes = [0, 1.5, 3, 4.5, 6, 7.5, 9, 10.5];
    assert.deepEqual(copyCuts(keyframes, 2), [3, 4.5, 6, 9, 10.5]);
  });

  it('after a gap longer than a segment, as one long segment, with the next cut catching up', () => {
    assert.deepEqual(copyCuts([0, 5, 5.5, 8], 2), [5, 5.5, 8]);
  });
});

describe('reading the packets', () => {
  it('counts every packet and its bytes, and keeps each keyframe time, the decode time when there is no other', () => {
    const summary = emptyPackets();
    for (const line of [
      'pts_time=0.000000|dts_time=-0.066667|size=5322|flags=K__',
      'pts_time=0.133333|dts_time=-0.033333|size=528|flags=___',
      'pts_time=N/A|dts_time=2.000000|size=4000|flags=K__',
      'side_data',
      '',
    ]) {
      addPacketLine(summary, line);
    }
    assert.deepEqual(summary, { count: 3, bytes: 9850, keyframes: [0, 2] });
  });
});

describe('the verdict on a file', () => {
  it('copies a file that fits its top rung, and says whether sound goes with it', () => {
    assert.deepEqual(judgeUpload(probeOf()), {
      verdict: 'copy',
      sentence: 'The file is taken as it is: its video and sound go into the segments without re-encoding.',
    });
    assert.match(judgeUpload(probeOf({ audio: null })).sentence, /its video goes into the segments/);
  });

  it('re-encodes a file above its top rung, in bitrate or in picture, or one that cannot be copied, saying why', () => {
    assert.deepEqual(judgeUpload(probeOf({}, packets(undefined, 11_250_000))), {
      verdict: 'transcode',
      sentence:
        'The file is taken and re-encoded to H.264, because its video runs at 9000 kbit/s, above the 5000 of 1080p.',
    });
    // 720p's ceiling is 2800 kbit/s, so a 720p file at 4000 is re-encoded where a 1080p one is not.
    assert.equal(judgeUpload(probeOf({ video: { width: 1280, height: 720 } })).verdict, 'transcode');
    assert.match(
      judgeUpload(probeOf({ video: { width: 3840, height: 2160 } })).sentence,
      /because its picture is 3840×2160, larger than 1080p's 1920×1080\.$/,
    );
    assert.match(
      judgeUpload(probeOf({ video: { codec_name: 'vp9' } })).sentence,
      /because its video is VP9, not H\.264\.$/,
    );
  });

  it('refuses a file it finds no picture size or no keyframe in', () => {
    assert.equal(judgeUpload(probeOf({ video: { width: 0 } })).verdict, 'refuse');
    assert.deepEqual(judgeUpload(probeOf({}, packets([]))), {
      verdict: 'refuse',
      sentence: 'The file cannot be taken, because its video has no keyframe to start from.',
    });
  });
});

describe('a rung plan', () => {
  const rung1080 = { name: '1080p', width: 1920, height: 1080, kbps: 5000 };
  const rung480 = { name: '480p', width: 854, height: 480, kbps: 1200 };

  it('copies the source rung at the file own size, and re-encodes every other rung fitted inside its box', () => {
    assert.deepEqual(planRung(probeOf(), { ...rung1080, source: true }), {
      by: 'copy',
      width: 1920,
      height: 1080,
      reason: null,
    });
    assert.deepEqual(planRung(probeOf(), rung480), { by: 'transcode', width: 854, height: 480, reason: null });
  });

  it('re-encodes a source rung that cannot be copied, fitted, with the reason', () => {
    assert.deepEqual(planRung(probeOf({ video: { codec_name: 'hevc' } }), { ...rung480, source: true }), {
      by: 'transcode',
      width: 854,
      height: 480,
      reason: 'its video is HEVC, not H.264',
    });
    const portrait = probeOf({ video: { width: 1080, height: 1920 } });
    assert.deepEqual(planRung(portrait, { ...rung1080, source: true }), {
      by: 'transcode',
      width: 608,
      height: 1080,
      reason: "its picture is 1080×1920, larger than 1080p's 1920×1080",
    });
  });
});

describe('a fitted size', () => {
  it('fits the picture inside the box at its own shape, in even sides', () => {
    assert.deepEqual(fittedSize({ width: 1920, height: 1080 }, { width: 854, height: 480 }), {
      width: 854,
      height: 480,
    });
    assert.deepEqual(fittedSize({ width: 1920, height: 1080 }, { width: 640, height: 360 }), {
      width: 640,
      height: 360,
    });
    assert.deepEqual(fittedSize({ width: 1080, height: 1920 }, { width: 1920, height: 1080 }), {
      width: 608,
      height: 1080,
    });
    assert.deepEqual(fittedSize({ width: 1440, height: 1080 }, { width: 1280, height: 720 }), {
      width: 960,
      height: 720,
    });
  });

  it('never scales up, and rounds an odd side down', () => {
    assert.deepEqual(fittedSize({ width: 1280, height: 720 }, { width: 1920, height: 1080 }), {
      width: 1280,
      height: 720,
    });
    assert.deepEqual(fittedSize({ width: 853, height: 479 }, { width: 1920, height: 1080 }), {
      width: 852,
      height: 478,
    });
  });
});

describe('a rung frame rate', () => {
  it('keeps a rate up to the cap, divides a faster one down to it, and falls back to the cap', () => {
    for (const fps of [30, 25, 24, 30000 / 1001, 30.2]) assert.equal(rungRate(fps, 30), null);
    assert.equal(rungRate(60, 30), 30);
    assert.equal(rungRate(50, 30), 25);
    assert.equal(rungRate(120, 30), 30);
    assert.ok(Math.abs((rungRate(60000 / 1001, 30) ?? 0) - 30000 / 1001) < 1e-9);
    // Halving 40 would give 20, too slow, so it runs at the cap.
    assert.equal(rungRate(40, 30), 30);
    assert.equal(rungRate(null, 30), 30);
  });
});

describe('the ffmpeg command line', () => {
  const rung720 = { name: '720p', width: 1280, height: 720, kbps: 2800 };

  function argsOf(parts: Partial<CutRun> = {}): string[] {
    const probe = parts.probe ?? probeOf();
    return segmentArgs({
      file: '/buffer/upload.mp4',
      probe,
      plans: [{ rung: rung720, plan: planRung(probe, rung720) }],
      outDir: '/buffer/import',
      settings: IMPORT_SEGMENT_SETTINGS,
      rate: null,
      keyframes: null,
      keyframesFile: null,
      ...parts,
    });
  }

  function valueOf(args: string[], flag: string): string | undefined {
    return args[args.indexOf(flag) + 1];
  }

  it('opens only the containers an import takes, from local files', () => {
    const args = argsOf();
    assert.equal(valueOf(args, '-format_whitelist'), 'mov,matroska,webm,avi,mpegts,flv,mpeg,asf,ogg');
    assert.equal(valueOf(args, '-protocol_whitelist'), 'file');
    assert.ok(args.indexOf('-format_whitelist') < args.indexOf('-i'));
  });

  it('encodes a rung with the stack settings, a keyframe every segment and the file own frames', () => {
    const args = argsOf();
    assert.equal(valueOf(args, '-filter_complex'), '[0:V:0]split=1[s0];[s0]scale=1280:720,setsar=1,format=yuv420p[v0]');
    assert.deepEqual(
      ['-c:v', '-preset', '-profile:v', '-b:v', '-maxrate', '-bufsize', '-g', '-keyint_min', '-sc_threshold'].map(
        (flag) => valueOf(args, flag),
      ),
      ['libx264', 'veryfast', 'main', '2800k', '2800k', '2800k', '60', '60', '0'],
    );
    assert.equal(valueOf(args, '-force_key_frames'), 'expr:gte(t,n_forced*2)');
    assert.equal(valueOf(args, '-fps_mode'), 'vfr');
    assert.equal(valueOf(args, '-c:a'), 'copy');
    assert.equal(valueOf(args, '-hls_time'), '2');
    assert.equal(valueOf(args, '-hls_segment_filename'), path.join('/buffer/import/720p', '720p-%d.ts'));
    assert.equal(args.at(-1), path.join('/buffer/import/720p', 'index.m3u8'));
  });

  it('divides a fast file rate in the graph, deinterlaces, and encodes sound that is not AAC-LC', () => {
    const probe = probeOf({ video: { avg_frame_rate: '60/1', field_order: 'tt' }, audio: { codec_name: 'mp3' } });
    const args = argsOf({ probe, rate: 30 });
    assert.match(valueOf(args, '-filter_complex') ?? '', /^\[0:V:0\]bwdif=mode=send_frame,fps=30,split=1\[s0\];/);
    assert.equal(args.includes('-fps_mode'), false);
    assert.deepEqual(
      ['-c:a', '-b:a', '-ar', '-ac'].map((flag) => valueOf(args, flag)),
      ['aac', '128k', '44100', '2'],
    );
  });

  it('with cuts, forces a keyframe at each instant, cuts at every keyframe, and holds x264 off its own', () => {
    const args = argsOf({ keyframes: [2.395, 4.795, 5.995] });
    assert.equal(valueOf(args, '-force_key_frames'), '2.395,4.795,5.995');
    assert.equal(valueOf(args, '-hls_time'), '0');
    // The longest gap is from 5.995 to the end at 10: 4.005 seconds at 240 frames a second, and one more.
    assert.equal(valueOf(args, '-g'), '963');
  });

  it('hands the instants over in a file to an ffmpeg that reads one', () => {
    const file = path.join('/buffer/import/720p', 'keyframes.txt');
    const args = argsOf({ keyframes: [2.395, 4.795, 5.995], keyframesFile: file });
    assert.equal(valueOf(args, '-/force_key_frames'), file);
    assert.equal(args.includes('-force_key_frames'), false);
    assert.equal(valueOf(args, '-hls_time'), '0');
  });

  it('copies a source rung that can be, video and sound, cut every segment length', () => {
    const rung = { name: '1080p', width: 1920, height: 1080, kbps: 5000, source: true as const };
    const probe = probeOf();
    const args = argsOf({ plans: [{ rung, plan: planRung(probe, rung) }] });
    assert.equal(args.includes('-filter_complex'), false);
    assert.deepEqual([valueOf(args, '-map'), valueOf(args, '-c:v'), valueOf(args, '-c:a')], ['0:V:0', 'copy', 'copy']);
    assert.equal(valueOf(args, '-hls_time'), '2');
  });

  it('gives ffmpeg the threads set, for decoding and for encoding', () => {
    const args = argsOf({ settings: { ...IMPORT_SEGMENT_SETTINGS, threads: 2 } });
    const input = args.indexOf('-i');
    assert.deepEqual(
      args.flatMap((arg, index) => (arg === '-threads' ? [[index < input, args[index + 1]]] : [])),
      [
        [true, '2'],
        [false, '2'],
      ],
    );
  });
});

describe('the keyframe instants of the cuts', () => {
  it('moves each cut back by what rounding adds, or by half a frame at a divided rate', () => {
    assert.deepEqual(keyframeTimes([2.4, 4.8], 10, 30, false), [2.395, 4.795]);
    assert.deepEqual(
      keyframeTimes([2.4, 4.8], 10, 30, true).map((time) => Number(time.toFixed(6))),
      [2.383333, 4.783333],
    );
  });

  it('refuses cuts that do not rise from above 0 to below the end', () => {
    for (const cuts of [[0, 2], [2, 2], [4, 3], [2, 10], [Number.NaN]]) {
      assert.throws(
        () => keyframeTimes(cuts, 10, 30, false),
        /The cuts must rise from above 0 to below the file's 10 seconds/,
      );
    }
  });

  it('are written to the microsecond, comma-separated, as -force_key_frames takes them', () => {
    assert.equal(keyframeList([2.383333333, 4.5, 6]), '2.383333,4.5,6');
  });

  it('go to ffmpeg in a file from 7.0 on, and in a development or dated build', () => {
    for (const version of [
      'ffmpeg version 8.1.3 Copyright (c) 2000-2026 the FFmpeg developers',
      'ffmpeg version n7.0.2 Copyright (c) 2000-2024 the FFmpeg developers',
      'ffmpeg version N-118000-g1234abcd Copyright (c) 2000-2026 the FFmpeg developers',
      'ffmpeg version 2026-11-01-git-1234abcd-full_build Copyright (c) 2000-2026',
    ]) {
      assert.equal(readsOptionFiles(version), true, version);
    }
    for (const version of [
      'ffmpeg version 6.1.1-3ubuntu5 Copyright (c) 2000-2023 the FFmpeg developers',
      'ffmpeg version 4.4.2-0ubuntu0.22.04.1 Copyright (c) 2000-2021 the FFmpeg developers',
    ]) {
      assert.equal(readsOptionFiles(version), false, version);
    }
  });
});

describe('a ladder to cut', () => {
  it('is refused with a sentence for the first thing wrong', () => {
    const rung = { name: '720p', width: 1280, height: 720, kbps: 2800 };
    assert.equal(ladderProblem([rung], '/buffer/import'), null);
    assert.equal(ladderProblem([], '/buffer/import'), 'There is no rung to cut.');
    assert.match(ladderProblem([{ ...rung, name: '../x' }], '/buffer') ?? '', /"\.\.\/x" is not/);
    assert.equal(ladderProblem([rung, { ...rung, name: '720P' }], '/buffer'), 'Two rungs are named 720P.');
    assert.match(ladderProblem([{ ...rung, width: 853 }], '/buffer') ?? '', /H\.264 takes even sides/);
    assert.match(ladderProblem([{ ...rung, kbps: 0 }], '/buffer') ?? '', /not a whole number of kbit\/s/);
    assert.match(ladderProblem([rung], '/buffer/50%') ?? '', /segment's number/);
  });
});

describe("ffmpeg's progress", () => {
  it('reads time= in seconds, and nothing from a line without one', () => {
    const line =
      'frame= 1500 fps=250 q=28.0 size=  2048KiB time=01:01:02.50 bitrate= 268.4kbits/s speed=8.3x elapsed=0:00:06.01';
    assert.equal(progressSeconds(line), 3662.5);
    assert.equal(progressSeconds('frame=    0 fps=0.0 q=0.0 size=       0KiB time=N/A bitrate=N/A speed=N/A'), null);
    assert.equal(progressSeconds('size=N/A time=-00:00:00.02 bitrate=N/A speed=N/A'), 0);
    assert.equal(progressSeconds('[hls @ 0x1] Opening for writing'), null);
  });
});

describe('a rung playlist and its bandwidths', () => {
  it('names the segments with their lengths, in order', () => {
    const text =
      '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:3\n#EXTINF:2.400000,\n720p-0.ts\n#EXTINF:1.2,\n720p-1.ts\n#EXT-X-ENDLIST\n';
    assert.deepEqual(playlistEntries(text), [
      { uri: '720p-0.ts', duration: 2.4 },
      { uri: '720p-1.ts', duration: 1.2 },
    ]);
  });

  it('takes the peak over three segments and the mean, never above the peak', () => {
    const segments = [
      { duration: 2, bytes: 500_000 },
      { duration: 2, bytes: 1_000_000 },
      { duration: 2, bytes: 1_500_000 },
      { duration: 2, bytes: 500_000 },
    ];
    // Peak: 3,000,000 bytes over six seconds is 4 Mbit/s. Mean: 3.5 MB over eight seconds is 3.5 Mbit/s.
    assert.deepEqual(rungBandwidths(segments, 2_800_000), { bandwidth: 4_000_000, avgBandwidth: 3_500_000 });
    // Two segments set no peak: the rung's own bitrate stands, and the mean stays under it.
    assert.deepEqual(rungBandwidths(segments.slice(1, 3), 2_800_000), {
      bandwidth: 2_800_000,
      avgBandwidth: 2_800_000,
    });
  });
});

describe('what reaches ffmpeg, through stand-ins for it', () => {
  let work: string;

  async function standIn(name: string, script: string): Promise<void> {
    await writeFile(path.join(work, name), `#!/bin/sh\n${script}`);
    await chmod(path.join(work, name), 0o755);
  }

  before(async () => {
    work = await mkdtemp(path.join(os.tmpdir(), 'import-media-stand-in-'));
    // An ffmpeg that fails as one does on a full disk.
    await standIn('ffmpeg', 'echo "Error writing trailer: No space left on device" >&2\nexit 1\n');
    // An ffmpeg 6.1, which reads no option from a file, and is never asked to cut here.
    await standIn(
      'ffmpeg6',
      'if [ "$2" = "-version" ]; then echo "ffmpeg version 6.1.1-3ubuntu5 Copyright"; exit 0; fi\nexit 1\n',
    );
    // An ffmpeg 8.1 that says which file it was handed the keyframe instants in, and what the file held.
    await standIn(
      'ffmpeg8',
      [
        'if [ "$2" = "-version" ]; then echo "ffmpeg version 8.1.3 Copyright"; exit 0; fi',
        'while [ $# -gt 0 ]; do',
        '  if [ "$1" = "-/force_key_frames" ]; then echo "$(basename "$2") held $(cat "$2")" >&2; exit 1; fi',
        '  shift',
        'done',
        'echo "no keyframe file" >&2; exit 1',
        '',
      ].join('\n'),
    );
  });

  after(async () => {
    await rm(work, { recursive: true, force: true });
  });

  it(
    'rejects with MediaDiskFullError, and leaves no rung folder behind',
    { skip: process.platform === 'win32' },
    async () => {
      const media = new FfmpegImportMedia({ ffmpeg: path.join(work, 'ffmpeg') });
      const out = path.join(work, 'out');
      await assert.rejects(
        media.segment('/buffer/upload.mp4', [{ name: '720p', width: 1280, height: 720, kbps: 2800 }], out, {
          probe: probeOf(),
        }),
        (error: unknown) => error instanceof MediaDiskFullError && /No space left on device/.test(error.message),
      );
      assert.deepEqual(await readdir(out), []);
    },
  );

  it(
    'refuses, before ffmpeg starts, more cut instants than one argument holds for an ffmpeg before 7.0',
    { skip: process.platform === 'win32' },
    async () => {
      const media = new FfmpegImportMedia({ ffmpeg: path.join(work, 'ffmpeg6') });
      const cuts = Array.from({ length: 20_000 }, (_, index) => (index + 1) * 2.123456);
      const long = probeOf({ format: { duration: '50000' } });
      const out = path.join(work, 'many');
      await assert.rejects(
        media.segment('/buffer/upload.mp4', [{ name: '720p', width: 1280, height: 720, kbps: 2800 }], out, {
          probe: long,
          cuts,
        }),
        {
          message:
            'The file has 20001 segments, more than an ffmpeg before 7.0 takes keyframe instants for in one run.',
        },
      );
      await assert.rejects(readdir(out), { code: 'ENOENT' });
    },
  );

  it(
    'hands an ffmpeg from 7.0 on the instants in a file in the rung folder, gone with the folder on failure',
    { skip: process.platform === 'win32' },
    async () => {
      const media = new FfmpegImportMedia({ ffmpeg: path.join(work, 'ffmpeg8') });
      const out = path.join(work, 'file');
      await assert.rejects(
        media.segment('/buffer/upload.mp4', [{ name: '720p', width: 1280, height: 720, kbps: 2800 }], out, {
          probe: probeOf(),
          cuts: [1, 3, 5],
        }),
        // A 30 fps file keeps its frames, so each instant is moved back 5 ms.
        /ffmpeg8 exited with code 1: keyframes\.txt held 0\.995,2\.995,4\.995$/,
      );
      assert.deepEqual(await readdir(out), []);
    },
  );
});
