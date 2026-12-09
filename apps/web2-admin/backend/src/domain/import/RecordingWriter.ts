import { feedSlotAddress } from '../archive/chunkTree.js';

import type { SegmentedRung } from './ImportMedia.js';
import type { ImportNode } from './ImportNode.js';
import type { ImportQualityRow, ImportRow, ImportSegmentRow, ImportStore } from './ImportStore.js';
import { buildMasterPlaylist, buildRecordingPlaylist, rungTopicFor, type PlaylistEntry } from './recordingLayout.js';

/** What the writer keeps in the import's store: the ledger, and each quality's tag, posts and slot. */
export type RecordingWriterStore = Pick<ImportStore, 'segments' | 'addSegment' | 'saveQuality'>;

/** Where the writes go: the catalogue node, and the import's archive stamp. */
export interface ImportTarget {
  beeApiUrl: string;
  batchId: string;
}

export interface RecordingWriterOptions {
  /** Waits until the push window lets another post go, as the archive's copy does. Throws to stop the write. */
  admit?: () => Promise<void>;
}

/** What a quality's posting left: the tag it is under, and the posts made under it. */
export interface PostedQuality {
  tagUid: number;
  posts: number;
  segments: number;
}

/** The slots the playlists were written to: each quality's, and the master's in a ladder. */
export interface WrittenPlaylists {
  /** The slot the stream's own feed holds its recording at: always 0, a recording's one slot. */
  manifestIndex: number;
  qualities: Array<{ name: string; feedTopic: string; address: string }>;
  master: { address: string } | null;
}

/** The import is not one this writer can write, or its ledger disagrees with its segments; the message says why. */
export class RecordingWriteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecordingWriteError';
  }
}

/** Every playlist of an upload goes to slot 0: a player reads a slot above a recording's as the broadcast coming back. */
export const RECORDING_SLOT = 0;

const OWNER = /^[0-9a-f]{40}$/;

/**
 * Writes an uploaded video's recording to Swarm through an {@link ImportNode}, in the uploader's layout
 * (`recordingLayout.ts`), and keeps what it wrote in the import's store. `docs/architecture/vod-upload.md`, "What is
 * written" and "The job", is the design. Two calls, as the job's states go:
 *
 * - {@link postQuality}, in `writing`: a quality's segments, in order, under the quality's tag. Each reference the
 *   node answers goes into the ledger, and the quality's `posts` counts every post under its tag: where the posting
 *   carries on, and nothing the tag's `split`, which counts chunks, is held against.
 * - {@link writePlaylists}, in `verifying`, once every quality is on Swarm: each quality's recording playlist into slot
 *   0 of its feed, then, for a ladder, the master into slot 0 of the stream's own feed. In a ladder every quality gives
 *   segment n the top quality's length and date, the quality at position 0, with its own reference.
 *
 * It carries on where it stopped. The posts under a tag are its first segments, in order, so posting resumes at the
 * smaller of the ledger's length and the tag's posts; a segment posted again is the same chunks on the same stamp. A
 * tag the node no longer knows cannot say when the quality reached the network, so the quality is posted again from
 * its first segment under a new tag. A quality whose slot is recorded is not written again. The master holds no row
 * of its own: it is written again, the same chunk, until the import's last step records the stream's slot.
 */
export class RecordingWriter {
  constructor(
    private readonly node: ImportNode,
    private readonly store: RecordingWriterStore,
    private readonly options: RecordingWriterOptions = {},
  ) {}

  async postQuality(
    target: ImportTarget,
    quality: ImportQualityRow,
    rung: SegmentedRung,
    signal: AbortSignal,
  ): Promise<PostedQuality> {
    if (rung.segments.length === 0) throw new RecordingWriteError(`The quality ${quality.name} has no segment.`);
    const { import_id: importId, name } = quality;
    let tagUid = quality.tag_uid;
    let posts = quality.posts;
    if (tagUid !== null && (await this.node.readTag(target.beeApiUrl, tagUid, signal)) === null) tagUid = null;
    if (tagUid === null) {
      tagUid = await this.node.createTag(target.beeApiUrl, signal);
      posts = 0;
      await this.store.saveQuality(importId, name, { tagUid, posts });
    }

    const ledger = await this.checkedLedger(
      quality,
      rung.segments.map((segment) => segment.duration),
    );
    for (let sequence = Math.min(posts, ledger.length); sequence < rung.segments.length; sequence++) {
      signal.throwIfAborted();
      await this.options.admit?.();
      const segment = rung.segments[sequence]!;
      const reference = await this.node.postSegment(target.beeApiUrl, target.batchId, tagUid, segment.file, signal);
      const recorded = ledger[sequence];
      if (recorded && recorded.reference !== reference) {
        throw new RecordingWriteError(
          `Segment ${sequence} of ${name} came back as another reference than the ledger holds, so its file changed.`,
        );
      }
      if (!recorded) {
        await this.store.addSegment({
          import_id: importId,
          quality: name,
          sequence,
          reference,
          bytes: segment.bytes,
          duration_seconds: segment.duration,
        });
      }
      posts += 1;
      await this.store.saveQuality(importId, name, { posts });
    }
    return { tagUid, posts, segments: rung.segments.length };
  }

