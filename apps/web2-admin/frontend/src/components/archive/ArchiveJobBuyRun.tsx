import { useCallback, useEffect, useState } from 'react';
import { Stack, Typography } from '@mui/material';
import {
  archiveBuyProblem,
  archiveBuyQuote,
  type ArchiveBuyChoice,
  type ArchiveJobSummary,
  type ArchivePurchaseProposal,
} from '@streaming-monorepo/web2-admin-common';

import { purchaseLine, purchaseRunning } from '../funding/ArchiveStamps';
import { useFundingView } from '../funding/FundingFrame';
import type { FundingWizardRequest, WizardRunProps } from '../funding/wizard';
import {
  archivePurchaseWait,
  BuyRun,
  NO_STAMP_PRICE,
  payerNeeds,
  type ArchivePick,
  type FreshPurchase,
  type PurchaseProgress,
} from '../funding/WizardRuns';
import { archiveStatusLine } from './archiveJobText';
import { useArchive } from './ArchiveProvider';
import { ARCHIVE_CONFIRM_TITLE, ArchiveBuyConfirmContent, archiveConfirmLabel, BuyStampDialog } from './BuyStampDialog';

/** Said in the wizard when the archive it was opened for no longer waits for its stamp: bought, cancelled or replaced. */
export const JOB_NO_LONGER_WAITS =
  'This archive no longer waits for a stamp to be bought. Close the wizard to see it in the archive panel.';

/** Said once the archive the wizard bought for is no longer the one on the server. */
export const JOB_GONE = 'This archive is no longer the one on the server.';

/** Whether the archive is buying its stamp: the purchase is on its way, or the stamp is not usable yet. */
function jobBuying(job: ArchiveJobSummary): boolean {
  return job.state === 'buying' || job.state === 'waiting_usable';
}

/** What the run says once the stamp is asked for: the purchase's line, what it waits for, and where the archive is. */
function JobPurchaseLines({ job, ended }: { job: ArchiveJobSummary | null; ended: boolean }) {
  if (job === null) return <Typography variant="body2">{JOB_GONE}</Typography>;
  const purchase = job.target.kind === 'purchase' ? job.target.purchase : null;
  const wait = purchase && purchaseRunning(purchase) ? archivePurchaseWait(purchase) : null;
  return (
    <Stack spacing={1}>
      {purchase ? (
        <Typography variant="body2" sx={{ color: purchase.state === 'failed' ? 'error.main' : 'text.primary' }}>
          {purchaseLine(purchase)}
        </Typography>
      ) : null}
      {wait ? <Typography variant="body2">{wait}</Typography> : null}
      {ended ? <Typography variant="body2">{archiveStatusLine(job)}</Typography> : null}
    </Stack>
  );
}

/**
 * The archive panel's new stamp in the funding wizard: the stamp chosen in the buy dialog for the archive `jobId`,
 * priced afresh from that archive's proposal as the admin answers it now, on the catalogue node's wallet, its confirm
 * step as the Stamps tab's run draws it, then the confirm of the purchase the archive waits for, `confirmPurchase`
 * (`POST archiveConfirmPurchasePath(jobId)`), and the purchase as the archive follows it, until the stamp is usable or
 * the purchase failed. A catalogue node short again at the fresh price sends the wizard back to Send.
 */
export function ArchiveJobBuyRun({
  jobId,
  pick,
  onShort,
  onStep,
}: WizardRunProps & { jobId: string; pick: ArchivePick }) {
  const { current, refresh, confirmPurchase } = useArchive();
  const [refreshing, setRefreshing] = useState(true);
  const [asked, setAsked] = useState(false);
  const onRead = useCallback(() => undefined, []);
  const read = useFundingView(onRead);
  const { view, load } = read;

  // The proposal is read afresh as the run opens, so the confirm step prices at the terms the admin answers now.
  const reread = useCallback(() => {
    setRefreshing(true);
    void refresh().finally(() => setRefreshing(false));
  }, [refresh]);
  useEffect(reread, [reread]);

  const job = current?.id === jobId ? current : null;
  const proposal: ArchivePurchaseProposal | null = job?.state === 'awaiting_purchase' ? job.proposal : null;
  const terms = proposal?.terms ?? null;
  const nodeId = view?.catalogue?.nodeId ?? null;

  const quote =
    terms?.postage && proposal && Number.isSafeInteger(pick.days) && pick.days >= terms.minimumDays
      ? archiveBuyQuote({ chunks: proposal.chunkCount, days: pick.days, postage: terms.postage })
      : null;
  const row = quote?.rows.find((r) => r.depth === pick.depth) ?? null;
  let fresh: FreshPurchase<ArchiveBuyChoice> | null = null;
  if (terms && quote && row && nodeId) {
    const choice: ArchiveBuyChoice = { ...pick, costPlur: row.costPlur };
    const problem = archiveBuyProblem(choice, terms, quote.chunksNeeded);
    fresh = {
      choice,
      title: ARCHIVE_CONFIRM_TITLE,
      content: (refusal) => <ArchiveBuyConfirmContent choice={choice} row={row} refusal={refusal} />,
      label: archiveConfirmLabel(row.costPlur),
      problem,
      walletOnly:
        problem !== null &&
        archiveBuyProblem(choice, { ...terms, walletXbzzPlur: null, walletXdaiWei: null }, quote.chunksNeeded) === null,
      needs: payerNeeds(nodeId, row.costPlur, terms.walletXbzzPlur, terms.walletXdaiWei),
    };
  }

  const ended = asked && (job === null || !jobBuying(job));
  const progress: PurchaseProgress | null = asked
    ? { lines: <JobPurchaseLines job={job} ended={ended} />, ended }
    : null;

  return (
    <BuyRun
      view={view}
      reading={read.loading || refreshing}
      readError={read.error}
      reload={() => {
        load();
        reread();
      }}
      fresh={fresh}
      unpriced={proposal === null ? JOB_NO_LONGER_WAITS : NO_STAMP_PRICE}
      purchase={async (choice) => {
        await confirmPurchase(jobId, choice);
        setAsked(true);
      }}
      progress={progress}
      onShort={onShort}
      onStep={onStep}
    />
  );
}

/** The archive panel's run of the stamp chosen for the archive `jobId`, in the funding wizard. */
export function jobRunFor(jobId: string): (pick: ArchivePick) => FundingWizardRequest['run'] {
  return (pick) => (props) => <ArchiveJobBuyRun jobId={jobId} pick={pick} {...props} />;
}

/**
 * The archive panel's buy dialog for the stamp the archive `jobId` waits to buy, on its proposal: the catalogue node,
 * which pays, is read from the funding view while the dialog is open, so the wizard can fund it. Start Wizard opens the
 * funding wizard (`onWizard`), which runs {@link ArchiveJobBuyRun}.
 */
export function ArchiveJobBuyDialog({
  jobId,
  proposal,
  onClose,
  onWizard,
}: {
  jobId: string;
  proposal: ArchivePurchaseProposal;
  onClose: () => void;
  onWizard: (request: FundingWizardRequest) => void;
}) {
  const onRead = useCallback(() => undefined, []);
  const { view } = useFundingView(onRead);
  return (
    <BuyStampDialog
      open
      terms={proposal.terms}
      chunkCount={proposal.chunkCount}
      onClose={onClose}
      payerNodeId={view?.catalogue?.nodeId ?? null}
      onWizard={onWizard}
      runFor={jobRunFor(jobId)}
    />
  );
}
