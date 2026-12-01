/**
 * The funding wizard: what each short node needs and whether the brand wallet holds it, the send through the Balance
 * tab's own dialog, the wait for its transfers and for the nodes to hold what was sent, the operation asked for once
 * they do, and closing and opening it again. Over a fetch that answers the funding view and the transfers.
 */
import { useState } from 'react';
import { Button, Stack, Typography } from '@mui/material';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FundingTransferItem } from '@streaming-monorepo/web2-admin-common';

import { checkSend, fundAll, type FundNeed } from '../components/funding/balance';
import {
  ARRIVAL_POLL_MS,
  ARRIVAL_SLOW_MS,
  EARLIER_SEND,
  FundingWizard,
  NOT_NEEDED,
  RUN_FRESH,
  RUN_SLOW_MS,
  running,
  SENDING,
  SLOW_ARRIVAL,
  TAKING_LONG,
  WIZARD_STEPS,
  wizardTitle,
} from '../components/funding/FundingWizard';
import { TRANSFER_POLL_MS } from '../components/funding/TransferProgress';
import type { FundingWizardRequest, WizardRunProps } from '../components/funding/wizard';
import { arrivalOf, walletShortfall, wizardTargets } from '../components/funding/wizardPlan';
import { makeItem, makeNode, makeView, WALLET, xbzz } from './fundingFixtures';
import { clickBesideModal, jsonOk, mockFetch, renderWithProviders, waitForPageHandedBack } from './helpers';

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

/** The step the wizard's stepper marks as the one under way. */
const activeStepLabel = () => document.querySelector('.MuiStepLabel-label.Mui-active')?.textContent ?? null;

/** The steps the wizard's stepper marks as done. */
const completedStepLabels = () =>
  [...document.querySelectorAll('.MuiStepLabel-label.Mui-completed')].map((label) => label.textContent);

/** What the operation in the wizard finds short again: the uploader lacks 0.1 xBZZ at the price it read. */
const DIFFERENCE: ReadonlyMap<string, FundNeed> = new Map([['stage-1:bee', { fundPlur: xbzz('0.1'), noGas: false }]]);

/**
 * An operation as the wizard draws it once the nodes hold what they need: its confirm step, and buttons that stand for
 * asking for it, its coming to its end, and its finding a node short again at the fresh price.
 */
function FakeOperation({ onShort, onStep }: WizardRunProps) {
  return (
    <Stack>
      <Typography>The operation&apos;s confirm step</Typography>
      <Button onClick={() => onStep('progress')}>Ask for it</Button>
      <Button onClick={() => onStep('done')}>It ended</Button>
      <Button onClick={() => onShort(DIFFERENCE, ARRIVED())}>Short again</Button>
    </Stack>
  );
}