  /** `qualities` are every quality of the import, the file's own, at position 0, first. */
  async writePlaylists(
    target: ImportTarget,
    imported: Pick<ImportRow, 'id' | 'feed_owner' | 'anchor'>,
    streamTopic: string,
    qualities: readonly ImportQualityRow[],
    signal: AbortSignal,
  ): Promise<WrittenPlaylists> {
    if (!OWNER.test(imported.feed_owner)) {
      throw new RecordingWriteError('The feed owner is 40 hex digits in lower case, with no 0x.');
    }
    const ordered = [...qualities].sort((a, b) => a.position - b.position);
    const top = ordered[0];
    if (!top || top.position !== 0) throw new RecordingWriteError('The import has no quality of its own file.');
    const ladder = ordered.length > 1;
    const lengths = (await this.store.segments(imported.id, top.name)).map((row) => row.duration_seconds);
    if (lengths.length === 0) throw new RecordingWriteError(`The quality ${top.name} has no segment in the ledger.`);

    // Everything is checked and built before the first post, so a refusal writes nothing.
    const plans: Array<{ quality: ImportQualityRow; feedTopic: string; tagUid: number; text: string | null }> = [];
    for (const quality of ordered) {
      const feedTopic = checkedTopic(quality, streamTopic, ladder);
      const tagUid = taggedOf(quality);
      const rows = await this.store.segments(imported.id, quality.name);
      if (rows.length !== lengths.length) {
        throw new RecordingWriteError(
          `The quality ${quality.name} has ${rows.length} segments where ${top.name} has ${lengths.length}.`,
        );
      }
      // A quality whose slot is recorded is not written again.
      const entries: PlaylistEntry[] = rows.map((row, at) => ({ reference: row.reference, seconds: lengths[at]! }));
      const text = quality.manifest_index === null ? buildRecordingPlaylist(entries, imported.anchor.getTime()) : null;
      plans.push({ quality, feedTopic, tagUid, text });
    }
    const master = ladder
      ? buildMasterPlaylist(
          imported.feed_owner,
          ordered.map((quality) => ({
            width: sized(quality, quality.width),
            height: sized(quality, quality.height),
            topic: quality.feed_topic!,
            bandwidth: sized(quality, quality.bandwidth),
            avgBandwidth: sized(quality, quality.avg_bandwidth),
          })),
        )
      : null;

    const posts = new Map(ordered.map((quality) => [quality.name, quality.posts]));
    const written: WrittenPlaylists['qualities'] = [];
    for (const { quality, feedTopic, tagUid, text } of plans) {
      signal.throwIfAborted();
      if (text === null) {
        // Written already: the slot's address follows from the owner, the topic and the slot.
        const address = feedSlotAddress(imported.feed_owner, feedTopic, RECORDING_SLOT);
        written.push({ name: quality.name, feedTopic, address });
        continue;
      }
      const address = await this.post(
        target,
        imported.id,
        imported.feed_owner,
        quality.name,
        tagUid,
        feedTopic,
        text,
        posts,
        signal,
      );
      await this.store.saveQuality(imported.id, quality.name, { manifestIndex: RECORDING_SLOT });
      written.push({ name: quality.name, feedTopic, address });
    }
    if (master === null) return { manifestIndex: RECORDING_SLOT, qualities: written, master: null };

    signal.throwIfAborted();
    // The master goes under the top quality's tag, and counts among its posts.
    const address = await this.post(
      target,
      imported.id,
      imported.feed_owner,
      top.name,
      taggedOf(top),
      streamTopic,
      master,
      posts,
      signal,
    );
    return { manifestIndex: RECORDING_SLOT, qualities: written, master: { address } };
  }

  /**
   * One playlist into slot 0 of `owner`'s feed `topic`, counted among the posts of the quality whose tag it carries.
   * The owner is the import's `feed_owner`, the stream's owner, which the master's `swarm://` lines name as well.
   */
  private async post(
    target: ImportTarget,
    importId: string,
    owner: string,
    quality: string,
    tagUid: number,
    topic: string,
    text: string,
    posts: Map<string, number>,
    signal: AbortSignal,
  ): Promise<string> {
    await this.options.admit?.();
    const address = await this.node.postPlaylist(
      target.beeApiUrl,
      target.batchId,
      tagUid,
      { owner, topic, index: RECORDING_SLOT },
      text,
      signal,
    );
    const counted = (posts.get(quality) ?? 0) + 1;
    posts.set(quality, counted);
    await this.store.saveQuality(importId, quality, { posts: counted });
    return address.toLowerCase();
  }

  /**
   * The quality's ledger, refused unless it is its first segments, in order, each as long as the segment cut for that
   * place: a ledger of another cut cannot be carried on.
   */
  private async checkedLedger(quality: ImportQualityRow, durations: readonly number[]): Promise<ImportSegmentRow[]> {
    const ledger = await this.store.segments(quality.import_id, quality.name);
    ledger.forEach((row, at) => {
      if (row.sequence !== at || at >= durations.length || row.duration_seconds !== durations[at]) {
        throw new RecordingWriteError(
          `The ledger of ${quality.name} does not match its segments at ${at}, so its posting cannot carry on.`,
        );
      }
    });
    return ledger;
  }
}

/** The feed a quality's playlist goes to, refused unless it is the one the layout gives it. */
function checkedTopic(quality: ImportQualityRow, streamTopic: string, ladder: boolean): string {
  const expected = ladder ? rungTopicFor(streamTopic, quality.rendition ?? quality.name) : streamTopic;
  if (quality.feed_topic === null || quality.feed_topic.toLowerCase() !== expected.toLowerCase()) {
    throw new RecordingWriteError(`The quality ${quality.name} names another feed than its recording's.`);
  }
  return expected;
}

function taggedOf(quality: ImportQualityRow): number {
  if (quality.tag_uid === null) throw new RecordingWriteError(`The quality ${quality.name} was never posted.`);
  return quality.tag_uid;
}

function sized(quality: ImportQualityRow, value: number | null): number {
  if (value === null)
    throw new RecordingWriteError(`The quality ${quality.name} has no size or bitrate for the master.`);
  return value;
}
