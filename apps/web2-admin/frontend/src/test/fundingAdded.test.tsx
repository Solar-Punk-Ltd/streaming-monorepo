/**
 * The batches and chequebooks added by hand, which the brand wallet tops up or deposits into by contract: their groups
 * on the Stamps and Chequebooks tabs, what can be ticked and what it costs whom, and adding and removing one behind the
 * password.
 */
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import {
  addedFundingId,
  FUNDING_ADDED_BATCHES_ADMIN_PATH,
  FUNDING_ADDED_CHEQUEBOOKS_ADMIN_PATH,
  fundingAddedBatchAdminPath,
  fundingAddedChequebookAdminPath,
  type FundingView,
} from '@streaming-monorepo/web2-admin-common';

import { addedIdProblem, addedLabelProblem } from '../components/funding/AddedItems';
import {
  byContract,
  checkChequebooks,
  chequebookGroups,
  CONTRACT_PAYER_TEXT,
  DEPOSITS_ONLY_PROBLEM,
  whyNotMovable,
} from '../components/funding/chequebooks';
import {
  ADDED_PAYER_TEXT,
  ADDED_TOP_UP_ONLY_TEXT,
  batchGroups,
  checkStamps,
  hasTickBox,
  whyNoTickBox,
} from '../components/funding/stamps';
import { FundingPage } from '../pages/FundingPage';
import {
  ADDED_BATCH_ID,
  ADDED_CHEQUEBOOK_ADDRESS,
  makeAddedBatch,
  makeAddedChequebook,
  makeChequebookView,
  makeStampView,
  xbzz,
} from './fundingFixtures';
import { fakeFundingRuns, renderWithRuns } from './fundingRunsFake';
import { jsonOk, mockFetch, type Route } from './helpers';

const ADDED_BATCH_NODE = addedFundingId(ADDED_BATCH_ID);
const ADDED_CHEQUEBOOK_NODE = addedFundingId(ADDED_CHEQUEBOOK_ADDRESS);

const stampView = (): FundingView => makeStampView({ addedBatches: [makeAddedBatch()] });
const chequebookView = (): FundingView => makeChequebookView({ addedChequebooks: [makeAddedChequebook()] });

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

  it("asks for its top-up by its added id, and counts no node's wallet for it", () => {
    const check = checkStamps(stampView(), {
      operation: 'topup',
      days: '30',
      steps: 1,
      ticked: new Set([ADDED_BATCH_ID]),
    });
    expect(check.lines.map((line) => line.node.nodeId)).toEqual([ADDED_BATCH_NODE]);
    expect(check.lines[0]?.costPlur).not.toBeNull();
    expect(check.ledgerOf.size).toBe(0);
    expect(check.problems).toEqual([]);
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

  it("deposits into one against its total, and into a gateway's, with no node's wallet counted", () => {
    const check = checkChequebooks(chequebookView(), {
      target: '2',
      ticked: new Set([ADDED_CHEQUEBOOK_NODE, 'stage-1:bee-gateway']),
    });
    expect(check.lines.map((line) => [line.node.nodeId, line.move])).toEqual([
      ['stage-1:bee-gateway', { direction: 'deposit', amountPlur: xbzz('1') }],
      [ADDED_CHEQUEBOOK_NODE, { direction: 'deposit', amountPlur: xbzz('1') }],
    ]);
    expect(check.ledgerOf.size).toBe(0);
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
    expect(addedIdProblem('batch', ADDED_CHEQUEBOOK_ADDRESS)).toMatch(/64 hex digits/);
    expect(addedIdProblem('chequebook', ADDED_CHEQUEBOOK_ADDRESS)).toBeNull();
    expect(addedIdProblem('chequebook', '0x12')).toMatch(/40 hex digits/);
    expect(addedIdProblem('batch', '')).toBeNull();
    expect(addedLabelProblem('Partner')).toBeNull();
    expect(addedLabelProblem('x'.repeat(1000))).toMatch(/characters at most/);
  });
});

/** The funding view, and the add and remove routes, which record what they were sent. */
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
  it('lists an added batch with its label and who pays for it, and adds one behind the password', async () => {
    const sent: { method: string; path: string; body: unknown }[] = [];
    serve(stampView, sent);
    await openTab('Stamps');

    const table = within(screen.getByRole('table', { name: 'Added batches' }));
    expect(table.getByText('Partner batch')).toBeInTheDocument();
    expect(table.getByText(ADDED_PAYER_TEXT)).toBeInTheDocument();
    expect(table.getByRole('checkbox', { name: 'Top up the added batch Partner batch' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Add batch' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Add a batch' }));
    fireEvent.change(dialog.getByLabelText('Batch id'), { target: { value: `0x${'be'.repeat(32)}` } });
    fireEvent.change(dialog.getByLabelText('Label'), { target: { value: ' Event batch ' } });
    typePassword(dialog);
    fireEvent.click(dialog.getByRole('button', { name: 'Add' }));

    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({
      method: 'POST',
      path: FUNDING_ADDED_BATCHES_ADMIN_PATH,
      body: { password: 'secret', batchId: `0x${'be'.repeat(32)}`, label: 'Event batch' },
    });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Add a batch' })).not.toBeInTheDocument());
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
  it('lists an added chequebook with its total and who pays, and adds one behind the password', async () => {
    const sent: { method: string; path: string; body: unknown }[] = [];
    serve(chequebookView, sent);
    await openTab('Chequebooks');

    const table = within(screen.getByRole('table', { name: 'Chequebooks of Added chequebooks' }));
    const row = within(table.getByText('Partner chequebook').closest('tr') as HTMLElement);
    expect(row.getByText(CONTRACT_PAYER_TEXT)).toBeInTheDocument();
    expect(row.getByText('Total')).toBeInTheDocument();
    expect(row.queryByText('Available')).not.toBeInTheDocument();
    expect(row.getByText('Brand wallet')).toBeInTheDocument();
    expect(
      row.getByRole('checkbox', { name: 'Bring the chequebook of Partner chequebook to the target' }),
    ).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Add chequebook' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Add a chequebook' }));
    fireEvent.change(dialog.getByLabelText('Chequebook address'), {
      target: { value: '0x2222222222222222222222222222222222222222' },
    });
    fireEvent.change(dialog.getByLabelText('Label'), { target: { value: 'Event chequebook' } });
    typePassword(dialog);
    fireEvent.click(dialog.getByRole('button', { name: 'Add' }));

    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({
      method: 'POST',
      path: FUNDING_ADDED_CHEQUEBOOKS_ADMIN_PATH,
      body: { password: 'secret', address: '0x2222222222222222222222222222222222222222', label: 'Event chequebook' },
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
