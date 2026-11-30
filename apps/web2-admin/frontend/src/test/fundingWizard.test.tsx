/**
 * The funding wizard: what each short node needs and whether the brand wallet holds it, the send through the Balance
 * tab's own dialog, the wait for its transfers and for the nodes to hold what was sent, the operation asked for once
 * they do, and closing and opening it again. Over a fetch that answers the funding view and the transfers.
 */
import { useState } from 'react';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FundingTransferItem } from '@streaming-monorepo/web2-admin-common';

import { checkSend, fundAll, type FundNeed } from '../components/funding/balance';
import {
  ARRIVAL_POLL_MS,
  ARRIVAL_SLOW_MS,
  EARLIER_SEND,
  FundingWizard,
  SLOW_ARRIVAL,
  WIZARD_STEPS,
} from '../components/funding/FundingWizard';
import { TRANSFER_POLL_MS } from '../components/funding/TransferProgress';
import type { FundingWizardRequest } from '../components/funding/wizard';
import { arrivalOf, walletShortfall, wizardTargets } from '../components/funding/wizardPlan';
import { makeItem, makeNode, makeView, WALLET, xbzz } from './fundingFixtures';
import { jsonOk, mockFetch, renderWithProviders } from './helpers';

const FUNDING = '/api/funding';
const TRANSFERS = '/api/funding/transfers';
const BULK = '3c2b1a09-8f7e-4d6c-9b5a-4e3d2c1b0a9f';
const TX_HASH = `0x${'ab'.repeat(32)}`;
const ACTION = 'Top up 2 batches';

type View = ReturnType<typeof makeView>;

/** The stage's uploader short of 2.2 xBZZ, and the catalogue node with no xDAI. */
const NEEDS: ReadonlyMap<string, FundNeed> = new Map([
  ['stage-1:bee', { fundPlur: xbzz('2.2'), noGas: false }],
  ['catalogue:bee', { fundPlur: null, noGas: true }],
]);

/** The view with the uploader holding `uploaderXbzz` and the catalogue node `catalogueXdai`. */
function viewWith(uploaderXbzz: string, catalogueXdai: string, over: Partial<View> = {}): View {
  const base = makeView();
  return makeView({
    stages: [{ ...base.stages[0]!, nodes: [makeNode({ xbzzPlur: uploaderXbzz })] }, base.stages[1]!],
    catalogue: { ...base.catalogue!, xdaiWei: catalogueXdai },
    ...over,
  });
}

/** Before the send: the uploader holds 0.5 xBZZ, and the catalogue node no xDAI. */
const BEFORE = () => viewWith(xbzz('0.5'), '0');
/** Once it arrived: 0.5 + 2.2 xBZZ, and 0.01 xDAI. */
const ARRIVED = () => viewWith(xbzz('2.7'), '10000000000000000');

/** The two transfers of the wizard's send, as the API answers them, settled or not. */
function sentItems(settled: boolean): FundingTransferItem[] {
  const state = settled ? 'confirmed' : 'submitted';
  const extra = settled ? { txHash: TX_HASH, blockNumber: 1 } : {};
  return [
    makeItem({ requestId: 'r-1', nodeId: 'catalogue:bee', kind: 'xdai', amount: '10000000000000000', state, settled }),
    makeItem({ requestId: 'r-2', nodeId: 'stage-1:bee', kind: 'xbzz', amount: xbzz('2.2'), state, settled }),
  ].map((item) => ({ ...item, ...extra }));
}

/** The funding view from a getter, the send, and its transfers from another getter. */
function serve(view: () => View, transfers: () => FundingTransferItem[] = () => sentItems(true)) {
  return mockFetch([
    { path: FUNDING, respond: () => jsonOk(view()) },
    { path: TRANSFERS, method: 'POST', respond: () => jsonOk({ bulkId: BULK, items: sentItems(false) }, 202) },
    { path: TRANSFERS, respond: () => jsonOk({ items: transfers() }) },
  ]);
}

function request(over: Partial<FundingWizardRequest> = {}): FundingWizardRequest {
  return { action: ACTION, needs: NEEDS, proceed: vi.fn(), ...over };
}

const posts = (fetchMock: ReturnType<typeof mockFetch>) =>
  fetchMock.mock.calls.filter(([url, init]) => String(url) === TRANSFERS && init?.method === 'POST');

/** The rows of the table of what the nodes need, each as its text. */
async function needRows() {
  const table = within(await screen.findByRole('table', { name: 'What the nodes need' }));
  return table
    .getAllByRole('row')
    .slice(1)
    .map((row) => row.textContent);
}

/** The wizard's dialog. */
async function wizard() {
  return within(await screen.findByRole('dialog', { name: `Fund the nodes for “${ACTION}”` }));
}

