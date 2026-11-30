import { randomBytes, randomUUID } from 'node:crypto';

import { sameFeedOwner } from '@streaming-monorepo/contracts';
import {
  sniffThumbnailMime,
  storedViewerUrl,
  type MediaType,
  type StreamLink,
  type StreamStatus,
  type TestStreamInput,
  type UploadStreamInput,
} from '@streaming-monorepo/web2-admin-common';

import {
  EDITABLE_STATUSES,
  THUMBNAIL_MIME_TYPES,
  type StageRow,
  type StreamRow,
  type ThumbnailRow,
} from '../types/index.js';

import { describeActor, describeStream, type Actor, type OperatorActor } from './actor.js';
import { recordAudit, type AuditLog } from './AuditLog.js';

import {
  MediaTypeLockedError,
  NotTestStreamError,
  StageLockedError,
  StageUnavailableError,
  StreamBusyError,
  StreamLiveError,
  StreamLockedError,
  StreamNotFoundError,
  StreamPublishedError,
  TestStreamError,
  ThumbnailNotAnImageError,
  ThumbnailNotFoundError,
  UnsupportedMediaTypeError,
  UploadStreamError,
  type StageLockReason,
  type StageUnavailableReason,
} from './errors/index.js';
import { asFeedOwner, type FeedIdentity } from './feedIdentity.js';
import { Logger } from './Logger.js';
import { describeStage, stageTakesStreams } from './StageService.js';
import { isScheduleLocked } from './streamState.js';
import type { ClearedThumbnail, StreamInsertData, StreamUpdateData } from './StreamRepository.js';

const logger = Logger.getInstance();

/** The slice of StreamRepository the console's stream edits need; a fake stands in. */
export interface StreamServiceStore {
  list(): Promise<StreamRow[]>;
  findById(id: string): Promise<StreamRow | null>;
  findThumbnail(id: string): Promise<ThumbnailRow | null>;
  insert(data: StreamInsertData): Promise<StreamRow>;
  update(id: string, data: StreamUpdateData, allowedFrom: readonly StreamStatus[]): Promise<StreamRow | null>;
  deleteById(id: string, allowedFrom: readonly StreamStatus[]): Promise<boolean>;
  setThumbnail(
    id: string,
    bytes: Buffer,
    mime: string,
    allowedFrom: readonly StreamStatus[],
  ): Promise<StreamRow | null>;
  clearThumbnail(id: string, allowedFrom: readonly StreamStatus[]): Promise<ClearedThumbnail | null>;
  setViewerUrl(id: string, viewerUrl: string | null): Promise<StreamRow | null>;
}

/**
 * How the stream edits and the publish read a stage: the columns a list reads,
 * so the SRT passphrase and the token hash are never selected here.
 * StageRepository's `findSummary`; a fake stands in.
 */
export interface StreamStageLookup {
  findSummary(stageId: string): Promise<StageRow | null>;
}

/** A validated StreamInput, with tags and scheduledStartTime settled. */
export interface StreamInputValues {
  title: string;
  description: string;
  tags: string[];
  /** The stream's links, an empty list for none, or absent to leave the stream's as they are. */
  links?: StreamLink[];
  mediaType: MediaType;
  scheduledStartTime: string;
  /** The stage to broadcast on, null for none, or absent to leave the stream's as it is. */
  stageId?: string | null;
}

/** A validated UploadStreamInput, with tags settled: what an upload stream is created from. */
export type UploadStreamValues = Required<Pick<UploadStreamInput, 'title' | 'description' | 'scheduledStartTime'>> & {
  tags: string[];
};

/**
 * Why a stage cannot take a new stream, or null when it can: the admin knows
 * it, the manager has not retired it, and it runs an engine the admin takes
 * streams on. A stream already on a stage that is retired later keeps it;
 * this is asked only of a stage being picked.
 */
