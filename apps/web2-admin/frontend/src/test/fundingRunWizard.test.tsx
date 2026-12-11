/**
 * The funding wizard of a run, drawn from the run as the runs' context answers it: the steps a run stands at, the
 * actions it offers at each, the send behind the acting user's password, and the operation's confirm step read afresh
 * and asked for through the run, for each kind of run, the archive panel's among them. Over a fake runs context and a
 * fetch that answers the funding view, the archive stamps and the archive.
 */
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type {
  ArchiveBuyTerms,
  ArchiveJobSummary,
  ArchiveStampsResponse,
  FundingRun,
  FundingRunNeed,
} from '@streaming-monorepo/web2-admin-common';

import { ArchiveProvider } from '../components/archive/ArchiveProvider';
import {
  ACTION_LABELS,
  CANCEL_RUN_PROMPT,
  CANCEL_RUN_TITLE,
  END_RUN_PROMPT,
  END_RUN_TITLE,
  FundingRunWizard,
  NODE_UNREAD,
  NOT_NEEDED,
  RUN_DONE,
  RUN_FRESH,
  RUN_SENDING,
  RUN_STEPS,
  runWizardTitle,
  SLOW_ARRIVAL,
  startedLine,
  underWayLine,
  WAITS_FOR_SEND,
} from '../components/funding/FundingRunWizard';
import {
  FundingRunsContext,
  NO_FUNDING_RUNS,
  type FundingRunsContextValue,
} from '../components/funding/fundingRunSeams';
import {
  CHOICE_NOT_LISTED,
  JOB_GONE,
  JOB_NO_LONGER_WAITS,
  WAITS_FOR_STAMPS,
} from '../components/funding/RunOperations';
import { readChequebooksAgainFailed } from '../components/funding/ChequebookDialog';
import { EARLIER_CHEQUEBOOK_OPERATIONS_SETTLING, EARLIER_STAMP_OPERATIONS_SETTLING } from '../api';
import { DILUTE_NOTE, readAgainFailed, TOP_UP_NOTE } from '../components/funding/StampDialog';
import { ROW_NO_LONGER_OFFERS } from '../components/funding/WizardRuns';
import { ApiError } from '../http';
import {
  BATCH,
  makeArchivePurchase,
  makeArchiveStamps,
  makeBatch,
  makeChequebookItem,
  makeChequebookView,
  makeItem,
  makeStampItem,
  makeStampView,
  POSTAGE,
  WALLET,
  xbzz,
} from './fundingFixtures';
import { jsonError, jsonOk, mockFetch, renderWithProviders, waitForPageHandedBack } from './helpers';

const RUN_ID = '5e4d3c2b-1a09-4f8e-9d7c-6b5a4e3d2c1b';
const BULK = '3c2b1a09-8f7e-4d6c-9b5a-4e3d2c1b0a9f';
const STAMP_BULK = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const CHEQUEBOOK_BULK = '6b5a4e3d-2c1b-4a09-8f8e-7d6c5b4a3e2d';
const JOB_ID = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const TITLE = 'Top up 1 batch';
const ASKED_AT = '2026-12-01T10:05:00.000Z';

type View = ReturnType<typeof makeStampView>;
type Wizard = ReturnType<typeof within>;

/** The catalogue node, which pays for its batch's top-up, short of 1.5 xBZZ. */
const NEED: FundingRunNeed = {
  nodeId: 'catalogue:bee',
  nodeLabel: 'catalogue-node',
  fundPlur: xbzz('1.5'),
  noGas: false,
  targetXbzzPlur: xbzz('6.5'),
};

/** A top-up of the catalogue batch for 30 days, which another user started, at What's needed with Send free. */
function makeRun(over: Partial<FundingRun> = {}): FundingRun {
  return {
    id: RUN_ID,
    kind: 'stamps',
    title: TITLE,
    choice: {
      kind: 'stamps',
      operation: 'topup',
      days: 30,
      batches: [{ nodeId: 'catalogue:bee', batchId: BATCH.catalogue }],
    },
    state: 'open',
    step: 'needs',
    waitingFor: null,
    needs: [NEED],
    missing: [{ nodeId: NEED.nodeId, fundPlur: NEED.fundPlur, noGas: false }],
    unread: false,
    readError: null,
    sends: [],
    slow: false,
    operation: null,
    holds: [{ kind: 'batch', key: BATCH.catalogue }],
    failure: null,
    events: [],
    startedBy: 'other-operator',
    startedByYou: false,
    startedAt: '2026-12-01T10:00:00.000Z',
    finishedAt: null,
    actions: ['send', 'cancel'],
    ...over,
  };
}

/** The run's send of 1.5 xBZZ to the catalogue node, settled or not. */
function sendOf(settled: boolean): FundingRun['sends'][number] {
  return {
    bulkId: BULK,
    sentBy: 'other-operator',
    sentAt: '2026-12-01T10:01:00.000Z',
    items: [
      makeItem({
        requestId: 'r-1',
        nodeId: 'catalogue:bee',
        kind: 'xbzz',
        amount: xbzz('1.5'),
        state: settled ? 'confirmed' : 'submitted',
        settled,
      }),
    ],
  };
}

/** A run with nothing to fund at its confirm step: no needs, no send. */
function atConfirm(over: Partial<FundingRun> = {}): FundingRun {
  return makeRun({ step: 'confirm', needs: [], missing: [], actions: ['operation', 'needs', 'cancel'], ...over });
}

/** The run's operation once asked for, with its record. */
function asked(record: NonNullable<FundingRun['operation']>['record']): FundingRun['operation'] {
  return { askedBy: 'other-operator', askedAt: ASKED_AT, record };
}

/** The funding view, the archive stamps and the archive, as the run's steps read them. */
function serve({
  view = () => makeStampView(),
  stamps = () => makeArchiveStamps(),
  archive = () => null,
}: {
  /** The funding view, or the failure the read meets. */
  view?: () => View | Response;
  stamps?: () => ArchiveStampsResponse;
  archive?: () => ArchiveJobSummary | null;
} = {}) {
  return mockFetch([
    {
      path: '/api/funding',
      respond: () => {
        const answer = view();
        return 'configured' in answer ? jsonOk(answer) : answer;
      },
    },
    { path: '/api/archive/stamps', respond: () => jsonOk(stamps()) },
    { path: '/api/archive', respond: () => jsonOk({ archive: archive() }) },
    { path: `/api/funding/transfers/${BULK}`, respond: () => jsonOk({ items: sendOf(true).items }) },
    { path: `/api/funding/stamp-operations/${STAMP_BULK}`, respond: () => jsonOk({ items: [makeStampItem()] }) },
    {
      path: `/api/funding/chequebook-operations/${CHEQUEBOOK_BULK}`,
      respond: () => jsonOk({ items: [makeChequebookItem()] }),
    },
  ]);
}

