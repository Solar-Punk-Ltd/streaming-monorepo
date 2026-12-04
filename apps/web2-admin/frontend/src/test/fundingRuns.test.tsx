import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { useTheme, type Palette } from '@mui/material';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  BACKGROUND_READ_HEADER,
  BACKGROUND_READ_VALUE,
  FUNDING_RUNS_FULL,
  FUNDING_RUNS_PATH,
  fundingRunActionsPath,
  fundingRunPath,
  fundingRunSendPath,
  type FundingRun,
  type FundingRunNeed,
  type FundingRunSend,
  type FundingRunsResponse,
  type FundingRunStartRequest,
  type FundingStampItem,
  type FundingTransferItem,
} from '@streaming-monorepo/web2-admin-common';

import { FUNDING_RUN_GONE } from '../api';
import { runsMoved } from '../components/funding/FundingRunsProvider';
import {
  fundingRunLine,
  fundingRunsLine,
  fundingRunsName,
  fundingRunsTone,
  fundingRunTone,
} from '../components/funding/fundingRunText';
import {
  FUNDING_RUNS_POLL_IDLE_MS,
  FUNDING_RUNS_POLL_OPEN_MS,
  useFundingRuns,
} from '../components/funding/fundingRunSeams';
import { JobIndicators, JobProviders } from '../components/Jobs';
import {
  jsonError,
  jsonOk,
  mockFetch,
  renderWithProviders,
  type Route as MockRoute,
  waitForPageHandedBack,
} from './helpers';

// The wizard is a part of its own, with its own tests. Here it stands as a dialog that names its run and closes.
vi.mock('../components/funding/FundingRunWizard', async () => {
  const { Dialog } = await import('@mui/material');
  return {
    FundingRunWizard: ({ run, onClose }: { run: FundingRun; onClose: () => void }) => (
      <Dialog open onClose={onClose} aria-label="the run's wizard">
        <p>The wizard of {run.title}</p>
        <button type="button" onClick={onClose}>
          Close the wizard
        </button>
      </Dialog>
    ),
  };
});

const RUN_A = '3f6c1d2e-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
const RUN_B = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const RUN_C = '9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b';
const N360 = 'stage:360p';
const N720 = 'stage:720p';
const BATCH_360 = `0x${'36'.repeat(32)}`;
const BATCH_720 = `0x${'72'.repeat(32)}`;
const REFUSED = 'The node refused it, so the batch is as it was.';

function need(nodeId: string): FundingRunNeed {
  return { nodeId, nodeLabel: nodeId, fundPlur: '7400000000000000', noGas: false, targetXbzzPlur: '57400000000000000' };
}

function transfer(nodeId: string, settled: boolean): FundingTransferItem {
  return {
    requestId: `${nodeId}-xbzz`,
    nodeId,
    kind: 'xbzz',
    amount: '7400000000000000',
    state: settled ? 'confirmed' : 'submitted',
    txHash: `0x${'ab'.repeat(32)}`,
    blockNumber: settled ? 100 : null,
    error: null,
    settled,
    watched: false,
  };
}

function stampItem(state: FundingStampItem['state'], settled: boolean): FundingStampItem {
  return {
    requestId: 'topup-360p',
    kind: 'topup',
    nodeId: N360,
    nodeLabel: N360,
    batchId: BATCH_360,
    days: 30,
    steps: null,
    costPlur: '13046000000000000',
    state,
    txHash: null,
    error: state === 'failed' ? REFUSED : null,
    settled,
    watched: false,
  };
}

/** A top-up of two batches on two nodes, at What's needed, which another user started. */
function makeRun(overrides: Partial<FundingRun> = {}): FundingRun {
  return {
    id: RUN_A,
    kind: 'stamps',
    title: 'Top up 2 batches',
    choice: {
      kind: 'stamps',
      operation: 'topup',
      days: 30,
      batches: [
        { nodeId: N360, batchId: BATCH_360 },
        { nodeId: N720, batchId: BATCH_720 },
      ],
    },
    state: 'open',
    step: 'needs',
    waitingFor: null,
    needs: [need(N360), need(N720)],
    missing: [
      { nodeId: N360, fundPlur: '7400000000000000', noGas: false },
      { nodeId: N720, fundPlur: '7400000000000000', noGas: false },
    ],
    unread: false,
    readError: null,
    sends: [],
    slow: false,
    operation: null,
    holds: [
      { kind: 'batch', key: BATCH_360 },
      { kind: 'batch', key: BATCH_720 },
    ],
    failure: null,
    events: [{ kind: 'started', by: 'ada', at: '2026-12-01T10:00:00.000Z' }],
    startedBy: 'ada',
    startedByYou: false,
    startedAt: '2026-12-01T10:00:00.000Z',
    finishedAt: null,
    actions: ['send', 'cancel'],
    ...overrides,
  };
}

