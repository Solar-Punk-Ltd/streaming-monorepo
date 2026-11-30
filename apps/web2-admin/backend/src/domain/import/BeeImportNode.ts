import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';

import { Bee, BeeResponseError, FeedIndex, PrivateKey, Topic } from '@ethersphere/bee-js';

import { ArchiveNodeError, BeeArchiveNode, type ArchiveNode, type TagReading } from '../archive/ArchiveNode.js';
import { feedSlotAddress } from '../archive/chunkTree.js';

import { IMPORT_SEGMENT_REDUNDANCY_LEVEL, type ImportFeedSlot, type ImportNode } from './ImportNode.js';

/** One upload, of a segment or a playlist: a node that answers nothing in this long is not answering. */
export const IMPORT_CALL_TIMEOUT_MS = 120_000;

/**
 * The real {@link ImportNode}. Segments and playlists go through bee-js, which writes a playlist the way the uploader
 * writes its own, `updateFeedWithPayload`; tags and the stamp's buckets are the archive's own calls, through
 * {@link BeeArchiveNode}. Every post carries the tag and no `swarm-deferred-upload`.
 *
 * Refusals answer as the archive's do: `batch_full` (402), `tag_gone` (404 naming the tag), `batch_unusable` (any other
 * 404, or 422), `wrong_address` for a slot of another owner than the key signs as, refused before anything is posted,
 * or for a playlist the node stored anywhere but its slot, and `node` for a node that did not answer
 * in {@link IMPORT_CALL_TIMEOUT_MS} or answered anything else. The caller's abort stays its own, and a segment file
 * that cannot be read is the file system's error, before anything is sent.
 */
export class BeeImportNode implements ImportNode {
  private readonly signer: PrivateKey;

  /** `feedPrivateKey` is the brand key, `FEED_PRIVATE_KEY`, the one the catalogue is signed with. */
  constructor(
    feedPrivateKey: string,
    private readonly bookkeeping: Pick<ArchiveNode, 'createTag' | 'readTag' | 'bucketSum'> = new BeeArchiveNode(),
    private readonly timeoutMs: number = IMPORT_CALL_TIMEOUT_MS,
  ) {
    this.signer = new PrivateKey(feedPrivateKey);
  }

  /** The address the playlists are signed as, 40 hex digits in lower case with no 0x. */
  get owner(): string {
    return this.signer.publicKey().address().toHex();
  }

  createTag(url: string, signal: AbortSignal): Promise<number> {
    return this.bookkeeping.createTag(url, signal);
  }

  readTag(url: string, uid: number, signal: AbortSignal): Promise<TagReading | null> {
    return this.bookkeeping.readTag(url, uid, signal);
  }

  bucketSum(url: string, batchId: string, signal: AbortSignal): Promise<number> {
    return this.bookkeeping.bucketSum(url, batchId, signal);
  }

  async postSegment(url: string, batchId: string, tagUid: number, file: string, signal: AbortSignal): Promise<string> {
    // A file that is not there is the buffer's fault, not the node's: it throws as it is, before a request.
    await stat(file);
    const body = createReadStream(file, { signal });
    try {
      const result = await this.bee(url, signal).data.upload(batchId, body, {
        redundancyLevel: IMPORT_SEGMENT_REDUNDANCY_LEVEL,
        tag: tagUid,
      });
      return result.reference.toHex();
    } catch (error) {
      throw refusalOf(error, signal, 'a segment upload');
    } finally {
      body.destroy();
    }
  }

  async postPlaylist(
    url: string,
    batchId: string,
    tagUid: number,
    slot: ImportFeedSlot,
    text: string,
    signal: AbortSignal,
  ): Promise<string> {
    // A slot of another owner is one no reader of the stream looks at: refused before anything is posted.
    const owner = slot.owner.toLowerCase();
    if (owner !== this.owner) {
      throw new ArchiveNodeError(
        'wrong_address',
        `The brand key signs as ${this.owner.slice(0, 8)}…, not as ${owner.slice(0, 8)}…, the owner of the slot.`,
      );
    }
    // Encoded here, as BeeFeedGateway does: bee-js decides between an inline payload and a wrapped one on `.length`,
    // which counts UTF-16 units for a string.
    const payload = new TextEncoder().encode(text);
    let address: string;
    try {
      const result = await this.bee(url, signal)
        .feed.makeWriter(Topic.fromString(slot.topic), this.signer)
        .uploadPayload(batchId, payload, { index: FeedIndex.fromBigInt(BigInt(slot.index)), tag: tagUid });
      address = result.reference.toHex().toLowerCase();
    } catch (error) {
      throw refusalOf(error, signal, 'a playlist upload');
    }
    const expected = feedSlotAddress(owner, slot.topic, slot.index);
    if (address !== expected) {
      throw new ArchiveNodeError(
        'wrong_address',
        `The node stored a playlist as ${address.slice(0, 12)}…, where its slot is ${expected.slice(0, 12)}….`,
      );
    }
    return address;
  }

  private bee(url: string, signal: AbortSignal): Bee {
    return new Bee(url, { timeout: this.timeoutMs, signal });
  }
}

/** A failure as the archive reads it: the caller's abort stays its own, a refusal is named, anything else is the node's. */
function refusalOf(error: unknown, signal: AbortSignal, what: string): unknown {
  if (signal.aborted) return error;
  if (error instanceof BeeResponseError) {
    if (error.status === 402) return new ArchiveNodeError('batch_full', 'The archive stamp is full.', 402);
    if (error.status === 404 && /tag/i.test(JSON.stringify(error.responseBody ?? ''))) {
      return new ArchiveNodeError('tag_gone', "The node does not know the import's tag.", 404);
    }
    if (error.status === 404 || error.status === 422) {
      return new ArchiveNodeError('batch_unusable', 'The archive stamp cannot be used.', error.status);
    }
    return new ArchiveNodeError('node', `The node answered ${error.status} to ${what}.`, error.status ?? null);
  }
  return new ArchiveNodeError('node', `The node could not be reached for ${what}.`);
}
