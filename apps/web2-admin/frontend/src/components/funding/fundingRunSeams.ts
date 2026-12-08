import {
  FUNDING_RUNS_MAX,
  type FundingRun,
  type FundingRunActionRequest,
  type FundingRunNeedRequest,
  type FundingRunOperationRequest,
  type FundingRunStartRequest,
} from '@streaming-monorepo/web2-admin-common';
import { createContext, useContext } from 'react';

/**
 * The seams of the console's funding runs, so each part is built and tested against the others' shapes alone:
 * `docs/architecture/funding-runs.md`. The API's own shapes are in `@streaming-monorepo/web2-admin-common`
 * (`fundingRun.ts`).
 *
 * - The provider, `FundingRunsProvider.tsx`, reads the runs for as long as a user is signed in and offers
 *   {@link FundingRunsContextValue} through {@link useFundingRuns} to every page, as `ArchiveProvider` offers the
 *   archive. `JobProviders` of `components/Jobs.tsx` holds it beside the export's and the archive's. It draws the
 *   wizard of the run that is open, `FundingRunWizard`, over whichever page is shown, and the list.
 * - The indicator, in `JobIndicators` of `components/Jobs.tsx`, shows how many runs there are, on every page. It opens
 *   the list, `FundingRunsList.tsx`, which shows each run with where it stands, and a run in the list opens its wizard.
 * - The wizard, `FundingRunWizard.tsx`, takes {@link FundingRunWizardProps}: it draws a run as it is read, and every
 *   step it takes goes through the context, so a reload, another page or another user's console shows the same run.
 * - Start Wizard, on the Stamps tab, the Chequebooks tab, Buy new, Buy archive stamp, the archive panel's new stamp
 *   and the upload panel's "Buy an archive stamp", calls {@link FundingRunsContextValue.start} with what was chosen.
 *
 * The mock API, `scripts/mock-api.mjs`, seeds the runs under {@link MOCK_FUNDING_RUNS_SEEDS}.
 */

/** While a run is open, the runs are read this often. */
export const FUNDING_RUNS_POLL_OPEN_MS = 5_000;
/** Otherwise this often, so a run another user starts shows up for everyone. */
export const FUNDING_RUNS_POLL_IDLE_MS = 10_000;

/** What `useFundingRuns()` answers on every page. */
export interface FundingRunsContextValue {
  /** The runs on the server, which every signed-in user sees: the open ones, then the finished ones not dismissed. */
  runs: readonly FundingRun[];
  /** How many runs can be open at once. */
  max: number;
  /**
   * Grows each time a read finds a run at another step, or a run fewer, so a tab that shows what a run changes reads
   * its own view again.
   */
  changes: number;
  /** The run whose wizard is open, by id, or null. A run that left the list closes its wizard. */
  openRunId: string | null;
  /** Opens a run's wizard, from the list or from a row that is in a run. */
  openRun: (runId: string) => void;
  closeRun: () => void;
  listOpen: boolean;
  openList: () => void;
  closeList: () => void;
  /** Reads the runs again now. */
  refresh: () => Promise<void>;
  /**
   * Start Wizard: starts a run and opens its wizard. When what it names is in an open run, it opens that run's wizard
   * instead and resolves with that run. Rejects with the API's sentence for any other refusal, such as all five
   * places being in use.
   */
  start: (request: FundingRunStartRequest) => Promise<FundingRun>;
  /** Fixes what the run's nodes need afresh, once its Run step found a node short again. */
  fixNeeds: (runId: string, needs: readonly FundingRunNeedRequest[]) => Promise<void>;
  /** Sends what the run's nodes still lack, behind the acting user's password. */
  send: (runId: string, password: string) => Promise<void>;
  /** Asks for the run's operation. Rejects with the sentence of the operation's own refusal. */
  ask: (runId: string, operation: FundingRunOperationRequest) => Promise<void>;
  /** Cancels, ends or dismisses a run. */
  act: (runId: string, action: FundingRunActionRequest['action']) => Promise<void>;
}

const refuses = async (): Promise<never> => {
  throw new Error('The funding runs are not read on this page.');
};
const nothing = async () => undefined;

/** Outside the provider, as a page rendered on its own is, there is no run and no step is taken. */
export const NO_FUNDING_RUNS: FundingRunsContextValue = {
  runs: [],
  max: FUNDING_RUNS_MAX,
  changes: 0,
  openRunId: null,
  openRun: () => undefined,
  closeRun: () => undefined,
  listOpen: false,
  openList: () => undefined,
  closeList: () => undefined,
  refresh: nothing,
  start: refuses,
  fixNeeds: nothing,
  send: nothing,
  ask: nothing,
  act: nothing,
};

/** The context the provider fills. A test renders a part under it with the runs it needs. */
export const FundingRunsContext = createContext<FundingRunsContextValue>(NO_FUNDING_RUNS);

export function useFundingRuns(): FundingRunsContextValue {
  return useContext(FundingRunsContext);
}

/** The wizard of one run, as the provider draws it. It reads the run it is given and holds no step of its own. */
export interface FundingRunWizardProps {
  run: FundingRun;
  /** The X at its top right, and Esc. Closing it stops nothing: the run stays in the header's list. */
  onClose: () => void;
}

/**
 * What the wizard hands the Run step of a run, the part that draws the operation: its confirm step at the price read
 * afresh, built from `run.choice`, then its progress and its results from `run.operation`, which the provider keeps
 * current.
 */
export interface FundingRunOperationProps {
  run: FundingRun;
  /** Said when a node is short again at the price read afresh: what each such node needs now. */
  onShort: (needs: readonly FundingRunNeedRequest[]) => void;
  /** Asks for the operation as the confirm step built it. Rejects with the API's refusal, which the step says. */
  ask: (operation: FundingRunOperationRequest) => Promise<void>;
}

/**
 * What `MOCK_FUNDING_RUNS` takes in the mock API: the runs a console starts with, which the indicator, the list and
 * the wizard are tried with.
 *
 * - `none`, the default: no run.
 * - `needs`, `sending`, `arriving`, `slow`, `confirm`, `running`: one open top-up at that step, which another user
 *   started; `slow` is an arrival that takes long.
 * - `waiting`: one at What's needed while another send holds the brand wallet.
 * - `done`, `failed`: one finished run.
 * - `ended`: one a user ended after its send.
 * - `full`: five open runs, so a start is refused.
 */
export const MOCK_FUNDING_RUNS_SEEDS = [
  'none',
  'needs',
  'sending',
  'arriving',
  'slow',
  'confirm',
  'running',
  'waiting',
  'done',
  'failed',
  'ended',
  'full',
] as const;
export type MockFundingRunsSeed = (typeof MOCK_FUNDING_RUNS_SEEDS)[number];