function sent(settled: boolean): FundingRunSend[] {
  return [
    {
      bulkId: 'bulk-1',
      sentBy: 'ada',
      sentAt: '2026-12-01T10:01:00.000Z',
      items: [transfer(N360, settled), transfer(N720, settled)],
    },
  ];
}

const asked = (item: FundingStampItem) => ({
  askedBy: 'ada',
  askedAt: '2026-12-01T10:05:00.000Z',
  record: { kind: 'stamps' as const, bulkId: 'stamp-bulk', items: [item] },
});

/** A run at each place the list tells apart. */
const AT = {
  needs: (overrides: Partial<FundingRun> = {}) => makeRun(overrides),
  waitingForSend: (overrides: Partial<FundingRun> = {}) =>
    makeRun({ waitingFor: 'send', actions: ['cancel'], ...overrides }),
  sending: (overrides: Partial<FundingRun> = {}) =>
    makeRun({ step: 'sending', sends: sent(false), actions: [], ...overrides }),
  arriving: (overrides: Partial<FundingRun> = {}) =>
    makeRun({
      step: 'arriving',
      sends: sent(true),
      missing: [{ nodeId: N720, fundPlur: '1000000000000', noGas: false }],
      actions: ['end'],
      ...overrides,
    }),
  slow: (overrides: Partial<FundingRun> = {}) =>
    makeRun({
      step: 'arriving',
      slow: true,
      sends: sent(true),
      missing: [{ nodeId: N720, fundPlur: '1000000000000', noGas: false }],
      actions: ['send', 'end'],
      ...overrides,
    }),
  confirm: (overrides: Partial<FundingRun> = {}) =>
    makeRun({ step: 'confirm', missing: [], actions: ['operation', 'needs', 'cancel'], ...overrides }),
  running: (overrides: Partial<FundingRun> = {}) =>
    makeRun({
      step: 'running',
      missing: [],
      operation: asked(stampItem('submitted', false)),
      actions: [],
      ...overrides,
    }),
  done: (overrides: Partial<FundingRun> = {}) =>
    makeRun({
      state: 'done',
      step: 'done',
      missing: [],
      holds: [],
      operation: asked(stampItem('confirmed', true)),
      finishedAt: '2026-12-01T10:06:00.000Z',
      actions: ['dismiss'],
      ...overrides,
    }),
  failed: (overrides: Partial<FundingRun> = {}) =>
    makeRun({
      state: 'failed',
      step: 'done',
      missing: [],
      holds: [],
      operation: asked(stampItem('failed', true)),
      failure: REFUSED,
      finishedAt: '2026-12-01T10:06:00.000Z',
      actions: ['dismiss'],
      ...overrides,
    }),
};

