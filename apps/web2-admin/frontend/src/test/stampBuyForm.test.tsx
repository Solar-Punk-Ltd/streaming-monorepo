import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ARCHIVE_BUY_WORDS,
  BATCH_BUY_WORDS,
  FUNDING_RUNS_FULL,
  stampWalletProblem,
  type FundingRun,
  type FundingRunStartRequest,
  type StampBuyWallet,
} from '@streaming-monorepo/web2-admin-common';

import type { FundNeed } from '../components/funding/balance';
import { runNeeds } from '../components/funding/fundingRunStart';
import {
  buyDaysCaption,
  buyWalletLine,
  START_WIZARD,
  StampBuyForm,
  type StampBuyFormProps,
} from '../components/funding/StampBuyForm';
import { THIRTY_DAYS_DEPTH_20, xbzz } from './fundingFixtures';
import { fakeFundingRuns, makeRun, WithRuns, type FakeFundingRuns } from './fundingRunsFake';

/** What Start Wizard starts a run with, spied on: an archive stamp, with the needs the form worked out. */
function startOfSpy() {
  return vi.fn((needs: ReadonlyMap<string, FundNeed>): FundingRunStartRequest => ({
    choice: { kind: 'archive_stamp', depth: 20, days: 30, label: null },
    title: 'Buy an archive stamp',
    needs: runNeeds(needs),
  }));
}

/** Two depths, 20 and 21, priced for 30 days at the fixtures' price. */
const ROWS = [
  { depth: 20, bytes: 687_620_000, chunks: 167_876, costPlur: THIRTY_DAYS_DEPTH_20 },
  { depth: 21, bytes: 2_600_000_000, chunks: 634_765, costPlur: (BigInt(THIRTY_DAYS_DEPTH_20) * 2n).toString() },
];

type Setup = 'buy new' | 'archive';

/**
 * The form as one of its two dialogs sets it up: Buy new, paid by a rung's node, with a recommendation; or an archive
 * stamp, paid by the catalogue node, with a label. The wallet holds `xbzzPlur`; the check is the common wallet check,
 * so the wallet is all that can refuse.
 */
function Harness({
  setup,
  xbzzPlur,
  nodeId,
  over,
}: {
  setup: Setup;
  xbzzPlur: string;
  nodeId: string | null;
  over: Partial<StampBuyFormProps>;
}) {
  const [days, setDays] = useState('30');
  const [depth, setDepth] = useState(20);
  const [label, setLabel] = useState('');
  const costPlur = ROWS.find((row) => row.depth === depth)!.costPlur;
  const words = setup === 'archive' ? ARCHIVE_BUY_WORDS : BATCH_BUY_WORDS;
  const props: StampBuyFormProps = {
    title: setup === 'archive' ? 'Buy an archive stamp' : 'Buy a new batch for rung-720p',
    payer: {
      nodeId,
      walletOf: setup === 'archive' ? "The catalogue node's wallet" : 'The wallet of rung-720p',
      xbzzPlur,
      xdaiWei: '200000000000000000',
    },
    days: {
      text: days,
      onText: setDays,
      least: 2,
      sliderLabel: setup === 'archive' ? 'Days the stamp lasts' : 'Days the batch lasts',
      captionEnd: setup === 'archive' ? 'The node reports the life it got.' : 'A price that rises shortens it.',
    },
    rows: ROWS,
    depth,
    onDepth: setDepth,
    costPlur,
    chosen: true,
    problemFor: (wallet: StampBuyWallet) => stampWalletProblem(words, costPlur, wallet),
    ...(setup === 'archive'
      ? { label: { value: label, onValue: setLabel, helperText: 'Shown beside the stamp.' } }
      : { recommendation: { text: 'Recommended: depth 20.', changed: depth !== 20, onUse: () => setDepth(20) } }),
    startOf: () => null,
    onClose: () => undefined,
    ...over,
  };
  return <StampBuyForm {...props} />;
}

