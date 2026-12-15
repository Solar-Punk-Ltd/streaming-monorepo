import {
  replacedSessionFinalized,
  rungAnnounced,
  segmentDurationUnread,
  streamStopped,
} from '@swarm-hls-stream/shared';
import crypto from 'crypto';

import {
  AdminSession,
  ANONYMOUS_CLAIMANT,
  BroadcastAnchor,
  BroadcastEpoch,
  HealthSignals,
  LadderMembership,
  LowChequebook,
  MEDIA_TYPE_VIDEO,
  MediaType,
  PRESSURE_HIGH,
  PRESSURE_LOW,
  PRESSURE_MEDIUM,
  PublisherGopStream,
  QueuePressure,
  RECOVERY_ENTRY_MISSING,
  RECOVERY_ENTRY_UNREADABLE,
  REJECT_DRAINING,
  REJECT_QUEUE_FULL,
  REJECT_UNKNOWN_STREAM,
  REJECT_UNUSABLE_DURATION,
  SegmentEntry,
  SegmentResult,
  StartGateWarning,
  STOP_FAILURE_DRAIN_TIMEOUT,
  STOP_FAILURE_FINALIZE_FAILED,
  STREAM_LIFECYCLE_DRAINING,
  STREAM_LIFECYCLE_FAILED,
  STREAM_LIFECYCLE_FINALIZED,
  STREAM_LIFECYCLE_LIVE,
  STREAM_LIFECYCLE_UNKNOWN,
  StreamClaimant,
  StreamState,
  StreamStatusReport,
} from '../types.js';
import { getErrorMessage } from '../utils/common.js';
import { rungTopicFor } from '../utils/rungTopic.js';
import { isUsableDuration, measureSegmentDuration, SegmentDurationReading } from '../utils/segmentDuration.js';

import { AbrLadder } from './AbrLadder.js';
import { AdminApiClient } from './AdminApiClient.js';
import { AdminStreamGoneError } from './AdminStreamGoneError.js';
import { BeePublisherPool, PublisherRoute } from './BeePublisherPool.js';
import {
  agreedResumePoint,
  BroadcastDating,
  LadderPosition,
  maxResumeRaise,
  RAISE_REFUSED,
  reanchorDecision,
  RESUMED_ABOVE_THE_RETURN,
  sharedResumePoint,
  withEpoch,
} from './broadcastDating.js';
import { Clock, systemClock, Timer } from './Clock.js';
import { DrainTimeoutError } from './DrainTimeoutError.js';
import { ErrorHandler } from './ErrorHandler.js';
import {
  FRAGMENT_MISMATCH,
  FRAGMENT_PUBLISHER_GOP,
  FRAGMENT_UNDECIDED,
  fragmentLengthNotice,
  fragmentMismatchReport,
  FragmentStage,
  FragmentWatch,
  UNWATCHED_FRAGMENT,
  watchFragment,
} from './fragmentAgreement.js';
import { LadderGroupStore, RememberedLadder } from './LadderGroupStore.js';
import { LadderMarkerSink } from './LadderMarkerWriter.js';
import { LadderRegistry } from './LadderRegistry.js';
import { Logger } from './Logger.js';
import { RecentSegmentIndexes } from './RecentSegmentIndexes.js';
import { RecoveryStore } from './RecoveryStore.js';
import { MetricsSnapshot, ServiceMetrics } from './ServiceMetrics.js';
import { StreamCatalog } from './StreamCatalog.js';
import { StreamUploader } from './StreamUploader.js';

/**
 * How much media a broadcast may withhold while waiting for its first video frame, before it is
 * handed back and published as it arrives.
 *
 * Longer than the eight seconds the one measured case took, and short enough that a stream whose
 * publisher will never send a frame is on the air within one HLS window rather than never. See
 * `withholdOpeningSegment`.
 */
const WITHHOLD_OPENING_CEILING_SECONDS = 10;

const DRAIN_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Where a replacement session's playlist starts numbering again. A later broadcast on the same stream
 * does not start here: each rung continues above what its feed already holds. The lower rungs often
 * end a broadcast one short segment after the higher ones, so a later broadcast's rungs can open one or
 * two numbers apart.
 */
const FIRST_BROADCAST_SEQUENCE = 0;

/**
 * How long after its return's first placement, in fragments, a rung that announced and dropped before
 * its first segment may still rejoin that return. One fragment: a flap inside it is the same moment as
 * its siblings' first segment, and anything later is media from another moment. See
 * `StreamOrchestrator.backInTimeToRejoin`.
 */
const REJOIN_WITHIN_FRAGMENTS = 1;

/**
 * How long a settled stop stays readable through `getStreamStatus`. Comfortably longer than
 * `DRAIN_TIMEOUT_MS`, so a caller polling a stop that ran to its own deadline still finds the verdict
 * waiting, and short enough that the map is bounded by the poll window rather than by uptime.
 */
const DEFAULT_STOP_OUTCOME_TTL_MS = 15 * 60 * 1000;

export interface StreamOrchestratorConfig {
  streamKey: string;
  maxQueueSize: number;
  recoveryTimeout: number;
  /** How long a live stream may receive nothing before it is reaped as an orphan. */
  orphanReapMs: number;
  segmentStallMs: number;
  /** How long a ladder source may wait for its first rung. See {@link StreamOrchestrator.awaitFirstRung}. */
  firstRungDeadlineMs: number;
  /**
   * Nominal seconds of media per fragment, from `HLS_FRAGMENT`, which is the grid every segment's
   * `#EXT-X-PROGRAM-DATE-TIME` reads its media against. See {@link BroadcastAnchor}.
   */
  fragmentSeconds: number;
  /** How many further segments an index stays remembered for, so a duplicate inside that is refused. */
  segmentDedupWindow: number;
  /** Defaults to the real clock. Injected so tests can step time rather than wait for it. */
  clock?: Clock;
  /**
   * Epoch milliseconds now, for the one reading that is a DATE: a broadcast's anchor. Defaults to
   * `Date.now`. Injected so a test can pin it.
   *
   * ⛔ Never `clock.now()` for this. That clock is `performance.now()`, milliseconds since the
   * process started, chosen so ages cannot go negative under an NTP step. Minted from it, the first
   * stage broadcast of 2026-09-03 stamped every segment `1970-01-01T00:00:51Z`, fifty-two seconds
   * being how long the uploader had been up. A stamp is read by viewers as a date, so it is the one
   * reading here that must come from the wall clock.
   */
  wallClock?: () => number;
  /**
   * How long a settled stop stays readable through `getStreamStatus`. Injectable only so the expiry
   * can be driven at all: at its default the record outlives any test worth writing.
   */
  stopOutcomeTtlMs?: number;
  /** Erasure-coding parity for segment uploads, passed through to each stream's uploader. */
  segmentRedundancy: number;
  /** The ABR ladder, when one is configured. Absent means single-rendition. */
  ladder?: AbrLadder;
  /**
   * Where each source's ladder group is kept so a restart can find it again. Absent, the group lives
   * in memory only and a crash costs the broadcast its identity. See {@link LadderGroupStore}.
   */
  ladderGroupStore?: LadderGroupStore;
  /**
   * The admin service, when `ADMIN_API_URL` is set. Its presence is what puts this orchestrator in
   * admin mode: a stream must then arrive with the declaration an engine resolved for it, and each
   * uploader reports state to the admin instead of writing the Swarm stream catalog.
   */
  adminApi?: AdminApiClient;
  /**
   * Where a ladder rung's rendition record goes. Absent is the stream catalog this orchestrator was
   * built with, which is the standalone deployment. See {@link LadderRegistry}.
   */
  ladderRegistry?: LadderRegistry;
  /**
   * Where each rung's newest published index is reported, and the end of each ladder, so its time
   * markers follow it. Absent writes no markers. See `LadderMarkerWriter`.
   */
  ladderMarkers?: LadderMarkerSink;
  /**
   * The process-lifetime counters `/metrics` serves. Supplied when something outside the orchestrator
   * counts into them too, as the marker writer does. Absent, the orchestrator keeps its own.
   */
  metrics?: ServiceMetrics;
}

/**
 * A settled stop, kept until its window elapses.
 *
 * `recordedAt` and the report's own `settledAt` measure the same moment on different clocks, and both
 * are needed. `settledAt` is a wall-clock epoch because the caller reads it as a date. `recordedAt`
 * is the injected monotonic reading, because it is only ever used to compute an age, and an age taken
 * from a wall clock is wrong by however far that clock is adjusted.
 */
/** How an engine asks for an announce to be admitted. */
interface StartStreamOptions {
  /**
   * Admit a returning publisher now, and hold back its resume until {@link StreamOrchestrator.resumeDeferredReturn}.
   * For an engine that heard the new connection before the old one has finished delivering. Only a
   * live session resuming is held back: a new, replaced or recovered session starts as it would anyway.
   */
  deferResume?: boolean;
}

/** A return of a broadcast's encoder as it is held in memory. See `ReturnInProgress` for the persisted shape. */
interface ActiveReturn {
  token: string;
  resumedRungs: Set<string>;
  /**
   * The rungs that have placed a segment of this return. Only such a rung announcing again is coming
   * back from something else. See {@link StreamOrchestrator.tokenForThisReturn}.
   */
  placedRungs: Set<string>;
  /** The monotonic reading the return started at, held in memory only. */
  startedAt?: number;
  /** The monotonic reading the first rung of the return placed a segment at, held in memory only. */
  firstPlacedAt?: number;
  /**
   * The monotonic reading of the newest media any rung of the return delivered before it went away,
   * held in memory only. A rung outside the return that delivered after it kept publishing through it.
   * See {@link StreamOrchestrator.keptPublishingThrough}.
   */
  awayFrom?: number;
  /** The rungs that came back through `resumeHeldRungs`, which resume at their own count. */
  heldRungs: Set<string>;
  /**
   * The rungs that were away when the return started, which are the only ones that may join it.
   * Undefined on a return written down before this was kept, which any rung may join.
   */
  awaitedRungs?: Set<string>;
  /** Set once a rung that is already back, or never left, goes away again, which starts the next return. */
  closed?: boolean;
  /** The published sequence its rungs resume at, once agreed. See {@link StreamOrchestrator.resumePointOf}. */
  resumeAt?: number;
}

interface RetainedStopOutcome {
  report: StreamStatusReport;
  recordedAt: number;
}

/** One rung's routing plus what bee answered on its batch. See {@link StreamOrchestrator.refusedPublishers}. */
interface RefusedPublisher extends PublisherRoute {
  /** Every distinct status bee answered with on this publisher, in the order they were first seen. */
  readonly statuses: readonly number[];
  /** Epoch milliseconds of the first refusal, so the reading can be dated against the uploader's log. */
  readonly firstRefusedAt: number;
}

/** How a claimant is named in a log line, so an announce that named nobody does not read as `null`. */
function describeClaimant(claimant: StreamClaimant): string {
  return claimant.address ?? 'an unnamed publisher';
}

/** The same for the session being protected, which may be one nothing ever recorded. See `reasonToRefuseTakeover`. */
function describeIncumbent(incumbent: StreamClaimant | undefined): string {
  if (incumbent === undefined) {
    return 'a session this process recovered, whose publisher it cannot name,';
  }
  return incumbent.address ?? 'a session that named no publisher';
}

/**
 * Whether a parsed recovery entry holds enough to rebuild the broadcast it claims to be.
 *
 * `RecoveryStore.read` reaches its result through `JSON.parse(data) as StreamState`, and that cast is a
 * claim about the bytes rather than a check on them, so anything shaped like an object arrives here
 * typed as if it were sound. Only `segments` is checked because only `segments` is dereferenced on the
 * rebuild path without a guard, twice: `ManifestManager.restoreState` spreads it, and `recoverStream`
 * iterates it to seed the duplicate filter. Both throw on `undefined`, and both throw far enough from
 * here that the entry looks merely unlucky rather than unusable.
 *
 * ⚠️ Deliberately not a full schema. A validator wider than the code it protects starts rejecting
 * entries that would have recovered, and quarantine is the one outcome an operator has to repair by
 * hand. Widen this when the rebuild path dereferences something new, and not before.
 */
function isRebuildableStreamState(state: StreamState): boolean {
  return Array.isArray(state.segments);
}

/**
 * The engine index of the newest segment a recovery entry holds, or null for an entry holding none.
 *
 * ⛔ Newest by playlist **sequence** rather than by index, because those two disagree exactly where
 * it matters. An engine whose counter restarted before the crash leaves the entry holding a low
 * index for its most recent media, and reading the highest index as the newest would then infer a
 * loss the width of the whole pre-restart broadcast on the first segment after the recovery.
 *
 * `sequence ?? index` is the same ordering `ManifestManager` sorts these entries by, so this asks
 * the array the question it is already arranged to answer. The field is optional on the persisted
 * shape, and on an entry written before the two numbers were separated the index IS the order.
 */
function newestRestoredIndex(segments: readonly SegmentEntry[]): number | null {
  let newestIndex: number | null = null;
  let newestOrder = -Infinity;

  for (const segment of segments) {
    const order = segment.sequence ?? segment.index;
    if (order > newestOrder) {
      newestOrder = order;
      newestIndex = segment.index;
    }
  }
  return newestIndex;
}

/** Why an announce may not take a live stream id. Each spelling states only what its own branch established. */
type TakeoverRefusal = 'proven-incumbent' | 'still-publishing';

/**
 * The two refusals read very differently to whoever is holding the logs, which is why the wording is
 * chosen by the branch rather than written once beside the return. A single line crediting every
 * refusal to the stall window sent an operator looking for a publisher that had stopped feeding, when
 * the answer was that the id has an owner who proved it and going quiet will never free it.
 */
const TAKEOVER_REFUSALS: Record<TakeoverRefusal, (incumbent: string) => string> = {
  'proven-incumbent': (incumbent) =>
    `${incumbent} holds it with a proven publish key, so no amount of waiting will free it`,
  'still-publishing': (incumbent) =>
    `${incumbent} is publishing on it and something has fed it within the stall window`,
};

export class StreamOrchestrator {
  private activeStreams = new Map<string, StreamUploader>();
  /**
   * The drain running for a stream id, with the session it is draining. The uploader is what makes the
   * entry answerable: a reconnect registers a replacement under the same id while the outgoing drain is
   * still running, and a drain of the predecessor is not a stop of the successor. `undefined` for a
   * stop of a stream nothing had registered.
   */
  private drainPromises = new Map<string, { uploader: StreamUploader | undefined; promise: Promise<void> }>();
  private processedSegments = new Map<string, RecentSegmentIndexes>();
  /**
   * Per stream, the last engine index accounted for in arrival order: one this stream took, or one a
   * reported loss covered. What the next arrival is measured against, so a skip in the engine's own
   * numbering is reported and published as gap entries instead of passing unnoticed. See
   * {@link accountForTakenSegment}.
   *
   * Absent means nothing has been accounted for yet, and the first arrival then infers nothing: a
   * broadcast opens at whatever number a warm engine's counter is on, so there is no gap to measure.
   */
  private lastAccountedIndex = new Map<string, number>();
  private recoveryTimers = new Map<string, Timer>();
  /**
   * One watchdog per live stream, which finalizes it if its engine goes silent and stays silent.
   *
   * Kept separate from `recoveryTimers` rather than merged with them, even though both end in
   * `stopStream`, because they answer for different populations and must not both hold one stream:
   * a recovered stream is waiting for an engine that has never spoken to this process, and these
   * watch one that has. A stream moves from the first to the second exactly where its recovery timer
   * is cancelled.
   */
  private stallReapers = new Map<string, Timer>();
  /** Streams already reported as having unreadable segment durations, so the warning fires once each. */
  private unreadDurationReported = new Set<string>();
  /**
   * Per stream, what its opening segments measured and what that says about the stage.
   *
   * An entry appears on the first segment this could measure and settles on a verdict eight
   * readings later. The verdict is what `/health` reads, and it is latched for the life of the
   * stream rather than aged out: nothing an already-running broadcast can do makes the dates it has
   * published correct again. See {@link noteFragmentLength}.
   */
  private fragmentWatches = new Map<string, FragmentWatch>();
  /**
   * Video streams still waiting for their first frame, with how much media has been withheld so far.
   *
   * An entry means no segment carrying video has reached this stream yet, so nothing it is handed may
   * be named in a manifest: **a player fixes its codec set from the first fragment it parses and never
   * revises it**, and one built from an audio-only fragment refuses every video sample for the rest
   * of the broadcast, non-fatally and silently.
   *
   * Keyed by stream rather than latched per process, because the answer is about one broadcast's
   * opening. Absent means the gate is off, which covers three cases deliberately: an audio stream,
   * where every segment carries no video and withholding would publish nothing at all; a stream
   * resumed from a manifest that already names segments, where a player has long since decided; and
   * a stream that has produced video, where withholding costs media and fixes nothing.
   */
  private withheldOpeningSeconds = new Map<string, number>();
  /**
   * Per stream, the monotonic reading at which it last showed progress. Monotonic rather than wall
   * clock so a backwards NTP step cannot make an age negative and hide a stall. Registration counts
   * as progress, so a stream that announces and then sends nothing is measured from its announcement.
   */
  private streamActivityAt = new Map<string, number>();
  /**
   * Per stream, who announced the session currently holding it, so a later announce can be compared
   * against the incumbent.
   *
   * An entry means a live session. **Its absence does not mean the id is free**, which is what the
   * guard used to read it as: `recoverStream` registers a live stream and writes no claimant, and
   * both engines resume such a stream by delivering segments rather than by announcing, so nothing
   * ever fills it in. Absent means the owner is unknown. See `reasonToRefuseTakeover`.
   */
  private streamClaimants = new Map<string, StreamClaimant>();
  /**
   * Per stream, the monotonic reading at which a segment last *arrived*, whatever verdict it got.
   *
   * Distinct from `streamActivityAt`, which records a segment accepted for upload and is what
   * `/health` reports on. This one answers "is a publisher still there", which stays true through a
   * full queue and through a window of duplicates, and the takeover guard needs that question rather
   * than the other. See `hasStalled`.
   */
  private streamIngestAt = new Map<string, number>();
  /** Per stream, the monotonic reading of the most recent segment the engine could not deliver. */
  private segmentLossAt = new Map<string, number>();
  /**
   * Per stream, the monotonic reading of the most recent segment handed to its uploader. Unlike
   * {@link streamIngestAt}, only media that is going to be published moves it, which is what a sibling
   * asks when it needs to know whether this rung went on publishing. See {@link keptPublishingThrough}.
   */
  private segmentTakenAt = new Map<string, number>();
  /**
   * Per stream, when each of its most recent engine indexes was handed to its uploader, so a segment
   * placed after a backlog is matched against its siblings by its own hand-over rather than by the
   * newest. Bounded by the uploader queue's own limit. See {@link siblingCountsOf}.
   */
  private segmentHandedAt = new Map<string, Map<number, number>>();
  /**
   * Per rung session spawned while siblings of it were publishing, the engine index of its first
   * segment and the published sequence that segment is the same media as, or null until that segment is
   * handed over. See {@link rejoinSequenceOf}.
   *
   * ⛔ Decided at the spawn whether a session is rejoining at all, because a ladder opening has its rungs
   * announcing a moment apart and none of them has media yet, while a rung back in the middle of a
   * broadcast finds siblings that have been publishing for as long as it was away.
   */
  private rejoinPoints = new Map<string, { index: number; sequence: number } | null>();
  /**
   * Per ladder source, the rungs that have had a session in its current broadcast, kept until the
   * ladder is released. See {@link rejoinsItsLadder}.
   */
  private rungsOfTheBroadcast = new Map<string, Set<string>>();
  /**
   * Per stream, the monotonic reading at which its encoder disconnected and did not come back.
   *
   * An entry means a live session whose publisher has gone but whose broadcast is deliberately still
   * open: see {@link noteDisconnect}. It is cleared by the next accepted segment and by the session
   * being retired. It never decides when a broadcast ends, because the window belongs to the stall
   * reaper, which measures media rather than webhooks. It reports the disconnect through
   * {@link HealthSignals.disconnectedStreams}, it keeps the stream out of the stall measure,
   * {@link getMsSinceStreamActivity}, while it waits, and it tells {@link resumeHeldRungs} which rungs
   * SRS cut rather than held, so those are left to their own return.
   */
  private streamDisconnectedAt = new Map<string, number>();
  /**
   * Per stream, the monotonic instant until which the reaper holds off because the encoder has just
   * come back and its first segment is still on its way.
   *
   * ⛔⛔ **Without it a resume that lands near the end of the window is reaped seconds later and the
   * broadcaster becomes a zombie.** The reaper measures from the last media, so an `on_publish`
   * accepted at 57 seconds into a 60 second window is followed three seconds later by a reap: the
   * recording is sealed, `retireSession` frees the id, and the first returning segment — SRS needs a
   * second or two to cut one — and every segment after it is refused as an unknown stream. SRS does
   * not announce again for a publish session it already holds, so the encoder goes on sending into
   * nothing until somebody restarts it by hand. On a ladder the slowest rung is the one this happens
   * to, and it is then missing from the master for the rest of the broadcast.
   *
   * ⛔ **Bounded at one grace past the window's deadline, which is what keeps it from being a way to
   * hold a dead broadcast open.** See {@link resumeLiveSession}: however many times an encoder
   * announces without delivering, the broadcast still ends at {@link windowStartOf} plus
   * `orphanReapMs` plus `segmentStallMs`. Cleared by the first accepted segment, which is the event
   * it is waiting for, and by the session retiring.
   */
  private resumeGraceUntil = new Map<string, number>();
  /**
   * Per stream, the monotonic reading of the first return of its encoder since its last media, which
   * starts a reconnect window of its own. See {@link windowStartOf}.
   *
   * ⛔ **Only the first return after the last media counts.** A later one finds a return newer than
   * the last media already here and leaves it, so an encoder reconnecting every few seconds and never
   * sending a frame moves the deadline once, by at most one window.
   */
  private streamReturnedAt = new Map<string, number>();
  /**
   * Per stream, the publisher admitted to resume this live session whose resume waits for the
   * engine's word. See {@link resumeDeferredReturn}.
   */
  private deferredReturns = new Map<string, StreamClaimant>();
  /**
   * Per broadcast, the return its rungs are currently coming back from, and which of them have said
   * so. Keyed by {@link datingKeyOf}, so a lone rendition is a ladder of one.
   *
   * ⛔⛔ **This is how four webhooks are known to be one event, and nothing about the numbering can
   * say it.** A whole-encoder outage stops SRS's transcoders, so each rung announces its return
   * separately, seconds apart, and the rungs of one ladder have to resume at one sequence and date the
   * media they come back with identically, or a level switch lands somewhere else. The name is what
   * gives them both: the first rung of a return to place a segment fixes the sequence for all of them,
   * and each later rung finds it on the epoch minted under the same name. See {@link resumePointOf}.
   * Two sequence-shaped rules were tried for recognising the return and both failed, because the
   * rungs had stopped at different counts and a rung's own next return resumes higher, so no
   * arithmetic separated a sibling from a later return. The orchestrator is the only layer that sees
   * the returns as they arrive, so it is the one that can name them. See {@link tokenForThisReturn}
   * and {@link BroadcastEpoch.returnToken}.
   */
  private returnsInProgress = new Map<string, ActiveReturn>();
  /** What became of each recently stopped stream, so a caller answered 202 can find out. */
  private stopOutcomes = new Map<string, RetainedStopOutcome>();
  /** Actual pending writes for topics shared across sessions, independently of bounded stop reports. */
  private sharedFeedWrites = new Map<string, Promise<void>>();
  /** Which stable topic an uploader writes, absent for a per-session standalone topic. */
  private sharedFeedTopics = new WeakMap<StreamUploader, string>();
  /** Uploaders whose inherited and own write completion is already registered. */
  private trackedSharedFeedDrains = new WeakSet<StreamUploader>();
  /** Totals that outlive the streams they describe, which is what `/health` structurally cannot do. */
  private readonly metrics: ServiceMetrics;
  /** Ladder id per base stream, so the four rungs of one source share a catalog entry. */
  private ladderGroups = new Map<string, RememberedLadder>();
  /**
   * What dates each broadcast's playlists, keyed by {@link datingKeyOf}: one entry per broadcast and
   * never one per rung.
   *
   * This is what makes a restart's re-anchoring the ladder's rather than each rung's. Every rung
   * reads and writes the one entry, so whichever of them crosses the restart first mints the line
   * and the rest land on it. See {@link reanchorBroadcast}.
   */
  private broadcastAnchors = new Map<string, BroadcastAnchor>();
  private streamBases = new Map<string, string>();
  /** Per ladder source, the deadline its first rung is still due by. See {@link awaitFirstRung}. */
  private firstRungDeadlines = new Map<string, Timer>();
  /** Ladder sources whose deadline passed with no rung, for {@link HealthSignals.ladderNotStartedStreams}. */
  private ladderNotStarted = new Set<string>();
  private logger = Logger.getInstance();
  private errorHandler = ErrorHandler.getInstance();

