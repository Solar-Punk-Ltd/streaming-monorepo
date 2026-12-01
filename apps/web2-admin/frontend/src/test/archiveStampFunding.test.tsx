import { useState } from 'react';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ArchiveStampPurchase, ArchiveStampsResponse } from '@streaming-monorepo/web2-admin-common';

import { PURCHASE_POLL_MS } from '../components/funding/ArchiveStamps';
import { FIRST_STAMP_SELECTION, type StampSelection } from '../components/funding/stamps';
import { StampsTab } from '../components/funding/StampsTab';
import type { FundingWizardRequest } from '../components/funding/wizard';
import { PURCHASE_DONE } from '../components/funding/WizardRuns';
import { FundingPage } from '../pages/FundingPage';
import { makeArchivePurchase, makeArchiveStamps, makeStampView, THIRTY_DAYS_DEPTH_20, xbzz } from './fundingFixtures';
import { jsonOk, mockFetch, renderWithProviders, waitForPageHandedBack } from './helpers';
import { drawRun } from './wizardRun';

const FUNDING = '/api/funding';
const ARCHIVE_STAMPS = '/api/archive/stamps';
const PURCHASES = '/api/archive/stamp-purchases';

/** What 30 days cost an archive stamp of depth 22 at the fixtures' price: four times depth 20, 5.218 xBZZ. */
const THIRTY_DAYS_DEPTH_22 = (BigInt(THIRTY_DAYS_DEPTH_20) * 4n).toString();

/** The catalogue node's wallet, as the admin's terms carry it, with `plur` of xBZZ. */
function withWallet(plur: string, over: Partial<ArchiveStampsResponse> = {}): ArchiveStampsResponse {
  const base = makeArchiveStamps();
  return { ...base, buy: base.buy && { ...base.buy, walletXbzzPlur: plur }, ...over };
}

/** The Stamps view, and the archive stamps with the catalogue node's 5 xBZZ: short of a depth 22 stamp. */
function serve({
  stamps = () => makeArchiveStamps(),
  bought = makeArchivePurchase({ depth: 22, label: null, costPlur: THIRTY_DAYS_DEPTH_22 }),
}: { stamps?: () => ArchiveStampsResponse; bought?: ArchiveStampPurchase } = {}) {
  return mockFetch([
    { path: FUNDING, respond: () => jsonOk(makeStampView()) },
    { path: ARCHIVE_STAMPS, respond: () => jsonOk(stamps()) },
    { path: PURCHASES, method: 'POST', respond: () => jsonOk(bought, 202) },
  ]);
}

const postsTo = (fetchMock: ReturnType<typeof mockFetch>, path: string) =>
  fetchMock.mock.calls.filter(([url, init]) => String(url) === path && init?.method === 'POST');

/** The Stamps tab alone, its selection kept as the Funding page keeps it, and what it asks of the wizard spied on. */
function StampsAlone({ onWizard }: { onWizard: (request: FundingWizardRequest) => void }) {
  const [selection, setSelection] = useState<StampSelection>(FIRST_STAMP_SELECTION);
  return <StampsTab selection={selection} onSelection={setSelection} onFund={() => undefined} onWizard={onWizard} />;
}

/** Opens "Buy archive stamp" and picks depth 22, which the catalogue node's 5 xBZZ do not pay for. */
async function pickDepth22() {
  fireEvent.click(await screen.findByRole('button', { name: 'Buy archive stamp' }));
  const dialog = within(await screen.findByRole('dialog', { name: 'Buy an archive stamp' }));
  fireEvent.click(dialog.getByRole('radio', { name: 'Depth 22' }));
  return dialog;
}

/** The wizard's request from Next in the archive stamp's dialog, on the Stamps tab alone. */
async function wizardRequest() {
  const onWizard = vi.fn<(request: FundingWizardRequest) => void>();
  renderWithProviders(<StampsAlone onWizard={onWizard} />);
  const dialog = await pickDepth22();
  fireEvent.click(dialog.getByRole('button', { name: 'Next: 5.218 xBZZ' }));
  expect(onWizard).toHaveBeenCalledTimes(1);
  return onWizard.mock.calls[0]![0];
}

afterEach(() => {
  vi.useRealTimers();
});