/** Sends through the Balance tab's dialog with the operator's password. */
async function send() {
  fireEvent.click(await (await wizard()).findByRole('button', { name: 'Send' }));
  const name = 'Send 2 transfers from the brand wallet?';
  const sendDialog = within(await screen.findByRole('dialog', { name }));
  fireEvent.change(sendDialog.getByLabelText('Your password'), { target: { value: 'operator-password' } });
  fireEvent.click(sendDialog.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name })).not.toBeInTheDocument());
}

afterEach(() => {
  vi.useRealTimers();
});

describe('the funding wizard', () => {
  it("lists what each short node needs, what it comes to, and the wizard's steps", async () => {
    serve(BEFORE);
    renderWithProviders(<FundingWizard request={request()} onClose={vi.fn()} />);

    expect(await needRows()).toEqual(['stage-1-uploader2.2 xBZZ—', 'catalogue-node—0.01 xDAI']);
    const dialog = await wizard();
    expect(dialog.getByText('In all: 2.2 xBZZ and 0.01 xDAI, from the brand wallet.')).toBeInTheDocument();
    for (const step of WIZARD_STEPS) {
      expect(dialog.getByText(step, { selector: '.MuiStepLabel-label' })).toBeInTheDocument();
    }
    expect(dialog.getByRole('button', { name: 'Send' })).toBeEnabled();
  });

  it('stops while the brand wallet is short, says by how much, and goes on once a check finds it funded', async () => {
    let view = viewWith(xbzz('0.5'), '0', {
      wallet: { address: WALLET, xdaiWei: '1500000000000000000', xbzzPlur: xbzz('1') },
    });
    serve(() => view);
    renderWithProviders(<FundingWizard request={request()} onClose={vi.fn()} />);
    const dialog = await wizard();

    expect(
      await dialog.findByText(
        `The brand wallet holds 1 xBZZ, 1.2 xBZZ short of the 2.2 xBZZ to send. Send xBZZ to the brand wallet, ${WALLET}, then check again.`,
      ),
    ).toBeInTheDocument();
    expect(dialog.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument();

    view = BEFORE();
    fireEvent.click(dialog.getByRole('button', { name: 'Check again' }));
    expect(await dialog.findByRole('button', { name: 'Send' })).toBeEnabled();
    expect(dialog.queryByText(/short of the/)).not.toBeInTheDocument();
  });

  it('stops on a node whose address is not confirmed', async () => {
    serve(BEFORE);
    const needs = new Map([['stage-2:360p', { fundPlur: xbzz('1'), noGas: false }]]);
    renderWithProviders(<FundingWizard request={request({ needs })} onClose={vi.fn()} />);
    const dialog = await wizard();

    expect(await dialog.findByText('Confirm the address of pool-360p before sending to it.')).toBeInTheDocument();
    expect(dialog.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument();
  });

  it("sends what the nodes need through the Balance tab's send, and follows its transfers", async () => {
    const fetchMock = serve(BEFORE, () => sentItems(false));
    renderWithProviders(<FundingWizard request={request()} onClose={vi.fn()} />);
    await send();

    expect(posts(fetchMock)).toHaveLength(1);
    expect(JSON.parse(String(posts(fetchMock)[0]![1]?.body))).toEqual({
      password: 'operator-password',
      items: [
        { nodeId: 'catalogue:bee', kind: 'xdai', amount: '10000000000000000' },
        { nodeId: 'stage-1:bee', kind: 'xbzz', amount: xbzz('2.2') },
      ],
    });
    expect(await screen.findByRole('table', { name: 'Transfers sent' })).toBeInTheDocument();
  });

  it('waits for the transfers, then for the nodes to hold what was sent, then asks for the operation', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let view = BEFORE();
    let settled = false;
    serve(
      () => view,
      () => sentItems(settled),
    );
    const order: string[] = [];
    const proceed = vi.fn(() => order.push('proceed'));
    const onClose = vi.fn(() => order.push('close'));
    renderWithProviders(<FundingWizard request={request({ proceed })} onClose={onClose} />);
    await send();

    settled = true;
    await act(() => vi.advanceTimersByTimeAsync(TRANSFER_POLL_MS));
    expect(await screen.findByText(/The transfers have settled\./)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: ACTION })).not.toBeInTheDocument();

    await act(() => vi.advanceTimersByTimeAsync(ARRIVAL_POLL_MS));
    expect(screen.queryByRole('button', { name: ACTION })).not.toBeInTheDocument();

    view = ARRIVED();
    await act(() => vi.advanceTimersByTimeAsync(ARRIVAL_POLL_MS));
    fireEvent.click(await screen.findByRole('button', { name: ACTION }));
    expect(proceed).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['close', 'proceed']);
  });

  it('says so when the nodes take long to hold it, and offers to send only what is still missing', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let view = BEFORE();
    serve(() => view);
    renderWithProviders(<FundingWizard request={request()} onClose={vi.fn()} />);
    await send();
    await act(() => vi.advanceTimersByTimeAsync(TRANSFER_POLL_MS));
    await screen.findByText(/The transfers have settled\./);

    view = viewWith(xbzz('1.5'), '10000000000000000');
    await act(() => vi.advanceTimersByTimeAsync(ARRIVAL_SLOW_MS));
    expect(await screen.findByText(SLOW_ARRIVAL)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Send what is still missing' }));

    expect(await needRows()).toEqual(['stage-1-uploader1.2 xBZZ—']);
  });

  it('opens on a send still on its way and follows it rather than sending again', async () => {
    const fetchMock = serve(
      () => viewWith(xbzz('0.5'), '0', { openBulkId: BULK }),
      () => sentItems(false),
    );
    renderWithProviders(<FundingWizard request={request()} onClose={vi.fn()} />);
    const dialog = await wizard();

    expect(await dialog.findByText(EARLIER_SEND)).toBeInTheDocument();
    expect(await screen.findByRole('table', { name: 'Transfers sent' })).toBeInTheDocument();
    expect(dialog.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument();
    expect(posts(fetchMock)).toHaveLength(0);
  });

  it('closes midway without stopping the send, and opens again on what is still running', async () => {
    const fetchMock = serve(BEFORE, () => sentItems(false));
    const onClose = vi.fn();
    const { unmount } = renderWithProviders(<FundingWizard request={request()} onClose={onClose} />);
    await send();
    await screen.findByRole('table', { name: 'Transfers sent' });

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    unmount();
    // Besides reads, only the send itself was asked for: nothing undoes or holds back the send.
    const writes = fetchMock.mock.calls
      .filter(([, init]) => (init?.method ?? 'GET') !== 'GET')
      .map(([url, init]) => `${init?.method} ${String(url)}`);
    expect(writes).toEqual([`POST ${TRANSFERS}`]);

    serve(
      () => viewWith(xbzz('0.5'), '0', { openBulkId: BULK }),
      () => sentItems(false),
    );
    renderWithProviders(<FundingWizard request={request()} onClose={vi.fn()} />);
    expect(await screen.findByText(EARLIER_SEND)).toBeInTheDocument();
  });

  it('opens again with just the difference when the operation finds a node short again', async () => {
    const difference = new Map([['stage-1:bee', { fundPlur: xbzz('0.1'), noGas: false }]]);
    /** The page's part: the wizard drawn from the request it holds, which `proceed` replaces with the difference. */
    function Page() {
      const [current, setCurrent] = useState<FundingWizardRequest | null>(null);
      const again = request({ needs: difference });
      return current === null ? (
        <button
          type="button"
          onClick={() => setCurrent(request({ needs: new Map(), proceed: () => setCurrent(again) }))}
        >
          open
        </button>
      ) : (
        <FundingWizard request={current} onClose={() => setCurrent(null)} />
      );
    }
    serve(ARRIVED);
    renderWithProviders(<Page />);
    fireEvent.click(screen.getByRole('button', { name: 'open' }));
    fireEvent.click(await screen.findByRole('button', { name: ACTION }));

    expect(await needRows()).toEqual(['stage-1-uploader0.1 xBZZ—']);
  });
});