  constructor(
    private publishers: BeePublisherPool,
    private streamCatalog: StreamCatalog,
    private recoveryStore: RecoveryStore,
    private config: StreamOrchestratorConfig,
  ) {
    this.clock = config.clock ?? systemClock;
    this.wallClock = config.wallClock ?? Date.now;
    this.stopOutcomeTtlMs = config.stopOutcomeTtlMs ?? DEFAULT_STOP_OUTCOME_TTL_MS;
    this.metrics = config.metrics ?? new ServiceMetrics();
  }

  private readonly clock: Clock;
  private readonly wallClock: () => number;
  private readonly stopOutcomeTtlMs: number;

  /**
   * @param claimant who is announcing, so a takeover of a live id can be judged. Defaults to naming
   * nobody, which fails open: an engine that does not pass one loses the address-based takeover protection rather than
   * refusing its broadcasters.
   * @param admin the declaration this ingest session resolved to, in admin mode. Required there and
   * meaningless without it — see the refusal at the top of the body.
   * @param options see {@link StartStreamOptions}.
   */
  public startStream(
    streamId: string,
    mediatype: MediaType,
    claimant: StreamClaimant = ANONYMOUS_CLAIMANT,
    admin?: AdminSession,
    options: StartStreamOptions = {},
  ): boolean {
    // ⛔ In admin mode there is no such thing as a stream nobody declared. The engines always resolve
    // one before they announce, so the caller this refuses is the generic `POST /stream/start`, which
    // has no way to: it would mint a random topic and publish a broadcast the admin never learns
    // about, and — because the uploader writes no catalog entry in admin mode — one that no viewer
    // could find either. The route answers 409 and points at this log line.
    if (this.config.adminApi && !admin) {
      this.logger.warn(
        `[StreamOrchestrator] Refused an announce for ${streamId}: this service is in admin mode, so a stream ` +
          'has to be declared through the admin API before anything may publish to it',
      );
      return false;
    }

    const recoveryTimer = this.recoveryTimers.get(streamId);
    if (recoveryTimer) {
      recoveryTimer.cancel();
      this.recoveryTimers.delete(streamId);
      // The re-announce is itself progress. Without this the stream rejoins the stall signal carrying
      // the age it accumulated while waiting, and a successful resume reports degraded until the first
      // segment lands.
      this.streamActivityAt.set(streamId, this.clock.now());
      // Not judged, and it cannot be: a recovered stream is one this process restored after its own
      // restart, so whoever announced the broadcast originally was never recorded here and there is
      // nothing to compare against. What this does is make the session that resumed it the incumbent,
      // so the announce after this one is judged against a real address instead of against the
      // unknown-owner rule in `reasonToRefuseTakeover`. Reaching here at all is the uncommon case: an engine
      // that resumed the stream with segments never calls this method again.
      this.streamClaimants.set(streamId, claimant);
      // ⛔ Reaching here at all proves the engine opened a NEW publish session, so what the recovered
      // session left in these two is a fact about a counter that no longer exists. Every caller of
      // this method is a fresh publish (SRS's on_publish, OME's opening admission, `POST
      // /stream/start`), and a session that stayed open across our crash resumes through
      // `handleSegment` instead and never arrives here. Both shipped engines restart their segment
      // counter per session, and a whole-stack restart restarts SRS itself, so the arrivals after
      // this open at zero.
      //
      // Kept, the filter answered every one of those first indexes `{ accepted: true }` without
      // uploading anything, so the engine never retried, and `lastAccountedIndex` sitting above the
      // new counter meant no gap was inferred either. The new session's opening was simply gone.
      // `ManifestManager.placeInBroadcast` re-anchors a restarted counter forwards, so those
      // segments publish at fresh sequences rather than colliding with what the recovered manifest
      // already names.
      //
      // The accounting entry is deleted rather than reset, for the reason `recoverStream` gives for
      // seeding nothing from an entry that holds nothing: there is no index to measure the new
      // counter against, so the first arrival must infer no gap at all.
      this.restartSegmentAccounting(streamId);
      // ⛔ The seam and the re-anchored dating are owed here for the same reason they are owed on any
      // other return, and are armed rather than inferred for the same reason too. An announce against
      // a recovered stream means the encoder's publish session was replaced, so the media on either
      // side of the gap is not continuous and its clock restarted while ours did not. The counter is
      // no evidence: where only the uploader was killed, SRS's own muxer outlives it for
      // `hls_dispose x 1.1` and the index carries straight on, leaving the restart detection in
      // `ManifestManager.placeInBroadcast` nothing at all to find.
      this.activeStreams.get(streamId)?.resumeAfterReconnect(this.tokenForThisReturn(streamId));
      // The recovery timer that was watching this stream has just been cancelled, so from here it is
      // an ordinary live stream and needs the ordinary watchdog. `handleSegment` arms it on the other
      // route out of recovery, which is the one both shipped engines take.
      this.armStallReaper(streamId);
      this.logger.info(`[StreamOrchestrator] Resumed recovering stream: ${streamId}`);
      return true;
    }

    const stale = this.activeStreams.get(streamId);
    if (stale) {
      const refusal = this.reasonToRefuseTakeover(streamId, claimant);
      if (refusal) {
        this.metrics.recordTakeoverRefused();
        this.logger.warn(
          `[StreamOrchestrator] Refused an announce for ${streamId} from ${describeClaimant(claimant)}: ` +
            TAKEOVER_REFUSALS[refusal](describeIncumbent(this.streamClaimants.get(streamId))),
        );
        return false;
      }

      // ⛔⛔ **The same publisher coming back RESUMES the live session; anyone else REPLACES it.**
      // This is the encoder returning: it stopped, or its network went, `on_unpublish` noted a
      // disconnect and ended nothing, and here it is again inside the window. The broadcast it is
      // rejoining is the one it left, so it keeps its recording, its feed position, its admin state
      // and its place in the ladder, and the only things that change are the two that really did: a
      // break on the next segment and a dating re-anchored at it. See {@link resumeLiveSession} and
      // {@link isTheSamePublisher}.
      if (!this.isDrainingId(streamId) && this.isTheSamePublisher(streamId, claimant)) {
        if (options.deferResume) {
          this.deferredReturns.set(streamId, claimant);
          this.logger.info(
            `[StreamOrchestrator] ${describeClaimant(claimant)} re-announced ${streamId} while the engine still ` +
              'held the connection it replaces, so its resume waits until that connection has delivered its last ' +
              'segment and left',
          );
          return true;
        }
        this.deferredReturns.delete(streamId);
        this.resumeLiveSession(streamId, stale, claimant);
        return true;
      }

      // What reaches here is a genuinely new broadcast on this id, and there are two ways to be one.
      // The incumbent is draining, so its recording is already being committed and nothing may be
      // added to it: an operator stop, an OME closing or a reap has begun finalizing this id and the
      // engine has announced again before it finished. Or the announce is provably a different
      // publisher from the incumbent, which `reasonToRefuseTakeover` has already decided may have the
      // id — a key holder taking it back from a squatter, or a stranger admitted because the
      // incumbent went quiet for the stall window. Either way the session it takes over from is
      // finalized rather than joined, so nobody else's media ends up in its recording.
      //
      // The stale session leaves the live maps in this same synchronous turn, before anything can
      // deliver to it again. Finalizing it in the background and leaving it registered meanwhile
      // handed the new session's segments to the old uploader for the whole drain: indexes it had
      // already seen were absorbed by the duplicate filter and reported as accepted, and indexes
      // above its high-water were published into the outgoing session's manifest. Neither reached
      // `handleSegmentLoss`, and a draining stream is excluded from the stall signal, so the whole
      // window was silent.
      this.logger.info(
        this.isDrainingId(streamId)
          ? `[StreamOrchestrator] Stream ${streamId} re-announced while its stop was still finalizing; ` +
              'that recording is committed, so this announce starts a broadcast of its own'
          : `[StreamOrchestrator] ${describeClaimant(claimant)} took ${streamId} from ` +
              `${describeIncumbent(this.streamClaimants.get(streamId))}, which is a different publisher rather ` +
              'than that one returning, so its live broadcast is being finalized rather than joined',
      );
      stale.retire();
      this.retireSession(streamId);
      this.reanchorReplacedBroadcast(streamId);
      // Started before the replacement is built. `drainUploader` synchronously registers the
      // retired uploader's actual write completion under its topic before it begins the bounded
      // wait. The replacement reads that topic entry below and holds its manifest publishes until
      // the writes finish, even when the stop report has already timed out. `retire()` gives up the
      // recovery entry, the admin report and the catalog entry, but not the SOC writes, so wherever
      // both sessions hold one topic the retired session's closing and VOD manifests race the
      // replacement's live ones for the same feed indexes.
      void this.finalizeRetiredSession(streamId, stale);
      // ⛔ The gate is owed wherever the two sessions publish their own manifests onto one topic, and
      // that is now every session whose topic outlives it: a declared stream in admin mode, and a RUNG
      // in either deployment, whose topic is derived from its ladder group and its rung name and is
      // therefore the same one the retired session is still closing. Without the gate the two claim
      // the same feed indexes and the retired session's VOD lands above the live broadcast, leaving
      // the feed head saying a running broadcast had ended.
      //
      // A standalone single-rendition stream is the one that owes nothing: it mints a fresh uuid per
      // session, so the retired session is writing to a feed this one will never touch.
      this.spawnUploader(streamId, mediatype, claimant, admin);
      return true;
    }

    this.spawnUploader(streamId, mediatype, claimant, admin);
    return true;
  }

  /**
   * The engine's publisher has gone, and this ends nothing.
   *
   * ⛔⛔ **The whole point is what it does NOT do.** SRS ends a publish within seconds of any
   * interruption — immediately on a clean stop, under five seconds on a torn-down socket, under
   * fifteen on a frozen one — and answering that by finalizing put an `#EXT-X-ENDLIST` and a
   * recording into the feed one or two seconds into an outage the broadcaster was about to recover
   * from. Measured live on 2026-09-22 against SRS 6.0.184. So a disconnect is silence rather than an
   * end: the live playlist at the head simply stops advancing, and what decides whether the broadcast
   * is over is the stall reaper, which has always measured media rather than webhooks. An encoder
   * back inside the window resumes the same session through {@link resumeLiveSession}; one that never
   * comes back is finalized by {@link scheduleStallReap} exactly as an engine that died is.
   *
   * ⛔ **It does not move the reaper's clock either.** The window runs from the last segment, or from
   * the encoder's first return after it, so a disconnect starts nothing and reconnect churn moves the
   * deadline once at most. See {@link windowStartOf}.
   *
   * A stream that is not live, or one already draining, is logged and ignored. That was the shape of
   * the old stale-unpublish guard and it is now the answer for every state but the one above: a stop
   * has either already run or is running, and the recording it produced is not this webhook's to
   * reopen.
   */
  public noteDisconnect(streamId: string): void {
    const uploader = this.activeStreams.get(streamId);
    if (!uploader) {
      this.logger.info(
        `[StreamOrchestrator] Ignored a disconnect for ${streamId}: no session holds that id, so its ` +
          'broadcast has already ended',
      );
      return;
    }

    if (this.isDraining(streamId, uploader)) {
      this.logger.info(
        `[StreamOrchestrator] Ignored a disconnect for ${streamId}: its session is already finalizing, ` +
          'and a committed recording is not reopened',
      );
      return;
    }

    this.streamDisconnectedAt.set(streamId, this.clock.now());
    this.closeTheReturnThisRungIsNotAwaitedBy(streamId);
    this.ensureStallReaperArmed(streamId);
    this.logger.info(
      `[StreamOrchestrator] The encoder feeding ${streamId} disconnected. Holding the session open for ` +
        `${this.config.orphanReapMs}ms from its last media: an encoder back inside that resumes this same ` +
        'broadcast, and one that is not ends it as a recording',
    );
  }

  /**
   * The connection a held-back return replaced has left, so that return resumes the live session now.
   *
   * ⛔ **Held back so the break lands on the new connection's media.** SRS answers a takeover's new
   * `on_publish` before it expires the old connection, whose last segment is then flushed before its
   * own `on_unpublish`. Resumed at the publish, the break and the re-anchored dating were spent on
   * that old segment, and the real switch of encoder and clock went unmarked. Does nothing when no
   * return is held back, or when the session it was for has ended.
   */
  public resumeDeferredReturn(streamId: string): void {
    const claimant = this.deferredReturns.get(streamId);
    if (claimant === undefined) {
      return;
    }
    this.deferredReturns.delete(streamId);
    const uploader = this.activeStreams.get(streamId);
    if (uploader === undefined || this.isDraining(streamId, uploader)) {
      return;
    }
    this.resumeLiveSession(streamId, uploader, claimant);
  }

  /**
   * The connection whose return was held back has left first, so SRS refused it and the session goes
   * on with the publisher it had. Nothing resumes.
   */
  public dropDeferredReturn(streamId: string): void {
    this.deferredReturns.delete(streamId);
  }

  /**
   * A ladder's source has published again, so every rung of it that SRS held through the drop
   * resumes from that return.
   *
   * ⛔⛔ **A held rung says nothing, so this is the only word of the return it gets.** SRS's encoder
   * hold keeps the transcoders running while the broadcaster is away, so a short drop sends no rung
   * webhook at all: the rungs' numbering carries straight on and their media time continues across
   * the gap. Left alone, each rung's dating stepped on from the segment before the drop and the
   * recording fell behind the wall clock by every drop. So each held rung takes what a returning
   * rung takes in {@link resumeLiveSession}: a break on its next segment and a re-anchored dating, on
   * the ladder's shared return through {@link tokenForThisReturn}, so the rungs mint one line.
   *
   * ⛔ **A rung with a disconnect noted is left to its own return.** SRS cut its idle publish during a
   * longer drop, and its transcoder will announce again through `on_publish`, which resumes it then
   * and joins the line minted here. Resumed here as well, it would already be in this return's set
   * and its own announce would start a second line.
   *
   * ⛔ **The segment accounting is not restarted**, unlike {@link resumeLiveSession}: a held rung kept
   * its publish session, so its counter carries straight on and the duplicate filter is still right
   * about every index it holds.
   *
   * A source with no live rungs is a first publish, and this does nothing. A single rendition is
   * never a ladder source, so no session's base names it.
   */
  public resumeHeldRungs(baseStreamId: string): void {
    const held = [...this.streamBases]
      .filter(([, base]) => base === baseStreamId)
      .map(([streamId]) => streamId)
      .filter((streamId) => {
        const uploader = this.activeStreams.get(streamId);
        return (
          uploader !== undefined && !this.isDraining(streamId, uploader) && !this.streamDisconnectedAt.has(streamId)
        );
      });

    const awaited = new Set([...held, ...this.rungsAwayFrom(baseStreamId)]);
    for (const streamId of held) {
      this.activeStreams.get(streamId)?.resumeAfterReconnect(this.tokenForThisReturn(streamId, true, awaited));
      this.holdTheReaperForAFirstSegment(streamId);
      this.ensureStallReaperArmed(streamId);
    }

    if (held.length > 0) {
      this.logger.info(
        `[StreamOrchestrator] The source of ${baseStreamId} published again while SRS held its rungs, so ` +
          `${held.join(', ')} resumed the same session: same recording, same feed, one break at the seam`,
      );
    }
  }

  /**
   * Take a session's segment accounting back to where a session that had never received anything
   * starts, because the engine feeding it has opened a new publish session.
   *
   * ⛔ **The duplicate filter is the load-bearing half.** A returning muxer may number from 0 again —
   * SRS restarted, or a return after its source cleanup at `hls_dispose x 1.1` — and the filter still
   * holds the low indexes this session took in its first minutes. Kept, every one of those opening
   * segments comes back `{ accepted: true }` with nothing uploaded, the engine never retries because
   * it was told the segment landed, and the resumed run's opening is simply gone. Accepted-as-
   * duplicate is indistinguishable from accepted-and-published to everything upstream, which is why
   * it went unseen.
   *
   * The accounting index is deleted rather than reset, which is hygiene rather than a fix:
   * {@link accountForTakenSegment} already infers no loss from an index that goes backwards. Deleting
   * it keeps this from being the one place a counter from a finished publish session is measured
   * against a new one, which is the reasoning of the segment-loss timestamp, one map along.
   */
  private restartSegmentAccounting(streamId: string): void {
    this.processedSegments.set(streamId, this.newDuplicateFilter());
    this.lastAccountedIndex.delete(streamId);
  }

