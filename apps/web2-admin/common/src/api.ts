/**
 * The web2-admin HTTP contract. Backend implements it, frontend consumes it.
 * Every route is under /api. Errors are `{ error: string, ...fields }` with
 * `error` a snake_case code; yup failures are
 * `{ error: 'validation_error', errors: string[] }`.
 *
 * Field names on the wire are camelCase. Timestamps are ISO 8601 strings.
 */

import type { CatalogState, MediaType } from '@streaming-monorepo/contracts';

import type { StreamArchiveSummary } from './archive.js';
import type { AdminThemeName } from './theme.js';

export { MEDIA_TYPES, type MediaType } from '@streaming-monorepo/contracts';

/**
 * draft      never published, or unpublished again. It may still hold the
 *            recording of an earlier broadcast, which the next publish lists
 *            as vod
 * publishing publish in progress (transient)
 * published  entry is in the stream list feed with state 'scheduled'
 * live/vod   reported by the uploader: the broadcast is running, or it has
 *            ended and manifestIndex says where its recording is
 *
 * A test stream (`Stream.test`) is a `draft` until its first broadcast, then
 * `live`, then `vod`. It is never `publishing` or `published`.
 */
export type StreamStatus = 'draft' | 'publishing' | 'published' | 'live' | 'vod';

export const STREAM_STATUSES: readonly StreamStatus[] = ['draft', 'publishing', 'published', 'live', 'vod'];

/** Limits copied from msrs-client so the two consoles feel the same. */
export const STREAM_LIMITS = {
  TITLE_MAX: 100,
  DESCRIPTION_MAX: 500,
  TAGS_MAX: 10,
  TAG_MAX_LENGTH: 20,
  LINKS_MAX: 4,
  LINK_LABEL_MAX: 40,
  LINK_HREF_MAX: 500,
  THUMBNAIL_MAX_BYTES: 5 * 1024 * 1024,
} as const;

export interface User {
  id: string;
  username: string;
  /** May add and remove users and sign anyone out. */
  isAdmin: boolean;
  createdAt: string;
  passwordChangedAt: string | null;
  /** ISO, or null for a user who has never signed in. */
  lastLoginAt: string | null;
}

/** One row of the Access page's user table, as `GET /api/auth/users` answers it. */
export interface UserSummary {
  id: string;
  username: string;
  isAdmin: boolean;
  createdAt: string;
  lastLoginAt: string | null;
  /** Open sessions this user currently has. */
  sessions: number;
}

export interface UserListResponse {
  users: UserSummary[];
}

export interface AddUserRequest {
  username: string;
  password: string;
  /** Defaults to false. The first user ever added is an admin regardless. */
  admin?: boolean;
}

export interface LoginRequest {
  username: string;
  password: string;
}

export interface ChangePasswordRequest {
  currentPassword: string;
  newPassword: string;
}

/** GET /api/auth/me */
export interface MeResponse {
  user: User;
}

/**
 * Another place a stream can be watched, such as its X or YouTube page, or a page that goes with it. The viewer
 * shows `label` as the link's text and opens `href`, which is always an https address.
 */
export interface StreamLink {
  label: string;
  href: string;
}

