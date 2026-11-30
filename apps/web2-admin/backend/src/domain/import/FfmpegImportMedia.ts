import { spawn } from 'node:child_process';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { getErrorMessage } from '../../utils/errorUtils.js';
import {
  IMPORT_SEGMENT_SETTINGS,
  MediaDiskFullError,
  type ImportMedia,
  type LadderRung,
  type SegmentOptions,
  type SegmentResult,
  type SegmentSettings,
  type SegmentedRung,
  type VideoProbe,
} from './ImportMedia.js';
import { planRung, rungRate, type RungPlan } from './plan.js';
import { addPacketLine, checkReadable, emptyPackets, readProbe, soundCopies } from './probe.js';

/**
 * The demuxers an import opens a file with: MP4 and MOV, Matroska and WebM, AVI, MPEG-TS, FLV, MPEG-PS, ASF and Ogg.
 * Any other is refused before the file is read, and ffmpeg reads local files only, so a playlist or a concat list
 * sent as a video cannot make it fetch an address or open another file on the server.
 */
export const IMPORT_CONTAINERS = 'mov,matroska,webm,avi,mpegts,flv,mpeg,asf,ogg';

/**
 * How the stack encodes a rung (apps/hls-stream/engines/srs/entrypoint.sh): ABR_PRESET, ABR_PROFILE and
 * ABR_VBV_SECONDS, and the sound it encodes when the broadcaster's cannot be copied.
 */
export const RUNG_ENCODER = {
  preset: 'veryfast',
  profile: 'main',
  vbvSeconds: 1,
  audioKbps: 128,
  audioSampleRate: 44_100,
  audioChannels: 2,
} as const;

/** The media playlist ffmpeg writes in each rung's folder, as SRS names it. */
export const RUNG_PLAYLIST = 'index.m3u8';

const NO_FFMPEG = "ffmpeg is not installed on the admin's server, so no video can be imported.";
const NO_H264 = "ffmpeg on the admin's server has no H.264 encoder (libx264), so no video can be imported.";

const INPUT_FLAGS = ['-format_whitelist', IMPORT_CONTAINERS, '-protocol_whitelist', 'file'];
/** The peak is measured over this many segments in a row, as the stack's uploader measures a rung (BitrateMeter). */
const PEAK_WINDOW_SEGMENTS = 3;
/**
 * One argument on Linux holds 128 KiB at most. An ffmpeg before 7.0 reads no option from a file, so it takes the
 * keyframe instants inline, and no more of them than this.
 */
const MAX_KEYFRAME_LIST = 120_000;
/** Where a run's keyframe instants wait for ffmpeg to read them, in the first re-encoded rung's folder. */
const KEYFRAMES_FILE = 'keyframes.txt';
/** A rung's folder and segment files are named after it, so its name is one a folder and a pattern take as it is. */
const RUNG_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
/** With cuts, x264 makes no keyframe of its own: its interval allows this many frames a second over the longest gap. */
const GAP_FRAME_RATE = 240;
/** A cut summed from rounded lengths is at most this far past its frame: about a microsecond a segment. */
const ROUNDING_SLACK = 0.005;
/** How many of ffmpeg's last lines a failure keeps: they say what went wrong. */
const SAID_LINES = 3;

/**
 * ffprobe and ffmpeg, as the export's Joiner runs them. A rung is cut into `<outDir>/<rung>/`: `index.m3u8`, a
 * finished VOD playlist, beside MPEG-TS segments named `<rung>-<n>.ts`, as SRS names a broadcast's.
 *
 * `settings` are what `probe` judges a copy with; `segment` takes its options' settings over them. A probe handed to
 * `segment` is used as it is, so it should come from `probe` with the same segment lengths.
 */
export class FfmpegImportMedia implements ImportMedia {
  private readonly settings: SegmentSettings;
  private readonly ffmpeg: string;
  private readonly ffprobe: string;
  private optionFiles: Promise<boolean> | null = null;

  constructor(options: { settings?: Partial<SegmentSettings>; ffmpeg?: string; ffprobe?: string } = {}) {
    this.settings = { ...IMPORT_SEGMENT_SETTINGS, ...options.settings };
    this.ffmpeg = options.ffmpeg ?? 'ffmpeg';
    this.ffprobe = options.ffprobe ?? 'ffprobe';
  }

