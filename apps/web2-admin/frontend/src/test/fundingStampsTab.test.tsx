import { useState } from 'react';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FUNDING_RUNS_FULL,
  type FundingRun,
  type FundingRunBatch,
  type FundingRunChoice,
  type FundingView,
} from '@streaming-monorepo/web2-admin-common';

import { BULK_POLL_LIMIT_MS, BULK_POLL_MS } from '../components/funding/BulkProgress';
import { STAMP_DROPPED_NOTE, STAMP_NOT_KNOWN_YET_NOTE } from '../components/funding/StampProgress';
import {
  DAYS_PROBLEM,
  EXPIRED_TEXT,
  FIRST_STAMP_SELECTION,
  NO_PRICE_PROBLEM,
  WALLET_UNREAD_TEXT,
  type StampSelection,
} from '../components/funding/stamps';
import { NO_BATCHES_REPORTED, StampsTab, TODAYS_PRICE_CAPTION } from '../components/funding/StampsTab';
import { FundingPage } from '../pages/FundingPage';
import {
  BATCH,
  DAY,
  makeArchiveStamps,
  makeBatch,
  makeNode,
  makeStampItem,
  makeStampView,
  makeView,
  xbzz,
} from './fundingFixtures';
import {
  fakeFundingRuns,
  makeRun,
  OPEN_RUN_ID,
  renderWithRuns,
  startedWith,
  type FakeFundingRuns,
} from './fundingRunsFake';
import { jsonOk, mockFetch, type Route } from './helpers';

const FUNDING = '/api/funding';
const ARCHIVE_STAMPS = '/api/archive/stamps';
const STAMPS = '/api/funding/stamp-operations';
const TX_HASH = `0x${'ab'.repeat(32)}`;
const BULK = '3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f';
/** What the tab said while it held Start Wizard for a stamp bulk on its way, which it does no more. */
const WAIT = 'Wait for the stamp operations above to finish.';

/**
 * The funding view, answered from a getter so a test can change it between two reads, and the archive stamps, none
 * unless `extra` answers them.
 */
function serve(view: () => FundingView | Response, extra: Route[] = []) {
  return mockFetch([
    {
      path: FUNDING,
      respond: () => {
        const answer = view();
        return 'ok' in answer && typeof answer.ok === 'boolean' && 'json' in answer ? answer : jsonOk(answer);
      },
    },
    ...extra,
    { path: ARCHIVE_STAMPS, respond: () => jsonOk(makeArchiveStamps()) },
  ]);
}

/** How many times the page read a stamp bulk, and how many times the view. */
const pollsOf = (fetchMock: ReturnType<typeof mockFetch>) =>
  fetchMock.mock.calls.filter(([url]) => String(url).startsWith(`${STAMPS}?`)).length;
const viewsOf = (fetchMock: ReturnType<typeof mockFetch>) =>
  fetchMock.mock.calls.filter(([url]) => String(url) === FUNDING).length;

/**
 * The Funding page on its Stamps tab, under the funding runs `runs`, once its batches are drawn. Answers the runs, and
 * `moveOn`, which tells the page a run moved on.
 */
async function openStamps(runs: FakeFundingRuns = fakeFundingRuns()) {
  const { moveOn, setRuns } = renderWithRuns(<FundingPage />, runs);
  fireEvent.click(screen.getByRole('tab', { name: 'Stamps' }));
  await screen.findByRole('heading', { name: 'Catalogue batch' });
  return { runs, moveOn, setRuns };
}

const table = (name: string) => within(screen.getByRole('table', { name }));
const rowOf = (name: string, text: string) => within(table(name).getByText(text).closest('tr') as HTMLElement);
const tick = (label: string, verb = 'Top up') =>
  fireEvent.click(screen.getByRole('checkbox', { name: `${verb} the batch of ${label}` }));
const typeDays = (value: string) =>
  fireEvent.change(screen.getByRole('textbox', { name: 'Days' }), { target: { value } });

/** The bar's line of what the ticked batches come to, by its whole text, the total's own element and all. */
const summary = (text: string) =>
  screen.getByText((_content, element) => element?.tagName === 'P' && element.textContent === text);

/** Start Wizard, under the tables. */
const startWizard = () => screen.getByRole('button', { name: 'Start Wizard' });

/** The bar's line of what the ticked batches come to, by how it starts, such as `To top up: 2 batches`. */
const counted = (start: string) =>
  screen.getByText((_content, element) => element?.tagName === 'P' && (element.textContent ?? '').startsWith(start));

/** Presses Start Wizard, and answers what the funding run was started with. */
async function startRun(runs: FakeFundingRuns) {
  fireEvent.click(startWizard());
  await waitFor(() => expect(runs.start).toHaveBeenCalledTimes(1));
  return startedWith(runs);
}

/** A top-up of `batches` for 30 days, as the run's choice names them: each with the node that pays for it. */
const topUp = (...batches: FundingRunBatch[]): FundingRunChoice => ({
  kind: 'stamps',
  operation: 'topup',
  days: 30,
  batches,
});

afterEach(() => {
  vi.useRealTimers();
});

