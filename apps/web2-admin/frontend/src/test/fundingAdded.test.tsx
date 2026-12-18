/**
 * The batches and chequebooks added by hand, which the brand wallet tops up or deposits into by contract: their groups
 * on the Stamps and Chequebooks tabs, what can be ticked and what it costs whom, adding one, which asks for no
 * password, removing one behind the password, and its comment, which asks for none.
 */
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import {
  addedFundingId,
  FUNDING_ADDED_BATCHES_ADMIN_PATH,
  FUNDING_ADDED_CHEQUEBOOKS_ADMIN_PATH,
  fundingAddedBatchAdminPath,
  fundingAddedChequebookAdminPath,
  XBZZ_DECIMALS,
  type FundingView,
} from '@streaming-monorepo/web2-admin-common';

import {
  addedCommentProblem,
  addedIdProblem,
  addedLabelProblem,
  batchIdDigitsOf,
} from '../components/funding/AddedItems';
import { formatShort, formatUnits } from '../components/funding/amounts';
import {
  byContract,
  checkChequebooks,
  chequebookGroups,
  CONTRACT_PAYER_TEXT,
  DEPOSITS_ONLY_PROBLEM,
  whyNotMovable,
} from '../components/funding/chequebooks';
import {
  ADDED_TOP_UP_ONLY_TEXT,
  batchGroups,
  checkStamps,
  hasTickBox,
  topUpWithMargin,
  whyNoTickBox,
  type StampSelection,
} from '../components/funding/stamps';
import { shortHex } from '../format';
import { FundingPage } from '../pages/FundingPage';
import {
  ADDED_BATCH_ID,
  ADDED_CHEQUEBOOK_ADDRESS,
  BATCH,
  makeAddedBatch,
  makeAddedChequebook,
  makeChequebookView,
  makeStampView,
  WALLET,
  xbzz,
} from './fundingFixtures';
import { fakeFundingRuns, renderWithRuns } from './fundingRunsFake';
import { jsonOk, mockFetch, type Route } from './helpers';

const ADDED_BATCH_NODE = addedFundingId(ADDED_BATCH_ID);
const ADDED_CHEQUEBOOK_NODE = addedFundingId(ADDED_CHEQUEBOOK_ADDRESS);

const stampView = (): FundingView => makeStampView({ addedBatches: [makeAddedBatch()] });
const chequebookView = (): FundingView => makeChequebookView({ addedChequebooks: [makeAddedChequebook()] });

/** A 30-day top-up of the added batch alone. */
const ADDED_TOP_UP: StampSelection = { operation: 'topup', days: '30', steps: 1, ticked: new Set([ADDED_BATCH_ID]) };

/** The Stamps tab's line of what the ticked batches come to, by its whole text. */
const barLine = (text: string) =>
  screen.getByText((_content, element) => element?.tagName === 'P' && element.textContent === text);

/** An amount of xBZZ as a row shows it, and the exact amount its title gives on hover. */
const shownXbzz = (plur: string) => ({
  text: `${formatShort(plur, XBZZ_DECIMALS)} xBZZ`,
  title: `${formatUnits(plur, XBZZ_DECIMALS)} xBZZ`,
});

const addedRowOf = (groups: ReturnType<typeof batchGroups>) => {
  const row = groups.find((group) => group.kind === 'added')?.rows[0];
  if (!row) throw new Error('no added row');
  return row;
};

