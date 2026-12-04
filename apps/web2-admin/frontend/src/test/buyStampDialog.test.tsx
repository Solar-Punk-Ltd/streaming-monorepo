import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ARCHIVE_BUY_MIN_DAYS,
  ARCHIVE_PURCHASES_NOT_OFFERED,
  archiveBuyQuote,
  XBZZ_DECIMALS,
  type ArchiveBuyTerms,
} from '@streaming-monorepo/web2-admin-common';

import type { BuyStampDialogProps } from '../components/archive/archiveSeams';
import { chunkCount, formatCapacity, purchaseRefusal } from '../components/archive/archiveText';
import {
  ArchiveBuyConfirmContent,
  BUY_ARCHIVE_STAMP,
  BuyStampDialog,
  daysProblem,
  NO_PRICE_TEXT,
  PAYS_NOTE,
} from '../components/archive/BuyStampDialog';
import { formatUnits } from '../components/funding/amounts';
import { START_WIZARD } from '../components/funding/StampBuyForm';
import { ApiError } from '../http';
import { POSTAGE } from './fundingFixtures';
import { fakeFundingRuns, makeRun, OPEN_RUN_ID, startedWith, WithRuns, type FakeFundingRuns } from './fundingRunsFake';

/** The archive the archive panel opens the dialog for. */
const JOB_ID = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';

/** A catalogue node's wallet with 50 xBZZ and 0.2 xDAI, at the fixtures' price, 30 days by default and 2 the least. */
function makeTerms(over: Partial<ArchiveBuyTerms> = {}): ArchiveBuyTerms {
  return {
    postage: POSTAGE,
    walletXbzzPlur: '500000000000000000',
    walletXdaiWei: '200000000000000000',
    defaultDays: 30,
    minimumDays: ARCHIVE_BUY_MIN_DAYS,
    ...over,
  };
}

/** The dialog under the funding runs `runs`, with its close spied on. */
function renderDialog(over: Partial<BuyStampDialogProps> = {}, runs: FakeFundingRuns = fakeFundingRuns()) {
  const onClose = vi.fn();
  const props: BuyStampDialogProps = {
    open: true,
    terms: makeTerms(),
    onClose,
    payerNodeId: null,
    ...over,
  };
  const view = render(
    <WithRuns runs={runs}>
      <BuyStampDialog {...props} />
    </WithRuns>,
  );
  const rerender = (next: BuyStampDialogProps) =>
    view.rerender(
      <WithRuns runs={runs}>
        <BuyStampDialog {...next} />
      </WithRuns>,
    );
  return { ...view, rerender, onClose, runs, props };
}

/** Presses Start Wizard, and answers what the funding run was started with. */
async function startRun(runs: FakeFundingRuns) {
  fireEvent.click(startWizard());
  await waitFor(() => expect(runs.start).toHaveBeenCalledTimes(1));
  return startedWith(runs);
}

function startWizard(): HTMLButtonElement {
  return screen.getByRole('button', { name: START_WIZARD }) as HTMLButtonElement;
}

function depthRows(): HTMLElement[] {
  return within(screen.getByRole('table', { name: 'Depths' }))
    .getAllByRole('row')
    .slice(1);
}

function radio(depth: number): HTMLInputElement {
  return screen.getByRole('radio', { name: `Depth ${depth}` }) as HTMLInputElement;
}

function exact(plur: string): string {
  return `${formatUnits(plur, XBZZ_DECIMALS)} xBZZ`;
}

afterEach(() => {
  cleanup();
});

