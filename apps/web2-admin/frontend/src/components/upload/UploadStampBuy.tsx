import { useCallback, useState } from 'react';
import { Button } from '@mui/material';
import type { ArchiveBuyTerms } from '@streaming-monorepo/web2-admin-common';

import { BUY_ARCHIVE_STAMP, BuyStampDialog } from '../archive/BuyStampDialog';
import { useFundingView } from '../funding/FundingFrame';

/**
 * The upload panel's buy dialog: the catalogue node, which pays, is read from the funding view while the dialog is
 * open, so the run can fund it. Start Wizard starts a run of its own, `archive_stamp`, which holds nothing, as the
 * Stamps tab's does.
 */
function UploadBuyDialog({
  terms,
  chunkCount,
  onClose,
}: {
  terms: ArchiveBuyTerms;
  chunkCount: number | null;
  onClose: () => void;
}) {
  const onRead = useCallback(() => undefined, []);
  const { view } = useFundingView(onRead);
  return (
    <BuyStampDialog
      open
      terms={terms}
      {...(chunkCount === null ? {} : { chunkCount })}
      onClose={onClose}
      payerNodeId={view?.catalogue?.nodeId ?? null}
    />
  );
}

/**
 * "Buy an archive stamp" under the upload panel's stamp picker: it opens the one buy dialog on the terms the archive
 * stamps were read with, and shows nothing when the admin offers no purchase (`terms` null). With `chunkCount`, the
 * upload's estimate, the dialog starts on the smallest depth that holds it; without, on the shallowest. The panel reads
 * the stamps again each time a funding run moves on, and picks the new one once it can be written.
 */
export function BuyArchiveStampButton({
  terms,
  chunkCount,
  disabled,
}: {
  terms: ArchiveBuyTerms | null;
  chunkCount: number | null;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  if (terms === null) return null;
  return (
    <>
      <Button variant="outlined" disabled={disabled} onClick={() => setOpen(true)} sx={{ alignSelf: 'flex-start' }}>
        {BUY_ARCHIVE_STAMP}
      </Button>
      {open ? <UploadBuyDialog terms={terms} chunkCount={chunkCount} onClose={() => setOpen(false)} /> : null}
    </>
  );
}
