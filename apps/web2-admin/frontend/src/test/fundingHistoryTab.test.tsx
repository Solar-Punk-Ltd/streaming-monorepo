import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FUNDING_HISTORY_KIND_NAMES,
  FUNDING_HISTORY_RESULT_NAMES,
  FUNDING_HISTORY_SYSTEM_NAME,
  fundingHistorySearch,
  type FundingHistoryKind,
  type FundingHistoryLine,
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
 * jsdom has no IntersectionObserver. This one keeps what it is told to watch and calls back only when a test scrolls
 * the end of the list into view, so each further page is read when the test says.
 */
class FakeIntersectionObserver {
  static all: FakeIntersectionObserver[] = [];
  readonly watched = new Set<Element>();

  constructor(
    readonly callback: IntersectionObserverCallback,
    readonly options: IntersectionObserverInit = {},
  ) {
    FakeIntersectionObserver.all.push(this);
  }

  observe(target: Element) {
    this.watched.add(target);
  }

  unobserve(target: Element) {
    this.watched.delete(target);
  }

  disconnect() {
    this.watched.clear();
  }

  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
}

/** The end of the list scrolled into view: each observer still watching something hears of it. */
function scrollToEnd() {
  act(() => {
    for (const observer of FakeIntersectionObserver.all) {
      if (observer.watched.size === 0) continue;
      const entries = [...observer.watched].map(
        (target) => ({ isIntersecting: true, target }) as unknown as IntersectionObserverEntry,
      );
      observer.callback(entries, observer as unknown as IntersectionObserver);
    }
  });
}

beforeEach(() => {
  FakeIntersectionObserver.all = [];
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
});

afterEach(() => {
  // `restoreMocks` does not undo defineProperty on navigator.
  Reflect.deleteProperty(navigator as object, 'clipboard');
});

/** A clipboard that takes every text it is given, which jsdom does not have. */
function stubClipboard() {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  return writeText;
}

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

/** How many lines the table shows. */
const lineCount = () => document.querySelectorAll('[data-line]').length;

/** Renders the tab and waits for its first lines. */
async function openLines() {
  renderWithProviders(<HistoryTab />);
  await waitFor(() => expect(lineCount()).toBeGreaterThan(0));
}

/** The button a line's Action name or Result word is, which opens the line's details. */
const opener = (id: string, text: string) => row(id).getByRole('button', { name: `${text}: open the line's details` });

/** Closes the details open, if any, and waits for the modal to hand the page back. */
async function closeDetail() {
  const shown = screen.queryByRole('dialog');
  if (shown) {
    fireEvent.click(within(shown).getByRole('button', { name: 'close the dialog' }));
    await waitForPageHandedBack();
  }
}

/**
 * Opens a line's details in their modal from its Action name, after closing one already open, and answers what the
 * modal shows.
 */
async function openDetail(kind: FundingHistoryKind) {
  await closeDetail();
  fireEvent.click(opener(historyLine(kind).id, FUNDING_HISTORY_KIND_NAMES[kind]));
  return within(await screen.findByRole('dialog', { name: FUNDING_HISTORY_KIND_NAMES[kind] }));
}

/** Opens a column's filter from the icon in front of its name, and answers what pops up. */
async function openFilter(column: string) {
  fireEvent.click(screen.getByRole('button', { name: new RegExp(`^Filter by ${column}`) }));
  return within(await screen.findByRole('dialog', { name: `Filter by ${column}` }));
}