function request(over: Partial<FundingWizardRequest> = {}): FundingWizardRequest {
  return {
    action: ACTION,
    needs: NEEDS,
    run: (props) => <FakeOperation {...props} />,
    onClosed: vi.fn(),
    ...over,
  };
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

/** The wizard's title while it funds the nodes for the operation. */
const FUNDING_TITLE = `Fund the nodes for “${ACTION}”`;

/** The wizard's dialog, by its title: the funding one unless the request has nothing to fund. */
async function wizard(name = FUNDING_TITLE) {
  return within(await screen.findByRole('dialog', { name }));
}

/** The X at the wizard's top right. */
const closeX = () => screen.getByRole('button', { name: 'close the dialog' });

/** Esc, pressed on the wizard. */
const pressEsc = (name = FUNDING_TITLE) => fireEvent.keyDown(screen.getByRole('dialog', { name }), { key: 'Escape' });

/** The spinner on the step the wizard works on, named after that step, or null while it works on none. */
const stepSpinner = () => screen.queryByRole('progressbar', { name: / under way$/ });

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

  it('waits for the transfers, then for the nodes to hold what was sent, then runs the operation in the modal', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let view = BEFORE();
    let settled = false;
    serve(
      () => view,
      () => sentItems(settled),
    );
    const onClose = vi.fn();
    renderWithProviders(<FundingWizard request={request()} onClose={onClose} />);
    expect(await needRows()).toHaveLength(2);
    // What's needed waits on the operator: no spinner, and the wizard can be closed.
    expect(stepSpinner()).not.toBeInTheDocument();
    expect(closeX()).toBeEnabled();
    await send();
    await waitForPageHandedBack();

    // While the send is on its way, its step turns into a spinner, a line says so, and the wizard holds itself open.
    expect(stepSpinner()).toHaveAccessibleName('Send under way');
    expect(screen.getByText(SENDING)).toBeInTheDocument();
    expect(closeX()).toBeDisabled();

    settled = true;
    await act(() => vi.advanceTimersByTimeAsync(TRANSFER_POLL_MS));
    expect(
      await screen.findByText(
        `The transfers have settled. The wizard reads the nodes again every few seconds, and stays open until they hold what “${ACTION}” needs.`,
      ),
    ).toBeInTheDocument();
    expect(stepSpinner()).toHaveAccessibleName('Arrival under way');
    expect(closeX()).toBeDisabled();
    expect(screen.queryByText("The operation's confirm step")).not.toBeInTheDocument();

    await act(() => vi.advanceTimersByTimeAsync(ARRIVAL_POLL_MS));
    expect(screen.queryByText("The operation's confirm step")).not.toBeInTheDocument();

    view = ARRIVED();
    await act(() => vi.advanceTimersByTimeAsync(ARRIVAL_POLL_MS));
    const dialog = await wizard();
    expect(await dialog.findByText("The operation's confirm step")).toBeInTheDocument();
    expect(dialog.getByText(`The nodes hold what “${ACTION}” needs. ${RUN_FRESH}`)).toBeInTheDocument();
    expect(activeStepLabel()).toBe('Run');
    // The confirm step waits on the operator again.
    expect(stepSpinner()).not.toBeInTheDocument();
    expect(closeX()).toBeEnabled();

    fireEvent.click(dialog.getByRole('button', { name: 'Ask for it' }));
    expect(activeStepLabel()).toBe('Run');
    expect(dialog.queryByText(RUN_FRESH, { exact: false })).not.toBeInTheDocument();
    expect(stepSpinner()).toHaveAccessibleName('Run under way');
    expect(dialog.getByText(running(ACTION))).toBeInTheDocument();
    expect(closeX()).toBeDisabled();

    fireEvent.click(dialog.getByRole('button', { name: 'It ended' }));
    expect(completedStepLabels()).toEqual([...WIZARD_STEPS]);
    expect(stepSpinner()).not.toBeInTheDocument();
    expect(dialog.queryByText(running(ACTION))).not.toBeInTheDocument();
    expect(closeX()).toBeEnabled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('opens at Run with nothing to fund: its title names the operation, and the first three steps are not needed', async () => {
    const fetchMock = serve(ARRIVED);
    renderWithProviders(<FundingWizard request={request({ needs: new Map() })} onClose={vi.fn()} />);
    const dialog = await wizard(ACTION);

    expect(wizardTitle(ACTION, false)).toBe(ACTION);
    expect(await dialog.findByText("The operation's confirm step")).toBeInTheDocument();
    expect(dialog.getByText(RUN_FRESH)).toBeInTheDocument();
    expect(dialog.queryByText(/The nodes hold what/)).not.toBeInTheDocument();
    expect(activeStepLabel()).toBe('Run');
    // What's needed, Send and Arrival say they are not needed, and none of them is ticked as done.
    expect(dialog.getAllByText(NOT_NEEDED)).toHaveLength(3);
    for (const step of WIZARD_STEPS.slice(0, 3)) {
      const label = dialog.getByText(step, { selector: '.MuiStepLabel-label' });
      expect(label.closest('.MuiStepLabel-root')).toHaveTextContent(`${step}${NOT_NEEDED}`);
    }
    expect(completedStepLabels()).toEqual([]);
    expect(dialog.queryByRole('table', { name: 'What the nodes need' })).not.toBeInTheDocument();
    expect(posts(fetchMock)).toHaveLength(0);

    fireEvent.click(dialog.getByRole('button', { name: 'It ended' }));
    expect(completedStepLabels()).toEqual(['Run', 'Done']);
  });

  it('goes back to Send with just the difference, in the same modal, when the operation finds a node short again', async () => {
    serve(ARRIVED);
    renderWithProviders(<FundingWizard request={request({ needs: new Map() })} onClose={vi.fn()} />);
    const dialog = await wizard(ACTION);
    fireEvent.click(await dialog.findByRole('button', { name: 'Short again' }));

    expect(await needRows()).toEqual(['stage-1-uploader0.1 xBZZ—']);
    expect(activeStepLabel()).toBe("What's needed");
    // Funding is needed now: the steps no longer say otherwise.
    expect(dialog.queryByText(NOT_NEEDED)).not.toBeInTheDocument();
    expect(dialog.getByRole('button', { name: 'Send' })).toBeEnabled();
    expect(dialog.queryByText("The operation's confirm step")).not.toBeInTheDocument();
  });

  it('says so when the nodes take long to hold it, and offers to send only what is still missing', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let view = BEFORE();
    serve(() => view);
    renderWithProviders(<FundingWizard request={request()} onClose={vi.fn()} />);
    await send();
    await waitForPageHandedBack();
    await act(() => vi.advanceTimersByTimeAsync(TRANSFER_POLL_MS));
    await screen.findByText(/The transfers have settled\./);

    view = viewWith(xbzz('1.5'), '10000000000000000');
    expect(closeX()).toBeDisabled();
    await act(() => vi.advanceTimersByTimeAsync(ARRIVAL_SLOW_MS));
    expect(await screen.findByText(SLOW_ARRIVAL)).toBeInTheDocument();
    // Slow to arrive, the wizard lets itself be closed: a failed transfer would never show.
    expect(closeX()).toBeEnabled();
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

  it('holds itself open while its send is on its way, until that takes long, and closing then stops nothing', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const fetchMock = serve(BEFORE, () => sentItems(false));
    const onClose = vi.fn();
    const closing = request();
    const { unmount } = renderWithProviders(<FundingWizard request={closing} onClose={onClose} />);
    await send();
    await screen.findByRole('table', { name: 'Transfers sent' });

    expect(closeX()).toBeDisabled();
    pressEsc();
    clickBesideModal();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByText(TAKING_LONG)).not.toBeInTheDocument();

    await act(() => vi.advanceTimersByTimeAsync(RUN_SLOW_MS));
    expect(await screen.findByText(TAKING_LONG)).toBeInTheDocument();
    fireEvent.click(closeX());
    expect(onClose).toHaveBeenCalledTimes(1);
    // The tab reads its view again, which finds what was asked for.
    expect(closing.onClosed).toHaveBeenCalledTimes(1);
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

  it('holds itself open while the operation runs, until that takes long, and closing then stops nothing', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const fetchMock = serve(ARRIVED);
    const onClose = vi.fn();
    const operation = request({ needs: new Map() });
    renderWithProviders(<FundingWizard request={operation} onClose={onClose} />);
    const dialog = await wizard(ACTION);
    fireEvent.click(await dialog.findByRole('button', { name: 'Ask for it' }));

    expect(closeX()).toBeDisabled();
    pressEsc(ACTION);
    expect(onClose).not.toHaveBeenCalled();

    await act(() => vi.advanceTimersByTimeAsync(RUN_SLOW_MS));
    expect(await dialog.findByText(TAKING_LONG)).toBeInTheDocument();
    // Still under way, so the spinner stays.
    expect(stepSpinner()).toHaveAccessibleName('Run under way');
    fireEvent.click(closeX());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(operation.onClosed).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls.filter(([, init]) => (init?.method ?? 'GET') !== 'GET')).toEqual([]);
  });

  it('stays open on a click beside it, and the X at its top right closes it', async () => {
    serve(BEFORE);
    const onClose = vi.fn();
    const closing = request();
    renderWithProviders(<FundingWizard request={closing} onClose={onClose} />);
    const dialog = await wizard();
    await dialog.findByRole('table', { name: 'What the nodes need' });

    clickBesideModal();
    expect(onClose).not.toHaveBeenCalled();
    expect(closing.onClosed).not.toHaveBeenCalled();
    expect(dialog.getByRole('table', { name: 'What the nodes need' })).toBeInTheDocument();

    fireEvent.click(dialog.getByRole('button', { name: 'close the dialog' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(closing.onClosed).toHaveBeenCalledTimes(1);
  });

  it('starts afresh for each request, even under the same action', async () => {
    /** The page's part: the wizard drawn from the request it holds. */
    function Page() {
      const [current, setCurrent] = useState<FundingWizardRequest>(() => request({ needs: new Map() }));
      return (
        <>
          <button type="button" onClick={() => setCurrent(request({ needs: DIFFERENCE }))}>
            another
          </button>
          <FundingWizard request={current} onClose={() => undefined} />
        </>
      );
    }
    serve(ARRIVED);
    renderWithProviders(<Page />);
    expect(await screen.findByText("The operation's confirm step")).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'another', hidden: true }));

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
