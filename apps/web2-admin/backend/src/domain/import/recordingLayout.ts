import { createHash } from 'node:crypto';

/**
 * The layout of a recording the admin writes to Swarm itself, from an uploaded video: the same text the stack's
 * uploader leaves for a finished broadcast, so the viewer, stream-event-client and the export read both alike.
 *
 * - A quality's recording playlist: `ManifestManager.buildVODManifest` in
 *   `apps/hls-stream/packages/stream-uploader/src/libs`, for a broadcast's first session, with no gap and no seam.
 * - A quality's feed topic: `rungTopicFor` in the uploader's `src/utils/rungTopic.ts`.
 * - The master playlist: `buildMasterPlaylist` in `apps/hls-stream/packages/shared/src/masterPlaylist.ts`.
 *
 * The admin depends on no package of the stack, so the three are repeated here. `test/unit/importRecordingLayout.test.ts`
 * pins each against text the stack's own functions produced.
 */

/** One entry of a recording playlist: the segment's Swarm reference and the media it is said to last. */
export interface PlaylistEntry {
  reference: string;
  seconds: number;
}

/** A quality as the master names it. */
export interface MasterRendition {
  width: number;
  height: number;
  topic: string;
  /** Peak segment bitrate, bits a second: HLS's BANDWIDTH. */
  bandwidth: number;
  /** Mean bitrate, bits a second: HLS's AVERAGE-BANDWIDTH. */
  avgBandwidth: number;
}

/** The uploader's namespace for a quality's topic, a version-5 UUID of the stream's topic and the quality's name. */
const RUNG_TOPIC_NAMESPACE = '6f9e1b2c-7d04-4a18-9f3e-2c5b8a6d4e10';

/** The decimals an `#EXTINF` keeps: the uploader's `EXTINF_DECIMALS`. */
const EXTINF_DECIMALS = 6;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The feed topic of one quality of the stream whose topic is `group`, as the uploader derives it. */
export function rungTopicFor(group: string, rung: string): string {
  if (!UUID.test(group)) throw new Error(`a stream topic is a UUID, got "${group}"`);
  const digest = createHash('sha1')
    .update(Buffer.from(RUNG_TOPIC_NAMESPACE.replace(/-/g, ''), 'hex'))
    .update(Buffer.from(`${group}/${rung}`, 'utf-8'))
    .digest();
  const bytes = digest.subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** An `#EXTINF` line, as the uploader's `buildExtinf` writes it: up to six decimals, trailing zeros dropped. */
export function extinf(seconds: number): string {
  const fixed = seconds.toFixed(EXTINF_DECIMALS).replace(/\.?0+$/, '');
  return `#EXTINF:${fixed || '0'},`;
}

/**
 * A quality's recording playlist: every segment in order, numbered from 0, each dated from `anchorMs`, the one instant
 * every quality of the recording shares, plus the media in front of it rounded to the millisecond. The target duration
 * is the longest segment, rounded up. In a ladder the caller gives every quality the top quality's lengths, so segment
 * n has one length and one date in all of them.
 */
export function buildRecordingPlaylist(segments: readonly PlaylistEntry[], anchorMs: number): string {
  if (segments.length === 0) throw new Error('a recording playlist names at least one segment');
  if (!Number.isFinite(anchorMs)) throw new Error('a recording playlist is dated from an anchor');
  const target = Math.ceil(segments.reduce((longest, segment) => Math.max(longest, segment.seconds), 0));
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3', `#EXT-X-TARGETDURATION:${target}`, '#EXT-X-PLAYLIST-TYPE:VOD'];
  lines.push('#EXT-X-MEDIA-SEQUENCE:0', '');
  let at = anchorMs;
  for (const segment of segments) {
    lines.push(`#EXT-X-PROGRAM-DATE-TIME:${new Date(at).toISOString()}`, extinf(segment.seconds), segment.reference);
    at += Math.round(segment.seconds * 1000);
  }
  lines.push('#EXT-X-ENDLIST');
  return lines.join('\n') + '\n';
}

/** The master playlist of a recording with more than one quality: lowest first, each by its feed's `swarm://` URI. */
export function buildMasterPlaylist(owner: string, renditions: readonly MasterRendition[]): string {
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-INDEPENDENT-SEGMENTS'];
  for (const rendition of [...renditions].sort((a, b) => a.height - b.height)) {
    const attributes = [
      `BANDWIDTH=${Math.round(rendition.bandwidth)}`,
      `AVERAGE-BANDWIDTH=${Math.round(rendition.avgBandwidth)}`,
      `RESOLUTION=${rendition.width}x${rendition.height}`,
    ];
    lines.push(`#EXT-X-STREAM-INF:${attributes.join(',')}`, `swarm://${owner}/${rendition.topic}`);
  }
  return lines.join('\n') + '\n';
}

/** The media a playlist's entries last, summed. */
export function durationOf(segments: readonly PlaylistEntry[]): number {
  return segments.reduce((sum, segment) => sum + segment.seconds, 0);
}
