import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import {
  FUNDING_HISTORY_KIND_NAMES,
  fundingHistorySearch,
  type FundingHistoryKind,
  type FundingHistoryView,
} from '@streaming-monorepo/web2-admin-common';

import { EXPLORER_TX_URL } from '../components/funding/balance';
import { historyFrom, historyTo } from '../components/funding/history';
import { HistoryTab } from '../components/funding/HistoryTab';
import { formatDateTime } from '../dateUtil';
import { shortHex } from '../format';
import { FundingPage } from '../pages/FundingPage';
import { makeView } from './fundingFixtures';
import {
  BATCH_OLD,
  HISTORY_LINES,
  historyLine,
  makeHistoryView,
  NODE_ADDRESS,
  TX_SEND,
} from './fundingHistoryFixtures';
import { jsonError, jsonOk, mockFetch, renderWithProviders, waitForPageHandedBack } from './helpers';

const HISTORY = '/api/funding/history';

/**
 * The history route, answering each request with what `answer` gives for its whole URL, query string and all. The
 * answer is read from the call the mock recorded, which is the request being answered.
 */
function serve(answer: (url: string) => FundingHistoryView | Response) {
  const fetchMock = mockFetch([
    { path: '/api/funding', respond: () => jsonOk(makeView()) },
    {
      path: HISTORY,
      respond: () => {
        const answered = answer(String(fetchMock.mock.calls.at(-1)?.[0]));
        return 'ok' in answered ? answered : jsonOk(answered);
      },
    },
  ]);
  return fetchMock;
}

/** The history URLs the tab asked for, in order. */
const asked = (fetchMock: ReturnType<typeof mockFetch>) =>
  fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith(HISTORY));

const row = (id: string) => within(document.querySelector(`[data-line="${id}"]`) as HTMLElement);

async function openLines() {
  renderWithProviders(<HistoryTab />);
  await screen.findByRole('table', { name: 'Funding history' });
}

/** Opens a line's details in their modal, after closing one already open, and answers what the modal shows. */
async function openDetail(kind: FundingHistoryKind) {
  const shown = screen.queryByRole('dialog');
  if (shown) {
    fireEvent.click(within(shown).getByRole('button', { name: 'close the dialog' }));
    await waitForPageHandedBack();
  }
  fireEvent.click(row(historyLine(kind).id).getByRole('button', { name: 'Details' }));
  return within(await screen.findByRole('dialog', { name: FUNDING_HISTORY_KIND_NAMES[kind] }));
}

/** The lines on screen, by their ids, top to bottom. */
const lineOrder = () => [...document.querySelectorAll('[data-line]')].map((tr) => tr.getAttribute('data-line'));