describe('the added batches, as the Stamps tab reckons them', () => {
  it('lists them last, in a group of their own, with no fill', () => {
    const groups = batchGroups(stampView());
    const added = groups.at(-1);
    expect(added?.title).toBe('Added batches');
    expect(added?.rows.map((row) => [row.node.nodeId, row.node.label, row.batch.fillRatio])).toEqual([
      [ADDED_BATCH_NODE, 'Partner batch', null],
    ]);
  });

  it('ticks one for a top-up without any wallet read, and never for a dilution or once it expired', () => {
    const row = addedRowOf(batchGroups(stampView()));
    expect(row.node.walletAddress).toBeNull();
    expect(hasTickBox(row, 'topup')).toBe(true);
    expect(hasTickBox(row, 'dilute')).toBe(false);
    expect(whyNoTickBox(row, 'dilute')).toBe(ADDED_TOP_UP_ONLY_TEXT);

    const expired = addedRowOf(batchGroups(makeStampView({ addedBatches: [makeAddedBatch({ state: 'expired' })] })));
    expect(hasTickBox(expired, 'topup')).toBe(false);
  });

  it("asks for its top-up by its added id, and counts the brand wallet's for it, no node's", () => {
    const check = checkStamps(stampView(), ADDED_TOP_UP);
    expect(check.lines.map((line) => line.node.nodeId)).toEqual([ADDED_BATCH_NODE]);
    const cost = check.lines[0]?.costPlur ?? null;
    expect(cost).not.toBeNull();
    expect(check.ledgerOf.size).toBe(0);
    // The brand wallet's 12.5 xBZZ, less what the top-up costs.
    expect(check.brandLedger).toEqual({
      costPlur: cost,
      afterPlur: (BigInt(xbzz('12.5')) - BigInt(cost ?? '0')).toString(),
      shortPlur: null,
      fundPlur: null,
      noGas: false,
    });
    expect(check.problems).toEqual([]);
  });

  it('says what the brand wallet lacks for a top-up it cannot pay, which the operation refuses, not the tab', () => {
    const poor = makeStampView({
      addedBatches: [makeAddedBatch()],
      wallet: { address: WALLET, xdaiWei: '0', xbzzPlur: '1' },
    });
    const check = checkStamps(poor, ADDED_TOP_UP);
    const cost = BigInt(check.lines[0]?.costPlur ?? '0');
    expect(check.brandLedger).toMatchObject({ afterPlur: null, shortPlur: (cost - 1n).toString(), noGas: true });
    expect(check.problems).toEqual([]);
  });

  it('has no brand wallet ledger while it was not read, nor for a node’s batch alone', () => {
    const unread = makeStampView({ addedBatches: [makeAddedBatch()], wallet: null });
    expect(checkStamps(unread, ADDED_TOP_UP).brandLedger).toBeNull();
    expect(checkStamps(stampView(), { ...ADDED_TOP_UP, ticked: new Set([BATCH.catalogue]) }).brandLedger).toBeNull();
  });

  it("counts its top-up at its cost in the bar's total: the brand wallet pays it by contract, with no margin", () => {
    // 1.30459631616 xBZZ, rounded up to three decimals, and no margin while no node's batch is ticked.
    expect(topUpWithMargin(checkStamps(stampView(), ADDED_TOP_UP))).toEqual({
      totalPlur: xbzz('1.305'),
      marginPlur: null,
    });
    // With the catalogue's batch: its node's 1.30459631616 with the margin, 1.436 as the wizard sends it, and the
    // added batch's 1.30459631616, rounded up. The margin is the catalogue node's alone.
    const both = checkStamps(stampView(), { ...ADDED_TOP_UP, ticked: new Set([BATCH.catalogue, ADDED_BATCH_ID]) });
    expect(topUpWithMargin(both)).toEqual({ totalPlur: xbzz('2.741'), marginPlur: xbzz('0.13140368384') });
  });
});