  /**
   * Which return of this broadcast the rung announcing now belongs to, minting a name for a new one.
   *
   * ⛔ **A rung that has placed a segment of the return starts the NEXT return when it announces
   * again.** A rung that announced and has delivered nothing yet rejoins the return it announced, so a
   * publisher that drops and returns before its first segment is still one return.
   *
   * ⛔⛔ **Only a rung that was away when the return started may join it.** A return records the rungs
   * that were disconnected, or rebuilt and waiting for their engine, when it started. A rung with no
   * disconnect on record whose last media is older than the return was away too: an engine that died
   * outright re-announces its rungs with no unpublish in front of them, and each rung after the first
   * minted a dating line of its own. A rung that kept
   * publishing through it is not part of it. Measured on a test deployment: three rungs were cut and
   * came back while 360p kept going, then the whole ladder was cut, and 360p, announcing first, was
   * handed the first return's name. It resumed at its own count while its siblings were raised one past
   * it, and dated its media on the first return's line, 24 seconds in the past. A return is also closed
   * the moment a rung that is already back from it, or never left it, goes away again, so a rung the
   * return was still waiting for that comes back after that second outage starts the next one.
   *
   * ⛔ **A uuid rather than a counter.** The epochs this names ride in the recovery entry and in the
   * ladder group store, so they outlive the process: a count restarting at zero after a reboot would
   * let a return join a line minted before it, which is the defect this exists to end wearing a
   * different hat.
   *
   * ⛔⛔ **A ladder's return in progress is kept in its group record, and read back from it after a
   * restart.** The rungs of one return announce seconds apart, so an uploader restarted between them
   * is an ordinary crash rather than a contrived one. Held in memory alone, the map came back empty
   * and the next rung minted a second name: it and every rung after it dated the rest of the
   * broadcast on a line of their own, and at the next outage the rung that had already come back was
   * not in the new name's set, so it joined that line a whole outage behind. What is read back is the
   * rule itself, the token AND the rungs that joined it, never "the newest token": a finished return
   * and one a sibling has yet to join carry the same kind of token, and only the set tells them apart.
   * A lone rendition needs none of it, since its only rung is always in the set.
   */
  private tokenForThisReturn(streamId: string, held = false, awaited?: ReadonlySet<string>): string {
    const base = this.streamBases.get(streamId) ?? null;
    const key = this.datingKeyOf(streamId, base);
    const inProgress = this.returnsInProgress.get(key) ?? this.persistedReturnOf(base);

    if (
      inProgress !== undefined &&
      inProgress.closed !== true &&
      !inProgress.placedRungs.has(streamId) &&
      ((inProgress.awaitedRungs?.has(streamId) ?? true) || this.wentQuietBefore(streamId, inProgress.startedAt)) &&
      (!inProgress.resumedRungs.has(streamId) || this.backInTimeToRejoin(inProgress))
    ) {
      inProgress.awaitedRungs?.add(streamId);
      inProgress.resumedRungs.add(streamId);
      if (held) {
        inProgress.heldRungs.add(streamId);
      }
      this.noteAwayFrom(inProgress, streamId);
      this.rememberReturn(key, base, inProgress);
      return inProgress.token;
    }

    const awaitedRungs = new Set([streamId, ...(awaited ?? this.rungsAwayFrom(base))]);
    const started: ActiveReturn = {
      token: crypto.randomUUID(),
      resumedRungs: new Set([streamId]),
      placedRungs: new Set(),
      startedAt: this.clock.now(),
      heldRungs: new Set(held ? [streamId] : []),
      awaitedRungs,
    };
    for (const awaitedRung of awaitedRungs) {
      this.noteAwayFrom(started, awaitedRung);
    }
    this.rememberReturn(key, base, started);
    return started.token;
  }

  /**
   * Whether a rung that announced this return and dropped again before its first segment is back soon
   * enough to rejoin it: before any rung of it has placed, or within {@link REJOIN_WITHIN_FRAGMENTS}
   * of the first that did.
   *
   * ⛔ **Rejoining takes the return's point and its dating line, which are true only for media from
   * around the return.** A rung back thirty seconds after its siblings placed rejoined both and dated
   * every segment it published afterwards thirty seconds in the past, and no check on the playlists
   * can see it, because its sequences and dates still agree with its siblings'. Back that late it starts
   * a return of its own, dated at the clock it came back at, and lines up with its siblings' live count.
   * A return whose first placement this process did not see, because it was read back after a restart,
   * is never rejoined late.
   */
  private backInTimeToRejoin(inProgress: ActiveReturn): boolean {
    if (inProgress.placedRungs.size === 0) {
      return true;
    }
    const window = REJOIN_WITHIN_FRAGMENTS * this.config.fragmentSeconds * 1_000;
    return inProgress.firstPlacedAt !== undefined && this.clock.now() - inProgress.firstPlacedAt <= window;
  }

  /**
   * The rungs of this ladder whose encoder is away: disconnected, or rebuilt after a restart of this
   * process and still waiting for their engine. A lone rendition has no siblings to wait for.
   */
  private rungsAwayFrom(base: string | null): string[] {
    if (base === null) {
      return [];
    }
    return [...this.streamBases]
      .filter(([, rungBase]) => rungBase === base)
      .map(([streamId]) => streamId)
      .filter((streamId) => this.streamDisconnectedAt.has(streamId) || this.recoveryTimers.has(streamId));
  }

  /**
   * A rung has gone away, so decide whether the return in progress is over.
   *
   * ⛔ **A rung that has placed a segment of the return, or kept publishing through it, going away is
   * a new outage**, and the return is closed, so whatever comes back next starts the next one. Without
   * it a rung the return was still waiting for, announcing after this second outage, joined the
   * finished return and resumed at its point and on its dating line, a whole outage in the past.
   *
   * ⛔⛔ **Anything else is the same outage, and the return stays open.** A rung that announced and
   * drops again before its first segment is still coming back from it, and rejoins it. A rung whose
   * disconnect lands after a sibling already announced, but whose last media is older than the return,
   * was away when it started and is taken into it. Closed on either, one outage became two returns:
   * the rungs of the first fell back to their own count, and the second counted their resumed segments
   * and raised its rungs past them, which was worse than resuming each at its own count.
   */
  private closeTheReturnThisRungIsNotAwaitedBy(streamId: string): void {
    const base = this.streamBases.get(streamId) ?? null;
    const key = this.datingKeyOf(streamId, base);
    const inProgress = this.returnsInProgress.get(key) ?? this.persistedReturnOf(base);
    if (inProgress === undefined || inProgress.closed === true) {
      return;
    }
    const placedInIt = inProgress.placedRungs.has(streamId);
    if (!placedInIt && (inProgress.awaitedRungs?.has(streamId) ?? true)) {
      return;
    }
    if (!placedInIt && this.wentQuietBefore(streamId, inProgress.startedAt)) {
      inProgress.awaitedRungs?.add(streamId);
      this.noteAwayFrom(inProgress, streamId);
    } else {
      inProgress.closed = true;
    }
    this.rememberReturn(key, base, inProgress);
  }

  /** Move the return's {@link ActiveReturn.awayFrom} up to this rung's newest media, which it delivered before it went away. */
  private noteAwayFrom(inProgress: ActiveReturn, streamId: string): void {
    const takenAt = this.segmentTakenAt.get(streamId);
    if (takenAt !== undefined) {
      inProgress.awayFrom = Math.max(inProgress.awayFrom ?? takenAt, takenAt);
    }
  }

  /** Whether this rung's last media arrived before `instant`, a monotonic reading. */
  private wentQuietBefore(streamId: string, instant: number | undefined): boolean {
    const lastMedia = this.streamIngestAt.get(streamId);
    return instant !== undefined && lastMedia !== undefined && lastMedia < instant;
  }

  /** The return a ladder's group record says its rungs are coming back from, after a restart of this process. */
  private persistedReturnOf(base: string | null): ActiveReturn | undefined {
    const persisted = base === null ? undefined : this.ladderGroups.get(base)?.returnInProgress;
    return persisted === undefined
      ? undefined
      : {
          token: persisted.token,
          resumedRungs: new Set(persisted.resumedRungs),
          // A record written before placements were kept says only who announced, which is what
          // decided who starts the next return then.
          placedRungs: new Set(persisted.placedRungs ?? persisted.resumedRungs),
          heldRungs: new Set(persisted.heldRungs),
          ...(persisted.awaitedRungs === undefined ? {} : { awaitedRungs: new Set(persisted.awaitedRungs) }),
          ...(persisted.closed === true ? { closed: true } : {}),
          ...(persisted.resumeAt === undefined ? {} : { resumeAt: persisted.resumeAt }),
        };
  }

  /**
   * Hold the return in progress, and write it into the ladder's group record so a restart of this
   * process finds it. A lone rendition has no record and keeps it in memory only.
   */
  private rememberReturn(key: string, base: string | null, inProgress: ActiveReturn): void {
    this.returnsInProgress.set(key, inProgress);
    const ladder = base === null ? undefined : this.ladderGroups.get(base);
    if (base !== null && ladder !== undefined) {
      this.rememberLadder(base, {
        ...ladder,
        returnInProgress: {
          token: inProgress.token,
          resumedRungs: [...inProgress.resumedRungs],
          placedRungs: [...inProgress.placedRungs],
          ...(inProgress.heldRungs.size === 0 ? {} : { heldRungs: [...inProgress.heldRungs] }),
          ...(inProgress.awaitedRungs === undefined ? {} : { awaitedRungs: [...inProgress.awaitedRungs] }),
          ...(inProgress.closed === true ? { closed: true as const } : {}),
          ...(inProgress.resumeAt === undefined ? {} : { resumeAt: inProgress.resumeAt }),
        },
      });
    }
  }

  /**
   * Give a returning encoder a reconnect window of its own, and long enough to cut and deliver its
   * first segment, before the reaper may end the broadcast.
   *
   * ⛔⛔ **The first return after the last media restarts the window at the return.** Measured from
   * the media before the outage, a return 26 s into it left the encoder 34 s to deliver, and on the
   * test stage on 2026-10-08 a rung on a lossy RTMP link was finalized one second before its first
   * returning segment arrived, which was then refused as an unknown stream and the viewer showed the
   * broadcast ended. Only the first return counts, see {@link streamReturnedAt}.
   *
   * ⛔ **The grace cap is the safety of the later returns.** `min(now + grace, windowStart + window +
   * grace)` means a later announce early in the window buys nothing at all, one arriving late moves
   * the deadline by at most the grace, and a hundred of them move it by exactly the same amount as
   * one. So an encoder reconnecting over and over and never sending a frame still ends, at most one
   * window and one grace after its first return, rather than being held open for as long as it keeps
   * trying.
   *
   * ⭐ **The grace is `segmentStallMs` because it is the same question.** That value answers "how
   * long may something that is connected go without delivering a segment before we stop believing in
   * it", which is exactly what is being asked of an encoder that has just announced. It is also
   * comfortably past SRS's own twenty second first-packet timeout, so a publisher SRS still believes
   * in is one this service still believes in. Sharing it means one number rather than two that drift.
   */
  private holdTheReaperForAFirstSegment(streamId: string): void {
    const lastMedia = this.streamIngestAt.get(streamId);
    if (lastMedia === undefined) {
      // ⛔ No grace at all rather than an uncapped one. Unreachable today — an id enters
      // `activeStreams` and this map together and leaves them together — and the point of refusing it
      // here is that a future path which broke that pairing would otherwise get a grace with no
      // ceiling, which is reconnect churn holding a dead broadcast open for as long as it keeps
      // trying. Without a reading of the last media there is no deadline to measure a ceiling from.
      return;
    }

    if (!this.cameBackSinceLastMedia(streamId)) {
      this.streamReturnedAt.set(streamId, this.clock.now());
    }
    const grace = this.config.segmentStallMs;
    const ceiling = (this.windowStartOf(streamId) ?? lastMedia) + this.config.orphanReapMs + grace;
    this.resumeGraceUntil.set(streamId, Math.min(this.clock.now() + grace, ceiling));
  }

  /** Whether this stream's encoder has announced its return since its last media arrived. */
  private cameBackSinceLastMedia(streamId: string): boolean {
    const lastMedia = this.streamIngestAt.get(streamId);
    const returnedAt = this.streamReturnedAt.get(streamId);
    return lastMedia !== undefined && returnedAt !== undefined && returnedAt >= lastMedia;
  }

  /**
   * The monotonic reading the reconnect window of this stream runs from: its last media, or its
   * encoder's first return after that media when there is one. Undefined for a stream with no reading.
   */
  private windowStartOf(streamId: string): number | undefined {
    const lastMedia = this.streamIngestAt.get(streamId);
    if (lastMedia === undefined) {
      return undefined;
    }
    return this.cameBackSinceLastMedia(streamId) ? this.streamReturnedAt.get(streamId) : lastMedia;
  }

  /**
   * The encoder is back inside the window, so this broadcast carries on where it left off.
   *
   * ⛔ **Nothing is published and nothing is reported.** No closing playlist, no recording, no admin
   * state report, and the recovery entry keeps describing this same session — it is only rewritten
   * with the flags below, by the uploader, on its ordinary persist. A viewer following the feed head
   * is handed the next update of the playlist they are already playing, with a media sequence that
   * moved forward and a break at the seam, which is exactly what they were handed across an engine
   * restart before this existed.
   *
   * ⛔ **Not {@link reanchorReplacedBroadcast}.** That re-anchors the broadcast's dating at sequence 0
   * with no floor, which is right for a replacement numbering its playlist from zero again and wrong
   * for a session whose numbering continues: it would date media a viewer is holding at the instant of
   * the reconnect. The floor-protected re-anchoring the resuming session owes is minted at the
   * sequence it actually resumes at, inside `ManifestManager`, through the same shared
   * {@link BroadcastDating} the whole ladder reads — so four rungs coming back together mint one line
   * between them rather than four.
   *
   * ⛔ **`streamIngestAt` and `streamActivityAt` are deliberately not touched.** Only media may move
   * them. An encoder that announces, sends nothing, drops and announces again would otherwise re-arm
   * the window on every attempt and hold a recording with no media in it open for ever, which is the
   * case of an encoder that never sends a frame. What the returning encoder does get is a window from
   * its first return and a bounded grace for its first segment, which is
   * {@link holdTheReaperForAFirstSegment}.
   *
   * Every other per-session latch `retireSession` clears — the fragment watch, the opening-video
   * gate, the unread-duration report, the loss timestamp — is deliberately KEPT. This is the same
   * session: the media it measured is the media it is still publishing, and a player that fixed its
   * codec set from this broadcast's first fragment has not revised it.
   */
  private resumeLiveSession(streamId: string, uploader: StreamUploader, claimant: StreamClaimant): void {
    this.restartSegmentAccounting(streamId);
    uploader.resumeAfterReconnect(this.tokenForThisReturn(streamId));
    this.streamDisconnectedAt.delete(streamId);
    this.holdTheReaperForAFirstSegment(streamId);
    // The session that is speaking now is the one a later announce is judged against, which is the
    // same rule the replacement path applies. See `reasonToRefuseTakeover`.
    this.streamClaimants.set(streamId, claimant);
    // Unreachable today, because the recovery branch at the top of `startStream` returns before this
    // one and a recovered stream is registered in both maps. Kept because the alternative is a
    // broadcast held by two timers that both end in `stopStream`, and because `handleSegment` does
    // exactly this on the other route out of recovery.
    const recoveryTimer = this.recoveryTimers.get(streamId);
    if (recoveryTimer) {
      recoveryTimer.cancel();
      this.recoveryTimers.delete(streamId);
    }
    this.ensureStallReaperArmed(streamId);
    this.logger.info(
      `[StreamOrchestrator] ${describeClaimant(claimant)} re-announced ${streamId} inside the reconnect ` +
        'window, so it resumed the same session: same recording, same feed, one break at the seam',
    );
  }

  /**
   * Whether this announce is the publisher that is already on this id, coming back.
   *
   * ⛔ **Asked only of announces `reasonToRefuseTakeover` has already allowed**, so it never admits
   * anybody: it decides whether an admitted announce joins the live broadcast or takes the id over a
   * finalized one. Getting it wrong in the permissive direction puts one publisher's media in
   * another's recording, which is why the test is "provably or plausibly the same" rather than "not
   * provably different".
   *
   * Three ways to be the same publisher, and they are the three ways the evidence can point:
   *
   * - **Both proved the key.** The strongest, and the one every deployment that matters takes: in
   *   admin mode and under `PUBLISH_KEY_SECRET` every publish proves a key, so an encoder that
   *   stopped and came back always lands here whatever its address did.
   * - **The incumbent is unknown and the claimant proved the key.** No record means a session this
   *   process restored after its own restart, which can never acquire a claimant. A key is the only
   *   evidence available about such a session's owner, and it is evidence for rather than against.
   * - **Neither proved anything and they are not provably different.** Either address is missing, or
   *   the two are equal. This is the keyless deployment, where an address is all there is.
   *
   * What is left is a provably different publisher, and it takes the id rather than the broadcast:
   * exactly one side proved the key against a known incumbent (a key holder evicting a squatter), or
   * both are unauthenticated with two different addresses (a stranger admitted after the stall
   * window). Both would otherwise have continued a broadcast that is not theirs, carrying whatever
   * the incumbent had already published into their own recording.
   */
  private isTheSamePublisher(streamId: string, claimant: StreamClaimant): boolean {
    const incumbent = this.streamClaimants.get(streamId);

    if (incumbent === undefined) {
      return claimant.isAuthenticated === true;
    }
    if (incumbent.isAuthenticated || claimant.isAuthenticated) {
      return incumbent.isAuthenticated === true && claimant.isAuthenticated === true;
    }

    return incumbent.address === null || claimant.address === null || incumbent.address === claimant.address;
  }

  /**
   * Why `claimant` may not take a stream id that a live session already holds, or null to allow it.
   *
   * Refuses only what it can prove: two addresses, both known and different, over a stream that is
   * still being fed. Everything else is allowed, which is the same rule the OME closing path applies
   * in `isProvablyNotTheLiveSession`, and for the same reason. An announce that cannot be attributed
   * is ordinary, since not every engine reports a publisher address, and turning "we could not tell"
   * into a refusal would take a broadcaster off the air over a missing field.
   *
   * The stall window is the escape hatch, and it is what keeps a refusal from being permanent. A
   * broadcaster whose address changed between sessions is a stranger by the test above, and without
   * this they could never retake their own id.
   *
   * ⚠️ **It gives them the ID back, not the BROADCAST.** Once admitted they are judged again by
   * {@link isTheSamePublisher}, which reads two known and different addresses with neither having
   * proved a key as a different publisher and starts a session of its own. That is deliberate: in a
   * keyless deployment an address is the only evidence there is, so a returning broadcaster and a
   * stranger are the same announce, and a stranger joining a live recording is the worse of the two
   * mistakes. A deployment that wants a broadcaster to RESUME across an address change configures
   * `PUBLISH_KEY_SECRET` or runs in admin mode, where every publish proves a key.
   *
   * **No record at all is not the same as a record naming nobody**, and reading them alike left the
   * guard off for the whole life of every recovered stream. A stream this process restored after its
   * own restart has no claimant and cannot get one from an announce: both engines resume it by
   * delivering segments, OME because `resumeRecoveredStream` restarts the puller with no admission
   * behind it and SRS because its publish session never closed, so no `startStream` call ever
   * follows. So an absent record means
   * the owner is *unknown*, and an unknown owner is protected by the stall window rather than
   * yielded to anyone who asks. `POST /stream/start` is the other case and it is genuinely different:
   * it records `ANONYMOUS_CLAIMANT`, which is a positive statement that the caller named nobody.
   *
   * **A proven publish key settles who may _start_ on this id outright, and every rule above is the
   * fallback for when nobody proved anything.** Who may _stop_ one is screened too, but not here.
   * `stopStream` still takes a stream id and no claimant, because it does not need one: a configured
   * secret means every publish either engine accepted had proved a key, so each engine screens its
   * own close webhook against the value it is already holding. The key's derivation is in the shared
   * package. A proven key retires two residual risks. An attacker sharing the victim's address is no longer indistinguishable from
   * them, because the address is no longer what is being asked. And a squatter who claimed an id
   * first is evicted by the owner rather than by an operator, because the symmetry that protected
   * whoever arrived first only applies while neither can be identified.
   *
   * It also retires the stall window for the case that window cost the most. A recovered stream has
   * no claimant on record and cannot get one, so its real owner reconnecting was a stranger by every
   * test here and waited the window out. A key answers the question the record could not.
   *
   * What it still does not stop: an attacker holding the key. That is the credential's own security,
   * and the answer to a leak is to rotate the secret, since nothing here can revoke one stream on its
   * own. Nor does any of this apply when no secret is configured, where no announce is ever
   * authenticated, both branches below are dead and the behaviour is exactly that of the address rule.
   */
  private reasonToRefuseTakeover(streamId: string, claimant: StreamClaimant): TakeoverRefusal | null {
    if (claimant.isAuthenticated) {
      return null;
    }

    const incumbent = this.streamClaimants.get(streamId);
    if (incumbent === undefined) {
      return this.hasStalled(streamId) ? null : 'still-publishing';
    }
    // Not softened by the stall **window**, deliberately, where every other refusal here is. The
    // window exists so an owner nobody can identify is not locked out of their own id forever, and an
    // incumbent who proved the key has an owner who can be identified. Leaving the window in would
    // hand a proven stream to whoever waits `segmentStallMs` and asks, which is the whole attack.
    //
    // A **drain** is a different question and it does get through, because a drained session has
    // already stopped: `handleSegment` answers `draining` to anything it sends. `hasStalled`'s own
    // doc records that judging a takeover against a stopped session was a defect once already, and
    // returning here before consulting it reinstated exactly that contradiction one field along, for
    // up to `DRAIN_TIMEOUT_MS`. Proving a key is not a claim to hold the id after letting it go.
    if (incumbent.isAuthenticated) {
      return this.isDrainingId(streamId) ? null : 'proven-incumbent';
    }

    const provablyDifferent =
      incumbent.address !== null && claimant.address !== null && incumbent.address !== claimant.address;

    return !provablyDifferent || this.hasStalled(streamId) ? null : 'still-publishing';
  }

  /**
   * Whether nothing has been publishing into this stream for longer than the stall window.
   *
   * Deliberately **not** `streamActivityAt`, which is what `/health` reads and which this used to
   * read too. That one records a segment *accepted for upload*, and it sits below the duplicate and
   * queue-full returns in `handleSegment`, so it stops advancing while the publisher is still
   * connected and still sending: a backlogged queue, or a replaced puller re-serving the origin's
   * window, both freeze it for as long as they last. Under the old reading a stranger who simply
   * retried was admitted at exactly the moment the incumbent's upload path was degraded, which is
   * the worst moment for it. The two questions differ in the other direction too, since
   * `getMsSinceStreamActivity` excludes draining streams and this must not.
   *
   * A draining session has already stopped, so it is not holding the id whatever its timestamps say.
   * `handleSegment` answers `draining` one method away, and the refusal used to contradict it.
   */
  private hasStalled(streamId: string): boolean {
    if (this.isDrainingId(streamId)) {
      return true;
    }
    const ingestAt = this.streamIngestAt.get(streamId);
    // No reading means nothing has arrived since the session was registered, and `spawnUploader`
    // writes one for every session it starts, so this is unreachable for a stream that has one.
    return ingestAt === undefined || this.clock.now() - ingestAt > this.config.segmentStallMs;
  }

