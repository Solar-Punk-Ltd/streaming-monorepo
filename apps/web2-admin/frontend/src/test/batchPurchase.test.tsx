import { useState } from 'react';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BATCH_PURCHASE_APPLY_TEXT,
  BATCH_PURCHASE_MOVE_OFF,
  BATCH_PURCHASE_RESTART_CONFIRM,
  FUNDING_RUNS_FULL,
  XBZZ_DECIMALS,
  type BatchPurchase,
  type FundingRunChoice,
  type FundingView,
} from '@streaming-monorepo/web2-admin-common';

import { formatShort } from '../components/funding/amounts';
import { BUY_DAYS_PROBLEM, CATALOGUE_KIND_CAPTION, recommendationLine } from '../components/funding/BatchBuyDialog';
import {
  BATCH_PURCHASE_POLL_MS,
  BOUGHT_BATCH_RAN_OUT,
  NO_BATCH_SET,
  PURCHASE_TO_CHECK,
  PURCHASE_UNDER_WAY,
  purchasesReadFailed,
  SET_FOR_NEXT_RESTART,
} from '../components/funding/batchPurchases';
import {
  BatchPurchaseLines,
  moveText,
  NOTHING_TO_SKIP_CAPTION,
  RESTARTS_ONCE_USABLE,
  SKIP_RESTART_CAPTION,
  SKIPPED_CAPTION,
  TRY_AGAIN_FAILED,
} from '../components/funding/BatchPurchaseLines';
import { RunRecord } from '../components/funding/RunOperations';
import { FIRST_STAMP_SELECTION, type StampSelection } from '../components/funding/stamps';
import { StampsTab } from '../components/funding/StampsTab';
import { FundingPage } from '../pages/FundingPage';
import {
  BATCH,
  makeArchiveStamps,
  makeBatch,
  makeNode,
  makeStampView,
  THIRTY_DAYS_DEPTH_20,
  xbzz as xbzzPlur,
} from './fundingFixtures';
import {
  fakeFundingRuns,
  makeRun,
  OPEN_RUN_ID,
  renderWithRuns,
  startedWith,
  type FakeFundingRuns,
} from './fundingRunsFake';
import { jsonError, jsonOk, mockFetch, renderWithProviders, waitForPageHandedBack } from './helpers';

const FUNDING = '/api/funding';
const ARCHIVE_STAMPS = '/api/archive/stamps';
const PURCHASES = '/api/funding/batch-purchases';
const STAMP = '/api/catalogue-stamp';
const PURCHASE_ID = '7d1e2f3a-4b5c-4d6e-8f70-8192a3b4c5d6';
const RESTART = `${PURCHASES}/${PURCHASE_ID}/restart`;
const CHECK = `${PURCHASES}/${PURCHASE_ID}/check`;
const SKIP = `${PURCHASES}/${PURCHASE_ID}/skip`;

/** What 30 days cost a batch of depth 18 at the fixtures' price: a quarter of depth 20. */
const THIRTY_DAYS_DEPTH_18 = (BigInt(THIRTY_DAYS_DEPTH_20) / 4n).toString();

/**
 * The Stamps tab's view with what Buy new needs: the expired rung's batch, depth 20 and mutable, with the manager's
 * recommendation; a rung on the second stage with no batch, which the manager recommends depth 21 immutable for; and a
 * gateway with none and no recommendation. Every other batch pays, and has a recommendation too.
 */
function buyView(): FundingView {
  const base = makeStampView();
  const [main, second] = base.stages;
  return {
    ...base,
    catalogue: base.catalogue && { ...base.catalogue, replacement: { depth: 20, immutable: true } },
    stages: [
      {
        ...main,
        nodes: main.nodes.map((node) =>
          node.role === 'gateway'
            ? { ...node, replacement: null }
            : { ...node, replacement: { depth: 20, immutable: false } },
        ),
      },
      {
        ...second,
        nodes: [
          ...second.nodes,
          makeNode({
            nodeId: 'stage-2:480p',
            label: 'pool-480p',
            role: 'rung',
            batch: null,
            replacement: { depth: 21, immutable: true },
          }),
        ],
      },
    ],
  };
}

/** The view with the catalogue batch run out, and the manager recommending an immutable depth 18 in its place. */
function expiredCatalogueView(): FundingView {
  const view = buyView();
  return {
    ...view,
    catalogue: view.catalogue && {
      ...view.catalogue,
      batch: makeBatch({ immutable: true, usable: false, ttlSeconds: 0 }),
      replacement: { depth: 18, immutable: true },
    },
  };
}