describe('the added and gateway chequebooks, as the Chequebooks tab reckons them', () => {
  it('lists the added ones last, in a group of their own, deposited into by the brand wallet', () => {
    const groups = chequebookGroups(chequebookView());
    const added = groups.at(-1);
    expect(added?.title).toBe('Added chequebooks');
    expect(added?.rows.map((node) => [node.nodeId, node.label, node.chequebook?.totalPlur])).toEqual([
      [ADDED_CHEQUEBOOK_NODE, 'Partner chequebook', xbzz('1')],
    ]);
    expect(added?.rows.every(byContract)).toBe(true);
    expect(added?.rows.map(whyNotMovable)).toEqual([null]);
  });

  it('keeps the comment of each added one that has one, by its node id', () => {
    const view = makeChequebookView({
      addedChequebooks: [
        makeAddedChequebook({ comment: 'Viewer node' }),
        makeAddedChequebook({ address: '0x2222222222222222222222222222222222222222', label: 'Other' }),
      ],
    });
    expect([...(chequebookGroups(view).at(-1)?.comments ?? [])]).toEqual([[ADDED_CHEQUEBOOK_NODE, 'Viewer node']]);
  });

  it("deposits into one against its total, and into a gateway's, with the brand wallet's counted and no node's", () => {
    const check = checkChequebooks(chequebookView(), {
      target: '2',
      ticked: new Set([ADDED_CHEQUEBOOK_NODE, 'stage-1:bee-gateway']),
    });
    expect(check.lines.map((line) => [line.node.nodeId, line.move])).toEqual([
      ['stage-1:bee-gateway', { direction: 'deposit', amountPlur: xbzz('1') }],
      [ADDED_CHEQUEBOOK_NODE, { direction: 'deposit', amountPlur: xbzz('1') }],
    ]);
    expect(check.ledgerOf.size).toBe(0);
    // Both deposits, 1 xBZZ each, from the brand wallet's 12.5.
    expect(check.brandLedger).toEqual({ afterPlur: xbzz('10.5'), shortPlur: null, fundPlur: null, noGas: false });
    expect(check.problems).toEqual([]);
  });

  it('refuses a target under its balance: only its own node withdraws', () => {
    const view = makeChequebookView({ addedChequebooks: [makeAddedChequebook({ totalPlur: xbzz('3') })] });
    const check = checkChequebooks(view, { target: '2', ticked: new Set([ADDED_CHEQUEBOOK_NODE]) });
    expect(check.problems).toContain(DEPOSITS_ONLY_PROBLEM('Partner chequebook'));
  });

  it('has no tick box for one whose total was not read', () => {
    const view = makeChequebookView({
      addedChequebooks: [makeAddedChequebook({ totalPlur: null, readError: 'The chain did not answer.' })],
    });
    const node = chequebookGroups(view).at(-1)?.rows[0];
    expect(node && whyNotMovable(node)).not.toBeNull();
  });
});

describe('what an added item is typed as', () => {
  it('takes a batch id of 64 hex digits and an address of 40, and a label of a reasonable length', () => {
    expect(addedIdProblem('batch', ADDED_BATCH_ID)).toBeNull();
    expect(addedIdProblem('batch', ADDED_BATCH_ID.slice(2))).toBeNull();
    expect(addedIdProblem('batch', ADDED_CHEQUEBOOK_ADDRESS)).toMatch(/64 hex digits/);
    expect(addedIdProblem('chequebook', ADDED_CHEQUEBOOK_ADDRESS)).toBeNull();
    expect(addedIdProblem('chequebook', '0x12')).toMatch(/40 hex digits/);
    expect(addedIdProblem('batch', '')).toBeNull();
    expect(addedLabelProblem('Partner')).toBeNull();
    expect(addedLabelProblem('x'.repeat(1000))).toMatch(/characters at most/);
    expect(addedCommentProblem('')).toBeNull();
    expect(addedCommentProblem(` ${'x'.repeat(120)} `)).toBeNull();
    expect(addedCommentProblem('x'.repeat(121))).toBe('A comment is 120 characters at most.');
  });

  it("keeps a batch id's digits without the 0x its field shows, typed or pasted", () => {
    const digits = 'ab'.repeat(32);
    expect(batchIdDigitsOf(digits)).toBe(digits);
    expect(batchIdDigitsOf(`0x${digits}`)).toBe(digits);
    expect(batchIdDigitsOf(` 0X${digits.toUpperCase()}\n`)).toBe(digits.toUpperCase());
    // Typed by hand, a lone 0 stays, and the 0x a typed x then makes of it goes.
    expect(batchIdDigitsOf('0')).toBe('0');
    expect(batchIdDigitsOf('0x')).toBe('');
    // Only at the front: a 0x further in stays, and the check refuses the id.
    expect(batchIdDigitsOf(`ab0x${digits}`)).toBe(`ab0x${digits}`);
    expect(addedIdProblem('batch', `ab0x${digits}`)).toMatch(/64 hex digits/);
  });
});