/** Closes the open filter with Escape, and waits for it to hand the page back. */
async function closeFilter() {
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  await waitForPageHandedBack();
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

  it('names its columns Date, Action, Target, Amount, Executing user, Result and Tx, with no Details column', async () => {
    serve(() => makeHistoryView());
    await openLines();

    expect(screen.getAllByRole('columnheader').map((header) => header.textContent)).toEqual([
      'Date',
      'Action',
      'Target',
      'Amount',
      'Executing user',
      'Result',
      'Tx',
    ]);
    expect(screen.queryByRole('button', { name: 'Details' })).not.toBeInTheDocument();
    for (const line of HISTORY_LINES) expect(row(line.id).getAllByRole('cell')).toHaveLength(7);
  });

  it("opens a line's details from its Action name and from its Result word, whatever the result", async () => {
    serve(() => makeHistoryView());
    await openLines();

    for (const line of HISTORY_LINES) {
      for (const text of [FUNDING_HISTORY_KIND_NAMES[line.kind], FUNDING_HISTORY_RESULT_NAMES[line.result]]) {
        const button = opener(line.id, text);
        // A real button, reached with Tab and pressed with Enter or Space, with a hand cursor on hover.
        expect(button.tagName).toBe('BUTTON');
        expect(button).toHaveAttribute('type', 'button');
        expect(button).toHaveAttribute('aria-haspopup', 'dialog');
        expect(button).toHaveTextContent(text);
        expect(getComputedStyle(button).cursor).toBe('pointer');
        fireEvent.click(button);
        const dialog = await screen.findByRole('dialog', { name: FUNDING_HISTORY_KIND_NAMES[line.kind] });
        expect(within(dialog).getByText('Date').nextSibling).toHaveTextContent(formatDateTime(line.at));
        await closeDetail();
      }
    }
  });

  it('says each result in its colour, and the Action in the text colour', async () => {
    serve(() => makeHistoryView());
    await openLines();

    const colour = (id: string, text: string) => getComputedStyle(opener(id, text)).color;
    const success = colour('transfer:t1', 'Success');
    const failure = colour('purchase:p1', 'Failure');
    const unknown = colour('chequebook:c1', 'Unknown');
    expect(new Set([success, failure, unknown]).size).toBe(3);
    expect(colour('stamp:s1', 'Pending')).toBe(colour('stamp:s1', FUNDING_HISTORY_KIND_NAMES.stamp_topup));
    expect(colour('purchase:p1', FUNDING_HISTORY_KIND_NAMES.stamp_buy)).toBe(colour('stamp:s1', 'Pending'));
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
    const batch = historyLine('stamp_topup').stamp?.batchId ?? '';
    expect(row('transfer:t1').getByText('Stage one 360p')).toBeInTheDocument();
    expect(row('transfer:t1').getByText(shortHex(NODE_ADDRESS))).toHaveAttribute('title', NODE_ADDRESS);
    expect(row('transfer:t1').getByRole('button', { name: 'copy wallet address' })).toBeInTheDocument();
    expect(row('stamp:s1').getByText('Stage one 360p')).toBeInTheDocument();
    expect(row('stamp:s1').getByText(shortHex(batch))).toHaveAttribute('title', batch);
    expect(row('stamp:s1').getByRole('button', { name: 'copy batch id' })).toBeInTheDocument();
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
    const steps = buy.getByRole('list', { name: 'Steps' });
    expect(within(steps).getAllByRole('listitem')).toHaveLength(2);
    expect(within(steps).getByText(/Asked for\./)).toBeInTheDocument();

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
    expect(settings.getByText('Changed: Top up when under, Margin, Chequebook warning.')).toBeInTheDocument();
    const under = within(settings.getByText('Top up when under').closest('tr') as HTMLElement);
    expect(under.getByText('7 days')).toBeInTheDocument();
    expect(under.getByText('10 days')).toBeInTheDocument();
    const chequebook = within(settings.getByText('Chequebook warning').closest('tr') as HTMLElement);
    expect(chequebook.getByText('1 xBZZ')).toBeInTheDocument();
    expect(chequebook.getByText('2.5 xBZZ')).toBeInTheDocument();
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
    expect(notice.getByText('[Funding] Top-up failed: Catalogue batch')).toBeInTheDocument();
    expect(notice.getByText(/Fund catalogue on Funding → Balance, or raise the daily ceiling\./)).toBeInTheDocument();
    expect(notice.getByText('Tries').nextSibling).toHaveTextContent(/^3, the first at /);

    const test = await openDetail('test_notice');
    expect(test.getByText('Channel').nextSibling).toHaveTextContent('Email');

    // The X at its top right closes it, and the table is there again.
    fireEvent.click(test.getByRole('button', { name: 'close the dialog' }));
    await waitForPageHandedBack();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('table', { name: 'Funding history' })).toBeInTheDocument();
  });

  it('shows a failed line for debugging, open from the start, with the line whole to copy as JSON', async () => {
    const writeText = stubClipboard();
    serve(() => makeHistoryView());
    await openLines();

    const buy = await openDetail('stamp_buy');
    expect(buy.getByRole('button', { name: 'For debugging' })).toHaveAttribute('aria-expanded', 'true');
    expect(buy.getByText('Line id').nextSibling).toHaveTextContent('purchase:p1');
    expect(buy.getByText('Node id').nextSibling).toHaveTextContent('catalogue');
    expect(buy.getByText('Moment, UTC').nextSibling).toHaveTextContent(historyLine('stamp_buy').at);
    fireEvent.click(buy.getByRole('button', { name: 'Copy as JSON' }));
    expect(await screen.findByText('The line copied to your clipboard as JSON.')).toBeInTheDocument();
    expect(writeText).toHaveBeenLastCalledWith(JSON.stringify(historyLine('stamp_buy'), null, 2));

    // A line whose result is unknown opens it too; one that went through keeps it closed until asked.
    const deposit = await openDetail('chequebook_deposit');
    expect(deposit.getByRole('button', { name: 'For debugging' })).toHaveAttribute('aria-expanded', 'true');
    const send = await openDetail('wallet_send');
    const debug = send.getByRole('button', { name: 'For debugging' });
    expect(debug).toHaveAttribute('aria-expanded', 'false');
    expect(send.queryByText('Line id')).not.toBeInTheDocument();
    fireEvent.click(debug);
    expect(await send.findByText('Line id')).toBeInTheDocument();
  });

  it('copies a batch id or a wallet address whole with its copy button, and says so', async () => {
    const writeText = stubClipboard();
    serve(() => makeHistoryView());
    await openLines();

    const batch = historyLine('stamp_topup').stamp?.batchId ?? '';
    fireEvent.click(row('stamp:s1').getByRole('button', { name: 'copy batch id' }));
    expect(await screen.findByText('Batch id copied to your clipboard.')).toBeInTheDocument();
    expect(writeText).toHaveBeenLastCalledWith(batch);

    fireEvent.click(row('transfer:t1').getByRole('button', { name: 'copy wallet address' }));
    expect(await screen.findByText('Wallet address copied to your clipboard.')).toBeInTheDocument();
    expect(writeText).toHaveBeenLastCalledWith(NODE_ADDRESS);

    // A copy is a copy alone: it opens no details.
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // A chequebook move names its node alone: there is no address of it to copy.
    expect(
      row('chequebook:c1').queryByRole('button', { name: /^copy (wallet address|batch id|chequebook address)$/ }),
    ).not.toBeInTheDocument();

    // In the details, the batch it replaced and the transaction hash copy too.
    const buy = await openDetail('stamp_buy');
    fireEvent.click(
      within(buy.getByText(shortHex(BATCH_OLD)).parentElement as HTMLElement).getByRole('button', {
        name: 'copy batch id',
      }),
    );
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(BATCH_OLD));
    const send = await openDetail('wallet_send');
    expect(send.getByRole('link', { name: TX_SEND })).toHaveAttribute('href', `${EXPLORER_TX_URL}${TX_SEND}`);
    fireEvent.click(send.getByRole('button', { name: 'copy transaction hash' }));
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(TX_SEND));
    // The send the transfer was part of copies too.
    const bulkId = (historyLine('wallet_send').detail as { bulkId: string }).bulkId;
    fireEvent.click(send.getByRole('button', { name: 'copy operation id' }));
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(bulkId));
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
      screen.getByText(`Sorted among the ${HISTORY_LINES.length} lines read so far. Scrolling down reads more.`),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Date' }));
    fireEvent.click(screen.getByRole('button', { name: 'Date' }));
    await waitFor(() => expect(asked(fetchMock).at(-1)).toBe(`${HISTORY}${fundingHistorySearch({ order: 'oldest' })}`));
    await waitFor(() => expect(lineOrder()).toEqual([...HISTORY_LINES].reverse().map((line) => line.id)));
    expect(screen.getByRole('columnheader', { name: 'Date' })).toHaveAttribute('aria-sort', 'ascending');
    expect(screen.queryByText(/Sorted among the/)).not.toBeInTheDocument();
  });

  it('wraps its cells to fit its frame, keeps short ids and hashes whole, and keeps the column names at the top', async () => {
    serve(() => makeHistoryView());
    await openLines();

    /** Whether an element, or a parent of it within its row, keeps its text on one line. */
    const oneLine = (element: HTMLElement) => {
      for (let at: HTMLElement | null = element; at && at.tagName !== 'TR'; at = at.parentElement) {
        if (getComputedStyle(at).whiteSpace === 'nowrap') return true;
      }
      return false;
    };
    // The Date, the Action, the Target, the Executing user and the column names wrap at their spaces.
    expect(oneLine(row('purchase:p1').getByText(formatDateTime(historyLine('stamp_buy').at)))).toBe(false);
    expect(oneLine(opener('audit:1', FUNDING_HISTORY_KIND_NAMES.auto_topup_settings))).toBe(false);
    expect(oneLine(row('purchase:p1').getByText('Catalogue node'))).toBe(false);
    expect(oneLine(row('stamp:s1').getByText('Auto top-up'))).toBe(false);
    for (const head of screen.getAllByRole('columnheader')) expect(oneLine(head)).toBe(false);
    // An id or a hash in short stays whole, as an amount and a result do: broken, it reads worse.
    const batch = historyLine('stamp_topup').stamp?.batchId ?? '';
    expect(oneLine(row('stamp:s1').getByText(shortHex(batch)))).toBe(true);
    expect(oneLine(row('stamp:s1').getByRole('button', { name: 'copy batch id' }))).toBe(true);
    expect(oneLine(row('transfer:t1').getByRole('link', { name: shortHex(TX_SEND) }))).toBe(true);
    expect(oneLine(row('transfer:t1').getByRole('button', { name: 'copy transaction hash' }))).toBe(true);
    // A phone's screen, narrower than the cells can wrap to, scrolls the table sideways rather than cut it off.
    const container = screen.getByRole('table', { name: 'Funding history' }).parentElement as HTMLElement;
    expect(getComputedStyle(container).overflowX).toBe('auto');
    // The lines scroll in the table's own frame, under the column names, which stay at its top.
    expect(getComputedStyle(container).overflowY).toBe('auto');
    for (const head of screen.getAllByRole('columnheader')) expect(getComputedStyle(head).position).toBe('sticky');
  });

  it('shows a filter icon in front of each column name but Amount, marks the ones on, and clears one alone', async () => {
    serve(() => makeHistoryView());
    await openLines();

    expect(
      screen.getAllByRole('button', { name: /^Filter by / }).map((icon) => icon.getAttribute('aria-label')),
    ).toEqual([
      'Filter by Date',
      'Filter by Action',
      'Filter by Target',
      'Filter by Executing user',
      'Filter by Result',
      'Filter by Tx',
    ]);
    const dateHeader = within(screen.getByRole('columnheader', { name: 'Date' }));
    expect(
      dateHeader.getAllByRole('button').map((button) => button.getAttribute('aria-label') ?? button.textContent),
    ).toEqual(['Filter by Date', 'Date']);
    expect(
      within(screen.getByRole('columnheader', { name: 'Amount' })).queryByRole('button', { name: /^Filter by/ }),
    ).not.toBeInTheDocument();

    const result = await openFilter('Result');
    expect(result.getAllByRole('checkbox').map((box) => box.closest('label')?.textContent)).toEqual([
      'Pending',
      'Success',
      'Failure',
      'Unknown',
    ]);
    fireEvent.click(result.getByRole('checkbox', { name: 'Failure' }));
    expect(result.getByRole('checkbox', { name: 'Failure' })).toBeChecked();
    await closeFilter();
    const action = await openFilter('Action');
    fireEvent.click(action.getByRole('checkbox', { name: 'Wallet' }));
    await closeFilter();
    expect(screen.getByRole('button', { name: 'Filter by Result (on)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Filter by Action (on)' })).toBeInTheDocument();

    // Clear empties that column's filter, and leaves the others on.
    const again = await openFilter('Result');
    fireEvent.click(again.getByRole('button', { name: 'Clear' }));
    expect(again.getByRole('checkbox', { name: 'Failure' })).not.toBeChecked();
    expect(again.getByRole('button', { name: 'Clear' })).toBeDisabled();
    await closeFilter();
    expect(screen.getByRole('button', { name: 'Filter by Result' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Filter by Action (on)' })).toBeInTheDocument();
  });

  it('asks for the query fundingHistorySearch gives for the filters chosen in the column headers', async () => {
    const fetchMock = serve(() => makeHistoryView());
    await openLines();

    const action = await openFilter('Action');
    expect(action.getAllByRole('checkbox').map((box) => box.closest('label')?.textContent)).toEqual([
      'Wallet',
      'Buy stamps',
      'Top-up',
      'Dilute',
      'Chequebook deposit',
      'Chequebook withdrawal',
      'Added batches and chequebooks',
      'Auto top-up settings',
      'Notifications',
    ]);
    fireEvent.click(action.getByRole('checkbox', { name: 'Wallet' }));
    fireEvent.click(action.getByRole('checkbox', { name: 'Chequebook deposit' }));
    fireEvent.click(action.getByRole('checkbox', { name: 'Chequebook withdrawal' }));
    await closeFilter();
    const result = await openFilter('Result');
    fireEvent.click(result.getByRole('checkbox', { name: 'Failure' }));
    await closeFilter();
    const date = await openFilter('Date');
    fireEvent.change(date.getByLabelText('From'), { target: { value: '2026-11-01' } });
    fireEvent.change(date.getByLabelText('To'), { target: { value: '2026-11-29' } });
    await closeFilter();
    for (const [column, text] of [
      ['Target', '  Stage one '],
      ['Executing user', 'operator'],
      ['Tx', '0xab'],
    ] as const) {
      const filter = await openFilter(column);
      fireEvent.change(filter.getByLabelText(`${column} contains`), { target: { value: text } });
      await closeFilter();
    }
    // The Date header, pressed while the newest are first, reads the oldest first.
    fireEvent.click(await screen.findByRole('button', { name: 'Date' }));

    const expected = `${HISTORY}${fundingHistorySearch({
      groups: ['wallet', 'chequebook_deposit', 'chequebook_withdraw'],
      results: ['failed'],
      from: historyFrom('2026-11-01'),
      to: historyTo('2026-11-29'),
      target: 'Stage one',
      user: 'operator',
      tx: '0xab',
      order: 'oldest',
    })}`;
    await waitFor(() => expect(asked(fetchMock).at(-1)).toBe(expected));
    expect(expected).toContain('group=wallet%2Cchequebook_deposit%2Cchequebook_withdraw');
    expect(expected).toContain('result=failed');
    expect(expected).toContain('target=Stage+one&user=operator&tx=0xab');
    expect(expected).toContain('order=oldest');
    expect(historyTo('2026-11-29')).toBe(new Date(2026, 10, 30).toISOString());
    expect(historyFrom('2026-11-01')).toBe(new Date(2026, 10, 1).toISOString());
  });

  it('searches a text once its typing stops, for what was typed last, and reads everything again when cleared', async () => {
    const fetchMock = serve(() => makeHistoryView());
    await openLines();

    const target = await openFilter('Target');
    const field = target.getByLabelText('Target contains');
    for (const value of ['S', 'St', 'Stage']) fireEvent.change(field, { target: { value } });
    await waitFor(() => expect(asked(fetchMock)).toHaveLength(2));
    expect(asked(fetchMock)).toEqual([HISTORY, `${HISTORY}${fundingHistorySearch({ target: 'Stage' })}`]);

    fireEvent.click(target.getByRole('button', { name: 'Clear' }));
    expect(field).toHaveValue('');
    await waitFor(() => expect(asked(fetchMock)).toHaveLength(3));
    expect(asked(fetchMock).at(-1)).toBe(HISTORY);
  });

  it('searches a second after the last key, and not before', async () => {
    const fetchMock = serve(() => makeHistoryView());
    await openLines();
    const field = (await openFilter('Target')).getByLabelText('Target contains');

    vi.useFakeTimers();
    try {
      fireEvent.change(field, { target: { value: 'Stage' } });
      act(() => {
        vi.advanceTimersByTime(999);
      });
      expect(asked(fetchMock)).toEqual([HISTORY]);
      act(() => {
        vi.advanceTimersByTime(1);
      });
    } finally {
      vi.useRealTimers();
    }
    await waitFor(() =>
      expect(asked(fetchMock)).toEqual([HISTORY, `${HISTORY}${fundingHistorySearch({ target: 'Stage' })}`]),
    );
  });

  it('asks for nothing while To is before From, and says so', async () => {
    const fetchMock = serve(() => makeHistoryView());
    await openLines();

    const date = await openFilter('Date');
    fireEvent.change(date.getByLabelText('From'), { target: { value: '2026-11-20' } });
    await waitFor(() => expect(asked(fetchMock)).toHaveLength(2));
    fireEvent.change(date.getByLabelText('To'), { target: { value: '2026-11-10' } });
    expect(await date.findByText('To is before From.')).toBeInTheDocument();
    await closeFilter();

    // The table says so in place of its lines, and keeps its headers, so Date's filter can be changed.
    expect(screen.getByText('To is before From.')).toBeInTheDocument();
    expect(lineCount()).toBe(0);
    expect(screen.getByRole('button', { name: 'Filter by Date (on)' })).toBeInTheDocument();
    expect(asked(fetchMock)).toHaveLength(2);
  });

  it('reads the next lines as the end of the list scrolls into view, with nextCursor and the same filters', async () => {
    const [first, second] = [HISTORY_LINES.slice(0, 7), HISTORY_LINES.slice(7)];
    const fetchMock = serve((url) =>
      url.includes('cursor=') ? makeHistoryView(second, null) : makeHistoryView(first, 'page-2:opaque'),
    );
    await openLines();
    const action = await openFilter('Action');
    fireEvent.click(action.getByRole('checkbox', { name: 'Notifications' }));
    await closeFilter();
    await waitFor(() => expect(asked(fetchMock)).toHaveLength(2));
    await waitFor(() => expect(lineCount()).toBe(7));
    expect(screen.queryByRole('button', { name: 'Show more' })).not.toBeInTheDocument();
    expect(screen.queryByText('No more lines.')).not.toBeInTheDocument();
    // The end is in the table's frame, and watched coming into view there, within 400 px of the frame's bottom.
    const frame = screen.getByRole('table', { name: 'Funding history' }).parentElement as HTMLElement;
    const watching = FakeIntersectionObserver.all.filter((observer) => observer.watched.size > 0);
    expect(watching).toHaveLength(1);
    expect(watching[0]?.options.root).toBe(frame);
    expect(watching[0]?.options.rootMargin).toBe('0px 0px 400px 0px');
    expect([...(watching[0]?.watched ?? [])].every((watched) => frame.contains(watched))).toBe(true);

    scrollToEnd();

    await waitFor(() => expect(lineCount()).toBe(HISTORY_LINES.length));
    expect(asked(fetchMock).at(-1)).toBe(
      `${HISTORY}${fundingHistorySearch({ groups: ['notification'], cursor: 'page-2:opaque' })}`,
    );
    expect(screen.getByText('No more lines.')).toBeInTheDocument();
    // The last page is in, so nothing watches the end any more.
    scrollToEnd();
    expect(asked(fetchMock)).toHaveLength(3);
  });

  it('says when the next lines could not be read, reads nothing more on its own, and reads them on Retry', async () => {
    let fail = true;
    const fetchMock = serve((url) =>
      !url.includes('cursor=')
        ? makeHistoryView(HISTORY_LINES.slice(0, 7), 'page-2')
        : fail
          ? jsonError(502, { error: 'manager_unavailable', message: 'The next lines could not be read now.' })
          : makeHistoryView(HISTORY_LINES.slice(7), null),
    );
    await openLines();

    scrollToEnd();
    expect(await screen.findByText('The next lines could not be read now.')).toBeInTheDocument();
    expect(lineCount()).toBe(7);
    scrollToEnd();
    expect(asked(fetchMock)).toHaveLength(2);

    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(lineCount()).toBe(HISTORY_LINES.length));
    expect(asked(fetchMock)).toHaveLength(3);
    expect(screen.queryByText('The next lines could not be read now.')).not.toBeInTheDocument();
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
    await waitFor(() => expect(lineCount()).toBe(HISTORY_LINES.length));
    expect(asked(fetchMock)).toHaveLength(2);
  });
});