  async check(): Promise<string | null> {
    try {
      await run(this.ffprobe, ['-hide_banner', '-version']);
      const encoders = await run(this.ffmpeg, ['-hide_banner', '-encoders']);
      return /\blibx264\b/.test(encoders) ? null : NO_H264;
    } catch {
      return NO_FFMPEG;
    }
  }

  probe(file: string, signal?: AbortSignal): Promise<VideoProbe> {
    return this.read(file, this.settings, signal);
  }

  /**
   * One ffmpeg run for the rungs given: the file is opened once, and decoded once for every rung it re-encodes. A rung
   * folder already there is replaced, since it can only hold an earlier cut of the same rung. Every rung folder this
   * call made is removed again when the run fails or is stopped.
   *
   * The instants of the cuts reach ffmpeg in a file, which leaves their number unbounded, where ffmpeg reads an
   * option from a file (7.0 and later). An older one takes them inline, and a file with more segments than one
   * argument holds is refused before ffmpeg starts.
   */
  async segment(
    file: string,
    ladder: readonly LadderRung[],
    outDir: string,
    options: SegmentOptions = {},
  ): Promise<SegmentResult> {
    const settings = { ...this.settings, ...options.settings };
    const problem = ladderProblem(ladder, outDir);
    if (problem) throw new Error(problem);
    const probe = options.probe ?? (await this.read(file, settings, options.signal));
    const plans = ladder.map((rung) => ({ rung, plan: planRung(probe, rung) }));
    const rate = rungRate(probe.video.fps, settings.maxFps);
    const keyframes = options.cuts
      ? keyframeTimes(options.cuts, probe.duration, rate ?? probe.video.fps ?? settings.maxFps, rate !== null)
      : null;
    const encodedRung = plans.find(({ plan }) => plan.by === 'transcode')?.rung;
    const keyframesFile =
      keyframes && encodedRung && (await this.readsOptionFiles())
        ? path.join(outDir, encodedRung.name, KEYFRAMES_FILE)
        : null;
    if (keyframes && !keyframesFile && keyframeList(keyframes).length > MAX_KEYFRAME_LIST) {
      throw new Error(
        `The file has ${keyframes.length + 1} segments, more than an ffmpeg before 7.0 takes keyframe instants for in one run.`,
      );
    }
    const args = segmentArgs({ file, probe, plans, outDir, settings, rate, keyframes, keyframesFile });
    const dirs = ladder.map((rung) => path.join(outDir, rung.name));
    try {
      await mkdir(outDir, { recursive: true });
      for (const dir of dirs) {
        await rm(dir, { recursive: true, force: true });
        await mkdir(dir);
      }
      if (keyframes && keyframesFile) await writeFile(keyframesFile, keyframeList(keyframes));
      await run(this.ffmpeg, args, {
        signal: options.signal,
        onStderrLine: progressReader(probe.duration, options.onProgress),
      });
      if (keyframesFile) await rm(keyframesFile, { force: true });
      const rungs = await Promise.all(
        plans.map(({ rung, plan }) => readRung(rung, plan, path.join(outDir, rung.name))),
      );
      if (keyframes) checkSegmentCounts(rungs, keyframes.length + 1);
      return { rungs };
    } catch (error) {
      await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
      if (isOutOfSpace(error)) {
        throw new MediaDiskFullError(`The disk ran out of room while the video was cut: ${getErrorMessage(error)}`);
      }
      throw error;
    }
  }

  /** Whether this ffmpeg reads an option's value from a file, asked of it once. */
  private readsOptionFiles(): Promise<boolean> {
    this.optionFiles ??= run(this.ffmpeg, ['-hide_banner', '-version']).then(readsOptionFiles, () => false);
    return this.optionFiles;
  }