describe('the archive buy dialog', () => {
  it('shows nothing while closed', () => {
    renderDialog({ open: false });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('offers every depth on the Stamps tab, starting on the shallowest, each with what it holds and costs', () => {
    renderDialog();
    const quote = archiveBuyQuote({ days: 30, postage: POSTAGE });
    const rows = depthRows();
    expect(rows).toHaveLength(25);
    expect(within(rows[0]!).getByText('17')).toBeTruthy();
    expect(within(rows[24]!).getByText('41')).toBeTruthy();
    expect(radio(17).checked).toBe(true);
    expect(within(rows[0]!).getByText('44.7 kB')).toBeTruthy();
    expect(within(rows[4]!).getByText('2.6 GB')).toBeTruthy();
    expect(within(rows[24]!).getByText('8.93 PB')).toBeTruthy();
    // Depth 20 for 30 days at 24000 PLUR a block: 518400 blocks, so 12441600000 PLUR a chunk, 2^20 times.
    expect(quote.rows[3]!.costPlur).toBe('13045963161600000');
    expect(within(rows[3]!).getByTitle(exact('13045963161600000')).textContent).toBe('1.305 xBZZ');
    expect(screen.queryByText(/This recording needs/)).toBeNull();
  });

  it('with a recording, starts on the smallest depth that holds it with the margin and offers only deeper ones', () => {
    // 200000 chunks with 5% are 210000: depth 20 holds 167876, depth 21 634765.
    renderDialog({ chunkCount: 200_000 });
    expect(screen.getByText(/This recording needs 210,000 chunks with the 5% margin/)).toBeTruthy();
    expect(screen.queryByRole('radio', { name: 'Depth 20' })).toBeNull();
    expect(radio(21).checked).toBe(true);
    expect(depthRows()).toHaveLength(21);
  });

  it('starts a run with the days typed and nothing to fund, and closes itself once its wizard is open', async () => {
    const { runs, onClose } = renderDialog();
    fireEvent.change(screen.getByRole('textbox', { name: 'Days' }), { target: { value: '45' } });
    expect(screen.queryByRole('button', { name: /^Next/ })).toBeNull();

    expect(await startRun(runs)).toEqual({
      choice: { kind: 'archive_stamp', depth: 17, days: 45, label: null },
      title: BUY_ARCHIVE_STAMP,
      needs: [],
    });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it('starts a run with a deeper stamp picked, its label trimmed', async () => {
    const { runs } = renderDialog({ chunkCount: 200_000 });
    fireEvent.click(radio(23));
    fireEvent.change(screen.getByRole('textbox', { name: 'Label (optional)' }), {
      target: { value: '  Talks 2026  ' },
    });
    expect((await startRun(runs))?.choice).toEqual({ kind: 'archive_stamp', depth: 23, days: 30, label: 'Talks 2026' });
  });

  it('starts the run of the archive it was opened for, which holds that archive', async () => {
    const { runs, onClose } = renderDialog({ chunkCount: 200_000, jobId: JOB_ID });

    expect(await startRun(runs)).toEqual({
      choice: { kind: 'archive_job', jobId: JOB_ID, depth: 21, days: 30, label: null },
      title: BUY_ARCHIVE_STAMP,
      needs: [],
    });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it('opens the open run that buys the stamp of the same archive in place of a new one, and closes', async () => {
    const holder = makeRun({
      title: BUY_ARCHIVE_STAMP,
      choice: { kind: 'archive_job', jobId: JOB_ID, depth: 22, days: 30, label: null },
    });
    const { runs, onClose } = renderDialog({ chunkCount: 200_000, jobId: JOB_ID }, fakeFundingRuns({ runs: [holder] }));
    fireEvent.click(startWizard());

    await waitFor(() => expect(runs.openRun).toHaveBeenCalledWith(OPEN_RUN_ID));
    expect(runs.start).not.toHaveBeenCalled();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("says the API's refusal of the start, and stays open", async () => {
    const runs = fakeFundingRuns();
    runs.start.mockRejectedValueOnce(new Error('The manager does not list the catalogue node.'));
    const { onClose } = renderDialog({}, runs);
    fireEvent.click(startWizard());

    expect(await screen.findByText('The manager does not list the catalogue node.')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: BUY_ARCHIVE_STAMP })).toBeTruthy();
  });

  it("draws the wizard's confirm step: the stamp, its exact cost, who pays, and the API's refusal", () => {
    const quote = archiveBuyQuote({ chunks: 200_000, days: 30, postage: POSTAGE });
    const row = quote.rows.find((r) => r.depth === 23)!;
    render(
      <ArchiveBuyConfirmContent
        choice={{ depth: 23, days: 30, label: 'Talks 2026', costPlur: row.costPlur }}
        row={row}
        refusal={ARCHIVE_PURCHASES_NOT_OFFERED}
      />,
    );
    expect(screen.getByText(/A stamp of depth 23, holding 19.9 GB/)).toBeTruthy();
    expect(screen.getByText(/labelled “Talks 2026”/)).toBeTruthy();
    expect(screen.getByText(exact(row.costPlur))).toBeTruthy();
    expect(screen.getByText(PAYS_NOTE)).toBeTruthy();
    expect(screen.getByText(ARCHIVE_PURCHASES_NOT_OFFERED)).toBeTruthy();
  });

  it('starts on the default days, prices the rows for the days typed, and refuses fewer than the least', () => {
    renderDialog();
    const days = screen.getByRole('textbox', { name: 'Days' }) as HTMLInputElement;
    expect(days.value).toBe('30');
    const sixty = archiveBuyQuote({ days: 60, postage: POSTAGE }).rows[0]!.costPlur;
    fireEvent.change(days, { target: { value: '60' } });
    expect(within(depthRows()[0]!).getByTitle(exact(sixty))).toBeTruthy();

    fireEvent.change(days, { target: { value: '1' } });
    expect(screen.getByText(daysProblem(2))).toBeTruthy();
    expect(startWizard().disabled).toBe(true);

    fireEvent.change(days, { target: { value: '2' } });
    expect(screen.queryByText(daysProblem(2))).toBeNull();
    expect(startWizard().disabled).toBe(false);
  });

  it('takes digits only in the days', () => {
    renderDialog();
    const days = screen.getByRole('textbox', { name: 'Days' }) as HTMLInputElement;
    fireEvent.change(days, { target: { value: '3a' } });
    expect(days.value).toBe('30');
  });

  it("names what the catalogue node's wallet holds, and refuses a stamp it cannot pay for", async () => {
    renderDialog({ terms: makeTerms({ walletXbzzPlur: '1000000000000000' }) });
    expect(screen.getByText("The catalogue node's wallet holds 0.100 xBZZ and 0.200 xDAI.")).toBeTruthy();
    // Depth 17 for 30 days costs 1630745395200000 PLUR, 630745395200000 more than the wallet holds: 0.064 xBZZ up.
    expect(
      screen.getByText(
        "The catalogue node's wallet is 0.064 xBZZ short of the stamp's cost. Send it xBZZ on the Balance tab.",
      ),
    ).toBeTruthy();
    // Without the catalogue node's id, the run cannot fund it.
    expect(startWizard().disabled).toBe(true);
    cleanup();

    // With it, the run funds the cost with the price margin, less what the wallet holds.
    const { runs } = renderDialog({
      terms: makeTerms({ walletXbzzPlur: '1000000000000000' }),
      payerNodeId: 'catalogue:bee',
    });
    // 1630745395200000 × 1.1 − 1000000000000000 = 793819934720000, rounded up to 0.08 xBZZ.
    expect((await startRun(runs))?.needs).toEqual([
      { nodeId: 'catalogue:bee', fundPlur: '800000000000000', noGas: false },
    ]);
  });

  it('refuses when the wallet holds no xDAI for the gas', () => {
    renderDialog({ terms: makeTerms({ walletXdaiWei: '0' }) });
    expect(screen.getByText(/holds no xDAI for the gas/)).toBeTruthy();
  });

  it('says so when the wallet was not read, and leaves the check to the manager', () => {
    renderDialog({ terms: makeTerms({ walletXbzzPlur: null, walletXdaiWei: null }) });
    expect(screen.getByText(/wallet could not be read/)).toBeTruthy();
    expect(startWizard().disabled).toBe(false);
  });

  it('prices nothing without the price of postage', () => {
    renderDialog({ terms: makeTerms({ postage: null }) });
    expect(screen.getByText(NO_PRICE_TEXT)).toBeTruthy();
    expect(screen.queryByRole('table', { name: 'Depths' })).toBeNull();
    expect(startWizard().disabled).toBe(true);
  });

  it('starts afresh each time it opens', () => {
    const { rerender, props } = renderDialog();
    fireEvent.click(radio(25));
    rerender({ ...props, open: false });
    rerender({ ...props, open: true });
    expect(radio(17).checked).toBe(true);
  });

  it('closes on the X at its top right, and has no Cancel', () => {
    const { onClose } = renderDialog();
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'close the dialog' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('the archive texts', () => {
  it("shows the API's own sentence for a refused purchase", () => {
    expect(purchaseRefusal(new ApiError(ARCHIVE_PURCHASES_NOT_OFFERED, 'archive_refused', 409))).toBe(
      ARCHIVE_PURCHASES_NOT_OFFERED,
    );
    expect(purchaseRefusal(new ApiError('The wallet is short.', 'archive_refused', 409))).toBe('The wallet is short.');
    expect(purchaseRefusal('nothing')).toBe('The purchase could not be started.');
  });

  it('gives a capacity in three digits at most, and counts chunks', () => {
    expect(formatCapacity(44_700)).toBe('44.7 kB');
    expect(formatCapacity(687_620_000)).toBe('688 MB');
    expect(formatCapacity(1_110_000_000_000_000)).toBe('1.11 PB');
    expect(formatCapacity(512)).toBe('512 B');
    expect(chunkCount(1)).toBe('1 chunk');
    expect(chunkCount(1627)).toBe('1,627 chunks');
  });
});