  /**
   * Whether the session currently registered under this id is draining.
   *
   * Matched by uploader identity through {@link isDraining}, not by id, which is the distinction that
   * keeps a live replacement from being read as draining while its predecessor's drain is still in
   * flight under the same id. Both callers need exactly that reading, so it is one helper rather than
   * the same two lines twice.
   */
  private isDrainingId(streamId: string): boolean {
    const uploader = this.activeStreams.get(streamId);
    return uploader !== undefined && this.isDraining(streamId, uploader);
  }

  /**
   * Detach a stream from the live maps so nothing can reach it by id any more, without waiting for
   * it to finish. The caller keeps the uploader and is responsible for finalizing it.
   *
   * The rung's place in its ladder is deliberately not given up here, because retiring a session and
   * ending a broadcast are different things. A re-announce retires the incumbent and registers its
   * successor into the same ladder in the same turn, so releasing from here handed a rung with no
   * sibling left a brand new group and published its own replacement as a second recording. Every
   * caller that really is the end of a rung calls {@link releaseLadder} itself.
   */
  private retireSession(streamId: string): void {
    this.activeStreams.delete(streamId);
    this.processedSegments.delete(streamId);
    // The same hazard as the segment-loss timestamp below, one map along. The engine's counter is a fact about the session producing it,
    // and the id can be handed straight to another engine: kept, the first segment of the next
    // broadcast on this id would read as a gap the distance between two unrelated counters.
    this.lastAccountedIndex.delete(streamId);
    this.streamActivityAt.delete(streamId);
    this.streamIngestAt.delete(streamId);
    this.segmentTakenAt.delete(streamId);
    this.segmentHandedAt.delete(streamId);
    this.rejoinPoints.delete(streamId);
    this.streamClaimants.delete(streamId);
    // The segment-loss timestamp. Written on a loss and deleted nowhere, so it survived its own session. Invisible while
    // the id was gone, because `getMsSinceSegmentLoss` only reads ids in `activeStreams`, and back
    // the moment a broadcaster reconnected under the same id: `/health` then answered `degraded` with
    // `segment_loss` for a broadcast that had lost nothing.
    this.segmentLossAt.delete(streamId);
    // The session this describes is over, so whether its encoder was connected at the end is no
    // longer a fact about anything. Left behind, the id would report a disconnect for the life of the
    // process and a successor on the same id would inherit it.
    this.streamDisconnectedAt.delete(streamId);
    // Same reasoning: a grace is a promise made to one returning encoder, and this session is over.
    this.resumeGraceUntil.delete(streamId);
    this.streamReturnedAt.delete(streamId);
    this.deferredReturns.delete(streamId);
    // Cleared with the session rather than kept for the id, so that a later broadcast on the same id
    // says it again. Whether an engine's segments are readable is a fact about the session producing
    // them, and the id can be handed to a different engine entirely.
    this.unreadDurationReported.delete(streamId);
    // Same reasoning, and it is what keeps the latch from outliving what it describes. The verdict
    // is about the media one session produced, the next session on this id is a fresh measurement,
    // and a redeploy between the two is the whole remedy the fault names.
    this.fragmentWatches.delete(streamId);
    // Same reasoning as the line above, and the same hazard as the segment-loss timestamp: whether a broadcast has shown
    // a frame is a fact about the session, and the id can be handed straight to another one.
    this.withheldOpeningSeconds.delete(streamId);
    // Nothing can reach this session by id any more, so a pending reap would either find no ingest
    // reading and do nothing, or find its replacement's and finalize a live broadcast.
    this.stallReapers.get(streamId)?.cancel();
    this.stallReapers.delete(streamId);
  }

  /**
   * Finalize a session that a newer one has already replaced under the same id.
   *
   * Takes the uploader by reference rather than looking it up, because by now the id belongs to the
   * replacement: a lookup would VOD-finalize the live session instead. For the same reason it does
   * not register in `drainPromises`, which excludes a stream from the stall signal, and the stream
   * under that id is now live and has to stay answerable to it.
   */
  private async finalizeRetiredSession(streamId: string, uploader: StreamUploader): Promise<void> {
    try {
      const outcome = await this.drainUploader(streamId, uploader);
      if (outcome.state === STREAM_LIFECYCLE_FAILED) {
        // Not recorded as this id's stop outcome, because the id belongs to the replacement and its
        // own stop will answer for itself. This is the only place the loss can be said at all, and it
        // has to be said: the log line below used to run unconditionally, so once `drainUploader`
        // stopped throwing it would have announced a finalize that never published.
        this.logger.error(
          `[StreamOrchestrator] The session replaced under ${streamId} was not finalized, so its broadcast has no VOD: ${outcome.reason}`,
        );
        // Counted here rather than through `recordStopOutcome`, whose map is keyed by stream id and
        // belongs to the replacement. A total is the only place this loss can survive, since the id
        // it happened under is live again.
        this.metrics.recordStreamFailed();
        return;
      }
      this.logger.info(`[StreamOrchestrator] ${replacedSessionFinalized(streamId)}`);
    } catch (error) {
      // A backstop rather than the drain's error path, which answers instead of throwing. Nothing
      // awaits this call, so an unexpected rejection here would be an unhandled one.
      this.errorHandler.handleError(error, `StreamOrchestrator.finalizeRetiredSession - ${streamId}`);
    }
  }

  /**
   * Registers the stream before returning, which is the whole of the fix.
   *
   * Deferring the body into a concurrency-1 `PQueue` opens a race, and not the obvious one. p-queue 8 runs a synchronous job inside `add()` when a slot is free, so a first
   * announce did register before returning and a second one did see it. What it could not do is run a
   * *second* job synchronously: the slot is only released a microtask later. So the window opened on
   * the re-announce path, which retires the live session and then queues its replacement. Between
   * those two, `activeStreams` held nothing for a stream mid-broadcast, and the measured consequences
   * were a segment from a reconnecting broadcaster refused as `unknown_stream`, and a third announce
   * in that same window finding the id free and starting a session over the top of the pending one,
   * which was then never retired and never finalized.
   *
   * The queue bought nothing to lose. It had one producer, this method, and its job body was entirely
   * synchronous, as is `StreamUploader`'s constructor: field assignments, a signer, a manifest manager
   * and a uuid.
   */
  private spawnUploader(streamId: string, mediatype: MediaType, claimant: StreamClaimant, admin?: AdminSession): void {
    // Resolved before the uploader is built: the rungs of one ladder publish within milliseconds of
    // each other, and a group id assigned later would let two of them create two groups for one source.
    const match = this.config.ladder?.match(streamId) ?? null;
    let ladder: LadderMembership | undefined;

    // Three kinds of topic, and which one this session gets is the whole of where its playlists land.
    //
    // ⛔ **A RUNG's topic is DERIVED from its ladder group and its rung name**, in both deployments,
    // so it is the same string every time that rung of that ladder publishes. Its feed therefore
    // outlives the session, and a rung that restarts mid-broadcast — SRS bouncing a transcoder, an
    // encoder reconnecting — continues the feed the master already names instead of appearing on one
    // nothing points at until it re-announces. The replacement reads the head, numbers its playlist on
    // from there with a discontinuity at the seam, and opens its own recording with what that head
    // held, so the recording at the feed head carries every session. See `rungTopicFor` and
    // `StreamUploader.resumeFeedIndex`. Uniqueness per broadcast is the group's, which is a fresh uuid
    // standalone and the declared topic in admin mode.
    //
    // ⛔ **A rung never takes the declared topic itself, and in admin mode the declaration becomes its
    // GROUP instead.** The declared topic is the one identifier a viewer is handed, and for a ladder
    // what a viewer has to find there is the master playlist, whose feed topic *is* the group — so
    // declaring the group is what makes the admin's catalog entry resolve without the admin knowing
    // anything about renditions. Handing the rung that topic as well would put four rungs and the
    // master on one feed, all writing over each other.
    //
    // ⛔ **A lone rendition in admin mode publishes on the declared topic**, which the admin mints
    // when the stream is created and hands to viewers before anything has ever published on it. That
    // topic outlives its sessions for the same reason a rung's does, and is paid for the same way.
    //
    // Standalone and single-rendition is the only session left with a topic nothing has ever held, and
    // a fresh uuid is what makes its feed empty by construction.
    let streamTopic = admin ? admin.topic : crypto.randomUUID();

    // Minted with the group and never per rung. Every rung of one ladder dates the same media the
    // same way only because they all read this one instant, and a rung admitted a moment later
    // taking its own reading is exactly the disagreement `#EXT-X-PROGRAM-DATE-TIME` exists to avoid.
    let anchor: BroadcastAnchor = { startedAtMs: this.wallClock(), fragmentSeconds: this.config.fragmentSeconds };

    if (match) {
      const remembered = this.groupFor(match.baseStreamId, admin?.topic);
      anchor = this.anchorOf(remembered);
      ladder = { group: remembered.group, rung: match.rung };
      // The remembered group and never a fresh one, which is what makes the topic stable across a
      // restart: `groupFor` answers with whatever the surviving rungs and the group store are already
      // publishing under, so a rung coming back derives the same string it derived the first time.
      streamTopic = rungTopicFor(remembered.group, match.rung.name);
      this.streamBases.set(streamId, match.baseStreamId);
      this.logger.info(
        `[StreamOrchestrator] ${rungAnnounced(streamId, match.rung.name, remembered.group, streamTopic)}`,
      );
    } else {
      // A lone rendition is a ladder of one and its dating is kept per broadcast for the same
      // reasons, so a replacement session takes the re-anchoring `startStream` has already minted
      // into it rather than a second fresh reading of the clock.
      anchor = this.broadcastAnchors.get(streamId) ?? anchor;
    }

    const datingKey = this.datingKeyOf(streamId, match?.baseStreamId ?? null);
    this.broadcastAnchors.set(datingKey, anchor);
    if (match !== null && this.rejoinsItsLadder(streamId, match.baseStreamId)) {
      this.rejoinPoints.set(streamId, null);
    } else {
      this.rejoinPoints.delete(streamId);
    }
    if (match !== null) {
      this.noteRungInLadder(streamId, match.baseStreamId);
    }

    const sharedFeedTopic = admin !== undefined || ladder !== undefined ? streamTopic : undefined;
    const predecessorDrained = sharedFeedTopic ? this.sharedFeedWrites.get(sharedFeedTopic) : undefined;

    // Which node's postage batch pays for this rung. A stream with no rung, single-rendition or
    // anything arriving through the generic API, rides the coordinator: the longest-lived batch.
    const publisher = match ? this.publishers.forRung(match.rung.name) : this.publishers.coordinator();

    const uploader = new StreamUploader({
      publisher,
      streamCatalog: this.streamCatalog,
      ladderRegistry: this.config.ladderRegistry,
      ladderMarkers: this.config.ladderMarkers,
      recoveryStore: this.recoveryStore,
      streamKey: this.config.streamKey,
      redundancyLevel: this.config.segmentRedundancy,
      streamId,
      streamTopic,
      mediatype,
      ladder,
      anchor,
      dating: this.datingFor(datingKey, match?.baseStreamId ?? null, streamId),
      metrics: this.metrics,
      admin: this.adminReportingFor(admin?.id),
      predecessorDrained,
    });

    if (sharedFeedTopic) {
      this.sharedFeedTopics.set(uploader, sharedFeedTopic);
    }

    this.activeStreams.set(streamId, uploader);
    this.processedSegments.set(streamId, this.newDuplicateFilter());
    this.streamActivityAt.set(streamId, this.clock.now());
    this.streamIngestAt.set(streamId, this.clock.now());
    this.streamClaimants.set(streamId, claimant);
    // No manifest exists yet, so the next segment carrying video is the one every player will decide
    // its codec set from. An audio broadcast is left out: its segments all carry no video, and
    // withholding them would publish nothing at all.
    if (mediatype === MEDIA_TYPE_VIDEO) {
      this.withheldOpeningSeconds.set(streamId, 0);
    }
    this.armStallReaper(streamId);
    this.logger.info(`[StreamOrchestrator] Started stream: ${streamId}`);
  }

  /**
   * What an uploader needs to report its state, or undefined when there is nothing to report to.
   *
   * Both halves have to be present. The client is the service-level half, from `ADMIN_API_URL`; the
   * id is the per-stream half, from a resolved declaration or from a recovery entry that persisted
   * it. A stream with one and not the other is a broadcast nobody can be told about, and leaving the
   * uploader with `admin` undefined there is deliberate: it then takes the standalone path, which at
   * least writes a catalog entry a viewer could find, rather than reporting nowhere and listing
   * nowhere. The refusal in `startStream` is what keeps that from happening on the live path.
   */
  private adminReportingFor(adminStreamId: string | undefined): { client: AdminApiClient; id: string } | undefined {
    const client = this.config.adminApi;
    return client && adminStreamId ? { client, id: adminStreamId } : undefined;
  }

  /**
   * Whether this uploader's own drain is running, so nothing it is handed can still be published.
   *
   * `notifyStop` waits on `segmentQueue.onIdle()` and then commits the VOD manifest, and it stays
   * registered in `activeStreams` for the whole of that. Anything enqueued after the barrier resolves
   * is uploaded and paid for into a manifest that is already built, so it reaches no player. The
   * publish it triggers is worse than the loss: it commits a live manifest at a SOC index above the
   * VOD's, which leaves the feed's newest entry a live playlist for a finished broadcast, and the
   * state it persists on the way through restores the recovery entry `notifyStop` just deleted, so
   * the next boot recovers a stream that is over and finalizes it a second time.
   *
   * Matched on the uploader, not the id, for the reason `stopStream` matches on it: a reconnect
   * registers a replacement under the id the outgoing drain is still keyed by, and that replacement is
   * live. Refusing by id alone would silence a broadcaster who is already back, for as long as the
   * finalize takes, which is up to `DRAIN_TIMEOUT_MS`.
   */
  private isDraining(streamId: string, uploader: StreamUploader): boolean {
    return this.drainPromises.get(streamId)?.uploader === uploader;
  }

  public handleSegment(
    streamId: string,
    segmentIndex: number,
    duration: number,
    data: Buffer,
    /** The origin declared a break immediately before this segment. Applied only if the segment is taken. */
    discontinuity = false,
  ): SegmentResult {
    const uploader = this.activeStreams.get(streamId);
    if (!uploader) {
      return { accepted: false, reason: REJECT_UNKNOWN_STREAM };
    }

    // Recorded before every rejection below, because a segment arriving is evidence about the
    // publisher and the rejections below are verdicts about the payload. See `hasStalled`.
    this.streamIngestAt.set(streamId, this.clock.now());

    if (this.isDraining(streamId, uploader)) {
      return { accepted: false, reason: REJECT_DRAINING };
    }

    // Checked here because this is where the HTTP route, the SRS webhook and the OME puller converge,
    // and only the puller screened it. A non-finite duration reaches `#EXTINF` verbatim, so it buys
    // an unplayable playlist with postage, and it destroys the queue's backlog total: the total adds
    // on enqueue and subtracts when the job ends, `Infinity - Infinity` is `NaN`, and `Math.max`
    // then spreads that `NaN` across every stream in the process, permanently, with `/health` and
    // `/metrics` both reporting nothing wrong.
    if (!isUsableDuration(duration)) {
      return { accepted: false, reason: REJECT_UNUSABLE_DURATION };
    }

    // Segments arriving mean the engine is feeding this stream again. If it was just recovered after
    // a crash, cancel the pending finalize timer: an engine does not re-announce a session that
    // stayed open across the crash, so startStream never fires to clear the timer, and the stream
    // would otherwise be finalized as VOD mid-broadcast when it expires.
    const recoveryTimer = this.recoveryTimers.get(streamId);
    if (recoveryTimer) {
      recoveryTimer.cancel();
      this.recoveryTimers.delete(streamId);
      // Cancelling the timer makes this stream eligible for the stall signal again, so it needs a
      // fresh reading here and not only on the accept path below. A post-recovery puller re-pulls
      // from the start, so its first segments are duplicates, and the stream would otherwise rejoin
      // the signal carrying the reading it was given when recovery registered it.
      this.streamActivityAt.set(streamId, this.clock.now());
      // The stream is ordinary and live from here, and this is the path production actually takes to
      // get there: neither engine re-announces a session that stayed open across the crash, so
      // `startStream` never fires. Without arming the watchdog here, surviving one crash would remove
      // the orphan watchdog's protection for the rest of the broadcast.
      this.armStallReaper(streamId);
      this.logger.info(`[StreamOrchestrator] Segments resumed for ${streamId}; cancelled recovery finalize timer`);
    }

    const processed = this.processedSegments.get(streamId);
    if (processed?.has(segmentIndex)) {
      // Deliberately not counted as activity. A replayed index does no upload work and advances no
      // manifest, so a sender stuck on one index would otherwise look alive to the stall signal.
      return { accepted: true };
    }

    if (uploader.segmentQueue.size >= this.config.maxQueueSize) {
      return { accepted: false, reason: REJECT_QUEUE_FULL };
    }

    // Before the filter is told about this index, because the walk below asks the filter what it
    // holds and `add` may retire a whole generation of it.
    this.accountForTakenSegment(streamId, uploader, segmentIndex, processed);
    processed?.add(segmentIndex);
    this.streamActivityAt.set(streamId, this.clock.now());
    // Media is the answer to a disconnect, whatever a webhook said and in whatever order it arrived.
    // An `on_unpublish` for a publish session that has already been replaced lands after the
    // reconnect — it is a race between two webhooks and this service cannot order them — and cleared
    // here it costs nothing at all: it opened a window, and this segment closed it. That race is
    // mitigated at the layer that cannot be wrong about it. Naming the publish session on the
    // webhook is the proper answer and is a separate step.
    this.streamDisconnectedAt.delete(streamId);
    // The segment a returning encoder was being held open for. From here the ordinary window applies,
    // measured from this segment like any other. See `holdTheReaperForAFirstSegment`.
    this.resumeGraceUntil.delete(streamId);

    const reading = measureSegmentDuration(data, duration);
    this.noteFragmentLength(streamId, reading);
    if (this.withholdOpeningSegment(streamId, segmentIndex, reading)) {
      // Accepted, because the engine must not retry: the segment reached this service intact and
      // there is nothing for a redelivery to fix. The discontinuity that may have come with it is
      // withheld along with the segment rather than deferred onto the next one, because no manifest
      // names anything yet and a marker separating nothing from the first segment is noise.
      return { accepted: true };
    }

    // Carried on the segment rather than issued ahead of it, which is what the puller used to do. Every
    // path above returns without taking the segment, and a marker issued before them outlived its
    // segment and attached to the next one that was taken. A recovered stream reaches that constantly:
    // its duplicate filter is rebuilt from the restored manifest while its puller restarts at the top
    // of the origin's window, so the whole window comes back as duplicates. The marker also queued with
    // no regard for `maxQueueSize`, one job per poll for as long as the origin kept serving the segment
    // a full queue was refusing.
    if (discontinuity) {
      uploader.markDiscontinuity();
    }
    this.noteRejoinSequence(streamId, segmentIndex);
    this.noteHandedOver(streamId, segmentIndex);
    uploader.handleSegment(segmentIndex, this.mediaDuration(streamId, segmentIndex, duration, reading), data);
    return { accepted: true };
  }

  /** What this deployment asked the engine to cut at, and whether its stage has to deliver it. */
  private fragmentStage(): FragmentStage {
    return { configuredSeconds: this.config.fragmentSeconds, underLadder: this.config.ladder !== undefined };
  }

  /**
   * Fold one segment's measured length into what this stream has measured so far, and report the
   * verdict the moment there is one.
   *
   * ⛔ **Only a reading the segment's own timestamps produced.** A fallback reading is the engine's
   * declared duration, and SRS's claim was measured at 0.3205s against 0.2667s of media on
   * 2026-08-06. Counting those would report the same deployment differently depending on how
   * readable its bytes happened to be, which is the shape of instrument defect this whole comparison
   * exists to catch.
   *
   * Reported once because {@link watchFragment} returns a settled watch unchanged, so the only call
   * that changes the verdict is the one that settles it.
   */
  private noteFragmentLength(streamId: string, reading: SegmentDurationReading): void {
    if (reading.fellBackBecause !== null) {
      return;
    }

    const stage = this.fragmentStage();
    const before = this.fragmentWatches.get(streamId) ?? UNWATCHED_FRAGMENT;
    const after = watchFragment(before, reading.seconds, stage);
    this.fragmentWatches.set(streamId, after);

    const hasJustSettled = before.verdict.kind === FRAGMENT_UNDECIDED && after.verdict.kind !== FRAGMENT_UNDECIDED;
    if (!hasJustSettled) {
      return;
    }

    if (after.verdict.kind === FRAGMENT_MISMATCH) {
      this.logger.error(
        `[StreamOrchestrator] ${fragmentMismatchReport(streamId, after.verdict.measuredSeconds, stage)}`,
      );
    } else if (after.verdict.kind === FRAGMENT_PUBLISHER_GOP) {
      this.logger.warn(`[StreamOrchestrator] ${fragmentLengthNotice(streamId, after.verdict.measuredSeconds, stage)}`);
    }
  }

  /** Live streams whose segments are not the length this uploader dates them by. */
  private getFragmentMismatchStreams(): number {
    let mismatched = 0;
    for (const watch of this.fragmentWatches.values()) {
      if (watch.verdict.kind === FRAGMENT_MISMATCH) {
        mismatched++;
      }
    }
    return mismatched;
  }