describe("the wizard's plan", () => {
  it('counts each target from the first reading, and what is still missing from a later one, rounded up', () => {
    const targets = wizardTargets(BEFORE(), NEEDS);
    expect(targets.get('stage-1:bee')).toEqual({ xbzzPlur: xbzz('2.7'), gas: false });
    expect(targets.get('catalogue:bee')).toEqual({ xbzzPlur: null, gas: true });

    expect(arrivalOf(ARRIVED(), targets)).toEqual({ missing: new Map(), unread: false });
    const partly = arrivalOf(viewWith((BigInt(xbzz('1.5')) + 1n).toString(), '0'), targets);
    expect(partly.missing).toEqual(
      new Map([
        ['stage-1:bee', { fundPlur: xbzz('1.2'), noGas: false }],
        ['catalogue:bee', { fundPlur: null, noGas: true }],
      ]),
    );
  });

  it('cannot tell a node arrived while its balance could not be read', () => {
    const targets = wizardTargets(BEFORE(), NEEDS);
    const unread = ARRIVED();
    unread.stages[0]!.nodes[0] = { ...unread.stages[0]!.nodes[0]!, xbzzPlur: null };
    expect(arrivalOf(unread, targets).unread).toBe(true);
  });

  it('names what the brand wallet lacks, by kind, only where it is short', () => {
    const view = viewWith(xbzz('0.5'), '0', { wallet: { address: WALLET, xdaiWei: '0', xbzzPlur: xbzz('2.2') } });
    expect(walletShortfall(checkSend(view, fundAll({}, NEEDS)), view.wallet)).toEqual({ xdai: '10000000000000000' });
  });
});
