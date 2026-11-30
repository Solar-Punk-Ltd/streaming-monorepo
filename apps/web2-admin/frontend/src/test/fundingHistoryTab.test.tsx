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
import { jsonError, jsonOk, mockFetch, renderWithProviders } from './helpers';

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

/** Opens a line's details and answers what they show. */
function openDetail(kind: FundingHistoryKind) {
  fireEvent.click(row(historyLine(kind).id).getByRole('button', { name: 'Details' }));
  return within(screen.getByLabelText(`Details of ${FUNDING_HISTORY_KIND_NAMES[kind]}`));
}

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
    expect(screen.getByRole('button', { name: 'Newest first' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('shows a line of each kind with when, what, node and stamp, amount, who and result', async () => {
    serve(() => makeHistoryView());
    await openLines();

    for (const line of HISTORY_LINES) {
      const cells = row(line.id);
      expect(cells.getByText(formatDateTime(line.at))).toBeInTheDocument();
      expect(cells.getByText(FUNDING_HISTORY_KIND_NAMES[line.kind])).toBeInTheDocument();
      expect(cells.getByText(line.actor.name)).toBeInTheDocument();
    }
    expect(row('transfer:t1').getByText('Stage one 360p')).toBeInTheDocument();
    expect(row('transfer:t1').getByText('0.25 xDAI')).toBeInTheDocument();
    expect(row('transfer:t1').getByText('Done')).toBeInTheDocument();
    expect(row('purchase:p1').getByText('1.25 xBZZ')).toBeInTheDocument();
    expect(row('stamp:s1').getByText('0.3 xBZZ')).toBeInTheDocument();
    expect(row('stamp:s1').getByText('Auto top-up')).toBeInTheDocument();
    expect(row('stamp:s1').getByText('Pending')).toBeInTheDocument();
    expect(row('chequebook:c1').getByText('Unknown')).toBeInTheDocument();
    expect(row('chequebook:c2').getByText('0.5 xBZZ')).toBeInTheDocument();
    expect(row('audit:2').getByText('2 stamps')).toBeInTheDocument();
    expect(row('stamp:s2').getByText('—')).toBeInTheDocument();
  });

  it('shows the reason beside a failed line', async () => {
    serve(() => makeHistoryView());
    await openLines();

    expect(row('purchase:p1').getByText('Failed')).toBeInTheDocument();
    expect(row('purchase:p1').getByText('The node holds too little xBZZ for the batch.')).toBeInTheDocument();
    expect(row('audit:5').getByText('The manager could not be read.')).toBeInTheDocument();
    expect(row('transfer:t1').queryByText(/too little/)).not.toBeInTheDocument();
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

  it('opens the details of each kind of line', async () => {
    serve(() => makeHistoryView());
    await openLines();

    const send = openDetail('wallet_send');
    expect(send.getByText(NODE_ADDRESS)).toBeInTheDocument();
    expect(send.getByText('Confirmed')).toBeInTheDocument();
    expect(send.getByText('41234567')).toBeInTheDocument();

    const buy = openDetail('stamp_buy');
    expect(buy.getByText('The catalogue batch')).toBeInTheDocument();
    expect(buy.getByText(shortHex(BATCH_OLD))).toBeInTheDocument();
    expect(within(buy.getByRole('list', { name: 'Steps' })).getAllByRole('listitem')).toHaveLength(2);
    expect(buy.getByText(/Asked for\./)).toBeInTheDocument();

    const topup = openDetail('stamp_topup');
    expect(topup.getByText('Days added').nextSibling).toHaveTextContent('7');
    expect(topup.getByText('State').nextSibling).toHaveTextContent('Sent');

    expect(openDetail('stamp_dilute').getByText('22 to 23')).toBeInTheDocument();

    const deposit = openDetail('chequebook_deposit');
    expect(deposit.getByText('Target').nextSibling).toHaveTextContent('2 xBZZ');
    expect(deposit.getByText('Available then').nextSibling).toHaveTextContent('1 xBZZ');
    expect(openDetail('chequebook_withdraw').getByText('Available then').nextSibling).toHaveTextContent('1.5 xBZZ');

    const settings = openDetail('auto_topup_settings');
    expect(settings.getByText('Changed: Top up when under, Margin.')).toBeInTheDocument();
    const under = within(settings.getByText('Top up when under').closest('tr') as HTMLElement);
    expect(under.getByText('7 days')).toBeInTheDocument();
    expect(under.getByText('10 days')).toBeInTheDocument();
    expect(settings.getAllByText('Half the monthly estimate')).toHaveLength(2);

    const marked = openDetail('auto_topup_mark').getByRole('list', { name: 'Stamps' });
    expect(within(marked).getAllByRole('listitem')).toHaveLength(2);
    expect(openDetail('auto_topup_unmark').getByText(/on stage-1:360p/)).toBeInTheDocument();
    expect(openDetail('auto_topup_job').getByText('Wallet job paused.')).toBeInTheDocument();
    expect(openDetail('auto_topup_run').getByText('The manager could not be read, so no job ran.')).toBeInTheDocument();

    const notice = openDetail('notice');
    expect(notice.getByText('Channel').nextSibling).toHaveTextContent('Telegram');
    expect(notice.getByText('Stamp auto top-up: a top-up failed')).toBeInTheDocument();
    expect(notice.getByText(/It is tried again on the next tick\./)).toBeInTheDocument();
    expect(notice.getByText('Tries').nextSibling).toHaveTextContent(/^3, the first at /);

    expect(openDetail('test_notice').getByText('Channel').nextSibling).toHaveTextContent('Email');

    // Hide closes it again.
    fireEvent.click(row('audit:6').getByRole('button', { name: 'Hide' }));
    expect(screen.queryByLabelText('Details of Test notice')).not.toBeInTheDocument();
  });

  it('asks for the query fundingHistorySearch gives for the filters chosen', async () => {
    const fetchMock = serve(() => makeHistoryView());
    await openLines();

    fireEvent.click(screen.getByRole('button', { name: 'Wallet' }));
    fireEvent.click(screen.getByRole('button', { name: 'Chequebook' }));
    fireEvent.click(screen.getByRole('button', { name: 'Failed' }));
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-11-01' } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-11-29' } });
    fireEvent.click(screen.getByRole('button', { name: 'Oldest first' }));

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