  /**
   * The same streams on a stage with no ladder, where the publisher's keyframe interval decides the
   * segment, named with both lengths because the gap between them is what picks the remedy.
   */
  private getPublisherGopStreams(): PublisherGopStream[] {
    const { configuredSeconds } = this.fragmentStage();
    const segmentedByPublisher: PublisherGopStream[] = [];
    for (const [streamId, watch] of this.fragmentWatches) {
      if (watch.verdict.kind === FRAGMENT_PUBLISHER_GOP) {
        segmentedByPublisher.push({ streamId, configuredSeconds, measuredSeconds: watch.verdict.measuredSeconds });
      }
    }
    return segmentedByPublisher;
  }

  /**
   * Whether to hold this segment back rather than publish it, because the broadcast has not shown a
   * frame yet.
   *
   * **Only the opening, and only for a video stream.** A player fixes its codec set from the first
   * fragment it parses, so a broadcast whose first fragment carries no video plays as sound over a
   * blank picture for its whole length, with every video sample afterwards refused non-fatally. One
   * 209 second recording did exactly that, and its first four segments held 41 audio packets and no
   * video at all. Withholding them costs those seconds of audio and buys the picture. See
   * the `a-recording-that-opens-without-video-2026-08-09` measurement (kept outside the repository).
   *
   * ⛔ **It gives up at a ceiling, and that bound is the point rather than a detail.** A publisher
   * that sends no video ever, under a mediatype that says it will, would otherwise have its whole
   * broadcast withheld: a silent total outage caused by the guard, which is worse than the fault it
   * prevents. At the ceiling the broadcast is handed back with the original behaviour and an error
   * naming what a viewer will see.
   *
   * The engine's declared duration is what the ceiling counts, because a segment with no video has
   * no timestamps of its own to measure and the claim is the only reading there is.
   */
  private withholdOpeningSegment(streamId: string, segmentIndex: number, reading: SegmentDurationReading): boolean {
    const withheld = this.withheldOpeningSeconds.get(streamId);
    if (withheld === undefined) {
      return false;
    }

    if (reading.videoPackets > 0) {
      this.withheldOpeningSeconds.delete(streamId);
      return false;
    }

    // ⛔ Bytes this cannot read at all are published and leave the gate armed, rather than being
    // withheld as if they were videoless. An engine whose container this cannot parse would otherwise
    // have every segment held back, which is a fault with its own counter and a different remedy, and
    // the guard would be reporting a publisher that sends no frames. See `audioWithoutVideo`.
    if (reading.audioWithoutVideo === null) {
      return false;
    }

    const declared = isUsableDuration(reading.seconds) ? reading.seconds : 0;
    if (withheld + declared > WITHHOLD_OPENING_CEILING_SECONDS) {
      this.withheldOpeningSeconds.delete(streamId);
      this.logger.error(
        `[StreamOrchestrator] ${streamId} has produced no video in its first ${withheld}s, so segment ` +
          `${segmentIndex} is being published anyway. A viewer will get sound over a blank picture for ` +
          'the whole broadcast, and the recording it becomes will play the same way. The publisher is ' +
          'sending no frames',
      );
      return false;
    }

    this.withheldOpeningSeconds.set(streamId, withheld + declared);
    this.metrics.recordOpeningSegmentWithheld();
    this.logger.warn(
      `[StreamOrchestrator] Segment ${segmentIndex} of ${streamId} carries no video, so it is withheld ` +
        'rather than published: a player parsing it first would build no video buffer for the rest of ' +
        'the broadcast. Publishing resumes at the first segment carrying a frame',
    );
    return true;
  }

  /**
   * Record an index this stream has just taken, and report whatever the engine skipped to reach it.
   *
   * Reported rather than marked: the skipped sequences stay empty, and `ManifestManager` lists each of
   * them as an `#EXT-X-GAP` entry so the media behind the hole keeps its own numbers.
   *
   * ⛔ **The gap nobody reports.** `handleSegmentLoss` covers every loss the uploader is TOLD about,
   * and on the shipped SRS engine it is told about almost none: SRS posts each closed segment to the
   * webhook once and never retries, so everything it closed while this process was down is simply
   * absent. `ManifestManager` then publishes the arriving index at a sequence the width of the gap
   * above the last one, and derives its `#EXT-X-PROGRAM-DATE-TIME` from that, with no break in
   * front of it. That is a playlist promising a viewer media it does not name, and hls.js stalls on
   * one. The arriving index is the only evidence there is.
   *
   * Called where the segment is taken, which is the accept path and the withheld-opening path both:
   * a withheld segment reached this service intact and is never retried, so it accounts for itself.
   * A duplicate and every rejection leave the accounting alone, and on the SRS path a rejection is
   * followed by `handleSegmentLoss` for that same index.
   *
   * ⚠️ An index at or below the last one is the engine's counter restarting, not a gap, and it is
   * already answered where it shows: `ManifestManager.placeInBroadcast` re-anchors the numbering and
   * the dating forwards and marks the segment it lands on. The accounting follows the restart down,
   * so a real gap inside the new run is still seen.
   *
   * Deliberately does not touch `streamActivityAt`. The arriving segment refreshes it on the accept
   * path one line along, and a loss is not progress. See `handleSegmentLoss`.
   */
  private accountForTakenSegment(
    streamId: string,
    uploader: StreamUploader,
    segmentIndex: number,
    processed: RecentSegmentIndexes | undefined,
  ): void {
    const lastAccounted = this.lastAccountedIndex.get(streamId);
    this.lastAccountedIndex.set(streamId, segmentIndex);

    if (lastAccounted === undefined || segmentIndex <= lastAccounted + 1) {
      return;
    }

    const lost = this.unaccountedInteriorCount(lastAccounted, segmentIndex, processed);
    if (lost === 0) {
      return;
    }

    this.segmentLossAt.set(streamId, this.clock.now());
    this.metrics.recordSegmentsLost(lost);
    // Handed over before this segment's own upload is queued, so the marker lands on this segment
    // rather than on whichever one happens to follow it. `segmentQueue` runs at concurrency 1.
    uploader.handleInferredSegmentLoss(lastAccounted, segmentIndex, lost);
  }

  /**
   * How many indexes strictly between the two this stream never took.
   *
   * The duplicate filter is the record of what it did take, and it answers in O(1) without being
   * iterated, so the walk costs one lookup per index in the gap and never anything per index in the
   * broadcast. It matters because an out-of-order arrival leaves a hole that a later index fills:
   * asking the filter is what keeps that from being reported as a loss.
   *
   * ⛔ Past the filter's own window the walk is skipped and the whole interior is counted. An index
   * is only guaranteed to be remembered for `segmentDedupWindow` further ones, so beyond that a
   * "not held" is the filter having forgotten rather than an answer, and a gap that wide is one no
   * redelivery could have filled anyway.
   */
  private unaccountedInteriorCount(
    lastAccounted: number,
    arriving: number,
    processed: RecentSegmentIndexes | undefined,
  ): number {
    const interior = arriving - lastAccounted - 1;
    if (processed === undefined || interior > this.config.segmentDedupWindow) {
      return interior;
    }

    let unaccounted = 0;
    for (let index = lastAccounted + 1; index < arriving; index += 1) {
      if (!processed.has(index)) {
        unaccounted += 1;
      }
    }
    return unaccounted;
  }

  /**
   * How much media this segment holds, preferring the segment over whatever the engine said about it.
   *
   * Substituted here rather than in either engine, because this is where the HTTP route, the SRS
   * webhook and the OME puller converge, and the engine that was measured lying about it is not
   * special: what a manifest promises a viewer should come from the media in every case.
   *
   * @see measureSegmentDuration for the measurement, and what SRS declares instead
   */
  private mediaDuration(
    streamId: string,
    segmentIndex: number,
    declared: number,
    reading: SegmentDurationReading,
  ): number {
    if (reading.fellBackBecause === null) {
      return reading.seconds;
    }

    this.metrics.recordSegmentDurationUnread();
    // Once per stream, not once per segment. At a 0.25 s segment this path runs four times a
    // second for the length of a broadcast, and an engine whose segments are never readable is one
    // fact about that engine rather than thousands about its segments.
    if (!this.unreadDurationReported.has(streamId)) {
      this.unreadDurationReported.add(streamId);
      this.logger.warn(segmentDurationUnread(streamId, segmentIndex, declared, reading.fellBackBecause));
    }
    return reading.seconds;
  }

  /**
   * Segments the engine could not fetch from its origin, `firstIndex` through `firstIndex + count - 1`,
   * so they never reached `handleSegment` and no upload was ever attempted.
   *
   * Deliberately not recorded as stream activity. A stream that only loses segments is not making
   * progress, and refreshing the clock here would hide a stall behind the very losses causing it.
   */
  public handleSegmentLoss(streamId: string, firstIndex: number, count: number): boolean {
    const uploader = this.activeStreams.get(streamId);
    if (!uploader) {
      // Answered rather than swallowed, so the caller can hold its position instead of stepping over
      // indexes nobody recorded. A stream can leave `activeStreams` between a puller's fetch and its
      // report, through a drain, a recovery timeout or a re-announce.
      return false;
    }

    // Same window and same answer as `handleSegment`. An announcement queued behind a resolved
    // `segmentQueue.onIdle()` lands on a manifest that is already committed, and the state it persists
    // on the way through restores a recovery entry the drain has deleted.
    if (this.isDraining(streamId, uploader)) {
      return false;
    }

    this.segmentLossAt.set(streamId, this.clock.now());
    // ⛔ What keeps one hole from becoming two breaks. The OME puller reports a gap and then delivers
    // the index behind it, and without this the arrival would infer the very gap the puller had just
    // announced. Forwards only, unlike an arrival: an arrival is where the engine's counter is now,
    // and a report is about a range, so a report about older indexes is not news about the position.
    this.accountForReportedLoss(streamId, firstIndex + count - 1);
    this.metrics.recordSegmentsLost(count);
    uploader.handleSegmentLoss(firstIndex, count);
    return true;
  }

  /** @param throughIndex the last index the report covers, which nothing will deliver now. */
  private accountForReportedLoss(streamId: string, throughIndex: number): void {
    const lastAccounted = this.lastAccountedIndex.get(streamId);
    this.lastAccountedIndex.set(
      streamId,
      lastAccounted === undefined ? throughIndex : Math.max(lastAccounted, throughIndex),
    );
  }

  /**
   * Push the pending recovery finalize back, because the engine is still working on this stream.
   * Answers whether there was one to push, so a caller cannot mistake a no-op for a deferral.
   *
   * The timer's only other input is a segment arriving, and after a crash the engine that would send
   * one is being waited on too. A pull-based engine restarts its puller immediately and then retries a
   * silent origin for its own patience window, 60s by default, which is the same 60s this timer runs
   * on. An OME restart slower than that finalized a broadcast whose publisher never went away, with
   * the puller mid-retry when it happened.
   *
   * Each call buys one more `recoveryTimeout`, and nothing renews it but the engine, so the total
   * deferral is bounded by how long the engine keeps trying. When it gives up it stops the stream
   * itself, and if it dies instead the timer arrives on its own one timeout later.
   *
   * Deliberately not recorded as stream activity, which is a choice rather than a guarantee: a stream
   * holding a recovery timer is excluded from `getMsSinceStreamActivity` anyway, and both paths that
   * end recovery set a fresh reading, so recording it here would be unobservable. It stays this way
   * because a puller polling an origin that answers nothing is not progress, but no test guards it,
   * because none can.
   */
  public keepAlive(streamId: string): boolean {
    const pending = this.recoveryTimers.get(streamId);
    if (!pending) {
      return false;
    }

    pending.cancel();
    this.recoveryTimers.set(streamId, this.scheduleRecoveryFinalize(streamId));
    return true;
  }

  public async stopStream(streamId: string): Promise<void> {
    const recoveryTimer = this.recoveryTimers.get(streamId);
    if (recoveryTimer) {
      recoveryTimer.cancel();
      this.recoveryTimers.delete(streamId);
    }

    // The broadcast is ending on this path, so the watchdog for it ending on no path has nothing left
    // to do. A reap that fired afterwards would commit a second VOD manifest over the one this stop
    // published, which is the same waste a doubled drain causes.
    this.stallReapers.get(streamId)?.cancel();
    this.stallReapers.delete(streamId);

    // A stop already running is the answer to this one, but only when it is draining the same session.
    // Every caller in the engines fires and forgets, and two of them sit next to each other: a puller
    // that halts calls this, and the closing that follows calls it again. A second drain of one
    // uploader finalizes it twice, committing a second VOD manifest and rewriting the feed entry the
    // first one published, which is postage spent for nothing.
    //
    // Matched on the uploader rather than the id, because those stop being the same thing the moment a
    // reconnect registers a replacement under that id, and stay different for as long as the outgoing
    // drain runs, up to DRAIN_TIMEOUT_MS. Answering the replacement's own stop with its predecessor's
    // drain never finalizes the replacement at all: its catalog entry stays live for a broadcast that
    // ended, it holds the id in `activeStreams` with no puller, and the stall signal reports it for the
    // life of the process. That is a lost VOD where the duplicate above is only a wasted one.
    const uploader = this.activeStreams.get(streamId);
    const inFlight = this.drainPromises.get(streamId);
    if (inFlight && inFlight.uploader === uploader) {
      return inFlight.promise;
    }

    const drainPromise = this.performDrain(streamId);
    this.drainPromises.set(streamId, { uploader, promise: drainPromise });

    try {
      await drainPromise;
    } finally {
      // Only if this drain still owns the entry. A replacement's drain overwrites it while this one is
      // still running, and clearing that would hide a live drain from the stall signal.
      if (this.drainPromises.get(streamId)?.promise === drainPromise) {
        this.drainPromises.delete(streamId);
      }
    }
  }

  public async recoverStreams(): Promise<string[]> {
    const activeIds = this.recoveryStore.listActive();
    const recovered = activeIds.length === 0 ? this.reportNothingToRecover() : this.recoverEach(activeIds);

    // Logged at boot; the health signal itself reads the directory at every snapshot, so the alarm
    // survives a restart AND clears the moment an operator repairs or removes the file. Caching the
    // count here is how a deployment once stayed degraded for hours after the file was gone, until a
    // container restart re-ran this line (found live 2026-08-27).
    const quarantined = this.recoveryStore.listQuarantined().length;
    if (quarantined > 0) {
      this.logger.error(
        `[StreamOrchestrator] ${quarantined} recovery entries are in quarantine: each one is ` +
          'a broadcast that cannot be finalized until the file is repaired by hand',
      );
    }

    return recovered;
  }

  private reportNothingToRecover(): string[] {
    this.logger.info('[StreamOrchestrator] No streams to recover');
    return [];
  }

  private recoverEach(activeIds: string[]): string[] {
    this.logger.info(`[StreamOrchestrator] Recovering ${activeIds.length} stream(s)...`);

    const recovered: string[] = [];

    for (const fileId of activeIds) {
      const entry = this.recoveryStore.read(fileId);

      if (entry.kind === RECOVERY_ENTRY_MISSING) {
        continue;
      }

      // ⛔ Deleting it was the whole of the old handling, and it is the one action nothing can take
      // back. The entry is the only record the broadcast was live, so removing it strands the
      // recording unfinalized, leaves its catalog entry saying `live` for good, and destroys the
      // bytes an operator could have repaired. Keep them, and say so through /health.
      if (entry.kind === RECOVERY_ENTRY_UNREADABLE) {
        this.recoveryStore.quarantine(fileId);
        continue;
      }

      const state = entry.state;

      if (!state.streamId) {
        // Parseable JSON but not a stream state — the state dir can hold other files
        // (e.g. the catalog feed index). Skip it; never delete what recovery does not own.
        this.logger.warn(`[StreamOrchestrator] Skipping non-stream state file: ${fileId}`);
        continue;
      }

      // ⛔ Two tiers, and the difference is ownership. Above: a file recovery does not own, left alone.
      // Here: a file that claims to be a broadcast and cannot be rebuilt into one. That is as lost as
      // an entry nobody could parse, so it takes the same route. Before this, it threw inside recovery,
      // was caught, and stayed on disk as an ordinary `.json`, which meant `listActive` handed it back
      // on every boot to fail in the same place while `quarantinedRecoveryEntries` — the one signal
      // `deriveHealthStatus` treats as permanent — stayed at zero. The quarantine used to cover
      // only the entry that fails to parse.
      if (!isRebuildableStreamState(state)) {
        this.logger.error(
          `[StreamOrchestrator] Recovery entry ${fileId} is a stream state that cannot be rebuilt ` +
            '(its segment list is missing or is not an array); quarantining it so it is not retried forever',
        );
        this.recoveryStore.quarantine(fileId);
        continue;
      }

      // One entry that cannot be rebuilt costs one broadcast, not every broadcast behind it in the
      // list. Anything thrown here used to escape the loop, so the remaining entries were never
      // read at all while staying on disk still reporting as active.
      try {
        recovered.push(this.recoverStream(state));
      } catch (error) {
        this.errorHandler.handleError(error, `StreamOrchestrator.recoverStreams - ${state.streamId}`);
      }
    }

    return recovered;
  }

  /** Rebuild one stream from its persisted state, register it as live, and return its id. */
  private recoverStream(state: StreamState): string {
    // RecoveryStore files an entry under its escaped id (live/stream → live%2Fstream) and lists it
    // back decoded, but an entry saved before ids were escaped is still filed under the old flattened
    // name (live_stream) and lists back as that. The real streamId lives inside the state. Key the
    // live maps by the real id so incoming segments (handleSegment looks up the real id) actually
    // match this recovered stream — otherwise the recovery timer can never be cancelled and the
    // stream is always VOD-ed at the timeout.
    const streamId = state.streamId;

    // Reinstate the ladder from what was persisted, not from the current ABR_LADDER: a rung that was
    // mid-stream keeps the group and topic its siblings already published under, even if the ladder
    // has been reconfigured since.
    // Restored before the ladder is reinstated, because the ladder record is written from it: a rung
    // recovered from an entry that predates the anchor has no start of its own, and taking one now is
    // the same late-but-honest reading `readPersistedLadder` takes.
    const anchor: BroadcastAnchor = state.anchor ?? {
      startedAtMs: this.wallClock(),
      fragmentSeconds: this.config.fragmentSeconds,
    };
    const base = state.ladder ? baseStreamId(streamId, state.ladder.rung.name) : null;
    // What the broadcast's rungs decide their dating against, which for a ladder is the ladder's own
    // record rather than this rung's copy. This rung's uploader still dates from its own `anchor`.
    let sharedAnchor = anchor;

    if (state.ladder && base !== null) {
      // ⛔⛔ **The ladder's record, when there is one for this group, and never the last rung
      // recovered.** A rung's own anchor holds only the epochs it placed itself on top of what it had
      // when its session started, so a ladder rebuilt rung by rung from their own copies took the
      // dating of whichever rung happened to be recovered last. A line a sibling minted for a return
      // still in progress vanished with it, and the rung that then came back had nothing to join. The
      // record is the one every rung's re-anchoring was written to, so it holds all of them.
      //
      // Written back to disk rather than only read into memory. The recovery entry and the group
      // store are two records of one fact and either can be the survivor: a rung that finalized
      // cleared its entry and left the group behind, and an entry an operator restores by hand
      // arrives with no group on disk at all, which is the case this rung's own anchor is kept for.
      const remembered = this.ladderGroups.get(base) ?? this.config.ladderGroupStore?.load(base) ?? null;
      const ladder: RememberedLadder =
        remembered !== null && remembered.group === state.ladder.group
          ? { ...remembered, startedAtMs: remembered.startedAtMs ?? anchor.startedAtMs }
          : { group: state.ladder.group, startedAtMs: anchor.startedAtMs, epochs: anchor.epochs };
      this.rememberLadder(base, ladder);
      this.streamBases.set(streamId, base);
      this.noteRungInLadder(streamId, base);
      sharedAnchor = this.anchorOf(ladder);
    }

    const datingKey = this.datingKeyOf(streamId, base);
    this.broadcastAnchors.set(datingKey, sharedAnchor);

    // Routed from the persisted rung name rather than from a fresh ladder match, so a recovered rung
    // resumes on the node that has been paying for it. If the ladder was reconfigured while this
    // stream was down, the pool warns and routes it to the coordinator rather than dropping a ladder
    // its siblings are still publishing.
    const publisher = state.ladder ? this.publishers.forRung(state.ladder.rung.name) : this.publishers.coordinator();

    const uploader = new StreamUploader({
      publisher,
      streamCatalog: this.streamCatalog,
      ladderRegistry: this.config.ladderRegistry,
      ladderMarkers: this.config.ladderMarkers,
      recoveryStore: this.recoveryStore,
      streamKey: this.config.streamKey,
      redundancyLevel: this.config.segmentRedundancy,
      streamId: state.streamId,
      streamTopic: state.streamRawTopic,
      mediatype: state.mediatype,
      ladder: state.ladder,
      anchor,
      dating: this.datingFor(datingKey, base, state.streamId),
      restoreState: {
        streamRawTopic: state.streamRawTopic,
        socIndex: state.socIndex,
        segments: state.segments,
        hlsHeaders: state.hlsHeaders,
        isFirstSegmentReady: state.isFirstSegmentReady,
        isFirstManifestReady: state.isFirstManifestReady,
        pendingDiscontinuity: state.pendingDiscontinuity,
        bitrate: state.bitrate,
        anchor: state.anchor,
        // ⛔ Carried for the same reason the anchor is, and it is load-bearing:
        // a recovered session never reads its feed head (`topicOutlivesThisSession`
        // is false for one), so this entry is the only record of how far the
        // numbering it is resuming had already got. Dropping it republishes the
        // broadcast from a media sequence viewers were handed minutes ago.
        sequenceOffset: state.sequenceOffset,
        // Carried for exactly that reason too: the recording this session finalizes opens with the
        // media that was on the feed before it, and a recovered session cannot re-read it, because
        // by now the head is its own live playlist. See `ManifestManager.inherit`.
        inherited: state.inherited,
        // Carried because the crash can land in the one interval where this is set: between an
        // encoder announcing its return and the first segment of that return arriving, which is an
        // interval in which nothing is being uploaded. Dropped, the returning media is published as
        // a continuation of what came before the outage, with no break and the old dating.
        resumingAfterReconnect: state.resumingAfterReconnect,
      },
      metrics: this.metrics,
      // From the entry rather than from a fresh lookup: nothing re-announces a recovered stream, so
      // this is the only surviving record of which declaration it belongs to. Absent on an entry
      // written before admin mode, and on every entry written outside it.
      admin: this.adminReportingFor(state.adminStreamId),
    });

    if (state.ladder || (state.adminStreamId && this.config.adminApi)) {
      this.sharedFeedTopics.set(uploader, state.streamRawTopic);
    }

    this.activeStreams.set(streamId, uploader);
    this.streamActivityAt.set(streamId, this.clock.now());
    this.streamIngestAt.set(streamId, this.clock.now());

    // Rebuilt from the restored manifest, and bounded the same way a live stream's is. The oldest
    // indexes of a long broadcast are dropped, which costs nothing: what a resumed puller can
    // re-deliver is whatever the origin still has in its playlist window, never the whole stream.
    const processed = this.newDuplicateFilter();
    for (const segment of state.segments) {
      processed.add(segment.index);
    }
    this.processedSegments.set(streamId, processed);

    // Where the accounting resumes, so the segments the engine closed while this process was down
    // are inferred as the loss they are. An entry holding nothing seeds nothing: there is no index
    // to measure from, and the engine's counter is wherever it happens to be, so the first arrival
    // after such a recovery must infer no gap at all.
    const newest = newestRestoredIndex(state.segments);
    if (newest !== null) {
      this.lastAccountedIndex.set(streamId, newest);
    }

    // Only where the crash beat the first manifest. A restored manifest that already names a segment
    // is one players have been served, and their codec sets are fixed whatever this stream does next,
    // so withholding here would lose media and change nothing a viewer sees.
    if (state.mediatype === MEDIA_TYPE_VIDEO && state.segments.length === 0) {
      this.withheldOpeningSeconds.set(streamId, 0);
    }

    this.recoveryTimers.set(streamId, this.scheduleRecoveryFinalize(streamId));

    this.logger.info(
      `[StreamOrchestrator] Recovered stream ${streamId} with ${state.segments.length} segments, ` +
        `waiting ${this.config.recoveryTimeout}ms for engine reconnect`,
    );

    return streamId;
  }

