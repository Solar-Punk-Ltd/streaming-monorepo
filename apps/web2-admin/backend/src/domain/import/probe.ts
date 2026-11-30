import { importTopRung } from '@streaming-monorepo/web2-admin-common';

import type { SegmentSettings, UploadVerdict, VideoProbe } from './ImportMedia.js';
import { planRung } from './plan.js';

/**
 * What a received file holds, read from ffprobe's JSON and one pass over its video's packets, and whether an import
 * takes it. Pure: FfmpegImportMedia runs ffprobe, and these functions read what it printed.
 */

/** One pass over the video's packets, without decoding them. */
export interface PacketSummary {
  /** The packets read: one a frame. */
  count: number;
  /** Their bytes, together. */
  bytes: number;
  /** Each keyframe's time as the file stamps it, in seconds. */
  keyframes: number[];
}

type JsonObject = Record<string, unknown>;

/** Times this close count as one: ffprobe prints them to the microsecond. */
const TIME_EPSILON = 1e-6;
const BROWSER_H264_PROFILES = ['Constrained Baseline', 'Baseline', 'Main', 'High'];
const EIGHT_BIT_420 = ['yuv420p', 'yuvj420p'];
const INTERLACED_FIELD_ORDERS = ['tt', 'bb', 'tb', 'bt'];
const CODEC_NAMES = new Map([
  ['h264', 'H.264'],
  ['hevc', 'HEVC'],
  ['av1', 'AV1'],
  ['vp8', 'VP8'],
  ['vp9', 'VP9'],
  ['mpeg4', 'MPEG-4 Part 2'],
  ['mpeg2video', 'MPEG-2'],
  ['mpeg1video', 'MPEG-1'],
  ['prores', 'ProRes'],
  ['mjpeg', 'Motion JPEG'],
  ['aac', 'AAC'],
  ['mp3', 'MP3'],
  ['mp2', 'MP2'],
  ['opus', 'Opus'],
  ['vorbis', 'Vorbis'],
  ['ac3', 'AC-3'],
  ['eac3', 'E-AC-3'],
  ['flac', 'FLAC'],
  ['alac', 'ALAC'],
]);

export function emptyPackets(): PacketSummary {
  return { count: 0, bytes: 0, keyframes: [] };
}

/** Folds one line of `-show_entries packet=pts_time,dts_time,size,flags -of compact=p=0` into the summary. */
export function addPacketLine(summary: PacketSummary, line: string): void {
  const fields = new Map<string, string>();
  for (const pair of line.trim().split('|')) {
    const at = pair.indexOf('=');
    if (at > 0) fields.set(pair.slice(0, at), pair.slice(at + 1));
  }
  const size = Number(fields.get('size'));
  if (!Number.isFinite(size)) return;
  summary.count += 1;
  summary.bytes += size;
  if (!(fields.get('flags') ?? '').includes('K')) return;
  const pts = Number.parseFloat(fields.get('pts_time') ?? '');
  const time = Number.isFinite(pts) ? pts : Number.parseFloat(fields.get('dts_time') ?? '');
  if (Number.isFinite(time)) summary.keyframes.push(time);
}

/**
 * Throws, with the sentence an import pauses with, for a file ffprobe read but no import takes: one with no picture
 * track (a cover picture is not one), or one that does not say how long it runs.
 */
export function checkReadable(json: unknown): void {
  readable(json);
}

/**
 * The probe of a file, from ffprobe's `-show_format -show_streams` JSON and the summary of its picture track's
 * packets. Keyframe times are counted from the file's start, as ffmpeg counts them when it cuts.
 */
