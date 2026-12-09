/**
 * What an import asks of a Bee node, over its HTTP API: a segment posted whole, a playlist written into a feed slot,
 * a tag created and read, and the stamps a batch has used. The node is the catalogue node, and the batch an archive
 * stamp on it. `docs/architecture/vod-upload.md`, "What is written", is the design.
 *
 * Every post goes with `swarm-tag` and without `swarm-deferred-upload`, as the archive's do: with a tag, Bee defers
 * the push and the tag counts it. One post here is a whole segment or a playlist, which the node splits, so the
 * tag's `split` counts chunks, many to a post. A refusal is an {@link ArchiveNodeError} with the archive's own problems, so a full
 * or unusable batch reads the same in both jobs.
 */

import type { TagReading } from '../archive/ArchiveNode.js';

/** The redundancy level every segment is posted with, the level the stage's uploader posts a segment with. */
export const IMPORT_SEGMENT_REDUNDANCY_LEVEL = 1;

/**
 * A feed slot a playlist is written into: the feed's owner, 40 hex digits in lower case with no 0x, as the stream's
 * row and the import's `feed_owner` hold it, the feed's topic as the UUID the admin holds, and the slot's index.
 */
export interface ImportFeedSlot {
  owner: string;
  topic: string;
  index: number;
}

export interface ImportNode {
  createTag(url: string, signal: AbortSignal): Promise<number>;
  /** The tag, or null when the node does not know it. */
  readTag(url: string, uid: number, signal: AbortSignal): Promise<TagReading | null>;
  /** The stamps the batch has used: the sum of `GET /stamps/{id}/buckets`' counts. */
  bucketSum(url: string, batchId: string, signal: AbortSignal): Promise<number>;
  /**
   * Posts the segment file at `file` through `POST /bytes`, streamed from disk, with
   * {@link IMPORT_SEGMENT_REDUNDANCY_LEVEL}, under the batch and the tag. Answers the reference the node gave, 64 hex
   * digits in lower case. The same bytes under the same batch give the same reference and take no more room, so a
   * segment posted again after a restart costs a push and nothing else.
   */
  postSegment(url: string, batchId: string, tagUid: number, file: string, signal: AbortSignal): Promise<string>;
  /**
   * Writes `text` into `slot` of a feed the brand key owns, under the batch and the tag, as bee-js's
   * `updateFeedWithPayload` writes one: a text above 4096 bytes is uploaded first and the single-owner chunk wraps
   * its root, which is how `BeeRecordingSource` and the players read a recording's playlist. The brand key signs it,
   * the key the catalogue is signed with, and the implementation holds it; no caller passes a key. When that key
   * signs as another address than `slot.owner`, the call throws an `ArchiveNodeError` `wrong_address` before it posts
   * anything: a slot under another owner is one no reader of the stream finds. Answers the slot's chunk address.
   */
  postPlaylist(
    url: string,
    batchId: string,
    tagUid: number,
    slot: ImportFeedSlot,
    text: string,
    signal: AbortSignal,
  ): Promise<string>;
}