  /**
   * Watch a live stream for an engine that stops feeding it and never comes back.
   *
   * An engine that dies does not send `on_unpublish`, so nothing tells this process the broadcast is
   * over. Before this, such a stream was held in `activeStreams` for the life of the process:
   * `/health` answered `degraded` with `segment_stall` forever, its catalog entry stayed live for a
   * broadcast that had ended, and no VOD was ever published. Detection was already right and there
   * was no way out of it but a restart by hand.
   *
   * **The window is `orphanReapMs` (ORPHAN_REAP_MS), deliberately its own value** rather than
   * `segmentStallMs`, a health reporting threshold at half of it, or `recoveryTimeout`, which is tuned
   * for how fast a restarted process gives up on restored streams. Both shipped engines retry for
   * 60 s, and this window is sized against that.
   *
   * Rearms itself rather than being reset per segment, so a stream feeding at four segments a second
   * costs one timer rather than four cancellations a second, and a healthy stream is only looked at
   * once per window.
   */
  private armStallReaper(streamId: string): void {
    this.stallReapers.get(streamId)?.cancel();
    this.stallReapers.set(streamId, this.scheduleStallReap(streamId, this.config.orphanReapMs));
  }

  /**
   * Make sure this stream has a watchdog, without giving it a fresh window.
   *
   * ⛔⛔ **The distinction from {@link armStallReaper} is a whole window of a dead broadcast.** That
   * one cancels and sleeps `orphanReapMs` from now, so the earliest it can reap is a full window
   * later however long the stream has already been silent. Calling it on an encoder's return would
   * hand every reconnect a fresh sixty seconds, and an encoder that reconnects every few seconds and
   * never sends a frame would hold a recording with no media in it open for as long as it kept
   * trying. The already-armed timer needs no help: it re-derives the deadline
   * from {@link windowStartOf} when it wakes, so it either reaps or sleeps exactly the remainder.
   *
   * The arm is for the state that should not occur: a live session with no watchdog is the unreaped
   * orphan again.
   */
  private ensureStallReaperArmed(streamId: string): void {
    if (!this.stallReapers.has(streamId)) {
      this.armStallReaper(streamId);
    }
  }

  private scheduleStallReap(streamId: string, delayMs: number): Timer {
    return this.clock.setTimer(() => {
      this.stallReapers.delete(streamId);

      const ingestAt = this.streamIngestAt.get(streamId);
      // The stream left the live maps while this was pending, so there is nothing to reap. Retiring
      // and stopping both cancel the timer, so reaching here means the entry went without either.
      if (ingestAt === undefined) {
        return;
      }

      // A stream holding a recovery timer is that timer's business, not this one's. The two can be
      // armed together, when a held rung resumed by `resumeHeldRungs` is still waiting on a recovery
      // timer, and this keeps them from finalizing it twice.
      if (this.recoveryTimers.has(streamId)) {
        return;
      }

      const idleMs = this.clock.now() - ingestAt;
      const windowMs = this.clock.now() - (this.windowStartOf(streamId) ?? ingestAt);
      if (windowMs < this.config.orphanReapMs) {
        // Fed or returned to since this was armed, so the window restarts from that rather than from
        // now. Sleeping exactly the remainder is what keeps the check off the per-segment path.
        this.stallReapers.set(streamId, this.scheduleStallReap(streamId, this.config.orphanReapMs - windowMs));
        return;
      }

      // The window is up but an encoder has announced itself since the last segment and its first one
      // has not arrived yet. Ending the broadcast here leaves it connected and publishing into a
      // stream id nothing holds any more, because it will not announce again. See
      // {@link holdTheReaperForAFirstSegment} for why this cannot be used to hold a dead broadcast
      // open: the grace is capped at the window's deadline, not measured from each announce.
      const graceUntil = this.resumeGraceUntil.get(streamId);
      if (graceUntil !== undefined && this.clock.now() < graceUntil) {
        this.stallReapers.set(streamId, this.scheduleStallReap(streamId, graceUntil - this.clock.now()));
        return;
      }

      this.logReap(streamId, idleMs);
      this.metrics.recordStreamReaped();
      void this.stopStream(streamId).catch((error) =>
        this.errorHandler.handleError(error, `StreamOrchestrator.stallReap - ${streamId}`),
      );
    }, delayMs);
  }

  /**
   * Say why the reaper is ending this broadcast, at the level the cause deserves.
   *
   * ⛔ **On SRS this is how every ordinary broadcast ends**, so it must not read as a fault. An
   * `on_unpublish` only records the disconnect in {@link streamDisconnectedAt} and the reconnect window
   * does the rest. Until 2026-09-24 both causes shared one warning that said the engine may have died,
   * and the test stage wrote four of them at every clean end of a four-rung ladder while SRS had
   * reported each rung leaving. The warning stays for the case that earns it: an engine that stopped
   * delivering and never reported a disconnect at all.
   */
  private logReap(streamId: string, idleMs: number): void {
    if (this.streamDisconnectedAt.has(streamId)) {
      this.logger.info(
        `[StreamOrchestrator] The encoder feeding ${streamId} left and did not come back within the ` +
          `${Math.round(this.config.orphanReapMs / 1000)}s reconnect window, so its broadcast ends here and ` +
          'is finalized as a VOD',
      );
      return;
    }

    const returnedAt = this.streamReturnedAt.get(streamId);
    if (this.cameBackSinceLastMedia(streamId) && returnedAt !== undefined) {
      this.logger.warn(
        `[StreamOrchestrator] The encoder feeding ${streamId} came back ` +
          `${Math.round((this.clock.now() - returnedAt) / 1000)}s ago and delivered no segment since, ` +
          `${Math.round(idleMs)}ms after its last one, so its broadcast ends here and is finalized as a VOD`,
      );
      return;
    }

    this.logger.warn(
      `[StreamOrchestrator] No segments for ${streamId} in ${Math.round(idleMs)}ms and no disconnect was ` +
        'ever reported, so its engine stopped delivering without saying so. Finalizing it as a VOD',
    );
  }

  /** If the engine never reconnects, finalize the recovered stream as a VOD rather than hold it live. */
  private scheduleRecoveryFinalize(streamId: string): Timer {
    return this.clock.setTimer(() => {
      this.recoveryTimers.delete(streamId);
      this.logger.info(`[StreamOrchestrator] Recovery timeout for ${streamId}, finalizing as VOD`);
      void this.stopStream(streamId).catch((error) =>
        this.errorHandler.handleError(error, `StreamOrchestrator.recoveryTimeout - ${streamId}`),
      );
    }, this.config.recoveryTimeout);
  }

  private newDuplicateFilter(): RecentSegmentIndexes {
    return new RecentSegmentIndexes(this.config.segmentDedupWindow);
  }

  public getQueuePressure(streamId: string): QueuePressure {
    const uploader = this.activeStreams.get(streamId);
    if (!uploader) {
      return PRESSURE_LOW;
    }

    const ratio = uploader.segmentQueue.size / this.config.maxQueueSize;
    if (ratio > 0.8) {
      return PRESSURE_HIGH;
    }
    if (ratio > 0.5) {
      return PRESSURE_MEDIUM;
    }
    return PRESSURE_LOW;
  }

  public getOverallQueuePressure(): QueuePressure {
    let worst: QueuePressure = PRESSURE_LOW;
    for (const streamId of this.activeStreams.keys()) {
      const pressure = this.getQueuePressure(streamId);
      if (pressure === PRESSURE_HIGH) {
        return PRESSURE_HIGH;
      }
      if (pressure === PRESSURE_MEDIUM) {
        worst = PRESSURE_MEDIUM;
      }
    }
    return worst;
  }

  public getActiveStreamCount(): number {
    return this.activeStreams.size;
  }

  public getStaleManifestStreamCount(): number {
    return this.getStaleManifestStreamIds().length;
  }

  private getStaleManifestStreamIds(): string[] {
    return this.streamIdsWhere((uploader) => uploader.hasStaleLiveManifest());
  }

  private getSegmentFailingStreamIds(): string[] {
    return this.streamIdsWhere((uploader) => uploader.getConsecutiveSegmentFailures() > 0);
  }

  private streamIdsWhere(matches: (uploader: StreamUploader) => boolean): string[] {
    const streamIds: string[] = [];
    for (const [streamId, uploader] of this.activeStreams) {
      if (matches(uploader)) {
        streamIds.push(streamId);
      }
    }
    return streamIds;
  }

  public getMaxConsecutiveManifestFailures(): number {
    let worst = 0;
    for (const uploader of this.activeStreams.values()) {
      worst = Math.max(worst, uploader.getConsecutiveManifestFailures());
    }
    return worst;
  }

  public getMaxConsecutiveSegmentFailures(): number {
    let worst = 0;
    for (const uploader of this.activeStreams.values()) {
      worst = Math.max(worst, uploader.getConsecutiveSegmentFailures());
    }
    return worst;
  }

  /**
   * How long this service has been unable to write the state it needs to survive a restart, from the
   * oldest unresolved failure across all three stores. `null` while every write is landing.
   *
   * One signal for three stores because it is one fact: they write into the same `STATE_DIR`, so a
   * full disk, a read-only mount or a permissions change takes out all of them, and the operator's
   * next move is the same whichever it was. What follows a restart differs, a stream resuming from
   * stale segments, a catalog feed forked at an occupied index, or a broadcast handed a second
   * ladder group and therefore a second catalog entry, and none of it is visible until the restart
   * happens.
   *
   * The ladder groups joined this in 2026-09-16, having been the one store with no alarm. A
   * directory with mixed ownership is the realistic way to lose that one alone, and a container job
   * running as root is how a state directory acquires one.
   */
  public getMsSinceStatePersistFailed(): number | null {
    let oldest = this.streamCatalog.getMsSinceIndexSaveFailed();
    const ladderGroups = this.config.ladderGroupStore?.getMsSinceSaveFailed() ?? null;
    if (ladderGroups !== null && (oldest === null || ladderGroups > oldest)) {
      oldest = ladderGroups;
    }
    for (const uploader of this.activeStreams.values()) {
      const age = uploader.getMsSinceStatePersistFailed();
      if (age !== null && (oldest === null || age > oldest)) {
        oldest = age;
      }
    }
    return oldest;
  }

  /**
   * How long the longest-waiting live stream has been absent from the catalog, so the worst stream
   * sets the number. `null` while every one of them is listed.
   *
   * On the wall clock rather than `this.clock`, because the instant belongs to the uploader and the
   * uploader has no clock seam. Nothing compares it against a faked time.
   */
  public getMsSinceCatalogAnnounceFailed(): number | null {
    let oldest: number | null = null;
    for (const uploader of this.activeStreams.values()) {
      const age = uploader.getMsSinceCatalogAnnounceFailed();
      if (age !== null && (oldest === null || age > oldest)) {
        oldest = age;
      }
    }
    return oldest;
  }

  /**
   * Age of the least recently active stream that is expected to be producing segments right now, so
   * one busy stream cannot mask a dead sibling. `null` when no stream qualifies.
   *
   * A draining stream is excluded because a drain legitimately accepts no segments for up to
   * `DRAIN_TIMEOUT_MS`, and a stream awaiting a post-crash reconnect is excluded because its
   * recovery timer is already the control for never coming back.
   *
   * A stream whose encoder has disconnected is excluded for the same reason, until the encoder
   * announces its return or its next segment lands: the stall reaper is the control for an encoder
   * that never comes back, and it finalizes the recording when the reconnect window is up. On SRS a
   * disconnect and the window after it are how every broadcast ends, so counted here, one stream
   * waiting out its window read `segment_stall` for the whole service and the stage read blocked
   * while every other stream on it was live.
   */
  public getMsSinceStreamActivity(): number | null {
    const now = this.clock.now();
    let oldest: number | null = null;

    for (const [streamId, uploader] of this.activeStreams) {
      // Matched on the uploader for the reason `isDraining` is: a reconnect registers a replacement
      // under the id its predecessor's drain is still keyed by, and that replacement is live and has
      // to stay answerable. Excluding by id alone hid a broadcasting stream from this signal for as
      // long as the outgoing finalize took, which is up to `DRAIN_TIMEOUT_MS`.
      if (
        this.isDraining(streamId, uploader) ||
        this.recoveryTimers.has(streamId) ||
        this.streamDisconnectedAt.has(streamId)
      ) {
        continue;
      }
      const activityAt = this.streamActivityAt.get(streamId);
      // Unreachable: an id enters `activeStreams` and this map together, and `retireSession` clears both.
      if (activityAt === undefined) {
        continue;
      }
      const age = now - activityAt;
      if (oldest === null || age > oldest) {
        oldest = age;
      }
    }

    return oldest;
  }

  public getSegmentStallMs(): number {
    return this.config.segmentStallMs;
  }

  /**
   * Whether a session that is not finalizing holds this id, or, for a ladder's source, any rung of it.
   *
   * What the publish webhook asks before it refuses a new broadcast on a batch that cannot be stamped:
   * an encoder back inside the reap window, or one taking over a live session, resumes a broadcast
   * this answers true for, and that is never cut. A session already finalizing is not held, because a
   * publish on its id starts a broadcast of its own. See `PostageRecheck`.
   */
  public holdsBroadcast(streamId: string): boolean {
    const isHeld = (id: string) => {
      const uploader = this.activeStreams.get(id);
      return uploader !== undefined && !this.isDraining(id, uploader);
    };
    return isHeld(streamId) || [...this.streamBases].some(([rung, base]) => base === streamId && isHeld(rung));
  }

  /**
   * What became of a stream, for the caller `POST /stream/stop` answered `202` to.
   *
   * A stop is answered before the drain runs, because a drain has `DRAIN_TIMEOUT_MS` to finish and no
   * media server's webhook will wait five minutes for one. That is why the outcome has to be readable
   * afterwards: until it was, a finalize that never published and one that did were the same event at
   * every layer, since `drainUploader` caught its own failure and returned normally.
   */
  public getStreamStatus(streamId: string): StreamStatusReport {
    const live = this.activeStreams.get(streamId);
    // Matched on the uploader, not the id, for the reason `isDraining` and `getMsSinceStreamActivity`
    // both are: a reconnect registers a replacement under the id its predecessor's drain is still
    // keyed by, and a drain of the predecessor is not a stop of the successor. Matching on the id
    // alone answered `draining` for up to DRAIN_TIMEOUT_MS about a stream that was broadcasting, while
    // `/stream/segment` accepted its segments instead of returning the 409 a draining stream gets.
    if (live && this.isDraining(streamId, live)) {
      return { streamId, state: STREAM_LIFECYCLE_DRAINING };
    }
    if (live) {
      return { streamId, state: STREAM_LIFECYCLE_LIVE };
    }
    // No live session under this id, so a drain still running here is the only session there is.
    if (this.drainPromises.has(streamId)) {
      return { streamId, state: STREAM_LIFECYCLE_DRAINING };
    }

    this.sweepStopOutcomes();
    return this.stopOutcomes.get(streamId)?.report ?? { streamId, state: STREAM_LIFECYCLE_UNKNOWN };
  }

  private recordStopOutcome(outcome: StreamStatusReport): void {
    this.sweepStopOutcomes();
    this.stopOutcomes.set(outcome.streamId, { report: outcome, recordedAt: this.clock.now() });
    if (outcome.state === STREAM_LIFECYCLE_FAILED) {
      this.metrics.recordStreamFailed();
    }
    // A finalize is counted by the uploader that published it, where `notifyStop`'s memoization makes
    // it exactly once. Counting it here as well would count a replaced session twice, and would count
    // a stop that published nothing as a VOD.
  }

  /**
   * Everything `/metrics` reports. The counters outlive their streams, and the three gauges below are
   * readings taken here, at scrape time, because they can go down and a counter never does.
   */
  public getMetricsSnapshot(): MetricsSnapshot {
    let queueDepth = 0;
    let queueBacklogSeconds = 0;
    for (const uploader of this.activeStreams.values()) {
      queueDepth += uploader.segmentQueue.size;
      queueBacklogSeconds = Math.max(queueBacklogSeconds, uploader.getQueuedSeconds());
    }

    return {
      ...this.metrics.getCounters(),
      activeStreams: this.activeStreams.size,
      queueDepth,
      queueBacklogSeconds,
    };
  }

  /**
   * Swept on every write and on every read, because the ordinary end of a broadcast is a stream that
   * stops and is never asked about again. Expiring lazily on read alone would therefore expire nothing
   * on exactly the path that creates entries, leaving one per stream id ever stopped.
   */
  private sweepStopOutcomes(): void {
    const now = this.clock.now();
    for (const [streamId, retained] of this.stopOutcomes) {
      if (now - retained.recordedAt > this.stopOutcomeTtlMs) {
        this.stopOutcomes.delete(streamId);
      }
    }
  }

  /**
   * Age of the most recent reported loss across registered streams, so the freshest one sets the
   * number. `null` when none has been reported.
   */
  public getMsSinceSegmentLoss(): number | null {
    const now = this.clock.now();
    let freshest: number | null = null;

    for (const streamId of this.activeStreams.keys()) {
      const lossAt = this.segmentLossAt.get(streamId);
      if (lossAt === undefined) {
        continue;
      }
      const age = now - lossAt;
      if (freshest === null || age < freshest) {
        freshest = age;
      }
    }

    return freshest;
  }

  /**
   * A ladder source the engine accepted, whose transcoders now owe it a first rung.
   *
   * ⛔ **Nothing else can see a ladder that never starts.** The source starts no session of its own,
   * so with every transcoder hung there is no stream to reap, nothing to stall and nothing on
   * `/health`. Seen once on a test deployment: every encoder of an RTMP source that began on a slow
   * link hung at its banner for minutes, the stream stayed published and viewers saw it scheduled.
   *
   * A source whose rungs are still live is not waiting for any, since SRS held them through the drop
   * and they resume on {@link resumeHeldRungs}. A deadline already running is left to run, so a
   * takeover does not push it back.
   */
  public awaitFirstRung(baseStreamId: string): void {
    if (this.firstRungDeadlines.has(baseStreamId) || this.hasLiveRung(baseStreamId)) {
      return;
    }
    const deadlineMs = this.config.firstRungDeadlineMs;
    const timer = this.clock.setTimer(
      () => {
        this.firstRungDeadlines.delete(baseStreamId);
        this.ladderNotStarted.add(baseStreamId);
        this.logger.error(
          `[StreamOrchestrator] Ladder source ${baseStreamId} was accepted ${deadlineMs}ms ago and no rung of it ` +
            'has published. Its transcoders have not started, so viewers see nothing. Stop the broadcast for ' +
            'longer than the encoder hold (about 15 s at the default), then start it again.',
        );
      },
      deadlineMs,
      { unref: true },
    );
    this.firstRungDeadlines.set(baseStreamId, timer);
  }

