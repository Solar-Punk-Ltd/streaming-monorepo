import { useCallback, useEffect, useRef, useState } from 'react';
import {
  FUNDING_RUN_TITLE_MAX,
  fundingRunHolds,
  runHolding,
  type ArchiveBuyChoice,
  type BatchBuyChoice,
  type FundingRunBatch,
  type FundingRunHold,
  type FundingRunNeedRequest,
  type FundingRunStartRequest,
} from '@streaming-monorepo/web2-admin-common';

import { errorMessage } from '../../errors';
import { fundNeeds, type FundNeed } from './balance';
import type { BuyOffer } from './batchPurchases';
import { chequebookMoveCount, type ChequebookCheck } from './chequebooks';
import { useFundingRuns } from './fundingRunSeams';
import { batchCount, readDays, stampFundNeeds, type StampCheck, type StampSelection } from './stamps';

/**
 * Start Wizard, on the Stamps tab, the Chequebooks tab, Buy new, Buy archive stamp, the archive panel's new stamp and
 * the upload panel's "Buy an archive stamp": what was chosen there, turned into the start of a funding run on the admin
 * server, and the start itself through `FundingRunsContext`. `docs/architecture/funding-runs.md`, "Starting a run", is
 * the design.
 *
 * - The choice is what the run's operation acts on, fixed when it starts: the ticked batches with the days or the
 *   steps, the ticked chequebooks with their target, Buy new's node, depth, kind and days, or an archive stamp's
 *   depth, days and label, with the archive it is for when the archive panel buys it.
 * - The title is the operation as its button or its dialog names it, as the wizard showed it: "Top up 3 batches",
 *   "Apply 2 chequebook moves", "Buy a new batch for rung-720p", "Buy an archive stamp".
 * - The needs are what each node lacks, as the tab or the dialog worked it out: the xBZZ with the price margin for a
 *   stamp, exactly what a chequebook deposit lacks, and 0.01 xDAI for a node that holds none. A node that lacks nothing
 *   is left out, and with nothing to fund the run starts at Run.
 */

/** Said when a start fails without a sentence of the API's. */
export const START_FAILED = 'The funding wizard could not start.';

/** A batch id as a run names it: `0x` and 64 hex digits in lower case. */
function runBatchId(batchId: string): string {
  return `0x${batchId.replace(/^0x/i, '').toLowerCase()}`;
}

/** A title as a run takes it: trimmed, and no longer than {@link FUNDING_RUN_TITLE_MAX} characters. */
function runTitle(title: string): string {
  return title.trim().slice(0, FUNDING_RUN_TITLE_MAX);
}

/** What a run starts with, node by node in the order given: each node short of xBZZ or holding no xDAI. */
export function runNeeds(needs: ReadonlyMap<string, FundNeed>): FundingRunNeedRequest[] {
  return [...fundNeeds(needs)].map(([nodeId, need]) => ({ nodeId, fundPlur: need.fundPlur, noGas: need.noGas }));
}

/**
 * The Stamps tab's start: the ticked batches, each once with the node that holds it and pays for it, and the top-up's
 * days or the dilution's steps, titled as the bar names the operation, "Top up 3 batches" or "Dilute 1 batch". Each
 * node needs what its top-ups lack with the price margin, and the gas when it holds no xDAI (`stampFundNeeds`). Null
 * while nothing is ticked, and while a top-up's days cannot be read.
 */
export function stampRunStart(check: StampCheck, selection: StampSelection): FundingRunStartRequest | null {
  if (check.lines.length === 0) return null;
  const batches: FundingRunBatch[] = check.lines.map((line) => ({
    nodeId: line.node.nodeId,
    batchId: runBatchId(line.batch.batchId),
  }));
  const verb = selection.operation === 'topup' ? 'Top up' : 'Dilute';
  const title = runTitle(`${verb} ${batchCount(batches.length)}`);
  const needs = runNeeds(stampFundNeeds(check.ledgerOf));
  if (selection.operation === 'dilute') {
    return { choice: { kind: 'stamps', operation: 'dilute', steps: selection.steps, batches }, title, needs };
  }
  const days = readDays(selection.days);
  if (days.kind !== 'ok') return null;
  return { choice: { kind: 'stamps', operation: 'topup', days: days.days, batches }, title, needs };
}

/**
 * The Chequebooks tab's start: the target and every ticked chequebook, named by its node, one already at the target
 * among them, since the Run step reads the balances again and moves each that is off the target then. It is titled by
 * the moves the bar counts, "Apply 2 chequebook moves", and each node needs exactly what its deposit lacks, and the
 * gas when it holds no xDAI. Null while the target cannot be read, and while nothing ticked would move.
 */
export function chequebookRunStart(check: ChequebookCheck): FundingRunStartRequest | null {
  if (check.target.kind !== 'ok' || check.request === null) return null;
  return {
    choice: {
      kind: 'chequebooks',
      targetPlur: check.target.plur,
      nodeIds: check.lines.map((line) => line.node.nodeId),
    },
    title: runTitle(`Apply ${chequebookMoveCount(check.deposits.count + check.withdrawals.count)}`),
    needs: runNeeds(check.ledgerOf),
  };
}

