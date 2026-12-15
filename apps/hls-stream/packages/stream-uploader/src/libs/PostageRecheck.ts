import { describeFailure } from '../utils/transportFailure.js';

import { SINGLE_PUBLISHER, shortBatchId } from './BeePublisherPool.js';
import { Clock, systemClock, Timer } from './Clock.js';
import { gateReadingOfError } from './gateReadingOfError.js';
import { parseBatch, StampedPublisher } from './PostageGate.js';

/** How long after one read of the batches has answered the next one starts. */
const POSTAGE_RECHECK_MS = 60_000;

/**
 * bee-js reports an expired batch's remaining time as one second: bee answers -1 for a batch whose
 * lifetime it cannot work out, and the library clamps that on the way through. So a batch at or under
 * this has run out, and one over it can still carry a broadcast however little it has left.
 */
const EXPIRED_TTL_SECONDS = 1;

/** Where the reads are reported. Matches `Logger`, narrowed to the three methods used here. */
interface RecheckLogger {
  info(message: string): void;
  warn(message: string): void;
  debug(message: string): void;
}

interface PostageRecheckOptions {
  /** Every rung's node and the batch it spends: the boot's postage gate reads the same. */
  readonly publishers: readonly StampedPublisher[];
  /** The ceiling an immutable batch may be filled to, `STAMP_MAX_UTILIZATION`, as the boot holds it. */
  readonly maxUtilization: number;
  readonly logger: RecheckLogger;
  /** How long after one read has answered the next one starts. Tests inject their own. */
  readonly intervalMs?: number;
  /** Injected so a test can step time rather than wait a minute per read. */
  readonly clock?: Clock;
}

/** What one read found about one node-and-batch pair. */
type BatchVerdict = { readonly refuses: true; readonly reason: string } | { readonly refuses: false };

/**
 * Reads every rung's postage batch again for the life of the process, and keeps the latest verdict
 * per rung, which the publish webhook reads before it starts a new broadcast.
 *
 * ## The failure this exists for
 *
 * The boot's `PostageGate` reads each batch once. A batch that expires, or an immutable one that
 * fills, while the uploader runs was never read again. SRS then admitted an encoder that
 * authenticated, OBS streamed with no error, bee refused every segment the uploader wrote, and the
 * viewer never showed the broadcast as live. `StreamUploader.reportBatchRefusal` logged one line and
 * counted it, and nothing reached the encoder or the room.
 *
 * ## What refuses, and what does not
 *
 * A rung refuses while its node has answered that its batch cannot be stamped:
 * - the node reports it `usable=false`;
 * - the node does not hold it, which bee answers with a 404, and any other 4xx with it;
 * - its time has run out, which bee-js reports as one second left;
 * - it is immutable and over `STAMP_MAX_UTILIZATION`.
 *
 * That is the boot gate's `answered` rule except for the time floor. `STAMP_MIN_TTL_HOURS` is not
 * held here: a batch with an hour left still carries a broadcast, and refusing it would take a stage
 * off the air the gate let start.
 *
 * ⛔ A node that could not be read refuses nothing: a timeout, a refused connection, a 5xx, or an
 * answer with nothing in it. It says nothing about the batch, only that the address is not talking,
 * which is the lesson `StartGates.ts` records from 2026-09-16. Each read replaces the last verdict
 * whole, so a node that stops answering clears its rung rather than keeping an old refusal.
 *
 * Reads never overlap: the next starts {@link POSTAGE_RECHECK_MS} after the last has answered. The
 * first runs as soon as {@link start} is called. Until then, and on a deployment that never calls it,
 * nothing refuses.
 *
 * ⛔ This refuses new broadcasts and nothing else. A broadcast already running is never cut, and
 * nothing here reports on `/health` or `/metrics`, or moves money.
 */
export class PostageRecheck {
  private readonly clock: Clock;
  private readonly intervalMs: number;
  private timer: Timer | null = null;
  private isStarted = false;
  private isStopped = false;
  /** The latest refusal per rung, from the last read that finished. */
  private refused = new Map<string, string>();

  constructor(private readonly options: PostageRecheckOptions) {
    this.clock = options.clock ?? systemClock;
    this.intervalMs = options.intervalMs ?? POSTAGE_RECHECK_MS;
  }

  /** Start reading, at once and then every interval. Called once the boot is over. */
  public start(): void {
    if (this.isStarted || this.isStopped) {
      return;
    }
    this.isStarted = true;
    this.options.logger.info(
      `[PostageRecheck] Reading every rung's postage batch every ${this.intervalMs / 1_000} s for as long as ` +
        'this process runs. While a node answers that its batch cannot be stamped, a new broadcast is refused.',
    );
    this.readAgainOrSayWhy();
  }

