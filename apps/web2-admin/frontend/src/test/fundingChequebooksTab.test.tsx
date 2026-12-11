import { useState } from 'react';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FUNDING_RUNS_FULL, type FundingRunChoice, type FundingView } from '@streaming-monorepo/web2-admin-common';

import { BULK_POLL_LIMIT_MS, BULK_POLL_MS } from '../components/funding/BulkProgress';
import { CHEQUEBOOK_DROPPED_NOTE, CHEQUEBOOK_NOT_KNOWN_YET_NOTE } from '../components/funding/ChequebookProgress';
import {
  CHEQUEBOOK_UNREAD_TEXT,
  CONTRACT_PAYER_TEXT,
  GATEWAY_TEXT,
  MINUS,
  NO_CATALOGUE_CHEQUEBOOK,
  NO_CHEQUEBOOK_IN_STAGE,
  NO_CHEQUEBOOKS_REPORTED,
  NOTHING_TICKED_PROBLEM,
  NOTHING_TO_CHANGE_PROBLEM,
  TARGET_CAPTION,
  TARGET_EMPTY_PROBLEM,
  TARGET_FLOOR_TEXT,
  TARGET_TOO_LARGE_PROBLEM,
  TARGET_UNDER_FLOOR_PROBLEM,
  WALLET_UNREAD_TEXT,
  FIRST_CHEQUEBOOK_SELECTION,
  type ChequebookSelection,
} from '../components/funding/chequebooks';
import { ChequebooksTab, NO_STAGES } from '../components/funding/ChequebooksTab';
import { FundingPage } from '../pages/FundingPage';
import {
  makeChequebook,
  makeChequebookItem,
  makeChequebookView,
  makeNode,
  makeView,
  OVER_TARGET,
  unreadChequebook,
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
import { jsonOk, mockFetch, renderWithProviders, type Route } from './helpers';

const FUNDING = '/api/funding';
const CHEQUEBOOKS = '/api/funding/chequebook-operations';
const TX_HASH = `0x${'ab'.repeat(32)}`;
const BULK = '3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f';

/** The funding view, answered from a getter so a test can change it between two reads. */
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
  ]);
}

/** How many times the page read a chequebook bulk, and how many times the view. */
const pollsOf = (fetchMock: ReturnType<typeof mockFetch>) =>
  fetchMock.mock.calls.filter(([url]) => String(url).startsWith(`${CHEQUEBOOKS}?`)).length;
const viewsOf = (fetchMock: ReturnType<typeof mockFetch>) =>
  fetchMock.mock.calls.filter(([url]) => String(url) === FUNDING).length;

/**
 * The Funding page on its Chequebooks tab, under the funding runs `runs`, once its first stage is drawn. Answers the
 * runs, and `moveOn`, which tells the page a run moved on.
 */
async function openChequebooks(runs: FakeFundingRuns = fakeFundingRuns()) {
  const { moveOn, setRuns } = renderWithRuns(<FundingPage />, runs);
  fireEvent.click(screen.getByRole('tab', { name: 'Chequebooks' }));
  await screen.findByRole('heading', { name: 'Main stage' });
  return { runs, moveOn, setRuns };
}

const table = (stage: string) => within(screen.getByRole('table', { name: `Chequebooks of ${stage}` }));
const rowOf = (stage: string, text: string) => within(table(stage).getByText(text).closest('tr') as HTMLElement);
const tick = (label: string) =>
  fireEvent.click(screen.getByRole('checkbox', { name: `Bring the chequebook of ${label} to the target` }));
const typeTarget = (value: string) =>
  fireEvent.change(screen.getByRole('textbox', { name: 'Target' }), { target: { value } });

/** The bar's line of what Apply would do, by its whole text, the totals' own elements and all. */
const summary = (text: string) =>
  screen.getByText((_content, element) => element?.tagName === 'P' && element.textContent === text);

/** Start Wizard, under the tables. */
const startWizard = () => screen.getByRole('button', { name: 'Start Wizard' });

/** Presses Start Wizard, and answers what the funding run was started with. */
async function startRun(runs: FakeFundingRuns) {
  fireEvent.click(startWizard());
  await waitFor(() => expect(runs.start).toHaveBeenCalledTimes(1));
  return startedWith(runs);
}

/** Chequebook moves to `target` xBZZ, as the run's choice names them: each ticked chequebook by its node. */
const moves = (target: string, ...nodeIds: string[]): FundingRunChoice => ({
  kind: 'chequebooks',
  targetPlur: xbzz(target),
  nodeIds,
});

afterEach(() => {
  vi.useRealTimers();
});