describe("the History tab: the brand wallet's contract calls and added items", () => {
  const ADDED_BATCH = `0x${'ad'.repeat(32)}`;
  const POSTAGE_CONTRACT = `0x${'45'.repeat(20)}`;
  const CHEQUEBOOK = `0x${'46'.repeat(20)}`;
  const TX_CALL = `0x${'47'.repeat(32)}`;
  const base = {
    node: null,
    stamp: null,
    amount: null,
    actor: { kind: 'user' as const, name: 'operator-a' },
    result: 'done' as const,
    reason: null,
    txHash: null,
  };
  const call = { bulkId: 'bulk-call-1', state: 'confirmed' as const, blockNumber: 41_000_001 };
  const LINES: FundingHistoryLine[] = [
    {
      ...base,
      kind: 'contract_topup',
      id: 'transfer:c2',
      at: '2026-11-29T12:00:00.000Z',
      node: { id: `added:${ADDED_BATCH}`, label: 'Partner batch' },
      stamp: { batchId: ADDED_BATCH, label: 'Partner batch' },
      amount: { value: '20000000000000000', unit: 'xBZZ' },
      actor: { kind: 'system', name: FUNDING_HISTORY_SYSTEM_NAME },
      txHash: TX_CALL,
      detail: { ...call, toAddress: POSTAGE_CONTRACT, amountPerChunkPlur: '1000' },
    },
    {
      ...base,
      kind: 'contract_approve',
      id: 'transfer:c1',
      at: '2026-11-29T11:59:00.000Z',
      node: { id: `added:${ADDED_BATCH}`, label: 'Partner batch' },
      stamp: { batchId: ADDED_BATCH, label: 'Partner batch' },
      amount: { value: '20000000000000000', unit: 'xBZZ' },
      actor: { kind: 'system', name: FUNDING_HISTORY_SYSTEM_NAME },
      detail: { ...call, toAddress: POSTAGE_CONTRACT, amountPerChunkPlur: '1000' },
    },
    {
      ...base,
      kind: 'contract_deposit',
      id: 'transfer:c3',
      at: '2026-11-29T11:58:00.000Z',
      node: { id: 'stage-1:bee-gateway', label: 'Main stage gateway' },
      amount: { value: '10000000000000000', unit: 'xBZZ' },
      detail: { ...call, toAddress: CHEQUEBOOK, amountPerChunkPlur: null },
    },
    {
      ...base,
      kind: 'added_remove',
      id: 'audit:a2',
      at: '2026-11-29T11:57:00.000Z',
      node: { id: `added:${CHEQUEBOOK}`, label: 'Partner chequebook' },
      detail: { added: 'chequebook', id: CHEQUEBOOK },
    },
    {
      ...base,
      kind: 'added_add',
      id: 'audit:a1',
      at: '2026-11-29T11:56:00.000Z',
      node: { id: `added:${ADDED_BATCH}`, label: 'Partner batch' },
      stamp: { batchId: ADDED_BATCH, label: 'Partner batch' },
      detail: { added: 'batch', id: ADDED_BATCH },
    },
    {
      ...base,
      kind: 'added_comment',
      id: 'audit:a3',
      at: '2026-11-29T11:55:00.000Z',
      node: { id: `added:${ADDED_BATCH}`, label: 'Partner batch' },
      stamp: { batchId: ADDED_BATCH, label: 'Partner batch' },
      detail: { added: 'batch', id: ADDED_BATCH, comment: 'Paid by the events team' },
    },
    {
      ...base,
      kind: 'added_comment',
      id: 'audit:a4',
      at: '2026-11-29T11:54:00.000Z',
      node: { id: `added:${CHEQUEBOOK}`, label: 'Partner chequebook' },
      detail: { added: 'chequebook', id: CHEQUEBOOK, comment: null },
    },
    {
      ...base,
      kind: 'added_label',
      id: 'audit:a5',
      at: '2026-11-29T11:53:00.000Z',
      node: { id: `added:${CHEQUEBOOK}`, label: 'Viewer' },
      detail: { added: 'chequebook', id: CHEQUEBOOK, previousLabel: 'operator', label: 'Viewer' },
    },
  ];

  it('shows each call and each add or removal by its action, its target as the label and the id, and its user', async () => {
    serve(() => makeHistoryView(LINES));
    await openLines();

    expect(row('transfer:c2').getByText('Top-up by contract')).toBeInTheDocument();
    expect(row('transfer:c2').getByText('Partner batch')).toBeInTheDocument();
    expect(row('transfer:c2').getByRole('button', { name: 'copy batch id' })).toBeInTheDocument();
    expect(row('transfer:c2').getByText(FUNDING_HISTORY_SYSTEM_NAME)).toBeInTheDocument();
    expect(row('transfer:c2').getByRole('link', { name: shortHex(TX_CALL) })).toHaveAttribute(
      'href',
      `${EXPLORER_TX_URL}${TX_CALL}`,
    );
    expect(row('transfer:c1').getByText('Approve by contract')).toBeInTheDocument();
    expect(row('transfer:c3').getByText('Chequebook deposit by contract')).toBeInTheDocument();
    expect(row('transfer:c3').getByText('Main stage gateway')).toBeInTheDocument();
    expect(row('transfer:c3').getByRole('button', { name: 'copy chequebook address' })).toBeInTheDocument();
    expect(row('audit:a2').getByText('Taken off the list')).toBeInTheDocument();
    expect(row('audit:a2').getByText('Partner chequebook')).toBeInTheDocument();
    expect(row('audit:a2').getByText('operator-a')).toBeInTheDocument();
    expect(row('audit:a1').getByText('Added to the list')).toBeInTheDocument();

    fireEvent.click(opener('transfer:c2', 'Top-up by contract'));
    const topup = within(await screen.findByRole('dialog', { name: 'Top-up by contract' }));
    expect(topup.getByText('Paid by').nextSibling).toHaveTextContent('The brand wallet, by contract');
    expect(topup.getByText('Contract').nextSibling).toHaveTextContent(POSTAGE_CONTRACT);
    expect(topup.getByText('Amount per chunk').nextSibling).toHaveTextContent('1000 PLUR');
    fireEvent.click(topup.getByRole('button', { name: 'close the dialog' }));
    await waitForPageHandedBack();

    fireEvent.click(opener('audit:a2', 'Taken off the list'));
    const removed = within(await screen.findByRole('dialog', { name: 'Taken off the list' }));
    expect(removed.getByText('Chequebook').nextSibling).toHaveTextContent(CHEQUEBOOK);
    expect(removed.getByText('On chain').nextSibling).toHaveTextContent('Nothing changed');
  });

  it('shows a comment change by its label and id, with the comment as set, or cleared, in its details', async () => {
    serve(() => makeHistoryView(LINES));
    await openLines();

    expect(row('audit:a3').getByText('Comment changed')).toBeInTheDocument();
    expect(row('audit:a3').getByText('Partner batch')).toBeInTheDocument();
    expect(row('audit:a3').queryByText('Paid by the events team')).not.toBeInTheDocument();
    expect(row('audit:a3').getByRole('button', { name: 'copy batch id' })).toBeInTheDocument();
    expect(row('audit:a3').getByText('operator-a')).toBeInTheDocument();
    expect(row('audit:a4').getByRole('button', { name: 'copy chequebook address' })).toBeInTheDocument();

    fireEvent.click(opener('audit:a3', 'Comment changed'));
    const set = within(await screen.findByRole('dialog', { name: 'Comment changed' }));
    expect(set.getByText('Batch').nextSibling).toHaveTextContent(ADDED_BATCH);
    expect(set.getByText('Comment').nextSibling).toHaveTextContent('Paid by the events team');
    expect(set.getByText('On chain').nextSibling).toHaveTextContent('Nothing changed');
    fireEvent.click(set.getByRole('button', { name: 'close the dialog' }));
    await waitForPageHandedBack();

    fireEvent.click(opener('audit:a4', 'Comment changed'));
    const cleared = within(await screen.findByRole('dialog', { name: 'Comment changed' }));
    expect(cleared.getByText('Comment').nextSibling).toHaveTextContent('Cleared');
  });

  it('shows a rename by its new label, with the label before under it, and both in its details', async () => {
    serve(() => makeHistoryView(LINES));
    await openLines();

    expect(row('audit:a5').getByText('Renamed')).toBeInTheDocument();
    expect(row('audit:a5').getByText('Viewer')).toBeInTheDocument();
    expect(row('audit:a5').getByText('from operator')).toBeInTheDocument();
    expect(row('audit:a5').getByRole('button', { name: 'copy chequebook address' })).toBeInTheDocument();

    fireEvent.click(opener('audit:a5', 'Renamed'));
    const renamed = within(await screen.findByRole('dialog', { name: 'Renamed' }));
    expect(renamed.getByText('Chequebook').nextSibling).toHaveTextContent(CHEQUEBOOK);
    expect(renamed.getByText('Label').nextSibling).toHaveTextContent('operator → Viewer');
    expect(renamed.getByText('On chain').nextSibling).toHaveTextContent('Nothing changed');
  });
});