describe('the batches', () => {
  it("lists the catalogue batch on top, then each stage's, each with its node, depth, time left and fill", async () => {
    serve(() => makeStampView());
    await openStamps();

    expect(screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual([
      'Catalogue batch',
      'Archive stamps',
      'Main stage',
      'Second stage',
      'Added batches',
    ]);
    expect(screen.getByText(/^Batches as the manager read them/)).toBeInTheDocument();

    const catalogue = rowOf('Catalogue batch', 'catalogue-node');
    expect(catalogue.getByText('0xaaaaaa…aaaaaa')).toHaveAttribute('title', BATCH.catalogue);
    expect(catalogue.getByRole('button', { name: 'copy batch id' })).toBeInTheDocument();
    expect(catalogue.getByText('uploader')).toBeInTheDocument();
    expect(catalogue.queryByText('Confirmed')).not.toBeInTheDocument();
    expect(catalogue.getByText('20')).toBeInTheDocument();
    expect(catalogue.getByText('40 days')).toBeInTheDocument();
    expect(catalogue.getByText('25%')).toBeInTheDocument();
    expect(catalogue.queryByText('Immutable')).not.toBeInTheDocument();

    const uploader = rowOf('Batches of Main stage', 'stage-1-uploader');
    expect(uploader.getByText('Main stage · uploader')).toBeInTheDocument();
    expect(uploader.getByText('Immutable')).toBeInTheDocument();
    expect(uploader.getByText('22')).toBeInTheDocument();
    expect(uploader.getByText('12 days')).toBeInTheDocument();
    expect(uploader.getByText('50%')).toBeInTheDocument();

    // A gateway has no batch, so no row.
    expect(table('Batches of Main stage').queryByText('stage-1-gateway')).not.toBeInTheDocument();
    expect(screen.getByText(TODAYS_PRICE_CAPTION)).toBeInTheDocument();
  });

  it('has no tick box for an expired batch or one its node could not be read about, and says why instead', async () => {
    serve(() => makeStampView());
    await openStamps();

    const expired = rowOf('Batches of Main stage', 'rung-720p');
    expect(expired.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(expired.getByText('Expired')).toBeInTheDocument();
    expect(expired.getByText(EXPIRED_TEXT)).toBeInTheDocument();

    const unread = rowOf('Batches of Main stage', 'rung-1080p');
    expect(unread.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(unread.getByText('The node did not answer in time.')).toBeInTheDocument();

    expect(rowOf('Batches of Main stage', 'stage-1-uploader').getByRole('checkbox')).not.toBeChecked();
  });

  it('keeps the header row one line high for either operation, in columns as wide as their headers need', async () => {
    serve(() => makeStampView());
    await openStamps();
    const catalogue = () => screen.getByRole('table', { name: 'Catalogue batch' });
    const headers = () => within(catalogue()).getAllByRole('columnheader');
    const px = (element: HTMLElement, property: 'width' | 'minWidth') =>
      Number.parseFloat(getComputedStyle(element)[property]);
    /** The least width the batch column keeps beside the others, as the table had it at its first widths. */
    const batchLeast = 256;

    for (const operation of ['Top up', 'Dilute']) {
      fireEvent.click(screen.getByRole('button', { name: operation }));
      for (const header of headers()) expect(header, header.textContent ?? '').toHaveStyle({ whiteSpace: 'nowrap' });
      const fixed = headers()
        .filter((header) => header.textContent !== 'Batch')
        .reduce((sum, header) => sum + px(header, 'width'), 0);
      expect(px(catalogue(), 'minWidth'), operation).toBeGreaterThanOrEqual(fixed + batchLeast);
    }
    const widthOf = (label: string) =>
      px(headers().find((header) => header.textContent === label) as HTMLElement, 'width');
    // Dilute is on, with its new depth; then Top up, whose time left after is the longest header of all.
    expect(widthOf('New depth')).toBeGreaterThanOrEqual(112);
    expect(widthOf('Depth')).toBeGreaterThanOrEqual(80);
    fireEvent.click(screen.getByRole('button', { name: 'Top up' }));
    expect(widthOf('Time left after')).toBeGreaterThanOrEqual(140);
  });

  it('says when the manager reports no batches, as one older than the Stamps tab does', async () => {
    serve(() => makeView());
    await openStamps();

    expect(screen.getByText(NO_BATCHES_REPORTED)).toBeInTheDocument();
    expect(screen.getByText('The manager reports no catalogue batch.')).toBeInTheDocument();
    expect(screen.getAllByText('The manager reports no batch for this stage.')).toHaveLength(2);
  });
});

describe("a batch whose node's wallet was not read", () => {
  /** The Stamps view whose second stage's rung could not be read about its wallet, its batch read whole. */
  function withWalletUnread(): FundingView {
    const view = makeStampView();
    const [rung] = view.stages[1]?.nodes ?? [];
    if (view.stages[1] && rung) {
      view.stages[1].nodes = [
        { ...rung, walletAddress: null, xdaiWei: null, xbzzPlur: null, readError: 'The node did not answer.' },
      ];
    }
    return view;
  }

  it("has no tick box, says why in its row, and is skipped by Select all and its group's tick box", async () => {
    serve(() => withWalletUnread());
    await openStamps();

    const row = rowOf('Batches of Second stage', 'pool-360p');
    expect(row.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(row.getByText(WALLET_UNREAD_TEXT)).toBeInTheDocument();
    expect(row.getByText('Wallet not read')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Top up every batch of Second stage' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Select all' }));
    expect(screen.getByRole('checkbox', { name: 'Top up the batch of catalogue-node' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Top up the batch of stage-1-uploader' })).toBeChecked();
    expect(counted('To top up: 2 batches')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Select all' })).toBeDisabled();
    expect(screen.queryByText('The wallet of pool-360p could not be read.')).not.toBeInTheDocument();
  });

  it('neither counts nor asks for a tick left on it from before its wallet went unread', async () => {
    let view = makeStampView();
    serve(() => view);
    const { runs } = await openStamps();
    tick('catalogue-node');
    tick('pool-360p');
    expect(counted('To top up: 2 batches')).toBeInTheDocument();
    expect(startWizard()).toBeEnabled();

    // The rung's node does not answer about its wallet the next time the view is read.
    view = withWalletUnread();
    fireEvent.click(screen.getByRole('tab', { name: 'Balance' }));
    await screen.findAllByRole('heading', { level: 3 });
    fireEvent.click(screen.getByRole('tab', { name: 'Stamps' }));
    await screen.findByRole('heading', { name: 'Catalogue batch' });
    expect(rowOf('Batches of Second stage', 'pool-360p').queryByRole('checkbox')).not.toBeInTheDocument();
    expect(
      summary('To top up: 1 batch, 30 days more each, 1.436 xBZZ in all (with 0.131 xBZZ margin).'),
    ).toBeInTheDocument();
    expect(screen.queryByText('The wallet of pool-360p could not be read.')).not.toBeInTheDocument();
    expect(startWizard()).toBeEnabled();

    const request = await startRun(runs);
    expect(request?.choice).toEqual(topUp({ nodeId: 'catalogue:bee', batchId: BATCH.catalogue }));
    expect(request?.title).toBe('Top up 1 batch');
  });
});

describe('Select all and Clear', () => {
  const selectAll = () => screen.getByRole('button', { name: 'Select all' });
  const clear = () => screen.getByRole('button', { name: 'Clear' });
  const ticks = () =>
    screen.getAllByRole('checkbox', { name: /the batch of/ }).map((box) => (box as HTMLInputElement).checked);

  it("ticks every batch that has a tick box, the catalogue's among them, and Clear unticks them all", async () => {
    serve(() => makeStampView());
    await openStamps();
    expect(selectAll()).toBeEnabled();
    expect(clear()).toBeDisabled();

    fireEvent.click(selectAll());
    // The catalogue's, the uploader's and the rung's: the expired batch and the unread one have no tick box.
    expect(ticks()).toEqual([true, true, true]);
    expect(screen.getByRole('checkbox', { name: 'Top up the batch of catalogue-node' })).toBeChecked();
    expect(counted('To top up: 3 batches')).toBeInTheDocument();
    expect(selectAll()).toBeDisabled();
    expect(clear()).toBeEnabled();

    tick('pool-360p');
    expect(selectAll()).toBeEnabled();
    fireEvent.click(clear());
    expect(ticks()).toEqual([false, false, false]);
    expect(counted('To top up: 0 batches')).toBeInTheDocument();
    expect(startWizard()).toBeDisabled();
    expect(clear()).toBeDisabled();

    // The same for a dilution.
    fireEvent.click(screen.getByRole('button', { name: 'Dilute' }));
    fireEvent.click(selectAll());
    expect(screen.getByRole('checkbox', { name: 'Dilute the batch of stage-1-uploader' })).toBeChecked();
    expect(counted('To dilute: 3 batches')).toBeInTheDocument();
  });

  it('ticks a batch two stages share in both places, and counts it once', async () => {
    const pooled = `0x${'ff'.repeat(32)}`;
    const shared = makeNode({
      nodeId: 'pool:720p',
      label: 'shared-720p',
      role: 'rung',
      batch: makeBatch({ batchId: pooled }),
    });
    const view = makeStampView();
    view.stages[0]?.nodes.push(shared);
    view.stages[1]?.nodes.push(shared);
    serve(() => view);
    await openStamps();

    fireEvent.click(selectAll());
    const boxes = screen.getAllByRole('checkbox', { name: 'Top up the batch of shared-720p' });
    expect(boxes.map((box) => (box as HTMLInputElement).checked)).toEqual([true, true]);
    expect(counted('To top up: 4 batches')).toBeInTheDocument();
  });

  it('is disabled while no batch has a tick box', async () => {
    serve(() => makeView());
    await openStamps();
    expect(selectAll()).toBeDisabled();
    expect(clear()).toBeDisabled();
  });
});

describe("a group's tick box", () => {
  const group = (name: string) => screen.getByRole('checkbox', { name });
  const ROW_480P = `0x${'99'.repeat(32)}`;

  /** The Stamps view with a second batch on the main stage that can take an operation: a rung's of 480p. */
  function withTwoOnMain(): FundingView {
    const view = makeStampView();
    view.stages[0]?.nodes.push(
      makeNode({ nodeId: 'stage-1:480p', label: 'rung-480p', role: 'rung', batch: makeBatch({ batchId: ROW_480P }) }),
    );
    return view;
  }

  it('ticks every batch of its group that has a tick box, clears them once all are, and shows a dash while some are', async () => {
    serve(() => withTwoOnMain());
    await openStamps();
    const main = group('Top up every batch of Main stage');
    expect(main).not.toBeChecked();
    expect(main).not.toBePartiallyChecked();

    tick('rung-480p');
    expect(main).toBePartiallyChecked();
    expect(main).not.toBeChecked();

    fireEvent.click(main);
    expect(main).toBeChecked();
    expect(main).not.toBePartiallyChecked();
    expect(screen.getByRole('checkbox', { name: 'Top up the batch of stage-1-uploader' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Top up the batch of rung-480p' })).toBeChecked();
    // Only its own group's: the catalogue's and the second stage's are as they were.
    expect(screen.getByRole('checkbox', { name: 'Top up the batch of catalogue-node' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Top up the batch of pool-360p' })).not.toBeChecked();
    expect(counted('To top up: 2 batches')).toBeInTheDocument();

    fireEvent.click(main);
    expect(screen.getByRole('checkbox', { name: 'Top up the batch of stage-1-uploader' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Top up the batch of rung-480p' })).not.toBeChecked();
    expect(main).not.toBePartiallyChecked();

    // The catalogue's has the one batch, and a dilution's tick boxes say so.
    fireEvent.click(group('Top up the catalogue batch'));
    expect(screen.getByRole('checkbox', { name: 'Top up the batch of catalogue-node' })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Dilute' }));
    fireEvent.click(group('Dilute every batch of Main stage'));
    expect(screen.getByRole('checkbox', { name: 'Dilute the batch of rung-480p' })).toBeChecked();
    expect(group('Dilute the catalogue batch')).not.toBeChecked();
  });

  it('is disabled for a group none of whose batches has a tick box, and for one with no batch', async () => {
    const view = makeStampView();
    const [rung] = view.stages[1]?.nodes ?? [];
    if (view.stages[1] && rung?.batch) {
      view.stages[1].nodes = [{ ...rung, batch: { ...rung.batch, usable: false, ttlSeconds: 0 } }];
    }
    serve(() => view);
    await openStamps();
    expect(group('Top up every batch of Second stage')).toBeDisabled();
    expect(group('Top up every batch of Main stage')).toBeEnabled();

    cleanup();
    serve(() => makeView());
    await openStamps();
    expect(group('Top up the catalogue batch')).toBeDisabled();
    expect(group('Top up every batch of Main stage')).toBeDisabled();
  });

  it('ticks a batch two stages share by its id, so it shows ticked under both and is asked for once', async () => {
    const pooled = `0x${'ff'.repeat(32)}`;
    const shared = makeNode({
      nodeId: 'pool:720p',
      label: 'shared-720p',
      role: 'rung',
      batch: makeBatch({ batchId: pooled }),
    });
    const view = makeStampView();
    view.stages[0]?.nodes.push(shared);
    view.stages[1]?.nodes.push(shared);
    serve(() => view);
    const { runs } = await openStamps();

    fireEvent.click(group('Top up every batch of Second stage'));
    const boxes = screen.getAllByRole('checkbox', { name: 'Top up the batch of shared-720p' });
    expect(boxes.map((box) => (box as HTMLInputElement).checked)).toEqual([true, true]);
    expect(group('Top up every batch of Second stage')).toBeChecked();
    // The main stage has the shared batch ticked and its uploader's not.
    expect(group('Top up every batch of Main stage')).toBePartiallyChecked();

    const request = await startRun(runs);
    expect(request?.title).toBe('Top up 2 batches');
    expect(request?.choice).toEqual(
      topUp({ nodeId: 'pool:720p', batchId: pooled }, { nodeId: 'stage-2:360p', batchId: BATCH.rung }),
    );
  });

  it("stands in line with the rows' tick boxes, in the tick column's width, and its name with the batch column", async () => {
    serve(() => makeStampView());
    await openStamps();
    const px = (element: Element, property: 'width' | 'paddingLeft') =>
      Number.parseFloat(getComputedStyle(element)[property]);
    const header = within(screen.getByRole('table', { name: 'Batches of Main stage' })).getAllByRole('columnheader');
    const tickColumn = header[0] as HTMLElement;
    const rowBox = screen.getByRole('checkbox', { name: 'Top up the batch of stage-1-uploader' });
    const rowCell = rowBox.closest('td') as HTMLElement;
    const groupBox = group('Top up every batch of Main stage');
    const holder = groupBox.closest('div') as HTMLElement;
    /** The outlined table's border, which the rows stand inside of. */
    const border = 1;

    // The box holding it is as wide as the tick column and the border, and sets it in as far as a row's cell does.
    expect(px(tickColumn, 'width')).toBe(56);
    expect(px(rowCell, 'paddingLeft')).toBe(16);
    expect(px(holder, 'width')).toBe(px(tickColumn, 'width') + border);
    expect(px(holder, 'paddingLeft')).toBe(px(rowCell, 'paddingLeft') + border);
    expect(getComputedStyle(holder).boxSizing).toBe('border-box');
    // Neither tick box pads itself, so both stand at the same place.
    expect(px(groupBox.parentElement as HTMLElement, 'paddingLeft')).toBe(0);
    expect(px(rowBox.parentElement as HTMLElement, 'paddingLeft')).toBe(0);
    // The name starts where the batch column's text does.
    const name = screen.getByRole('heading', { name: 'Main stage' });
    expect(px(name, 'paddingLeft')).toBe(px(header[1] as HTMLElement, 'paddingLeft'));
  });
});

describe('topping up', () => {
  it("shows a ticked batch's time left after, its cost and its node's xBZZ after, and what they come to", async () => {
    serve(() => makeStampView());
    await openStamps();

    const catalogue = rowOf('Catalogue batch', 'catalogue-node');
    expect(catalogue.getAllByText('—')).toHaveLength(3);
    expect(startWizard()).toBeDisabled();
    expect(screen.getByText('Tick a batch to top it up.')).toBeInTheDocument();

    tick('catalogue-node');
    expect(catalogue.getByText('70 days')).toBeInTheDocument();
    expect(catalogue.getByText('1.305 xBZZ')).toHaveAttribute('title', '1.30459631616 xBZZ');
    expect(catalogue.getByText('3.695 xBZZ')).toHaveAttribute('title', '3.69540368384 xBZZ');
    // The total with the wizard's 10% margin, and the margin, to three decimals as the rows have their amounts, and the
    // exact amounts on hover: 1.30459631616 xBZZ plus 10% of it is 1.435055947776, which the wizard sends as 1.436.
    const line = within(summary('To top up: 1 batch, 30 days more each, 1.436 xBZZ in all (with 0.131 xBZZ margin).'));
    expect(line.getByText('1.436 xBZZ')).toHaveAttribute('title', '1.436 xBZZ');
    expect(line.getByText('0.131 xBZZ')).toHaveAttribute('title', '0.13140368384 xBZZ');
    expect(startWizard()).toBeEnabled();

    tick('catalogue-node');
    expect(catalogue.queryByText('70 days')).not.toBeInTheDocument();
    expect(catalogue.getAllByText('—')).toHaveLength(3);
  });

  it('applies the days of the slider, a preset or the field to every ticked batch, with no cap in the field', async () => {
    serve(() => makeStampView());
    await openStamps();
    tick('catalogue-node');
    tick('pool-360p');
    const catalogue = rowOf('Catalogue batch', 'catalogue-node');
    const rung = rowOf('Batches of Second stage', 'pool-360p');
    const field = screen.getByRole('textbox', { name: 'Days' });
    const slider = screen.getByRole('slider', { name: 'Days to top up by' });
    expect(field).toHaveValue('30');
    expect(screen.getByRole('button', { name: '30 days' })).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByRole('button', { name: '7 days' }));
    expect(field).toHaveValue('7');
    expect(slider).toHaveAttribute('aria-valuenow', '7');
    expect(catalogue.getByText('47 days')).toBeInTheDocument();
    expect(rung.getByText('17 days')).toBeInTheDocument();

    fireEvent.change(slider, { target: { value: '120' } });
    expect(field).toHaveValue('120');
    expect(catalogue.getByText('160 days')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '30 days' })).toHaveAttribute('aria-pressed', 'false');

    typeDays('400');
    expect(slider).toHaveAttribute('aria-valuenow', '365');
    expect(catalogue.getByText('440 days')).toBeInTheDocument();
    // 17.3946175488 xBZZ on each of two nodes: 19.135 each with the margin, rounded up.
    expect(
      summary('To top up: 2 batches, 400 days more each, 38.270 xBZZ in all (with 3.481 xBZZ margin).'),
    ).toBeInTheDocument();

    // Only digits reach the field.
    typeDays('40.5');
    expect(field).toHaveValue('400');

    typeDays('');
    expect(screen.getByText(DAYS_PROBLEM)).toBeInTheDocument();
    expect(field.closest('[title]')).toHaveAttribute('title', DAYS_PROBLEM);
    expect(startWizard()).toBeDisabled();
    expect(catalogue.getAllByText('—')).toHaveLength(3);

    typeDays('0');
    expect(screen.getByText(DAYS_PROBLEM)).toBeInTheDocument();
    typeDays('1');
    expect(catalogue.getByText('41 days')).toBeInTheDocument();
    expect(screen.queryByText(DAYS_PROBLEM)).not.toBeInTheDocument();
  });

  it('shows a node short of xBZZ in red, with no link in its row, and Start Wizard on with no Fund all', async () => {
    serve(() => makeStampView());
    await openStamps();

    tick('stage-1-uploader');
    const row = rowOf('Batches of Main stage', 'stage-1-uploader');
    expect(row.getByText('42 days')).toBeInTheDocument();
    expect(row.getByText('5.218 xBZZ')).toHaveAttribute('title', '5.21838526464 xBZZ');
    expect(row.getByText('Short 0.219 xBZZ')).toHaveAttribute('title', '0.21838526464 xBZZ short');
    expect(row.queryByText('No xDAI for gas')).not.toBeInTheDocument();
    expect(row.queryByRole('button', { name: /Fund/ })).not.toBeInTheDocument();
    expect(screen.getByText('stage-1-uploader is short of 0.219 xBZZ for its top-ups.')).toBeInTheDocument();
    // Short of xBZZ and nothing else: Start Wizard stays on, and the funding wizard sends what the node lacks.
    expect(startWizard()).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Fund all' })).not.toBeInTheDocument();
  });

  it("says in red in a ticked batch's Wallet after that its node holds no xDAI, under what it lacks, in a row no taller", async () => {
    const view = makeStampView();
    const [uploader, ...rest] = view.stages[0]?.nodes ?? [];
    if (view.stages[0] && uploader) view.stages[0].nodes = [{ ...uploader, xdaiWei: '0' }, ...rest];
    if (view.catalogue) view.catalogue = { ...view.catalogue, xdaiWei: '0' };
    serve(() => view);
    await openStamps();
    const uploaderRow = rowOf('Batches of Main stage', 'stage-1-uploader');
    expect(uploaderRow.queryByText('No xDAI for gas')).not.toBeInTheDocument();

    tick('stage-1-uploader');
    tick('catalogue-node');
    // Short of xBZZ as well: the line stands under what the node lacks, in the same cell and the same red.
    const short = uploaderRow.getByText('Short 0.219 xBZZ');
    const noGas = uploaderRow.getByText('No xDAI for gas');
    const cell = short.closest('td') as HTMLElement;
    expect(noGas.closest('td')).toBe(cell);
    expect(short.compareDocumentPosition(noGas) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(getComputedStyle(noGas).color).not.toBe('');
    expect(getComputedStyle(noGas).color).toBe(getComputedStyle(short).color);
    expect(noGas).toHaveStyle({ whiteSpace: 'nowrap' });
    // Under the xBZZ after of a node that can pay for its top-up.
    const catalogue = rowOf('Catalogue batch', 'catalogue-node');
    expect(catalogue.getByText('3.695 xBZZ')).toBeInTheDocument();
    expect(catalogue.getByText('No xDAI for gas')).toBeInTheDocument();
    // The bar still says it, and Start Wizard stays on: the funding wizard sends the gas.
    expect(screen.getByText('stage-1-uploader holds no xDAI to pay the gas.')).toBeInTheDocument();
    expect(screen.getByText('catalogue-node holds no xDAI to pay the gas.')).toBeInTheDocument();
    expect(startWizard()).toBeEnabled();

    // Two lines of one line each, fewer than the batch cell's beside it, whose batch and node card set the row's height.
    const lines = (element: Element) => element.querySelectorAll('.MuiTypography-root').length;
    const batchCell = uploaderRow.getByText('0xbbbbbb…bbbbbb').closest('td') as HTMLElement;
    expect(lines(cell)).toBe(2);
    expect(lines(batchCell)).toBeGreaterThan(lines(cell));
  });

  it('keeps what was typed on the Balance tab while an operation of the Stamps tab starts a funding run', async () => {
    serve(() => makeStampView());
    const runs = fakeFundingRuns();
    renderWithRuns(<FundingPage />, runs);
    await screen.findByRole('heading', { name: 'Brand wallet' });
    fireEvent.change(screen.getByRole('textbox', { name: 'xBZZ to send to stage-1-uploader' }), {
      target: { value: '0.1' },
    });
    fireEvent.click(screen.getByRole('tab', { name: 'Stamps' }));
    await screen.findByRole('heading', { name: 'Catalogue batch' });
    tick('stage-1-uploader');
    expect(screen.getByText('stage-1-uploader is short of 0.219 xBZZ for its top-ups.')).toBeInTheDocument();

    // Start Wizard starts a run, whose wizard the header draws; the tab stays shown, and nothing goes to the Balance tab.
    await startRun(runs);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Stamps', selected: true })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Balance' }));
    const field = await screen.findByRole('textbox', { name: 'xBZZ to send to stage-1-uploader' });
    expect(field).toHaveValue('0.1');
    expect(field).not.toHaveFocus();
    expect(screen.queryByText(/includes a 10% margin/)).not.toBeInTheDocument();
  });

  it('holds a node with no xDAI for the gas, and one whose price of postage is not known, with Start Wizard off', async () => {
    const view = makeStampView({ postage: null });
    if (view.catalogue) view.catalogue = { ...view.catalogue, xdaiWei: '0' };
    serve(() => view);
    await openStamps();

    tick('catalogue-node');
    // No price, so the time left after, the cost and the xBZZ after are dashes; the missing xDAI is known all the same.
    expect(rowOf('Catalogue batch', 'catalogue-node').getAllByText('—')).toHaveLength(3);
    expect(rowOf('Catalogue batch', 'catalogue-node').getByText('No xDAI for gas')).toBeInTheDocument();
    expect(screen.getByText(NO_PRICE_PROBLEM)).toBeInTheDocument();
    expect(screen.getByText('catalogue-node holds no xDAI to pay the gas.')).toBeInTheDocument();
    // The price is not known, which no funding mends, so Start Wizard is off.
    expect(startWizard()).toBeDisabled();
  });

  it('ticks a batch two stages share in both places, and asks for it once', async () => {
    const pooled = `0x${'ff'.repeat(32)}`;
    const shared = makeNode({
      nodeId: 'pool:720p',
      label: 'shared-720p',
      role: 'rung',
      batch: makeBatch({ batchId: pooled }),
    });
    const view = makeStampView();
    view.stages[0]?.nodes.push(shared);
    view.stages[1]?.nodes.push(shared);
    serve(() => view);
    const { runs } = await openStamps();

    const boxes = () => screen.getAllByRole('checkbox', { name: 'Top up the batch of shared-720p' });
    expect(boxes()).toHaveLength(2);
    fireEvent.click(boxes()[1] as HTMLElement);
    expect(boxes().map((box) => (box as HTMLInputElement).checked)).toEqual([true, true]);

    const request = await startRun(runs);
    expect(request?.title).toBe('Top up 1 batch');
    expect(request?.choice).toEqual(topUp({ nodeId: 'pool:720p', batchId: pooled }));
  });
});

describe('diluting', () => {
  it('shows the new depth and the time left after, by one step or two, and refuses under 7 days', async () => {
    serve(() => makeStampView());
    await openStamps();

    tick('catalogue-node');
    fireEvent.click(screen.getByRole('button', { name: 'Dilute' }));
    // The ticks go with the operation they were made for.
    expect(screen.getByRole('checkbox', { name: 'Dilute the batch of catalogue-node' })).not.toBeChecked();
    expect(
      table('Catalogue batch')
        .getAllByRole('columnheader')
        .map((cell) => cell.textContent),
    ).toEqual(['', 'Batch', 'Depth', 'Time left', 'Fill', 'New depth', 'Time left after']);
    expect(screen.getByText(TODAYS_PRICE_CAPTION)).toBeInTheDocument();

    tick('catalogue-node', 'Dilute');
    const catalogue = rowOf('Catalogue batch', 'catalogue-node');
    expect(catalogue.getByText('21')).toBeInTheDocument();
    expect(catalogue.getByText('20 days')).toBeInTheDocument();
    expect(screen.getByText('To dilute: 1 batch, 1 step deeper each.')).toBeInTheDocument();
    expect(startWizard()).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: '2 steps' }));
    expect(catalogue.getByText('22')).toBeInTheDocument();
    expect(catalogue.getByText('10 days')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '1 step' }));
    tick('stage-1-uploader', 'Dilute');
    const uploader = rowOf('Batches of Main stage', 'stage-1-uploader');
    expect(uploader.getByText('6 days 0 h')).toBeInTheDocument();
    expect(uploader.getByText('It would leave the batch under 7 days.')).toBeInTheDocument();
    expect(
      screen.getByText('The batch 0xbbbbbb…bbbbbb of stage-1-uploader: It would leave the batch under 7 days.'),
    ).toBeInTheDocument();
    expect(startWizard()).toBeDisabled();
  });

  it('sends nothing to a node that holds no xBZZ, which a dilution needs none of', async () => {
    const view = makeStampView();
    if (view.catalogue) view.catalogue = { ...view.catalogue, xbzzPlur: '0' };
    serve(() => view);
    const { runs } = await openStamps();
    fireEvent.click(screen.getByRole('button', { name: 'Dilute' }));

    tick('catalogue-node', 'Dilute');
    expect(screen.queryByText(/catalogue-node is short/)).not.toBeInTheDocument();
    const request = await startRun(runs);
    expect(request?.title).toBe('Dilute 1 batch');
    expect(request?.needs).toEqual([]);
  });

  it('starts a run for the dilutions with the steps chosen, which apply to every ticked batch', async () => {
    // The second stage's rung has 40 days left, so two steps leave it 10.
    const view = makeStampView();
    const [rung] = view.stages[1]?.nodes ?? [];
    if (view.stages[1] && rung?.batch) {
      view.stages[1].nodes = [{ ...rung, batch: { ...rung.batch, ttlSeconds: 40 * DAY } }];
    }
    serve(() => view);
    const { runs } = await openStamps();

    fireEvent.click(screen.getByRole('button', { name: 'Dilute' }));
    fireEvent.click(screen.getByRole('button', { name: '2 steps' }));
    tick('catalogue-node', 'Dilute');
    tick('pool-360p', 'Dilute');
    expect(screen.getByText('To dilute: 2 batches, 2 steps deeper each.')).toBeInTheDocument();

    expect(await startRun(runs)).toEqual({
      choice: {
        kind: 'stamps',
        operation: 'dilute',
        steps: 2,
        batches: [
          { nodeId: 'catalogue:bee', batchId: BATCH.catalogue },
          { nodeId: 'stage-2:360p', batchId: BATCH.rung },
        ],
      },
      title: 'Dilute 2 batches',
      needs: [],
    });
  });
});

describe('starting a run for a stamp bulk', () => {
  it('starts a run with each ticked batch and the days, takes the ticks, and reads the view again as a run moves on', async () => {
    const fetchMock = serve(() => makeStampView());
    const { runs, moveOn } = await openStamps();

    tick('catalogue-node');
    tick('pool-360p');
    expect(await startRun(runs)).toEqual({
      choice: topUp(
        { nodeId: 'catalogue:bee', batchId: BATCH.catalogue },
        { nodeId: 'stage-2:360p', batchId: BATCH.rung },
      ),
      title: 'Top up 2 batches',
      needs: [],
    });
    // The run holds the batches as they were ticked: the tab's ticks are its now.
    await waitFor(() =>
      expect(screen.getByRole('checkbox', { name: 'Top up the batch of catalogue-node' })).not.toBeChecked(),
    );
    expect(screen.getByRole('checkbox', { name: 'Top up the batch of pool-360p' })).not.toBeChecked();
    expect(screen.getByText('Tick a batch to top it up.')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // A run that moves on has the tab read its view again, which shows what the run did.
    const views = viewsOf(fetchMock);
    await moveOn();
    await waitFor(() => expect(viewsOf(fetchMock)).toBe(views + 1));
  });

  it('unticks the batches a run held once it finishes, however they came to be ticked, and keeps every other tick', async () => {
    serve(() => makeStampView());
    const held = makeRun({ choice: topUp({ nodeId: 'catalogue:bee', batchId: BATCH.catalogue }) });
    const { setRuns } = await openStamps(fakeFundingRuns({ runs: [held] }));
    // Ticked while the run holds it, as Start Wizard leaves a batch when it opens that run in place of a new one.
    tick('catalogue-node');
    tick('pool-360p');

    await setRuns([{ ...held, state: 'done', finishedAt: '2026-12-01T10:10:00.000Z', actions: ['dismiss'] }]);
    expect(screen.getByRole('checkbox', { name: 'Top up the batch of catalogue-node' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Top up the batch of pool-360p' })).toBeChecked();
  });

  it('keeps the ticks of a run that leaves the list while open, cancelled with nothing moved', async () => {
    serve(() => makeStampView());
    const held = makeRun({ choice: topUp({ nodeId: 'catalogue:bee', batchId: BATCH.catalogue }) });
    const { setRuns } = await openStamps(fakeFundingRuns({ runs: [held] }));
    tick('catalogue-node');

    await setRuns([]);
    expect(screen.getByRole('checkbox', { name: 'Top up the batch of catalogue-node' })).toBeChecked();
  });
});

describe('the selection, while the page stays open', () => {
  /** Shows another tab, then the Stamps tab again, once its batches are drawn. */
  async function away(to: 'Balance' | 'Chequebooks') {
    fireEvent.click(screen.getByRole('tab', { name: to }));
    await screen.findAllByRole('heading', { level: 3 });
    fireEvent.click(screen.getByRole('tab', { name: 'Stamps' }));
    await screen.findByRole('heading', { name: 'Catalogue batch' });
  }

  it('keeps the operation, the days, the steps and the ticks while another tab is shown', async () => {
    serve(() => makeStampView());
    await openStamps();
    fireEvent.click(screen.getByRole('button', { name: 'Dilute' }));
    fireEvent.click(screen.getByRole('button', { name: '2 steps' }));
    tick('catalogue-node', 'Dilute');

    await away('Balance');
    expect(screen.getByRole('button', { name: 'Dilute' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: '2 steps' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('checkbox', { name: 'Dilute the batch of catalogue-node' })).toBeChecked();
    expect(screen.getByText('To dilute: 1 batch, 2 steps deeper each.')).toBeInTheDocument();

    // Switching the operation still clears the ticks; a top-up's days stay as typed.
    fireEvent.click(screen.getByRole('button', { name: 'Top up' }));
    expect(screen.getByRole('checkbox', { name: 'Top up the batch of catalogue-node' })).not.toBeChecked();
    typeDays('7');
    tick('pool-360p');
    await away('Chequebooks');
    expect(screen.getByRole('textbox', { name: 'Days' })).toHaveValue('7');
    expect(screen.getByRole('checkbox', { name: 'Top up the batch of pool-360p' })).toBeChecked();
    expect(rowOf('Batches of Second stage', 'pool-360p').getByText('17 days')).toBeInTheDocument();
    expect(startWizard()).toBeEnabled();
  });

  it('reads the batches again as it is shown, and neither counts nor asks for a tick left on one that has expired', async () => {
    let view = makeStampView();
    const fetchMock = serve(() => view);
    const { runs } = await openStamps();
    tick('catalogue-node');
    tick('pool-360p');
    expect(counted('To top up: 2 batches')).toBeInTheDocument();
    expect(startWizard()).toBeEnabled();

    // The rung's batch runs out while the Balance tab is shown.
    view = makeStampView();
    const [rung] = view.stages[1]?.nodes ?? [];
    if (view.stages[1] && rung?.batch) {
      view.stages[1].nodes = [{ ...rung, batch: { ...rung.batch, usable: false, ttlSeconds: 0 } }];
    }
    const reads = viewsOf(fetchMock);
    await away('Balance');
    expect(viewsOf(fetchMock)).toBe(reads + 2);
    expect(rowOf('Batches of Second stage', 'pool-360p').queryByRole('checkbox')).not.toBeInTheDocument();
    expect(rowOf('Batches of Second stage', 'pool-360p').getByText(EXPIRED_TEXT)).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Top up the batch of catalogue-node' })).toBeChecked();
    expect(
      summary('To top up: 1 batch, 30 days more each, 1.436 xBZZ in all (with 0.131 xBZZ margin).'),
    ).toBeInTheDocument();

    const request = await startRun(runs);
    expect(request?.choice).toEqual(topUp({ nodeId: 'catalogue:bee', batchId: BATCH.catalogue }));
    expect(request?.title).toBe('Top up 1 batch');
  });
});

describe('a stamp bulk still open', () => {
  it('is followed after a reload, read at once, and leaves Start Wizard on: a run starts while it is on its way', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let open: string | null = BULK;
    let item = makeStampItem({ txHash: TX_HASH });
    const fetchMock = serve(
      () => makeStampView({ openStampBulkId: open }),
      [{ path: STAMPS, respond: () => jsonOk({ items: [item] }) }],
    );
    const { runs } = await openStamps();

    const progress = within(await screen.findByRole('table', { name: 'Stamp operations sent' }));
    expect(await progress.findByText('Sent')).toBeInTheDocument();
    expect(progress.getByText('catalogue-node')).toBeInTheDocument();
    expect(progress.getByText('0xaaaaaa…aaaaaa')).toBeInTheDocument();
    expect(pollsOf(fetchMock)).toBe(1);
    expect(fetchMock.mock.calls.find(([url]) => String(url).startsWith(`${STAMPS}?`))?.[0]).toBe(
      `${STAMPS}?bulkId=${BULK}`,
    );
    // Another top-up starts while the bulk is on its way: its run waits for its turn at Run, and says so there.
    tick('catalogue-node');
    expect(startWizard()).toBeEnabled();
    expect(screen.queryByText(WAIT)).not.toBeInTheDocument();
    expect((await startRun(runs))?.choice).toEqual(topUp({ nodeId: 'catalogue:bee', batchId: BATCH.catalogue }));

    // The tab still follows the bulk until it settles.
    expect(progress.getByText('Sent')).toBeInTheDocument();
    item = { ...item, state: 'confirmed', settled: true };
    open = null;
    await act(() => vi.advanceTimersByTimeAsync(BULK_POLL_MS));
    expect(await screen.findByText('Done: the stamp operation is confirmed.')).toBeInTheDocument();
  });

  it('says of an operation not known yet that a new one waits, and of one settled so, to check the batch', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let item = makeStampItem({ state: 'unknown', txHash: TX_HASH, settled: false, watched: true });
    const fetchMock = serve(
      () => makeStampView({ openStampBulkId: BULK }),
      [{ path: STAMPS, respond: () => jsonOk({ items: [item] }) }],
    );
    await openStamps();

    const progress = within(await screen.findByRole('table', { name: 'Stamp operations sent' }));
    expect(await progress.findByText(STAMP_NOT_KNOWN_YET_NOTE)).toBeInTheDocument();
    expect(progress.getByText('Not known yet')).toBeInTheDocument();

    item = { ...item, settled: true };
    await act(() => vi.advanceTimersByTimeAsync(BULK_POLL_MS));
    expect(await progress.findByText(STAMP_DROPPED_NOTE)).toBeInTheDocument();
    expect(
      screen.getByText(
        'Done: 0 confirmed, 1 not known. This page still reads the one that may yet go through, every few seconds.',
      ),
    ).toBeInTheDocument();

    // Watched for ten minutes, then the page stops and offers Check again.
    await act(() => vi.advanceTimersByTimeAsync(BULK_POLL_LIMIT_MS));
    expect(await screen.findByRole('button', { name: 'Check again' })).toBeInTheDocument();
    const stoppedAt = pollsOf(fetchMock);
    await act(() => vi.advanceTimersByTimeAsync(BULK_POLL_MS * 3));
    expect(pollsOf(fetchMock)).toBe(stoppedAt);
  });
});

/** The Stamps tab alone, its selection kept as the Funding page keeps it. */
function StampsAlone() {
  const [selection, setSelection] = useState<StampSelection>(FIRST_STAMP_SELECTION);
  return <StampsTab selection={selection} onSelection={setSelection} />;
}

/** The Stamps tab alone under the funding runs `runs`, once its batches are drawn. Answers the runs. */
async function openStampsAlone(runs: FakeFundingRuns = fakeFundingRuns()) {
  renderWithRuns(<StampsAlone />, runs);
  await screen.findByRole('heading', { name: 'Catalogue batch' });
  return runs;
}

describe('Start Wizard, on the Stamps tab', () => {
  it('starts a run while funding is all that is missing, with what the node lacks and the margin', async () => {
    serve(() => makeStampView());
    const runs = await openStampsAlone();
    tick('stage-1-uploader');

    expect(await startRun(runs)).toEqual({
      choice: topUp({ nodeId: 'stage-1:bee', batchId: BATCH.stage }),
      title: 'Top up 1 batch',
      needs: [{ nodeId: 'stage-1:bee', fundPlur: xbzz('0.741'), noGas: false }],
    });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('says in its line what the run sends nodes that hold no xBZZ, the margin included', async () => {
    const view = makeStampView();
    if (view.catalogue) view.catalogue = { ...view.catalogue, xbzzPlur: '0' };
    const [uploader, ...others] = view.stages[0]?.nodes ?? [];
    if (view.stages[0] && uploader) view.stages[0].nodes = [{ ...uploader, xbzzPlur: '0' }, ...others];
    serve(() => view);
    const runs = await openStampsAlone();
    tick('catalogue-node');
    tick('stage-1-uploader');

    // 1.30459631616 and 5.21838526464 xBZZ, each with 10% of it and rounded up as it is sent: 1.436 and 5.741, where
    // their 6.5229815808 in all with 10% would be 7.17527973888.
    expect(
      summary('To top up: 2 batches, 30 days more each, 7.177 xBZZ in all (with 0.654 xBZZ margin).'),
    ).toBeInTheDocument();
    expect((await startRun(runs))?.needs).toEqual([
      { nodeId: 'catalogue:bee', fundPlur: xbzz('1.436'), noGas: false },
      { nodeId: 'stage-1:bee', fundPlur: xbzz('5.741'), noGas: false },
    ]);
  });

  it('starts a run for a dilution whose node holds no xDAI, for the gas alone', async () => {
    const view = makeStampView();
    if (view.catalogue) view.catalogue = { ...view.catalogue, xdaiWei: '0' };
    serve(() => view);
    const runs = await openStampsAlone();
    fireEvent.click(screen.getByRole('button', { name: 'Dilute' }));
    tick('catalogue-node', 'Dilute');

    const request = await startRun(runs);
    expect(request?.title).toBe('Dilute 1 batch');
    expect(request?.needs).toEqual([{ nodeId: 'catalogue:bee', fundPlur: null, noGas: true }]);
  });

  it('stays off while any other problem stands beside the funding one', async () => {
    const view = makeStampView({ postage: null });
    if (view.catalogue) view.catalogue = { ...view.catalogue, xdaiWei: '0' };
    serve(() => view);
    const runs = await openStampsAlone();
    tick('catalogue-node');

    expect(screen.getByText(NO_PRICE_PROBLEM)).toBeInTheDocument();
    expect(screen.getByText('catalogue-node holds no xDAI to pay the gas.')).toBeInTheDocument();
    expect(startWizard()).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Fund all' })).not.toBeInTheDocument();
    fireEvent.click(startWizard());
    expect(runs.start).not.toHaveBeenCalled();
  });

  it('starts a run with nothing to fund while nothing is missing, and the tab draws no dialog of its own', async () => {
    serve(() => makeStampView());
    const runs = await openStampsAlone();
    tick('catalogue-node');

    const request = await startRun(runs);
    expect(request?.title).toBe('Top up 1 batch');
    expect(request?.needs).toEqual([]);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('opens the open run that holds a ticked batch in place of a new one, and keeps the ticks', async () => {
    serve(() => makeStampView());
    // Another user's open run tops up the catalogue batch.
    const runs = await openStampsAlone(fakeFundingRuns({ runs: [makeRun()] }));
    tick('catalogue-node');
    tick('pool-360p');
    fireEvent.click(startWizard());

    await waitFor(() => expect(runs.openRun).toHaveBeenCalledWith(OPEN_RUN_ID));
    expect(runs.start).not.toHaveBeenCalled();
    expect(screen.getByRole('checkbox', { name: 'Top up the batch of catalogue-node' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Top up the batch of pool-360p' })).toBeChecked();
  });

  it('starts a run as usual once the run that held a batch has finished, which holds nothing', async () => {
    serve(() => makeStampView());
    const done = makeRun({ state: 'done', step: 'done', holds: [], actions: ['dismiss'] });
    const runs = await openStampsAlone(fakeFundingRuns({ runs: [done] }));
    tick('catalogue-node');

    expect((await startRun(runs))?.title).toBe('Top up 1 batch');
    expect(runs.openRun).not.toHaveBeenCalled();
  });

  it('keeps the ticks when the API answers that a listed run holds a batch, whose wizard the provider opened', async () => {
    serve(() => makeStampView());
    // The runs read last list the run without the batch; the API finds it holds it now, and the provider opens it.
    const listed = makeRun({ holds: [] });
    const runs = await openStampsAlone(fakeFundingRuns({ runs: [listed] }));
    runs.start.mockResolvedValueOnce(listed);
    tick('catalogue-node');

    await startRun(runs);
    expect(runs.openRun).not.toHaveBeenCalled();
    expect(screen.getByRole('checkbox', { name: 'Top up the batch of catalogue-node' })).toBeChecked();
  });

  it("says the API's sentence when all five runs are in use, keeps the ticks, and starts once a place is free", async () => {
    serve(() => makeStampView());
    const runs = await openStampsAlone();
    runs.start.mockRejectedValueOnce(new Error(FUNDING_RUNS_FULL));
    tick('catalogue-node');

    fireEvent.click(startWizard());
    expect(await screen.findByText(FUNDING_RUNS_FULL)).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Top up the batch of catalogue-node' })).toBeChecked();
    await waitFor(() => expect(startWizard()).toBeEnabled());

    fireEvent.click(startWizard());
    await waitFor(() => expect(runs.start).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText(FUNDING_RUNS_FULL)).not.toBeInTheDocument());
    await waitFor(() =>
      expect(screen.getByRole('checkbox', { name: 'Top up the batch of catalogue-node' })).not.toBeChecked(),
    );
  });

  it('holds Start Wizard off while its start is on its way', async () => {
    serve(() => makeStampView());
    const runs = await openStampsAlone();
    let answer: (run: FundingRun) => void = () => undefined;
    runs.start.mockImplementationOnce(
      () =>
        new Promise<FundingRun>((resolve) => {
          answer = resolve;
        }),
    );
    tick('catalogue-node');

    fireEvent.click(startWizard());
    await waitFor(() => expect(startWizard()).toBeDisabled());
    fireEvent.click(startWizard());
    expect(runs.start).toHaveBeenCalledTimes(1);
    await act(async () => answer(makeRun({ id: 'b0c1d2e3-f4a5-4b6c-8d7e-9f0a1b2c3d4e' })));
    expect(runs.start).toHaveBeenCalledTimes(1);
  });
});
