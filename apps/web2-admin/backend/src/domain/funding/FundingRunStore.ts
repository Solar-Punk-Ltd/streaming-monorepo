import type {
  FundingRunChoice,
  FundingRunEventKind,
  FundingRunHold,
  FundingRunKind,
  FundingRunNeed,
  FundingRunState,
} from '@streaming-monorepo/web2-admin-common';

import type { OperatorActor } from '../actor.js';

/**
 * The funding runs in the database: migration 038, `funding_runs`, `funding_run_holds` and `funding_run_events`.
 * `docs/architecture/funding-runs.md` is the design. The store keeps what a run holds between two reads and nothing
 * live: the run service works out where a run stands from the funding services each time it is read.
 */

/**
 * The transaction-scoped advisory lock a start takes while it counts the open runs, picks a free slot and writes the
 * run with its holds: `RUNS` in ASCII.
 */
export const FUNDING_RUNS_LOCK = 0x52554e53;

/** A run's state as its row holds it: {@link FundingRunState}, and `cancelled`, which no route answers. */
export type FundingRunRowState = FundingRunState | 'cancelled';

export interface FundingRunRow {
  id: string;
  kind: FundingRunKind;
  title: string;
  choice: FundingRunChoice;
  /** What each node needs and is to hold, as last fixed. */
  needs: FundingRunNeed[];
  state: FundingRunRowState;
  /** The place an open run holds, 1 to `FUNDING_RUNS_MAX`, and null once it is not open. */
  slot: number | null;
  failure: string | null;
  startedByUserId: string | null;
  startedBy: string;
  startedAt: Date;
  finishedAt: Date | null;
  dismissedAt: Date | null;
}

export interface FundingRunEventRow {
  seq: number;
  kind: FundingRunEventKind;
  /** The send's bulk id for `sent`, the operation's record id for `asked`, null otherwise. */
  recordId: string | null;
  byUserId: string | null;
  /** The operator's username at the time, or null for `arrived` and `finished`. */
  by: string | null;
  at: Date;
}

/** A run with what it holds while open and what was done to it, oldest first. */
export interface FundingRunStored {
  run: FundingRunRow;
  holds: FundingRunHold[];
  events: FundingRunEventRow[];
}

export interface NewFundingRun {
  id: string;
  kind: FundingRunKind;
  title: string;
  choice: FundingRunChoice;
  needs: FundingRunNeed[];
  holds: FundingRunHold[];
}

/** How a start ended: the run as written, no free place, or a hold another open run has, with that run's id. */
export type FundingRunStartOutcome =
  | { started: FundingRunStored }
  | { refused: 'limit' }
  | { refused: 'in_run'; runId: string };

export interface FundingRunStore {
  /** The runs the list answers: the open ones, oldest first, then the finished ones nobody dismissed, oldest first. */
  listed(): Promise<FundingRunStored[]>;

  /** One run a route answers, or null: none for an id never written, a cancelled run or a dismissed one. */
  get(runId: string): Promise<FundingRunStored | null>;

  /**
   * Writes a run with its holds and its `started` event in one transaction under {@link FUNDING_RUNS_LOCK}, in the
   * lowest free slot. With `FUNDING_RUNS_MAX` runs open it answers `limit`, and with a hold another open run has,
   * `in_run` with that run. Nothing is written then.
   */
  start(run: NewFundingRun, actor: OperatorActor): Promise<FundingRunStartOutcome>;

  /** Replaces an open run's needs and appends `needs`. False, with nothing written, for a run that is not open. */
  fixNeeds(runId: string, needs: readonly FundingRunNeed[], actor: OperatorActor): Promise<boolean>;

  /**
   * Appends `sent` or `asked` with the id the send or the operation's record is about to be written under, before it is
   * asked for. It answers the event's `seq`, or null, with nothing written, for a run that is not open and for a second
   * `asked`.
   */
  nameRecord(runId: string, kind: 'sent' | 'asked', recordId: string, actor: OperatorActor): Promise<number | null>;

  /** Takes back the event a refusal left behind: a send or an operation refused before anything was journalled. */
  dropEvent(runId: string, seq: number): Promise<void>;

  /**
   * Appends `arrived` to an open run that has none since its latest `started` or `needs`: the read that first finds
   * every node holding its target records it. False, with nothing written, for a run that has one or is not open, so
   * two reads that find the same arrival record it once.
   */
  markArrived(runId: string): Promise<boolean>;

  /**
   * Takes an open run to `done` or `failed`, frees its slot, deletes its holds and appends `finished`, or `ended` with
   * the user who ended it, in one statement. False, with nothing written, for a run that is not open, so two reads that
   * find the same end finish it once.
   */
  finish(
    runId: string,
    state: Exclude<FundingRunState, 'open'>,
    failure: string | null,
    endedBy: OperatorActor | null,
  ): Promise<boolean>;

  /**
   * Takes an open run with no `asked` event to `cancelled`, frees its slot, deletes its holds and appends `cancelled`.
   * False for any other run. Whether a send of the run exists is the service's to read first.
   */
  cancel(runId: string, actor: OperatorActor): Promise<boolean>;

  /** Marks a finished run dismissed and appends `dismissed`. False for a run that is open or dismissed already. */
  dismiss(runId: string, actor: OperatorActor): Promise<boolean>;
}
