import { useCallback } from 'react';
import type { ArchivePurchaseProposal } from '@streaming-monorepo/web2-admin-common';

import { useFundingView } from '../funding/FundingFrame';
import { BuyStampDialog } from './BuyStampDialog';

/**
 * The archive panel's buy dialog for the stamp the archive `jobId` waits to buy, on its proposal: the catalogue node,
 * which pays, is read from the funding view while the dialog is open, so the run can fund it. Start Wizard starts that
 * archive's funding run, which holds the archive, or opens the open run that holds it.
 */
export function ArchiveJobBuyDialog({
  jobId,
  proposal,
  onClose,
}: {
  jobId: string;
  proposal: ArchivePurchaseProposal;
  onClose: () => void;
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
      jobId={jobId}
    />
  );
}