export function stageUnavailability(stage: StageRow | null): StageUnavailableReason | null {
  if (!stage) return 'unknown';
  if (stage.retired_observed_at !== null) return 'retired';
  if (!stageTakesStreams(stage.engine)) return 'unsupported';
  return null;
}

/**
 * Why the stream cannot move to `stageId`, or null when it can. Naming the
 * stage it has is not a move. Publishing fixes the stage, because the entry
 * and every viewer link carry the stage's owner, so only a draft moves; and a
 * draft that holds a recording keeps the stage the recording was made on.
 * One that holds a recording and no stage, a row older than stages, may be
 * given its first.
 */
export function stageLockFor(stream: StreamRow, stageId: string | null): StageLockReason | null {
  if (stageId === stream.stage_id) return null;
  if (stream.status !== 'draft') return 'published';
  if (stream.manifest_index !== null && stream.stage_id !== null) return 'recording';
  return null;
}

/**
 * Whether a stage fits a draft older than stages that holds a recording and no
 * stage. Its recording is signed as the row's owner, the brand key's address
 * when it was made, and a row that holds a recording never changes owner, so
 * it takes only a stage that signs as that address. Any other stream fits any
 * stage that takes streams.
 */
export function stageFitsRecording(stream: StreamRow, stage: Pick<StageRow, 'owner'>): boolean {
  return stream.manifest_index === null || sameFeedOwner(stream.owner, stage.owner);
}

/**
 * The owner a stream on `stage` signs its feeds as: the stage's, in the form a
 * row keeps it, or the brand key's for a stream with no stage.
 */
export function ownerOnStage(stage: Pick<StageRow, 'owner'> | null, brandOwner: string): string {
  return stage ? asFeedOwner(stage.owner) : brandOwner;
}

/**
 * Whether an edit would move a published stream's ingest address. The ingest
 * stream id is `<mediaType>/<topic>`, so the media type is half of what the
 * streamer has already typed into OBS — and, once the uploader looks drafts up
 * by that id, half of how the draft is found. A draft has told nobody anything
 * yet, and `publishing` is refused by the status transition instead.
 */
export function isMediaTypeLocked(stream: StreamRow, mediaType: MediaType): boolean {
  if (mediaType === stream.media_type) return false;
  // An upload stream is video from its creation, in every status: the admin cuts a video file into its recording.
  if (stream.upload) return true;
  return stream.status === 'published' || stream.status === 'live' || stream.status === 'vod';
}

/** The console's names for the fields an edit can change, as the form has them. */
export type EditableField = 'title' | 'description' | 'tags' | 'links' | 'mediaType' | 'scheduledStartTime';

/**
 * Which of the form's fields differ between two versions of a row: what an
 * edit actually changed. The console PUTs the whole form on every save, so
 * this is usually shorter than what it sent, and often empty.
 */
export function changedFields(before: StreamRow, after: StreamRow): EditableField[] {
  const changed: EditableField[] = [];
  if (before.title !== after.title) changed.push('title');
  if (before.description !== after.description) changed.push('description');
  if (before.tags.length !== after.tags.length || before.tags.some((tag, i) => tag !== after.tags[i])) {
    changed.push('tags');
  }
  if (
    before.links.length !== after.links.length ||
    before.links.some((link, i) => link.label !== after.links[i]!.label || link.href !== after.links[i]!.href)
  ) {
    changed.push('links');
  }
  if (before.media_type !== after.media_type) changed.push('mediaType');
  if ((before.scheduled_start_time?.getTime() ?? null) !== (after.scheduled_start_time?.getTime() ?? null)) {
    changed.push('scheduledStartTime');
  }
  return changed;
}

/**
 * The statuses a stream is deleted from: a draft, and a test stream whenever it is not live. A recorded stream that is
 * no test stream is on the catalogue and is unpublished first; a test stream never is.
 */
export function deletableFrom(stream: Pick<StreamRow, 'test'>): readonly StreamStatus[] {
  return stream.test ? ['draft', 'vod'] : ['draft'];
}

