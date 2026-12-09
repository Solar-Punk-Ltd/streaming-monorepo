import { IMPORT_PART_MAX_BYTES } from '@streaming-monorepo/web2-admin-common';

import { ImportOffsetError, sendImportPart } from '../../api';
import { ApiError } from '../../http';

/** The waits before each new try of a part that did not get through, in milliseconds. After the last, it gives up. */
export const PART_RETRY_WAITS_MS: readonly number[] = [1_000, 2_000, 5_000, 10_000, 20_000];

/** The rate is what was sent over this last stretch of time. */
export const RATE_WINDOW_MS = 10_000;

/** The rate of a transfer over its last seconds, from the totals seen at each moment. */
export class RateMeter {
  private samples: { at: number; bytes: number }[] = [];

  /** Forgets every sample: the next ones start a new rate, as after a pause. */
  reset(): void {
    this.samples = [];
  }

  add(at: number, totalBytes: number): void {
    this.samples.push({ at, bytes: totalBytes });
    while (this.samples.length > 2 && this.samples[1].at <= at - RATE_WINDOW_MS) this.samples.shift();
  }

  /** Bytes per second over the window, or null before two samples a moment apart. */
  rate(): number | null {
    if (this.samples.length < 2) return null;
    const first = this.samples[0];
    const last = this.samples[this.samples.length - 1];
    const seconds = (last.at - first.at) / 1000;
    if (seconds <= 0) return null;
    return Math.max(0, (last.bytes - first.bytes) / seconds);
  }
}

/** The smallest part the sender goes down to when the server answers a part as too large. */
export const PART_MIN_BYTES = 64 * 1024;

/**
 * Why sending stopped before the end of the file:
 * - `aborted`: paused or cancelled in this tab.
 * - `stopped`: the server takes no part now, `import_refused` `not_now`: paused elsewhere, or past receiving.
 * - `gone`: the import is no longer on the server, `import_not_found`: cancelled or replaced elsewhere.
 * - `refused`: a part the server would not take, with its sentence.
 * - `failed`: the network or the server, after the tries.
 *
 * The first three are no error: the import on the server, read again, says where it stands.
 */
export type SendStop =
  | { kind: 'aborted' }
  | { kind: 'stopped' }
  | { kind: 'gone' }
  | { kind: 'refused'; message: string }
  | { kind: 'failed'; message: string };

export interface SendOptions {
  importId: string;
  file: Blob;
  /** Where the server's copy ends now: the first part starts here. */
  from: number;
  partBytes?: number;
  signal: AbortSignal;
  /** Called after every part the server took, with how much of the file it holds. */
  onProgress: (bytesReceived: number) => void;
  /** Stand-ins for tests. */
  sendPart?: typeof sendImportPart;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  retryWaits?: readonly number[];
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

/** A failure worth another try: the network, or the server not answering as itself. */
function retryable(error: unknown): boolean {
  if (error instanceof ApiError) return error.status >= 500 || error.status === 408 || error.status === 429;
  return error instanceof TypeError;
}

/**
 * Sends the file from `from` to its end, one part after another, each at the offset where the server's copy ends,
 * in parts of `partBytes`: the options' `partMaxBytes`, or `IMPORT_PART_MAX_BYTES` when no options were read.
 * A part refused for its offset is not an error: the server says where its copy ends, and the next part starts there.
 * A part the network lost is tried again after a wait, a few times. Answers null once the server holds the whole
 * file, or why it stopped: aborted (paused or cancelled here), refused by the server (paused or cancelled elsewhere,
 * or a part it would not take), or failed after the tries.
 */
export async function sendFile(options: SendOptions): Promise<SendStop | null> {
  const {
    importId,
    file,
    signal,
    onProgress,
    partBytes = IMPORT_PART_MAX_BYTES,
    sendPart = sendImportPart,
    sleep = abortableSleep,
    retryWaits = PART_RETRY_WAITS_MS,
  } = options;
  let offset = options.from;
  let tries = 0;
  // A server whose limit is under the part size answers 413, and the part halves until it fits.
  let size = partBytes;

  while (offset < file.size) {
    if (signal.aborted) return { kind: 'aborted' };
    const part = file.slice(offset, Math.min(offset + size, file.size));
    try {
      offset = await sendPart(importId, offset, part, signal);
      tries = 0;
      onProgress(offset);
    } catch (error) {
      if (signal.aborted) return { kind: 'aborted' };
      if (error instanceof ImportOffsetError) {
        // A server that refuses the offset it names itself would loop the console for ever.
        if (error.bytesReceived === offset) return { kind: 'refused', message: error.message };
        offset = error.bytesReceived;
        onProgress(offset);
        continue;
      }
      if (error instanceof ApiError && error.code === 'import_refused' && error.status === 409) {
        return { kind: 'stopped' };
      }
      if (error instanceof ApiError && error.code === 'import_not_found') return { kind: 'gone' };
      if (error instanceof ApiError && error.status === 413 && size > PART_MIN_BYTES && part.size > PART_MIN_BYTES) {
        size = Math.max(PART_MIN_BYTES, Math.floor(Math.min(size, part.size) / 2));
        continue;
      }
      if (retryable(error) && tries < retryWaits.length) {
        await sleep(retryWaits[tries], signal);
        tries += 1;
        continue;
      }
      const message = error instanceof Error ? error.message : 'The server did not take that part of the file.';
      return retryable(error) ? { kind: 'failed', message } : { kind: 'refused', message };
    }
  }
  return null;
}