/** The funding view, and the add, remove and comment routes, which record what they were sent. */
function serve(view: () => FundingView, sent: { method: string; path: string; body: unknown }[]) {
  const record =
    (method: string, path: string, status: number): Route['respond'] =>
    (init) => {
      sent.push({ method, path, body: JSON.parse(String(init?.body ?? '{}')) });
      return status === 204 ? new Response(null, { status }) : jsonOk({}, status);
    };
  return mockFetch([
    { path: '/api/funding', respond: () => jsonOk(view()) },
    {
      method: 'POST',
      path: FUNDING_ADDED_BATCHES_ADMIN_PATH,
      respond: record('POST', FUNDING_ADDED_BATCHES_ADMIN_PATH, 201),
    },
    {
      method: 'DELETE',
      path: fundingAddedBatchAdminPath(ADDED_BATCH_ID),
      respond: record('DELETE', fundingAddedBatchAdminPath(ADDED_BATCH_ID), 204),
    },
    {
      method: 'POST',
      path: FUNDING_ADDED_CHEQUEBOOKS_ADMIN_PATH,
      respond: record('POST', FUNDING_ADDED_CHEQUEBOOKS_ADMIN_PATH, 201),
    },
    {
      method: 'DELETE',
      path: fundingAddedChequebookAdminPath(ADDED_CHEQUEBOOK_ADDRESS),
      respond: record('DELETE', fundingAddedChequebookAdminPath(ADDED_CHEQUEBOOK_ADDRESS), 204),
    },
    {
      method: 'PATCH',
      path: fundingAddedBatchAdminPath(ADDED_BATCH_ID),
      respond: record('PATCH', fundingAddedBatchAdminPath(ADDED_BATCH_ID), 200),
    },
    {
      method: 'PATCH',
      path: fundingAddedChequebookAdminPath(ADDED_CHEQUEBOOK_ADDRESS),
      respond: record('PATCH', fundingAddedChequebookAdminPath(ADDED_CHEQUEBOOK_ADDRESS), 200),
    },
  ]);
}

async function openTab(name: 'Stamps' | 'Chequebooks') {
  renderWithRuns(<FundingPage />, fakeFundingRuns());
  fireEvent.click(screen.getByRole('tab', { name }));
  await screen.findByRole('heading', { name: 'Main stage' });
}

const typePassword = (dialog: ReturnType<typeof within>) =>
  fireEvent.change(dialog.getByLabelText('Your password'), { target: { value: 'secret' } });

