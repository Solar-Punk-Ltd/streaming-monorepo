import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Alert, Button, CircularProgress, Stack, Typography } from '@mui/material';
import {
  walletShortfallPlur,
  type ArchiveStampPurchase,
  type FundingView,
} from '@streaming-monorepo/web2-admin-common';

import { purchaseRefusal } from '../archive/archiveText';
import { fundWithMargin, type FundNeed } from './balance';

/** Said while the view is read afresh for the operation's confirm step. */
export const READING_FOR_RUN = "Reading the nodes and today's price again…";

export function Reading() {
  return (
    <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center' }}>
      <CircularProgress size={16} aria-label="Reading again" />
      <Typography variant="body2">{READING_FOR_RUN}</Typography>
    </Stack>
  );
}

/** Said in place of the confirm step when the view could not be read for it: why, and Check again, which reads again. */
export function ReadFailed({ line, onCheckAgain }: { line: string; onCheckAgain: () => void }) {
  return (
    <Stack spacing={2}>
      <Alert severity="error">{line}</Alert>
      <Stack direction="row">
        <Button onClick={onCheckAgain}>Check again</Button>
      </Stack>
    </Stack>
  );
}

/** A confirm step drawn in the wizard: its title, what it asks for, and the button that asks for it. */
export function ConfirmStep({ title, content, action }: { title: string; content: ReactNode; action: ReactNode }) {
  return (
    <Stack spacing={2}>
      <Typography variant="subtitle1" component="h2">
        {title}
      </Typography>
      {content}
      <Stack direction="row">{action}</Stack>
    </Stack>
  );
}

/** Other reasons the operation cannot be asked for at the fresh price, said above its confirm step. */
export function Problems({ problems }: { problems: readonly string[] }) {
  return (
    <>
      {[...new Set(problems)].map((problem) => (
        <Alert key={problem} severity="error">
          {problem}
        </Alert>
      ))}
    </>
  );
}

/** A purchase as the wizard reads it afresh: the choice at today's price, its confirm step, and what stops it. */
export interface FreshPurchase<C> {
  choice: C;
  /** The confirm step's title, what it asks for with the caller's refusal, and its button. */
  title: string;
  content: (refusal: string | null) => ReactNode;
  label: string;
  /** Why it cannot be bought at the fresh reading, or null. */
  problem: string | null;
  /** True when the paying wallet is all that keeps it from being bought. */
  walletOnly: boolean;
  /** What the paying node needs at the fresh reading, the xBZZ with the price margin, as the buy form works it out. */
  needs: ReadonlyMap<string, FundNeed>;
}

/** What the paying node needs for a cost: the cost plus the price margin, less what it holds, and xDAI with none. */
export function payerNeeds(
  nodeId: string,
  costPlur: string,
  xbzzPlur: string | null,
  xdaiWei: string | null,
): ReadonlyMap<string, FundNeed> {
  const noGas = xdaiWei !== null && BigInt(xdaiWei) === 0n;
  return new Map([[nodeId, { fundPlur: fundWithMargin(costPlur, walletShortfallPlur(costPlur, xbzzPlur)), noGas }]]);
}

/**
 * A purchase at a funding run's Run step, whichever stamp it buys: the choice priced afresh (`fresh`, null when it
 * cannot be priced, with `unpriced` saying why), its confirm step, and `purchase`, the call that asks for it. A
 * refusal is said in the confirm step, and the view is read afresh. A paying node short again at the fresh price is
 * told once through `onShort`, with what it needs now, and nothing is bought here.
 */
export function BuyRun<C>({
  view,
  reading,
  readError,
  reload,
  fresh,
  unpriced,
  purchase,
  waiting = null,
  onShort,
}: {
  view: FundingView | null;
  reading: boolean;
  readError: string | null;
  /** Reads afresh, after a refusal. */
  reload: () => void;
  fresh: FreshPurchase<C> | null;
  unpriced: string;
  /** Asks for the purchase; resolves once it is asked for, and rejects with the API's refusal. */
  purchase: (choice: C) => Promise<void>;
  /** Why the purchase waits its turn, said over its confirm step while its button is off, or null. */
  waiting?: string | null;
  /** Said once when the paying node is short again at the fresh price: what each such node needs now. */
  onShort: (needs: ReadonlyMap<string, FundNeed>) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);

  const ready = !reading && readError === null;
  const shortAgain = ready && fresh?.walletOnly && view ? fresh.needs : null;
  const told = useRef(false);
  useEffect(() => {
    if (shortAgain === null || told.current) return;
    told.current = true;
    onShort(shortAgain);
  }, [shortAgain, onShort]);

  const buy = async () => {
    if (!fresh || waiting !== null) return;
    setBusy(true);
    setRefusal(null);
    try {
      await purchase(fresh.choice);
    } catch (e: unknown) {
      setRefusal(purchaseRefusal(e));
      reload();
    } finally {
      setBusy(false);
    }
  };

  if (reading) return <Reading />;
  // Never read: there is nothing to price, and why is said in place of the confirm step.
  if (!view) return readError === null ? <Reading /> : <ReadFailed line={readError} onCheckAgain={reload} />;
  // Short again: the run takes its needs anew, so nothing here buys the stamp.
  if (shortAgain) return null;
  if (!fresh) {
    return (
      <Stack spacing={2}>
        {refusal ? <Alert severity="error">{refusal}</Alert> : null}
        <Alert severity="error">{readError ?? unpriced}</Alert>
      </Stack>
    );
  }
  return (
    <Stack spacing={2}>
      {fresh.problem !== null && !fresh.walletOnly ? <Problems problems={[fresh.problem]} /> : null}
      {waiting !== null ? <Alert severity="info">{waiting}</Alert> : null}
      <ConfirmStep
        title={fresh.title}
        content={fresh.content(refusal)}
        action={
          <Button
            variant="contained"
            disabled={busy || fresh.problem !== null || waiting !== null}
            startIcon={busy ? <CircularProgress size={16} /> : null}
            onClick={() => void buy()}
          >
            {fresh.label}
          </Button>
        }
      />
    </Stack>
  );
}

/** Said in the wizard when the batch cannot be priced. */
export const NO_BATCH_PRICE = 'The price of postage could not be read, so the batch cannot be priced.';

/** Said in the wizard once the row Buy new was opened on offers no purchase in the view read afresh. */
export const ROW_NO_LONGER_OFFERS =
  "The node's row offers no purchase now, so nothing is bought here. Close the wizard to see the row as it is.";

/** Said in the wizard when the archive stamp cannot be priced and the admin said no more of why. */
export const NO_STAMP_PRICE = 'The price of postage could not be read, so the stamp cannot be priced.';

/**
 * What an archive stamp on its way waits for, said under its line in the wizard as Buy new says it of a batch, or null
 * once the purchase has ended.
 */
export function archivePurchaseWait(purchase: ArchiveStampPurchase): string | null {
  switch (purchase.state) {
    case 'buying':
      return 'The catalogue node pays once its transaction is mined.';
    case 'waiting_usable':
      return 'The catalogue node can stamp with it once the network has seen the purchase, usually in a few minutes.';
    default:
      return null;
  }
}