describe('the funding runs in words', () => {
  it.each([
    ["What's needed", AT.needs(), 'Waits for a send to 2 nodes'],
    ["What's needed, another send on its way", AT.waitingForSend(), 'Waits for another send from the brand wallet'],
    ['Send', AT.sending(), 'Sending to 2 nodes'],
    ['Arrival', AT.arriving(), 'Waits for the funds to arrive on 1 node'],
    ['Arrival, slow', AT.slow(), 'The funds are slow to arrive on 1 node'],
    ['Run, before the confirm', AT.confirm(), 'Waits for its confirm'],
    ['Run, the operation under way', AT.running(), 'Under way'],
    ['Done', AT.done(), 'Done'],
    ['Done, failed', AT.failed(), `Failed: ${REFUSED}`],
    ['Done, failed with no reason', AT.failed({ failure: null }), 'Failed'],
  ] as const)('says where a run stands at %s', (_where, run, line) => {
    expect(fundingRunLine(run)).toBe(line);
  });

  it.each([
    ['stamps', 'Waits for another stamp operation'],
    ['chequebooks', 'Waits for other chequebook moves'],
    ['archive_stamp', "Waits for another archive stamp's purchase"],
    ['archive_job', "Waits for another archive stamp's purchase"],
  ] as const)('says what a %s run at its confirm waits for while another of its kind is on its way', (kind, line) => {
    const run = AT.confirm({ kind, waitingFor: 'operation', actions: ['needs', 'cancel'] });
    expect(fundingRunLine(run)).toBe(line);
  });

  it('says a run a user ended has failed, and who ended it', () => {
    const failure = 'Ended by ada before the operation was asked for. What was sent stays on the nodes.';
    expect(fundingRunLine(AT.failed({ operation: null, sends: sent(true), failure }))).toBe(`Failed: ${failure}`);
  });

  it('says an open run whose operation came to its end done or failed, by its record, until a read finishes it', () => {
    expect(fundingRunLine(AT.done({ state: 'open', actions: [] }))).toBe('Done');
    expect(fundingRunLine(AT.failed({ state: 'open', failure: null, actions: [] }))).toBe('Failed');
  });

  it.each([
    ["What's needed, its turn free", AT.needs(), 'warning'],
    ["What's needed, another send on its way", AT.waitingForSend(), 'primary'],
    ['Send', AT.sending(), 'primary'],
    ['Arrival', AT.arriving(), 'primary'],
    ['Arrival, slow', AT.slow(), 'warning'],
    ['Run, its confirm with its turn free', AT.confirm(), 'warning'],
    [
      'Run, another operation of its kind on its way',
      AT.confirm({ waitingFor: 'operation', actions: ['needs', 'cancel'] }),
      'primary',
    ],
    ['Run, the operation under way', AT.running(), 'primary'],
    ['Done', AT.done(), 'success'],
    ['Done, failed', AT.failed(), 'warning'],
  ] as const)('gives a run at %s its tone', (_where, run, tone) => {
    expect(fundingRunTone(run)).toBe(tone);
  });

  it('is orange while a run waits for a person or has failed, green when every run is done, the accent otherwise', () => {
    expect(fundingRunsTone([AT.running(), AT.needs({ id: RUN_B })])).toBe('warning');
    expect(fundingRunsTone([AT.done(), AT.failed({ id: RUN_B })])).toBe('warning');
    expect(fundingRunsTone([AT.done(), AT.done({ id: RUN_B })])).toBe('success');
    expect(fundingRunsTone([AT.done(), AT.running({ id: RUN_B })])).toBe('primary');
    expect(fundingRunsTone([AT.sending(), AT.waitingForSend({ id: RUN_B })])).toBe('primary');
    expect(fundingRunsTone([])).toBe('primary');
  });

  it('counts the runs, and says one run in its own words and several by how many stand alike', () => {
    expect(fundingRunsName(1)).toBe('1 funding run');
    expect(fundingRunsName(3)).toBe('3 funding runs');
    expect(fundingRunsLine([AT.confirm()])).toBe('Waits for its confirm');
    expect(fundingRunsLine([AT.needs(), AT.failed(), AT.running(), AT.sending(), AT.done()])).toBe(
      '1 waits for a person, 1 failed, 2 under way, 1 done',
    );
    expect(fundingRunsLine([AT.needs(), AT.slow()])).toBe('2 wait for a person');
  });

  it('tells a read that finds a run at another step, finished or gone from one that finds them as they were', () => {
    expect(runsMoved([AT.needs()], [AT.needs()])).toBe(false);
    expect(runsMoved([AT.needs()], [AT.needs(), AT.confirm({ id: RUN_B })])).toBe(false);
    expect(runsMoved([AT.needs()], [AT.sending()])).toBe(true);
    expect(runsMoved([AT.done({ state: 'open' })], [AT.done()])).toBe(true);
    expect(runsMoved([AT.needs()], [])).toBe(true);
  });
});

const answer = (...runs: FundingRun[]): FundingRunsResponse => ({ runs, max: 5 });

/** The runs on the server, as `runs()` answers them now, beside the export and the archive the header reads too. */
function serve(runs: () => FundingRunsResponse | Promise<FundingRunsResponse>, extra: MockRoute[] = []) {
  return mockFetch([
    ...extra,
    { path: FUNDING_RUNS_PATH, respond: async () => jsonOk(await runs()) },
    { path: '/api/archive', respond: () => jsonOk({ archive: null }) },
    { path: '/api/export', respond: () => jsonOk({ export: null }) },
  ]);
}

const START: FundingRunStartRequest = {
  choice: makeRun().choice,
  title: 'Top up 2 batches',
  needs: [
    { nodeId: N360, fundPlur: '7400000000000000', noGas: false },
    { nodeId: N720, fundPlur: '7400000000000000', noGas: false },
  ],
};