  /** ffprobe's JSON, then one pass over the picture track's packets. Throws a sentence for a file it cannot take. */
  private async read(file: string, settings: SegmentSettings, signal?: AbortSignal): Promise<VideoProbe> {
    let json: unknown;
    try {
      const printed = await run(
        this.ffprobe,
        ['-v', 'error', ...INPUT_FLAGS, '-print_format', 'json', '-show_format', '-show_streams', file],
        { signal },
      );
      json = JSON.parse(printed);
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new Error(`ffprobe cannot read the file${saidAbout(error, file)}`, { cause: error });
    }
    checkReadable(json);
    const packets = emptyPackets();
    await run(
      this.ffprobe,
      [
        ...['-v', 'error', ...INPUT_FLAGS, '-select_streams', 'V:0'],
        ...['-show_entries', 'packet=pts_time,dts_time,size,flags', '-of', 'compact=p=0', file],
      ],
      { signal, onLine: (line) => addPacketLine(packets, line) },
    );
    return readProbe(json, packets, settings);
  }
}

/** What one ffmpeg run cuts, for segmentArgs. */
export interface CutRun {
  file: string;
  probe: VideoProbe;
  plans: ReadonlyArray<{ rung: LadderRung; plan: RungPlan }>;
  outDir: string;
  settings: SegmentSettings;
  /** The re-encoded rungs' frame rate, or null to keep the file's frames (rungRate). */
  rate: number | null;
  /** Where re-encoded rungs take their keyframes and their cuts (keyframeTimes); null for every segment length. */
  keyframes: readonly number[] | null;
  /** The file ffmpeg reads those instants from, `-/force_key_frames`; null to hand them over inline. */
  keyframesFile: string | null;
}

/**
 * The command line of one run. A copied rung is cut by the HLS muxer at the first keyframe at or after each segment
 * length. A re-encoded rung gets the stack's encoder settings and keyframes forced either every segment length, where
 * the muxer cuts as it does a copy, or at the instants of the cuts, where it cuts at every keyframe: its interval is
 * set past the longest gap and scene cuts are off, so the forced keyframes are its only ones.
 */
export function segmentArgs(cut: CutRun): string[] {
  const threads = cut.settings.threads > 0 ? ['-threads', String(cut.settings.threads)] : [];
  const args = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-stats', '-y', ...threads, ...INPUT_FLAGS];
  args.push('-i', cut.file);
  const encoded = cut.plans.filter(({ plan }) => plan.by === 'transcode').map(({ plan }) => plan);
  if (encoded.length > 0) args.push('-filter_complex', filterGraph(cut, encoded));
  let label = 0;
  for (const { rung, plan } of cut.plans) {
    const dir = path.join(cut.outDir, rung.name);
    if (plan.by === 'copy') {
      args.push('-map', '0:V:0', '-c:v', 'copy', ...soundArgs(cut.probe));
      args.push(...hlsArgs(dir, rung.name, cut.settings.segmentSeconds));
    } else {
      args.push('-map', `[v${label}]`, ...encodeArgs(cut, rung), ...threads, ...soundArgs(cut.probe));
      args.push(...hlsArgs(dir, rung.name, cut.keyframes ? 0 : cut.settings.segmentSeconds));
      label += 1;
    }
  }
  return args;
}

/**
 * The instants a re-encoded rung takes its keyframes and its cuts at, from the cuts a caller passed, each moved back
 * a little so the frame meant still takes it: by half a frame when the rung runs at a divided rate, so the frame
 * nearest the instant takes it, and otherwise by what summing rounded lengths can add, since the rung then has the
 * file's own frames. Throws for cuts that do not rise from above 0 to below the file's end.
 */
export function keyframeTimes(
  cuts: readonly number[],
  duration: number,
  frameRate: number,
  divided: boolean,
): number[] {
  const back = divided ? 0.5 / frameRate : Math.min(0.5 / frameRate, ROUNDING_SLACK);
  let previous = 0;
  return cuts.map((cut) => {
    if (!(Number.isFinite(cut) && cut > previous && cut < duration)) {
      throw new Error(`The cuts must rise from above 0 to below the file's ${duration} seconds, and ${cut} does not.`);
    }
    previous = cut;
    return Math.max(cut - back, cut / 2);
  });
}

/** The instants as `-force_key_frames` takes them: seconds to the microsecond, comma-separated. */
export function keyframeList(times: readonly number[]): string {
  return times.map(formatSeconds).join(',');
}

/**
 * Whether the ffmpeg whose `-version` this is reads an option's value from a file, which came with 7.0. A build from
 * the development tree (`N-…`) or one named by its date does too.
 */
export function readsOptionFiles(version: string): boolean {
  const major = /ffmpeg version n?(\d+)\./.exec(version);
  return major ? Number(major[1]) >= 7 : true;
}