describe('buying an archive stamp the catalogue node cannot pay for yet', () => {
  it('says the shortfall in xBZZ, and Fund it opens the Balance tab with the cost plus the margin', async () => {
    serve();
    renderWithProviders(<FundingPage />);
    fireEvent.click(screen.getByRole('tab', { name: 'Stamps' }));
    const dialog = await pickDepth22();

    expect(
      dialog.getByText(
        "The catalogue node's wallet is 0.219 xBZZ short of the stamp's cost. Send it xBZZ on the Balance tab.",
      ),
    ).toBeInTheDocument();
    // The wallet is all that keeps it from being bought: Next stays on.
    expect(dialog.getByRole('button', { name: 'Next: 5.218 xBZZ' })).toBeEnabled();

    fireEvent.click(dialog.getByRole('button', { name: 'Fund it' }));
    expect(await screen.findByRole('tab', { name: 'Balance', selected: true })).toBeInTheDocument();
    // The stamp's cost plus 10% of it, less the 5 xBZZ the wallet holds, rounded up, with the line that says so.
    expect(await screen.findByRole('textbox', { name: 'xBZZ to send to catalogue-node' })).toHaveValue('0.741');
    expect(
      screen.getByText('The xBZZ filled in for catalogue-node includes a 10% margin for price moves.'),
    ).toBeInTheDocument();
  });

  it('opens the funding wizard from Next with what the catalogue node needs, and closes its own dialog', async () => {
    serve();
    const request = await wizardRequest();

    expect(request.action).toBe('Buy');
    expect([...request.needs]).toEqual([['catalogue:bee', { fundPlur: xbzz('0.741'), noGas: false }]]);
    await waitForPageHandedBack();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('buys the stamp in the wizard once the node holds it: the confirm priced afresh, the purchase, done', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let stamps = makeArchiveStamps();
    const bought = makeArchivePurchase({ depth: 22, label: null, costPlur: THIRTY_DAYS_DEPTH_22 });
    const fetchMock = serve({ stamps: () => stamps, bought });
    const request = await wizardRequest();

    // The catalogue node now holds what the stamp needs; the wizard prices it afresh.
    stamps = withWallet(xbzz('100'));
    cleanup();
    const run = drawRun(request);

    expect(await run.findByRole('heading', { name: 'Buy this archive stamp?' })).toBeInTheDocument();
    expect(run.getByText(/A stamp of depth 22, holding/)).toBeInTheDocument();
    stamps = withWallet(xbzz('94.782'), { purchases: [bought] });
    fireEvent.click(run.getByRole('button', { name: 'Buy for 5.218 xBZZ' }));

    expect(await run.findByText('Being bought: depth 22, 5.218 xBZZ.')).toBeInTheDocument();
    expect(run.getByText('The catalogue node pays once its transaction is mined.')).toBeInTheDocument();
    expect(JSON.parse(String(postsTo(fetchMock, PURCHASES)[0]?.[1]?.body))).toEqual({
      depth: 22,
      days: 30,
      label: null,
      costPlur: THIRTY_DAYS_DEPTH_22,
    });
    expect(run.queryByText(PURCHASE_DONE)).not.toBeInTheDocument();

    stamps = withWallet(xbzz('94.782'), {
      purchases: [{ ...bought, state: 'waiting_usable', batchId: '12'.repeat(32) }],
    });
    await act(() => vi.advanceTimersByTimeAsync(PURCHASE_POLL_MS));
    expect(await run.findByText('Bought, waiting to be usable: depth 22, 5.218 xBZZ.')).toBeInTheDocument();
    expect(
      run.getByText(
        'The catalogue node can stamp with it once the network has seen the purchase, usually in a few minutes.',
      ),
    ).toBeInTheDocument();
    expect(run.queryByText(PURCHASE_DONE)).not.toBeInTheDocument();

    stamps = withWallet(xbzz('94.782'), { purchases: [{ ...bought, state: 'usable', batchId: '12'.repeat(32) }] });
    await act(() => vi.advanceTimersByTimeAsync(PURCHASE_POLL_MS));
    expect(await run.findByText(PURCHASE_DONE)).toBeInTheDocument();
    expect(run.getByText('Bought and usable: depth 22, 5.218 xBZZ.')).toBeInTheDocument();
    expect(run.queryByText(/once the network has seen the purchase/)).not.toBeInTheDocument();
    expect(run.onStep.mock.calls.map(([step]) => step)).toEqual(['progress', 'done']);
    expect(run.onShort).not.toHaveBeenCalled();
  });

  it('goes back to Send with what the stamp needs at the fresh price when the node is short again', async () => {
    const fetchMock = serve();
    const request = await wizardRequest();

    cleanup();
    const run = drawRun(request);
    await waitFor(() => expect(run.onShort).toHaveBeenCalledTimes(1));
    expect([...run.onShort.mock.calls[0]![0]]).toEqual([['catalogue:bee', { fundPlur: xbzz('0.741'), noGas: false }]]);
    expect(run.queryByRole('button', { name: /^Buy for/ })).not.toBeInTheDocument();
    expect(postsTo(fetchMock, PURCHASES)).toHaveLength(0);
  });

  it('keeps Next off for any other problem, the wallet short as well', async () => {
    serve();
    const onWizard = vi.fn<(request: FundingWizardRequest) => void>();
    renderWithProviders(<StampsAlone onWizard={onWizard} />);
    const dialog = await pickDepth22();
    fireEvent.change(dialog.getByRole('textbox', { name: 'Days' }), { target: { value: '1' } });

    expect(dialog.getByText('The days are a whole number, 2 or more.')).toBeInTheDocument();
    expect(dialog.getByRole('button', { name: /^Next/ })).toBeDisabled();
    expect(onWizard).not.toHaveBeenCalled();
  });
});
