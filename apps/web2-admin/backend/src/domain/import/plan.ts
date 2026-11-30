import type { ImportQualityBy } from '@streaming-monorepo/web2-admin-common';

import type { LadderRung, VideoProbe } from './ImportMedia.js';

/**
 * How one rung of an import is made from a probed file: copied or re-encoded, at what picture size, at what frame
 * rate. Pure, so the plan an import saves at its check and the cut FfmpegImportMedia makes come from one decision.
 */

export interface RungPlan {
  by: ImportQualityBy;
  /** The picture the rung carries: the file's own for a copy, fitted inside the rung's box otherwise. */
  width: number;
  height: number;
  /**
   * Why a `source` rung is re-encoded, as a clause such as "its video is HEVC, not H.264". Null for a copy, and for
   * every other rung, which is always re-encoded.
   */
  reason: string | null;
}

export interface Size {
  width: number;
  height: number;
}

/** A frame rate up to this share above the cap is kept as it is: a phone's 30.2 is still 30. */
const RATE_SLACK = 1.05;
/** A division that would slow the rate below this share of the cap is not taken; the cap is used instead. */
const RATE_FLOOR = 0.75;

/**
 * A `source` rung is copied when the probe says the file can be cut as it is, and its picture and video bitrate sit
 * inside the rung's box and bitrate. Every other case is re-encoded, fitted inside the rung's box.
 */
export function planRung(probe: VideoProbe, rung: LadderRung): RungPlan {
  const picture = { width: probe.video.width, height: probe.video.height };
  if (!rung.source) return { by: 'transcode', ...fittedSize(picture, rung), reason: null };
  const reason = copyRefusal(probe, rung);
  if (reason === null) return { by: 'copy', ...picture, reason: null };
  return { by: 'transcode', ...fittedSize(picture, rung), reason };
}

function copyRefusal(probe: VideoProbe, rung: LadderRung): string | null {
  if (!probe.copy.possible) return probe.copy.reason ?? 'it cannot be cut as it is';
  const { width, height, bitrate } = probe.video;
  if (width > rung.width || height > rung.height) {
    return `its picture is ${width}×${height}, larger than ${rung.name}'s ${rung.width}×${rung.height}`;
  }
  if (bitrate === null) return 'its video bitrate is not known';
  if (bitrate > rung.kbps * 1000) {
    return `its video runs at ${Math.round(bitrate / 1000)} kbit/s, above the ${rung.kbps} of ${rung.name}`;
  }
  return null;
}

/**
 * The picture fitted inside the box at its own aspect ratio, never scaled up. Both sides are even, as H.264 needs:
 * the nearest even length to the fitted one, and never above the picture's own, so an odd side is rounded down.
 */
export function fittedSize(picture: Size, box: Size): Size {
  const scale = Math.min(box.width / picture.width, box.height / picture.height, 1);
  return {
    width: evenSide(picture.width * scale, picture.width),
    height: evenSide(picture.height * scale, picture.height),
  };
}

function evenSide(fitted: number, own: number): number {
  return Math.max(2, Math.min(Math.round(fitted / 2) * 2, Math.floor(own / 2) * 2));
}

/**
 * The frame rate a re-encoded rung runs at, or null to keep the file's own frames at the times it stamps them. A file
 * no faster than `maxFps` keeps its frames. A faster one is divided by the smallest whole number that brings it
 * there (60 → 30, 50 → 25, 59.94 → 29.97), or set to `maxFps` when that division would slow it below three quarters
 * of `maxFps`. A file that states no rate runs at `maxFps`.
 */
export function rungRate(fps: number | null, maxFps: number): number | null {
  if (fps === null) return maxFps;
  if (fps <= maxFps * RATE_SLACK) return null;
  const divided = fps / Math.ceil(fps / (maxFps * RATE_SLACK));
  return divided >= maxFps * RATE_FLOOR ? divided : maxFps;
}