/** 16 random bytes hex: the `key=` credential in an ingest URL. */
export function newPublishKey(): string {
  return randomBytes(16).toString('hex');
}

export class StreamService {
  constructor(
    private readonly streams: StreamServiceStore,
    private readonly stages: StreamStageLookup,
    private readonly feed: FeedIdentity,
    private readonly audit: AuditLog,
  ) {}

  async list(): Promise<StreamRow[]> {
    return this.streams.list();
  }

  async get(id: string): Promise<StreamRow> {
    const stream = await this.streams.findById(id);
    if (!stream) throw new StreamNotFoundError(id);
    return stream;
  }

  /**
   * The actor's user id is recorded on the row and never read back to scope
   * anything: it says who drafted the stream, not who may act on it. Only an
   * operator drafts one.
   */
  async create(actor: OperatorActor, input: StreamInputValues): Promise<StreamRow> {
    const stageId = input.stageId ?? null;
    const stage = stageId !== null ? await this.assignableStage(stageId) : null;
    const created = await this.streams.insert({
      user_id: actor.userId,
      // The stream id viewers see. Minted here, not in the browser as
      // msrs-client did, so it is unique and owned by a row from the start.
      topic: randomUUID(),
      // A stream signs as its stage does. One with no stage yet keeps the
      // brand key's address, and takes its stage's when it is given one.
      owner: ownerOnStage(stage, this.feed.owner),
      title: input.title,
      description: input.description,
      tags: input.tags,
      links: input.links ?? [],
      media_type: input.mediaType,
      scheduled_start_time: input.scheduledStartTime,
      publish_key: newPublishKey(),
      stage_id: stageId,
    });

    logger.info(
      `[Stream] ${describeActor(actor)} created ${describeStream(created)}${stageId ? ` on stage ${stageId}` : ''}`,
    );
    await recordAudit(this.audit, {
      actor,
      action: 'stream.create',
      streamId: created.id,
      topic: created.topic,
      statusBefore: null,
      statusAfter: created.status,
      details: { title: created.title, mediaType: created.media_type, stageId: created.stage_id },
    });
    return created;
  }

  /**
   * A test stream: one of its own, on a stage that takes streams, marked as a test by this insert and never after. It
   * is created from a title, a media type and a stage, with an empty description, no tags and no scheduled start,
   * which are promises to viewers. docs/architecture/test-streams.md.
   */
  async createTest(actor: OperatorActor, input: TestStreamInput): Promise<StreamRow> {
    const stage = await this.assignableStage(input.stageId);
    const created = await this.streams.insert({
      user_id: actor.userId,
      topic: randomUUID(),
      owner: ownerOnStage(stage, this.feed.owner),
      title: input.title,
      description: '',
      tags: [],
      links: [],
      media_type: input.mediaType,
      scheduled_start_time: null,
      publish_key: newPublishKey(),
      stage_id: input.stageId,
      test: true,
    });

    logger.info(`[Stream] ${describeActor(actor)} created test ${describeStream(created)} on stage ${input.stageId}`);
    await recordAudit(this.audit, {
      actor,
      action: 'stream.create',
      streamId: created.id,
      topic: created.topic,
      statusBefore: null,
      statusAfter: created.status,
      details: { title: created.title, mediaType: created.media_type, stageId: created.stage_id, test: true },
    });
    return created;
  }

  /**
   * An upload stream: one of its own that holds an uploaded video in place of a broadcast, marked by this insert and
   * never after. It has no stage, so its owner is the brand key's address, the key the admin signs its recording
   * with, and its media type is video. It is a draft until an import gives it its recording.
   * docs/architecture/vod-upload.md.
   */
  async createUpload(actor: OperatorActor, input: UploadStreamValues): Promise<StreamRow> {
    const created = await this.streams.insert({
      user_id: actor.userId,
      topic: randomUUID(),
      owner: ownerOnStage(null, this.feed.owner),
      title: input.title,
      description: input.description,
      tags: input.tags,
      media_type: 'video',
      scheduled_start_time: input.scheduledStartTime,
      // The column holds a key on every row. No encoder is ever given this one, and nothing changes it.
      publish_key: newPublishKey(),
      stage_id: null,
      upload: true,
      links: [],
    });

    logger.info(`[Stream] ${describeActor(actor)} created upload ${describeStream(created)}`);
    await recordAudit(this.audit, {
      actor,
      action: 'stream.create',
      streamId: created.id,
      topic: created.topic,
      statusBefore: null,
      statusAfter: created.status,
      details: { title: created.title, mediaType: created.media_type, stageId: null, upload: true },
    });
    return created;
  }

