import {
  FUNDING_RUNS_MAX,
  type FundingRun,
  type FundingRunActionRequest,
  type FundingRunNeedRequest,
  type FundingRunOperationRequest,
  type FundingRunStartRequest,
} from '@streaming-monorepo/web2-admin-common';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import {
  actOnFundingRun,
  askFundingRunOperation,
  fetchFundingRun,
  fetchFundingRuns,
  fixFundingRunNeeds,
  FundingRunRefusal,
  sendFundingRun,
  startFundingRun,
} from '../../api';
import { FundingRunsList } from './FundingRunsList';
import { FundingRunWizard } from './FundingRunWizard';
import {
  FUNDING_RUNS_POLL_IDLE_MS,
  FUNDING_RUNS_POLL_OPEN_MS,
  FundingRunsContext,
  type FundingRunsContextValue,
} from './fundingRunSeams';

/**
 * Whether `next` finds a run at another step than `before` does, or a run fewer: what makes a tab that shows what a run
 * changes read its own view again. A run that finished stands at another step, or in another state.
 */
export function runsMoved(before: readonly FundingRun[], next: readonly FundingRun[]): boolean {
  const now = new Map(next.map((run) => [run.id, run]));
  return before.some((run) => {
    const after = now.get(run.id);
    return after === undefined || after.step !== run.step || after.state !== run.state;
  });
}

/** The open runs first, then the finished ones, each in the order they came in. */
function ordered(runs: readonly FundingRun[]): FundingRun[] {
  return [...runs.filter((run) => run.state === 'open'), ...runs.filter((run) => run.state !== 'open')];
}

interface Held {
  runs: FundingRun[];
  max: number;
  changes: number;
  /** The run whose wizard is open, by id. A run that left the list closes it. */
  openRunId: string | null;
}

/** The runs a read or a step answered, in place of `was`'s; `changes` grows when one moved. */
function withRuns(was: Held, runs: FundingRun[], max = was.max): Held {
  const openRunId = was.openRunId !== null && runs.some((run) => run.id === was.openRunId) ? was.openRunId : null;
  return { runs, max, openRunId, changes: runsMoved(was.runs, runs) ? was.changes + 1 : was.changes };
}

/** One run as a step answered it: in its place in the list, or with the open ones if it is new. */
function withRun(was: Held, run: FundingRun): Held {
  const known = was.runs.some((each) => each.id === run.id);
  const runs = known ? was.runs.map((each) => (each.id === run.id ? run : each)) : [...was.runs, run];
  return withRuns(was, ordered(runs));
}

/**
 * The funding runs on the server, read for as long as a user is signed in, every
 * {@link FUNDING_RUNS_POLL_OPEN_MS} while a run's wizard is open and every {@link FUNDING_RUNS_POLL_IDLE_MS}
 * otherwise, so the header's indicator follows the runs with nothing open (`docs/architecture/funding-runs.md`). Every
 * user's console shows the same runs. The reads on the timer are background reads, which leave the session's idle clock
 * alone, as the export's and the archive's are.
 *
 * It offers the runs and their steps through `useFundingRuns()` to every page, and draws over whichever page is shown
 * the list of the runs, which the header's indicator opens, and the wizard of the run that is open.
 */