/** The batch Buy new's dialog chose: the cost is read again at the run's Run step. */
export type BatchPick = Omit<BatchBuyChoice, 'costPlur'>;

/**
 * Buy new's start: the batch chosen in its dialog for the row's node and purpose, titled as the dialog, such as "Buy a
 * new batch for rung-720p", with what that node needs for it.
 */
export function batchPurchaseRunStart(
  title: string,
  offer: BuyOffer,
  pick: BatchPick,
  needs: ReadonlyMap<string, FundNeed>,
): FundingRunStartRequest {
  return {
    choice: {
      kind: 'batch_purchase',
      purpose: offer.purpose,
      nodeId: offer.node.nodeId,
      depth: pick.depth,
      immutable: pick.immutable,
      days: pick.days,
    },
    title: runTitle(title),
    needs: runNeeds(needs),
  };
}

/** The archive stamp a buy dialog chose: the cost is read again at the run's Run step. */
export type ArchiveStampPick = Omit<ArchiveBuyChoice, 'costPlur'>;

/**
 * An archive stamp's start, titled as its dialog, "Buy an archive stamp", with what the catalogue node, which pays,
 * needs for it. Bought on the Stamps tab or in the upload panel, `jobId` is null and the run holds nothing; bought in
 * the archive panel for the archive `jobId`, the run holds that archive.
 */
export function archiveStampRunStart(
  title: string,
  pick: ArchiveStampPick,
  needs: ReadonlyMap<string, FundNeed>,
  jobId: string | null,
): FundingRunStartRequest {
  const { depth, days, label } = pick;
  return {
    choice:
      jobId === null
        ? { kind: 'archive_stamp', depth, days, label }
        : { kind: 'archive_job', jobId, depth, days, label },
    title: runTitle(title),
    needs: runNeeds(needs),
  };
}

/**
 * What Start Wizard came to: the wizard of a new run is open, `started`; the wizard of the open run that holds what it
 * named is open, `opened`; or the start was refused, and the refusal is said, `refused`.
 */
export type RunStartOutcome = 'started' | 'opened' | 'refused';

export interface FundingRunStarter {
  /**
   * Start Wizard: opens the wizard of the open run that holds what `request` names, as the runs read last say it, and
   * otherwise starts a run, whose wizard the provider opens; the provider also opens the run the API names when it
   * answers that another run holds it. A refusal, such as all five places being in use, is kept in `refusal`.
   */
  start: (request: FundingRunStartRequest) => Promise<RunStartOutcome>;
  /** True while a start is on its way, so Start Wizard is not pressed twice. */
  starting: boolean;
  /** The API's sentence for the last start refused, or null. */
  refusal: string | null;
  clearRefusal: () => void;
}

/** Start Wizard through the funding runs, for one tab or dialog. */
export function useFundingRunStart(): FundingRunStarter {
  const { runs, openRun, start: startRun } = useFundingRuns();
  const [starting, setStarting] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);

  const start = useCallback(
    async (request: FundingRunStartRequest): Promise<RunStartOutcome> => {
      setRefusal(null);
      const holder = runHolding(runs, fundingRunHolds(request.choice));
      if (holder) {
        openRun(holder.id);
        return 'opened';
      }
      setStarting(true);
      try {
        const run = await startRun(request);
        // A run the list held already is the one the API said holds what was named, which the provider opened.
        return runs.some((each) => each.id === run.id) ? 'opened' : 'started';
      } catch (error: unknown) {
        setRefusal(errorMessage(error, START_FAILED));
        return 'refused';
      } finally {
        setStarting(false);
      }
    },
    [runs, openRun, startRun],
  );
  const clearRefusal = useCallback(() => setRefusal(null), []);
  return { start, starting, refusal, clearRefusal };
}

/**
 * Calls `onChange` each time a read of the runs finds a run at another step, or a run fewer (`changes`), so a tab reads
 * its own view again and shows what a run did to it. Not as the tab is first drawn, when it reads its view anyway.
 */
export function useRunChanges(onChange: () => void): void {
  const { changes } = useFundingRuns();
  const seen = useRef(changes);
  useEffect(() => {
    if (seen.current === changes) return;
    seen.current = changes;
    onChange();
  }, [changes, onChange]);
}

/**
 * Calls `onFinish` with what a run held, its batches or chequebooks, each time a read of the runs finds a run finished,
 * done or failed, that an earlier read found open: what it held is free again for another operation, so a tab can
 * untick it and it is not asked for twice by mistake. The holds are worked out from the run's choice, since a finished
 * run holds nothing any more. Not for a run already finished when it is first read, nor for one that left the list
 * while open, cancelled with nothing moved.
 */
export function useRunFinishes(onFinish: (held: readonly FundingRunHold[]) => void): void {
  const { runs } = useFundingRuns();
  const open = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const wasOpen = open.current;
    open.current = new Set(runs.filter((run) => run.state === 'open').map((run) => run.id));
    for (const run of runs) {
      if (run.state !== 'open' && wasOpen.has(run.id)) onFinish(fundingRunHolds(run.choice));
    }
  }, [runs, onFinish]);
}