/** Whether a ladder can be cut into `outDir`: a sentence for the first thing wrong, or null. */
export function ladderProblem(ladder: readonly LadderRung[], outDir: string): string | null {
  if (ladder.length === 0) return 'There is no rung to cut.';
  if (outDir.includes('%')) return `${outDir} has a % in it, which ffmpeg would read as a segment's number.`;
  const names = new Set<string>();
  for (const rung of ladder) {
    if (!RUNG_NAME.test(rung.name)) {
      return `A rung's name is up to 32 letters, digits, - and _, and "${rung.name}" is not.`;
    }
    if (names.has(rung.name.toLowerCase())) return `Two rungs are named ${rung.name}.`;
    names.add(rung.name.toLowerCase());
    if (!evenSide(rung.width) || !evenSide(rung.height)) {
      return `${rung.name}'s box is ${rung.width}×${rung.height}, and H.264 takes even sides above 0.`;
    }
    if (!(Number.isInteger(rung.kbps) && rung.kbps > 0)) {
      return `${rung.name}'s bitrate is ${rung.kbps}, not a whole number of kbit/s above 0.`;
    }
  }
  return null;
}

/** `time=00:01:02.50` on one of ffmpeg's progress lines, in seconds; null for `time=N/A` and any other line. */
export function progressSeconds(line: string): number | null {
  const match = /\btime=\s*(-?)(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(line);
  if (!match) return null;
  if (match[1] === '-') return 0;
  return Number(match[2]) * 3600 + Number(match[3]) * 60 + Number(match[4]);
}

/** The segments a media playlist names, with their lengths, in order. */
export function playlistEntries(text: string): Array<{ uri: string; duration: number }> {
  const entries: Array<{ uri: string; duration: number }> = [];
  let duration: number | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('#EXTINF:')) {
      duration = Number.parseFloat(line.slice('#EXTINF:'.length));
      continue;
    }
    if (line === '' || line.startsWith('#')) continue;
    if (duration !== null && Number.isFinite(duration)) entries.push({ uri: line, duration });
    duration = null;
  }
  return entries;
}

/**
 * HLS's BANDWIDTH and AVERAGE-BANDWIDTH of a rung, as the stack's uploader measures a broadcast's: the peak over three
 * segments in a row, and the mean, never above the peak. A rung of fewer than three segments has the rung's own
 * bitrate as its peak.
 */
export function rungBandwidths(
  segments: ReadonlyArray<{ duration: number; bytes: number }>,
  fallbackBps: number,
): { bandwidth: number; avgBandwidth: number } {
  const measured = segments.filter((segment) => segment.duration > 0 && segment.bytes > 0);
  let peak = 0;
  for (let end = PEAK_WINDOW_SEGMENTS; end <= measured.length; end += 1) {
    const window = measured.slice(end - PEAK_WINDOW_SEGMENTS, end);
    const bytes = window.reduce((total, segment) => total + segment.bytes, 0);
    const seconds = window.reduce((total, segment) => total + segment.duration, 0);
    peak = Math.max(peak, (bytes * 8) / seconds);
  }
  const totalBytes = measured.reduce((total, segment) => total + segment.bytes, 0);
  const totalSeconds = measured.reduce((total, segment) => total + segment.duration, 0);
  const bandwidth = Math.round(peak || fallbackBps);
  const average = totalSeconds > 0 ? (totalBytes * 8) / totalSeconds : 0;
  return { bandwidth, avgBandwidth: Math.min(Math.round(average || fallbackBps), bandwidth) };
}

function filterGraph(cut: CutRun, plans: readonly RungPlan[]): string {
  const shared = [
    ...(cut.probe.video.interlaced ? ['bwdif=mode=send_frame'] : []),
    ...(cut.rate === null ? [] : [`fps=${cut.rate}`]),
    `split=${plans.length}${plans.map((_, index) => `[s${index}]`).join('')}`,
  ];
  const rungs = plans.map(
    (plan, index) => `[s${index}]scale=${plan.width}:${plan.height},setsar=1,format=yuv420p[v${index}]`,
  );
  return [`[0:V:0]${shared.join(',')}`, ...rungs].join(';');
}