/**
 * Start Wizard as a tab offers it, and Send as the wizard does, each saying what came of it; and how many times a read
 * found a run moved, which a tab follows.
 */
function Steps() {
  const { start, send, changes } = useFundingRuns();
  const [said, setSaid] = useState('');
  const tell = (promise: Promise<unknown>, done: string) =>
    promise.then(
      () => setSaid(done),
      (error: unknown) => setSaid(error instanceof Error ? error.message : 'refused'),
    );
  return (
    <>
      <button type="button" onClick={() => void tell(start(START), 'Started')}>
        Start Wizard
      </button>
      <button type="button" onClick={() => void tell(send(RUN_A, 'my password'), 'Sent')}>
        Send
      </button>
      <p>Said: {said}</p>
      <p>Moved {changes} times</p>
    </>
  );
}

let palette: Palette | null = null;
function ThemeProbe() {
  palette = useTheme().palette;
  return null;
}

function renderHeader() {
  return renderWithProviders(
    <JobProviders>
      <ThemeProbe />
      <JobIndicators />
      <Steps />
    </JobProviders>,
  );
}

const indicator = () => screen.findByRole('status', { name: 'funding runs' });

function runReads(fetchMock: ReturnType<typeof mockFetch>): Record<string, string>[] {
  return fetchMock.mock.calls
    .filter(([input, init]) => String(input) === FUNDING_RUNS_PATH && (init?.method ?? 'GET') === 'GET')
    .map(([, init]) => (init?.headers ?? {}) as Record<string, string>);
}

function bodyOf(fetchMock: ReturnType<typeof mockFetch>, path: string): unknown {
  const call = fetchMock.mock.calls.find(([input, init]) => String(input) === path && init?.method === 'POST');
  return call ? JSON.parse(String(call[1]?.body)) : undefined;
}

async function openList() {
  fireEvent.click(await screen.findByRole('button', { name: 'open the funding runs' }));
  return screen.findByRole('dialog', { name: 'Funding runs' });
}

/** Runs `test` on fake timers that still move on their own, as the console's timers need. */
async function onFakeTimers(test: () => Promise<void>) {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    await test();
  } finally {
    vi.useRealTimers();
  }
}

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