  /** A rung of this source has published, or the source has left. Either way it waits for nothing. */
  public stopAwaitingFirstRung(baseStreamId: string): void {
    this.firstRungDeadlines.get(baseStreamId)?.cancel();
    this.firstRungDeadlines.delete(baseStreamId);
    this.ladderNotStarted.delete(baseStreamId);
  }

  private hasLiveRung(baseStreamId: string): boolean {
    return [...this.streamBases].some(([streamId, base]) => {
      const uploader = this.activeStreams.get(streamId);
      return (
        base === baseStreamId &&
        uploader !== undefined &&
        !this.isDraining(streamId, uploader) &&
        !this.streamDisconnectedAt.has(streamId)
      );
    });
  }

  /**
   * Every live stream whose encoder has gone and has not come back, for {@link HealthSignals}.
   *
   * Read out of `activeStreams` rather than off the map alone, so an entry that somehow outlived its
   * session cannot report a broadcast that has ended as merely disconnected. Draining streams are
   * excluded for the reason {@link noteDisconnect} ignores one: a session being finalized is not one
   * waiting for its encoder.
   */
  private getDisconnectedStreams(): string[] {
    const disconnected: string[] = [];
    for (const [streamId, uploader] of this.activeStreams) {
      if (this.streamDisconnectedAt.has(streamId) && !this.isDraining(streamId, uploader)) {
        disconnected.push(streamId);
      }
    }
    return disconnected;
  }

  /**
   * A segment the OME handover floor discarded on purpose, counted once per playlist index by the
   * puller. Not routed through `handleSegmentLoss`: nothing was lost, and a stream that has already
   * left `activeStreams` still skipped what it skipped.
   */
  public recordSegmentsSkipped(count: number): void {
    this.metrics.recordSegmentsSkipped(count);
  }

  /**
   * A request a credential gate refused on the ingest path, which feeds `ingest_refused`. On the wall
   * clock, since the gates have no clock seam.
   */
  public recordAuthRejection(): void {
    this.metrics.recordAuthRejection(Date.now());
  }

  /** A request a credential gate refused on an operator route. Counted, and kept off `/health`. */
  public recordOperatorAuthRejection(): void {
    this.metrics.recordOperatorAuthRejection();
  }

  /**
   * Which Bee node and postage batch each rung is routed to.
   *
   * Static for the life of the process, so it is not a health *signal* and is kept out of
   * {@link getHealthSignals}. It is on the health *payload* because that is the one place an operator
   * and the e2e preflight both already read, and because the difference it reports is the difference
   * between one rung going quiet and the whole stage stopping. See {@link BeePublisherPool.routing}.
   */
  public publisherRouting(): PublisherRoute[] {
    return this.publishers.routing();
  }

  /**
   * Which of those publishers bee has refused a paid write on, and what it answered.
   *
   * ⛔ The reason on its own sends an operator to read four nodes. Each rung's batch is bought and
   * topped up separately, so which one died is the whole of what to do next, and a stage where one
   * rung has lost its postage looks identical from outside to one where a different rung has.
   *
   * Built by walking the routing rather than by rendering the latch's own copy of the node url and
   * batch id, so an unauthenticated reader is told exactly what the `publishers` block already tells
   * them, character for character, and there is only ever one place deciding what is safe to say.
   * See {@link BeePublisherPool.routing}. The count in `HealthSignals` is read off the latch instead,
   * so a refusal this join cannot place still turns the service degraded.
   */
  public refusedPublishers(): RefusedPublisher[] {
    const refusals = new Map(this.metrics.getPostageRefusals().map((refusal) => [refusal.rung, refusal]));
    return this.publishers.routing().flatMap((route) => {
      const refusal = refusals.get(route.rung);
      if (refusal === undefined) {
        return [];
      }
      return [{ ...route, statuses: refusal.statuses, firstRefusedAt: refusal.firstRefusedAt }];
    });
  }

  public getHealthSignals(): HealthSignals {
    const counters = this.metrics.getCounters();
    const lastAuthRejectionAt = this.metrics.getLastAuthRejectionAt();

    return {
      activeStreams: this.activeStreams.size,
      staleManifestStreams: this.getStaleManifestStreamCount(),
      maxConsecutiveManifestFailures: this.getMaxConsecutiveManifestFailures(),
      maxConsecutiveSegmentFailures: this.getMaxConsecutiveSegmentFailures(),
      staleManifestStreamIds: this.getStaleManifestStreamIds(),
      segmentFailingStreamIds: this.getSegmentFailingStreamIds(),
      queuePressure: this.getOverallQueuePressure(),
      msSinceStreamActivity: this.getMsSinceStreamActivity(),
      msSinceSegmentLoss: this.getMsSinceSegmentLoss(),
      msSinceCatalogAnnounceFailed: this.getMsSinceCatalogAnnounceFailed(),
      msSinceStatePersistFailed: this.getMsSinceStatePersistFailed(),
      queueBacklogSeconds: this.getMetricsSnapshot().queueBacklogSeconds,
      msSinceAuthRejection: lastAuthRejectionAt === null ? null : Date.now() - lastAuthRejectionAt,
      disconnectedStreams: this.getDisconnectedStreams(),
      ladderNotStartedStreams: [...this.ladderNotStarted],
      hasIngestedMedia: counters.segmentsUploadedTotal > 0,
      segmentsSkipped: counters.segmentsSkippedTotal,
      openingSegmentsWithheld: counters.openingSegmentsWithheldTotal,
      segmentsNeverNamed: counters.segmentsNeverNamedTotal,
      quarantinedRecoveryEntries: this.recoveryStore.listQuarantined().length,
      fragmentMismatchStreams: this.getFragmentMismatchStreams(),
      publisherGopStreams: this.getPublisherGopStreams(),
      // Read off the latch itself rather than off the rendered list below it, so a refusal recorded
      // against a publisher the routing no longer names still turns this service degraded. The signal
      // must never under-report, and a payload that cannot place one is the lesser failure.
      postageRefusedPublishers: this.metrics.getPostageRefusals().length,
      startGateWarnings: [...this.metrics.getStartGateWarnings()],
      lowChequebooks: [...this.metrics.getLowChequebooks()],
    };
  }

  /**
   * What the startup gates warned about instead of refusing, from the pass that finished the boot or,
   * for the chequebook, from `ChequebookRecheck`'s latest read since.
   *
   * Here rather than anywhere closer to the gates because `/health` is derived from this object and
   * nothing else, so a finding that does not reach it is a finding an operator cannot see. Replaces
   * the previous pass: see `ServiceMetrics.setStartGateWarnings`.
   */
  public recordStartGateWarnings(warnings: readonly StartGateWarning[]): void {
    this.metrics.setStartGateWarnings(warnings);
  }

  /** What `/health` reports as `startGateWarnings` right now, without building the whole report. */
  public getStartGateWarnings(): readonly StartGateWarning[] {
    return this.metrics.getStartGateWarnings();
  }

  /** The nodes `ChequebookRecheck`'s latest read found under the floor, which `/health` names as `chequebook_low`. */
  public recordLowChequebooks(nodes: readonly LowChequebook[]): void {
    this.metrics.setLowChequebooks(nodes);
  }

  public async cleanup(): Promise<void> {
    for (const timer of this.firstRungDeadlines.values()) {
      timer.cancel();
    }
    this.firstRungDeadlines.clear();

    for (const timer of this.recoveryTimers.values()) {
      timer.cancel();
    }
    this.recoveryTimers.clear();

    const streamIds = Array.from(this.activeStreams.keys());
    await Promise.all(
      streamIds.map(async (streamId) => {
        try {
          await this.stopStream(streamId);
        } catch (error) {
          this.errorHandler.handleError(error, `StreamOrchestrator.cleanup - ${streamId}`);
        }
      }),
    );

    // The same drain the recovery timers get, which the stall reapers were left out of: retiring a
    // stream cancels its own reaper, so every reaper belonging to a live stream is gone by here, and a
    // reaper can outlive its stream. It is armed per stream and cancelled only when that stream
    // retires, so one armed for a stream that went without retiring stays pending until it fires and
    // finds nothing to reap. After the stops rather than before them, because a segment arriving
    // during a drain re-arms one, and the point of this is that `cleanup` leaves nothing armed.
    for (const timer of this.stallReapers.values()) {
      timer.cancel();
    }
    this.stallReapers.clear();

    this.logger.info('[StreamOrchestrator] Cleanup complete');
  }

  /**
   * The ladder this source's rungs belong to, minted only for a source that has none.
   *
   * Consults the disk before minting, and that is the whole of the crash fix. In memory alone the
   * mapping died with the process, leaving one route back: a rung whose recovery entry happened to
   * survive. A crash around finalize is exactly the case with none, because `StreamUploader.finalize`
   * deletes each rung's entry as that rung completes, so the broadcast came back under a second
   * group and was listed for viewers a second time.
   *
   * @param preferredGroup the group to mint with instead of a fresh uuid, which in admin mode is the
   * declared topic: the master feed's topic is the group, and the admin's catalog entry already points
   * a viewer at the declared topic, so the two have to be the same string or the entry resolves to a
   * feed nothing writes.
   *
   * ⛔ **Preferred, never imposed.** What is remembered — in memory, on disk, and in each rung's own
   * recovery entry — stays the single source of truth across a restart, because it is what the rungs
   * already publishing have been merged under and what the master already written names. A
   * declaration that disagrees with a remembered group is said out loud rather than acted on: the
   * only way to produce one is a broadcast that crashed and was then re-declared, and adopting the new
   * topic mid-ladder would strand the master the surviving rungs are still writing.
   */
  private groupFor(base: string, preferredGroup?: string): RememberedLadder {
    const existing = this.ladderGroups.get(base) ?? this.readPersistedLadder(base);
    if (existing) {
      if (preferredGroup !== undefined && existing.group !== preferredGroup) {
        this.logger.warn(
          `[StreamOrchestrator] Ladder ${base} is remembered under group ${existing.group} and its declaration ` +
            `now names topic ${preferredGroup}. Keeping the remembered group, which is where the master its ` +
            'rungs are publishing under already lives; the declaration will point viewers elsewhere.',
        );
      }
      this.rememberLadder(base, existing);
      return existing;
    }

    const identity = { group: preferredGroup ?? crypto.randomUUID(), startedAtMs: this.wallClock() };
    this.rememberLadder(base, identity);
    return identity;
  }

  /**
   * The ladder on disk, given the start instant it may predate.
   *
   * A record written before the start was kept here names a broadcast already in progress, and
   * nothing can say when it began. Dating it now is late by however long it has been running, and
   * that is the honest option: the alternative is a second group, which is a second catalog entry
   * for one broadcast and the defect this whole store exists to prevent.
   */
  private readPersistedLadder(base: string): RememberedLadder | null {
    const persisted = this.config.ladderGroupStore?.load(base);
    if (!persisted) {
      return null;
    }
    return {
      group: persisted.group,
      startedAtMs: persisted.startedAtMs ?? this.wallClock(),
      ...(persisted.epochs === undefined ? {} : { epochs: persisted.epochs }),
      ...(persisted.returnInProgress === undefined ? {} : { returnInProgress: persisted.returnInProgress }),
    };
  }

  private rememberLadder(base: string, ladder: RememberedLadder): void {
    this.ladderGroups.set(base, ladder);
    this.config.ladderGroupStore?.remember(base, ladder);
  }

  /**
   * What dates one broadcast's playlists, as the ladder record holds it plus what this deployment
   * declares. The fragment length is configuration rather than broadcast state, so it is never
   * persisted with the group: a record written under one `HLS_FRAGMENT` and read back under another
   * would otherwise step a redeployed broadcast by the length it used to cut at.
   */
  private anchorOf(ladder: RememberedLadder): BroadcastAnchor {
    return {
      startedAtMs: ladder.startedAtMs,
      fragmentSeconds: this.config.fragmentSeconds,
      ...(ladder.epochs === undefined ? {} : { epochs: ladder.epochs }),
    };
  }

  /**
   * Where one broadcast's dating is held: under the base stream id its rungs share, or under the
   * stream id itself for a lone rendition, which is a ladder of one.
   */
  private datingKeyOf(streamId: string, base: string | null): string {
    return base ?? streamId;
  }

  /** The dating handed to one session, bound to its broadcast rather than to the session. */
  private datingFor(datingKey: string, base: string | null, streamId: string): BroadcastDating {
    return {
      epochFrom: (resumeAt, notBeforeMs, returnToken, publishedResumeAt) =>
        this.reanchorBroadcast(datingKey, base, resumeAt, notBeforeMs, returnToken, publishedResumeAt, streamId),
      resumePointFor: (returnToken, ownResumeAt, ownResumeDatedAtMs, index) =>
        this.resumePointOf(streamId, datingKey, base, returnToken, ownResumeAt, ownResumeDatedAtMs, index),
      liveLadderPosition: (firstIndex) => this.liveLadderPositionOf(streamId, base, firstIndex),
    };
  }

  /** Record that this rung has placed a segment of the return in progress, which makes it back from it. */
  private markReturnPlaced(streamId: string, datingKey: string, base: string | null, returnToken: string): void {
    const inProgress = this.returnsInProgress.get(datingKey) ?? this.persistedReturnOf(base);
    if (inProgress?.token === returnToken && !inProgress.placedRungs.has(streamId)) {
      inProgress.placedRungs.add(streamId);
      inProgress.firstPlacedAt ??= this.clock.now();
      this.rememberReturn(datingKey, base, inProgress);
    }
  }

  /**
   * The siblings of this rung that are publishing now, with their uploaders: live, not draining, not
   * away, not coming back from a return they have yet to place a segment of, with media placed, and
   * settled on their feed.
   *
   * ⛔ **Settled, because until a session has read its feed head its numbers are its own.** At the
   * opening of a later broadcast on one declaration, every rung's feed already holds a recording, and a
   * rung that has delivered its first cut but not yet read its head counts and dates in its own count
   * from 0. A rung announcing a fragment later took such a sibling for a broadcast in progress and dated
   * the whole broadcast the previous recording's length away from it, found by review on 2026-10-15.
   */
  private publishingSiblingsOf(streamId: string, base: string): { sibling: string; uploader: StreamUploader }[] {
    const inProgress = this.returnsInProgress.get(base) ?? this.persistedReturnOf(base);
    const comingBack = (sibling: string) =>
      inProgress !== undefined &&
      inProgress.closed !== true &&
      inProgress.resumedRungs.has(sibling) &&
      !inProgress.placedRungs.has(sibling);
    return [...this.streamBases]
      .filter(([sibling, rungBase]) => rungBase === base && sibling !== streamId)
      .filter(
        ([sibling]) =>
          !this.streamDisconnectedAt.has(sibling) && !this.recoveryTimers.has(sibling) && !comingBack(sibling),
      )
      .map(([sibling]) => ({ sibling, uploader: this.activeStreams.get(sibling) }))
      .filter(
        (entry): entry is { sibling: string; uploader: StreamUploader } =>
          entry.uploader !== undefined && !this.isDraining(entry.sibling, entry.uploader),
      )
      .filter((entry) => entry.uploader.publishedCountBeforeReturn() !== null && entry.uploader.feedPositionSettled());
  }

  /**
   * The published sequence the first segment of a rung rejoining its ladder is the same media as: the
   * next one its publishing siblings count to, or the one a sibling was handed within half a fragment
   * of it, which is that sibling's copy of the same cut. Undefined where no sibling is publishing.
   *
   * ⛔⛔ **Which of two adjacent sequences one cut is cannot be read off the segment, so it is read off
   * when the rungs delivered it.** SRS posts each rung's copy of one cut as that rung's transcoder
   * closes it, a fraction of a fragment apart, and the next cut a whole fragment later. Taking the next
   * sequence always numbered a rung that delivers after its siblings, the usual order for the slowest
   * rung, one sequence late for the rest of the broadcast. Its own feed head is no help either: it is
   * where the rung stopped, which says nothing about how long it was away.
   */
  private rejoinSequenceOf(streamId: string, base: string): number | undefined {
    const now = this.clock.now();
    const candidates = this.publishingSiblingsOf(streamId, base).map(({ sibling, uploader }) =>
      this.sequenceOfTheSameCut(uploader.publishedCountBeforeReturn()!, this.segmentTakenAt.get(sibling), now),
    );
    return candidates.length === 0 ? undefined : Math.max(...candidates);
  }

  /**
   * The published sequence a sibling gave the cut a rung handed over at `handedAt`, from the sibling's
   * next count and when it was handed its newest segment.
   *
   * Handed half a fragment or more before `handedAt`, the sibling's newest is an earlier cut, so the
   * rung's is the next one it counts to. Otherwise the sibling's newest is the same cut or a later one,
   * one sequence back for every whole fragment it was handed after `handedAt`, which is what a rung
   * behind on its uploads meets: by the time its first resumed segment is placed its siblings have
   * moved on. See {@link rejoinSequenceOf}.
   */
  private sequenceOfTheSameCut(count: number, siblingTakenAt: number | undefined, handedAt: number): number {
    const fragmentMs = this.config.fragmentSeconds * 1_000;
    if (siblingTakenAt === undefined || handedAt - siblingTakenAt >= fragmentMs / 2) {
      return count;
    }
    return count - 1 - Math.max(0, Math.round((siblingTakenAt - handedAt) / fragmentMs));
  }

  /**
   * Whether a session of this rung starting now is rejoining a broadcast in progress: the rung has had
   * a session in this broadcast before, and a sibling is publishing settled numbers.
   *
   * ⛔ **Both, because a ladder opening has rungs starting while their siblings publish too.** A rung
   * that announces after a sibling's first segment, as the slowest transcoder does, is still segment 0
   * of the broadcast, and taken for a rejoin it was numbered and dated from its sibling's count. Only a
   * rung that was already part of this broadcast and came back, reaped or replaced, has a place on the
   * ladder to rejoin. A restart of this process forgets which rungs those were, so a rung reaped before
   * it and back after it opens as at a ladder opening.
   */
  private rejoinsItsLadder(streamId: string, base: string): boolean {
    return (
      (this.rungsOfTheBroadcast.get(base)?.has(streamId) ?? false) &&
      this.publishingSiblingsOf(streamId, base).length > 0
    );
  }

  /** Note that this rung has a session in its ladder's current broadcast. See {@link rejoinsItsLadder}. */
  private noteRungInLadder(streamId: string, base: string): void {
    const rungs = this.rungsOfTheBroadcast.get(base) ?? new Set<string>();
    rungs.add(streamId);
    this.rungsOfTheBroadcast.set(base, rungs);
  }

  /** Record when this segment was handed to its uploader. See {@link segmentHandedAt}. */
  private noteHandedOver(streamId: string, segmentIndex: number): void {
    const now = this.clock.now();
    this.segmentTakenAt.set(streamId, now);
    const handed = this.segmentHandedAt.get(streamId) ?? new Map<number, number>();
    handed.delete(segmentIndex);
    handed.set(segmentIndex, now);
    // A segment waits behind at most `maxQueueSize` others, so that many and the one uploading are all
    // a backlog can hold.
    if (handed.size > this.config.maxQueueSize + 1) {
      handed.delete(handed.keys().next().value!);
    }
    this.segmentHandedAt.set(streamId, handed);
  }

  /** Read where a rejoining rung's first segment sits on its ladder, as that segment is handed over. */
  private noteRejoinSequence(streamId: string, segmentIndex: number): void {
    const base = this.streamBases.get(streamId);
    if (this.rejoinPoints.get(streamId) !== null || base === undefined) {
      return;
    }
    const sequence = this.rejoinSequenceOf(streamId, base);
    if (sequence === undefined) {
      this.rejoinPoints.delete(streamId);
    } else {
      this.rejoinPoints.set(streamId, { index: segmentIndex, sequence });
    }
  }

  /**
   * Where a new session of this rung joins its ladder: the sequence {@link rejoinSequenceOf} read when
   * its first segment was handed over, dated at the latest date a publishing sibling gives it. Null for
   * a session that was not spawned into a live ladder. See `BroadcastDating.liveLadderPosition`.
   *
   * ⛔ **Stepped by engine index to the segment that landed first.** The point was read for the first
   * segment handed over, and when that upload is refused the next one lands first. Taking the point as
   * read put that segment a cut early on its siblings' line, found by review on 2026-10-15.
   */
  private liveLadderPositionOf(streamId: string, base: string | null, firstIndex: number): LadderPosition | null {
    const point = this.rejoinPoints.get(streamId);
    if (base === null || point === undefined || point === null) {
      return null;
    }
    const publishedSequence = point.sequence + (firstIndex - point.index);
    const dates = this.publishingSiblingsOf(streamId, base)
      .map(({ uploader }) => uploader.dateOfPublishedSequence(publishedSequence))
      .filter((atMs) => atMs !== null);
    return dates.length === 0 ? null : { publishedSequence, atMs: Math.max(...dates) };
  }

  /**
   * Whether this rung, which is no part of the return, went on delivering media after the rungs of the
   * return went away: at least half a fragment past the newest media any of them had delivered.
   *
   * ⛔ **Media, not the absence of a webhook.** A rung that sent nothing while its siblings were away
   * says nothing about where the ladder's timeline is now, and its line extrapolated across its own
   * silence is a line nothing published. A return read back after a restart of this process carries no
   * such instant, and nothing counts as having kept publishing through it.
   */
  private keptPublishingThrough(sibling: string, inProgress: ActiveReturn | undefined): boolean {
    const takenAt = this.segmentTakenAt.get(sibling);
    return (
      inProgress?.awayFrom !== undefined &&
      takenAt !== undefined &&
      takenAt - inProgress.awayFrom >= (this.config.fragmentSeconds * 1_000) / 2 &&
      !this.streamDisconnectedAt.has(sibling) &&
      !this.recoveryTimers.has(sibling)
    );
  }

