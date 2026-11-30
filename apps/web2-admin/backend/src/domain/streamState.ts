import type { StreamStatus } from '@streaming-monorepo/web2-admin-common';

import type { StreamRow } from '../types/index.js';

/** The two states the uploader can report; the rest are this backend's own. */
export type ReportedState = 'live' | 'vod';

/**
 * Where a reported state may be applied from.
 *
 * Reports are fire-and-forget: the uploader retries a failed one and never
 * stops the stream over it, so the same report can arrive twice and must be a
 * no-op the second time. Hence `live → live` and `vod → vod`.
 *
 * `published → vod` is not a mistake either. A broadcast that ends before its
 * `live` report ever got through (the admin API was restarting, the retries
 * ran out) still has a recording worth publishing, and refusing the `vod`
 * would leave the catalogue advertising a stream that is scheduled forever.
 *
 * `vod → live` is a broadcast going live again after it ended. Every feed of a
 * declared stream outlives the sessions written to it — the master on the
 * declared topic, each rung on a topic derived from that topic and the rung
 * name — so an encoder that reconnects continues those same feeds above the
 * previous head, with a discontinuity at the seam. Each new recording opens
 * with the one already at that feed's head, so the recording this row points at
 * carries every session of the broadcast with its seams marked, and the `live`
 * clears what the finished recording left on the row and on the ladder while
 * the next `vod` says where this one ended.
 *
 * What is refused: `draft` (never announced — the uploader is not even
 * supposed to resolve it) and `publishing` (a feed write is in flight; the
 * report would race it).
 */
const ALLOWED_FROM: Record<ReportedState, readonly StreamStatus[]> = {
  live: ['published', 'live', 'vod'],
  vod: ['published', 'live', 'vod'],
};

/**
 * The same for a test stream. It is never published, so its first report comes from `draft`: the `live` of its first
 * broadcast, or the `vod` of one that ended before its `live` got through. From there it moves as any stream does.
 */
const ALLOWED_FROM_TEST: Record<ReportedState, readonly StreamStatus[]> = {
  live: ['draft', 'live', 'vod'],
  vod: ['draft', 'live', 'vod'],
};

export function allowedFromFor(state: ReportedState, test = false): readonly StreamStatus[] {
  return (test ? ALLOWED_FROM_TEST : ALLOWED_FROM)[state];
}

export function isStateTransitionAllowed(from: StreamStatus, to: ReportedState, test = false): boolean {
  return allowedFromFor(to, test).includes(from);
}

/**
 * Whether a stream is open to its stage's uploader. The lookup of its ingest id, its state reports and its quality
 * reports all ask this one rule, so the three always agree: a stream the lookup answers is one whose reports are
 * taken. A stream is open while it is published, live or recorded. A test stream is open in every status it has, a
 * draft included, as long as it has a stage. An upload stream is open in none: no uploader is answered about it,
 * and none of its reports is taken.
 */
export function isOpenToUploader(
  stream: Pick<StreamRow, 'status' | 'test' | 'stage_id'> & Partial<Pick<StreamRow, 'upload'>>,
): boolean {
  // No stage broadcasts an upload stream: the admin writes its recording itself.
  if (stream.upload) return false;
  if (stream.test && stream.stage_id === null) return false;
  return isStateTransitionAllowed(stream.status, 'live', stream.test);
}

/** The statuses in which an encoder has already been told where to push. */
export function hasGoneLive(status: StreamStatus): boolean {
  return status === 'live' || status === 'vod';
}

/**
 * Where a publish that claims the row leaves it: `published`, or `vod` for a
 * draft that still holds a recording.
 */
export type PublishedStatus = Extract<StreamStatus, 'published' | 'vod'>;

/**
 * Whether the row holds a finished recording: the feed index of its final
 * manifest. An unpublish keeps it, so a draft can hold one too.
 */
function holdsRecording(stream: StreamRow): boolean {
  return stream.manifest_index !== null;
}

/**
 * A draft that still holds a recording goes back on the catalogue as that
 * recording, never as a stream that has not started.
 */
export function publishedStatusFor(stream: StreamRow): PublishedStatus {
  return holdsRecording(stream) ? 'vod' : 'published';
}

/**
 * Whether an edit would move the scheduled start of a stream that is already
 * running or already recorded. The time is a promise made to viewers on the
 * catalogue entry, and a stream that has started has kept or broken it
 * already; changing it afterwards only rewrites history.
 *
 * An edit that leaves the value alone is not a change — the console PUTs the
 * whole StreamInput back on every save, schedule included.
 *
 * A row with no stored time predates the rule that every stream has one. Such
 * a stream cannot be edited at all while its schedule is locked, because the
 * console will not submit an empty one; giving it a time for the first time
 * is filling a gap, not rewriting a promise, so it is allowed.
 */
export function isScheduleLocked(stream: StreamRow, scheduledStartTime: string | null): boolean {
  if (!hasGoneLive(stream.status)) return false;
  if (stream.scheduled_start_time === null) return false;
  return !sameInstant(stream.scheduled_start_time, scheduledStartTime);
}

function sameInstant(stored: Date | null, incoming: string | null): boolean {
  if (stored === null || incoming === null) return stored === null && incoming === null;
  const parsed = Date.parse(incoming);
  return !Number.isNaN(parsed) && parsed === stored.getTime();
}