describe("the header's funding indicator", () => {
  it('shows nothing while there is no run', async () => {
    const fetchMock = serve(() => answer());
    renderHeader();
    await waitFor(() => expect(runReads(fetchMock).length).toBeGreaterThan(0));
    expect(screen.getByText('Moved 0 times')).toBeInTheDocument();
    expect(screen.queryByRole('status', { name: 'funding runs' })).not.toBeInTheDocument();
  });

  it('shows how many runs there are, orange while one waits for a person, the accent, then green when all are done', () =>
    onFakeTimers(async () => {
      let runs = answer(AT.needs(), AT.running({ id: RUN_B }));
      serve(() => runs);
      renderHeader();
      const shown = await indicator();
      expect(within(shown).getByText('2 funding runs')).toBeInTheDocument();
      expect(within(shown).getByText('1 waits for a person, 1 under way')).toBeInTheDocument();
      const open = within(shown).getByRole('button', { name: 'open the funding runs' });
      expect(open).toHaveStyle({ color: palette?.warning.main });

      runs = answer(AT.sending(), AT.running({ id: RUN_B }));
      await advance(FUNDING_RUNS_POLL_IDLE_MS);
      expect(within(shown).getByText('2 under way')).toBeInTheDocument();
      expect(open).toHaveStyle({ color: palette?.primary.main });

      runs = answer(AT.done(), AT.done({ id: RUN_B }), AT.done({ id: RUN_C }));
      await advance(FUNDING_RUNS_POLL_IDLE_MS);
      expect(within(shown).getByText('3 funding runs')).toBeInTheDocument();
      expect(within(shown).getByText('3 done')).toBeInTheDocument();
      expect(open).toHaveStyle({ color: palette?.success.main });

      runs = answer(AT.done(), AT.failed({ id: RUN_B }));
      await advance(FUNDING_RUNS_POLL_IDLE_MS);
      expect(within(shown).getByText('1 failed, 1 done')).toBeInTheDocument();
      expect(open).toHaveStyle({ color: palette?.warning.main });
    }));

  it('reads the runs in the background, every 10 s, and every 5 s while a run’s wizard is open', () =>
    onFakeTimers(async () => {
      const fetchMock = serve(() => answer(AT.confirm()));
      renderHeader();
      await indicator();
      // The first read comes with the operator opening the console, so it is theirs.
      expect(runReads(fetchMock)).toHaveLength(1);
      expect(runReads(fetchMock)[0]?.[BACKGROUND_READ_HEADER]).toBeUndefined();

      await advance(FUNDING_RUNS_POLL_OPEN_MS);
      expect(runReads(fetchMock)).toHaveLength(1);
      await advance(FUNDING_RUNS_POLL_IDLE_MS - FUNDING_RUNS_POLL_OPEN_MS);
      expect(runReads(fetchMock)).toHaveLength(2);

      const list = await openList();
      fireEvent.click(within(list).getByRole('button', { name: /Top up 2 batches/ }));
      expect(await screen.findByText('The wizard of Top up 2 batches')).toBeInTheDocument();
      await advance(FUNDING_RUNS_POLL_OPEN_MS);
      expect(runReads(fetchMock)).toHaveLength(3);
      await advance(FUNDING_RUNS_POLL_OPEN_MS);
      expect(runReads(fetchMock)).toHaveLength(4);

      fireEvent.click(screen.getByRole('button', { name: 'Close the wizard' }));
      await waitFor(() => expect(screen.queryByText('The wizard of Top up 2 batches')).not.toBeInTheDocument());
      await advance(FUNDING_RUNS_POLL_OPEN_MS);
      expect(runReads(fetchMock)).toHaveLength(4);
      await advance(FUNDING_RUNS_POLL_IDLE_MS - FUNDING_RUNS_POLL_OPEN_MS);
      expect(runReads(fetchMock)).toHaveLength(5);

      for (const headers of runReads(fetchMock).slice(1)) {
        expect(headers[BACKGROUND_READ_HEADER]).toBe(BACKGROUND_READ_VALUE);
      }
    }));

  it('is its icon on a phone, with the count, and a label that says how many runs there are and where they stand', async () => {
    // A screen narrower than `sm`, as MUI's media queries read it.
    vi.spyOn(window, 'matchMedia').mockImplementation(
      (query: string) =>
        ({
          matches: query.includes('max-width'),
          media: query,
          onchange: null,
          addListener: () => undefined,
          removeListener: () => undefined,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
          dispatchEvent: () => false,
        }) as unknown as MediaQueryList,
    );
    serve(() => answer(AT.needs(), AT.running({ id: RUN_B })));
    renderHeader();
    const shown = await indicator();
    const icon = within(shown).getByRole('button', { name: '2 funding runs: 1 waits for a person, 1 under way' });
    expect(within(icon).getByText('2')).toBeInTheDocument();
    expect(within(shown).queryByText('2 funding runs')).not.toBeInTheDocument();
    fireEvent.click(icon);
    expect(await screen.findByRole('dialog', { name: 'Funding runs' })).toBeInTheDocument();
  });

  it('counts the reads that find a run at another step, finished or gone, and not one that finds a new run', () =>
    onFakeTimers(async () => {
      let runs = answer(AT.needs());
      serve(() => runs);
      renderHeader();
      await indicator();
      expect(screen.getByText('Moved 0 times')).toBeInTheDocument();

      runs = answer(AT.needs(), AT.confirm({ id: RUN_B }));
      await advance(FUNDING_RUNS_POLL_IDLE_MS);
      expect(await screen.findByText('2 funding runs')).toBeInTheDocument();
      expect(screen.getByText('Moved 0 times')).toBeInTheDocument();

      runs = answer(AT.sending(), AT.confirm({ id: RUN_B }));
      await advance(FUNDING_RUNS_POLL_IDLE_MS);
      expect(await screen.findByText('Moved 1 times')).toBeInTheDocument();

      runs = answer(AT.sending());
      await advance(FUNDING_RUNS_POLL_IDLE_MS);
      expect(await screen.findByText('Moved 2 times')).toBeInTheDocument();
    }));
});