  /**
   * What the rest of a ladder says about the date of `publishedResumeAt`, for the rung minting a
   * return's line. See `ReanchorRequest.ladderFloorMs` and `ReanchorRequest.keptPublishingAtMs`.
   *
   * ⛔ Asked of the rungs of the return and of the rungs publishing through it, never of a rung away for
   * some other reason, whose own count has nothing to say about this return.
   */
  private ladderDatingEvidence(
    base: string,
    datingKey: string,
    askingStreamId: string,
    returnToken: string,
    publishedResumeAt: number,
  ): { ladderFloorMs?: number; keptPublishingAtMs?: number } {
    const inProgress = this.returnsInProgress.get(datingKey) ?? this.persistedReturnOf(base);
    const ofThisReturn = inProgress?.token === returnToken ? inProgress : undefined;
    const inTheReturn = (sibling: string) =>
      ofThisReturn !== undefined &&
      (ofThisReturn.resumedRungs.has(sibling) || (ofThisReturn.awaitedRungs?.has(sibling) ?? true));

    const floors: number[] = [];
    const keptPublishing: number[] = [];
    for (const [sibling, rungBase] of this.streamBases) {
      const uploader = this.activeStreams.get(sibling);
      if (rungBase !== base || sibling === askingStreamId || uploader === undefined) continue;
      if (this.isDraining(sibling, uploader)) continue;
      const datedAtMs = uploader.dateOfPublishedSequence(publishedResumeAt);
      if (datedAtMs === null) continue;
      if (inTheReturn(sibling)) {
        floors.push(datedAtMs);
      } else if (
        this.keptPublishingThrough(sibling, ofThisReturn) &&
        (uploader.publishedCountBeforeReturn() ?? Number.NEGATIVE_INFINITY) >= publishedResumeAt
      ) {
        floors.push(datedAtMs);
        keptPublishing.push(datedAtMs);
      }
    }
    return {
      ...(floors.length === 0 ? {} : { ladderFloorMs: Math.max(...floors) }),
      ...(keptPublishing.length === 0 ? {} : { keptPublishingAtMs: Math.max(...keptPublishing) }),
    };
  }

  /**
   * The published sequence the asking rung of this return resumes at, agreeing the return's point
   * first if no rung of it has placed a resumed segment yet. See `sharedResumePoint`.
   *
   * ⛔ Every live rung of the ladder counts towards the point, not only those that have said they are
   * back. A rung whose return is late is still the one that may have counted furthest.
   *
   * ⛔ **Agreed once and kept with the return, in published numbers.** A rung placing later reads the
   * point back rather than reading its siblings again, because a sibling that has already resumed has
   * counted past it. It rides in the ladder group record with the return's name, so a rung coming back
   * after a restart of this process resumes where its siblings did.
   *
   * ⛔⛔ **A rung SRS held through the drop resumes at its own count, and agrees nothing.** Its
   * numbering never stopped, so its sequence already names the same media as its siblings'. The
   * source's return can land between two rungs delivering the same segment, and a held rung's next
   * segment is then media cut before the drop. Raised to a sibling's count, it was published a
   * sequence late with a gap entry in front of it, and every segment after it with it, for the rest
   * of the broadcast. It still agrees the point when it is the first of its return to place, so a
   * rung SRS cut during the same drop breaks where its held siblings did. See {@link resumeHeldRungs}.
   *
   * A lone rendition resumes at its own count, as it always has: it has no sibling to agree with. So
   * does a rung asking about a return that is no longer the one in progress, which a sibling that
   * announced again has already replaced: its point went with it.
   */
  private resumePointOf(
    streamId: string,
    datingKey: string,
    base: string | null,
    returnToken: string,
    ownResumeAt: number,
    ownResumeDatedAtMs: number,
    index: number,
  ): number {
    this.markReturnPlaced(streamId, datingKey, base, returnToken);
    const inProgress = this.returnsInProgress.get(datingKey) ?? this.persistedReturnOf(base);
    if (base === null) {
      return ownResumeAt;
    }
    if (inProgress?.token !== returnToken) {
      this.logger.warn(
        `[StreamOrchestrator] A rung of ${base} resumes at its own sequence ${ownResumeAt}, because the return ` +
          'it was told of has been replaced by a newer one before it placed a segment',
      );
      return ownResumeAt;
    }
    if (inProgress.resumeAt === undefined) {
      const handedAt = this.segmentHandedAt.get(streamId)?.get(index) ?? this.segmentTakenAt.get(streamId);
      inProgress.resumeAt = agreedResumePoint(ownResumeAt, this.siblingCountsOf(base, streamId, inProgress, handedAt));
      this.rememberReturn(datingKey, base, inProgress);
    }
    if (inProgress.heldRungs.has(streamId)) {
      return ownResumeAt;
    }
    const decision = sharedResumePoint(
      inProgress.resumeAt,
      ownResumeAt,
      maxResumeRaise(this.wallClock() - ownResumeDatedAtMs, this.config.fragmentSeconds),
    );
    if (decision.kind === RESUMED_ABOVE_THE_RETURN) {
      this.logger.warn(
        `[StreamOrchestrator] A rung of ${base} resumes at its own sequence ${ownResumeAt}, above the ` +
          `${inProgress.resumeAt} the rest of its return took, because it placed more segments from before the ` +
          'outage after that point was agreed',
      );
    } else if (decision.kind === RAISE_REFUSED) {
      this.logger.warn(
        `[StreamOrchestrator] A rung of ${base} resumes at its own sequence ${ownResumeAt} rather than at the ` +
          `${inProgress.resumeAt} the rest of its return took, which is further above it than its own absence ` +
          'explains, so its level switches across this return land off by the difference',
      );
    }
    return decision.resumeAt;
  }

  /**
   * The published sequence each other live rung of this ladder would resume at on its own, counting
   * what it was handed before its return. See `StreamUploader.publishedCountBeforeReturn`.
   *
   * ⛔ **A rung that kept publishing through the return is counted at the sequence it gave the asking
   * rung's cut**, matched by when each was handed over, so the return resumes on that cut rather than on
   * the one after it. It is the reading a rung rejoining as a new session takes, for the same reason.
   * See {@link sequenceOfTheSameCut}.
   *
   * ⛔ **Matched against the segment being placed, not the asking rung's newest.** A rung behind on its
   * uploads has handed over more segments by the time its first resumed one lands, and matched against
   * the newest it resumed one sequence high for every segment it was behind, found by review on
   * 2026-10-15.
   *
   * @param handedAt when the asking rung's segment being placed was handed over.
   */
  private siblingCountsOf(
    base: string,
    askingStreamId: string,
    inProgress: ActiveReturn,
    handedAt: number | undefined,
  ): number[] {
    return [...this.streamBases]
      .filter(([streamId, rungBase]) => rungBase === base && streamId !== askingStreamId)
      .map(([streamId]) => {
        const uploader = this.activeStreams.get(streamId);
        const count =
          uploader === undefined || this.isDraining(streamId, uploader) ? null : uploader.publishedCountBeforeReturn();
        return count === null || handedAt === undefined || !this.keptPublishingThrough(streamId, inProgress)
          ? count
          : this.sequenceOfTheSameCut(count, this.segmentTakenAt.get(streamId), handedAt);
      })
      .filter((count) => count !== null);
  }

  /**
   * Move this broadcast's dating on to the wall clock, and answer with the epoch the asking rung
   * dates from.
   *
   * ⛔ **Minted against the broadcast's own record rather than per rung, which is the whole point.**
   * An engine restart reaches every rung of a ladder, seconds apart, and four rungs each taking
   * their own reading of the clock is the disagreement `#EXT-X-PROGRAM-DATE-TIME` is here to prevent.
   * `reanchorDecision` decides between minting and landing on the line a sibling already minted, and
   * says which it did, because a rung that landed on an existing line has no movement to report and
   * announcing one anyway is what filled a live restart's log with 23 dates becoming themselves.
   *
   * The record goes back to disk with the group so a reboot mid-broadcast comes back on the same
   * dating, and each rung's own recovery entry carries it too, which is what covers a lone rendition
   * with no group record at all.
   */
  private reanchorBroadcast(
    datingKey: string,
    base: string | null,
    resumeAt: number,
    notBeforeMs: number,
    returnToken?: string,
    publishedResumeAt?: number,
    askingStreamId?: string,
  ): BroadcastEpoch {
    const anchor =
      this.broadcastAnchors.get(datingKey) ??
      ({ startedAtMs: this.wallClock(), fragmentSeconds: this.config.fragmentSeconds } as BroadcastAnchor);
    const evidence =
      base !== null && askingStreamId !== undefined && returnToken !== undefined && publishedResumeAt !== undefined
        ? this.ladderDatingEvidence(base, datingKey, askingStreamId, returnToken, publishedResumeAt)
        : {};
    const { epoch, joined } = reanchorDecision(anchor, {
      resumeAt,
      nowMs: this.wallClock(),
      notBeforeMs,
      returnToken,
      publishedResumeAt,
      ...evidence,
    });
    const reanchored = withEpoch(anchor, epoch);
    this.broadcastAnchors.set(datingKey, reanchored);

    // Spread rather than rebuilt, so the return in progress the record also carries survives the write.
    const ladder = base === null ? undefined : this.ladderGroups.get(base);
    if (base !== null && ladder !== undefined) {
      this.rememberLadder(base, { ...ladder, startedAtMs: reanchored.startedAtMs, epochs: reanchored.epochs });
    }

    this.logger.info(
      joined
        ? `[StreamOrchestrator] Broadcast ${datingKey} joined the dating line already minted for this ` +
            `restart, at sequence ${resumeAt}: ${new Date(epoch.atMs).toISOString()}`
        : // The date the asking rung would really have carried, which is what it offered as its floor.
          // Not this anchor's own arithmetic: a rung whose segments ran longer than HLS_FRAGMENT has
          // dated its media past that, so the arithmetic would name an instant nothing ever published
          // and understate how far the restart moved the dating.
          `[StreamOrchestrator] Broadcast ${datingKey} re-anchored its dating at sequence ${resumeAt}: ` +
            `${new Date(notBeforeMs).toISOString()} becomes ${new Date(epoch.atMs).toISOString()}`,
    );
    return epoch;
  }

  /**
   * Date a replacement session's opening segment at the restart rather than at the broadcast's start.
   *
   * A re-announced session publishes a fresh playlist numbered from zero, so the dating it inherits
   * with the group would put that segment at the instant the broadcast was admitted, however long
   * ago that was. Minted through the shared record rather than as a fresh instant here, so the
   * second rung of a ladder to re-announce reads the epoch the first one minted instead of taking
   * its own reading of the clock.
   */
  private reanchorReplacedBroadcast(streamId: string): void {
    const base = this.streamBases.get(streamId) ?? null;
    // No floor: a playlist starting its numbering again has no earlier stamp to move backwards past.
    this.reanchorBroadcast(this.datingKeyOf(streamId, base), base, FIRST_BROADCAST_SEQUENCE, 0);
  }

  /**
   * Give up this rung's place in its ladder, and the ladder itself once no rung is left.
   *
   * Called only where a session is gone for good. A rung being replaced under its own id is not
   * that: its successor registers into the same ladder in the same turn, and releasing first handed
   * a rung with no sibling left a brand new group, which its own replacement then published as a
   * second recording of one broadcast.
   *
   * The persisted record goes with the in-memory one rather than outliving it. A ladder whose last
   * rung has stopped is a finished recording, and keeping its identity would merge the next broadcast
   * on that source into it, which is the same duplicate pointing the other way. The broadcast's
   * dating retires on exactly that reasoning and at exactly that moment, so nothing here grows for
   * the life of the process either.
   */
  private releaseLadder(streamId: string): void {
    const base = this.streamBases.get(streamId);
    this.streamBases.delete(streamId);

    if (!base) {
      this.broadcastAnchors.delete(streamId);
      // Retired with the dating it names, and for the same reason: a return belongs to a broadcast,
      // and this one is over. Kept, the map would grow for the life of the process.
      this.returnsInProgress.delete(streamId);
      return;
    }

    // The group only dies once its last rung has. A source that restarts while a sibling is
    // still draining must not be handed a second group for the same ladder.
    const stillRunning = [...this.streamBases.values()].some((other) => other === base);
    if (!stillRunning) {
      const group = this.ladderGroups.get(base)?.group;
      if (group !== undefined) {
        this.config.ladderMarkers?.endLadder(group);
      }
      this.ladderGroups.delete(base);
      this.broadcastAnchors.delete(base);
      this.returnsInProgress.delete(base);
      this.rungsOfTheBroadcast.delete(base);
      this.config.ladderGroupStore?.forget(base);
    }
  }

  private async performDrain(streamId: string): Promise<void> {
    const uploader = this.activeStreams.get(streamId);
    if (!uploader) {
      // ⛔⛔⛔ Nothing on disk is touched here, and that is the whole point of this branch. The only
      // recovery entry it can reach belongs to a session that has already drained, and a drain whose
      // finalize failed keeps its entry deliberately: `drainUploader` retires the uploader so the
      // file survives for the next boot to publish the recording from. Removing it here threw that
      // recording away on the second stop of an id, which is an ordinary event rather than a rare
      // one, since OME sends its closing after the puller has already stopped the stream, SRS sends
      // `on_unpublish` for a session that outlived a reap, and an operator reading `failed` from
      // `GET /stream/status` retries the stop. The media it stranded was bought and paid for, the
      // catalog entry stays `live` for ever, and no health reason fires, because the entry was
      // deleted rather than quarantined.
      this.logger.warn(
        `[StreamOrchestrator] Stop of ${streamId} found no live session, so any recovery entry on ` +
          'disk is left for the next boot',
      );
      this.releaseLadder(streamId);
      return;
    }

    const outcome = await this.drainUploader(streamId, uploader);

    // A re-announce during this drain registers a replacement under the same id, so detaching by id
    // now would unregister a live session that this drain never touched. Every segment after that
    // comes back as an unknown stream, permanently, and the stall signal cannot see it either
    // because the id is no longer in `activeStreams` at all.
    //
    // The outcome is recorded below this check rather than above it, and that is the whole point.
    // Above it, a predecessor settling late wrote its own verdict onto an id that belongs to another
    // broadcast: a caller told `failed` for a session that published nothing was then told
    // `finalized`, describing a VOD under the predecessor's feed topic. That is the exact confusion
    // the 202-then-poll protocol exists to remove, reintroduced at the one endpoint whose job is
    // answering whether the recording exists. It also counted one finalize twice, because
    // `finalizeRetiredSession` awaits the same memoized `notifyStop` and counts it too.
    if (this.activeStreams.get(streamId) !== uploader) {
      this.logger.info(`[StreamOrchestrator] Drained a replaced session for ${streamId}, its successor stays live`);
      return;
    }

    this.recordStopOutcome(outcome);
    this.retireSession(streamId);
    // The one exit where this rung is over and nothing takes its id, so the ladder it belonged to is
    // over too once no sibling is left. The early return above is the other case and must not: the
    // id there belongs to a live successor publishing into the same ladder.
    this.releaseLadder(streamId);
    if (outcome.state === STREAM_LIFECYCLE_FAILED) {
      await this.announceUnfinished(streamId, uploader);
    }

    this.logger.info(`[StreamOrchestrator] ${streamStopped(streamId)}`);
  }

  /**
   * Tell a rung's ladder that its stop failed, so the ladder no longer waits for a recording that will
   * not come.
   *
   * ⛔⛔⛔ 2026-09-23: 1080p's recording was refused by its full batch and this class force-stopped it
   * two seconds before its siblings finalized, and the ladder then stayed `live` for good. See
   * `LadderCompletion`.
   *
   * Only from the exit where no newer session took this id, which is also why `finalizeRetiredSession`
   * never calls it: a session replaced under its id has a successor on the same rung, and that one can
   * still finish. A drain that timed out is included, because the retired uploader it abandons never
   * announces its recording even if it goes on to publish one, and the recovery entry it keeps is what
   * adds the rung to the recording at the next boot.
   *
   * Never throws: this rung is already out of the live maps, and the stop that called this has an
   * outcome of its own to answer with.
   *
   * ⛔⛔ The admin answering this report that the stream does not exist lets the rung's recovery entry
   * go, as a finalize's own report does. On 2026-10-08 a deleted stream's rung recovered, failed its
   * finalize before reaching any report because it could not read its feed head, and this report was
   * the only one it sent, so the entry survived to be recovered and refused at every start. Removed
   * only while no session holds the id, since one started during the report would own an entry of its
   * own under it. Every other failure keeps the entry, for the reasons `drainUploader` gives.
   */
  private async announceUnfinished(streamId: string, uploader: StreamUploader): Promise<void> {
    try {
      await uploader.announceUnfinished();
    } catch (error) {
      if (error instanceof AdminStreamGoneError && !this.activeStreams.has(streamId)) {
        uploader.dropRecoveryEntryOfDeletedStream(error);
      }
      this.errorHandler.handleError(error, `StreamOrchestrator.announceUnfinished - ${streamId}`);
    }
  }

  /**
   * Let an uploader finish what it has in hand and publish its VOD, under a deadline, and answer
   * whether it managed to.
   *
   * Answers rather than throws, deliberately. A stop that fails still has to leave the live maps, and
   * rethrowing would skip `retireSession`, leaving the id in `activeStreams` with nothing feeding it
   * and the stall signal reporting a stream that had already ended for the life of the process. The
   * bounded wait really does complete here. It can complete unsuccessfully while `notifyStop`
   * continues its I/O in the background, and that is a result rather than an exception. Sessions on
   * the same topic still wait for that actual completion through `trackSharedFeedWrites`.
   */
  private async drainUploader(streamId: string, uploader: StreamUploader): Promise<StreamStatusReport> {
    let drainTimer: Timer | undefined;
    const drainTimeout = new Promise<void>((_, reject) => {
      drainTimer = this.clock.setTimer(
        () => reject(new DrainTimeoutError(DRAIN_TIMEOUT_MS)),
        DRAIN_TIMEOUT_MS,
        // A pending drain deadline is not a reason to keep the process alive.
        { unref: true },
      );
    });

    const actualDrain = uploader.notifyStop();
    this.trackSharedFeedWrites(uploader, actualDrain);

    try {
      await Promise.race([actualDrain, drainTimeout]);
      return { streamId, state: STREAM_LIFECYCLE_FINALIZED, settledAt: Date.now() };
    } catch (error) {
      const msg = getErrorMessage(error);
      this.logger.error(`[StreamOrchestrator] Force-stopping stream ${streamId}: ${msg}`);
      // The finalize is still running and we have stopped waiting for it, so from here this is a
      // session nobody tracks, under an id that is about to be free. Left owning the recovery entry,
      // it wrote its own state over the broadcast that took the id next and then deleted it, so a
      // crash lost a live stream outright. Measured: four saves carrying the abandoned session's feed
      // topic under the live session's id, then a remove.
      //
      // The cost is one duplicate VOD when nothing takes the id, since the entry now survives and the
      // next boot recovers a stream that may already be finalized. A wasted VOD is postage. The other
      // way round is a live broadcast with no recovery at all.
      uploader.retire();
      // `msg` is logged above and deliberately not returned. It is whatever Bee, the filesystem or a
      // timer produced, and this value is served verbatim by `GET /stream/status`.
      const reason = error instanceof DrainTimeoutError ? STOP_FAILURE_DRAIN_TIMEOUT : STOP_FAILURE_FINALIZE_FAILED;
      return { streamId, state: STREAM_LIFECYCLE_FAILED, reason, settledAt: Date.now() };
    } finally {
      // Losing the race does not cancel the timer, so without this every stop leaves a five minute
      // timer holding the event loop open, one per stopped stream.
      drainTimer?.cancel();
    }
  }

  /**
   * Keep the real end of an uploader's writes under the stable topic they can still change.
   *
   * A stop deadline answers the caller and retires the session, but it cannot cancel Bee I/O already
   * in progress. A new session may ingest while that I/O is pending, but it cannot safely read the
   * head or publish a manifest until every writer before it has settled. The inherited completion is
   * included because an intermediate session can fail its own finalize while the session before it
   * is still writing. If old I/O never settles, publishing on this topic stays held until process
   * recovery rather than risking two writers at one feed index.
   */
  private trackSharedFeedWrites(uploader: StreamUploader, actualDrain: Promise<void>): void {
    if (this.trackedSharedFeedDrains.has(uploader)) {
      return;
    }

    const topic = this.sharedFeedTopics.get(uploader);
    if (!topic) {
      return;
    }

    const ownCompletion = actualDrain.then(
      () => undefined,
      () => undefined,
    );
    const inherited = this.sharedFeedWrites.get(topic);
    const completion = inherited ? Promise.all([inherited, ownCompletion]).then(() => undefined) : ownCompletion;

    this.trackedSharedFeedDrains.add(uploader);
    this.sharedFeedWrites.set(topic, completion);
    void completion.finally(() => {
      if (this.sharedFeedWrites.get(topic) === completion) {
        this.sharedFeedWrites.delete(topic);
      }
    });
  }
}

function baseStreamId(streamId: string, rung: string): string {
  const suffix = `_${rung}`;
  return streamId.endsWith(suffix) ? streamId.slice(0, -suffix.length) : streamId;
}