export interface Stream {
  id: string;
  /** Stream id inside the stream list feed; a UUID minted by the backend. */
  topic: string;
  /**
   * Feed owner address (hex, no 0x): the address the stream's stage signs as, or the backend's feed key's for a
   * stream with no stage. A stream that holds a recording keeps the owner it was recorded under.
   */
  owner: string;
  title: string;
  description: string;
  tags: string[];
  /** In the order the operator gave them. Empty when the stream has none. */
  links: StreamLink[];
  mediaType: MediaType;
  /** Null only on a row created before a schedule was required. */
  scheduledStartTime: string | null;
  /** True when a thumbnail image is stored for this stream. */
  hasThumbnail: boolean;
  /** Swarm reference (hex) of the uploaded thumbnail, once published. */
  thumbnailRef: string | null;
  status: StreamStatus;
  publishedAt: string | null;
  /**
   * Catalogue feed index this stream's entry was last written at: by its publish, a republish, a state or rendition
   * report, or a reconcile that rewrote or added it. A write for another stream copies the entry and leaves this.
   * Null while the stream is off the catalogue.
   */
  publishedFeedIndex: number | null;
  publishError: string | null;
  /** Feed index of the final manifest, reported by the uploader when the stream ends. */
  manifestIndex?: number | null;
  /** Seconds, reported by the uploader when the stream ends. */
  durationSeconds?: number | null;
  /** When the uploader reported the stream live, and when it reported it ended. */
  liveSince?: string | null;
  endedAt?: string | null;
  /**
   * When the stream was finished: the moment the admin changed its key for good, by Finish on the stream page or
   * by the restart window running out after the stream ended. A finished stream's old key is refused at the next
   * connect, so an old encoder profile cannot bring it back by mistake; it goes live again only with the new key,
   * copied from the page. Null while the stream can still come back, and on a stream that never went live. Cleared
   * by a broadcast that does go live again on the new key, which starts a new window at its next end.
   */
  finishedAt?: string | null;
  /**
   * Until when the stream can go live again on its current key: the end of the restart window, worked out by the
   * backend from `endedAt` and `STREAM_RESTART_WINDOW_MINUTES`, so the page never needs the setting. Set only while
   * the stream is `vod` and not finished; null otherwise. A time already past means the next sweep finishes it.
   */
  restartUntil?: string | null;
  /**
   * True while the console holds an edit this stream's catalogue entry does
   * not carry: its title, description, tags, media type, scheduled start or
   * thumbnail changed after the last write that rebuilt the entry from the
   * stream. A publish or republish clears it, and so do the uploader's state
   * and rendition reports, because each of those rebuilds the entry too. A
   * reconcile clears it as well, except on a stream whose new image is still
   * waiting to be uploaded, because a reconcile uploads nothing. The
   * uploader's reports never set it. Always false for a stream that is not on
   * the catalogue.
   */
  hasUnpublishedEdits: boolean;
  /**
   * The merged ABR ladder, when the uploader has reported rungs for this
   * stream. Absent for a single-rendition stream, and absent from the console's
   * stream routes for now: `POST /api/internal/streams/:id/renditions` is the
   * only answer that carries the ladder, and a later checkpoint surfaces it on
   * the console's own responses.
   */
  renditions?: Rendition[];
  /**
   * The stream's archive: which qualities play from an archive stamp, and
   * whether the catalogue lists only those. Absent on a stream with nothing
   * copied. `docs/architecture/web2-admin.md`, "Archiving a recording".
   */
  archive?: StreamArchiveSummary;
  /**
   * What the latest check of the recordings found of this one: `lost` when it could not be read from Swarm, and
   * `partly_lost` when some quality could not. Absent on a recording that read, on one never checked, and on a
   * stream that went live again since. `docs/architecture/web2-admin.md`, "Lost recordings".
   */
  recording?: 'lost' | 'partly_lost';
  /** When that check ended, ISO 8601. Absent with `recording`. */
  recordingCheckedAt?: string;
  /**
   * True for a test stream: one created through `POST /api/streams/test`, to check the devices, the encoder and the
   * path to a stage before an event. Set when the stream is created and never changed. A test stream is never on the
   * catalogue, so its `publishedAt`, `publishedFeedIndex` and `thumbnailRef` stay null, its `hasThumbnail` and
   * `hasUnpublishedEdits` stay false, and it carries no `archive`. `testStream.ts` says what it refuses.
   */
  test: boolean;
  /**
   * The address of the deployed viewer a test stream is watched on, any http or https one, as someone gave it on the
   * stream's page (`testStreamViewerUrlPath`). Null until given, and null on every stream that is no test stream.
   */
  viewerUrl: string | null;
  /**
   * True on an upload stream, one created to hold an uploaded video (`UPLOAD_STREAMS_PATH`): the insert sets it and
   * nothing changes it. Such a stream has no stage and is never live, so its `stageId` stays null and it carries no
   * encoder details. It is a draft until an import gives it its recording, and is published from then on as any
   * recorded stream is. Absent is read as false. `import.ts` says what it refuses.
   */
  upload?: boolean;
  /**
   * The stage the stream is broadcast on (`GET /api/stages` names it), or
   * null until one is picked. A draft needs one to be published. It changes
   * only while the stream is a draft, and a stream that holds a recording
   * keeps the one it has.
   */
  stageId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StreamInput {
  title: string;
  description: string;
  tags?: string[];
  /**
   * At most `STREAM_LIMITS.LINKS_MAX`, each with a label and an https address. An empty list clears them. Absent
   * leaves the stream's links as they are, and a new stream without any.
   */
  links?: StreamLink[];
  mediaType: MediaType;
  /** Required: a stream is a promise to viewers about when it starts. */
  scheduledStartTime: string;
  /**
   * The stage to broadcast on: one that is not retired and is supported, or
   * null for none. Absent leaves the stream's stage as it is. A change is
   * refused with 409 `stage_locked` once the stream is not a draft, or while
   * it holds a recording and a stage, and a stage that cannot take streams
   * with 409 `stage_unavailable`.
   */
  stageId?: string | null;
}

/** GET /api/streams */
export interface StreamListResponse {
  streams: Stream[];
}

/**
 * One rung of an ABR ladder: a rendition the uploader publishes as its own
 * manifest feed, signed by the same owner as the master. Field names and
 * semantics are swarm-hls-stream's `Rendition`, verbatim, because the same
 * objects ride on the catalogue entry the viewer reads.
 */
export interface Rendition {
  /** Rung name, e.g. '720p'. Letters, digits, '.' and '-' only (no '_'). */
  name: string;
  width: number;
  height: number;
  /** The rung's own manifest feed raw topic; a UUID, signed by the same owner. */
  topic: string;
  /** Peak observed segment bitrate, bits/s. HLS BANDWIDTH. */
  bandwidth: number;
  /** Mean bitrate, bits/s. HLS AVERAGE-BANDWIDTH. */
  avgBandwidth: number;
  /** Set once the rung finalized: feed index of its VOD manifest in `topic`. */
  index?: number;
  /** Set with `index`: recording length in seconds. */
  duration?: number;
}

/**
 * What lands in the stream list feed for one stream. Field names follow
 * swarm-hls-stream's StreamEntry (note lowercase `mediatype`) and add the
 * metadata msrs-client had and swarm-hls-stream dropped.
 */
export interface FeedStreamEntry {
  owner: string;
  topic: string;
  title: string;
  description: string;
  tags: string[];
  /** Present only on a stream that has links, so an entry without any is what it was before links existed. */
  links?: StreamLink[];
  state: CatalogState;
  mediatype: MediaType;
  /** Swarm reference hex of the thumbnail, or '' when there is none. */
  thumbnail: string;
  /** Null only on a row created before a schedule was required. */
  scheduledStartTime: string | null;
  /** ms since epoch, when this entry was last written. */
  timestamp: number;
  index?: number;
  duration?: number;
  /**
   * Both present only for a stream whose uploader publishes an ABR ladder, and
   * both absent otherwise. `group` equals the stream's `topic`: in admin mode
   * the declared topic *is* the master playlist's feed, and the rungs listed in
   * `renditions` (ascending by height) each have a feed of their own under the
   * same owner. Field names mirror swarm-hls-stream's `StreamEntry` and
   * `Rendition`, so its viewer reads this entry unchanged.
   */
  group?: string;
  renditions?: Rendition[];
}

/**
 * POST /api/streams/:id/publish and /unpublish, and the uploader's POST /api/internal/streams/:id/state.
 *
 * A state report of a test stream writes nothing to the catalogue: `written` is false, `feed.index` is the stream's
 * order number after this report, which `RenditionReportResponse.feed` describes, and `feed.entryCount` is 0.
 */
export interface PublishResult {
  stream: Stream;
  feed: {
    owner: string;
    topic: string;
    /** Hex topic as it appears in bee URLs. */
    topicHex: string;
    /** The index this call wrote at, or, when it wrote nothing, the one the feed already stands at. */
    index: number;
    entryCount: number;
  };
  /**
   * Whether this call wrote the catalogue. False for a republish whose entry the head already carries (apart from
   * its `timestamp`), which spends no slot, and for an unpublish of a stream that was not on the feed. True on every
   * real write.
   */
  written: boolean;
}

/**
 * POST /api/feed/reconcile — rewrites the stream list feed from the database.
 *
 * The repair path for a catalogue entry no request can reach: one whose stream
 * was unpublished and then deleted, so nothing holds the `(owner, topic)` that
 * would remove it. Entries written by anyone else are left untouched.
 *
 * `index` is the feed index of the repair write, or null when the catalogue
 * already matched the database and nothing was written. The three arrays are
 * stream topics.
 */
export interface FeedReconcileResult {
  index: number | null;
  /** Entries dropped: on the feed, no published stream behind them. */
  removed: string[];
  /** Entries added: published streams that were missing from the feed. */
  added: string[];
  /** Entries rewritten because they no longer matched their stream. */
  updated: string[];
  /** How many elements the feed holds now. */
  entryCount: number;
}

/** GET /api/config — public, unauthenticated. */
export interface PublicConfig {
  feed: {
    owner: string;
    topic: string;
    topicHex: string;
  };
  /** Base URL of the branded viewer, if configured, for "open in player" links. */
  viewerBaseUrl: string | null;
  /**
   * The look this host's console starts in for a browser whose admin picked none of their own. `DEFAULT_ADMIN_THEME`
   * unless the host's database holds another, and that again when the stored one is a look the console no longer
   * carries.
   */
  defaultTheme: AdminThemeName;
}

export interface ApiError {
  error: string;
  message?: string;
  errors?: string[];
}

/* ── Internal API: what the stream uploader calls ─────────────────────────
 * Routes under /api/internal, authenticated with a bearer token and never with
 * a session cookie. The manager's routes take the registrar token,
 * `INTERNAL_API_TOKEN`. The uploader's take its stage's own token, which the
 * manager generated and pushed by its sha256, and refuse the registrar token.
 * The uploader resolves a draft when an encoder connects and reports state
 * changes. The admin API stays the only writer of the stream list feed.
 */

/**
 * GET /api/internal/streams/by-ingest/:app/:stream (ingest stream id = `<app>/<stream>`)
 *
 * Answered for a stream on the caller's stage that is published, live or recorded, and for a test stream on it in
 * every status it has, a draft included: a test stream is never published, so its first broadcast starts from `draft`.
 */
export interface IngestLookupResponse {
  id: string;
  topic: string;
  owner: string;
  mediaType: MediaType;
  title: string;
  status: StreamStatus;
  /** The per-stream key the encoder must present as `key=`. */
  publishKey: string;
}

/**
 * POST /api/internal/streams/:id/state
 *
 * `live` may follow `vod`: a broadcast goes live again on the same feeds, and
 * that report clears the recording the stream last listed, rungs included.
 *
 * A test stream's reports are taken from `draft` too, and move its status as any stream's: its `vod` makes it `vod`,
 * and its rendition reports are answered with `vod` from then on.
 */
export interface StreamStateReport {
  state: 'live' | 'vod';
  /** Required with 'vod': feed index of the final manifest under the stream's topic. */
  index?: number;
  /** Seconds; with 'vod'. */
  duration?: number;
}

/** Response of POST /api/internal/streams/:id/state: the stream plus the feed write it caused. */
export type StreamStateResponse = PublishResult;

/**
 * POST /api/internal/streams/:id/renditions — one rung of an ABR ladder,
 * reported by the uploader as that rung starts delivering and again when it
 * finalizes (then carrying `index` and `duration`, both or neither).
 *
 * The admin merges the report into what it already stores for `(stream, name)`,
 * writes the merged ladder onto the catalogue entry, and answers with the
 * ladder as it now stands. It never moves the stream's status from a rendition
 * report: `live` and `vod` still come from POST /state.
 */
export type RenditionReport = Rendition;

/** Response of POST /api/internal/streams/:id/renditions. */
export interface RenditionReportResponse {
  stream: Stream;
  /** The merged ladder after this report, ascending by height. */
  renditions: Rendition[];
  ladder: {
    /** At least one rung, and every rung has an index. */
    finished: boolean;
    /** Finished now and not before this report — the uploader's cue to report `vod`. */
    flippedToFinished: boolean;
    /** Longest rung when finished, else null. Seconds. */
    duration: number | null;
  };
  /**
   * The catalogue write this report caused. The uploader orders the answers of one stream by `feed.index`, so an
   * answer that holds an older merge of the ladder never replaces a newer one.
   *
   * A test stream's report causes no catalogue write. Its `feed.index` is the stream's order number: a number the
   * admin keeps for that stream alone, which grows by one with every report it stores, in the step that stores it, so
   * a later merge always carries a higher one. It orders the answers and names no catalogue slot. `feed.owner`,
   * `feed.topic` and `feed.topicHex` are the catalogue's as ever, and `feed.entryCount` is 0.
   */
  feed: PublishResult['feed'];
}