describe('the list of the funding runs', () => {
  it('shows each run with its title, who started it and where it stands, and Dismiss on a finished one', async () => {
    serve(() =>
      answer(
        AT.needs(),
        AT.confirm({ id: RUN_B, kind: 'chequebooks', title: 'Apply 2 chequebook moves', startedByYou: true }),
        AT.failed({ id: RUN_C, kind: 'archive_stamp', title: 'Buy an archive stamp' }),
      ),
    );
    renderHeader();
    const list = await openList();
    expect(within(list).getByText('2 of 5 places in use. A finished run holds none.')).toBeInTheDocument();

    const lines = within(list).getAllByRole('listitem');
    expect(lines.map((line) => line.textContent)).toEqual([
      'Top up 2 batchesStarted by adaWaits for a send to 2 nodes',
      'Apply 2 chequebook movesStarted by youWaits for its confirm',
      `Buy an archive stampStarted by adaFailed: ${REFUSED}Dismiss`,
    ]);
    expect(within(lines[0]!).queryByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument();
    expect(within(lines[1]!).queryByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument();
    expect(within(lines[2]!).getByRole('button', { name: 'Dismiss' })).toBeInTheDocument();
  });

  it('says so when there is no run any more', async () => {
    let runs = answer(AT.done());
    const fetchMock = serve(
      () => runs,
      [{ method: 'POST', path: fundingRunActionsPath(RUN_A), respond: () => jsonOk((runs = answer())) }],
    );
    renderHeader();
    const list = await openList();
    fireEvent.click(within(list).getByRole('button', { name: 'Dismiss' }));
    expect(await within(list).findByText('No funding runs.')).toBeInTheDocument();
    expect(bodyOf(fetchMock, fundingRunActionsPath(RUN_A))).toEqual({ action: 'dismiss' });
    expect(screen.queryByRole('status', { name: 'funding runs' })).not.toBeInTheDocument();
  });

  it('dismisses every finished run with Dismiss all, on the line of the places in use, one after the other', async () => {
    const open = AT.needs();
    const failed = AT.failed({ id: RUN_C, kind: 'archive_stamp', title: 'Buy an archive stamp' });
    let runs = answer(open, AT.done({ id: RUN_B, title: 'Top up 1 batch' }), failed);
    let answerFirst = () => undefined as void;
    const firstAnswered = new Promise<void>((resolve) => (answerFirst = resolve));
    const fetchMock = serve(
      () => runs,
      [
        {
          method: 'POST',
          path: fundingRunActionsPath(RUN_B),
          respond: async () => {
            await firstAnswered;
            return jsonOk((runs = answer(open, failed)));
          },
        },
        { method: 'POST', path: fundingRunActionsPath(RUN_C), respond: () => jsonOk((runs = answer(open))) },
      ],
    );
    const posts = () =>
      fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST').map(([input]) => String(input));
    renderHeader();
    const list = await openList();

    const places = within(list).getByText('1 of 5 places in use. A finished run holds none.');
    const dismissAll = within(list).getByRole('button', { name: 'Dismiss all' });
    expect(dismissAll.parentElement).toBe(places.parentElement);
    const row = getComputedStyle(places.parentElement!);
    expect(row.flexDirection).toBe('row');
    // The same gap on each side as the lines: their words start 16 px in, and their Dismiss ends 16 px in.
    const line = getComputedStyle(within(list).getByRole('button', { name: /Buy an archive stamp/ }));
    const lineDismiss = getComputedStyle(within(list).getAllByRole('button', { name: 'Dismiss' })[0]!.parentElement!);
    expect([line.paddingLeft, lineDismiss.right]).toEqual(['16px', '16px']);
    expect([row.paddingLeft, row.paddingRight]).toEqual([line.paddingLeft, lineDismiss.right]);

    fireEvent.click(dismissAll);
    await waitFor(() => expect(posts()).toEqual([fundingRunActionsPath(RUN_B)]));
    expect(dismissAll).toBeDisabled();
    for (const line of within(list).getAllByRole('button', { name: 'Dismiss' })) expect(line).toBeDisabled();

    answerFirst();
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(1));
    expect(posts()).toEqual([fundingRunActionsPath(RUN_B), fundingRunActionsPath(RUN_C)]);
    expect(bodyOf(fetchMock, fundingRunActionsPath(RUN_C))).toEqual({ action: 'dismiss' });
    expect(within(list).getByText('Top up 2 batches')).toBeInTheDocument();
    expect(within(list).queryByRole('button', { name: 'Dismiss all' })).not.toBeInTheDocument();
  });

  it("opens a run's wizard from its line, in place of the list", async () => {
    serve(() => answer(AT.needs(), AT.confirm({ id: RUN_B, title: 'Apply 2 chequebook moves' })));
    renderHeader();
    const list = await openList();
    fireEvent.click(within(list).getByRole('button', { name: /Apply 2 chequebook moves/ }));
    expect(await screen.findByText('The wizard of Apply 2 chequebook moves')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Funding runs' })).not.toBeInTheDocument());
  });

  it('opens the wizard of a run this console has not read yet once it reads it, and of one it cannot find, none', () =>
    onFakeTimers(async () => {
      let runs = answer(AT.needs());
      serve(() => runs);
      function Opener() {
        const { openRun } = useFundingRuns();
        return (
          <button type="button" onClick={() => openRun(RUN_B)}>
            Open the other run
          </button>
        );
      }
      renderWithProviders(
        <JobProviders>
          <JobIndicators />
          <Opener />
        </JobProviders>,
      );
      await indicator();

      // A run another user started a moment ago: the console reads the runs, and its wizard opens.
      runs = answer(AT.needs(), AT.confirm({ id: RUN_B, title: 'Apply 2 chequebook moves' }));
      fireEvent.click(screen.getByRole('button', { name: 'Open the other run' }));
      expect(await screen.findByText('The wizard of Apply 2 chequebook moves')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Close the wizard' }));
      await waitForPageHandedBack();

      // A run the server no longer has: nothing opens, and it does not open later when a read finds that id.
      runs = answer(AT.needs());
      await advance(FUNDING_RUNS_POLL_IDLE_MS);
      fireEvent.click(screen.getByRole('button', { name: 'Open the other run' }));
      await advance(0);
      runs = answer(AT.needs(), AT.confirm({ id: RUN_B, title: 'Apply 2 chequebook moves' }));
      await advance(FUNDING_RUNS_POLL_IDLE_MS);
      expect(await within(await indicator()).findByText('2 funding runs')).toBeInTheDocument();
      expect(screen.queryByText('The wizard of Apply 2 chequebook moves')).not.toBeInTheDocument();
    }));

  it('closes a run’s wizard once the run has left the list', () =>
    onFakeTimers(async () => {
      let runs = answer(AT.needs(), AT.confirm({ id: RUN_B }));
      serve(() => runs);
      renderHeader();
      const list = await openList();
      fireEvent.click(within(list).getAllByRole('button', { name: /Top up 2 batches/ })[0]!);
      expect(await screen.findByText('The wizard of Top up 2 batches')).toBeInTheDocument();

      // Another user cancelled it.
      runs = answer(AT.confirm({ id: RUN_B }));
      await advance(FUNDING_RUNS_POLL_OPEN_MS);
      await waitFor(() => expect(screen.queryByText('The wizard of Top up 2 batches')).not.toBeInTheDocument());
    }));

  it('says why a run could not be dismissed, and keeps its line', async () => {
    serve(
      () => answer(AT.done()),
      [
        {
          method: 'POST',
          path: fundingRunActionsPath(RUN_A),
          respond: () =>
            jsonError(404, { error: 'funding_run_not_found', message: `No funding run has the id ${RUN_A}.` }),
        },
      ],
    );
    renderHeader();
    const list = await openList();
    fireEvent.click(within(list).getByRole('button', { name: 'Dismiss' }));
    expect(await screen.findByText(FUNDING_RUN_GONE)).toBeInTheDocument();
    expect(within(list).getByText('Top up 2 batches')).toBeInTheDocument();
  });
});

describe('Start Wizard and the steps of a run', () => {
  it('starts a run and opens its wizard, which the indicator counts', async () => {
    let runs = answer();
    const fetchMock = serve(
      () => runs,
      [
        {
          method: 'POST',
          path: FUNDING_RUNS_PATH,
          respond: () => {
            runs = answer(AT.needs({ startedByYou: true }));
            return jsonOk(AT.needs({ startedByYou: true }), 201);
          },
        },
      ],
    );
    renderHeader();
    fireEvent.click(screen.getByRole('button', { name: 'Start Wizard' }));
    expect(await screen.findByText('The wizard of Top up 2 batches')).toBeInTheDocument();
    expect(screen.getByText('Said: Started')).toBeInTheDocument();
    expect(bodyOf(fetchMock, FUNDING_RUNS_PATH)).toEqual(START);

    // Closing the wizard stops nothing: the run stays in the header.
    fireEvent.click(screen.getByRole('button', { name: 'Close the wizard' }));
    await waitForPageHandedBack();
    expect(within(await indicator()).getByText('1 funding run')).toBeInTheDocument();
  });

  it('opens the wizard of the open run that holds what a start names, in place of a new one', async () => {
    const holding = AT.arriving({ id: RUN_B, title: 'Top up 1 batch' });
    serve(
      () => answer(),
      [
        {
          method: 'POST',
          path: FUNDING_RUNS_PATH,
          respond: () =>
            jsonError(409, {
              error: 'funding_run_refused',
              problem: 'in_run',
              message: 'A funding run holds a batch this names. Its wizard opens.',
              runId: RUN_B,
            }),
        },
        { path: fundingRunPath(RUN_B), respond: () => jsonOk(holding) },
      ],
    );
    renderHeader();
    fireEvent.click(screen.getByRole('button', { name: 'Start Wizard' }));
    expect(await screen.findByText('The wizard of Top up 1 batch')).toBeInTheDocument();
    expect(screen.getByText('Said: Started')).toBeInTheDocument();
  });

  it('refuses a sixth run with the sentence that all five are in use, and opens no wizard', async () => {
    const five = answer(
      ...[RUN_A, RUN_B, RUN_C, '1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e', '2c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f'].map(
        (id) => AT.needs({ id }),
      ),
    );
    serve(
      () => five,
      [
        {
          method: 'POST',
          path: FUNDING_RUNS_PATH,
          respond: () => jsonError(409, { error: 'funding_run_refused', problem: 'limit', message: FUNDING_RUNS_FULL }),
        },
      ],
    );
    renderHeader();
    await indicator();
    fireEvent.click(screen.getByRole('button', { name: 'Start Wizard' }));
    expect(await screen.findByText(`Said: ${FUNDING_RUNS_FULL}`)).toBeInTheDocument();
    expect(FUNDING_RUNS_FULL).toBe(
      'All five funding runs are in use. Wait for one to finish, then start the wizard again.',
    );
    expect(screen.queryByRole('dialog', { name: "the run's wizard" })).not.toBeInTheDocument();
    expect(within(await openList()).getByText('5 of 5 places in use. A finished run holds none.')).toBeInTheDocument();
  });

  it("takes a step's answer in the run's place, over a read that began before it and answered after", () =>
    onFakeTimers(async () => {
      let release: (runs: FundingRunsResponse) => void = () => undefined;
      let held = false;
      const fetchMock = serve(
        () =>
          held
            ? new Promise<FundingRunsResponse>((resolve) => {
                release = resolve;
              })
            : answer(AT.needs()),
        [{ method: 'POST', path: fundingRunSendPath(RUN_A), respond: () => jsonOk(AT.sending(), 202) }],
      );
      renderHeader();
      const shown = await indicator();
      expect(within(shown).getByText('Waits for a send to 2 nodes')).toBeInTheDocument();

      // The timer's read is under way when Send is answered, and it answers what it read before the send.
      held = true;
      await advance(FUNDING_RUNS_POLL_IDLE_MS);
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
      expect(await within(shown).findByText('Sending to 2 nodes')).toBeInTheDocument();
      expect(bodyOf(fetchMock, fundingRunSendPath(RUN_A))).toEqual({ password: 'my password' });
      await act(async () => release(answer(AT.needs())));
      expect(within(shown).getByText('Sending to 2 nodes')).toBeInTheDocument();
    }));

  it('says a wrong password as the Balance tab does, and reads the runs again after a step refused', async () => {
    const fetchMock = serve(
      () => answer(AT.needs()),
      [
        {
          method: 'POST',
          path: fundingRunSendPath(RUN_A),
          respond: () => jsonError(401, { error: 'invalid_credentials' }),
        },
      ],
    );
    renderHeader();
    await indicator();
    const before = runReads(fetchMock).length;
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('Said: That is not your password.')).toBeInTheDocument();
    expect(runReads(fetchMock).length).toBe(before + 1);
  });

  it("says a step the run refuses now in the API's sentence", async () => {
    serve(
      () => answer(AT.needs()),
      [
        {
          method: 'POST',
          path: fundingRunSendPath(RUN_A),
          respond: () =>
            jsonError(409, {
              error: 'funding_run_refused',
              problem: 'turn',
              message: 'Another send from the brand wallet is on its way. Send once it has settled.',
            }),
        },
      ],
    );
    renderHeader();
    await indicator();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(
      await screen.findByText('Said: Another send from the brand wallet is on its way. Send once it has settled.'),
    ).toBeInTheDocument();
  });
});