export function readProbe(
  json: unknown,
  packets: PacketSummary,
  settings: Pick<SegmentSettings, 'segmentSeconds' | 'segmentMaxSeconds'>,
): VideoProbe {
  const { format, stream, duration } = readable(json);
  const start = numberOf(format.start_time) ?? 0;
  const rotation = rotationOf(stream);
  const keyframes = packets.keyframes.map((time) => time - start).sort((a, b) => a - b);
  const video: VideoProbe['video'] = {
    codec: textOf(stream.codec_name) ?? 'unknown',
    profile: textOf(stream.profile),
    pixelFormat: textOf(stream.pix_fmt),
    ...shownSize(stream, rotation),
    rotation,
    fps: rateOf(stream.avg_frame_rate) ?? rateOf(stream.r_frame_rate),
    bitrate: packets.count > 0 ? Math.round((packets.bytes * 8) / duration) : numberOf(stream.bit_rate),
    interlaced: INTERLACED_FIELD_ORDERS.includes(textOf(stream.field_order) ?? ''),
    keyframes: {
      count: keyframes.length,
      longestSegment: longestSegment(copyCuts(keyframes, settings.segmentSeconds), duration),
    },
  };
  const audio = audioOf(json);
  const reason = copyRefusal(video, audio, settings);
  return {
    container: textOf(format.format_name) ?? 'unknown',
    duration,
    size: numberOf(format.size) ?? 0,
    bitrate: numberOf(format.bit_rate),
    video,
    audio,
    copy: { possible: reason === null, reason },
  };
}

/**
 * Where ffmpeg's HLS muxer cuts a copy: at the first keyframe at or after each multiple of the segment length, the
 * multiples counted by the cuts made so far (hlsenc.c sets `end_pts` to `hls_time * number`). A keyframe gap longer
 * than a segment makes one long segment, and the next cut catches up.
 */
export function copyCuts(keyframes: readonly number[], segmentSeconds: number): number[] {
  const cuts: number[] = [];
  for (const time of keyframes) {
    if (time >= (cuts.length + 1) * segmentSeconds - TIME_EPSILON) cuts.push(time);
  }
  return cuts;
}

/** Whether the sound goes into a segment as it is: AAC-LC, in mono or stereo. Any other sound is encoded to AAC. */
export function soundCopies(audio: NonNullable<VideoProbe['audio']>): boolean {
  return audio.codec === 'aac' && audio.profile === 'LC' && audio.channels !== null && audio.channels <= 2;
}

/**
 * What an import does with the file's own quality: its top rung of the import ladder, planned as the `source` rung, so
 * the verdict says what the cut will do. Refused only for what ffprobe could read but finds nothing to start from in.
 */
export function judgeUpload(probe: VideoProbe): UploadVerdict {
  const { width, height } = probe.video;
  if (!(width > 0 && height > 0)) return refuse('ffprobe finds no picture size in it');
  if (probe.video.keyframes.count === 0) return refuse('its video has no keyframe to start from');
  const plan = planRung(probe, { ...importTopRung(width, height), source: true });
  if (plan.by === 'copy') {
    const what = probe.audio ? 'video and sound go' : 'video goes';
    return {
      verdict: 'copy',
      sentence: `The file is taken as it is: its ${what} into the segments without re-encoding.`,
    };
  }
  return {
    verdict: 'transcode',
    sentence: `The file is taken and re-encoded to H.264, because ${plan.reason ?? 'it cannot be cut as it is'}.`,
  };
}

function refuse(reason: string): UploadVerdict {
  return { verdict: 'refuse', sentence: `The file cannot be taken, because ${reason}.` };
}

function copyRefusal(
  video: VideoProbe['video'],
  audio: VideoProbe['audio'],
  settings: Pick<SegmentSettings, 'segmentMaxSeconds'>,
): string | null {
  if (video.codec !== 'h264') return `its video is ${codecName(video.codec)}, not H.264`;
  if (video.profile === null || !BROWSER_H264_PROFILES.includes(video.profile)) {
    return `its H.264 is in the ${video.profile ?? 'unknown'} profile, which not every browser plays`;
  }
  if (video.pixelFormat === null || !EIGHT_BIT_420.includes(video.pixelFormat)) {
    return `its pictures are ${video.pixelFormat ?? 'in an unknown format'}, not 8-bit 4:2:0`;
  }
  if (video.interlaced) return 'its video is interlaced';
  if (video.rotation !== 0) return `its picture is stored turned by ${video.rotation}°, which a segment cannot carry`;
  if (video.keyframes.count === 0) return 'its video has no keyframe';
  if (video.keyframes.longestSegment > settings.segmentMaxSeconds + TIME_EPSILON) {
    return `its keyframes are too far apart: cut as it is, a segment would run ${seconds(video.keyframes.longestSegment)}, above the ${seconds(settings.segmentMaxSeconds)} a segment may`;
  }
  if (audio && !soundCopies(audio)) return `its sound is ${soundName(audio)}, not AAC-LC in mono or stereo`;
  return null;
}