describe('the chequebooks', () => {
  it("lists the catalogue node's chequebook first, then each stage's under its name, every digit of each balance", async () => {
    serve(() => makeChequebookView());
    await openChequebooks();

    expect(screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual([
      'Catalogue node',
      'Main stage',
      'Second stage',
      'Third stage',
      'Added chequebooks',
    ]);
    expect(screen.getByText(/^Chequebooks as the manager read them/)).toBeInTheDocument();
    const catalogue = rowOf('Catalogue node', 'catalogue-node');
    expect(
      catalogue.getByRole('checkbox', { name: 'Bring the chequebook of catalogue-node to the target' }),
    ).toBeEnabled();
    expect(catalogue.getByText('1.5 xBZZ')).toBeInTheDocument();
    expect(
      screen.getByRole('checkbox', { name: "Bring the catalogue node's chequebook to the target" }),
    ).toBeInTheDocument();
    expect(
      table('Main stage')
        .getAllByRole('columnheader')
        .map((cell) => cell.textContent),
    ).toEqual(['', 'Node', 'Chequebook', 'Wallet', 'Move', 'Wallet after']);

    // The node's card, its chequebook exactly, and its wallet to three decimals with the exact amount on hover.
    const uploader = rowOf('Main stage', 'stage-1-uploader');
    expect(uploader.getByText('Main stage · uploader')).toBeInTheDocument();
    expect(uploader.queryByText('Confirmed')).not.toBeInTheDocument();
    expect(uploader.getByText('Available')).toBeInTheDocument();
    expect(uploader.getByText('1.5 xBZZ')).toBeInTheDocument();
    expect(uploader.getByText('Total')).toBeInTheDocument();
    expect(uploader.getByText('2 xBZZ')).toBeInTheDocument();
    expect(uploader.getByText('Uncashed')).toBeInTheDocument();
    expect(uploader.getByText('0.5 xBZZ')).toBeInTheDocument();
    expect(uploader.getByText('5.000 xBZZ')).toHaveAttribute('title', '5 xBZZ');
    expect(uploader.getByText('0.200 xDAI')).toHaveAttribute('title', '0.2 xDAI');
    expect(uploader.getByRole('checkbox')).not.toBeChecked();

    const over = rowOf('Main stage', 'rung-720p');
    expect(over.getAllByText(`${OVER_TARGET} xBZZ`)).toHaveLength(2);
    expect(over.getByText('0 xBZZ')).toBeInTheDocument();

    // A node that has no chequebook has no row, and a stage with none says so.
    expect(screen.queryByText('rung-240p')).not.toBeInTheDocument();
    expect(screen.getByText(NO_CHEQUEBOOK_IN_STAGE)).toBeInTheDocument();
    expect(screen.queryByText('stage-3-uploader')).not.toBeInTheDocument();
    expect(screen.getByText(TARGET_FLOOR_TEXT)).toBeInTheDocument();
    expect(screen.getByText(TARGET_CAPTION)).toBeInTheDocument();
  });

  it("ticks a gateway's chequebook for a deposit the brand wallet pays, and has no tick box for one not read or whose wallet was not read", async () => {
    serve(() => makeChequebookView());
    await openChequebooks();

    const gateway = rowOf('Main stage', 'stage-1-gateway');
    expect(
      gateway.getByRole('checkbox', { name: 'Bring the chequebook of stage-1-gateway to the target' }),
    ).toBeInTheDocument();
    expect(gateway.getByText(CONTRACT_PAYER_TEXT)).toBeInTheDocument();
    expect(gateway.queryByText(GATEWAY_TEXT)).not.toBeInTheDocument();
    expect(gateway.getAllByText('1 xBZZ')).toHaveLength(2);

    const unread = rowOf('Main stage', 'rung-480p');
    expect(unread.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(unread.getByText('The node did not answer in time.')).toBeInTheDocument();
    expect(unread.getByText(CHEQUEBOOK_UNREAD_TEXT)).toBeInTheDocument();

    const noWallet = rowOf('Second stage', 'pool-360p');
    expect(noWallet.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(noWallet.getByText('Wallet not read')).toBeInTheDocument();
    expect(noWallet.getByText(WALLET_UNREAD_TEXT)).toBeInTheDocument();
    expect(noWallet.getAllByText('1 xBZZ')).toHaveLength(2);
  });

  it('keeps the header row one line high, in fixed columns that fit the page and leave the node card its address line', async () => {
    serve(() => makeChequebookView());
    await openChequebooks();
    const main = screen.getByRole('table', { name: 'Chequebooks of Main stage' });
    const headers = () => within(main).getAllByRole('columnheader');
    const px = (element: HTMLElement, property: 'width' | 'minWidth') =>
      Number.parseFloat(getComputedStyle(element)[property]);
    const widthOf = (label: string) =>
      px(headers().find((header) => header.textContent === label) as HTMLElement, 'width');
    /** The widths of every column but the node's, which takes what the others leave. */
    const fixedWidths = () =>
      headers()
        .filter((header) => header.textContent !== 'Node')
        .map((header) => px(header, 'width'));
    /** The least width the node column keeps for the node's card. */
    const nodeLeast = 240;
    /** The console's page at its widest: a large container, 1200 pixels, less its two gutters of 24. */
    const pageWidth = 1152;
    /** A small cell's padding, 16 pixels either side, and the outlined table's border, 1 either side. */
    const padding = 32;
    const border = 2;
    /** What each column's content needs, as measured in a browser at the console's font. */
    const needs = { addressLine: 270, wallet: 74, move: 180, walletAfter: 113 };

    for (const header of headers()) expect(header, header.textContent ?? '').toHaveStyle({ whiteSpace: 'nowrap' });
    const fixed = fixedWidths().reduce((sum, width) => sum + width, 0);
    expect(px(main, 'minWidth')).toBeGreaterThanOrEqual(fixed + nodeLeast);
    expect(px(main, 'minWidth')).toBeLessThanOrEqual(pageWidth);
    // Every digit of a balance under 1000 xBZZ, beside its name, and a move's exact amount once it wraps.
    expect(widthOf('Chequebook')).toBeGreaterThanOrEqual(300);
    expect(widthOf('Move') - padding).toBeGreaterThanOrEqual(needs.move);
    expect(widthOf('Wallet') - padding).toBeGreaterThanOrEqual(needs.wallet);
    expect(widthOf('Wallet after') - padding).toBeGreaterThanOrEqual(needs.walletAfter);
    // On the console's page the node's card keeps its address line on one line beside a New address or Address
    // changed chip, so such a row is no taller than the others.
    expect(pageWidth - border - fixed - padding).toBeGreaterThanOrEqual(needs.addressLine);

    // Typing a target and ticking a row change no width.
    const before = fixedWidths();
    typeTarget('2');
    tick('stage-1-uploader');
    expect(rowOf('Main stage', 'stage-1-uploader').getByText('deposit +0.5 xBZZ')).toBeInTheDocument();
    expect(fixedWidths()).toEqual(before);
    expect(px(main, 'minWidth')).toBeGreaterThanOrEqual(fixed + nodeLeast);
  });

  it('says when the manager reports no chequebooks, as one older than the tab does', async () => {
    serve(() => makeView());
    await openChequebooks();

    expect(screen.getByText(NO_CHEQUEBOOKS_REPORTED)).toBeInTheDocument();
    expect(screen.getAllByText(NO_CHEQUEBOOK_IN_STAGE)).toHaveLength(2);
  });

  it("says so when the manager reports no stage, under the catalogue node's chequebook", async () => {
    serve(() => {
      const view = makeView({ stages: [] });
      return { ...view, catalogue: view.catalogue && { ...view.catalogue, chequebook: makeChequebook() } };
    });
    renderWithProviders(<FundingPage />);
    fireEvent.click(screen.getByRole('tab', { name: 'Chequebooks' }));

    expect(await screen.findByText(NO_STAGES)).toBeInTheDocument();
    expect(rowOf('Catalogue node', 'catalogue-node').getByRole('checkbox')).toBeInTheDocument();
    expect(screen.queryByText(NO_CHEQUEBOOKS_REPORTED)).not.toBeInTheDocument();
  });

  it('says so when the manager reports no chequebook for the catalogue node', async () => {
    serve(() => {
      const view = makeChequebookView();
      return { ...view, catalogue: view.catalogue && { ...view.catalogue, chequebook: null } };
    });
    await openChequebooks();
    expect(screen.getByText(NO_CATALOGUE_CHEQUEBOOK)).toBeInTheDocument();
  });
});

describe('Select all and Clear', () => {
  const selectAll = () => screen.getByRole('button', { name: 'Select all' });
  const clear = () => screen.getByRole('button', { name: 'Clear' });
  const ticks = () =>
    screen
      .getAllByRole('checkbox', { name: /^Bring the chequebook of .* to the target$/ })
      .map((box) => (box as HTMLInputElement).checked);

  it('ticks every chequebook that can be moved, and Clear unticks them all', async () => {
    serve(() => makeChequebookView());
    await openChequebooks();
    typeTarget('2');
    expect(selectAll()).toBeEnabled();
    expect(clear()).toBeDisabled();

    fireEvent.click(selectAll());
    // The catalogue node's, the uploader's, two rungs' and the gateway's: the unread one and the one whose wallet was
    // not read have none.
    expect(ticks()).toEqual([true, true, true, true, true]);
    expect(rowOf('Main stage', 'rung-1080p').getByText('no change')).toBeInTheDocument();
    expect(rowOf('Main stage', 'stage-1-gateway').getByText('Brand wallet')).toBeInTheDocument();
    expect(summary(`To apply: 3 deposits, +2.000 xBZZ; 1 withdrawal, ${MINUS}1.250 xBZZ.`)).toBeInTheDocument();
    expect(selectAll()).toBeDisabled();
    expect(clear()).toBeEnabled();

    fireEvent.click(clear());
    expect(ticks()).toEqual([false, false, false, false, false]);
    expect(screen.getByText(NOTHING_TICKED_PROBLEM)).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Target' })).toHaveValue('2');
    expect(clear()).toBeDisabled();
  });

  it('ticks a chequebook two stages share in both places, and asks for it once', async () => {
    const shared = makeNode({ nodeId: 'pool:720p', label: 'shared-720p', role: 'rung', chequebook: makeChequebook() });
    const view = makeChequebookView();
    view.stages[0]?.nodes.push(shared);
    view.stages[1]?.nodes.push(shared);
    serve(() => view);
    await openChequebooks();
    typeTarget('2');

    fireEvent.click(selectAll());
    const boxes = screen.getAllByRole('checkbox', { name: 'Bring the chequebook of shared-720p to the target' });
    expect(boxes.map((box) => (box as HTMLInputElement).checked)).toEqual([true, true]);
    expect(summary(`To apply: 4 deposits, +2.500 xBZZ; 1 withdrawal, ${MINUS}1.250 xBZZ.`)).toBeInTheDocument();
  });

  it('is disabled while no chequebook has a tick box', async () => {
    serve(() => makeView());
    await openChequebooks();
    expect(selectAll()).toBeDisabled();
    expect(clear()).toBeDisabled();
  });
});

describe("a stage's tick box", () => {
  const group = (stage: string) =>
    screen.getByRole('checkbox', { name: `Bring every chequebook of ${stage} to the target` });

  it('ticks every chequebook of its stage that can be moved, clears them once all are, and shows a dash while some are', async () => {
    serve(() => makeChequebookView());
    await openChequebooks();
    typeTarget('2');
    const main = group('Main stage');
    expect(main).not.toBeChecked();

    tick('rung-720p');
    expect(main).toBePartiallyChecked();

    fireEvent.click(main);
    expect(main).toBeChecked();
    expect(main).not.toBePartiallyChecked();
    for (const label of ['stage-1-uploader', 'rung-720p', 'rung-1080p', 'stage-1-gateway']) {
      expect(rowOf('Main stage', label).getByRole('checkbox'), label).toBeChecked();
    }
    // An unread chequebook has no tick box, and is not counted.
    expect(rowOf('Main stage', 'rung-480p').queryByRole('checkbox')).not.toBeInTheDocument();
    expect(summary(`To apply: 2 deposits, +1.500 xBZZ; 1 withdrawal, ${MINUS}1.250 xBZZ.`)).toBeInTheDocument();

    fireEvent.click(main);
    expect(main).not.toBeChecked();
    expect(rowOf('Main stage', 'stage-1-uploader').getByRole('checkbox')).not.toBeChecked();
    expect(screen.getByText(NOTHING_TICKED_PROBLEM)).toBeInTheDocument();
  });

  it('is disabled for a stage none of whose chequebooks can be moved, and for one with none', async () => {
    serve(() => makeChequebookView());
    await openChequebooks();
    // The second stage's one chequebook is its node's whose wallet was not read; the third stage has none.
    expect(group('Second stage')).toBeDisabled();
    expect(group('Third stage')).toBeDisabled();
    expect(group('Main stage')).toBeEnabled();
  });

  it('ticks a chequebook two stages share by its node, so it shows ticked under both and is asked for once', async () => {
    const shared = makeNode({ nodeId: 'pool:720p', label: 'shared-720p', role: 'rung', chequebook: makeChequebook() });
    const view = makeChequebookView();
    view.stages[0]?.nodes.push(shared);
    view.stages[1]?.nodes.push(shared);
    serve(() => view);
    const { runs } = await openChequebooks();
    typeTarget('2');

    fireEvent.click(group('Second stage'));
    const boxes = screen.getAllByRole('checkbox', { name: 'Bring the chequebook of shared-720p to the target' });
    expect(boxes.map((box) => (box as HTMLInputElement).checked)).toEqual([true, true]);
    expect(group('Second stage')).toBeChecked();
    expect(group('Main stage')).toBePartiallyChecked();

    const request = await startRun(runs);
    expect(request?.choice).toEqual(moves('2', 'pool:720p'));
    expect(request?.title).toBe('Apply 1 chequebook move');
  });
});

describe('the target', () => {
  it('takes digits and one dot only, and holds Apply with a sentence while it is empty, under 1 xBZZ or too large', async () => {
    serve(() => makeChequebookView());
    await openChequebooks();
    const field = screen.getByRole('textbox', { name: 'Target' });
    const apply = startWizard();

    expect(field).toHaveValue('');
    expect(apply).toBeDisabled();
    expect(screen.getByText(TARGET_EMPTY_PROBLEM)).toBeInTheDocument();
    expect(screen.getByText(NOTHING_TICKED_PROBLEM)).toBeInTheDocument();
    expect(summary('To apply: 0 deposits; 0 withdrawals.')).toBeInTheDocument();

    // A character a number cannot hold never reaches the field.
    for (const typed of ['2a', '-1', '1,5', '1e3']) {
      typeTarget(typed);
      expect(field, typed).toHaveValue('');
    }
    typeTarget('1.5');
    typeTarget('1.5.');
    expect(field).toHaveValue('1.5');

    typeTarget('0.5');
    expect(screen.getByText(TARGET_UNDER_FLOOR_PROBLEM)).toBeInTheDocument();
    expect(field.closest('[title]')).toHaveAttribute('title', TARGET_UNDER_FLOOR_PROBLEM);
    expect(screen.queryByText(TARGET_EMPTY_PROBLEM)).not.toBeInTheDocument();

    tick('stage-1-uploader');
    const uploader = rowOf('Main stage', 'stage-1-uploader');
    expect(uploader.getAllByText('—')).toHaveLength(2);
    expect(apply).toBeDisabled();

    typeTarget('2');
    expect(screen.queryByText(TARGET_UNDER_FLOOR_PROBLEM)).not.toBeInTheDocument();
    expect(field.closest('[title]')).toBeNull();
    expect(uploader.getByText('deposit +0.5 xBZZ')).toBeInTheDocument();
    expect(apply).toBeEnabled();

    // 31 digits of PLUR, one more than the API takes.
    typeTarget(`1${'0'.repeat(14)}`);
    expect(screen.getByText(TARGET_TOO_LARGE_PROBLEM)).toBeInTheDocument();
    expect(field.closest('[title]')).toHaveAttribute('title', TARGET_TOO_LARGE_PROBLEM);
    expect(uploader.getAllByText('—')).toHaveLength(2);
    expect(apply).toBeDisabled();
  });

  it('holds Apply while nothing ticked would change', async () => {
    serve(() => makeChequebookView());
    await openChequebooks();

    typeTarget('2');
    tick('rung-1080p');
    const at = rowOf('Main stage', 'rung-1080p');
    expect(at.getByText('no change')).toBeInTheDocument();
    expect(at.getAllByText('—')).toHaveLength(1);
    expect(screen.getByText(NOTHING_TO_CHANGE_PROBLEM)).toBeInTheDocument();
    expect(startWizard()).toBeDisabled();

    tick('rung-1080p');
    expect(screen.getByText(NOTHING_TICKED_PROBLEM)).toBeInTheDocument();
  });
});

describe('the moves', () => {
  it("shows each ticked chequebook's move, every digit of it, its node's xBZZ after, and what Apply would do", async () => {
    serve(() => makeChequebookView());
    await openChequebooks();
    typeTarget('2');
    const under = rowOf('Main stage', 'stage-1-uploader');
    const over = rowOf('Main stage', 'rung-720p');
    const at = rowOf('Main stage', 'rung-1080p');
    expect(under.getAllByText('—')).toHaveLength(2);

    tick('stage-1-uploader');
    tick('rung-720p');
    tick('rung-1080p');
    expect(under.getByText('deposit +0.5 xBZZ')).toBeInTheDocument();
    expect(under.getByText('4.500 xBZZ')).toHaveAttribute('title', '4.5 xBZZ');
    expect(over.getByText(`withdraw ${MINUS}1.2500000000000001 xBZZ`)).toBeInTheDocument();
    expect(over.getByText('6.250 xBZZ')).toHaveAttribute('title', '6.2500000000000001 xBZZ');
    expect(at.getByText('no change')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Fund/ })).not.toBeInTheDocument();

    // The totals to three decimals, with the exact amount on hover.
    const line = within(summary(`To apply: 1 deposit, +0.500 xBZZ; 1 withdrawal, ${MINUS}1.250 xBZZ.`));
    expect(line.getByText('+0.500 xBZZ')).toHaveAttribute('title', '+0.5 xBZZ');
    expect(line.getByText(`${MINUS}1.250 xBZZ`)).toHaveAttribute('title', `${MINUS}1.2500000000000001 xBZZ`);
    expect(startWizard()).toBeEnabled();

    typeTarget('3');
    expect(under.getByText('deposit +1.5 xBZZ')).toBeInTheDocument();
    expect(over.getByText(`withdraw ${MINUS}0.2500000000000001 xBZZ`)).toBeInTheDocument();
    expect(at.getByText('deposit +1 xBZZ')).toBeInTheDocument();
    expect(summary(`To apply: 2 deposits, +2.500 xBZZ; 1 withdrawal, ${MINUS}0.250 xBZZ.`)).toBeInTheDocument();

    tick('rung-720p');
    expect(over.queryByText(/withdraw/)).not.toBeInTheDocument();
    expect(over.getAllByText('—')).toHaveLength(2);
  });

  it('shows a node short of xBZZ for its deposit in red, with Start Wizard on and no Fund all', async () => {
    serve(() => makeChequebookView());
    await openChequebooks();

    typeTarget('7.0004');
    tick('stage-1-uploader');
    const row = rowOf('Main stage', 'stage-1-uploader');
    expect(row.getByText('deposit +5.5004 xBZZ')).toBeInTheDocument();
    expect(row.getByText('Short 0.501 xBZZ')).toHaveAttribute('title', '0.5004 xBZZ short');
    expect(row.queryByRole('button', { name: /Fund/ })).not.toBeInTheDocument();
    expect(screen.getByText('stage-1-uploader is short of 0.501 xBZZ for its deposit.')).toBeInTheDocument();
    // Short of xBZZ and nothing else: Start Wizard stays on, and the funding wizard sends what the node lacks.
    expect(startWizard()).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Fund all' })).not.toBeInTheDocument();
  });

  it('says a node holds no xDAI for the gas, and Start Wizard starts a run that sends it 0.01 xDAI', async () => {
    const view = makeChequebookView();
    const [uploader, ...rest] = view.stages[0]?.nodes ?? [];
    if (view.stages[0] && uploader) view.stages[0].nodes = [{ ...uploader, xdaiWei: '0' }, ...rest];
    serve(() => view);
    const runs = await openChequebooksAlone();

    typeTarget('2');
    tick('stage-1-uploader');
    const row = rowOf('Main stage', 'stage-1-uploader');
    expect(row.getByText('4.500 xBZZ')).toBeInTheDocument();
    expect(row.getByText('No xDAI for gas')).toBeInTheDocument();
    expect(row.queryByRole('button', { name: /Fund/ })).not.toBeInTheDocument();
    expect(screen.getByText('stage-1-uploader holds no xDAI to pay the gas.')).toBeInTheDocument();

    expect((await startRun(runs))?.needs).toEqual([{ nodeId: 'stage-1:bee', fundPlur: null, noGas: true }]);
  });

  it('starts a run with every ticked node that lacks something at once, and none that lacks nothing', async () => {
    // The uploader cannot pay a deposit to 7 xBZZ; the rung over it holds no xDAI for its withdrawal.
    const view = makeChequebookView();
    const [uploader, rung, ...rest] = view.stages[0]?.nodes ?? [];
    if (view.stages[0] && uploader && rung) view.stages[0].nodes = [uploader, { ...rung, xdaiWei: '0' }, ...rest];
    serve(() => view);
    const runs = await openChequebooksAlone();

    typeTarget('7');
    tick('rung-1080p');
    tick('rung-720p');
    tick('stage-1-uploader');
    expect(rowOf('Main stage', 'stage-1-uploader').getByText('Short 0.500 xBZZ')).toBeInTheDocument();
    expect(rowOf('Main stage', 'rung-720p').getByText('No xDAI for gas')).toBeInTheDocument();

    expect((await startRun(runs))?.needs).toEqual([
      { nodeId: 'stage-1:bee', fundPlur: xbzz('0.5'), noGas: false },
      { nodeId: 'stage-1:720p', fundPlur: null, noGas: true },
    ]);
  });

  it('ticks a chequebook two stages share in both places, and asks for it once', async () => {
    const shared = makeNode({ nodeId: 'pool:720p', label: 'shared-720p', role: 'rung', chequebook: makeChequebook() });
    const view = makeChequebookView();
    view.stages[0]?.nodes.push(shared);
    view.stages[1]?.nodes.push(shared);
    serve(() => view);
    const { runs } = await openChequebooks();

    const boxes = () => screen.getAllByRole('checkbox', { name: 'Bring the chequebook of shared-720p to the target' });
    expect(boxes()).toHaveLength(2);
    fireEvent.click(boxes()[1] as HTMLElement);
    expect(boxes().map((box) => (box as HTMLInputElement).checked)).toEqual([true, true]);
    typeTarget('2');
    expect(summary('To apply: 1 deposit, +0.500 xBZZ; 0 withdrawals.')).toBeInTheDocument();

    expect((await startRun(runs))?.choice).toEqual(moves('2', 'pool:720p'));
  });
});

describe('starting a run for the moves', () => {
  it('starts a run with the target and every ticked chequebook, takes the ticks and keeps the target', async () => {
    const fetchMock = serve(() => makeChequebookView());
    const { runs, moveOn } = await openChequebooks();
    typeTarget('2');
    // A deposit, a withdrawal, and a chequebook already at the target, which the run holds too: its Run step reads the
    // balances again and moves each that is off the target then.
    tick('stage-1-uploader');
    tick('rung-720p');
    tick('rung-1080p');

    expect(await startRun(runs)).toEqual({
      choice: moves('2', 'stage-1:bee', 'stage-1:720p', 'stage-1:1080p'),
      title: 'Apply 2 chequebook moves',
      needs: [],
    });
    await waitFor(() => expect(rowOf('Main stage', 'stage-1-uploader').getByRole('checkbox')).not.toBeChecked());
    expect(rowOf('Main stage', 'rung-720p').getByRole('checkbox')).not.toBeChecked();
    expect(screen.getByText(NOTHING_TICKED_PROBLEM)).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Target' })).toHaveValue('2');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // A run that moves on has the tab read its view again, which shows what the run did.
    const views = viewsOf(fetchMock);
    await moveOn();
    await waitFor(() => expect(viewsOf(fetchMock)).toBe(views + 1));
  });

  it('unticks the chequebooks a run held once it finishes, and keeps every other tick and the target', async () => {
    serve(() => makeChequebookView());
    const held = makeRun({ choice: moves('2', 'stage-1:bee') });
    const { setRuns } = await openChequebooks(fakeFundingRuns({ runs: [held] }));
    typeTarget('2');
    // Ticked while the run holds it, as Start Wizard leaves a chequebook when it opens that run in place of a new one.
    tick('stage-1-uploader');
    tick('rung-720p');

    await setRuns([{ ...held, state: 'done', finishedAt: '2026-12-01T10:10:00.000Z', actions: ['dismiss'] }]);
    expect(rowOf('Main stage', 'stage-1-uploader').getByRole('checkbox')).not.toBeChecked();
    expect(rowOf('Main stage', 'rung-720p').getByRole('checkbox')).toBeChecked();
    expect(screen.getByRole('textbox', { name: 'Target' })).toHaveValue('2');
  });
});

describe('the selection, while the page stays open', () => {
  /** Shows another tab, then the Chequebooks tab again, once its first stage is drawn. */
  async function away(to: 'Balance' | 'Stamps') {
    fireEvent.click(screen.getByRole('tab', { name: to }));
    await screen.findAllByRole('heading', { level: 3 });
    fireEvent.click(screen.getByRole('tab', { name: 'Chequebooks' }));
    await screen.findByRole('heading', { name: 'Main stage' });
  }

  it('keeps the target and the ticks while another tab is shown', async () => {
    serve(() => makeChequebookView());
    await openChequebooks();
    typeTarget('2');
    tick('stage-1-uploader');
    tick('rung-720p');

    await away('Balance');
    await away('Stamps');
    expect(screen.getByRole('textbox', { name: 'Target' })).toHaveValue('2');
    expect(rowOf('Main stage', 'stage-1-uploader').getByRole('checkbox')).toBeChecked();
    expect(rowOf('Main stage', 'rung-720p').getByRole('checkbox')).toBeChecked();
    expect(summary(`To apply: 1 deposit, +0.500 xBZZ; 1 withdrawal, ${MINUS}1.250 xBZZ.`)).toBeInTheDocument();
  });

  it('reads the chequebooks again as it is shown, and neither counts nor asks for a tick left on one now unread', async () => {
    let view = makeChequebookView();
    const fetchMock = serve(() => view);
    const { runs } = await openChequebooks();
    typeTarget('2');
    tick('stage-1-uploader');
    tick('rung-720p');

    // The rung's node does not answer about its chequebook the next time the view is read.
    view = makeChequebookView();
    const [uploader, rung, ...rest] = view.stages[0]?.nodes ?? [];
    if (view.stages[0] && uploader && rung)
      view.stages[0].nodes = [uploader, { ...rung, chequebook: unreadChequebook() }, ...rest];
    const reads = viewsOf(fetchMock);
    await away('Balance');
    expect(viewsOf(fetchMock)).toBe(reads + 2);
    expect(rowOf('Main stage', 'rung-720p').queryByRole('checkbox')).not.toBeInTheDocument();
    expect(rowOf('Main stage', 'rung-720p').getByText(CHEQUEBOOK_UNREAD_TEXT)).toBeInTheDocument();
    expect(summary('To apply: 1 deposit, +0.500 xBZZ; 0 withdrawals.')).toBeInTheDocument();

    const request = await startRun(runs);
    expect(request?.choice).toEqual(moves('2', 'stage-1:bee'));
    expect(request?.title).toBe('Apply 1 chequebook move');
  });
});

describe('a chequebook bulk still open', () => {
  it('is followed after a reload, read at once, and leaves Start Wizard on: a run starts while it is on its way', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let open: string | null = BULK;
    let item = makeChequebookItem({ txHash: TX_HASH });
    const fetchMock = serve(
      () => makeChequebookView({ openChequebookBulkId: open }),
      [{ path: CHEQUEBOOKS, respond: () => jsonOk({ items: [item] }) }],
    );
    const { runs } = await openChequebooks();

    const progress = within(await screen.findByRole('table', { name: 'Chequebook operations sent' }));
    expect(await progress.findByText('Sent')).toBeInTheDocument();
    expect(progress.getByText('stage-1-uploader')).toBeInTheDocument();
    expect(progress.getByText('deposit +0.5 xBZZ')).toBeInTheDocument();
    expect(pollsOf(fetchMock)).toBe(1);
    expect(fetchMock.mock.calls.find(([url]) => String(url).startsWith(`${CHEQUEBOOKS}?`))?.[0]).toBe(
      `${CHEQUEBOOKS}?bulkId=${BULK}`,
    );
    // Other moves start while the bulk is on its way: their run waits for its turn at Run, and says so there.
    typeTarget('2');
    tick('stage-1-uploader');
    expect(startWizard()).toBeEnabled();
    expect(screen.queryByText('Wait for the chequebook operations above to finish.')).not.toBeInTheDocument();
    expect((await startRun(runs))?.choice).toEqual(moves('2', 'stage-1:bee'));

    // The tab still follows the bulk until it settles.
    expect(progress.getByText('Sent')).toBeInTheDocument();
    item = { ...item, state: 'confirmed', settled: true };
    open = null;
    await act(() => vi.advanceTimersByTimeAsync(BULK_POLL_MS));
    expect(await screen.findByText('Done: the chequebook operation is confirmed.')).toBeInTheDocument();
  });

  it('says of an operation not known yet that a new one waits, and of one settled so, to check the chequebook', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let item = makeChequebookItem({ state: 'unknown', txHash: TX_HASH, settled: false, watched: true });
    const fetchMock = serve(
      () => makeChequebookView({ openChequebookBulkId: BULK }),
      [{ path: CHEQUEBOOKS, respond: () => jsonOk({ items: [item] }) }],
    );
    await openChequebooks();

    const progress = within(await screen.findByRole('table', { name: 'Chequebook operations sent' }));
    expect(await progress.findByText(CHEQUEBOOK_NOT_KNOWN_YET_NOTE)).toBeInTheDocument();
    expect(progress.getByText('Not known yet')).toBeInTheDocument();

    item = { ...item, settled: true };
    await act(() => vi.advanceTimersByTimeAsync(BULK_POLL_MS));
    expect(await progress.findByText(CHEQUEBOOK_DROPPED_NOTE)).toBeInTheDocument();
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

/** The Chequebooks tab alone, its selection kept as the Funding page keeps it. */
function ChequebooksAlone() {
  const [selection, setSelection] = useState<ChequebookSelection>(FIRST_CHEQUEBOOK_SELECTION);
  return <ChequebooksTab selection={selection} onSelection={setSelection} />;
}

/** The Chequebooks tab alone under the funding runs `runs`, once its first stage is drawn. Answers the runs. */
async function openChequebooksAlone(runs: FakeFundingRuns = fakeFundingRuns()) {
  renderWithRuns(<ChequebooksAlone />, runs);
  await screen.findByRole('heading', { name: 'Main stage' });
  return runs;
}

describe('Start Wizard, on the Chequebooks tab', () => {
  it('starts a run with nothing to fund while nothing is missing, and the tab draws no dialog of its own', async () => {
    serve(() => makeChequebookView());
    const runs = await openChequebooksAlone();
    typeTarget('2');
    tick('stage-1-uploader');

    expect(await startRun(runs)).toEqual({
      choice: moves('2', 'stage-1:bee'),
      title: 'Apply 1 chequebook move',
      needs: [],
    });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('names the moves in full, counting only the chequebooks that move', async () => {
    serve(() => makeChequebookView());
    const runs = await openChequebooksAlone();
    typeTarget('2');
    // A deposit, a withdrawal, and a chequebook already at the target, which is left as it is.
    tick('stage-1-uploader');
    tick('rung-720p');
    tick('rung-1080p');

    expect((await startRun(runs))?.title).toBe('Apply 2 chequebook moves');
  });

  it('starts a run while funding is all that is missing, with exactly what the deposit lacks', async () => {
    serve(() => makeChequebookView());
    const runs = await openChequebooksAlone();
    typeTarget('7.0004');
    tick('stage-1-uploader');

    const request = await startRun(runs);
    expect(request?.title).toBe('Apply 1 chequebook move');
    expect(request?.choice).toEqual(moves('7.0004', 'stage-1:bee'));
    // A deposit takes no price margin: 0.5004 xBZZ short, rounded up.
    expect(request?.needs).toEqual([{ nodeId: 'stage-1:bee', fundPlur: xbzz('0.501'), noGas: false }]);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('stays off for any other problem', async () => {
    serve(() => makeChequebookView());
    const runs = await openChequebooksAlone();
    tick('stage-1-uploader');

    expect(screen.getByText(TARGET_EMPTY_PROBLEM)).toBeInTheDocument();
    expect(startWizard()).toBeDisabled();
    fireEvent.click(startWizard());
    expect(runs.start).not.toHaveBeenCalled();
  });

  it('opens the open run that holds a ticked chequebook in place of a new one, and keeps the ticks', async () => {
    serve(() => makeChequebookView());
    const holder = makeRun({ title: 'Apply 1 chequebook move', choice: moves('3', 'stage-1:720p') });
    const runs = await openChequebooksAlone(fakeFundingRuns({ runs: [holder] }));
    typeTarget('2');
    tick('stage-1-uploader');
    tick('rung-720p');
    fireEvent.click(startWizard());

    await waitFor(() => expect(runs.openRun).toHaveBeenCalledWith(OPEN_RUN_ID));
    expect(runs.start).not.toHaveBeenCalled();
    expect(rowOf('Main stage', 'rung-720p').getByRole('checkbox')).toBeChecked();
  });

  it('starts a run beside an open run that holds another chequebook', async () => {
    serve(() => makeChequebookView());
    const other = makeRun({ title: 'Apply 1 chequebook move', choice: moves('3', 'stage-1:1080p') });
    const runs = await openChequebooksAlone(fakeFundingRuns({ runs: [other] }));
    typeTarget('2');
    tick('stage-1-uploader');

    expect((await startRun(runs))?.choice).toEqual(moves('2', 'stage-1:bee'));
    expect(runs.openRun).not.toHaveBeenCalled();
  });

  it("says the API's sentence when all five runs are in use, and keeps the ticks", async () => {
    serve(() => makeChequebookView());
    const runs = await openChequebooksAlone();
    runs.start.mockRejectedValueOnce(new Error(FUNDING_RUNS_FULL));
    typeTarget('2');
    tick('stage-1-uploader');

    fireEvent.click(startWizard());
    const said = await screen.findByText(FUNDING_RUNS_FULL);
    expect(rowOf('Main stage', 'stage-1-uploader').getByRole('checkbox')).toBeChecked();
    await waitFor(() => expect(startWizard()).toBeEnabled());

    // Its close takes the sentence away.
    fireEvent.click(within(said.closest('[role="alert"]') as HTMLElement).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByText(FUNDING_RUNS_FULL)).not.toBeInTheDocument());
  });
});
