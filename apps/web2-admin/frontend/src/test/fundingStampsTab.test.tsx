import { useState } from 'react';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FundingStampItem, FundingView } from '@streaming-monorepo/web2-admin-common';

import { EARLIER_STAMP_OPERATIONS_SETTLING } from '../api';
import { EXPLORER_TX_URL } from '../components/funding/balance';
import { BULK_POLL_LIMIT_MS, BULK_POLL_MS } from '../components/funding/BulkProgress';
import { DILUTE_NOTE, readAgainFailed, READING_AGAIN, TOP_UP_NOTE } from '../components/funding/StampDialog';
import { READ_BACK_NOTE, STAMP_DROPPED_NOTE, STAMP_NOT_KNOWN_YET_NOTE } from '../components/funding/StampProgress';
import {
  DAYS_PROBLEM,
  EXPIRED_TEXT,
  FIRST_STAMP_SELECTION,
  NO_PRICE_PROBLEM,
  WALLET_UNREAD_TEXT,
  type StampSelection,
} from '../components/funding/stamps';
import { NO_BATCHES_REPORTED, StampsTab, TODAYS_PRICE_CAPTION } from '../components/funding/StampsTab';
import type { FundingWizardRequest } from '../components/funding/wizard';
import { FundingPage } from '../pages/FundingPage';
import {
  BATCH,
  makeArchiveStamps,
  makeBatch,
  makeNode,
  makeStampItem,
  makeStampView,
  makeView,
  POSTAGE,
  THIRTY_DAYS_DEPTH_20,
  xbzz,
} from './fundingFixtures';
import { jsonError, jsonOk, mockFetch, renderWithProviders, type Route } from './helpers';
import { drawRun, fundedStage } from './wizardRun';
import { RUN_DONE } from '../components/funding/WizardRuns';

/** The price of postage the view shows, which every top-up is asked for with. */
const PRICE = POSTAGE.pricePerChunkPerBlockPlur;
const FUNDING = '/api/funding';
const ARCHIVE_STAMPS = '/api/archive/stamps';
const STAMPS = '/api/funding/stamp-operations';
const TX_HASH = `0x${'ab'.repeat(32)}`;
const BULK = '3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f';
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

const bodyOf = (fetchMock: ReturnType<typeof mockFetch>, path: string) => {
  const call = fetchMock.mock.calls.find(([url, init]) => String(url) === path && init?.method === 'POST');
  return JSON.parse(String(call?.[1]?.body)) as unknown;
};

/** How many times the page read a stamp bulk, and how many times the view. */
const pollsOf = (fetchMock: ReturnType<typeof mockFetch>) =>
  fetchMock.mock.calls.filter(([url]) => String(url).startsWith(`${STAMPS}?`)).length;
const viewsOf = (fetchMock: ReturnType<typeof mockFetch>) =>
  fetchMock.mock.calls.filter(([url]) => String(url) === FUNDING).length;