function makePurchase(over: Partial<BatchPurchase> = {}): BatchPurchase {
  return {
    id: PURCHASE_ID,
    purpose: 'rung',
    nodeId: 'stage-1:720p',
    nodeLabel: 'rung-720p',
    depth: 20,
    immutable: false,
    days: 30,
    amountPerChunkPlur: '12441600000',
    costPlur: THIRTY_DAYS_DEPTH_20,
    replacesBatchId: BATCH.expired,
    state: 'buying',
    batchId: null,
    error: null,
    stages: [],
    move: null,
    canCheckAgain: false,
    startedBy: 'admin',
    startedAt: '2026-11-19T10:00:00.000Z',
    ...over,
  };
}

interface Serve {
  view?: () => FundingView;
  purchases?: () => BatchPurchase[] | Response;
  moveEnabled?: boolean;
  buy?: () => Response;
}

function serve({ view = buyView, purchases = () => [], moveEnabled = true, buy }: Serve = {}) {
  return mockFetch([
    { path: FUNDING, respond: () => jsonOk(view()) },
    { path: ARCHIVE_STAMPS, respond: () => jsonOk(makeArchiveStamps()) },
    {
      path: PURCHASES,
      respond: () => {
        const answer = purchases();
        return Array.isArray(answer) ? jsonOk({ purchases: answer }) : answer;
      },
    },
    { path: PURCHASES, method: 'POST', respond: () => (buy ? buy() : jsonOk(makePurchase(), 202)) },
    { path: RESTART, method: 'POST', respond: () => jsonOk(makePurchase()) },
    { path: CHECK, method: 'POST', respond: () => jsonOk(makePurchase()) },
    { path: SKIP, method: 'POST', respond: () => jsonOk(makePurchase()) },
    {
      path: STAMP,
      respond: () =>
        jsonOk({
          catalogueStamp: null,
          catalogueMove: {
            enabled: moveEnabled,
            waiting: null,
            refusal: null,
            latest: null,
            designatedBatchId: null,
            pinnedBatchId: null,
          },
        }),
    },
  ]);
}

const callsTo = (fetchMock: ReturnType<typeof mockFetch>, path: string, method = 'GET') =>
  fetchMock.mock.calls.filter(
    ([url, init]) => String(url).split('?')[0] === path && (init?.method ?? 'GET').toUpperCase() === method,
  );
const bodyOf = (fetchMock: ReturnType<typeof mockFetch>, path: string) =>
  JSON.parse(String(callsTo(fetchMock, path, 'POST')[0]?.[1]?.body)) as unknown;

/** The Funding page on its Stamps tab, under the funding runs `runs`, once its batches are drawn. Answers the runs. */
async function openStamps(runs: FakeFundingRuns = fakeFundingRuns()) {
  renderWithRuns(<FundingPage />, runs);
  fireEvent.click(screen.getByRole('tab', { name: 'Stamps' }));
  await screen.findByRole('heading', { name: 'Catalogue batch' });
  return runs;
}

/** Buy new's choice for a node, as a run takes it: the cost is read again at the run's Run step. */
const buyNew = (
  purpose: 'rung' | 'catalogue',
  nodeId: string,
  depth: number,
  immutable: boolean,
): FundingRunChoice => ({
  kind: 'batch_purchase',
  purpose,
  nodeId,
  depth,
  immutable,
  days: 30,
});

const xbzz = (plur: string) => `${formatShort(plur, XBZZ_DECIMALS)} xBZZ`;
/** The row of a batch, by its short id as the row shows it. */
const batchRow = (batchId: string) => screen.getByTitle(batchId, { exact: true }).closest('tr') as HTMLElement;

afterEach(() => {
  vi.useRealTimers();
});