  /**
   * Editing a published stream leaves it published and does not touch the
   * feed: what the feed says is what was published, until the operator
   * republishes explicitly. The same holds once the stream is live or
   * recorded — a title fixed mid-broadcast reaches viewers on the next
   * republish, which keeps the state it is in.
   *
   * A save that changed nothing is logged but not audited: nothing moved, in
   * the row or in `content_edited_at`, and the console saves the whole form
   * every time.
   */
  async update(actor: Actor, id: string, input: StreamInputValues): Promise<StreamRow> {
    const existing = await this.streams.findById(id);
    if (!existing) throw new StreamNotFoundError(id);
    // Its title, media type and stage stay as it was created, and it has nothing else a form sets.
    if (existing.test) throw new TestStreamError(id, 'edit');
    // No stage broadcasts an upload stream. A form that names none, or leaves the field out, is an edit like any.
    if (existing.upload && input.stageId != null) throw new UploadStreamError(id, 'stage');
    if (isMediaTypeLocked(existing, input.mediaType)) {
      throw new MediaTypeLockedError(id, existing.media_type);
    }
    if (isScheduleLocked(existing, input.scheduledStartTime)) {
      throw new StreamLockedError(id, 'scheduledStartTime');
    }
    const stageId = input.stageId;
    const movesStage = stageId !== undefined && stageId !== existing.stage_id;
    // The owner the stream takes with its new stage. A row that holds a
    // recording keeps its own, so it is left out of the write for one.
    let owner: string | undefined;
    if (movesStage) {
      const lock = stageLockFor(existing, stageId);
      if (lock) throw new StageLockedError(id, lock);
      const stage = stageId !== null ? await this.assignableStage(stageId) : null;
      if (stage && !stageFitsRecording(existing, stage)) throw new StageLockedError(id, 'owner');
      if (existing.manifest_index === null) owner = ownerOnStage(stage, this.feed.owner);
    }

    const updated = await this.streams.update(
      id,
      {
        title: input.title,
        description: input.description,
        tags: input.tags,
        // Absent stays absent: the row read above may be older than links another save wrote meanwhile.
        ...(input.links !== undefined ? { links: input.links } : {}),
        media_type: input.mediaType,
        scheduled_start_time: input.scheduledStartTime,
        ...(movesStage ? { stage_id: stageId } : {}),
        ...(owner !== undefined ? { owner } : {}),
      },
      EDITABLE_STATUSES,
    );
    if (!updated) return this.refuse(id, movesStage ? stageId : undefined);

    const changed = changedFields(existing, updated);
    const stageMoved = movesStage && updated.stage_id !== existing.stage_id;
    if (changed.length === 0 && !stageMoved) {
      logger.info(`[Stream] ${describeActor(actor)} saved ${describeStream(updated)} with no changes`);
      return updated;
    }

    if (changed.length > 0) {
      logger.info(`[Stream] ${describeActor(actor)} updated ${describeStream(updated)}: ${changed.join(', ')}`);
      await recordAudit(this.audit, {
        actor,
        action: 'stream.update',
        streamId: updated.id,
        topic: updated.topic,
        statusBefore: existing.status,
        statusAfter: updated.status,
        details: { changed },
      });
    }
    if (stageMoved) {
      logger.info(
        `[Stream] ${describeActor(actor)} moved ${describeStream(updated)} from stage ${existing.stage_id ?? '(none)'} to ${updated.stage_id ?? '(none)'}${
          updated.owner === existing.owner ? '' : `, owner ${existing.owner} → ${updated.owner}`
        }`,
      );
      await recordAudit(this.audit, {
        actor,
        action: 'stream.stage',
        streamId: updated.id,
        topic: updated.topic,
        statusBefore: existing.status,
        statusAfter: updated.status,
        details: {
          from: existing.stage_id,
          to: updated.stage_id,
          ...(updated.owner === existing.owner ? {} : { ownerFrom: existing.owner, ownerTo: updated.owner }),
        },
      });
    }
    return updated;
  }