describe('the History tab', () => {
  it('is the fifth tab of the Funding page, and opens with the first page of everything, the newest first', async () => {
    const fetchMock = serve(() => makeHistoryView());
    renderWithProviders(<FundingPage />);
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
      'Balance',
      'Stamps',
      'Chequebooks',
      'Auto top-up',
      'History',
    ]);

    fireEvent.click(screen.getByRole('tab', { name: 'History' }));
    await screen.findByRole('table', { name: 'Funding history' });
    expect(asked(fetchMock)).toEqual([HISTORY]);
    // The newest first, by the Date column, with no order buttons of its own.
    expect(screen.getByRole('columnheader', { name: 'Date' })).toHaveAttribute('aria-sort', 'descending');
    expect(screen.queryByRole('button', { name: 'Newest first' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Oldest first' })).not.toBeInTheDocument();
  });

  it('names its columns Date, Action, Target, Amount, Executing user, Result and Transaction', async () => {
    serve(() => makeHistoryView());
    await openLines();

    expect(screen.getAllByRole('columnheader').map((header) => header.textContent)).toEqual([
      'Date',
      'Action',
      'Target',
      'Amount',
      'Executing user',
      'Result',
      'Transaction',
      '',
    ]);
  });

  it('shows a line of each kind with its date, action, target, amount, executing user and result', async () => {
    serve(() => makeHistoryView());
    await openLines();

    for (const line of HISTORY_LINES) {
      const cells = row(line.id);
      expect(cells.getByText(formatDateTime(line.at))).toBeInTheDocument();
      expect(cells.getByText(FUNDING_HISTORY_KIND_NAMES[line.kind])).toBeInTheDocument();
      expect(cells.getByText(line.actor.name)).toBeInTheDocument();
    }
    // The target: the node, and under it the address the action was on, a send's wallet or the stamp's batch.
    expect(row('transfer:t1').getByText('Stage one 360p')).toBeInTheDocument();
    expect(row('transfer:t1').getByText(`(${shortHex(NODE_ADDRESS)})`)).toBeInTheDocument();
    expect(row('stamp:s1').getByText('Stage one 360p')).toBeInTheDocument();
    expect(
      row('stamp:s1').getByText(`(${shortHex(historyLine('stamp_topup').stamp?.batchId ?? '')})`),
    ).toBeInTheDocument();
    expect(row('audit:2').getByText('2 stamps')).toBeInTheDocument();
    // Amounts to two decimals, the exact one on hover.
    expect(row('transfer:t1').getByText('0.25 xDAI')).toBeInTheDocument();
    expect(row('purchase:p1').getByText('1.25 xBZZ')).toBeInTheDocument();
    expect(row('stamp:s1').getByText('0.30 xBZZ')).toHaveAttribute('title', '0.3 xBZZ');
    expect(row('chequebook:c1').getByText('1.00 xBZZ')).toBeInTheDocument();
    expect(row('chequebook:c2').getByText('0.50 xBZZ')).toBeInTheDocument();
    expect(row('stamp:s2').getByText('—')).toBeInTheDocument();
    // Results in one word.
    expect(row('transfer:t1').getByText('Success')).toBeInTheDocument();
    expect(row('stamp:s1').getByText('Auto top-up')).toBeInTheDocument();
    expect(row('stamp:s1').getByText('Pending')).toBeInTheDocument();
    expect(row('chequebook:c1').getByText('Unknown')).toBeInTheDocument();
  });

  it('says Failure alone in the table, and why in the details', async () => {
    serve(() => makeHistoryView());
    await openLines();

    expect(row('purchase:p1').getByText('Failure')).toBeInTheDocument();
    expect(row('purchase:p1').queryByText(/too little/)).not.toBeInTheDocument();
    expect(row('audit:5').queryByText('The manager could not be read.')).not.toBeInTheDocument();

    const buy = await openDetail('stamp_buy');
    expect(buy.getByText('Result').nextSibling).toHaveTextContent('Failure');
    expect(buy.getByText('Why it failed').nextSibling).toHaveTextContent(
      'The node holds too little xBZZ for the batch.',
    );
    expect((await openDetail('auto_topup_run')).getByText('Why it failed').nextSibling).toHaveTextContent(
      'The manager could not be read.',
    );
  });

  it('links a line with a transaction to it on Gnosis, and shows no link for a line without one', async () => {
    serve(() => makeHistoryView());
    await openLines();

    expect(row('transfer:t1').getByRole('link', { name: shortHex(TX_SEND) })).toHaveAttribute(
      'href',
      `${EXPLORER_TX_URL}${TX_SEND}`,
    );
    for (const line of HISTORY_LINES) {
      const links = row(line.id).queryAllByRole('link');
      expect(links).toHaveLength(line.txHash ? 1 : 0);
    }
  });

  it('opens the details of each kind of line in a modal, with the line in full, and its X closes it', async () => {
    serve(() => makeHistoryView());
    await openLines();

    const send = await openDetail('wallet_send');
    expect(send.getByText('Date').nextSibling).toHaveTextContent(formatDateTime(historyLine('wallet_send').at));
    expect(send.getByText('Target').nextSibling).toHaveTextContent(`Stage one 360p${NODE_ADDRESS}`);
    expect(send.getByText('Amount').nextSibling).toHaveTextContent('0.25 xDAI');
    expect(send.getByText('Executing user').nextSibling).toHaveTextContent(historyLine('wallet_send').actor.name);
    expect(send.getByText('Result').nextSibling).toHaveTextContent('Success');
    expect(send.getByRole('link', { name: TX_SEND })).toHaveAttribute('href', `${EXPLORER_TX_URL}${TX_SEND}`);
    expect(send.getByText('To').nextSibling).toHaveTextContent(NODE_ADDRESS);
    expect(send.getByText('Confirmed')).toBeInTheDocument();
    expect(send.getByText('41234567')).toBeInTheDocument();

    const buy = await openDetail('stamp_buy');
    expect(buy.getByText('The catalogue batch')).toBeInTheDocument();
    expect(buy.getByText(shortHex(BATCH_OLD))).toBeInTheDocument();
    expect(within(buy.getByRole('list', { name: 'Steps' })).getAllByRole('listitem')).toHaveLength(2);
    expect(buy.getByText(/Asked for\./)).toBeInTheDocument();

    const topup = await openDetail('stamp_topup');
    expect(topup.getByText('Days added').nextSibling).toHaveTextContent('7');
    expect(topup.getByText('State').nextSibling).toHaveTextContent('Sent');

    expect((await openDetail('stamp_dilute')).getByText('22 to 23')).toBeInTheDocument();

    const deposit = await openDetail('chequebook_deposit');
    expect(deposit.getByText('Target balance').nextSibling).toHaveTextContent('2 xBZZ');
    expect(deposit.getByText('Available then').nextSibling).toHaveTextContent('1 xBZZ');
    expect((await openDetail('chequebook_withdraw')).getByText('Available then').nextSibling).toHaveTextContent(
      '1.5 xBZZ',
    );

    const settings = await openDetail('auto_topup_settings');
    expect(settings.getByText('Changed: Top up when under, Margin.')).toBeInTheDocument();
    const under = within(settings.getByText('Top up when under').closest('tr') as HTMLElement);
    expect(under.getByText('7 days')).toBeInTheDocument();
    expect(under.getByText('10 days')).toBeInTheDocument();
    expect(settings.getAllByText('Half the monthly estimate')).toHaveLength(2);

    const marked = (await openDetail('auto_topup_mark')).getByRole('list', { name: 'Stamps' });
    expect(within(marked).getAllByRole('listitem')).toHaveLength(2);
    expect((await openDetail('auto_topup_unmark')).getByText(/on stage-1:360p/)).toBeInTheDocument();
    expect((await openDetail('auto_topup_job')).getByText('Wallet job paused.')).toBeInTheDocument();
    expect(
      (await openDetail('auto_topup_run')).getByText('The manager could not be read, so no job ran.'),
    ).toBeInTheDocument();

    const notice = await openDetail('notice');
    expect(notice.getByText('Channel').nextSibling).toHaveTextContent('Telegram');
    expect(notice.getByText('Stamp auto top-up: a top-up failed')).toBeInTheDocument();
    expect(notice.getByText(/It is tried again on the next tick\./)).toBeInTheDocument();
    expect(notice.getByText('Tries').nextSibling).toHaveTextContent(/^3, the first at /);

    const test = await openDetail('test_notice');
    expect(test.getByText('Channel').nextSibling).toHaveTextContent('Email');

    // The X at its top right closes it, and the table is there again.
    fireEvent.click(test.getByRole('button', { name: 'close the dialog' }));
    await waitForPageHandedBack();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('table', { name: 'Funding history' })).toBeInTheDocument();
  });

  it('shows an amount under a hundredth as <0.01 in the table, and exact in the details', async () => {
    const tiny = { ...historyLine('wallet_send'), amount: { value: '1000', unit: 'xDAI' as const } };
    serve(() => makeHistoryView([tiny], null));
    await openLines();

    expect(row(tiny.id).getByText('<0.01 xDAI')).toHaveAttribute('title', '0.000000000000001 xDAI');
    const send = await openDetail('wallet_send');
    expect(send.getByText('Amount').nextSibling).toHaveTextContent('0.000000000000001 xDAI');
  });

  it('sorts the lines read by a column, both ways, and reads nothing for it', async () => {
    const fetchMock = serve(() => makeHistoryView());
    await openLines();
    const read = asked(fetchMock).length;
    const noAmount = HISTORY_LINES.filter((line) => line.amount === null).map((line) => line.id);

    fireEvent.click(screen.getByRole('button', { name: 'Amount' }));
    // xBZZ before xDAI, each by its value; the lines with no amount after them, as read.
    expect(lineOrder()).toEqual([
      'stamp:s1',
      'chequebook:c2',
      'chequebook:c1',
      'purchase:p1',
      'transfer:t1',
      ...noAmount,
    ]);
    expect(screen.getByRole('columnheader', { name: 'Amount' })).toHaveAttribute('aria-sort', 'ascending');

    fireEvent.click(screen.getByRole('button', { name: 'Amount' }));
    expect(lineOrder()).toEqual([
      'purchase:p1',
      'chequebook:c1',
      'chequebook:c2',
      'stamp:s1',
      'transfer:t1',
      ...noAmount,
    ]);
    expect(screen.getByRole('columnheader', { name: 'Amount' })).toHaveAttribute('aria-sort', 'descending');

    fireEvent.click(screen.getByRole('button', { name: 'Result' }));
    expect(lineOrder().slice(0, 2)).toEqual(['purchase:p1', 'audit:5']);
    expect(row(lineOrder()[0] ?? '').getByText('Failure')).toBeInTheDocument();

    // Back to Date: the lines as the server read them, the newest first, with no read of their own.
    fireEvent.click(screen.getByRole('button', { name: 'Date' }));
    expect(lineOrder()).toEqual(HISTORY_LINES.map((line) => line.id));
    expect(asked(fetchMock)).toHaveLength(read);
  });

  it('reads the lines again the oldest first from the Date header, and says when a sort covers only the lines read', async () => {
    const fetchMock = serve((url) =>
      url.includes('order=oldest')
        ? makeHistoryView([...HISTORY_LINES].reverse(), null)
        : makeHistoryView(HISTORY_LINES, 'next'),
    );
    await openLines();

    fireEvent.click(screen.getByRole('button', { name: 'Executing user' }));
    expect(
      screen.getByText(`Sorted among the ${HISTORY_LINES.length} lines read. Show more reads further lines.`),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Date' }));
    fireEvent.click(screen.getByRole('button', { name: 'Date' }));
    await waitFor(() => expect(asked(fetchMock).at(-1)).toBe(`${HISTORY}${fundingHistorySearch({ order: 'oldest' })}`));
    await waitFor(() => expect(lineOrder()).toEqual([...HISTORY_LINES].reverse().map((line) => line.id)));
    expect(screen.getByRole('columnheader', { name: 'Date' })).toHaveAttribute('aria-sort', 'ascending');
    expect(screen.queryByText(/Sorted among the/)).not.toBeInTheDocument();
  });

  it('keeps each cell on one line, so a narrow screen scrolls the table', async () => {
    serve(() => makeHistoryView());
    await openLines();

    const date = row('purchase:p1').getByText(formatDateTime(historyLine('stamp_buy').at));
    expect(getComputedStyle(date).whiteSpace).toBe('nowrap');
    expect(getComputedStyle(row('purchase:p1').getByText('Failure')).whiteSpace).toBe('nowrap');
    expect(getComputedStyle(row('purchase:p1').getByText('Catalogue node')).whiteSpace).toBe('nowrap');
    const container = screen.getByRole('table', { name: 'Funding history' }).parentElement as HTMLElement;
    expect(getComputedStyle(container).overflowX).toBe('auto');
  });

  it('asks for the query fundingHistorySearch gives for the filters chosen', async () => {
    const fetchMock = serve(() => makeHistoryView());
    await openLines();

    fireEvent.click(screen.getByRole('button', { name: 'Wallet' }));
    fireEvent.click(screen.getByRole('button', { name: 'Chequebook' }));
    fireEvent.click(screen.getByRole('button', { name: 'Failure' }));
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-11-01' } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-11-29' } });
    // The Date header, pressed while the newest are first, reads the oldest first.
    fireEvent.click(await screen.findByRole('button', { name: 'Date' }));

    const expected = `${HISTORY}${fundingHistorySearch({
      groups: ['wallet', 'chequebook'],
      results: ['failed'],
      from: historyFrom('2026-11-01'),
      to: historyTo('2026-11-29'),
      order: 'oldest',
    })}`;
    await waitFor(() => expect(asked(fetchMock).at(-1)).toBe(expected));
    expect(expected).toContain('group=wallet%2Cchequebook');
    expect(expected).toContain('result=failed');
    expect(expected).toContain('order=oldest');
    expect(historyTo('2026-11-29')).toBe(new Date(2026, 10, 30).toISOString());
    expect(historyFrom('2026-11-01')).toBe(new Date(2026, 10, 1).toISOString());
  });

  it('asks for nothing while To is before From, and says so', async () => {
    const fetchMock = serve(() => makeHistoryView());
    await openLines();

    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-11-20' } });
    await waitFor(() => expect(asked(fetchMock)).toHaveLength(2));
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-11-10' } });

    expect(await screen.findByText('To is before From.')).toBeInTheDocument();
    expect(asked(fetchMock)).toHaveLength(2);
    expect(screen.queryByRole('table', { name: 'Funding history' })).not.toBeInTheDocument();
  });

  it('reads the next page with nextCursor and the same filters, and adds its lines', async () => {
    const [first, second] = [HISTORY_LINES.slice(0, 7), HISTORY_LINES.slice(7)];
    const fetchMock = serve((url) =>
      url.includes('cursor=') ? makeHistoryView(second, null) : makeHistoryView(first, 'page-2:opaque'),
    );
    await openLines();
    fireEvent.click(screen.getByRole('button', { name: 'Notifications' }));
    await waitFor(() => expect(asked(fetchMock)).toHaveLength(2));
    await screen.findByRole('table', { name: 'Funding history' });
    expect(document.querySelectorAll('[data-line]')).toHaveLength(7);

    fireEvent.click(await screen.findByRole('button', { name: 'Show more' }));

    await waitFor(() => expect(document.querySelectorAll('[data-line]')).toHaveLength(HISTORY_LINES.length));
    expect(asked(fetchMock).at(-1)).toBe(
      `${HISTORY}${fundingHistorySearch({ groups: ['notification'], cursor: 'page-2:opaque' })}`,
    );
    expect(screen.queryByRole('button', { name: 'Show more' })).not.toBeInTheDocument();
  });

  it('says when no action matches', async () => {
    serve(() => makeHistoryView([], null));
    renderWithProviders(<HistoryTab />);
    expect(await screen.findByText('No action matches.')).toBeInTheDocument();
  });

  it('shows why the history could not be read, and reads it again on Retry', async () => {
    let fail = true;
    const fetchMock = serve(() =>
      fail
        ? jsonError(502, { error: 'manager_unavailable', message: 'The history could not be read now.' })
        : makeHistoryView(),
    );
    renderWithProviders(<HistoryTab />);
    expect(await screen.findByText('The history could not be read now.')).toBeInTheDocument();

    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByRole('table', { name: 'Funding history' });
    expect(asked(fetchMock)).toHaveLength(2);
  });
});