describe('Buy new on the Stamps tab', () => {
  it('offers Buy new on a batch that ran out and on a node with no batch, and nowhere else', async () => {
    serve();
    await openStamps();

    const expired = await screen.findByRole('button', { name: 'Buy a new batch for rung-720p' });
    expect(expired.closest('tr')).toBe(batchRow(BATCH.expired));
    const missing = screen.getByRole('button', { name: 'Buy a new batch for pool-480p' });
    const missingRow = within(missing.closest('tr') as HTMLElement);
    expect(missingRow.getByText(NO_BATCH_SET)).toBeInTheDocument();
    expect(missingRow.getByText('No batch')).toBeInTheDocument();

    // The gateway has no recommendation, and every other batch still pays.
    expect(screen.getAllByRole('button', { name: /^Buy a new/ })).toHaveLength(2);
  });

  it('opens on the recommendation, prices it, and starts a run that buys it, with nothing to fund', async () => {
    const fetchMock = serve();
    const runs = await openStamps();
    fireEvent.click(await screen.findByRole('button', { name: 'Buy a new batch for rung-720p' }));

    const dialog = within(screen.getByRole('dialog', { name: 'Buy a new batch for rung-720p' }));
    expect(dialog.getByText(recommendationLine(20, false, true))).toBeInTheDocument();
    expect(dialog.getByRole('radio', { name: 'Depth 20' })).toBeChecked();
    expect(dialog.getByRole('radio', { name: 'Depth 17' })).toBeInTheDocument();
    expect(dialog.getByRole('button', { name: 'Mutable' })).toHaveAttribute('aria-pressed', 'true');
    expect(dialog.getByRole('textbox', { name: 'Days' })).toHaveValue('30');
    expect(dialog.getByText(/^Lasts 30 days at today's price, holds 688 MB \(167,875 chunks\)/)).toBeInTheDocument();
    expect(dialog.getByText('The wallet of rung-720p holds 5.000 xBZZ and 0.200 xDAI.')).toBeInTheDocument();

    expect(dialog.queryByRole('button', { name: /^Next/ })).not.toBeInTheDocument();
    fireEvent.click(dialog.getByRole('button', { name: 'Start Wizard' }));

    // The node holds the cost: the run, titled as the dialog, has nothing to fund. Its wizard buys the batch, so the
    // dialog closes, and nothing is bought from it.
    await waitFor(() => expect(runs.start).toHaveBeenCalledTimes(1));
    expect(startedWith(runs)).toEqual({
      choice: buyNew('rung', 'stage-1:720p', 20, false),
      title: 'Buy a new batch for rung-720p',
      needs: [],
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(callsTo(fetchMock, PURCHASES, 'POST')).toHaveLength(0);
  });

  /**
   * A batch is full once its fullest bucket is, long before all `2^depth` of its stamps are used, so each depth says
   * what it holds before then: Swarm's effective volume, as the archive stamp's dialog says it.
   */
  it('says what each depth holds before its fullest bucket fills, not its 2^depth chunks', async () => {
    serve();
    await openStamps();
    fireEvent.click(await screen.findByRole('button', { name: 'Buy a new batch for rung-720p' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Buy a new batch for rung-720p' }));

    const holds = (depth: number) => {
      const row = dialog.getByRole('radio', { name: `Depth ${depth}` }).closest('tr') as HTMLElement;
      return within(row).getAllByRole('cell')[2]!;
    };
    expect(holds(17)).toHaveTextContent('44.7 kB');
    expect(holds(17)).toHaveAttribute('title', '10 chunks');
    expect(holds(20)).toHaveTextContent('688 MB');
    expect(holds(20)).toHaveAttribute('title', '167,875 chunks');
    expect(holds(22)).toHaveTextContent('7.73 GB');
  });

  it('starts a run for the first batch of a node with none', async () => {
    serve();
    const runs = await openStamps();
    fireEvent.click(await screen.findByRole('button', { name: 'Buy a new batch for pool-480p' }));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByText('pool-480p has no batch set. This is its first.')).toBeInTheDocument();
    expect(dialog.getByText('Recommended: depth 21, immutable, 30 days.')).toBeInTheDocument();
    expect(dialog.getByRole('radio', { name: 'Depth 21' })).toBeChecked();
    expect(dialog.getByRole('button', { name: 'Immutable' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(dialog.getByRole('button', { name: 'Start Wizard' }));

    await waitFor(() => expect(runs.start).toHaveBeenCalledTimes(1));
    expect(startedWith(runs)?.choice).toEqual(buyNew('rung', 'stage-2:480p', 21, true));
    expect(startedWith(runs)?.title).toBe('Buy a new batch for pool-480p');
  });

  it('refuses days under two, and offers a run for a batch the wallet cannot pay for', async () => {
    serve();
    await openStamps();
    fireEvent.click(await screen.findByRole('button', { name: 'Buy a new batch for rung-720p' }));
    const dialog = within(screen.getByRole('dialog'));

    fireEvent.change(dialog.getByRole('textbox', { name: 'Days' }), { target: { value: '1' } });
    expect(dialog.getByText(BUY_DAYS_PROBLEM)).toBeInTheDocument();
    expect(dialog.getByRole('button', { name: 'Start Wizard' })).toBeDisabled();
    fireEvent.click(dialog.getByRole('button', { name: 'Use it' }));
    expect(dialog.getByRole('textbox', { name: 'Days' })).toHaveValue('30');

    // Depth 22 for 30 days is 5.218 xBZZ, more than the 5 the wallet holds.
    fireEvent.click(dialog.getByRole('radio', { name: 'Depth 22' }));
    expect(dialog.getByText('Short 0.219 xBZZ for this batch.')).toBeInTheDocument();
    expect(
      dialog.getByText("The node's wallet is 0.219 xBZZ short of the batch's cost. Send it xBZZ on the Balance tab."),
    ).toBeInTheDocument();
    // The wallet is all that keeps it from being bought: the button stays on, and starts a funding run.
    expect(dialog.getByRole('button', { name: 'Start Wizard' })).toBeEnabled();
    expect(dialog.queryByRole('button', { name: /^Next/ })).not.toBeInTheDocument();
    expect(dialog.queryByRole('button', { name: 'Fund it' })).not.toBeInTheDocument();
    expect(dialog.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
  });

  it('says the catalogue cannot be replaced while the move is off, and starts a run for an immutable one while it is on', async () => {
    serve({ view: expiredCatalogueView, moveEnabled: false });
    const { unmount } = renderWithProviders(<FundingPage />);
    fireEvent.click(screen.getByRole('tab', { name: 'Stamps' }));
    expect(await screen.findByText(BATCH_PURCHASE_MOVE_OFF)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Buy a new catalogue batch' })).not.toBeInTheDocument();
    unmount();

    serve({ view: expiredCatalogueView, moveEnabled: true });
    const runs = await openStamps();
    fireEvent.click(await screen.findByRole('button', { name: 'Buy a new catalogue batch' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Buy a new catalogue batch' }));
    expect(dialog.getByText(CATALOGUE_KIND_CAPTION)).toBeInTheDocument();
    expect(dialog.queryByRole('button', { name: 'Mutable' })).not.toBeInTheDocument();
    expect(dialog.queryByRole('radio', { name: 'Depth 17' })).not.toBeInTheDocument();
    expect(dialog.getByRole('radio', { name: 'Depth 18' })).toBeChecked();
    expect(dialog.getByText(new RegExp(`costs ${xbzz(THIRTY_DAYS_DEPTH_18)} plus the gas`))).toBeInTheDocument();
    fireEvent.click(dialog.getByRole('button', { name: 'Start Wizard' }));

    await waitFor(() => expect(runs.start).toHaveBeenCalledTimes(1));
    expect(startedWith(runs)).toEqual({
      choice: buyNew('catalogue', 'catalogue:bee', 18, true),
      title: 'Buy a new catalogue batch',
      needs: [],
    });
  });

  it('shows a line per stage under the row, with Restart now behind a confirm while a broadcast is live', async () => {
    const purchase = makePurchase({
      state: 'restarting',
      batchId: `0x${'12'.repeat(32)}`,
      canCheckAgain: true,
      stages: [
        { stageId: 'st-1', name: 'Main stage', apply: 'waiting_live', message: null },
        { stageId: 'st-2', name: 'Side stage', apply: 'waiting_settings', message: 'The ingest port changed.' },
        { stageId: 'st-3', name: 'Night stage', apply: 'applied', message: null },
        { stageId: 'st-4', name: 'Late stage', apply: 'failed', message: 'The uploader did not come back.' },
      ],
    });
    const fetchMock = serve({ purchases: () => [purchase] });
    await openStamps();

    const lines = within(await screen.findByRole('group', { name: 'Purchase for rung-720p' }));
    expect(within(batchRow(BATCH.expired)).getByText(PURCHASE_UNDER_WAY)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Buy a new batch for rung-720p' })).not.toBeInTheDocument();
    for (const apply of ['waiting_live', 'waiting_settings', 'applied', 'failed'] as const) {
      expect(lines.getByText(`: ${BATCH_PURCHASE_APPLY_TEXT[apply]}`)).toBeInTheDocument();
    }
    expect(lines.getByText('The ingest port changed.')).toBeInTheDocument();
    expect(lines.getByText('The uploader did not come back.')).toBeInTheDocument();
    expect(lines.getAllByRole('button', { name: 'Restart now' })).toHaveLength(1);

    fireEvent.click(lines.getByRole('button', { name: 'Restart now' }));
    const confirm = within(screen.getByRole('dialog', { name: 'Restart the uploader of Main stage now?' }));
    expect(confirm.getByText(BATCH_PURCHASE_RESTART_CONFIRM)).toBeInTheDocument();
    fireEvent.click(confirm.getByRole('button', { name: 'Restart now' }));
    await waitFor(() => expect(callsTo(fetchMock, RESTART, 'POST')).toHaveLength(1));
    expect(bodyOf(fetchMock, RESTART)).toEqual({ stageId: 'st-1' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitForPageHandedBack();

    expect(lines.getAllByRole('button', { name: 'Try again' })).toHaveLength(1);
    fireEvent.click(lines.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(callsTo(fetchMock, CHECK, 'POST')).toHaveLength(1));
  });

  it('offers Restart now for a stage the manager cannot tell about, and none for one that waits on nothing', async () => {
    serve({
      purchases: () => [
        makePurchase({
          state: 'restarting',
          stages: [
            { stageId: 'st-1', name: 'Main stage', apply: 'waiting_unknown', message: null },
            { stageId: 'st-2', name: 'Side stage', apply: 'not_following', message: null },
            { stageId: 'st-3', name: 'Night stage', apply: 'stopped', message: null },
          ],
        }),
      ],
    });
    await openStamps();
    const lines = within(await screen.findByRole('group', { name: 'Purchase for rung-720p' }));
    expect(lines.getAllByRole('button', { name: 'Restart now' })).toHaveLength(1);
    expect(lines.getByText(`: ${BATCH_PURCHASE_APPLY_TEXT.not_following}`)).toBeInTheDocument();
    expect(lines.getByText(`: ${BATCH_PURCHASE_APPLY_TEXT.stopped}`)).toBeInTheDocument();
    expect(lines.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
  });

  it("shows a catalogue purchase's move, its slots and the thumbnails it cleared", async () => {
    const move = {
      state: 'running' as const,
      slotsDone: 3,
      slotsTotal: 10,
      message: null,
      clearedThumbnails: [{ streamId: 's-9', title: 'Opening night' }],
      released: false,
    };
    serve({
      view: expiredCatalogueView,
      purchases: () => [
        makePurchase({
          purpose: 'catalogue',
          nodeId: buyView().catalogue?.nodeId ?? '',
          nodeLabel: 'catalogue-node',
          immutable: true,
          depth: 18,
          state: 'moving',
          move,
        }),
      ],
    });
    await openStamps();
    const lines = within(await screen.findByRole('group', { name: 'Purchase for catalogue-node' }));
    expect(lines.getByText(moveText(move))).toBeInTheDocument();
    expect(lines.getByRole('progressbar', { name: 'Catalogue move progress' })).toHaveAttribute('aria-valuenow', '30');
    expect(lines.getByRole('link', { name: 'Opening night' })).toHaveAttribute('href', '/streams/s-9');
  });

  it('holds Buy new while a stopped purchase waits for Check again, and offers it again once nothing is to check', async () => {
    const failed = makePurchase({ state: 'failed', error: 'The batch did not become usable in an hour.' });
    serve({ purchases: () => [{ ...failed, batchId: `0x${'12'.repeat(32)}`, canCheckAgain: true }] });
    const { unmount } = renderWithProviders(<FundingPage />);
    fireEvent.click(screen.getByRole('tab', { name: 'Stamps' }));
    expect(await screen.findByText(PURCHASE_TO_CHECK)).toBeInTheDocument();
    expect(screen.getByText('Stopped: The batch did not become usable in an hour.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Buy a new batch for rung-720p' })).not.toBeInTheDocument();
    unmount();

    serve({ purchases: () => [failed] });
    await openStamps();
    expect(await screen.findByRole('button', { name: 'Buy a new batch for rung-720p' })).toBeInTheDocument();
  });

  it('holds Buy new while the bought batch is still on its node, whatever the manager has said of it', async () => {
    const bought = makePurchase({
      state: 'failed',
      error: 'The batch did not become usable in an hour.',
      batchId: `0x${'12'.repeat(32)}`,
      canCheckAgain: true,
    });
    for (const batchState of [undefined, 'active'] as const) {
      serve({ purchases: () => [{ ...bought, ...(batchState ? { batchState } : {}) }] });
      const { unmount } = renderWithProviders(<FundingPage />);
      fireEvent.click(screen.getByRole('tab', { name: 'Stamps' }));
      expect(await screen.findByText(PURCHASE_TO_CHECK)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Buy a new batch for rung-720p' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
      expect(screen.queryByText(BOUGHT_BATCH_RAN_OUT)).not.toBeInTheDocument();
      unmount();
    }
  });

  it('offers Buy new once the bought batch has run out, keeping the line without Check again', async () => {
    const bought = makePurchase({
      state: 'failed',
      error: 'The batch did not become usable in an hour.',
      batchId: `0x${'12'.repeat(32)}`,
      canCheckAgain: true,
    });
    for (const batchState of ['expired', 'gone'] as const) {
      serve({ purchases: () => [{ ...bought, batchState }] });
      const { unmount } = renderWithProviders(<FundingPage />);
      fireEvent.click(screen.getByRole('tab', { name: 'Stamps' }));
      expect(await screen.findByRole('button', { name: 'Buy a new batch for rung-720p' })).toBeInTheDocument();
      const lines = within(screen.getByRole('group', { name: 'Purchase for rung-720p' }));
      expect(lines.getByText('Stopped: The batch did not become usable in an hour.')).toBeInTheDocument();
      expect(lines.getByText(BOUGHT_BATCH_RAN_OUT)).toBeInTheDocument();
      expect(lines.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
      expect(screen.queryByText(PURCHASE_TO_CHECK)).not.toBeInTheDocument();
      unmount();
    }
  });

  it('says the purchases could not be read while a row offers Buy new', async () => {
    serve({ purchases: () => jsonError(500, { error: 'boom', message: 'The admin did not answer.' }) });
    await openStamps();
    expect(await screen.findByText(purchasesReadFailed('The admin did not answer.'))).toBeInTheDocument();
  });

  it('reads the purchases again while one is under way, and the view once it ends', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let purchases = [makePurchase({ state: 'waiting_usable' })];
    const fetchMock = serve({ purchases: () => purchases });
    await openStamps();
    await screen.findByText(/waiting for the network/);
    const views = callsTo(fetchMock, FUNDING).length;

    purchases = [makePurchase({ state: 'done', batchId: `0x${'12'.repeat(32)}` })];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(BATCH_PURCHASE_POLL_MS);
    });
    await waitFor(() => expect(callsTo(fetchMock, FUNDING).length).toBeGreaterThan(views));
    expect(await screen.findByText('The new batch pays for uploads on every stage that takes it.')).toBeInTheDocument();
  });
});

/** The Stamps tab alone, its selection kept as the Funding page keeps it. */
function StampsAlone() {
  const [selection, setSelection] = useState<StampSelection>(FIRST_STAMP_SELECTION);
  return <StampsTab selection={selection} onSelection={setSelection} />;
}

describe("a purchase's stage lines", () => {
  const waitingBatches = {
    stageId: 'st-1',
    name: 'Main stage',
    apply: 'waiting_batches' as const,
    message: '480p has no usable batch, and the uploader starts only when every rung has one.',
  };
  const waitingDeploy = {
    stageId: 'st-4',
    name: 'Held stage',
    apply: 'waiting_deploy' as const,
    message:
      'An earlier deploy of this stage is held. Release it on the manager’s stage page; the restart follows on its own.',
  };
  const failedStage = {
    stageId: 'st-2',
    name: 'Side stage',
    apply: 'failed' as const,
    message: 'The uploader did not start. The manager’s stage page shows why.',
  };

  function draw(purchase: BatchPurchase, over: Partial<Parameters<typeof BatchPurchaseLines>[0]> = {}) {
    const calls = {
      onRestart: vi.fn(async () => undefined),
      onSkip: vi.fn(async () => undefined),
      onCheck: vi.fn(async () => undefined),
    };
    renderWithProviders(<BatchPurchaseLines purchase={purchase} {...calls} {...over} />);
    return { calls, lines: within(screen.getByRole('group', { name: 'Purchase for rung-720p' })) };
  }

  /** The line of one stage, by its name. */
  const lineOf = (lines: ReturnType<typeof within>, name: string) =>
    within(lines.getByText(name).closest('li') as HTMLElement);

  it('offers Try again and Skip restart inside the line of a stage that waits for its rungs or failed, and no second Try again', () => {
    const { lines } = draw(
      makePurchase({ state: 'restarting', canCheckAgain: true, stages: [waitingBatches, failedStage] }),
    );

    for (const stage of [waitingBatches, failedStage]) {
      const line = lineOf(lines, stage.name);
      expect(line.getByText(stage.message)).toBeInTheDocument();
      expect(line.getByRole('button', { name: 'Try again' })).toHaveClass('MuiButton-contained');
      expect(line.getByRole('button', { name: 'Skip restart' })).toHaveClass('MuiButton-outlined');
      expect(line.getByText(SKIP_RESTART_CAPTION)).toBeInTheDocument();
    }
    expect(lines.getAllByRole('button', { name: 'Try again' })).toHaveLength(2);
    expect(lines.getByText(`: ${BATCH_PURCHASE_APPLY_TEXT.waiting_batches}`)).toBeInTheDocument();
  });

  it('shows a stage that waits for a deploy with its headline and message, Try again and Skip restart, in orange', async () => {
    const live = { stageId: 'st-3', name: 'Late stage', apply: 'waiting_live' as const, message: null };
    const { calls, lines } = draw(
      makePurchase({ state: 'restarting', canCheckAgain: true, stages: [waitingDeploy, live] }),
    );

    const line = lineOf(lines, 'Held stage');
    const words = line.getByText(': Waiting for an earlier deploy.');
    expect(BATCH_PURCHASE_APPLY_TEXT.waiting_deploy).toBe('Waiting for an earlier deploy.');
    expect(line.getByText(waitingDeploy.message)).toBeInTheDocument();
    expect(line.getByText(SKIP_RESTART_CAPTION)).toBeInTheDocument();
    expect(getComputedStyle(words).color).toBe(getComputedStyle(lineOf(lines, 'Late stage').getByText(/^: /)).color);

    fireEvent.click(line.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(calls.onCheck).toHaveBeenCalledWith(PURCHASE_ID));
    fireEvent.click(line.getByRole('button', { name: 'Skip restart' }));
    await waitFor(() => expect(calls.onSkip).toHaveBeenCalledWith(PURCHASE_ID, 'st-4'));
  });

  it('skips with no confirm, and takes Try again to the purchase’s check', async () => {
    const { calls, lines } = draw(
      makePurchase({ state: 'restarting', canCheckAgain: true, stages: [waitingBatches, failedStage] }),
    );

    fireEvent.click(lineOf(lines, 'Side stage').getByRole('button', { name: 'Skip restart' }));
    await waitFor(() => expect(calls.onSkip).toHaveBeenCalledWith(PURCHASE_ID, 'st-2'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    fireEvent.click(lineOf(lines, 'Main stage').getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(calls.onCheck).toHaveBeenCalledWith(PURCHASE_ID));
  });

  it('says Try again did not go through when it fails with no sentence of its own', async () => {
    const { lines } = draw(makePurchase({ state: 'restarting', canCheckAgain: true, stages: [failedStage] }), {
      onCheck: async () => Promise.reject(new Error('')),
    });

    fireEvent.click(lines.getByRole('button', { name: 'Try again' }));

    expect(await lines.findByText('Try again did not go through.')).toBeInTheDocument();
    expect(TRY_AGAIN_FAILED).toBe('Try again did not go through.');
  });

  it('shows a skipped stage in orange with what happens to the batch, and the purchase done for the next restart', () => {
    const skipped = { stageId: 'st-1', name: 'Main stage', apply: 'skipped' as const, message: null };
    const live = { stageId: 'st-3', name: 'Late stage', apply: 'waiting_live' as const, message: null };
    const { lines } = draw(makePurchase({ state: 'done', stages: [skipped, live] }));

    const line = lineOf(lines, 'Main stage');
    const words = line.getByText(': Restart skipped.');
    expect(line.getByText(SKIPPED_CAPTION)).toBeInTheDocument();
    expect(line.queryByRole('button')).not.toBeInTheDocument();
    expect(lines.getByText(SET_FOR_NEXT_RESTART)).toBeInTheDocument();
    const orange = getComputedStyle(lineOf(lines, 'Late stage').getByText(/^: /)).color;
    expect(getComputedStyle(words).color).toBe(orange);
  });

  it('shows a stage that waits for its rungs in orange, and one whose restart failed in red', () => {
    const live = { stageId: 'st-3', name: 'Late stage', apply: 'waiting_live' as const, message: null };
    const { lines } = draw(makePurchase({ state: 'restarting', stages: [waitingBatches, failedStage, live] }));
    const colour = (name: string) => getComputedStyle(lineOf(lines, name).getByText(/^: /)).color;

    expect(colour('Main stage')).toBe(colour('Late stage'));
    expect(colour('Side stage')).not.toBe(colour('Late stage'));
  });

  it('says a stage restarts once the new batch is usable, with both buttons shown and not to be pressed', () => {
    const { lines } = draw(
      makePurchase({
        state: 'waiting_usable',
        stages: [{ stageId: 'st-1', name: 'Main stage', apply: 'pending', message: null }],
      }),
    );

    const line = lineOf(lines, 'Main stage');
    expect(line.getByText(`: ${RESTARTS_ONCE_USABLE}`)).toBeInTheDocument();
    expect(line.getByText(NOTHING_TO_SKIP_CAPTION)).toBeInTheDocument();
    expect(line.getByRole('button', { name: 'Try again' })).toBeDisabled();
    expect(line.getByRole('button', { name: 'Skip restart' })).toBeDisabled();
  });

  it('skips from the Stamps tab', async () => {
    const fetchMock = serve({
      purchases: () => [makePurchase({ state: 'restarting', canCheckAgain: true, stages: [waitingBatches] })],
    });
    await openStamps();
    const lines = within(await screen.findByRole('group', { name: 'Purchase for rung-720p' }));

    fireEvent.click(lines.getByRole('button', { name: 'Skip restart' }));

    await waitFor(() => expect(callsTo(fetchMock, SKIP, 'POST')).toHaveLength(1));
    expect(bodyOf(fetchMock, SKIP)).toEqual({ stageId: 'st-1' });
  });

  it('skips from a funding run’s record', async () => {
    const fetchMock = serve();
    renderWithRuns(
      <RunRecord
        record={{
          kind: 'batch_purchase',
          purchase: makePurchase({ state: 'restarting', canCheckAgain: true, stages: [waitingBatches] }),
        }}
      />,
      fakeFundingRuns(),
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Skip restart' }));

    await waitFor(() => expect(callsTo(fetchMock, SKIP, 'POST')).toHaveLength(1));
    expect(bodyOf(fetchMock, SKIP)).toEqual({ stageId: 'st-1' });
  });
});

describe('Start Wizard, in Buy new', () => {
  /** Buy new's dialog for rung-720p, on the Stamps tab alone, under the funding runs `runs`. */
  async function openBuyNew(runs: FakeFundingRuns = fakeFundingRuns()) {
    renderWithRuns(<StampsAlone />, runs);
    fireEvent.click(await screen.findByRole('button', { name: 'Buy a new batch for rung-720p' }));
    return { runs, dialog: within(screen.getByRole('dialog')) };
  }

  it('starts a run with what the node needs while the wallet is all that keeps the batch from being bought', async () => {
    serve();
    const { runs, dialog } = await openBuyNew();
    // Depth 22 for 30 days is 5.218 xBZZ, more than the 5 the wallet holds.
    fireEvent.click(dialog.getByRole('radio', { name: 'Depth 22' }));
    fireEvent.click(dialog.getByRole('button', { name: 'Start Wizard' }));

    await waitFor(() => expect(runs.start).toHaveBeenCalledTimes(1));
    expect(startedWith(runs)).toEqual({
      choice: buyNew('rung', 'stage-1:720p', 22, false),
      title: 'Buy a new batch for rung-720p',
      // The batch's cost plus 10% of it, less the 5 xBZZ the wallet holds, rounded up.
      needs: [{ nodeId: 'stage-1:720p', fundPlur: xbzzPlur('0.741'), noGas: false }],
    });
    // The run's wizard buys it, so Buy new's own dialog closes.
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('keeps Start Wizard off for any other problem, the wallet short as well', async () => {
    serve();
    const { runs, dialog } = await openBuyNew();
    fireEvent.click(dialog.getByRole('radio', { name: 'Depth 22' }));
    fireEvent.change(dialog.getByRole('textbox', { name: 'Days' }), { target: { value: '1' } });

    expect(dialog.getByText(BUY_DAYS_PROBLEM)).toBeInTheDocument();
    expect(dialog.getByRole('button', { name: 'Start Wizard' })).toBeDisabled();
    fireEvent.click(dialog.getByRole('button', { name: 'Start Wizard' }));
    expect(runs.start).not.toHaveBeenCalled();
  });

  it('opens the open run that buys for the row in place of a new one, and closes the dialog', async () => {
    serve();
    const holder = makeRun({
      title: 'Buy a new batch for rung-720p',
      choice: buyNew('rung', 'stage-1:720p', 20, false),
    });
    const { runs, dialog } = await openBuyNew(fakeFundingRuns({ runs: [holder] }));
    fireEvent.click(dialog.getByRole('button', { name: 'Start Wizard' }));

    await waitFor(() => expect(runs.openRun).toHaveBeenCalledWith(OPEN_RUN_ID));
    expect(runs.start).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it("says the API's sentence in the dialog when all five runs are in use, and stays open on the choice", async () => {
    serve();
    const { runs, dialog } = await openBuyNew();
    runs.start.mockRejectedValueOnce(new Error(FUNDING_RUNS_FULL));
    fireEvent.click(dialog.getByRole('radio', { name: 'Depth 22' }));
    fireEvent.click(dialog.getByRole('button', { name: 'Start Wizard' }));

    expect(await dialog.findByText(FUNDING_RUNS_FULL)).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Buy a new batch for rung-720p' })).toBeInTheDocument();
    expect(dialog.getByRole('radio', { name: 'Depth 22' })).toBeChecked();
    await waitFor(() => expect(dialog.getByRole('button', { name: 'Start Wizard' })).toBeEnabled());
  });
});
