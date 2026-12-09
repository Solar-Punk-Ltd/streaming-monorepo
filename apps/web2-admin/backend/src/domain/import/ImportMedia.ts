/**
 * What an import asks of ffprobe and ffmpeg: read a received file, and cut it into the MPEG-TS segments a recording
 * is made of, one quality or several. `docs/architecture/vod-upload.md`, "Checking the file" and "Qualities", is the
 * design. The port mirrors the export's `Joiner`: an interface, and one implementation that runs the two tools.
 */

import type { QualityRung } from '@streaming-monorepo/contracts';

/** What ffprobe read from a file, with one pass over the video's packets for its keyframes and bitrate. */
export interface VideoProbe {
  /** ffprobe's `format_name`. */
  container: string;
  /** Seconds. */
  duration: number;
  /** Bytes. */
  size: number;
  /** Bits a second over the whole file, or null when the file states none. */
  bitrate: number | null;
  video: {
    codec: string;
    profile: string | null;
    pixelFormat: string | null;
    /** The picture as it is shown: the sample aspect ratio and the rotation applied. */
    width: number;
    height: number;
    /** Degrees. */
    rotation: number;
    /** The average frame rate. */
    fps: number | null;
    /** Bits a second, measured from the packets. */
    bitrate: number | null;
    interlaced: boolean;
    keyframes: {
      count: number;
      /** The longest segment a copy would make, in seconds: cut at the first keyframe at or after each segment length. */
      longestSegment: number;
    };
  };
  /** Null for a file with no sound. */
  audio: {
    codec: string;
    profile: string | null;
    sampleRate: number | null;
    channels: number | null;
    bitrate: number | null;
  } | null;
  /**
   * Whether the video and the sound can be cut into segments as they are: H.264 in 8-bit 4:2:0 in a profile browsers
   * play, progressive, with no rotation, AAC-LC sound of two channels at most or none, and no segment longer than
   * {@link SegmentSettings.segmentMaxSeconds}. `reason` says why not.
   */
  copy: { possible: boolean; reason: string | null };
}

/**
 * What the import does with a probed file:
 * - `copy`: its own quality is cut by copy;
 * - `transcode`: its own quality is re-encoded, for the reason in `sentence`;
 * - `refuse`: it is no video the admin can take, and the import pauses as `file` with `sentence`.
 */
export interface UploadVerdict {
  verdict: 'copy' | 'transcode' | 'refuse';
  sentence: string;
}

/** One rung to cut. `source` marks the file's own quality, the only one that can be copied. */
export interface LadderRung extends QualityRung {
  source?: true;
}

/** How the stack cuts and encodes, which the import follows so an uploaded video plays as a broadcast's does. */
export interface SegmentSettings {
  /** The segment length in seconds: a segment ends at the first keyframe at or after it. The stack's `HLS_FRAGMENT`. */
  segmentSeconds: number;
  /** The longest segment a copy may make, the stack's `HLS_SEGMENT_MAX`. */
  segmentMaxSeconds: number;
  /** The most frames a second a re-encoded quality has; a faster file is divided down to it. */
  maxFps: number;
  /** The threads ffmpeg takes, `IMPORT_FFMPEG_THREADS`; 0 leaves it to ffmpeg. */
  threads: number;
}

/** The values an import cuts with unless a host sets others: a stage's own defaults. */
export const IMPORT_SEGMENT_SETTINGS: SegmentSettings = {
  segmentSeconds: 2,
  segmentMaxSeconds: 2.5,
  maxFps: 30,
  threads: 0,
};

export interface SegmentOptions {
  signal?: AbortSignal;
  /** How far ffmpeg is through the file. */
  onProgress?: (progress: { seconds: number; fraction: number }) => void;
  /** The probe of this file, when the caller holds it already. */
  probe?: VideoProbe;
  /**
   * Where the segments are cut, in seconds of the file: the start of every segment after the first, as the file's
   * own quality was cut. A re-encoded rung then has a keyframe and a cut at each of these instants and nowhere else,
   * so it has the same number of segments as the file's own quality, each over the same stretch of the file. Absent,
   * a re-encoded rung is cut every {@link SegmentSettings.segmentSeconds}, and a copied one at the first keyframe at
   * or after each.
   */
  cuts?: readonly number[];
  settings?: Partial<SegmentSettings>;
}

/** One rung as it was cut. */
export interface SegmentedRung {
  name: string;
  width: number;
  height: number;
  /** Whether it was cut by copy. */
  copied: boolean;
  /** The media playlist ffmpeg wrote beside the segments, on the disk. */
  playlist: string;
  /** In order, with no hole: an uploaded video has no gap entries and no seams. */
  segments: { file: string; duration: number; bytes: number }[];
  /** Seconds. */
  duration: number;
  /** The peak bitrate over three segments and the mean, in bits a second: HLS's BANDWIDTH and AVERAGE-BANDWIDTH. */
  bandwidth: number;
  avgBandwidth: number;
}

export interface SegmentResult {
  rungs: SegmentedRung[];
}

/** ffmpeg, or the file system under it, ran out of room: the import pauses as `disk`. */
export class MediaDiskFullError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MediaDiskFullError';
  }
}

/**
 * `probe` and `segment` run their tool with `-protocol_whitelist file` and open a video container alone (MP4 and MOV,
 * Matroska and WebM, AVI, MPEG-TS, FLV, MPEG-PS, ASF, Ogg), so an uploaded playlist or list of files that poses as a
 * video makes neither tool fetch an address or read another file on the server. Such a file is one `probe` cannot
 * read.
 */
export interface ImportMedia {
  /** Why the server can probe or cut no file, as the sentence a refusal shows, or null: ffmpeg, ffprobe and libx264 are there. */
  check(): Promise<string | null>;
  /** Reads the file. Throws, with ffprobe's finding, for a file it cannot read at all: the import pauses as `file`. */
  probe(file: string, signal?: AbortSignal): Promise<VideoProbe>;
  /**
   * Cuts the rungs given into `outDir/<rung>/`, decoding the file once. The import hands it one rung at a time, so
   * the buffer holds one quality's segments: the file's own quality first, then each lower rung with
   * {@link SegmentOptions.cuts} set to the starts of the first one's segments, so every quality of one file has the
   * same segments. A re-encoded rung is fitted inside its box at the file's aspect ratio, and never scaled up. An abort stops ffmpeg and removes the rung folders the call made. Throws {@link MediaDiskFullError}
   * when the disk ran out, and any other error with ffmpeg's last lines.
   */
  segment(
    file: string,
    ladder: readonly LadderRung[],
    outDir: string,
    options?: SegmentOptions,
  ): Promise<SegmentResult>;
}