function encodeArgs(cut: CutRun, rung: LadderRung): string[] {
  const frameRate = cut.rate ?? cut.probe.video.fps ?? cut.settings.maxFps;
  const interval = cut.keyframes
    ? gapFrames(cut.keyframes, cut.probe.duration)
    : Math.max(1, Math.ceil(frameRate * cut.settings.segmentSeconds - 1e-6));
  const forced = !cut.keyframes
    ? ['-force_key_frames', `expr:gte(t,n_forced*${cut.settings.segmentSeconds})`]
    : cut.keyframesFile
      ? ['-/force_key_frames', cut.keyframesFile]
      : ['-force_key_frames', keyframeList(cut.keyframes)];
  return [
    ...['-c:v', 'libx264', '-preset', RUNG_ENCODER.preset, '-profile:v', RUNG_ENCODER.profile],
    ...['-b:v', `${rung.kbps}k`, '-maxrate', `${rung.kbps}k`, '-bufsize', `${rung.kbps * RUNG_ENCODER.vbvSeconds}k`],
    ...['-g', String(interval), '-keyint_min', String(interval), '-sc_threshold', '0'],
    ...forced,
    ...(cut.rate === null ? ['-fps_mode', 'vfr'] : []),
  ];
}

/** An interval no gap between the keyframe instants reaches, at any frame rate a file plays at. */
function gapFrames(keyframes: readonly number[], duration: number): number {
  let longest = 0;
  let previous = 0;
  for (const point of [...keyframes, duration]) {
    longest = Math.max(longest, point - previous);
    previous = point;
  }
  return Math.ceil(longest * GAP_FRAME_RATE) + 1;
}

function soundArgs(probe: VideoProbe): string[] {
  if (!probe.audio) return [];
  const codec = soundCopies(probe.audio)
    ? ['-c:a', 'copy']
    : [
        ...['-c:a', 'aac', '-b:a', `${RUNG_ENCODER.audioKbps}k`],
        ...['-ar', String(RUNG_ENCODER.audioSampleRate), '-ac', String(RUNG_ENCODER.audioChannels)],
      ];
  return ['-map', '0:a:0', ...codec];
}

function hlsArgs(dir: string, name: string, segmentSeconds: number): string[] {
  return [
    ...['-max_muxing_queue_size', '1024', '-f', 'hls', '-hls_time', String(segmentSeconds)],
    ...['-hls_playlist_type', 'vod', '-hls_flags', 'independent_segments', '-hls_segment_type', 'mpegts'],
    ...['-start_number', '0', '-hls_segment_filename', path.join(dir, `${name}-%d.ts`)],
    path.join(dir, RUNG_PLAYLIST),
  ];
}

async function readRung(rung: LadderRung, plan: RungPlan, dir: string): Promise<SegmentedRung> {
  const playlist = path.join(dir, RUNG_PLAYLIST);
  const entries = playlistEntries(await readFile(playlist, 'utf8'));
  if (entries.length === 0) throw new Error(`ffmpeg cut no segment for ${rung.name}.`);
  const segments = await Promise.all(
    entries.map(async ({ uri, duration }) => {
      if (path.basename(uri) !== uri) throw new Error(`ffmpeg's playlist for ${rung.name} names ${uri}.`);
      const file = path.join(dir, uri);
      return { file, duration, bytes: (await stat(file)).size };
    }),
  );
  return {
    name: rung.name,
    width: plan.width,
    height: plan.height,
    copied: plan.by === 'copy',
    playlist,
    segments,
    duration: segments.reduce((total, segment) => total + segment.duration, 0),
    ...rungBandwidths(segments, rung.kbps * 1000),
  };
}

function checkSegmentCounts(rungs: readonly SegmentedRung[], expected: number): void {
  for (const rung of rungs) {
    if (!rung.copied && rung.segments.length !== expected) {
      throw new Error(`${rung.name} came out in ${rung.segments.length} segments, where the cuts make ${expected}.`);
    }
  }
}

function progressReader(duration: number, onProgress: SegmentOptions['onProgress']): (line: string) => void {
  return (line) => {
    if (!onProgress) return;
    const seconds = progressSeconds(line);
    if (seconds === null) return;
    onProgress({ seconds, fraction: duration > 0 ? Math.min(1, seconds / duration) : 0 });
  };
}