  /** The stage, when it can take a new stream; otherwise refuses with why not. */
  private async assignableStage(stageId: string): Promise<StageRow> {
    const stage = await this.stages.findSummary(stageId);
    const reason = stageUnavailability(stage);
    if (reason) {
      logger.info(
        `[Stream] refused stage ${stage ? describeStage({ name: stage.name, stageId }) : stageId}: ${reason}`,
      );
      throw new StageUnavailableError(stageId, reason);
    }
    return stage!;
  }

  /**
   * Read first so the log line and the audit row can still name the stream
   * once it is gone, and so a test stream is deleted from the statuses it may
   * be (`deletableFrom`): its mark never changes. The DELETE is conditional on
   * its own, so a row that moves out of those between the two is refused, not
   * deleted.
   */
  async remove(actor: Actor, id: string): Promise<void> {
    const before = await this.streams.findById(id);
    if (before && (await this.streams.deleteById(id, deletableFrom(before)))) {
      logger.info(`[Stream] ${describeActor(actor)} deleted ${describeStream(before)}`);
      await recordAudit(this.audit, {
        actor,
        action: 'stream.delete',
        streamId: id,
        topic: before.topic,
        statusBefore: before.status,
        statusAfter: null,
        details: {
          title: before.title,
          ...(before.test ? { test: true } : {}),
          ...(before.upload ? { upload: true } : {}),
        },
      });
      return;
    }

    const existing = await this.streams.findById(id);
    if (!existing) throw new StreamNotFoundError(id);
    if (existing.status === 'publishing') {
      throw new StreamBusyError(id, existing.status);
    }
    // A live stream cannot even be unpublished: only the streamer can end it.
    if (existing.status === 'live') throw new StreamLiveError(id);
    // published / vod: it is in the feed, so unpublish comes first.
    throw new StreamPublishedError(id, existing.status);
  }

  async setThumbnail(actor: Actor, id: string, contentType: string, bytes: Buffer): Promise<StreamRow> {
    const mime = normaliseThumbnailMime(contentType);
    if (!THUMBNAIL_MIME_TYPES.includes(mime)) {
      throw new UnsupportedMediaTypeError(contentType, THUMBNAIL_MIME_TYPES);
    }
    // No viewer is shown a card for a test stream. Its mark never changes, so the read decides, and the database's
    // check refuses an image on one besides.
    if ((await this.streams.findById(id))?.test) throw new TestStreamError(id, 'thumbnail');
    // The bytes decide, not the claim: a renamed text file would otherwise be stored and served as
    // a picture nobody can see, and a JPEG named .png is stored as what it really is.
    const actual = sniffThumbnailMime(bytes);
    if (!actual) throw new ThumbnailNotAnImageError(mime);
    const updated = await this.streams.setThumbnail(id, bytes, actual, EDITABLE_STATUSES);
    if (!updated) return this.refuse(id);

    logger.info(
      `[Stream] ${describeActor(actor)} set the thumbnail of ${describeStream(updated)}: ${actual}, ${bytes.length} bytes`,
    );
    await recordAudit(this.audit, {
      actor,
      action: 'stream.thumbnail.set',
      streamId: updated.id,
      topic: updated.topic,
      statusBefore: updated.status,
      statusAfter: updated.status,
      details: { mime: actual, bytes: bytes.length },
    });
    return updated;
  }

