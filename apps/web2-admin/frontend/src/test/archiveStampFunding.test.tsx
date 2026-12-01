import { useState } from 'react';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FUNDING_RUNS_FULL, type ArchiveStampsResponse } from '@streaming-monorepo/web2-admin-common';

import { FIRST_STAMP_SELECTION, type StampSelection } from '../components/funding/stamps';
import { StampsTab } from '../components/funding/StampsTab';
import { FundingPage } from '../pages/FundingPage';
import { makeArchiveStamps, makeStampView, xbzz } from './fundingFixtures';
import { fakeFundingRuns, makeRun, renderWithRuns, startedWith, type FakeFundingRuns } from './fundingRunsFake';
import { jsonOk, mockFetch, waitForPageHandedBack } from './helpers';

const FUNDING = '/api/funding';
const ARCHIVE_STAMPS = '/api/archive/stamps';
const PURCHASES = '/api/archive/stamp-purchases';

/** The catalogue node's wallet, as the admin's terms carry it, with `plur` of xBZZ. */
function withWallet(plur: string, over: Partial<ArchiveStampsResponse> = {}): ArchiveStampsResponse {
  const base = makeArchiveStamps();
  return { ...base, buy: base.buy && { ...base.buy, walletXbzzPlur: plur }, ...over };
}

/**
 * The Stamps view, and the archive stamps with the catalogue node's 5 xBZZ: short of a depth 22 stamp. A purchase is
 * answered too, which the dialog never asks for: the run's wizard buys the stamp.
 */
function serve({ stamps = () => makeArchiveStamps() }: { stamps?: () => ArchiveStampsResponse } = {}) {
  return mockFetch([
    { path: FUNDING, respond: () => jsonOk(makeStampView()) },
    { path: ARCHIVE_STAMPS, respond: () => jsonOk(stamps()) },
    { path: PURCHASES, method: 'POST', respond: () => jsonOk({}, 202) },
  ]);
}

const postsTo = (fetchMock: ReturnType<typeof mockFetch>, path: string) =>
  fetchMock.mock.calls.filter(([url, init]) => String(url) === path && init?.method === 'POST');

/** The Stamps tab alone, its selection kept as the Funding page keeps it. */
function StampsAlone() {
  const [selection, setSelection] = useState<StampSelection>(FIRST_STAMP_SELECTION);
  return <StampsTab selection={selection} onSelection={setSelection} />;
}

/** Opens "Buy archive stamp" and picks depth 22, which the catalogue node's 5 xBZZ do not pay for. */
async function pickDepth22() {
  fireEvent.click(await screen.findByRole('button', { name: 'Buy archive stamp' }));
  const dialog = within(await screen.findByRole('dialog', { name: 'Buy an archive stamp' }));
  fireEvent.click(dialog.getByRole('radio', { name: 'Depth 22' }));
  return dialog;
}

/** Start Wizard in the archive stamp's dialog on the Stamps tab alone, at depth 22; answers what the run started with. */
async function startDepth22(runs: FakeFundingRuns) {
  renderWithRuns(<StampsAlone />, runs);
  const dialog = await pickDepth22();
  fireEvent.click(dialog.getByRole('button', { name: 'Start Wizard' }));
  await waitFor(() => expect(runs.start).toHaveBeenCalledTimes(1));
  return startedWith(runs);
}

/** The stamp of depth 22 for 30 days with no label, as an archive stamp's run takes it. */
const DEPTH_22 = { kind: 'archive_stamp', depth: 22, days: 30, label: null } as const;

afterEach(() => {
  vi.useRealTimers();
});

describe('buying an archive stamp the catalogue node cannot pay for yet', () => {
  it('says the shortfall in xBZZ, and Start Wizard takes the place of Next and of Fund it', async () => {
    serve();
    renderWithRuns(<FundingPage />, fakeFundingRuns());
    fireEvent.click(screen.getByRole('tab', { name: 'Stamps' }));
    const dialog = await pickDepth22();

    expect(
      dialog.getByText(
        "The catalogue node's wallet is 0.219 xBZZ short of the stamp's cost. Send it xBZZ on the Balance tab.",
      ),
    ).toBeInTheDocument();
    // The wallet is all that keeps it from being bought: the button stays on, and starts a funding run.
    expect(dialog.getByRole('button', { name: 'Start Wizard' })).toBeEnabled();
    expect(dialog.queryByRole('button', { name: /^Next/ })).not.toBeInTheDocument();
    expect(dialog.queryByRole('button', { name: 'Fund it' })).not.toBeInTheDocument();
    expect(dialog.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
  });

  it('starts a run from Start Wizard with what the catalogue node needs, and closes its own dialog', async () => {
    const fetchMock = serve();
    const request = await startDepth22(fakeFundingRuns());

    expect(request).toEqual({
      choice: DEPTH_22,
      title: 'Buy an archive stamp',
      // The stamp's cost plus 10% of it, less the 5 xBZZ the catalogue node holds, rounded up.
      needs: [{ nodeId: 'catalogue:bee', fundPlur: xbzz('0.741'), noGas: false }],
    });
    await waitForPageHandedBack();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(postsTo(fetchMock, PURCHASES)).toHaveLength(0);
  });

  it('keeps Start Wizard off for any other problem, the wallet short as well', async () => {
    serve();
    const runs = fakeFundingRuns();
    renderWithRuns(<StampsAlone />, runs);
    const dialog = await pickDepth22();
    fireEvent.change(dialog.getByRole('textbox', { name: 'Days' }), { target: { value: '1' } });

    expect(dialog.getByText('The days are a whole number, 2 or more.')).toBeInTheDocument();
    expect(dialog.getByRole('button', { name: 'Start Wizard' })).toBeDisabled();
    fireEvent.click(dialog.getByRole('button', { name: 'Start Wizard' }));
    expect(runs.start).not.toHaveBeenCalled();
  });
});

describe('buying an archive stamp the catalogue node can pay for', () => {
  it('starts a run with nothing to fund, and buys nothing from the dialog', async () => {
    const fetchMock = serve({ stamps: () => withWallet(xbzz('100')) });
    const request = await startDepth22(fakeFundingRuns());

    expect(request).toEqual({ choice: DEPTH_22, title: 'Buy an archive stamp', needs: [] });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(postsTo(fetchMock, PURCHASES)).toHaveLength(0);
  });

  it('starts a run beside an open run of another archive stamp, since such a run holds nothing', async () => {
    serve({ stamps: () => withWallet(xbzz('100')) });
    const runs = fakeFundingRuns({ runs: [makeRun({ title: 'Buy an archive stamp', choice: DEPTH_22 })] });

    expect((await startDepth22(runs))?.choice).toEqual(DEPTH_22);
    expect(runs.openRun).not.toHaveBeenCalled();
  });

  it("says the API's sentence in the dialog when all five runs are in use, and stays open on the choice", async () => {
    serve({ stamps: () => withWallet(xbzz('100')) });
    const runs = fakeFundingRuns();
    runs.start.mockRejectedValueOnce(new Error(FUNDING_RUNS_FULL));
    renderWithRuns(<StampsAlone />, runs);
    const dialog = await pickDepth22();
    fireEvent.click(dialog.getByRole('button', { name: 'Start Wizard' }));

    expect(await dialog.findByText(FUNDING_RUNS_FULL)).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Buy an archive stamp' })).toBeInTheDocument();
    expect(dialog.getByRole('radio', { name: 'Depth 22' })).toBeChecked();
    await waitFor(() => expect(dialog.getByRole('button', { name: 'Start Wizard' })).toBeEnabled());
  });
});
