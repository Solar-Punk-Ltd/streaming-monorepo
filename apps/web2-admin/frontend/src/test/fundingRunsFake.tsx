import { useState, type ReactNode } from 'react';
import { act } from '@testing-library/react';
import { vi } from 'vitest';
import {
  fundingRunHolds,
  type FundingRun,
  type FundingRunChoice,
  type FundingRunStartRequest,
} from '@streaming-monorepo/web2-admin-common';

import {
  FundingRunsContext,
  NO_FUNDING_RUNS,
  type FundingRunsContextValue,
} from '../components/funding/fundingRunSeams';
import { BATCH } from './fundingFixtures';
import { renderWithProviders } from './helpers';

/** The id of the run another user started, which {@link makeRun} makes. */
export const OPEN_RUN_ID = '5b6c7d8e-9f0a-4b1c-8d2e-3f4a5b6c7d8e';

/** The id of the run the fake's `start` answers. */
export const NEW_RUN_ID = '8e7d6c5b-4a3f-4e2d-9c1b-0a9f8e7d6c5b';

/** A top-up of the catalogue batch, for 30 days. */
const TOP_UP: FundingRunChoice = {
  kind: 'stamps',
  operation: 'topup',
  days: 30,
  batches: [{ nodeId: 'catalogue:bee', batchId: BATCH.catalogue }],
};

/**
 * A run as the API answers it: by default an open top-up of the catalogue batch that another user started, at What's
 * needed, holding that batch. A choice given gives the run its kind and its holds.
 */
export function makeRun(over: Partial<FundingRun> = {}): FundingRun {
  const choice = over.choice ?? TOP_UP;
  return {
    id: OPEN_RUN_ID,
    kind: choice.kind,
    title: 'Top up 1 batch',
    choice,
    state: 'open',
    step: 'needs',
    waitingFor: null,
    needs: [],
    missing: [],
    unread: false,
    readError: null,
    sends: [],
    slow: false,
    operation: null,
    holds: fundingRunHolds(choice),
    failure: null,
    events: [{ kind: 'started', by: 'other-operator', at: '2026-12-01T10:00:00.000Z' }],
    startedBy: 'other-operator',
    startedByYou: false,
    startedAt: '2026-12-01T10:00:00.000Z',
    finishedAt: null,
    actions: ['send', 'cancel'],
    ...over,
  };
}

/** The new run the fake's `start` answers for `request`, as the provider resolves once its wizard is open. */
function startedRun(request: FundingRunStartRequest): FundingRun {
  return makeRun({
    id: NEW_RUN_ID,
    title: request.title,
    choice: request.choice,
    startedBy: 'test-operator',
    startedByYou: true,
    events: [{ kind: 'started', by: 'test-operator', at: '2026-12-01T10:05:00.000Z' }],
  });
}

/** The fake of the funding runs' provider, with the steps a part takes spied on. */
export interface FakeFundingRuns extends FundingRunsContextValue {
  start: ReturnType<typeof vi.fn<FundingRunsContextValue['start']>>;
  openRun: ReturnType<typeof vi.fn<FundingRunsContextValue['openRun']>>;
}

/**
 * What a part is drawn under in place of `FundingRunsProvider`: no run unless `runs` gives some, `start` answering a
 * new run made of the request, as the provider does once it opened that run's wizard, and `openRun` spied on. A test
 * that needs a refusal gives `start` its own.
 */
export function fakeFundingRuns(over: Partial<Omit<FakeFundingRuns, 'start' | 'openRun'>> = {}): FakeFundingRuns {
  return {
    ...NO_FUNDING_RUNS,
    ...over,
    start: vi.fn<FundingRunsContextValue['start']>(async (request) => startedRun(request)),
    openRun: vi.fn<FundingRunsContextValue['openRun']>(),
  };
}

/** The request of the `index`th start the fake was asked for, the first by default. */
export function startedWith(runs: FakeFundingRuns, index = 0): FundingRunStartRequest | undefined {
  return runs.start.mock.calls[index]?.[0];
}

/**
 * The funding runs around `children`, as the provider offers them, with the list and `changes` held here so a test
 * can move a run on: `moveOn` makes `changes` grow, as a read of the runs that finds a run at another step does, and
 * `setRuns` puts a list in place of the one read last, as such a read does too.
 */
function Runs({
  runs,
  children,
  onMoveOn,
  onSetRuns,
}: {
  runs: FundingRunsContextValue;
  children: ReactNode;
  onMoveOn: (moveOn: () => void) => void;
  onSetRuns: (setRuns: (next: FundingRun[]) => void) => void;
}) {
  const [changes, setChanges] = useState(runs.changes);
  const [list, setList] = useState(runs.runs);
  onMoveOn(() => setChanges((count) => count + 1));
  onSetRuns((next) => {
    setList(next);
    setChanges((count) => count + 1);
  });
  return <FundingRunsContext.Provider value={{ ...runs, runs: list, changes }}>{children}</FundingRunsContext.Provider>;
}

/**
 * Draws `ui` as `renderWithProviders` does, under `runs` (`fakeFundingRuns`), and answers what it answers with
 * `moveOn`, which tells the parts under it that a run moved on, and `setRuns`, which reads them a list of runs in place
 * of the one they had, such as one where a run finished.
 */
export function renderWithRuns(ui: ReactNode, runs: FundingRunsContextValue, options?: { route?: string }) {
  let moveOn: () => void = () => undefined;
  let setRuns: (next: FundingRun[]) => void = () => undefined;
  const result = renderWithProviders(
    <Runs runs={runs} onMoveOn={(next) => (moveOn = next)} onSetRuns={(next) => (setRuns = next)}>
      {ui}
    </Runs>,
    options,
  );
  return Object.assign(result, {
    moveOn: () => act(() => moveOn()),
    setRuns: (next: FundingRun[]) => act(() => setRuns(next)),
  });
}

/** The funding runs around `children` as they are, for a test that draws its own providers. */
export function WithRuns({ runs, children }: { runs: FundingRunsContextValue; children: ReactNode }) {
  return <FundingRunsContext.Provider value={runs}>{children}</FundingRunsContext.Provider>;
}