/** Draws the wizard of `run` under a fake runs context, whose steps are spies. */
function drawWizard(run: FundingRun, over: Partial<FundingRunsContextValue> = {}) {
  const context: FundingRunsContextValue = {
    ...NO_FUNDING_RUNS,
    runs: [run],
    openRunId: run.id,
    refresh: vi.fn(async () => undefined),
    fixNeeds: vi.fn(async () => undefined),
    send: vi.fn(async () => undefined),
    ask: vi.fn(async () => undefined),
    act: vi.fn(async () => undefined),
    ...over,
  };
  const onClose = vi.fn();
  const rendered = renderWithProviders(
    <ArchiveProvider>
      <FundingRunsContext.Provider value={context}>
        <FundingRunWizard run={run} onClose={onClose} />
      </FundingRunsContext.Provider>
    </ArchiveProvider>,
  );
  const wizard = within(screen.getByRole('dialog', { name: runWizardTitle(run) }));
  return { context, onClose, wizard, unmount: rendered.unmount };
}

/** The step the stepper marks as the one under way. */
const activeStepLabel = () => document.querySelector('.MuiStepLabel-label.Mui-active')?.textContent ?? null;

/** The question an action asks before it is done, by its title. */
async function question(title: string): Promise<Wizard> {
  const heading = await screen.findByText(title);
  return within(heading.closest('[role="dialog"]') as HTMLElement);
}

/** The names of the buttons within, in order. */
const buttonNames = (scope: Wizard) =>
  scope.getAllByRole('button').map((button: HTMLElement) => button.getAttribute('aria-label') ?? button.textContent);

/** The labels of the run's own actions offered, in order. */
const actionButtons = (wizard: Wizard) =>
  Object.values(ACTION_LABELS).filter((label) => wizard.queryByRole('button', { name: label }) !== null);