/** The form under the funding runs `runs`. Answers the runs as well. */
function renderForm(
  setup: Setup,
  xbzzPlur: string,
  over: Partial<StampBuyFormProps> = {},
  nodeId: string | null = 'n1',
  runs: FakeFundingRuns = fakeFundingRuns(),
) {
  const view = render(
    <WithRuns runs={runs}>
      <Harness setup={setup} xbzzPlur={xbzzPlur} nodeId={nodeId} over={over} />
    </WithRuns>,
  );
  return { ...view, runs };
}

afterEach(() => {
  cleanup();
});

describe('the shared stamp buy form', () => {
  it("as Buy new: the shared days with Buy new's caption, the recommendation, no label, the wallet and Start Wizard", async () => {
    const startOf = startOfSpy();
    const onClose = vi.fn();
    const { runs } = renderForm('buy new', xbzz('5'), { startOf, onClose });

    expect(screen.getByRole('dialog', { name: 'Buy a new batch for rung-720p' })).toBeInTheDocument();
    expect(screen.getByRole('slider', { name: 'Days the batch lasts' })).toBeInTheDocument();
    expect(screen.getByText(buyDaysCaption(2, 'A price that rises shortens it.'))).toBeInTheDocument();
    expect(screen.getByText('At least 2 days. A price that rises shortens it.')).toBeInTheDocument();
    expect(screen.getByText('Recommended: depth 20.')).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'Label (optional)' })).not.toBeInTheDocument();
    expect(screen.getByText('The wallet of rung-720p holds 5.000 xBZZ and 0.200 xDAI.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('radio', { name: 'Depth 21' }));
    fireEvent.click(screen.getByRole('button', { name: 'Use it' }));
    expect(screen.getByRole('radio', { name: 'Depth 20' })).toBeChecked();
    // Every check passes: the run starts with nothing to fund, and the form has no Next of its own.
    expect(screen.queryByRole('button', { name: /^Next/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: START_WIZARD }));
    expect(startOf).toHaveBeenCalledTimes(1);
    expect(startOf.mock.calls[0]![0].size).toBe(0);
    await waitFor(() => expect(runs.start).toHaveBeenCalledWith(startOf.mock.results[0]!.value));
    // The run's wizard is open, so the form closes.
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("as an archive stamp: the archive's caption, a label, no recommendation, and the catalogue node's wallet", () => {
    renderForm('archive', xbzz('5'));

    expect(screen.getByRole('slider', { name: 'Days the stamp lasts' })).toBeInTheDocument();
    expect(screen.getByText('At least 2 days. The node reports the life it got.')).toBeInTheDocument();
    expect(screen.queryByText('Recommended: depth 20.')).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole('textbox', { name: 'Label (optional)' }), { target: { value: 'Talks' } });
    expect(screen.getByRole('textbox', { name: 'Label (optional)' })).toHaveValue('Talks');
    expect(screen.getByText("The catalogue node's wallet holds 5.000 xBZZ and 0.200 xDAI.")).toBeInTheDocument();
    expect(buyWalletLine("The catalogue node's wallet", null, null)).toBe(
      "The catalogue node's wallet could not be read. The manager checks it again before buying.",
    );
  });

  it.each<[Setup, string]>([
    ['buy new', "The node's wallet is 0.305 xBZZ short of the batch's cost. Send it xBZZ on the Balance tab."],
    [
      'archive',
      "The catalogue node's wallet is 0.305 xBZZ short of the stamp's cost. Send it xBZZ on the Balance tab.",
    ],
  ])('as %s: says the shortfall in xBZZ, and Start Wizard starts a run with the margin', async (setup, sentence) => {
    const startOf = startOfSpy();
    // 1 xBZZ against 1.305: short 0.305, and with the margin 1.305 × 1.1 − 1 = 0.4351, rounded up.
    const { runs } = renderForm(setup, xbzz('1'), { startOf });

    expect(screen.getByText(sentence)).toBeInTheDocument();
    // The run funds it: no Fund it beside the sentence.
    expect(screen.queryByRole('button', { name: 'Fund it' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: START_WIZARD }));
    expect([...startOf.mock.calls[0]![0]]).toEqual([['n1', { fundPlur: xbzz('0.436'), noGas: false }]]);
    await waitFor(() => expect(runs.start).toHaveBeenCalledTimes(1));
    expect(runs.start.mock.calls[0]![0].needs).toEqual([{ nodeId: 'n1', fundPlur: xbzz('0.436'), noGas: false }]);
  });

  it('starts a run with nothing to fund once the wallet holds the cost, even without the paying node', async () => {
    const startOf = startOfSpy();
    const { runs } = renderForm('archive', xbzz('5'), { startOf }, null);

    fireEvent.click(screen.getByRole('button', { name: START_WIZARD }));
    expect([...startOf.mock.calls[0]![0]]).toEqual([]);
    await waitFor(() => expect(runs.start).toHaveBeenCalledTimes(1));
  });

  it('keeps Start Wizard off for a short wallet while the paying node is not known', () => {
    renderForm('archive', xbzz('1'), { startOf: startOfSpy() }, null);

    expect(screen.getByText(/0\.305 xBZZ short of the stamp's cost/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: START_WIZARD })).toBeDisabled();
  });

  it('keeps Start Wizard off while another problem stands beside the wallet, or alone', () => {
    const startOf = startOfSpy();
    renderForm('buy new', xbzz('1'), {
      startOf,
      problemFor: (wallet) => (wallet.walletXbzzPlur === null ? 'The price of postage moved.' : 'Short.'),
    });
    expect(screen.getByRole('button', { name: START_WIZARD })).toBeDisabled();
    cleanup();

    renderForm('buy new', xbzz('5'), { startOf, problemFor: () => 'The price of postage moved.' });
    expect(screen.getByRole('button', { name: START_WIZARD })).toBeDisabled();
    cleanup();

    renderForm('buy new', xbzz('5'), { startOf, chosen: false });
    expect(screen.getByRole('button', { name: START_WIZARD })).toBeDisabled();
    expect(startOf).not.toHaveBeenCalled();
  });

  it('starts nothing while the host has no stamp to start a run with', () => {
    const { runs } = renderForm('buy new', xbzz('5'), { startOf: () => null });

    fireEvent.click(screen.getByRole('button', { name: START_WIZARD }));
    expect(runs.start).not.toHaveBeenCalled();
  });

  it('holds Start Wizard off while its start is on its way, and closes once the run is open', async () => {
    const runs = fakeFundingRuns();
    let answer: (run: FundingRun) => void = () => undefined;
    runs.start.mockImplementationOnce(
      () =>
        new Promise<FundingRun>((resolve) => {
          answer = resolve;
        }),
    );
    const onClose = vi.fn();
    renderForm('archive', xbzz('5'), { startOf: startOfSpy(), onClose }, 'n1', runs);

    fireEvent.click(screen.getByRole('button', { name: START_WIZARD }));
    await waitFor(() => expect(screen.getByRole('button', { name: START_WIZARD })).toBeDisabled());
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => answer(makeRun()));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("says the API's sentence when all five runs are in use, and stays open on the choice", async () => {
    const runs = fakeFundingRuns();
    runs.start.mockRejectedValueOnce(new Error(FUNDING_RUNS_FULL));
    const onClose = vi.fn();
    renderForm('archive', xbzz('5'), { startOf: startOfSpy(), onClose }, 'n1', runs);
    fireEvent.click(screen.getByRole('radio', { name: 'Depth 21' }));

    fireEvent.click(screen.getByRole('button', { name: START_WIZARD }));
    expect(await screen.findByText(FUNDING_RUNS_FULL)).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('radio', { name: 'Depth 21' })).toBeChecked();
    await waitFor(() => expect(screen.getByRole('button', { name: START_WIZARD })).toBeEnabled());
  });

  it('refuses days under the least, with the shared sentence, and asks nothing else', () => {
    const problemFor = vi.fn(() => null);
    renderForm('archive', xbzz('5'), { problemFor });
    problemFor.mockClear();
    fireEvent.change(screen.getByRole('textbox', { name: 'Days' }), { target: { value: '1' } });
    expect(screen.getByText('The days are a whole number, 2 or more.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: START_WIZARD })).toBeDisabled();
    expect(problemFor).not.toHaveBeenCalled();
  });

  it('has no Cancel: the X at its top right closes it', () => {
    const onClose = vi.fn();
    renderForm('buy new', xbzz('5'), { onClose });

    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'close the dialog' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
