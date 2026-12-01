import { fundingRunProgress, type FundingRun, type FundingRunKind } from '@streaming-monorepo/web2-admin-common';

/**
 * The funding runs in words, as the header's indicator and the list of the runs say them:
 * `docs/architecture/funding-runs.md`, "The header and the list".
 */

/** Orange while a run waits for a person or has failed, green once done, the look's accent otherwise. */
export type FundingRunTone = 'primary' | 'warning' | 'success';

/** `1 node`, `2 nodes`. */
function nodeCount(count: number): string {
  return `${count} node${count === 1 ? '' : 's'}`;
}

/** What a run waits for at Run while another operation of its kind is on its way. Buy new waits for nothing. */
const OPERATION_WAIT: Readonly<Record<FundingRunKind, string>> = {
  stamps: 'Waits for another stamp operation',
  chequebooks: 'Waits for other chequebook moves',
  batch_purchase: 'Waits for its turn',
  archive_stamp: "Waits for another archive stamp's purchase",
  archive_job: "Waits for another archive stamp's purchase",
};

/**
 * How a run came out: `done` or `failed` once it has finished, or once its operation is at its end, which the read
 * that finds it so finishes; null while it is open.
 */
export function fundingRunOutcome(run: FundingRun): 'done' | 'failed' | null {
  if (run.state !== 'open') return run.state;
  if (run.step !== 'done') return null;
  const progress = fundingRunProgress(run.operation?.record ?? null);
  return progress === 'done' || progress === 'failed' ? progress : null;
}

/**
 * Whether a run waits for a person: at What's needed or at its confirm while its turn is free, and at a slow arrival.
 * A run that has failed is told apart by {@link fundingRunOutcome}.
 */
export function fundingRunWaitsForPerson(run: FundingRun): boolean {
  if (run.state !== 'open') return false;
  if (run.step === 'needs' || run.step === 'confirm') return run.waitingFor === null;
  return run.step === 'arriving' && run.slow;
}

/** Where a run stands, as its line in the list says it. */
export function fundingRunLine(run: FundingRun): string {
  switch (run.step) {
    case 'needs':
      return run.waitingFor === 'send'
        ? 'Waits for another send from the brand wallet'
        : `Waits for a send to ${nodeCount(new Set(run.needs.map((need) => need.nodeId)).size)}`;
    case 'sending':
      return `Sending to ${nodeCount(new Set(run.sends.at(-1)?.items.map((item) => item.nodeId)).size)}`;
    case 'arriving':
      return run.slow
        ? `The funds are slow to arrive on ${nodeCount(run.missing.length)}`
        : `Waits for the funds to arrive on ${nodeCount(run.missing.length)}`;
    case 'confirm':
      return run.waitingFor === 'operation' ? OPERATION_WAIT[run.kind] : 'Waits for its confirm';
    case 'running':
      return 'Under way';
    case 'done':
      if (fundingRunOutcome(run) !== 'failed') return 'Done';
      return run.failure === null ? 'Failed' : `Failed: ${run.failure}`;
  }
}

/** A run's own tone, which its line in the list takes. */
export function fundingRunTone(run: FundingRun): FundingRunTone {
  const outcome = fundingRunOutcome(run);
  if (outcome === 'failed' || fundingRunWaitsForPerson(run)) return 'warning';
  return outcome === 'done' ? 'success' : 'primary';
}

/** The indicator's tone: orange while a run waits for a person or has failed, green when every run is done. */
export function fundingRunsTone(runs: readonly FundingRun[]): FundingRunTone {
  const tones = runs.map(fundingRunTone);
  if (tones.includes('warning')) return 'warning';
  return tones.length > 0 && tones.every((tone) => tone === 'success') ? 'success' : 'primary';
}

/** The indicator's name, how many runs there are: `1 funding run`, `3 funding runs`. */
export function fundingRunsName(count: number): string {
  return `${count} funding run${count === 1 ? '' : 's'}`;
}

/**
 * The indicator's line: one run's own line, or for several how many wait for a person, have failed, are under way
 * and are done, such as `1 waits for a person, 2 under way`.
 */
export function fundingRunsLine(runs: readonly FundingRun[]): string {
  const [only] = runs;
  if (runs.length === 1 && only !== undefined) return fundingRunLine(only);
  const waiting = runs.filter(fundingRunWaitsForPerson).length;
  const failed = runs.filter((run) => fundingRunOutcome(run) === 'failed').length;
  const done = runs.filter((run) => fundingRunOutcome(run) === 'done').length;
  const moving = runs.length - waiting - failed - done;
  return [
    waiting > 0 ? `${waiting} wait${waiting === 1 ? 's' : ''} for a person` : null,
    failed > 0 ? `${failed} failed` : null,
    moving > 0 ? `${moving} under way` : null,
    done > 0 ? `${done} done` : null,
  ]
    .filter((part) => part !== null)
    .join(', ');
}

/** Who started a run: `Started by you`, `Started by alice`. */
export function fundingRunStarter(run: FundingRun): string {
  return `Started by ${run.startedByYou ? 'you' : run.startedBy}`;
}

/** How many of the places for open runs are in use: `3 of 5 places in use`. A finished run holds none. */
export function fundingRunPlaces(runs: readonly FundingRun[], max: number): string {
  return `${runs.filter((run) => run.state === 'open').length} of ${max} places in use`;
}
