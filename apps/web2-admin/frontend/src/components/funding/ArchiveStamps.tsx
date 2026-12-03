import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Paper, Stack, Typography } from '@mui/material';
import {
  XBZZ_DECIMALS,
  type ArchiveStamp,
  type ArchiveStampPurchase,
  type ArchiveStampsResponse,
} from '@streaming-monorepo/web2-admin-common';

import * as api from '../../api';
import { errorMessage } from '../../errors';
import { shortHex } from '../../format';
import { BuyStampDialog } from '../archive/BuyStampDialog';
import { ConfirmDialog } from '../ConfirmDialog';
import { useSnackbar } from '../Snackbar';
import { formatShort } from './amounts';

/** How often the tab reads the archive stamps again while a purchase is still running. */
export const PURCHASE_POLL_MS = 10_000;

/** Said in the group when the archive stamps could not be read, with why. */
export function archiveReadFailed(error: string): string {
  return `The archive stamps could not be read: ${error}`;
}

/** Said when Buy is pressed before the archive stamps were read for the first time. */
export const STILL_READING = 'The archive stamps are still being read. Try again in a moment.';

/** Whether a purchase is still on its way: the node has not bought the batch yet, or it is not usable yet. */
export function purchaseRunning(purchase: ArchiveStampPurchase): boolean {
  return purchase.state === 'buying' || purchase.state === 'waiting_usable';
}

/** Where a purchase stands, in a few words. */
export function purchaseStateText(purchase: ArchiveStampPurchase): string {
  switch (purchase.state) {
    case 'buying':
      return 'Being bought';
    case 'waiting_usable':
      return 'Bought, waiting to be usable';
    case 'usable':
      return 'Bought and usable';
    case 'failed':
      return `Failed (${purchase.error ?? 'the node did not buy it'})`;
  }
}

/** One purchase in a line: the state, the depth, the label and what it costs. */
export function purchaseLine(purchase: ArchiveStampPurchase): string {
  const label = purchase.label ? ` “${purchase.label}”` : '';
  return `${purchaseStateText(purchase)}: depth ${purchase.depth}${label}, ${formatShort(purchase.costPlur, XBZZ_DECIMALS)} xBZZ.`;
}

export interface ArchiveStampsRead {
  stamps: ArchiveStampsResponse | null;
  error: string | null;
  /** Reads the archive stamps again now. */
  reload: () => void;
}

/**
 * The archive stamps as the admin answers them, read when `version` changes, which is each time the tab reads the
 * Funding view, and again every {@link PURCHASE_POLL_MS} while a purchase is running. `onPurchaseSettled` is called
 * once fewer purchases are running than at the read before, so the tab reads the view again and lists the new batch.
 */
export function useArchiveStamps(version: unknown, onPurchaseSettled: () => void): ArchiveStampsRead {
  const [stamps, setStamps] = useState<ArchiveStampsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const running = useRef<number | null>(null);
  const settled = useRef(onPurchaseSettled);
  useEffect(() => {
    settled.current = onPurchaseSettled;
  }, [onPurchaseSettled]);

  const read = useCallback(async (background: boolean) => {
    try {
      const next = await api.fetchArchiveStamps({ background });
      const now = next.purchases.filter(purchaseRunning).length;
      const before = running.current;
      running.current = now;
      setStamps(next);
      setError(null);
      if (before !== null && now < before) settled.current();
    } catch (e: unknown) {
      setError(errorMessage(e, 'The archive stamps could not be read.'));
    }
  }, []);

  useEffect(() => {
    void read(false);
  }, [read, version, tick]);

  const anyRunning = stamps?.purchases.some(purchaseRunning) ?? false;
  useEffect(() => {
    if (!anyRunning) return undefined;
    const timer = setInterval(() => void read(true), PURCHASE_POLL_MS);
    return () => clearInterval(timer);
  }, [anyRunning, read]);

  const reload = useCallback(() => setTick((n) => n + 1), []);
  return { stamps, error, reload };
}

/** The title of the confirm before an archive stamp that has run out is removed from the manager's list. */
export const REMOVE_STAMP_TITLE = 'Remove the archive stamp?';

/** Said when the API gives no sentence for a removal it refused. */
export const REMOVE_STAMP_FAILED = 'The archive stamp could not be removed.';

/** An archive stamp as the confirm and the notices name it: its label in quotes, or its short id. */
export function archiveStampName(stamp: Pick<ArchiveStamp, 'label' | 'batchId'>): string {
  return stamp.label ? `“${stamp.label}”` : shortHex(`0x${stamp.batchId}`);
}

/**
 * What Remove does, said before it is done: the stamp leaves the manager's list and the tab, the recordings archived
 * only on it show as expired, and nothing changes on Swarm or on the chain, so adopting the batch again in the manager
 * brings it back.
 */
export function removeStampMessage(stamp: Pick<ArchiveStamp, 'label' | 'batchId'>): string {
  return (
    `${archiveStampName(stamp)} has run out. Removing it takes it off the manager's list of archive stamps, and off ` +
    'this tab. Recordings archived only on it then show as expired. Nothing changes on Swarm or on the chain: ' +
    'adopting the batch again in the manager brings it back.'
  );
}

/** Said once the manager has removed a stamp. */
export function stampRemovedNotice(stamp: Pick<ArchiveStamp, 'label' | 'batchId'>): string {
  return `${archiveStampName(stamp)} is off the manager's list.`;
}

