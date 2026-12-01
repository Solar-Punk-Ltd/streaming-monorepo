import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ARCHIVE_BUY_WORDS,
  BATCH_BUY_WORDS,
  stampWalletProblem,
  type StampBuyWallet,
} from '@streaming-monorepo/web2-admin-common';

import type { FundNeed } from '../components/funding/balance';
import {
  buyDaysCaption,
  buyWalletLine,
  StampBuyForm,
  type StampBuyFormProps,
} from '../components/funding/StampBuyForm';
import { THIRTY_DAYS_DEPTH_20, xbzz } from './fundingFixtures';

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
    busy: false,
    refusal: null,
    onNext: () => undefined,
    onClose: () => undefined,
    ...over,
  };
  return <StampBuyForm {...props} />;
}

function renderForm(
  setup: Setup,
  xbzzPlur: string,
  over: Partial<StampBuyFormProps> = {},
  nodeId: string | null = 'n1',
) {
  return render(<Harness setup={setup} xbzzPlur={xbzzPlur} nodeId={nodeId} over={over} />);
}

afterEach(() => {
  cleanup();
});

describe('the shared stamp buy form', () => {
  it("as Buy new: the shared days with Buy new's caption, the recommendation, no label, the wallet and Next", () => {
    const onNext = vi.fn();
    renderForm('buy new', xbzz('5'), { onNext });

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
    fireEvent.click(screen.getByRole('button', { name: 'Next: 1.305 xBZZ' }));
    expect(onNext).toHaveBeenCalledTimes(1);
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
  ])('as %s: says the shortfall in xBZZ, and Start Wizard opens the wizard with the margin', (setup, sentence) => {
    const onWizard = vi.fn<(needs: ReadonlyMap<string, FundNeed>) => void>();
    const onNext = vi.fn();
    // 1 xBZZ against 1.305: short 0.305, and with the margin 1.305 × 1.1 − 1 = 0.4351, rounded up.
    renderForm(setup, xbzz('1'), { onWizard, onNext });

    expect(screen.getByText(sentence)).toBeInTheDocument();
    // The wizard funds it: no Fund it beside the sentence, and Start Wizard in place of Next.
    expect(screen.queryByRole('button', { name: 'Fund it' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Next/ })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Start Wizard' }));
    expect([...onWizard.mock.calls[0]![0]]).toEqual([['n1', { fundPlur: xbzz('0.436'), noGas: false }]]);
    expect(onNext).not.toHaveBeenCalled();
  });

  it('offers no wizard and keeps Next off for a short wallet without the paying node, as the archive panel', () => {
    renderForm('archive', xbzz('1'), { onWizard: vi.fn() }, null);

    expect(screen.getByText(/0\.305 xBZZ short of the stamp's cost/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start Wizard' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next: 1.305 xBZZ' })).toBeDisabled();
  });

  it('keeps Next off and opens no wizard while another problem stands beside the wallet', () => {
    const onWizard = vi.fn();
    renderForm('buy new', xbzz('1'), {
      onWizard,
      problemFor: (wallet) => (wallet.walletXbzzPlur === null ? 'The price of postage moved.' : 'Short.'),
    });
    expect(screen.getByRole('button', { name: 'Next: 1.305 xBZZ' })).toBeDisabled();
    expect(onWizard).not.toHaveBeenCalled();
  });

  it('refuses days under the least, with the shared sentence, and asks nothing else', () => {
    const problemFor = vi.fn(() => null);
    renderForm('archive', xbzz('5'), { problemFor });
    problemFor.mockClear();
    fireEvent.change(screen.getByRole('textbox', { name: 'Days' }), { target: { value: '1' } });
    expect(screen.getByText('The days are a whole number, 2 or more.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Next/ })).toBeDisabled();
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