function evenSide(side: number): boolean {
  return Number.isInteger(side) && side > 0 && side % 2 === 0;
}

function formatSeconds(time: number): string {
  return String(Number(time.toFixed(6)));
}

/** ffmpeg, or the file system under it, ran out of room. ffmpeg's error carries the last lines it wrote. */
function isOutOfSpace(error: unknown): boolean {
  return (
    (error as NodeJS.ErrnoException | null)?.code === 'ENOSPC' ||
    /no space left on device/i.test(getErrorMessage(error))
  );
}

/**
 * What a failed run of ffprobe said, as `: <words>.`, or a full stop when it said nothing: the format it refused for
 * not being one an import opens, or else its final line, which is its verdict, without the file's path or the
 * `[demuxer @ 0x…]` it names its parts by.
 */
function saidAbout(error: unknown, file: string): string {
  const lines = error instanceof ToolError ? error.said : [getErrorMessage(error)];
  for (const line of lines) {
    const refused = /^\[(\w+) @ 0x[0-9a-f]+\] Format not on whitelist/i.exec(line);
    if (refused) return `: its format, ${refused[1]}, is not one an import opens.`;
  }
  const said = (lines.at(-1) ?? '')
    .replace(/^\[[^\]]* @ 0x[0-9a-f]+\]\s*/i, '')
    .split(`${file}: `)
    .join('')
    .split(file)
    .join('the file')
    .trim();
  if (said === '') return '.';
  return /[.!?]$/.test(said) ? `: ${said}` : `: ${said}.`;
}

/** A run of ffmpeg or ffprobe that failed. `said` is its last lines, progress left out. */
class ToolError extends Error {
  constructor(
    message: string,
    readonly said: readonly string[],
  ) {
    super(message);
    this.name = 'ToolError';
  }
}

interface RunOptions {
  signal?: AbortSignal;
  /** Each line written to stdout as it comes, for output too long to hold; stdout is then not kept. */
  onLine?: (line: string) => void;
  /** Each line written to stderr, ffmpeg's progress lines among them. */
  onStderrLine?: (line: string) => void;
}

/**
 * Runs a program to its end and answers what it wrote to stdout. A non-zero exit rejects with a ToolError carrying its
 * last lines; an abort stops it, SIGTERM and then SIGKILL after five seconds, and rejects as stopped.
 */
function run(command: string, args: readonly string[], options: RunOptions = {}): Promise<string> {
  const { signal, onLine, onStderrLine } = options;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ToolError(`${command} was stopped before it started`, []));
      return;
    }
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stdoutRest = '';
    let stderrRest = '';
    const said: string[] = [];
    let killTimer: NodeJS.Timeout | null = null;
    const onAbort = () => {
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), 5_000);
      killTimer.unref();
    };
    const stderrLine = (line: string) => {
      onStderrLine?.(line);
      const trimmed = line.trim();
      if (trimmed === '' || /^(?:frame|size)=|\bspeed=/.test(trimmed)) return;
      said.push(trimmed);
      if (said.length > SAID_LINES) said.shift();
    };
    const settle = () => {
      signal?.removeEventListener('abort', onAbort);
      if (killTimer) clearTimeout(killTimer);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (data: string) => {
      if (!onLine) {
        stdout += data;
        return;
      }
      const lines = (stdoutRest + data).split('\n');
      stdoutRest = lines.pop() ?? '';
      for (const line of lines) onLine(line);
    });
    child.stderr.on('data', (data: string) => {
      const lines = (stderrRest + data).split(/\r\n|\r|\n/);
      stderrRest = lines.pop() ?? '';
      for (const line of lines) stderrLine(line);
    });
    child.on('error', (error) => {
      settle();
      reject(error);
    });
    child.on('close', (code, signalName) => {
      settle();
      if (onLine && stdoutRest !== '') onLine(stdoutRest);
      if (stderrRest !== '') stderrLine(stderrRest);
      if (code === 0) {
        resolve(stdout);
        return;
      }
      const words = said.join(' ');
      const ending = code === null ? `signal ${signalName}` : `code ${code}`;
      reject(
        new ToolError(
          signal?.aborted ? `${command} was stopped` : `${command} exited with ${ending}${words ? `: ${words}` : ''}`,
          [...said],
        ),
      );
    });
  });
}