export function FundingRunsProvider({ children }: { children: ReactNode }) {
  const [held, setHeld] = useState<Held>({ runs: [], max: FUNDING_RUNS_MAX, changes: 0, openRunId: null });
  const [listOpen, setListOpen] = useState(false);
  // Grows with every answer of a step, so a read that began before it, and answers after, is not taken over it.
  const steps = useRef(0);

  // A look on the timer is a background read: the operator did nothing, so it must not keep their session awake.
  const look = useCallback(async (background: boolean) => {
    const at = steps.current;
    try {
      const answer = await fetchFundingRuns({ background });
      if (at === steps.current) setHeld((was) => withRuns(was, answer.runs, answer.max));
    } catch {
      // The next read tries again; a session that ended is the auth provider's to handle.
    }
  }, []);
  const refresh = useCallback(() => look(false), [look]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const openRun = held.openRunId === null ? null : (held.runs.find((run) => run.id === held.openRunId) ?? null);
  const wizardOpen = openRun !== null;
  useEffect(() => {
    const timer = setInterval(
      () => void look(true),
      wizardOpen ? FUNDING_RUNS_POLL_OPEN_MS : FUNDING_RUNS_POLL_IDLE_MS,
    );
    return () => clearInterval(timer);
  }, [wizardOpen, look]);

  /** Takes a step's answer, the run it changed. A step refused reads the runs again, then says why. */
  const step = useCallback(
    async (write: () => Promise<FundingRun>) => {
      try {
        const run = await write();
        steps.current += 1;
        setHeld((was) => withRun(was, run));
      } catch (error) {
        await refresh();
        throw error;
      }
    },
    [refresh],
  );

  const openRunWizard = useCallback(
    (runId: string) => {
      setListOpen(false);
      setHeld((was) => ({ ...was, openRunId: runId }));
      // A run this console has not read yet shows once it is read.
      if (!held.runs.some((run) => run.id === runId)) void refresh();
    },
    [held.runs, refresh],
  );
  const closeRun = useCallback(() => setHeld((was) => ({ ...was, openRunId: null })), []);
  const openList = useCallback(() => setListOpen(true), []);
  const closeList = useCallback(() => setListOpen(false), []);

  const start = useCallback(
    async (request: FundingRunStartRequest) => {
      let run: FundingRun;
      try {
        run = await startFundingRun(request);
      } catch (error) {
        // What it names is in an open run: that run's wizard opens in place of a new one.
        if (!(error instanceof FundingRunRefusal) || error.problem !== 'in_run' || error.runId === null) {
          await refresh();
          throw error;
        }
        run = await fetchFundingRun(error.runId);
      }
      steps.current += 1;
      setHeld((was) => ({ ...withRun(was, run), openRunId: run.id }));
      setListOpen(false);
      return run;
    },
    [refresh],
  );
  const fixNeeds = useCallback(
    (runId: string, needs: readonly FundingRunNeedRequest[]) => step(() => fixFundingRunNeeds(runId, needs)),
    [step],
  );
  const send = useCallback((runId: string, password: string) => step(() => sendFundingRun(runId, password)), [step]);
  const ask = useCallback(
    (runId: string, operation: FundingRunOperationRequest) => step(() => askFundingRunOperation(runId, operation)),
    [step],
  );
  const act = useCallback(
    async (runId: string, action: FundingRunActionRequest['action']) => {
      try {
        const answer = await actOnFundingRun(runId, action);
        steps.current += 1;
        setHeld((was) => withRuns(was, answer.runs, answer.max));
      } catch (error) {
        await refresh();
        throw error;
      }
    },
    [refresh],
  );

  const value = useMemo<FundingRunsContextValue>(
    () => ({
      runs: held.runs,
      max: held.max,
      changes: held.changes,
      openRunId: openRun === null ? null : openRun.id,
      openRun: openRunWizard,
      closeRun,
      listOpen,
      openList,
      closeList,
      refresh,
      start,
      fixNeeds,
      send,
      ask,
      act,
    }),
    [
      held.runs,
      held.max,
      held.changes,
      openRun,
      openRunWizard,
      closeRun,
      listOpen,
      openList,
      closeList,
      refresh,
      start,
      fixNeeds,
      send,
      ask,
      act,
    ],
  );
  return (
    <FundingRunsContext.Provider value={value}>
      {children}
      <FundingRunsList />
      {/* Keyed by its run, so another run's wizard starts with nothing typed in it. */}
      {openRun === null ? null : <FundingRunWizard key={openRun.id} run={openRun} onClose={closeRun} />}
    </FundingRunsContext.Provider>
  );
}