describe('the Stamps tab: added batches', () => {
  it('lists an added batch with its label and no line under it while it has no comment, and adds one without the password', async () => {
    const sent: { method: string; path: string; body: unknown }[] = [];
    serve(stampView, sent);
    await openTab('Stamps');

    const table = within(screen.getByRole('table', { name: 'Added batches' }));
    expect(table.getByText('Partner batch')).toBeInTheDocument();
    expect(table.queryByText(/pays for it by contract/)).not.toBeInTheDocument();
    // With no comment, the pencil and the trash end the label's line, as a node's chip ends its address line.
    const lastLine = table
      .getByRole('button', { name: 'Edit the added batch Partner batch' })
      .closest('div')?.parentElement;
    expect(lastLine).toContainElement(table.getByText('Partner batch'));
    expect(lastLine).toContainElement(table.getByRole('button', { name: 'Remove the added batch Partner batch' }));
    expect(table.getByRole('checkbox', { name: 'Top up the added batch Partner batch' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Add batch' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Add a batch' }));
    expect(dialog.queryByLabelText('Your password')).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Add a batch' }).querySelector('input[type="password"]')).toBeNull();
    expect(dialog.getByLabelText('Batch id')).toHaveFocus();
    // The field shows the 0x itself, before the digits.
    expect(dialog.getByText('0x')).toBeInTheDocument();
    fireEvent.click(dialog.getByRole('button', { name: 'Add' }));
    expect(await dialog.findByText('Type the batch id and a label.')).toBeInTheDocument();
    expect(sent).toHaveLength(0);

    fireEvent.change(dialog.getByLabelText('Batch id'), { target: { value: `0x${'be'.repeat(32)}` } });
    // A pasted 0x goes, since the field shows its own.
    expect(dialog.getByLabelText('Batch id')).toHaveValue('be'.repeat(32));
    fireEvent.change(dialog.getByLabelText('Label'), { target: { value: ' Event batch ' } });
    fireEvent.change(dialog.getByLabelText('Comment'), { target: { value: '  Paid by the events team ' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Add' }));

    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({
      method: 'POST',
      path: FUNDING_ADDED_BATCHES_ADMIN_PATH,
      body: {
        batchId: `0x${'be'.repeat(32)}`,
        label: 'Event batch',
        comment: 'Paid by the events team',
      },
    });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Add a batch' })).not.toBeInTheDocument());
  });

  it('adds a batch id pasted as a Bee node prints it, without the 0x, and sends it with the 0x', async () => {
    const sent: { method: string; path: string; body: unknown }[] = [];
    serve(stampView, sent);
    await openTab('Stamps');

    fireEvent.click(screen.getByRole('button', { name: 'Add batch' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Add a batch' }));
    fireEvent.change(dialog.getByLabelText('Batch id'), { target: { value: 'cd'.repeat(32) } });
    expect(dialog.getByLabelText('Batch id')).toHaveValue('cd'.repeat(32));
    expect(dialog.queryByText('A batch id is 64 hex digits.')).not.toBeInTheDocument();
    fireEvent.change(dialog.getByLabelText('Label'), { target: { value: 'Gateway chat' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Add' }));

    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({
      method: 'POST',
      path: FUNDING_ADDED_BATCHES_ADMIN_PATH,
      body: { batchId: `0x${'cd'.repeat(32)}`, label: 'Gateway chat', comment: null },
    });
  });

  it("shows what the brand wallet holds after a ticked added batch's top-up, named under it", async () => {
    serve(stampView, []);
    await openTab('Stamps');
    const table = within(screen.getByRole('table', { name: 'Added batches' }));
    fireEvent.click(table.getByRole('checkbox', { name: 'Top up the added batch Partner batch' }));

    const row = within(table.getByText('Partner batch').closest('tr') as HTMLElement);
    const after = shownXbzz(checkStamps(stampView(), ADDED_TOP_UP).brandLedger?.afterPlur ?? '');
    expect(row.getByTitle(after.title)).toHaveTextContent(after.text);
    expect(row.getByText('Brand wallet')).toBeInTheDocument();
  });

  it("says a ticked added batch's top-up at its cost, and the margin of a node's batch alone", async () => {
    serve(stampView, []);
    await openTab('Stamps');
    const table = within(screen.getByRole('table', { name: 'Added batches' }));
    fireEvent.click(table.getByRole('checkbox', { name: 'Top up the added batch Partner batch' }));
    expect(barLine('To top up: 1 batch, 30 days more each, 1.305 xBZZ in all.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('checkbox', { name: 'Top up the batch of catalogue-node' }));
    expect(
      barLine('To top up: 2 batches, 30 days more each, 2.741 xBZZ in all (with 0.131 xBZZ margin).'),
    ).toBeInTheDocument();
  });

  it('shows the comment under the label, and sets, changes and clears it with the pencil, asking no password', async () => {
    const sent: { method: string; path: string; body: unknown }[] = [];
    serve(() => makeStampView({ addedBatches: [makeAddedBatch({ comment: 'Gateway batch' })] }), sent);
    await openTab('Stamps');

    const table = within(screen.getByRole('table', { name: 'Added batches' }));
    // The card of a node's: the label, then the comment as its grey caption, whole on hover, which the pencil and the
    // trash end. The batch id stays on the batch line above.
    const comment = table.getByText('Gateway batch');
    expect(comment).toHaveAttribute('title', 'Gateway batch');
    expect(table.getByText('Partner batch').compareDocumentPosition(comment)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    const lastLine = table
      .getByRole('button', { name: 'Edit the added batch Partner batch' })
      .closest('div')?.parentElement;
    expect(lastLine).toContainElement(comment);
    expect(lastLine).not.toContainElement(table.getByText('Partner batch'));
    expect(table.getByText(shortHex(ADDED_BATCH_ID))).toHaveAttribute('title', ADDED_BATCH_ID);
    // The pencil stands beside the trash button of each added batch, and of nothing else.
    expect(screen.getAllByRole('button', { name: /^Edit the added / })).toHaveLength(1);

    fireEvent.click(table.getByRole('button', { name: 'Edit the added batch Partner batch' }));
    let dialog = within(await screen.findByRole('dialog', { name: 'Edit Partner batch' }));
    expect(dialog.queryByLabelText('Your password')).not.toBeInTheDocument();
    expect(dialog.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
    expect(dialog.getByLabelText('Label')).toHaveValue('Partner batch');
    expect(dialog.getByLabelText('Comment')).toHaveValue('Gateway batch');
    fireEvent.change(dialog.getByLabelText('Comment'), { target: { value: 'x'.repeat(121) } });
    expect(dialog.getByText('A comment is 120 characters at most.')).toBeInTheDocument();
    expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(dialog.getByLabelText('Comment'), { target: { value: ' Second gateway ' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({
      method: 'PATCH',
      path: fundingAddedBatchAdminPath(ADDED_BATCH_ID),
      body: { comment: 'Second gateway' },
    });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit Partner batch' })).not.toBeInTheDocument());

    fireEvent.click(table.getByRole('button', { name: 'Edit the added batch Partner batch' }));
    dialog = within(await screen.findByRole('dialog', { name: 'Edit Partner batch' }));
    fireEvent.change(dialog.getByLabelText('Comment'), { target: { value: '   ' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]?.body).toEqual({ comment: null });
  });

  it('renames an added batch with the pencil, sending the label alone or with the comment, and nothing unchanged', async () => {
    const sent: { method: string; path: string; body: unknown }[] = [];
    serve(() => makeStampView({ addedBatches: [makeAddedBatch({ label: 'operator', comment: 'Chat' })] }), sent);
    await openTab('Stamps');

    const table = within(screen.getByRole('table', { name: 'Added batches' }));
    fireEvent.mouseOver(table.getByRole('button', { name: 'Edit the added batch operator' }));
    expect((await screen.findByRole('tooltip')).textContent).toBe('Edit');
    fireEvent.click(table.getByRole('button', { name: 'Edit the added batch operator' }));
    let dialog = within(await screen.findByRole('dialog', { name: 'Edit operator' }));

    // Saved unchanged, it sends nothing and closes.
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit operator' })).not.toBeInTheDocument());
    expect(sent).toEqual([]);

    fireEvent.click(table.getByRole('button', { name: 'Edit the added batch operator' }));
    dialog = within(await screen.findByRole('dialog', { name: 'Edit operator' }));
    fireEvent.change(dialog.getByLabelText('Label'), { target: { value: 'x'.repeat(65) } });
    expect(dialog.getByText('A label is 64 characters at most.')).toBeInTheDocument();
    expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(dialog.getByLabelText('Label'), { target: { value: '   ' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }));
    expect(await dialog.findByText('Type a label.')).toBeInTheDocument();
    expect(sent).toEqual([]);
    fireEvent.change(dialog.getByLabelText('Label'), { target: { value: ' Gateway ' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({
      method: 'PATCH',
      path: fundingAddedBatchAdminPath(ADDED_BATCH_ID),
      body: { label: 'Gateway' },
    });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit operator' })).not.toBeInTheDocument());

    fireEvent.click(table.getByRole('button', { name: 'Edit the added batch operator' }));
    dialog = within(await screen.findByRole('dialog', { name: 'Edit operator' }));
    fireEvent.change(dialog.getByLabelText('Label'), { target: { value: 'Events' } });
    fireEvent.change(dialog.getByLabelText('Comment'), { target: { value: 'Paid by the events team' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]?.body).toEqual({ label: 'Events', comment: 'Paid by the events team' });
  });

  it('removes an added batch behind the password', async () => {
    const sent: { method: string; path: string; body: unknown }[] = [];
    serve(stampView, sent);
    await openTab('Stamps');

    fireEvent.click(screen.getByRole('button', { name: 'Remove the added batch Partner batch' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Remove Partner batch from the list?' }));
    expect(dialog.getByText(/Nothing changes on the chain/)).toBeInTheDocument();
    typePassword(dialog);
    fireEvent.click(dialog.getByRole('button', { name: 'Remove' }));

    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({
      method: 'DELETE',
      path: fundingAddedBatchAdminPath(ADDED_BATCH_ID),
      body: { password: 'secret' },
    });
  });
});

describe('the Chequebooks tab: added chequebooks', () => {
  it('lists an added chequebook with its total and who pays, and adds one without the password', async () => {
    const sent: { method: string; path: string; body: unknown }[] = [];
    serve(chequebookView, sent);
    await openTab('Chequebooks');

    const table = within(screen.getByRole('table', { name: 'Chequebooks of Added chequebooks' }));
    const row = within(table.getByText('Partner chequebook').closest('tr') as HTMLElement);
    expect(row.getByText(shortHex(ADDED_CHEQUEBOOK_ADDRESS))).toHaveAttribute('title', ADDED_CHEQUEBOOK_ADDRESS);
    expect(row.getByRole('button', { name: 'copy chequebook address' })).toBeInTheDocument();
    expect(row.queryByText(CONTRACT_PAYER_TEXT)).not.toBeInTheDocument();
    expect(row.getByText('Total')).toBeInTheDocument();
    expect(row.queryByText('Available')).not.toBeInTheDocument();
    expect(row.getByText('Brand wallet')).toBeInTheDocument();
    expect(
      row.getByRole('checkbox', { name: 'Bring the chequebook of Partner chequebook to the target' }),
    ).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Add chequebook' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Add a chequebook' }));
    expect(dialog.queryByLabelText('Your password')).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Add a chequebook' }).querySelector('input[type="password"]')).toBeNull();
    // An address is typed with its 0x, as Bee prints a chequebook's address, so its field shows none of its own.
    expect(dialog.queryByText('0x')).not.toBeInTheDocument();
    fireEvent.change(dialog.getByLabelText('Chequebook address'), {
      target: { value: '0x2222222222222222222222222222222222222222' },
    });
    fireEvent.change(dialog.getByLabelText('Label'), { target: { value: 'Event chequebook' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Add' }));

    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({
      method: 'POST',
      path: FUNDING_ADDED_CHEQUEBOOKS_ADMIN_PATH,
      body: {
        address: '0x2222222222222222222222222222222222222222',
        label: 'Event chequebook',
        comment: null,
      },
    });
  });

  it("shows what the brand wallet holds after a ticked added chequebook's deposit, named under it", async () => {
    serve(chequebookView, []);
    await openTab('Chequebooks');
    fireEvent.change(screen.getByRole('textbox', { name: 'Target' }), { target: { value: '2' } });
    const table = within(screen.getByRole('table', { name: 'Chequebooks of Added chequebooks' }));
    fireEvent.click(table.getByRole('checkbox', { name: 'Bring the chequebook of Partner chequebook to the target' }));

    // Its total of 1 xBZZ brought to 2: the brand wallet's 12.5 less the deposit of 1.
    const row = within(table.getByText('Partner chequebook').closest('tr') as HTMLElement);
    const after = shownXbzz(xbzz('11.5'));
    expect(row.getByTitle(after.title)).toHaveTextContent(after.text);
    // Who pays in the wallet column, and whose wallet the estimate is under it.
    expect(row.getAllByText('Brand wallet')).toHaveLength(2);
  });

  it('shows the comment in place of the sentence on who pays, and changes it with the pencil, asking no password', async () => {
    const sent: { method: string; path: string; body: unknown }[] = [];
    serve(() => makeChequebookView({ addedChequebooks: [makeAddedChequebook({ comment: 'Viewer node' })] }), sent);
    await openTab('Chequebooks');

    const table = within(screen.getByRole('table', { name: 'Chequebooks of Added chequebooks' }));
    const row = within(table.getByText('Partner chequebook').closest('tr') as HTMLElement);
    expect(row.getByText('Viewer node')).toBeInTheDocument();
    // A node's card: the label, the comment as its caption, then the address with its copy button, and the pencil and
    // the trash where a node's chip sits.
    const address = row.getByText(shortHex(ADDED_CHEQUEBOOK_ADDRESS));
    expect(row.getByText('Viewer node').compareDocumentPosition(address)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    const addressLine = row
      .getByRole('button', { name: 'Edit the added chequebook Partner chequebook' })
      .closest('div')?.parentElement;
    expect(addressLine).toContainElement(address);
    expect(addressLine).toContainElement(row.getByRole('button', { name: 'copy chequebook address' }));
    expect(addressLine).toContainElement(
      row.getByRole('button', { name: 'Remove the added chequebook Partner chequebook' }),
    );
    expect(addressLine).not.toContainElement(row.getByText('Viewer node'));
    expect(row.queryByText(CONTRACT_PAYER_TEXT)).not.toBeInTheDocument();
    expect(row.getByText('Brand wallet')).toBeInTheDocument();
    // A gateway's chequebook keeps the sentence, and has no pencil.
    expect(screen.getByText(CONTRACT_PAYER_TEXT)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /^Edit the added / })).toHaveLength(1);

    fireEvent.click(row.getByRole('button', { name: 'Edit the added chequebook Partner chequebook' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Edit Partner chequebook' }));
    expect(dialog.queryByLabelText('Your password')).not.toBeInTheDocument();
    expect(dialog.getByLabelText('Comment')).toHaveValue('Viewer node');
    fireEvent.change(dialog.getByLabelText('Label'), { target: { value: 'Viewer' } });
    fireEvent.change(dialog.getByLabelText('Comment'), { target: { value: 'Second viewer' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({
      method: 'PATCH',
      path: fundingAddedChequebookAdminPath(ADDED_CHEQUEBOOK_ADDRESS),
      body: { label: 'Viewer', comment: 'Second viewer' },
    });
  });

  it('removes an added chequebook behind the password', async () => {
    const sent: { method: string; path: string; body: unknown }[] = [];
    serve(chequebookView, sent);
    await openTab('Chequebooks');

    fireEvent.click(screen.getByRole('button', { name: 'Remove the added chequebook Partner chequebook' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Remove Partner chequebook from the list?' }));
    typePassword(dialog);
    fireEvent.click(dialog.getByRole('button', { name: 'Remove' }));

    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({
      method: 'DELETE',
      path: fundingAddedChequebookAdminPath(ADDED_CHEQUEBOOK_ADDRESS),
      body: { password: 'secret' },
    });
  });
});