/** The Funding page on its Stamps tab, once its batches are drawn. */
async function openStamps() {
  renderWithProviders(<FundingPage />);
  fireEvent.click(screen.getByRole('tab', { name: 'Stamps' }));
  await screen.findByRole('heading', { name: 'Catalogue batch' });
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

/**
 * Opens the confirm dialog with the bar's button, `button`, and answers it once the view it reads again as it opens is
 * back and its own button, `verb`, is free.
 */
async function openDialog(button: string, verb: string, title?: string) {
  fireEvent.click(screen.getByRole('button', { name: button }));
  const dialog = within(await screen.findByRole('dialog', title ? { name: title } : {}));
  await waitFor(() => expect(dialog.getByRole('button', { name: verb })).toBeEnabled());
  return dialog;
}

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
    ]);
    expect(screen.getByText(/^Batches as the manager read them/)).toBeInTheDocument();

    const catalogue = rowOf('Catalogue batch', 'catalogue-node');
    expect(catalogue.getByText('0xaaaaaa…aaaaaa')).toHaveAttribute('title', BATCH.catalogue);
    expect(catalogue.getByRole('button', { name: 'copy batch id' })).toBeInTheDocument();
    expect(catalogue.getByText('uploader')).toBeInTheDocument();
    expect(catalogue.getByText('Confirmed')).toBeInTheDocument();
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
    expect(screen.getByRole('button', { name: 'Top up 2 batches' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Select all' })).toBeDisabled();
    expect(screen.queryByText('The wallet of pool-360p could not be read.')).not.toBeInTheDocument();
  });

  it('neither counts nor asks for a tick left on it from before its wallet went unread', async () => {
    let view = makeStampView();
    const sent = makeStampItem();
    const fetchMock = serve(
      () => view,
      [
        { path: STAMPS, method: 'POST', respond: () => jsonOk({ bulkId: BULK, items: [sent] }, 202) },
        { path: STAMPS, respond: () => jsonOk({ items: [sent] }) },
      ],
    );
    await openStamps();
    tick('catalogue-node');
    tick('pool-360p');
    expect(screen.getByRole('button', { name: 'Top up 2 batches' })).toBeEnabled();

    // The rung's node does not answer about its wallet the next time the view is read.
    view = withWalletUnread();
    fireEvent.click(screen.getByRole('tab', { name: 'Balance' }));
    await screen.findAllByRole('heading', { level: 3 });
    fireEvent.click(screen.getByRole('tab', { name: 'Stamps' }));
    await screen.findByRole('heading', { name: 'Catalogue batch' });
    expect(rowOf('Batches of Second stage', 'pool-360p').queryByRole('checkbox')).not.toBeInTheDocument();
    expect(summary('To top up: 1 batch, 30 days more each, 1.305 xBZZ in all.')).toBeInTheDocument();
    expect(screen.queryByText('The wallet of pool-360p could not be read.')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Top up 1 batch' })).toBeEnabled();

    const dialog = await openDialog('Top up 1 batch', 'Top up', 'Top up 1 batch?');
    fireEvent.click(dialog.getByRole('button', { name: 'Top up' }));
    await waitFor(() =>
      expect(bodyOf(fetchMock, STAMPS)).toEqual({
        items: [
          {
            kind: 'topup',
            nodeId: 'catalogue:bee',
            batchId: BATCH.catalogue,
            expectedDepth: 20,
            days: 30,
            pricePerChunkPerBlockPlur: PRICE,
          },
        ],
      }),
    );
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
    expect(screen.getByRole('button', { name: 'Top up 3 batches' })).toBeInTheDocument();
    expect(selectAll()).toBeDisabled();
    expect(clear()).toBeEnabled();

    tick('pool-360p');
    expect(selectAll()).toBeEnabled();
    fireEvent.click(clear());
    expect(ticks()).toEqual([false, false, false]);
    expect(screen.getByRole('button', { name: 'Top up 0 batches' })).toBeDisabled();
    expect(clear()).toBeDisabled();

    // The same for a dilution.
    fireEvent.click(screen.getByRole('button', { name: 'Dilute' }));
    fireEvent.click(selectAll());
    expect(screen.getByRole('checkbox', { name: 'Dilute the batch of stage-1-uploader' })).toBeChecked();
    expect(screen.getByRole('button', { name: 'Dilute 3 batches' })).toBeInTheDocument();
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
    expect(screen.getByRole('button', { name: 'Top up 4 batches' })).toBeInTheDocument();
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
    expect(screen.getByRole('button', { name: 'Top up 2 batches' })).toBeInTheDocument();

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
    const sent = makeStampItem({ nodeId: 'pool:720p', nodeLabel: 'shared-720p', batchId: pooled });
    const fetchMock = serve(
      () => view,
      [
        { path: STAMPS, method: 'POST', respond: () => jsonOk({ bulkId: BULK, items: [sent] }, 202) },
        { path: STAMPS, respond: () => jsonOk({ items: [sent] }) },
      ],
    );
    await openStamps();

    fireEvent.click(group('Top up every batch of Second stage'));
    const boxes = screen.getAllByRole('checkbox', { name: 'Top up the batch of shared-720p' });
    expect(boxes.map((box) => (box as HTMLInputElement).checked)).toEqual([true, true]);
    expect(group('Top up every batch of Second stage')).toBeChecked();
    // The main stage has the shared batch ticked and its uploader's not.
    expect(group('Top up every batch of Main stage')).toBePartiallyChecked();

    const dialog = await openDialog('Top up 2 batches', 'Top up', 'Top up 2 batches?');
    fireEvent.click(dialog.getByRole('button', { name: 'Top up' }));
    await waitFor(() =>
      expect(bodyOf(fetchMock, STAMPS)).toEqual({
        items: [
          {
            kind: 'topup',
            nodeId: 'pool:720p',
            batchId: pooled,
            expectedDepth: 20,
            days: 30,
            pricePerChunkPerBlockPlur: PRICE,
          },
          {
            kind: 'topup',
            nodeId: 'stage-2:360p',
            batchId: BATCH.rung,
            expectedDepth: 20,
            days: 30,
            pricePerChunkPerBlockPlur: PRICE,
          },
        ],
      }),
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
    expect(screen.getByRole('button', { name: 'Top up 0 batches' })).toBeDisabled();
    expect(screen.getByText('Tick a batch to top it up.')).toBeInTheDocument();

    tick('catalogue-node');
    expect(catalogue.getByText('70 days')).toBeInTheDocument();
    expect(catalogue.getByText('1.305 xBZZ')).toHaveAttribute('title', '1.30459631616 xBZZ');
    expect(catalogue.getByText('3.695 xBZZ')).toHaveAttribute('title', '3.69540368384 xBZZ');
    // The total to three decimals, as the rows have their amounts, and the exact amount on hover.
    const total = within(summary('To top up: 1 batch, 30 days more each, 1.305 xBZZ in all.')).getByText('1.305 xBZZ');
    expect(total).toHaveAttribute('title', '1.30459631616 xBZZ');
    expect(screen.getByRole('button', { name: 'Top up 1 batch' })).toBeEnabled();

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
    expect(summary('To top up: 2 batches, 400 days more each, 34.789 xBZZ in all.')).toBeInTheDocument();

    // Only digits reach the field.
    typeDays('40.5');
    expect(field).toHaveValue('400');

    typeDays('');
    expect(screen.getByText(DAYS_PROBLEM)).toBeInTheDocument();
    expect(field.closest('[title]')).toHaveAttribute('title', DAYS_PROBLEM);
    expect(screen.getByRole('button', { name: 'Top up 2 batches' })).toBeDisabled();
    expect(catalogue.getAllByText('—')).toHaveLength(3);

    typeDays('0');
    expect(screen.getByText(DAYS_PROBLEM)).toBeInTheDocument();
    typeDays('1');
    expect(catalogue.getByText('41 days')).toBeInTheDocument();
    expect(screen.queryByText(DAYS_PROBLEM)).not.toBeInTheDocument();
  });

  it('shows a node short of xBZZ in red, with no link in its row, and Fund all beside the button', async () => {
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
    // Short of xBZZ and nothing else: the button stays on, and opens the funding wizard.
    expect(screen.getByRole('button', { name: 'Top up 1 batch' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Fund all' })).toBeEnabled();

    // Gone once nothing ticked lacks anything.
    tick('stage-1-uploader');
    expect(screen.queryByRole('button', { name: 'Fund all' })).not.toBeInTheDocument();
    tick('catalogue-node');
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
    // The bar still says it, and Fund all stands beside the button.
    expect(screen.getByText('stage-1-uploader holds no xDAI to pay the gas.')).toBeInTheDocument();
    expect(screen.getByText('catalogue-node holds no xDAI to pay the gas.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Fund all' })).toBeInTheDocument();

    // Two lines of one line each, fewer than the batch cell's beside it, whose batch and node card set the row's height.
    const lines = (element: Element) => element.querySelectorAll('.MuiTypography-root').length;
    const batchCell = uploaderRow.getByText('0xbbbbbb…bbbbbb').closest('td') as HTMLElement;
    expect(lines(cell)).toBe(2);
    expect(lines(batchCell)).toBeGreaterThan(lines(cell));
  });

  it('goes from Fund all to the Balance tab with what the node lacks entered, and back to the selection as it was', async () => {
    serve(() => makeStampView());
    await openStamps();
    typeDays('45');
    tick('stage-1-uploader');
    tick('catalogue-node');
    const short = 'Short 2.828 xBZZ';
    expect(rowOf('Batches of Main stage', 'stage-1-uploader').getByText(short)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Fund all' }));
    expect(screen.getByRole('tab', { name: 'Balance', selected: true })).toBeInTheDocument();
    const field = await screen.findByRole('textbox', { name: 'xBZZ to send to stage-1-uploader' });
    // Its top-up costs 7.8282… xBZZ and it holds 5: the cost plus 10% of it, less the 5, is 3.6110…, rounded up.
    expect(field).toHaveValue('3.611');
    expect(field).toHaveFocus();
    expect(
      screen.getByText('The xBZZ filled in for stage-1-uploader includes a 10% margin for price moves.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Send to stage-1-uploader' })).toBeChecked();
    expect(screen.getByRole('textbox', { name: 'xDAI to send to stage-1-uploader' })).toHaveValue('');
    // The catalogue node lacks nothing, so Fund all leaves it as it was.
    expect(screen.getByRole('checkbox', { name: 'Send to catalogue-node' })).not.toBeChecked();
    expect(screen.getByText(/3\.611 of 12\.5 xBZZ/)).toBeInTheDocument();

    // Back on the Stamps tab, the days and the ticks are as they were, the node as short, since nothing was sent.
    fireEvent.click(screen.getByRole('tab', { name: 'Stamps' }));
    await screen.findByRole('heading', { name: 'Catalogue batch' });
    expect(screen.getByRole('textbox', { name: 'Days' })).toHaveValue('45');
    expect(screen.getByRole('checkbox', { name: 'Top up the batch of stage-1-uploader' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Top up the batch of catalogue-node' })).toBeChecked();
    expect(rowOf('Batches of Main stage', 'stage-1-uploader').getByText(short)).toBeInTheDocument();

    // A Balance tab picked by hand keeps what Fund all entered, and puts the focus nowhere.
    fireEvent.click(screen.getByRole('tab', { name: 'Balance' }));
    const kept = await screen.findByRole('textbox', { name: 'xBZZ to send to stage-1-uploader' });
    expect(kept).toHaveValue('3.611');
    expect(kept).not.toHaveFocus();

    // Changed by hand, the field no longer holds what Fund all entered, and the line goes.
    fireEvent.change(kept, { target: { value: '3' } });
    expect(screen.queryByText(/includes a 10% margin/)).not.toBeInTheDocument();
  });

  it('raises what was typed on the Balance tab to what the node lacks, never lowers it, and keeps every other node as typed', async () => {
    const view = makeStampView();
    const [uploader, ...rest] = view.stages[0]?.nodes ?? [];
    if (view.stages[0] && uploader) view.stages[0].nodes = [{ ...uploader, xdaiWei: '0' }, ...rest];
    serve(() => view);
    renderWithProviders(<FundingPage />);
    await screen.findByRole('heading', { name: 'Brand wallet' });
    const field = (name: string) => screen.getByRole('textbox', { name });
    const typeIn = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });
    /** Shows the Stamps tab with the uploader's batch still ticked, presses Fund all, and waits for the Balance tab. */
    const fundAllFromStamps = async () => {
      fireEvent.click(screen.getByRole('tab', { name: 'Stamps' }));
      await screen.findByRole('heading', { name: 'Catalogue batch' });
      expect(screen.getByText('stage-1-uploader holds no xDAI to pay the gas.')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Fund all' }));
      return screen.findByRole('textbox', { name: 'xBZZ to send to stage-1-uploader' });
    };
    typeIn('xDAI to send to stage-1-uploader', '0.005');
    typeIn('xBZZ to send to stage-1-uploader', '0.1');
    typeIn('xBZZ to send to catalogue-node', '2');
    fireEvent.click(screen.getByRole('tab', { name: 'Stamps' }));
    await screen.findByRole('heading', { name: 'Catalogue batch' });
    tick('stage-1-uploader');

    // Short of 0.219 xBZZ and with no xDAI: both its fields, typed lower, are raised, the xBZZ to the 5.218 xBZZ top-up
    // plus 10% of it, less the 5 it holds, rounded up; the catalogue node's stays.
    const xbzzField = await fundAllFromStamps();
    expect(xbzzField).toHaveValue('0.741');
    expect(xbzzField).toHaveFocus();
    expect(field('xDAI to send to stage-1-uploader')).toHaveValue('0.01');
    expect(field('xBZZ to send to catalogue-node')).toHaveValue('2');
    expect(screen.getByRole('checkbox', { name: 'Send to catalogue-node' })).toBeChecked();

    // Typed higher than it lacks, both stay as typed.
    typeIn('xBZZ to send to stage-1-uploader', '9');
    typeIn('xDAI to send to stage-1-uploader', '0.5');
    await fundAllFromStamps();
    expect(field('xBZZ to send to stage-1-uploader')).toHaveValue('9');
    expect(field('xDAI to send to stage-1-uploader')).toHaveValue('0.5');
  });

  it('holds a node with no xDAI for the gas, and one whose price of postage is not known, with Fund all for the gas', async () => {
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
    expect(screen.getByRole('button', { name: 'Top up 1 batch' })).toBeDisabled();

    // Fund all enters 0.01 xDAI for the gas, and no xBZZ, which no price says the node lacks.
    fireEvent.click(screen.getByRole('button', { name: 'Fund all' }));
    const xdai = await screen.findByRole('textbox', { name: 'xDAI to send to catalogue-node' });
    expect(xdai).toHaveValue('0.01');
    expect(xdai).toHaveFocus();
    expect(screen.getByRole('textbox', { name: 'xBZZ to send to catalogue-node' })).toHaveValue('');
    expect(screen.getByRole('checkbox', { name: 'Send to catalogue-node' })).toBeChecked();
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
    const sent = makeStampItem({ nodeId: 'pool:720p', nodeLabel: 'shared-720p', batchId: pooled });
    const fetchMock = serve(
      () => view,
      [
        { path: STAMPS, method: 'POST', respond: () => jsonOk({ bulkId: BULK, items: [sent] }, 202) },
        { path: STAMPS, respond: () => jsonOk({ items: [sent] }) },
      ],
    );
    await openStamps();

    const boxes = () => screen.getAllByRole('checkbox', { name: 'Top up the batch of shared-720p' });
    expect(boxes()).toHaveLength(2);
    fireEvent.click(boxes()[1] as HTMLElement);
    expect(boxes().map((box) => (box as HTMLInputElement).checked)).toEqual([true, true]);

    const dialog = await openDialog('Top up 1 batch', 'Top up', 'Top up 1 batch?');
    fireEvent.click(dialog.getByRole('button', { name: 'Top up' }));
    await waitFor(() =>
      expect(bodyOf(fetchMock, STAMPS)).toEqual({
        items: [
          {
            kind: 'topup',
            nodeId: 'pool:720p',
            batchId: pooled,
            expectedDepth: 20,
            days: 30,
            pricePerChunkPerBlockPlur: PRICE,
          },
        ],
      }),
    );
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
    expect(screen.getByRole('button', { name: 'Dilute 1 batch' })).toBeEnabled();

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
    expect(screen.getByRole('button', { name: 'Dilute 2 batches' })).toBeDisabled();
  });

  it('offers Fund all for a node with no xDAI for the gas of its dilution, and not for one short of xBZZ', async () => {
    const view = makeStampView();
    if (view.catalogue) view.catalogue = { ...view.catalogue, xbzzPlur: '0' };
    const [uploader, ...rest] = view.stages[0]?.nodes ?? [];
    if (view.stages[0] && uploader) view.stages[0].nodes = [{ ...uploader, xdaiWei: '0' }, ...rest];
    serve(() => view);
    await openStamps();
    fireEvent.click(screen.getByRole('button', { name: 'Dilute' }));

    // A dilution costs no xBZZ, so a node that holds none may dilute, and is not funded.
    tick('catalogue-node', 'Dilute');
    expect(screen.getByRole('button', { name: 'Dilute 1 batch' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Fund all' })).not.toBeInTheDocument();

    tick('stage-1-uploader', 'Dilute');
    expect(screen.getByText('stage-1-uploader holds no xDAI to pay the gas.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Fund all' }));
    const xdai = await screen.findByRole('textbox', { name: 'xDAI to send to stage-1-uploader' });
    expect(xdai).toHaveValue('0.01');
    expect(xdai).toHaveFocus();
    expect(screen.getByRole('textbox', { name: 'xBZZ to send to stage-1-uploader' })).toHaveValue('');
    expect(screen.getByRole('checkbox', { name: 'Send to catalogue-node' })).not.toBeChecked();

    // Back on the Stamps tab, the dilution and its ticks are as they were.
    fireEvent.click(screen.getByRole('tab', { name: 'Stamps' }));
    expect(await screen.findByRole('checkbox', { name: 'Dilute the batch of stage-1-uploader' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Dilute the batch of catalogue-node' })).toBeChecked();
  });

  it('asks for dilutions in a dialog that says they cost only gas, with no password', async () => {
    const sent = makeStampItem({ kind: 'dilute', days: null, steps: 2, costPlur: null });
    const fetchMock = serve(
      () => makeStampView(),
      [
        { path: STAMPS, method: 'POST', respond: () => jsonOk({ bulkId: BULK, items: [sent] }, 202) },
        { path: STAMPS, respond: () => jsonOk({ items: [sent] }) },
      ],
    );
    await openStamps();

    fireEvent.click(screen.getByRole('button', { name: 'Dilute' }));
    fireEvent.click(screen.getByRole('button', { name: '2 steps' }));
    tick('catalogue-node', 'Dilute');
    const dialog = await openDialog('Dilute 1 batch', 'Dilute', 'Dilute 1 batch?');
    expect(dialog.getByText('catalogue-node')).toBeInTheDocument();
    expect(dialog.getByText('Depth 20 to 22')).toBeInTheDocument();
    expect(dialog.getByText('10 days left after')).toBeInTheDocument();
    expect(dialog.getByText(DILUTE_NOTE)).toBeInTheDocument();
    expect(dialog.queryByLabelText('Your password')).not.toBeInTheDocument();

    fireEvent.click(dialog.getByRole('button', { name: 'Dilute' }));
    const progress = within(await screen.findByRole('table', { name: 'Stamp operations sent' }));
    expect(progress.getByText('Dilute 2 steps')).toBeInTheDocument();
    expect(bodyOf(fetchMock, STAMPS)).toEqual({
      items: [{ kind: 'dilute', nodeId: 'catalogue:bee', batchId: BATCH.catalogue, expectedDepth: 20, steps: 2 }],
    });
  });
});

describe('asking for a stamp bulk', () => {
  it('confirms the top-ups with each cost and no password, then follows each until it is confirmed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let confirmed = false;
    const items = (): FundingStampItem[] => [
      makeStampItem({
        txHash: confirmed ? TX_HASH : null,
        state: confirmed ? 'confirmed' : 'submitted',
        settled: confirmed,
      }),
      makeStampItem({
        requestId: 'stamp-request-2',
        nodeId: 'stage-2:360p',
        nodeLabel: 'pool-360p',
        batchId: BATCH.rung,
        state: confirmed ? 'confirmed' : 'queued',
        settled: confirmed,
      }),
    ];
    const fetchMock = serve(
      () => makeStampView(),
      [
        { path: STAMPS, method: 'POST', respond: () => jsonOk({ bulkId: BULK, items: items() }, 202) },
        { path: STAMPS, respond: () => jsonOk({ items: items() }) },
      ],
    );
    await openStamps();

    tick('catalogue-node');
    tick('pool-360p');
    const dialog = await openDialog('Top up 2 batches', 'Top up', 'Top up 2 batches?');
    const asked = within(dialog.getByRole('table', { name: 'Top-ups to ask for' }));
    expect(asked.getByText('catalogue-node')).toBeInTheDocument();
    expect(asked.getByText('pool-360p')).toBeInTheDocument();
    expect(asked.getAllByText('30 days')).toHaveLength(2);
    expect(asked.getAllByText('1.30459631616 xBZZ')).toHaveLength(2);
    expect(dialog.getByText('In all: 2.60919263232 xBZZ.')).toBeInTheDocument();
    expect(dialog.getByText(TOP_UP_NOTE)).toBeInTheDocument();
    expect(dialog.queryByLabelText('Your password')).not.toBeInTheDocument();

    fireEvent.click(dialog.getByRole('button', { name: 'Top up' }));
    expect(await screen.findByRole('heading', { name: 'Stamp operations' })).toBeInTheDocument();
    expect(bodyOf(fetchMock, STAMPS)).toEqual({
      items: [
        {
          kind: 'topup',
          nodeId: 'catalogue:bee',
          batchId: BATCH.catalogue,
          expectedDepth: 20,
          days: 30,
          pricePerChunkPerBlockPlur: PRICE,
        },
        {
          kind: 'topup',
          nodeId: 'stage-2:360p',
          batchId: BATCH.rung,
          expectedDepth: 20,
          days: 30,
          pricePerChunkPerBlockPlur: PRICE,
        },
      ],
    });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Top up the batch of catalogue-node' })).not.toBeChecked();
    const progress = within(screen.getByRole('table', { name: 'Stamp operations sent' }));
    expect(progress.getAllByText('Top up 30 days, 1.30459631616 xBZZ')).toHaveLength(2);
    expect(progress.getByText('Sent')).toBeInTheDocument();
    expect(progress.getByText('Queued')).toBeInTheDocument();
    expect(screen.getByText('0 of 2 done. This page reads them again every few seconds.')).toBeInTheDocument();
    expect(screen.getByText(READ_BACK_NOTE)).toBeInTheDocument();

    // A new stamp bulk waits for this one.
    tick('catalogue-node');
    expect(screen.getByRole('button', { name: 'Top up 1 batch' })).toBeDisabled();
    expect(screen.getByText(WAIT)).toBeInTheDocument();

    const views = viewsOf(fetchMock);
    confirmed = true;
    await act(() => vi.advanceTimersByTimeAsync(BULK_POLL_MS));
    expect(await screen.findByText('Done: all 2 stamp operations are confirmed.')).toBeInTheDocument();
    expect(progress.getByRole('link', { name: /0xabababab/ })).toHaveAttribute('href', `${EXPLORER_TX_URL}${TX_HASH}`);
    // Settled, so the view is read again and a new stamp bulk may go.
    await waitFor(() => expect(viewsOf(fetchMock)).toBeGreaterThan(views));
    expect(screen.getByRole('button', { name: 'Top up 1 batch' })).toBeEnabled();
    expect(screen.queryByText(WAIT)).not.toBeInTheDocument();

    const ended = pollsOf(fetchMock);
    await act(() => vi.advanceTimersByTimeAsync(BULK_POLL_MS * 3));
    expect(pollsOf(fetchMock)).toBe(ended);
  });

  it('says in the dialog why it was refused, an earlier bulk still settling in its own words, and reads the view again', async () => {
    let answer = jsonError(409, { error: 'conflict', message: 'busy' });
    const fetchMock = serve(() => makeStampView(), [{ path: STAMPS, method: 'POST', respond: () => answer }]);
    await openStamps();

    tick('catalogue-node');
    const views = viewsOf(fetchMock);
    const dialog = await openDialog('Top up 1 batch', 'Top up');
    expect(viewsOf(fetchMock)).toBe(views + 1);
    fireEvent.click(dialog.getByRole('button', { name: 'Top up' }));
    expect(await dialog.findByText(EARLIER_STAMP_OPERATIONS_SETTLING)).toBeInTheDocument();
    await waitFor(() => expect(viewsOf(fetchMock)).toBe(views + 2));
    await waitFor(() => expect(dialog.getByRole('button', { name: 'Top up' })).toBeEnabled());

    answer = jsonError(422, { error: 'stamp_refused', message: 'The batch is at depth 21 now, not 20.' });
    fireEvent.click(dialog.getByRole('button', { name: 'Top up' }));
    expect(await dialog.findByText('The batch is at depth 21 now, not 20.')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('reads the view again as the dialog opens, and lists, costs and asks for what that reading says', async () => {
    let view = makeStampView();
    let held: Promise<void> | null = null;
    const sent = makeStampItem({ costPlur: (BigInt(THIRTY_DAYS_DEPTH_20) * 2n).toString() });
    const fetchMock = mockFetch([
      {
        path: FUNDING,
        respond: async () => {
          const answer = view;
          if (held) await held;
          return jsonOk(answer);
        },
      },
      { path: STAMPS, method: 'POST', respond: () => jsonOk({ bulkId: BULK, items: [sent] }, 202) },
      { path: STAMPS, respond: () => jsonOk({ items: [sent] }) },
    ]);
    await openStamps();
    tick('catalogue-node');
    expect(rowOf('Catalogue batch', 'catalogue-node').getByText('1.305 xBZZ')).toBeInTheDocument();

    // Postage costs twice as much since the page read it, and the dialog's reading answers only when let go.
    view = makeStampView({ postage: { ...POSTAGE, pricePerChunkPerBlockPlur: '48000' } });
    let letGo!: () => void;
    held = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    const views = viewsOf(fetchMock);
    fireEvent.click(screen.getByRole('button', { name: 'Top up 1 batch' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Top up 1 batch?' }));
    expect(viewsOf(fetchMock)).toBe(views + 1);
    expect(dialog.getByText(READING_AGAIN)).toBeInTheDocument();
    expect(dialog.queryByRole('table')).not.toBeInTheDocument();
    expect(dialog.getByRole('button', { name: 'Top up' })).toBeDisabled();

    await act(async () => {
      letGo();
      await held;
    });
    const asked = within(await dialog.findByRole('table', { name: 'Top-ups to ask for' }));
    expect(asked.getByText('2.60919263232 xBZZ')).toBeInTheDocument();
    expect(dialog.getByText('In all: 2.60919263232 xBZZ.')).toBeInTheDocument();
    expect(dialog.queryByText(READING_AGAIN)).not.toBeInTheDocument();
    expect(dialog.getByRole('button', { name: 'Top up' })).toBeEnabled();

    fireEvent.click(dialog.getByRole('button', { name: 'Top up' }));
    await waitFor(() =>
      expect(bodyOf(fetchMock, STAMPS)).toEqual({
        items: [
          {
            kind: 'topup',
            nodeId: 'catalogue:bee',
            batchId: BATCH.catalogue,
            expectedDepth: 20,
            days: 30,
            pricePerChunkPerBlockPlur: '48000',
          },
        ],
      }),
    );
  });

  it('asks for nothing while the view cannot be read again, and says why in the dialog', async () => {
    let failing = false;
    const fetchMock = serve(
      () => (failing ? jsonError(404, { error: 'not_found' }) : makeStampView()),
      [{ path: STAMPS, method: 'POST', respond: () => jsonOk({ bulkId: BULK, items: [makeStampItem()] }, 202) }],
    );
    await openStamps();
    tick('catalogue-node');

    failing = true;
    fireEvent.click(screen.getByRole('button', { name: 'Top up 1 batch' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Top up 1 batch?' }));

    expect(await dialog.findByText(readAgainFailed('Not found.'))).toBeInTheDocument();
    expect(dialog.queryByRole('table')).not.toBeInTheDocument();
    expect(dialog.getByRole('button', { name: 'Top up' })).toBeDisabled();
    fireEvent.click(dialog.getByRole('button', { name: 'Top up' }));
    expect(fetchMock.mock.calls.some(([url, init]) => String(url) === STAMPS && init?.method === 'POST')).toBe(false);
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
    expect(screen.getByRole('button', { name: 'Top up 1 batch' })).toBeEnabled();
  });

  it('reads the batches again as it is shown, and neither counts nor asks for a tick left on one that has expired', async () => {
    let view = makeStampView();
    const sent = makeStampItem();
    const fetchMock = serve(
      () => view,
      [
        { path: STAMPS, method: 'POST', respond: () => jsonOk({ bulkId: BULK, items: [sent] }, 202) },
        { path: STAMPS, respond: () => jsonOk({ items: [sent] }) },
      ],
    );
    await openStamps();
    tick('catalogue-node');
    tick('pool-360p');
    expect(screen.getByRole('button', { name: 'Top up 2 batches' })).toBeEnabled();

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
    expect(summary('To top up: 1 batch, 30 days more each, 1.305 xBZZ in all.')).toBeInTheDocument();

    const dialog = await openDialog('Top up 1 batch', 'Top up', 'Top up 1 batch?');
    fireEvent.click(dialog.getByRole('button', { name: 'Top up' }));
    await waitFor(() =>
      expect(bodyOf(fetchMock, STAMPS)).toEqual({
        items: [
          {
            kind: 'topup',
            nodeId: 'catalogue:bee',
            batchId: BATCH.catalogue,
            expectedDepth: 20,
            days: 30,
            pricePerChunkPerBlockPlur: PRICE,
          },
        ],
      }),
    );
  });
});

describe('a stamp bulk still open', () => {
  it('is followed after a reload, read at once, and holds a new one until it settles', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let open: string | null = BULK;
    let item = makeStampItem({ txHash: TX_HASH });
    const fetchMock = serve(
      () => makeStampView({ openStampBulkId: open }),
      [{ path: STAMPS, respond: () => jsonOk({ items: [item] }) }],
    );
    await openStamps();

    const progress = within(await screen.findByRole('table', { name: 'Stamp operations sent' }));
    expect(await progress.findByText('Sent')).toBeInTheDocument();
    expect(progress.getByText('catalogue-node')).toBeInTheDocument();
    expect(progress.getByText('0xaaaaaa…aaaaaa')).toBeInTheDocument();
    expect(pollsOf(fetchMock)).toBe(1);
    expect(fetchMock.mock.calls.find(([url]) => String(url).startsWith(`${STAMPS}?`))?.[0]).toBe(
      `${STAMPS}?bulkId=${BULK}`,
    );
    tick('catalogue-node');
    expect(screen.getByRole('button', { name: 'Top up 1 batch' })).toBeDisabled();
    expect(screen.getByText(WAIT)).toBeInTheDocument();

    item = { ...item, state: 'confirmed', settled: true };
    open = null;
    await act(() => vi.advanceTimersByTimeAsync(BULK_POLL_MS));
    expect(await screen.findByText('Done: the stamp operation is confirmed.')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Top up 1 batch' })).toBeEnabled());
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

/** The Stamps tab alone, its selection kept as the Funding page keeps it, and what it asks of the wizard spied on. */
function StampsAlone({ onWizard }: { onWizard: (request: FundingWizardRequest) => void }) {
  const [selection, setSelection] = useState<StampSelection>(FIRST_STAMP_SELECTION);
  return <StampsTab selection={selection} onSelection={setSelection} onFund={() => undefined} onWizard={onWizard} />;
}

async function openStampsAlone() {
  const onWizard = vi.fn<(request: FundingWizardRequest) => void>();
  renderWithProviders(<StampsAlone onWizard={onWizard} />);
  await screen.findByRole('heading', { name: 'Catalogue batch' });
  return onWizard;
}

describe('the funding wizard, from the Stamps tab', () => {
  it('opens from the button while funding is all that is missing, with the margin, and goes on to the confirm', async () => {
    serve(() => makeStampView());
    const onWizard = await openStampsAlone();
    tick('stage-1-uploader');
    fireEvent.click(screen.getByRole('button', { name: 'Top up 1 batch' }));

    expect(onWizard).toHaveBeenCalledTimes(1);
    const request = onWizard.mock.calls[0]?.[0];
    expect(request?.action).toBe('Top up 1 batch');
    expect([...(request?.needs ?? [])]).toEqual([['stage-1:bee', { fundPlur: xbzz('0.741'), noGas: false }]]);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it("runs the top-up in the wizard once the node holds it: the tab's confirm at the fresh price, its progress, done", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let view = makeStampView();
    const sent = makeStampItem({ nodeId: 'stage-1:bee', nodeLabel: 'stage-1-uploader', batchId: BATCH.stage });
    const confirmed = { ...sent, state: 'confirmed' as const, txHash: TX_HASH, settled: true };
    const fetchMock = serve(
      () => view,
      [
        { path: STAMPS, method: 'POST', respond: () => jsonOk({ bulkId: BULK, items: [sent] }, 202) },
        { path: STAMPS, respond: () => jsonOk({ items: [confirmed] }) },
      ],
    );
    const onWizard = await openStampsAlone();
    tick('stage-1-uploader');
    fireEvent.click(screen.getByRole('button', { name: 'Top up 1 batch' }));
    const request = onWizard.mock.calls[0]![0];

    // The node now holds what it needs; the wizard draws the operation as it reads it afresh.
    view = fundedStage(makeStampView());
    cleanup();
    const run = drawRun(request);

    expect(await run.findByRole('heading', { name: 'Top up 1 batch?' })).toBeInTheDocument();
    expect(run.getByRole('table', { name: 'Top-ups to ask for' })).toBeInTheDocument();
    fireEvent.click(run.getByRole('button', { name: 'Top up' }));

    expect(await run.findByRole('table', { name: 'Stamp operations sent' })).toBeInTheDocument();
    expect(bodyOf(fetchMock, STAMPS)).toMatchObject({
      items: [{ nodeId: 'stage-1:bee', batchId: BATCH.stage, kind: 'topup', days: 30 }],
    });
    expect(run.queryByText(RUN_DONE)).not.toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(BULK_POLL_MS));
    expect(await run.findByText(RUN_DONE)).toBeInTheDocument();
    expect(run.getByRole('link', { name: /0xabababab/ })).toHaveAttribute('href', `${EXPLORER_TX_URL}${TX_HASH}`);
    expect(run.onStep.mock.calls.map(([step]) => step)).toEqual(['progress', 'done']);
    expect(run.onShort).not.toHaveBeenCalled();
  });

  it('opens in the Funding page as a modal on its first step, and its closing has the tab read its view again', async () => {
    const fetchMock = serve(() => makeStampView());
    await openStamps();
    tick('stage-1-uploader');
    fireEvent.click(screen.getByRole('button', { name: 'Top up 1 batch' }));

    const wizard = within(await screen.findByRole('dialog', { name: 'Fund the nodes for “Top up 1 batch”' }));
    expect(await wizard.findByRole('table', { name: 'What the nodes need' })).toBeInTheDocument();
    const views = viewsOf(fetchMock);
    fireEvent.click(wizard.getByRole('button', { name: 'close the dialog' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(viewsOf(fetchMock)).toBeGreaterThan(views));
  });

  it('goes back to Send with what the node lacks at the fresh price when it is short again', async () => {
    serve(() => makeStampView());
    const onWizard = await openStampsAlone();
    tick('stage-1-uploader');
    fireEvent.click(screen.getByRole('button', { name: 'Top up 1 batch' }));
    const request = onWizard.mock.calls[0]![0];

    cleanup();
    const run = drawRun(request);
    await waitFor(() => expect(run.onShort).toHaveBeenCalledTimes(1));
    expect([...run.onShort.mock.calls[0]![0]]).toEqual([['stage-1:bee', { fundPlur: xbzz('0.741'), noGas: false }]]);
    expect(run.queryByRole('button', { name: 'Top up' })).not.toBeInTheDocument();
  });

  it('opens for a dilution whose node holds no xDAI, for the gas alone', async () => {
    const view = makeStampView();
    if (view.catalogue) view.catalogue = { ...view.catalogue, xdaiWei: '0' };
    serve(() => view);
    const onWizard = await openStampsAlone();
    fireEvent.click(screen.getByRole('button', { name: 'Dilute' }));
    tick('catalogue-node', 'Dilute');
    fireEvent.click(screen.getByRole('button', { name: 'Dilute 1 batch' }));

    const request = onWizard.mock.calls[0]?.[0];
    expect(request?.action).toBe('Dilute 1 batch');
    expect([...(request?.needs ?? [])]).toEqual([['catalogue:bee', { fundPlur: null, noGas: true }]]);
  });

  it('stays off while any other problem stands beside the funding one', async () => {
    const view = makeStampView({ postage: null });
    if (view.catalogue) view.catalogue = { ...view.catalogue, xdaiWei: '0' };
    serve(() => view);
    const onWizard = await openStampsAlone();
    tick('catalogue-node');

    expect(screen.getByText(NO_PRICE_PROBLEM)).toBeInTheDocument();
    expect(screen.getByText('catalogue-node holds no xDAI to pay the gas.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Top up 1 batch' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Fund all' })).toBeInTheDocument();
    expect(onWizard).not.toHaveBeenCalled();
  });

  it('asks for the operation as before while nothing is missing', async () => {
    serve(() => makeStampView());
    const onWizard = await openStampsAlone();
    tick('catalogue-node');
    fireEvent.click(screen.getByRole('button', { name: 'Top up 1 batch' }));

    expect(await screen.findByRole('dialog', { name: 'Top up 1 batch?' })).toBeInTheDocument();
    expect(onWizard).not.toHaveBeenCalled();
  });
});