describe('The funding run wizard: the steps', () => {
  it("draws What's needed from the run: who started it, what each node is sent, Send, and Cancel run", async () => {
    serve();
    const { wizard } = drawWizard(makeRun());

    expect(wizard.getByText(`Fund the nodes for “${TITLE}”`)).toBeInTheDocument();
    expect(wizard.getByText('Started by other-operator.')).toBeInTheDocument();
    expect(startedLine(makeRun({ startedByYou: true }))).toBe('Started by you.');
    expect(activeStepLabel()).toBe(RUN_STEPS[0]);
    const needs = within(wizard.getByRole('table', { name: 'What the nodes need' }));
    expect(needs.getByRole('row', { name: /catalogue-node 1\.5 xBZZ/ })).toBeInTheDocument();
    expect(await wizard.findByText('In all: 1.5 xBZZ and 0 xDAI, from the brand wallet.')).toBeInTheDocument();
    expect(wizard.getByRole('button', { name: 'Send' })).toBeEnabled();
    expect(actionButtons(wizard)).toEqual(['Cancel run']);
  });

  it('offers no Send while another send holds the brand wallet, or a node is unread, and says why', async () => {
    serve();
    const { wizard } = drawWizard(makeRun({ waitingFor: 'send', unread: true, actions: ['cancel'] }));

    expect(await wizard.findByText(WAITS_FOR_SEND)).toBeInTheDocument();
    expect(wizard.getByText(NODE_UNREAD)).toBeInTheDocument();
    expect(wizard.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument();
  });

  it('says the brand wallet is short, and offers Check again in place of Send', async () => {
    const wallet = { address: WALLET, xdaiWei: '1500000000000000000', xbzzPlur: xbzz('1') };
    serve({ view: () => makeStampView({ wallet }) });
    const { wizard } = drawWizard(makeRun());

    expect(
      await wizard.findByText(/The brand wallet holds 1 xBZZ, 0\.5 xBZZ short of the 1\.5 xBZZ to send\./),
    ).toBeInTheDocument();
    expect(wizard.getByRole('button', { name: 'Check again' })).toBeInTheDocument();
    expect(wizard.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument();
  });

  it('follows the send with a spinner, offers no action, and closes at any time', () => {
    serve();
    const { wizard, onClose } = drawWizard(makeRun({ step: 'sending', sends: [sendOf(false)], actions: [] }));

    expect(activeStepLabel()).toBe(RUN_STEPS[1]);
    expect(wizard.getByLabelText('Send under way')).toBeInTheDocument();
    expect(wizard.getByText(RUN_SENDING)).toBeInTheDocument();
    expect(wizard.queryByText(/Closing the wizard/)).not.toBeInTheDocument();
    expect(wizard.getByRole('table', { name: 'Transfers sent' })).toBeInTheDocument();
    expect(actionButtons(wizard)).toEqual([]);

    const close = wizard.getByRole('button', { name: 'close the dialog' });
    expect(close).toBeEnabled();
    fireEvent.click(close);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('goes back to the list of the runs with the arrow at its top left, before the title', () => {
    serve();
    const openList = vi.fn();
    const run = makeRun({ step: 'sending', sends: [sendOf(false)], actions: [] });
    const { wizard, onClose } = drawWizard(run, { openList });

    const back = wizard.getByRole('button', { name: 'back to the funding runs' });
    const at = getComputedStyle(back);
    expect([at.position, at.top, at.left]).toEqual(['absolute', '12px', '12px']);
    expect(getComputedStyle(wizard.getByRole('heading', { name: runWizardTitle(run) })).paddingLeft).toBe('64px');

    fireEvent.click(back);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(openList).toHaveBeenCalledTimes(1);
  });

  it('says a slow arrival, offers Send what is still missing with the difference, and End run', async () => {
    serve();
    const run = makeRun({
      step: 'arriving',
      slow: true,
      sends: [sendOf(true)],
      missing: [{ nodeId: 'catalogue:bee', fundPlur: xbzz('0.4'), noGas: false }],
      actions: ['send', 'end'],
    });
    const { wizard, context } = drawWizard(run);

    expect(activeStepLabel()).toBe(RUN_STEPS[2]);
    expect(wizard.getByText(SLOW_ARRIVAL)).toBeInTheDocument();
    expect(actionButtons(wizard)).toEqual(['End run']);
    fireEvent.click(await wizard.findByRole('button', { name: 'Send what is still missing' }));

    const dialog = within(await screen.findByRole('dialog', { name: 'Send 1 transfer from the brand wallet?' }));
    expect(dialog.getByRole('row', { name: /catalogue-node 0\.4 xBZZ/ })).toBeInTheDocument();
    fireEvent.change(dialog.getByLabelText('Your password'), { target: { value: 'secret' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(context.send).toHaveBeenCalledWith(RUN_ID, 'secret'));
    await waitForPageHandedBack();

    fireEvent.click(wizard.getByRole('button', { name: 'End run' }));
    const confirm = await question(END_RUN_TITLE);
    expect(confirm.getByText(END_RUN_PROMPT)).toBeInTheDocument();
    fireEvent.click(confirm.getByRole('button', { name: 'End run' }));
    await waitFor(() => expect(context.act).toHaveBeenCalledWith(RUN_ID, 'end'));
  });

  it('asks before End run, with End run and the X alone, and ends nothing when the X is pressed', async () => {
    serve();
    const run = makeRun({ step: 'arriving', sends: [sendOf(true)], actions: ['end'] });
    const { wizard, context, onClose } = drawWizard(run);

    fireEvent.click(wizard.getByRole('button', { name: 'End run' }));
    const confirm = await question(END_RUN_TITLE);
    expect(confirm.getByText(END_RUN_PROMPT)).toBeInTheDocument();
    expect(buttonNames(confirm)).toEqual(['close the dialog', 'End run']);

    fireEvent.click(confirm.getByRole('button', { name: 'close the dialog' }));
    await waitFor(() => expect(screen.queryByText(END_RUN_TITLE)).not.toBeInTheDocument());
    await waitForPageHandedBack();
    expect(context.act).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(wizard.getByRole('button', { name: 'End run' })).toBeEnabled();
  });

  it('opens at Run with nothing to fund: the operation alone as its title, and the first three steps not needed', async () => {
    serve();
    const { wizard } = drawWizard(atConfirm());

    expect(wizard.getByText(TITLE)).toBeInTheDocument();
    expect(wizard.getAllByText(NOT_NEEDED)).toHaveLength(3);
    expect(activeStepLabel()).toBe(RUN_STEPS[3]);
    expect(wizard.getByText(RUN_FRESH)).toBeInTheDocument();
    expect(await wizard.findByRole('heading', { name: 'Top up 1 batch?' })).toBeInTheDocument();
    expect(actionButtons(wizard)).toEqual(['Cancel run']);
  });

  it('shows the operation under way with a spinner and no action', () => {
    serve();
    const record = { kind: 'stamps' as const, bulkId: STAMP_BULK, items: [makeStampItem()] };
    const { wizard } = drawWizard(atConfirm({ step: 'running', operation: asked(record), actions: [] }));

    expect(wizard.getByLabelText('Run under way')).toBeInTheDocument();
    expect(wizard.getByText(underWayLine(TITLE))).toBeInTheDocument();
    expect(wizard.getByRole('table', { name: 'Stamp operations sent' })).toBeInTheDocument();
    expect(actionButtons(wizard)).toEqual([]);
  });

  it('shows a done run with its results and Dismiss, which takes it off the list and closes the wizard', async () => {
    serve();
    const record = {
      kind: 'stamps' as const,
      bulkId: STAMP_BULK,
      items: [makeStampItem({ state: 'confirmed', settled: true })],
    };
    const { wizard, context, onClose } = drawWizard(
      atConfirm({ step: 'done', state: 'done', operation: asked(record), holds: [], actions: ['dismiss'] }),
    );

    expect(wizard.getByText(RUN_DONE)).toBeInTheDocument();
    expect(wizard.getByRole('table', { name: 'Stamp operations sent' })).toBeInTheDocument();
    expect(wizard.queryByText(/Closing the wizard/)).not.toBeInTheDocument();
    expect(actionButtons(wizard)).toEqual(['Dismiss']);
    fireEvent.click(wizard.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(context.act).toHaveBeenCalledWith(RUN_ID, 'dismiss'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows a run ended after its send as failed, with why and the transfers', () => {
    serve();
    const failure = 'Ended by other-operator before the operation was asked for. What was sent stays on the nodes.';
    const { wizard } = drawWizard(
      makeRun({ step: 'done', state: 'failed', failure, sends: [sendOf(true)], holds: [], actions: ['dismiss'] }),
    );

    expect(wizard.getByText(failure)).toBeInTheDocument();
    expect(wizard.getByRole('table', { name: 'Transfers sent' })).toBeInTheDocument();
    expect(actionButtons(wizard)).toEqual(['Dismiss']);
  });

  it('asks before Cancel run, with Cancel run and the X alone, and cancels nothing when the X is pressed', async () => {
    serve();
    const { wizard, context, onClose } = drawWizard(makeRun());

    fireEvent.click(wizard.getByRole('button', { name: 'Cancel run' }));
    const confirm = await question(CANCEL_RUN_TITLE);
    expect(confirm.getByText(CANCEL_RUN_PROMPT)).toBeInTheDocument();
    expect(buttonNames(confirm)).toEqual(['close the dialog', 'Cancel run']);

    fireEvent.click(confirm.getByRole('button', { name: 'close the dialog' }));
    await waitFor(() => expect(screen.queryByText(CANCEL_RUN_TITLE)).not.toBeInTheDocument());
    await waitForPageHandedBack();
    expect(context.act).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(wizard.getByRole('button', { name: 'Cancel run' })).toBeEnabled();
  });

  it('cancels the run once confirmed and closes, and says an action the admin refuses', async () => {
    serve();
    const act = vi
      .fn<FundingRunsContextValue['act']>()
      .mockRejectedValueOnce(new Error('The run moved on: it cannot be cancelled now.'))
      .mockResolvedValueOnce(undefined);
    const { wizard, onClose } = drawWizard(makeRun(), { act });

    fireEvent.click(wizard.getByRole('button', { name: 'Cancel run' }));
    fireEvent.click((await question(CANCEL_RUN_TITLE)).getByRole('button', { name: 'Cancel run' }));
    expect(await wizard.findByText('The run moved on: it cannot be cancelled now.')).toBeInTheDocument();
    await waitForPageHandedBack();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(wizard.getByRole('button', { name: 'Cancel run' }));
    fireEvent.click((await question(CANCEL_RUN_TITLE)).getByRole('button', { name: 'Cancel run' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(act).toHaveBeenLastCalledWith(RUN_ID, 'cancel');
  });
});

describe("The funding run wizard: a send's password", () => {
  async function openSend(send: FundingRunsContextValue['send']) {
    serve();
    const { wizard } = drawWizard(makeRun(), { send });
    fireEvent.click(await wizard.findByRole('button', { name: 'Send' }));
    return within(await screen.findByRole('dialog', { name: 'Send 1 transfer from the brand wallet?' }));
  }

  it('sends with the password of the user who presses Send, and the transfers the admin makes', async () => {
    const send = vi.fn<FundingRunsContextValue['send']>(async () => undefined);
    const dialog = await openSend(send);

    expect(dialog.getByRole('row', { name: /catalogue-node 1\.5 xBZZ/ })).toBeInTheDocument();
    expect(dialog.getByText('In all: 0 xDAI and 1.5 xBZZ.')).toBeInTheDocument();
    fireEvent.change(dialog.getByLabelText('Your password'), { target: { value: 'secret' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(send).toHaveBeenCalledWith(RUN_ID, 'secret'));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Send 1 transfer from the brand wallet?' })).not.toBeInTheDocument(),
    );
  });

  it('says a wrong password and empties the field for another try', async () => {
    const send = vi
      .fn<FundingRunsContextValue['send']>()
      .mockRejectedValueOnce(new ApiError('The password is not right.', 'invalid_credentials', 401));
    const dialog = await openSend(send);

    const field = dialog.getByLabelText('Your password');
    fireEvent.change(field, { target: { value: 'wrong' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Send' }));

    expect(await dialog.findByText('The password is not right.')).toBeInTheDocument();
    expect(field).toHaveValue('');
    expect(dialog.getByRole('button', { name: 'Send' })).toBeDisabled();
  });

  it('says too many tries and keeps the field', async () => {
    const send = vi
      .fn<FundingRunsContextValue['send']>()
      .mockRejectedValueOnce(new ApiError('Too many tries. Try again in 15 minutes.', 'too_many_attempts', 429));
    const dialog = await openSend(send);

    const field = dialog.getByLabelText('Your password');
    fireEvent.change(field, { target: { value: 'secret' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Send' }));

    expect(await dialog.findByText('Too many tries. Try again in 15 minutes.')).toBeInTheDocument();
    expect(field).toHaveValue('secret');
  });
});

describe('The funding run wizard: each operation at Run', () => {
  it("asks for a top-up through the run, with the batches and days it chose, and says the operation's refusal", async () => {
    serve();
    const refusal = 'Earlier stamp operations are still settling; check them again or wait.';
    const ask = vi
      .fn<FundingRunsContextValue['ask']>()
      .mockRejectedValueOnce(new Error(refusal))
      .mockResolvedValueOnce(undefined);
    const { wizard } = drawWizard(atConfirm(), { ask });

    fireEvent.click(await wizard.findByRole('button', { name: 'Top up' }));
    expect(await wizard.findByText(refusal)).toBeInTheDocument();
    fireEvent.click(await wizard.findByRole('button', { name: 'Top up' }));

    await waitFor(() => expect(ask).toHaveBeenCalledTimes(2));
    expect(ask.mock.calls[1]![0]).toBe(RUN_ID);
    // What the run chose, with the depth and the price the confirm step read.
    expect(ask.mock.calls[1]![1]).toEqual({
      kind: 'stamps',
      request: {
        items: [
          {
            kind: 'topup',
            nodeId: 'catalogue:bee',
            batchId: BATCH.catalogue,
            days: 30,
            expectedDepth: 20,
            pricePerChunkPerBlockPlur: '24000',
          },
        ],
      },
    });
  });

  it('keeps the confirm off while another stamp operation holds the run up, and says so', async () => {
    serve();
    const { wizard, context } = drawWizard(atConfirm({ waitingFor: 'operation', actions: ['needs', 'cancel'] }));

    expect(await wizard.findByText(WAITS_FOR_STAMPS)).toBeInTheDocument();
    const topUp = await wizard.findByRole('button', { name: 'Top up' });
    expect(topUp).toBeDisabled();
    fireEvent.click(topUp);
    expect(context.ask).not.toHaveBeenCalled();
  });

  it('fixes the needs afresh once the node is short again at the fresh price, and asks for nothing', async () => {
    const base = makeStampView();
    serve({ view: () => ({ ...base, catalogue: base.catalogue && { ...base.catalogue, xbzzPlur: '0' } }) });
    const { wizard, context } = drawWizard(atConfirm());

    await waitFor(() => expect(context.fixNeeds).toHaveBeenCalledTimes(1));
    const [runId, needs] = vi.mocked(context.fixNeeds).mock.calls[0]!;
    expect(runId).toBe(RUN_ID);
    // The top-up's cost, 1.30459631616 xBZZ, plus the price margin of 10 %, rounded up to three decimals.
    expect(needs).toEqual([{ nodeId: 'catalogue:bee', fundPlur: xbzz('1.436'), noGas: false }]);
    expect(wizard.queryByRole('button', { name: 'Top up' })).not.toBeInTheDocument();
    expect(context.ask).not.toHaveBeenCalled();
  });

  it('says a batch the run chose that the nodes read now no longer list, and asks for nothing', async () => {
    serve();
    const run = atConfirm({
      choice: {
        kind: 'stamps',
        operation: 'topup',
        days: 30,
        batches: [
          { nodeId: 'catalogue:bee', batchId: BATCH.catalogue },
          { nodeId: 'stage-1:bee', batchId: `0x${'99'.repeat(32)}` },
        ],
      },
    });
    const { wizard, context } = drawWizard(run);

    expect(await wizard.findByText(CHOICE_NOT_LISTED)).toBeInTheDocument();
    fireEvent.click(await wizard.findByRole('button', { name: 'Top up' }));
    expect(context.ask).not.toHaveBeenCalled();
  });

  it('asks for chequebook moves through the run, to the target it chose', async () => {
    serve({ view: () => makeChequebookView() });
    const run = atConfirm({
      kind: 'chequebooks',
      title: 'Apply to 1 chequebook',
      choice: { kind: 'chequebooks', targetPlur: xbzz('2'), nodeIds: ['stage-1:bee'] },
      holds: [{ kind: 'chequebook', key: 'stage-1:bee' }],
    });
    const { wizard, context } = drawWizard(run);

    fireEvent.click(await wizard.findByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(context.ask).toHaveBeenCalledTimes(1));
    expect(vi.mocked(context.ask).mock.calls[0]![1]).toMatchObject({
      kind: 'chequebooks',
      request: { targetPlur: xbzz('2'), items: [expect.objectContaining({ nodeId: 'stage-1:bee' })] },
    });
  });

  it("asks for Buy new's batch through the run, priced afresh, naming the batch its row replaces now", async () => {
    const base = makeStampView();
    const view: View = {
      ...base,
      stages: base.stages.map((stage) => ({
        ...stage,
        nodes: stage.nodes.map((node) =>
          node.nodeId === 'stage-1:720p'
            ? { ...node, xbzzPlur: xbzz('100'), replacement: { depth: 20, immutable: false } }
            : node,
        ),
      })),
    };
    serve({ view: () => view });
    const run = atConfirm({
      kind: 'batch_purchase',
      title: 'Buy a new batch for rung-720p',
      choice: {
        kind: 'batch_purchase',
        purpose: 'rung',
        nodeId: 'stage-1:720p',
        depth: 20,
        immutable: false,
        days: 30,
      },
      holds: [{ kind: 'row', key: 'stage-1:720p' }],
    });
    const { wizard, context } = drawWizard(run);

    expect(await wizard.findByRole('heading', { name: 'Buy this batch?' })).toBeInTheDocument();
    fireEvent.click(wizard.getByRole('button', { name: /^Buy for/ }));
    await waitFor(() => expect(context.ask).toHaveBeenCalledTimes(1));
    expect(vi.mocked(context.ask).mock.calls[0]![1]).toMatchObject({
      kind: 'batch_purchase',
      request: {
        purpose: 'rung',
        nodeId: 'stage-1:720p',
        depth: 20,
        immutable: false,
        days: 30,
        replacesBatchId: BATCH.expired,
      },
    });
  });

  it('asks for an archive stamp through the run, and shows its purchase once asked for', async () => {
    serve();
    const run = atConfirm({
      kind: 'archive_stamp',
      title: 'Buy an archive stamp',
      choice: { kind: 'archive_stamp', depth: 20, days: 30, label: 'Spring' },
      holds: [],
    });
    const first = drawWizard(run);

    expect(await first.wizard.findByRole('heading', { name: 'Buy this archive stamp?' })).toBeInTheDocument();
    fireEvent.click(first.wizard.getByRole('button', { name: /^Buy for/ }));
    await waitFor(() => expect(first.context.ask).toHaveBeenCalledTimes(1));
    expect(vi.mocked(first.context.ask).mock.calls[0]![1]).toEqual({
      kind: 'archive_stamp',
      request: { depth: 20, days: 30, label: 'Spring', costPlur: expect.any(String) },
    });
    first.unmount();

    const record = { kind: 'archive_stamp' as const, purchase: makeArchivePurchase() };
    const { wizard } = drawWizard({ ...run, step: 'running', operation: asked(record), actions: [] });
    expect(wizard.getByText(/^Being bought: depth 20 “Spring”/)).toBeInTheDocument();
    expect(wizard.getByText('The catalogue node pays once its transaction is mined.')).toBeInTheDocument();
  });
});

describe("The funding run wizard: the archive panel's new stamp", () => {
  /** The archive's buy terms: a wallet of 50 xBZZ, which holds what the stamp costs. */
  const TERMS: ArchiveBuyTerms = {
    postage: { pricePerChunkPerBlockPlur: '24000', blockSeconds: 5, minimumValidityBlocks: 17280 },
    walletXbzzPlur: '500000000000000000',
    walletXdaiWei: '1000000000000000000',
    defaultDays: 30,
    minimumDays: 2,
  };

  /** An archive that waits for its stamp to be bought, on its proposal. */
  function makeJob(over: Partial<ArchiveJobSummary> = {}): ArchiveJobSummary {
    return {
      id: JOB_ID,
      streamId: '0b1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e',
      streamTitle: 'Opening keynote',
      state: 'awaiting_purchase',
      pauseReason: null,
      pauseMessage: null,
      pausedAt: null,
      holdsPlace: false,
      target: { kind: 'purchase', purchase: null },
      proposal: {
        chunkCount: 544_000,
        depth: 22,
        days: 30,
        costPlur: '100663296000000000',
        shortfallPlur: null,
        terms: TERMS,
      },
      items: [],
      chunksTotal: 544_000,
      chunksCopied: 0,
      bytesCopied: 0,
      chunksPerSecond: null,
      secondsLeft: null,
      bzzEstimateLowPlur: null,
      bzzEstimateHighPlur: null,
      chequebookAvailablePlur: null,
      bzzSpentPlur: null,
      startedBy: 'other-operator',
      startedByYou: false,
      startedAt: '2026-12-01T09:00:00.000Z',
      finishedAt: null,
      dismissed: false,
      actions: ['use_stamp', 'cancel'],
      ...over,
    };
  }

  const jobRun = (over: Partial<FundingRun> = {}) =>
    atConfirm({
      kind: 'archive_job',
      title: 'Buy an archive stamp',
      choice: { kind: 'archive_job', jobId: JOB_ID, depth: 22, days: 30, label: 'Keynotes' },
      holds: [{ kind: 'archive_job', key: JOB_ID }],
      ...over,
    });

  it("prices the stamp afresh from the archive's proposal and asks for its purchase through the run", async () => {
    serve({ archive: () => makeJob() });
    const { wizard, context } = drawWizard(jobRun());

    expect(await wizard.findByRole('heading', { name: 'Buy this archive stamp?' })).toBeInTheDocument();
    expect(wizard.getByText(/labelled “Keynotes”/)).toBeInTheDocument();
    fireEvent.click(wizard.getByRole('button', { name: 'Buy for 5.218 xBZZ' }));
    await waitFor(() => expect(context.ask).toHaveBeenCalledTimes(1));
    expect(vi.mocked(context.ask).mock.calls[0]![1]).toEqual({
      kind: 'archive_job',
      request: { depth: 22, days: 30, label: 'Keynotes', costPlur: expect.any(String) },
    });
  });

  it("keeps the confirm off while another archive stamp's purchase holds the run up", async () => {
    serve({ archive: () => makeJob() });
    const { wizard, context } = drawWizard(jobRun({ waitingFor: 'operation', actions: ['needs', 'cancel'] }));

    const buy = await wizard.findByRole('button', { name: 'Buy for 5.218 xBZZ' });
    expect(buy).toBeDisabled();
    expect(wizard.getByText(/^Waits for another archive stamp's purchase/)).toBeInTheDocument();
    fireEvent.click(buy);
    expect(context.ask).not.toHaveBeenCalled();
  });

  it("says the archive's price-moved refusal, reads the proposal again, and asks again at the new price", async () => {
    const moved = 'The price of postage moved: the stamp now costs 10.437 xBZZ. Check it, then confirm again.';
    let job = makeJob();
    const fetchMock = serve({ archive: () => job });
    const ask = vi
      .fn<FundingRunsContextValue['ask']>()
      .mockRejectedValueOnce(new ApiError(moved, 'archive_refused', 409))
      .mockResolvedValueOnce(undefined);
    const { wizard } = drawWizard(jobRun(), { ask });

    fireEvent.click(await wizard.findByRole('button', { name: 'Buy for 5.218 xBZZ' }));
    const reads = readsOf(fetchMock, '/api/archive');
    job = makeJob({
      proposal: {
        ...makeJob().proposal!,
        terms: { ...TERMS, postage: { ...TERMS.postage!, pricePerChunkPerBlockPlur: '48000' } },
      },
    });
    expect(await wizard.findByText(moved)).toBeInTheDocument();
    fireEvent.click(await wizard.findByRole('button', { name: 'Buy for 10.437 xBZZ' }));

    await waitFor(() => expect(ask).toHaveBeenCalledTimes(2));
    expect(readsOf(fetchMock, '/api/archive')).toBeGreaterThan(reads);
    expect(ask.mock.calls[1]![1]).toMatchObject({
      kind: 'archive_job',
      request: { depth: 22, days: 30, label: 'Keynotes' },
    });
  });

  it('says so, and confirms nothing, once the archive no longer waits for a stamp', async () => {
    serve({ archive: () => makeJob({ state: 'copying', proposal: null, actions: ['pause', 'cancel'] }) });
    const { wizard, context } = drawWizard(jobRun());

    expect(await wizard.findByText(JOB_NO_LONGER_WAITS)).toBeInTheDocument();
    expect(wizard.queryByRole('button', { name: /^Buy for/ })).not.toBeInTheDocument();
    expect(context.ask).not.toHaveBeenCalled();
  });

  it('shows the purchase the archive follows, and says an archive that holds no purchase any more', () => {
    serve({ archive: () => null });
    const purchase = makeArchivePurchase({ depth: 22, label: 'Keynotes' });
    const record = { kind: 'archive_job' as const, jobId: JOB_ID, purchase };
    const first = drawWizard(jobRun({ step: 'running', operation: asked(record), actions: [] }));
    expect(first.wizard.getByText(/^Being bought: depth 22 “Keynotes”/)).toBeInTheDocument();
    first.unmount();

    const { wizard } = drawWizard(
      jobRun({
        step: 'done',
        state: 'failed',
        failure: null,
        operation: asked({ ...record, purchase: null }),
        holds: [],
        actions: ['dismiss'],
      }),
    );
    expect(wizard.getByText(JOB_GONE)).toBeInTheDocument();
    expect(wizard.getByText('The run failed.')).toBeInTheDocument();
  });
});

/** The 720p rung, whose expired batch Buy new replaces, holding `xbzzPlur`, with the manager's depth 20 for it. */
function buyView(xbzzPlur = xbzz('100'), batch?: View['stages'][number]['nodes'][number]['batch']): View {
  const base = makeStampView();
  return {
    ...base,
    stages: base.stages.map((stage) => ({
      ...stage,
      nodes: stage.nodes.map((node) =>
        node.nodeId === 'stage-1:720p'
          ? {
              ...node,
              xbzzPlur,
              replacement: { depth: 20, immutable: false },
              ...(batch === undefined ? {} : { batch }),
            }
          : node,
      ),
    })),
  };
}

/** Buy new for the 720p rung, at its confirm step with nothing to fund. */
const buyNewRun = (over: Partial<FundingRun> = {}) =>
  atConfirm({
    kind: 'batch_purchase',
    title: 'Buy a new batch for rung-720p',
    choice: { kind: 'batch_purchase', purpose: 'rung', nodeId: 'stage-1:720p', depth: 20, immutable: false, days: 30 },
    holds: [{ kind: 'row', key: 'stage-1:720p' }],
    ...over,
  });

/** A chequebook run that brings the main stage's uploader to 2 xBZZ, at its confirm step with nothing to fund. */
const chequebookRun = (over: Partial<FundingRun> = {}) =>
  atConfirm({
    kind: 'chequebooks',
    title: 'Apply to 1 chequebook',
    choice: { kind: 'chequebooks', targetPlur: xbzz('2'), nodeIds: ['stage-1:bee'] },
    holds: [{ kind: 'chequebook', key: 'stage-1:bee' }],
    ...over,
  });

/** The manager not answering the funding view. */
const MANAGER_DOWN = 'The manager did not answer.';
const unreadable = () => jsonError(502, { error: 'manager_unreachable', message: MANAGER_DOWN });

describe('The funding run wizard: a view that cannot be read at Run', () => {
  it('says why at a stamp run, asks for nothing, and reads again on Check again', async () => {
    let answer: () => View | Response = unreadable;
    serve({ view: () => answer() });
    const { wizard, context } = drawWizard(atConfirm());

    expect(await wizard.findByText(readAgainFailed(MANAGER_DOWN))).toBeInTheDocument();
    expect(wizard.queryByRole('button', { name: 'Top up' })).not.toBeInTheDocument();

    answer = () => makeStampView();
    fireEvent.click(wizard.getByRole('button', { name: 'Check again' }));
    expect(await wizard.findByRole('heading', { name: 'Top up 1 batch?' })).toBeInTheDocument();
    expect(context.ask).not.toHaveBeenCalled();
  });

  it('says why at a chequebook run, asks for nothing, and reads again on Check again', async () => {
    let answer: () => View | Response = unreadable;
    serve({ view: () => answer() });
    const { wizard } = drawWizard(chequebookRun());

    expect(await wizard.findByText(readChequebooksAgainFailed(MANAGER_DOWN))).toBeInTheDocument();
    expect(wizard.queryByRole('button', { name: 'Apply' })).not.toBeInTheDocument();

    answer = () => makeChequebookView();
    fireEvent.click(wizard.getByRole('button', { name: 'Check again' }));
    expect(await wizard.findByRole('button', { name: 'Apply' })).toBeEnabled();
  });

  it('says why at Buy new, buys nothing, and reads again on Check again', async () => {
    let answer: () => View | Response = unreadable;
    serve({ view: () => answer() });
    const { wizard } = drawWizard(buyNewRun());

    expect(await wizard.findByText(MANAGER_DOWN)).toBeInTheDocument();
    expect(wizard.queryByRole('button', { name: /^Buy for/ })).not.toBeInTheDocument();

    answer = () => buyView();
    fireEvent.click(wizard.getByRole('button', { name: 'Check again' }));
    expect(await wizard.findByRole('heading', { name: 'Buy this batch?' })).toBeInTheDocument();
  });
});

/** How many times `path` was read. */
const readsOf = (fetchMock: ReturnType<typeof mockFetch>, path: string) =>
  fetchMock.mock.calls.filter(([url, init]) => String(url).split('?')[0] === path && (init?.method ?? 'GET') === 'GET')
    .length;

/** The stamps view at `pricePerChunkPerBlockPlur`, so a re-read prices anew. */
const pricedAt = (price: string): View => ({
  ...makeStampView(),
  postage: { ...POSTAGE, pricePerChunkPerBlockPlur: price },
});

describe('The funding run wizard: a stamp run at Run', () => {
  it('confirms a top-up with each cost and no password, then shows its progress from the run', async () => {
    serve();
    const run = atConfirm();
    const first = drawWizard(run);

    const listed = within(await first.wizard.findByRole('table', { name: 'Top-ups to ask for' }));
    expect(listed.getByRole('row', { name: /catalogue-node .* 30 days 1\.30459631616 xBZZ/ })).toBeInTheDocument();
    expect(listed.getByRole('button', { name: 'copy batch id' })).toBeInTheDocument();
    expect(first.wizard.getByText('In all: 1.30459631616 xBZZ.')).toBeInTheDocument();
    expect(first.wizard.getByText(TOP_UP_NOTE)).toBeInTheDocument();
    fireEvent.click(first.wizard.getByRole('button', { name: 'Top up' }));
    await waitFor(() => expect(first.context.ask).toHaveBeenCalledTimes(1));
    expect(screen.queryByLabelText('Your password')).not.toBeInTheDocument();
    first.unmount();

    const record = { kind: 'stamps' as const, bulkId: STAMP_BULK, items: [makeStampItem()] };
    const { wizard } = drawWizard({ ...run, step: 'running', operation: asked(record), actions: [] });
    const progress = within(wizard.getByRole('table', { name: 'Stamp operations sent' }));
    expect(
      progress.getByRole('row', { name: /catalogue-node .* Top up 30 days, 1\.30459631616 xBZZ Sent/ }),
    ).toBeInTheDocument();
    expect(progress.getByRole('button', { name: 'copy batch id' })).toBeInTheDocument();
  });

  it('confirms a dilution, which costs only gas, with no password', async () => {
    serve();
    const { wizard, context } = drawWizard(
      atConfirm({
        title: 'Dilute 1 batch',
        choice: {
          kind: 'stamps',
          operation: 'dilute',
          steps: 1,
          batches: [{ nodeId: 'catalogue:bee', batchId: BATCH.catalogue }],
        },
      }),
    );

    expect(await wizard.findByRole('heading', { name: 'Dilute 1 batch?' })).toBeInTheDocument();
    expect(wizard.getByText('Depth 20 to 21')).toBeInTheDocument();
    expect(wizard.getByText(DILUTE_NOTE)).toBeInTheDocument();
    fireEvent.click(wizard.getByRole('button', { name: 'Dilute' }));
    await waitFor(() => expect(context.ask).toHaveBeenCalledTimes(1));
    expect(vi.mocked(context.ask).mock.calls[0]![1]).toMatchObject({
      kind: 'stamps',
      request: { items: [{ kind: 'dilute', nodeId: 'catalogue:bee', batchId: BATCH.catalogue, steps: 1 }] },
    });
    expect(screen.queryByLabelText('Your password')).not.toBeInTheDocument();
  });

  it('reads the view again after a refusal, so the next confirm lists the costs at the price read then', async () => {
    let view = pricedAt('24000');
    const fetchMock = serve({ view: () => view });
    const ask = vi
      .fn<FundingRunsContextValue['ask']>()
      .mockRejectedValueOnce(new Error(EARLIER_STAMP_OPERATIONS_SETTLING))
      .mockResolvedValueOnce(undefined);
    const { wizard } = drawWizard(atConfirm(), { ask });

    expect(await wizard.findByText('In all: 1.30459631616 xBZZ.')).toBeInTheDocument();
    const reads = readsOf(fetchMock, '/api/funding');
    view = pricedAt('48000');
    fireEvent.click(wizard.getByRole('button', { name: 'Top up' }));

    expect(await wizard.findByText(EARLIER_STAMP_OPERATIONS_SETTLING)).toBeInTheDocument();
    expect(await wizard.findByText('In all: 2.60919263232 xBZZ.')).toBeInTheDocument();
    expect(readsOf(fetchMock, '/api/funding')).toBe(reads + 1);
    fireEvent.click(wizard.getByRole('button', { name: 'Top up' }));
    await waitFor(() => expect(ask).toHaveBeenCalledTimes(2));
    expect(ask.mock.calls[1]![1]).toMatchObject({
      request: { items: [{ pricePerChunkPerBlockPlur: '48000' }] },
    });
  });
});

describe('The funding run wizard: a chequebook run at Run', () => {
  it('confirms each move with no password, then shows the moves the API journalled from the run', async () => {
    serve({ view: () => makeChequebookView() });
    const run = chequebookRun();
    const first = drawWizard(run);

    expect(await first.wizard.findByRole('heading', { name: 'Bring 1 chequebook to 2 xBZZ?' })).toBeInTheDocument();
    const moves = within(first.wizard.getByRole('table', { name: 'Chequebook operations to ask for' }));
    expect(
      moves.getByRole('row', { name: /stage-1-uploader deposit \+0\.5\sxBZZ 1\.5 xBZZ 2 xBZZ/ }),
    ).toBeInTheDocument();
    fireEvent.click(first.wizard.getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(first.context.ask).toHaveBeenCalledTimes(1));
    expect(vi.mocked(first.context.ask).mock.calls[0]![1]).toMatchObject({
      kind: 'chequebooks',
      request: {
        targetPlur: xbzz('2'),
        items: [{ nodeId: 'stage-1:bee', availablePlur: xbzz('1.5') }],
      },
    });
    expect(screen.queryByLabelText('Your password')).not.toBeInTheDocument();
    first.unmount();

    const record = { kind: 'chequebooks' as const, bulkId: CHEQUEBOOK_BULK, items: [makeChequebookItem()] };
    const { wizard } = drawWizard({ ...run, step: 'running', operation: asked(record), actions: [] });
    expect(wizard.getByRole('table', { name: 'Chequebook operations sent' })).toBeInTheDocument();
    expect(wizard.getByText(underWayLine('Apply to 1 chequebook'))).toBeInTheDocument();
  });

  it('says a refusal in its own words, and reads the view again', async () => {
    const fetchMock = serve({ view: () => makeChequebookView() });
    const ask = vi
      .fn<FundingRunsContextValue['ask']>()
      .mockRejectedValue(new Error(EARLIER_CHEQUEBOOK_OPERATIONS_SETTLING));
    const { wizard } = drawWizard(chequebookRun(), { ask });

    fireEvent.click(await wizard.findByRole('button', { name: 'Apply' }));
    expect(await wizard.findByText(EARLIER_CHEQUEBOOK_OPERATIONS_SETTLING)).toBeInTheDocument();
    await waitFor(() => expect(readsOf(fetchMock, '/api/funding')).toBe(2));
  });

  it('fixes the needs afresh with exactly what the deposit lacks once the node is short again', async () => {
    const base = makeChequebookView();
    const view: View = {
      ...base,
      stages: base.stages.map((stage) => ({
        ...stage,
        nodes: stage.nodes.map((node) => (node.nodeId === 'stage-1:bee' ? { ...node, xbzzPlur: xbzz('0.1') } : node)),
      })),
    };
    serve({ view: () => view });
    const { wizard, context } = drawWizard(chequebookRun());

    await waitFor(() => expect(context.fixNeeds).toHaveBeenCalledTimes(1));
    expect(vi.mocked(context.fixNeeds).mock.calls[0]).toEqual([
      RUN_ID,
      [{ nodeId: 'stage-1:bee', fundPlur: xbzz('0.4'), noGas: false }],
    ]);
    expect(wizard.queryByRole('button', { name: 'Apply' })).not.toBeInTheDocument();
    expect(context.ask).not.toHaveBeenCalled();
  });
});

describe('The funding run wizard: Buy new at Run', () => {
  it('says a refusal in the confirm step, reads the view again and prices the batch at the new price', async () => {
    let view = buyView();
    const fetchMock = serve({ view: () => view });
    const ask = vi
      .fn<FundingRunsContextValue['ask']>()
      .mockRejectedValueOnce(new Error('The price of postage moved. Check the new cost, then buy again.'))
      .mockResolvedValueOnce(undefined);
    const { wizard } = drawWizard(buyNewRun(), { ask });

    fireEvent.click(await wizard.findByRole('button', { name: 'Buy for 1.305 xBZZ' }));
    view = { ...buyView(), postage: { ...POSTAGE, pricePerChunkPerBlockPlur: '48000' } };
    expect(
      await wizard.findByText('The price of postage moved. Check the new cost, then buy again.'),
    ).toBeInTheDocument();
    fireEvent.click(await wizard.findByRole('button', { name: 'Buy for 2.609 xBZZ' }));

    await waitFor(() => expect(ask).toHaveBeenCalledTimes(2));
    expect(readsOf(fetchMock, '/api/funding')).toBe(2);
    expect(ask.mock.calls[1]![1]).toMatchObject({ kind: 'batch_purchase', request: { costPlur: '26091926323200000' } });
  });

  it('builds the offer again from the view read after a refusal, so the next ask names the batch the row has now', async () => {
    const replaced = `0x${'77'.repeat(32)}`;
    let view = buyView();
    serve({ view: () => view });
    const ask = vi
      .fn<FundingRunsContextValue['ask']>()
      .mockRejectedValueOnce(new Error('The node has a new batch.'))
      .mockResolvedValueOnce(undefined);
    const { wizard } = drawWizard(buyNewRun(), { ask });

    fireEvent.click(await wizard.findByRole('button', { name: /^Buy for/ }));
    view = buyView(xbzz('100'), makeBatch({ batchId: replaced, usable: false, ttlSeconds: 0 }));
    expect(await wizard.findByText('The node has a new batch.')).toBeInTheDocument();
    fireEvent.click(await wizard.findByRole('button', { name: /^Buy for/ }));

    await waitFor(() => expect(ask).toHaveBeenCalledTimes(2));
    expect(ask.mock.calls[0]![1]).toMatchObject({ request: { replacesBatchId: BATCH.expired } });
    expect(ask.mock.calls[1]![1]).toMatchObject({ request: { replacesBatchId: replaced } });
  });

  it('says so, and buys nothing, once the row offers Buy new no more', async () => {
    serve({ view: () => buyView(xbzz('100'), makeBatch({ batchId: BATCH.expired })) });
    const { wizard, context } = drawWizard(buyNewRun());

    expect(await wizard.findByText(ROW_NO_LONGER_OFFERS)).toBeInTheDocument();
    expect(wizard.queryByRole('button', { name: /^Buy for/ })).not.toBeInTheDocument();
    expect(context.ask).not.toHaveBeenCalled();
  });

  it('fixes the needs afresh with what the batch needs at the fresh price once the node is short again', async () => {
    serve({ view: () => buyView('0') });
    const { wizard, context } = drawWizard(buyNewRun());

    await waitFor(() => expect(context.fixNeeds).toHaveBeenCalledTimes(1));
    expect(vi.mocked(context.fixNeeds).mock.calls[0]).toEqual([
      RUN_ID,
      [{ nodeId: 'stage-1:720p', fundPlur: xbzz('1.436'), noGas: false }],
    ]);
    expect(wizard.queryByRole('button', { name: /^Buy for/ })).not.toBeInTheDocument();
  });
});

describe('The funding run wizard: an archive stamp at Run', () => {
  const stampRun = () =>
    atConfirm({
      kind: 'archive_stamp',
      title: 'Buy an archive stamp',
      choice: { kind: 'archive_stamp', depth: 20, days: 30, label: 'Spring' },
      holds: [],
    });

  it('says a refusal, reads the stamps again and prices the stamp at the terms read then', async () => {
    let stamps = makeArchiveStamps();
    const fetchMock = serve({ stamps: () => stamps });
    const ask = vi
      .fn<FundingRunsContextValue['ask']>()
      .mockRejectedValueOnce(new Error('The price of postage moved.'))
      .mockResolvedValueOnce(undefined);
    const { wizard } = drawWizard(stampRun(), { ask });

    fireEvent.click(await wizard.findByRole('button', { name: 'Buy for 1.305 xBZZ' }));
    const terms = makeArchiveStamps().buy!;
    stamps = makeArchiveStamps({
      buy: { ...terms, postage: { ...terms.postage!, pricePerChunkPerBlockPlur: '48000' } },
    });
    expect(await wizard.findByText('The price of postage moved.')).toBeInTheDocument();
    fireEvent.click(await wizard.findByRole('button', { name: 'Buy for 2.609 xBZZ' }));

    await waitFor(() => expect(ask).toHaveBeenCalledTimes(2));
    expect(readsOf(fetchMock, '/api/archive/stamps')).toBeGreaterThanOrEqual(2);
    expect(ask.mock.calls[1]![1]).toEqual({
      kind: 'archive_stamp',
      request: { depth: 20, days: 30, label: 'Spring', costPlur: '26091926323200000' },
    });
  });

  it('says the manager offers no purchases, and buys nothing', async () => {
    const unavailable = 'The manager offers no stamp purchases now.';
    serve({ stamps: () => makeArchiveStamps({ buy: null, buyUnavailable: unavailable }) });
    const { wizard, context } = drawWizard(stampRun());

    expect(await wizard.findByText(unavailable)).toBeInTheDocument();
    expect(wizard.queryByRole('button', { name: /^Buy for/ })).not.toBeInTheDocument();
    expect(context.ask).not.toHaveBeenCalled();
  });
});

describe('The funding run wizard: what the brand wallet pays for by contract', () => {
  /** A chequebook run at Run that deposits into the main stage gateway's chequebook. */
  function gatewayRun() {
    serve({ view: () => makeChequebookView() });
    return atConfirm({
      kind: 'chequebooks',
      title: 'Apply to 1 chequebook',
      choice: { kind: 'chequebooks', targetPlur: xbzz('2'), nodeIds: ['stage-1:bee-gateway'] },
      holds: [{ kind: 'chequebook', key: 'stage-1:bee-gateway' }],
    });
  }

  async function openPassword(ask: FundingRunsContextValue['ask']) {
    const { wizard } = drawWizard(gatewayRun(), { ask });
    fireEvent.click(await wizard.findByRole('button', { name: 'Apply' }));
    return within(await screen.findByRole('dialog', { name: 'The brand wallet pays for this' }));
  }

  it('asks for the password of the user who presses Run, and sends it with the operation', async () => {
    const ask = vi.fn<FundingRunsContextValue['ask']>(async () => undefined);
    const dialog = await openPassword(ask);
    expect(ask).not.toHaveBeenCalled();

    fireEvent.change(dialog.getByLabelText('Your password'), { target: { value: 'secret' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Run' }));

    await waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    expect(ask.mock.calls[0]![1]).toMatchObject({
      kind: 'chequebooks',
      password: 'secret',
      request: { targetPlur: xbzz('2'), items: [expect.objectContaining({ nodeId: 'stage-1:bee-gateway' })] },
    });
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'The brand wallet pays for this' })).not.toBeInTheDocument(),
    );
  });

  it('says a wrong password and empties the field for another try', async () => {
    const ask = vi
      .fn<FundingRunsContextValue['ask']>()
      .mockRejectedValueOnce(new ApiError('The password is not right.', 'invalid_credentials', 401));
    const dialog = await openPassword(ask);

    const field = dialog.getByLabelText('Your password');
    fireEvent.change(field, { target: { value: 'wrong' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Run' }));

    expect(await dialog.findByText('The password is not right.')).toBeInTheDocument();
    expect(field).toHaveValue('');
  });

  it('asks for nothing when the dialog is closed', async () => {
    const ask = vi.fn<FundingRunsContextValue['ask']>(async () => undefined);
    const dialog = await openPassword(ask);
    fireEvent.click(dialog.getByRole('button', { name: 'close the dialog' }));

    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'The brand wallet pays for this' })).not.toBeInTheDocument(),
    );
    expect(ask).not.toHaveBeenCalled();
  });
});