/** The longest stretch between the file's start, the cuts and the file's end. */
function longestSegment(cuts: readonly number[], duration: number): number {
  let longest = 0;
  let previous = 0;
  for (const point of [...cuts, duration]) {
    longest = Math.max(longest, point - previous);
    previous = point;
  }
  return longest;
}

function readable(json: unknown): { format: JsonObject; stream: JsonObject; duration: number } {
  const stream = streamsOf(json).find(
    (candidate) => candidate.codec_type === 'video' && !disposition(candidate, 'attached_pic'),
  );
  if (!stream) throw new Error('The file has no picture track.');
  const format = isObject(json) && isObject(json.format) ? json.format : {};
  const duration = numberOf(format.duration) ?? numberOf(stream.duration) ?? 0;
  if (!(duration > 0)) throw new Error('The file does not say how long it runs.');
  return { format, stream, duration };
}

function audioOf(json: unknown): VideoProbe['audio'] {
  const stream = streamsOf(json).find((candidate) => candidate.codec_type === 'audio');
  if (!stream) return null;
  return {
    codec: textOf(stream.codec_name) ?? 'unknown',
    profile: textOf(stream.profile),
    sampleRate: numberOf(stream.sample_rate),
    channels: numberOf(stream.channels),
    bitrate: numberOf(stream.bit_rate),
  };
}

/** Degrees clockwise a player turns the picture: from the display matrix, or the `rotate` tag older files carry. */
function rotationOf(stream: JsonObject): number {
  let clockwise: number | null = null;
  if (Array.isArray(stream.side_data_list)) {
    for (const entry of stream.side_data_list) {
      const rotation = isObject(entry) ? numberOf(entry.rotation) : null;
      if (rotation !== null) clockwise = -rotation;
    }
  }
  if (clockwise === null && isObject(stream.tags)) clockwise = numberOf(stream.tags.rotate);
  const quarters = Math.round((clockwise ?? 0) / 90) * 90;
  return ((quarters % 360) + 360) % 360;
}

/** The picture as a player shows it: the sample aspect ratio applied, and the sides swapped for a quarter turn. */
function shownSize(stream: JsonObject, rotation: number): { width: number; height: number } {
  const storedWidth = numberOf(stream.width) ?? 0;
  const storedHeight = numberOf(stream.height) ?? 0;
  const sar = /^(\d+):(\d+)$/.exec(textOf(stream.sample_aspect_ratio) ?? '');
  const aspect = sar && Number(sar[1]) > 0 && Number(sar[2]) > 0 ? Number(sar[1]) / Number(sar[2]) : 1;
  const width = Math.round(storedWidth * aspect);
  return rotation % 180 === 0 ? { width, height: storedHeight } : { width: storedHeight, height: width };
}

function codecName(codec: string): string {
  return CODEC_NAMES.get(codec) ?? (codec.startsWith('pcm_') ? 'PCM' : codec.toUpperCase());
}

function soundName(audio: NonNullable<VideoProbe['audio']>): string {
  const profile = audio.profile ?? 'LC';
  const name =
    audio.codec !== 'aac'
      ? codecName(audio.codec)
      : profile === 'LC'
        ? 'AAC'
        : profile.startsWith('HE')
          ? profile
          : `AAC ${profile}`;
  return audio.channels !== null && audio.channels > 2 ? `${name} in ${audio.channels} channels` : name;
}

function seconds(value: number): string {
  return `${Number(value.toFixed(2))} seconds`;
}

function streamsOf(json: unknown): JsonObject[] {
  return isObject(json) && Array.isArray(json.streams) ? json.streams.filter(isObject) : [];
}

function disposition(stream: JsonObject, name: string): boolean {
  return isObject(stream.disposition) && stream.disposition[name] === 1;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function textOf(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function numberOf(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** ffprobe's `30000/1001`, or null for `0/0` and anything else it cannot be. */
function rateOf(value: unknown): number | null {
  const match = /^(\d+)\/(\d+)$/.exec(textOf(value) ?? '');
  if (!match) return null;
  const rate = Number(match[1]) / Number(match[2]);
  return Number.isFinite(rate) && rate > 0 ? rate : null;
}