  /**
   * Sets, changes or clears a test stream's viewer address, in every status it has. The route has already refused an
   * address with a `viewerUrlProblem`; this stores it as `storedViewerUrl` gives it, and an empty one clears it. A
   * stream that is no test stream holds none. Every set is audited, a clear included.
   */
  async setViewerUrl(actor: Actor, id: string, url: string | null): Promise<StreamRow> {
    const viewerUrl = storedViewerUrl(url);
    const updated = await this.streams.setViewerUrl(id, viewerUrl);
    if (!updated) {
      const existing = await this.streams.findById(id);
      if (!existing) throw new StreamNotFoundError(id);
      throw new NotTestStreamError(id);
    }

    logger.info(
      `[Stream] ${describeActor(actor)} ${viewerUrl === null ? 'cleared the viewer address of' : `set the viewer address of`} ${describeStream(updated)}${viewerUrl === null ? '' : ` to ${viewerUrl}`}`,
    );
    await recordAudit(this.audit, {
      actor,
      action: 'stream.viewer_url.set',
      streamId: updated.id,
      topic: updated.topic,
      statusBefore: updated.status,
      statusAfter: updated.status,
      details: { viewerUrl, test: true },
    });
    return updated;
  }

  async getThumbnail(id: string): Promise<ThumbnailRow> {
    const found = await this.streams.findThumbnail(id);
    if (found) return found;

    // Distinguish "no such stream" from "stream without a thumbnail": both are
    // 404s, but not the same one.
    const stream = await this.streams.findById(id);
    if (!stream) throw new StreamNotFoundError(id);
    throw new ThumbnailNotFoundError(id);
  }

  /**
   * Logged and audited only when there was an image to remove, which the
   * clear itself reports: it reads the row under its own lock, so an image
   * another operator set a moment earlier counts as removed, and two clears
   * that race record one entry between them.
   */
  async removeThumbnail(actor: Actor, id: string): Promise<StreamRow> {
    const cleared = await this.streams.clearThumbnail(id, EDITABLE_STATUSES);
    if (!cleared) return this.refuse(id);
    const { stream, removed } = cleared;
    if (!removed) return stream;

    logger.info(`[Stream] ${describeActor(actor)} cleared the thumbnail of ${describeStream(stream)}`);
    await recordAudit(this.audit, {
      actor,
      action: 'stream.thumbnail.clear',
      streamId: stream.id,
      topic: stream.topic,
      statusBefore: stream.status,
      statusAfter: stream.status,
    });
    return stream;
  }

  /**
   * A conditional UPDATE returned nothing: say which reason it was. `stageId`
   * is the stage the update tried to move the stream to, when it tried to:
   * the row may have been published, or taken a recording, since it was read,
   * and the stage may have been retired.
   * Always throws.
   */
  private async refuse(id: string, stageId?: string | null): Promise<never> {
    const existing = await this.streams.findById(id);
    if (!existing) throw new StreamNotFoundError(id);
    if (stageId !== undefined && existing.status !== 'publishing') {
      const lock = stageLockFor(existing, stageId);
      if (lock) throw new StageLockedError(id, lock);
      // The UPDATE takes a stage only while it can take streams, so the
      // manager may have retired it since the service looked.
      if (stageId !== null) {
        const stage = await this.stages.findSummary(stageId);
        const reason = stageUnavailability(stage);
        if (reason) throw new StageUnavailableError(stageId, reason);
        // The UPDATE gives a row with a recording only a stage that signs as
        // its owner, and the manager may have rotated the stage's key since.
        if (stage && !stageFitsRecording(existing, stage)) throw new StageLockedError(id, 'owner');
      }
    }
    throw new StreamBusyError(id, existing.status);
  }
}

/** `image/png; charset=binary` → `image/png`. */
export function normaliseThumbnailMime(contentType: string): string {
  return contentType.split(';')[0]!.trim().toLowerCase();
}