  /** Stop reading. A read already in flight finishes and changes nothing. */
  public stop(): void {
    this.isStopped = true;
    this.timer?.cancel();
    this.timer = null;
  }

  /**
   * Why a new broadcast is refused now, naming each rung and its reason, or null while every rung's
   * batch can be stamped or could not be read.
   */
  public refusal(): string | null {
    if (this.refused.size === 0) {
      return null;
    }
    return [...this.refused].map(([rung, reason]) => `${describeRung(rung)}: ${reason}`).join('; ');
  }

  private scheduleNextRead(): void {
    // Unref'd, because a pending re-read is no reason to keep alive a process that is otherwise ending.
    this.timer = this.clock.setTimer(() => this.readAgainOrSayWhy(), this.intervalMs, { unref: true });
  }

  private readAgainOrSayWhy(): void {
    this.timer = null;
    this.readAgain()
      .catch((error: unknown) => {
        // Nothing inside a read is expected to throw, since each node's failure is its verdict. Kept
        // reading anyway, because a loop that died here would leave the last verdict standing for good.
        this.options.logger.warn(`[PostageRecheck] a read failed and is tried again: ${describeFailure(error)}`);
      })
      .finally(() => {
        if (!this.isStopped) {
          this.scheduleNextRead();
        }
      });
  }

  private async readAgain(): Promise<void> {
    const refused = new Map<string, string>();
    const verdicts = new Map<string, BatchVerdict>();

    // One read per node-and-batch pair, in ladder order, sequential so the log reads in that order.
    for (const publisher of this.options.publishers) {
      const key = `${publisher.url}\0${publisher.stamp}`;
      let verdict = verdicts.get(key);
      if (verdict === undefined) {
        verdict = await this.verdictFor(publisher);
        verdicts.set(key, verdict);
      }
      if (verdict.refuses) {
        refused.set(publisher.rung, verdict.reason);
      }
    }

    if (this.isStopped) {
      return;
    }
    this.report(refused);
    this.refused = refused;
  }

  private async verdictFor(publisher: StampedPublisher): Promise<BatchVerdict> {
    const batchId = shortBatchId(publisher.stamp);
    let body;
    try {
      body = await publisher.bee.stamp.get(publisher.stamp);
    } catch (error) {
      if (gateReadingOfError(error) === 'answered') {
        return { refuses: true, reason: `batch ${batchId} is not held by its node (${describeFailure(error)})` };
      }
      this.options.logger.debug(
        `[PostageRecheck] ${describeRung(publisher.rung)} batch ${batchId} could not be read, so it refuses ` +
          `nothing: ${describeFailure(error)}`,
      );
      return { refuses: false };
    }

    const batch = parseBatch(body);
    if (batch === null) {
      this.options.logger.debug(
        `[PostageRecheck] ${describeRung(publisher.rung)} batch ${batchId} answered with no readable fields, so it ` +
          'refuses nothing',
      );
      return { refuses: false };
    }
    if (!batch.usable) {
      return { refuses: true, reason: `batch ${batchId} is not usable` };
    }
    if (batch.ttlSeconds <= EXPIRED_TTL_SECONDS) {
      return { refuses: true, reason: `batch ${batchId} has expired` };
    }
    if (batch.immutable && batch.utilization > this.options.maxUtilization) {
      return {
        refuses: true,
        reason:
          `batch ${batchId} is immutable and ${percent(batch.utilization)} full, over the ` +
          `${percent(this.options.maxUtilization)} ceiling`,
      };
    }
    return { refuses: false };
  }

  /** A rung that starts or stops refusing is news. One that refuses as it did last time is not. */
  private report(refused: ReadonlyMap<string, string>): void {
    const { logger } = this.options;
    for (const [rung, reason] of refused) {
      if (this.refused.get(rung) === reason) {
        logger.debug(`[PostageRecheck] ${describeRung(rung)} still refuses a new broadcast: ${reason}`);
        continue;
      }
      logger.warn(
        `[PostageRecheck] ${describeRung(rung)} refuses a new broadcast until its node can stamp again: ${reason}. ` +
          'Top the batch up, or buy a new one for this rung.',
      );
    }
    const cleared = [...this.refused.keys()].filter((rung) => !refused.has(rung));
    if (cleared.length > 0) {
      logger.info(
        `[PostageRecheck] ${cleared.map(describeRung).join(', ')} no longer refuses a new broadcast: its batch ` +
          'can be stamped, or its node could not be read this time',
      );
    }
  }
}

/** The rung named for a log line. A single-node deployment's one node has no rung to name. */
function describeRung(rung: string): string {
  return rung === SINGLE_PUBLISHER ? 'the node' : `rung ${rung}`;
}

function percent(ratio: number): string {
  return `${(ratio * 100).toFixed(1)}%`;
}