export interface ArchiveStampRemoval {
  /**
   * The archive stamps to list: the admin's, less those removed here. The manager pushes its catalogue stamp record
   * once it has removed one, and until a read no longer lists the stamp, the tab leaves it out all the same.
   */
  listed: readonly ArchiveStamp[];
  /** Whether the confirm is open. */
  open: boolean;
  /** The stamp the confirm asks about, kept once it closes so its words stay while it fades; null before the first. */
  asking: ArchiveStamp | null;
  /** True while the API is asked. */
  removing: boolean;
  /** Opens the confirm for a stamp that has run out. */
  ask: (stamp: ArchiveStamp) => void;
  /** Closes the confirm and removes nothing. */
  cancel: () => void;
  /** Asks the API to remove the stamp the confirm is about, and says how it went. */
  confirm: () => Promise<void>;
}

/**
 * The removal of an archive stamp that has run out, from the Stamps tab: the confirm, the call, and the stamps to list.
 * A removal done closes the confirm, says so, and reads the stamps again; one refused keeps the confirm open and says
 * why in the manager's sentence. A read that no longer lists a stamp removed here lets go of it, so a stamp the manager
 * lists again later, once adopted again, is listed here again.
 */
export function useArchiveStampRemoval(read: ArchiveStampsRead): ArchiveStampRemoval {
  const snackbar = useSnackbar();
  const { stamps, reload } = read;
  const [open, setOpen] = useState(false);
  const [asking, setAsking] = useState<ArchiveStamp | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removed, setRemoved] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    if (!stamps) return;
    setRemoved((current) => {
      if (current.size === 0) return current;
      const still = new Set(stamps.stamps.map((stamp) => stamp.batchId));
      const kept = [...current].filter((batchId) => still.has(batchId));
      return kept.length === current.size ? current : new Set(kept);
    });
  }, [stamps]);

  const listed = useMemo(
    () => (stamps?.stamps ?? []).filter((stamp) => !removed.has(stamp.batchId)),
    [stamps, removed],
  );

  const ask = useCallback((stamp: ArchiveStamp) => {
    setAsking(stamp);
    setOpen(true);
  }, []);
  const cancel = useCallback(() => setOpen(false), []);

  const confirm = useCallback(async () => {
    if (!asking) return;
    setRemoving(true);
    try {
      await api.removeArchiveStamp(asking.batchId);
      setRemoved((current) => new Set(current).add(asking.batchId));
      setOpen(false);
      snackbar.success(stampRemovedNotice(asking));
      reload();
    } catch (e: unknown) {
      snackbar.error(errorMessage(e, REMOVE_STAMP_FAILED));
    } finally {
      setRemoving(false);
    }
  }, [asking, reload, snackbar]);

  return { listed, open, asking, removing, ask, cancel, confirm };
}

/** The confirm before an archive stamp that has run out is removed from the manager's list. */
export function RemoveArchiveStampDialog({ removal }: { removal: ArchiveStampRemoval }) {
  const { open, asking, removing } = removal;
  return (
    <ConfirmDialog
      open={open}
      title={REMOVE_STAMP_TITLE}
      message={asking ? removeStampMessage(asking) : ''}
      confirmText={removing ? 'Removing…' : 'Remove'}
      busy={removing}
      onConfirm={() => void removal.confirm()}
      onCancel={removal.cancel}
    />
  );
}

/**
 * Under the archive stamps: why they could not be read, the purchases still running, and "Buy archive stamp", which
 * opens the buy dialog with every depth, since no recording is being sized here. The button stays on whatever the
 * admin answered: when no stamp can be bought now it says why instead of opening the dialog. The dialog's Start Wizard
 * starts a funding run, whose wizard funds the catalogue node when its wallet is all that keeps the stamp from being
 * bought, confirms the stamp at the terms the admin answers then, buys it, and follows it until it is usable or failed;
 * a purchase the manager does not offer is said there. A purchase started there is followed in the list too, until it
 * is usable, once the tab reads the stamps again, as it does each time a run moves on.
 */
export function ArchiveStampsFooter({
  read,
  payerNodeId,
}: {
  read: ArchiveStampsRead;
  /** The catalogue node's id, which pays for the stamp: the funding run funds it. */
  payerNodeId: string | null;
}) {
  const { stamps, error } = read;
  const [open, setOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const openBuy = () => {
    if (stamps?.buy) {
      setNotice(null);
      setOpen(true);
      return;
    }
    setNotice(stamps?.buyUnavailable ?? (error ? archiveReadFailed(error) : STILL_READING));
  };

  const purchases = stamps?.purchases ?? [];
  return (
    <Stack spacing={1}>
      {error ? <Alert severity="warning">{archiveReadFailed(error)}</Alert> : null}
      {purchases.length > 0 ? (
        <Paper variant="outlined" sx={{ p: 1.5 }}>
          <Stack spacing={0.5} role="list" aria-label="Archive stamp purchases">
            {purchases.map((purchase) => (
              <Typography
                key={purchase.id}
                role="listitem"
                variant="body2"
                sx={{ color: purchase.state === 'failed' ? 'error.main' : 'text.primary' }}
              >
                {purchaseLine(purchase)}
              </Typography>
            ))}
          </Stack>
        </Paper>
      ) : null}
      <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
        <Button variant="outlined" onClick={openBuy}>
          Buy archive stamp
        </Button>
      </Stack>
      {notice ? (
        <Alert severity="info" onClose={() => setNotice(null)}>
          {notice}
        </Alert>
      ) : null}
      {stamps?.buy ? (
        <BuyStampDialog open={open} terms={stamps.buy} onClose={() => setOpen(false)} payerNodeId={payerNodeId} />
      ) : null}
    </Stack>
  );
}
