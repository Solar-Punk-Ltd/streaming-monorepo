import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Alert, Button, CircularProgress, Stack, Typography } from '@mui/material';
import {
  archiveBuyProblem,
  archiveBuyQuote,
  batchBuyProblem,
  batchBuyQuote,
  walletShortfallPlur,
  type ArchiveBuyChoice,
  type ArchiveStampPurchase,
  type BatchBuyChoice,
  type FundingChequebookItem,
  type FundingStampItem,
  type FundingView,
} from '@streaming-monorepo/web2-admin-common';

import * as api from '../../api';
import { ARCHIVE_CONFIRM_TITLE, ArchiveBuyConfirmContent, archiveConfirmLabel } from '../archive/BuyStampDialog';
import { purchaseRefusal } from '../archive/archiveText';
import { purchaseLine, purchaseRunning, useArchiveStamps } from './ArchiveStamps';
import { fundingOnly, fundNeeds, fundWithMargin, type FundNeed } from './balance';
import { BUY_CONFIRM_TITLE, BuyConfirmContent, buyConfirmLabel } from './BatchBuyDialog';
import { BatchPurchaseLines } from './BatchPurchaseLines';
import {
  buyBatchFor,
  buyOfferOf,
  latestPurchases,
  purchaseOpen,
  useBatchPurchases,
  type BuyOffer,
} from './batchPurchases';
import type { FollowedBulk } from './BulkProgress';
import { useChequebookConfirm } from './ChequebookDialog';
import { ChequebookProgress } from './ChequebookProgress';
import { checkChequebooks, type ChequebookCheck, type ChequebookSelection } from './chequebooks';
import { useFundingView } from './FundingFrame';
import { useStampConfirm } from './StampDialog';
import { StampProgress } from './StampProgress';
import { checkStamps, stampFundNeeds, type StampCheck, type StampSelection } from './stamps';
import type { WizardRunProps } from './wizard';

/** Said once the operation the wizard asked for has come to its end. */
export const RUN_DONE =
  'Done. Each transaction is on the block explorer above. Close the wizard to go back to the tab.';

/** Said once the purchase the wizard asked for has come to its end. */
export const PURCHASE_DONE = 'Done. The purchase is above. Close the wizard to go back to the tab.';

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

/**
 * Tells the wizard once, as the reading shows it, that the operation's nodes are short again at the fresh price,
 * when that is all that keeps it from being asked for. `short` is null otherwise.
 */
function useShortAgain(
  short: { needs: ReadonlyMap<string, FundNeed>; view: FundingView } | null,
  onShort: WizardRunProps['onShort'],
) {
  const told = useRef(false);
  useEffect(() => {
    if (short === null || told.current) return;
    told.current = true;
    onShort(short.needs, short.view);
  }, [short, onShort]);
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

function StampConfirmStep({
  operation,
  check,
  reading,
  readError,
  onSent,
  onFailed,
}: Parameters<typeof useStampConfirm>[0]) {
  const confirm = useStampConfirm({ operation, check, reading, readError, onSent, onFailed });
  return <ConfirmStep title={confirm.title} content={confirm.content} action={confirm.action} />;
}

/**
 * A stamp operation in the wizard: the batches it asks for read afresh, with the archive stamps, its confirm step as
 * the tab's dialog draws it, then its progress until its operations settle, each transaction on the block explorer.
 * `onSent` lets the tab clear its ticks, as its own dialog does.
 */
export function StampRun({
  selection,
  onSent,
  onShort,
  onStep,
}: WizardRunProps & { selection: StampSelection; onSent: () => void }) {
  const [followed, setFollowed] = useState<FollowedBulk<FundingStampItem> | null>(null);
  const [done, setDone] = useState(false);
  const onRead = useCallback(() => undefined, []);
  const read = useFundingView(onRead);
  const { view, load } = read;
  const archive = useArchiveStamps(view, load);
  const archiveRead = archive.stamps !== null || archive.error !== null;
  const check: StampCheck | null = useMemo(
    () =>
      view?.configured && archiveRead
        ? checkStamps({ ...view, archiveStamps: archive.stamps?.stamps ?? [] }, selection)
        : null,
    [view, archiveRead, archive.stamps, selection],
  );
  const reading = read.loading || !archiveRead;
  const fresh = check !== null && !reading && read.error === null && followed === null;
  const shortAgain = fresh && view && check.problems.length > 0 && fundingOnly(check.problems, check.ledgerOf);
  useShortAgain(shortAgain ? { needs: stampFundNeeds(check.ledgerOf), view } : null, onShort);

  if (followed) {
    return (
      <Stack spacing={2}>
        <StampProgress
          bulkId={followed.bulkId}
          initial={followed.items}
          onSettled={() => {
            setDone(true);
            onStep('done');
          }}
          onDismiss={() => undefined}
        />
        {done ? <Alert severity="success">{RUN_DONE}</Alert> : null}
      </Stack>
    );
  }
  if (!check) return <Reading />;
  // Short again: the wizard goes back to Send, so nothing here asks for the operation.
  if (shortAgain) return null;
  return (
    <Stack spacing={2}>
      {fresh ? <Problems problems={check.problems} /> : null}
      <StampConfirmStep
        operation={selection.operation}
        check={check}
        reading={reading}
        readError={read.error}
        onSent={(answer) => {
          onSent();
          setFollowed({ bulkId: answer.bulkId, items: answer.items, settled: false });
          onStep('progress');
        }}
        onFailed={load}
      />
    </Stack>
  );
}

function ChequebookConfirmStep({
  check,
  reading,
  readError,
  onSent,
  onFailed,
}: Parameters<typeof useChequebookConfirm>[0]) {
  const confirm = useChequebookConfirm({ check, reading, readError, onSent, onFailed });
  return <ConfirmStep title={confirm.title} content={confirm.content} action={confirm.action} />;
}

/**
 * Apply in the wizard: the chequebooks and wallets read afresh, the moves' confirm step as the tab's dialog draws it,
 * then their progress until they settle, each transaction on the block explorer. `onSent` lets the tab clear its
 * ticks, as its own dialog does.
 */
export function ChequebookRun({
  selection,
  onSent,
  onShort,
  onStep,
}: WizardRunProps & { selection: ChequebookSelection; onSent: () => void }) {
  const [followed, setFollowed] = useState<FollowedBulk<FundingChequebookItem> | null>(null);
  const [done, setDone] = useState(false);
  const onRead = useCallback(() => undefined, []);
  const read = useFundingView(onRead);
  const { view, load } = read;
  const check: ChequebookCheck | null = useMemo(
    () => (view?.configured ? checkChequebooks(view, selection) : null),
    [view, selection],
  );
  const fresh = check !== null && !read.loading && read.error === null && followed === null;
  const shortAgain = fresh && view && check.problems.length > 0 && fundingOnly(check.problems, check.ledgerOf);
  useShortAgain(shortAgain ? { needs: fundNeeds(check.ledgerOf), view } : null, onShort);

  if (followed) {
    return (
      <Stack spacing={2}>
        <ChequebookProgress
          bulkId={followed.bulkId}
          initial={followed.items}
          onSettled={() => {
            setDone(true);
            onStep('done');
          }}
          onDismiss={() => undefined}
        />
        {done ? <Alert severity="success">{RUN_DONE}</Alert> : null}
      </Stack>
    );
  }
  if (!check) return <Reading />;
  // Short again: the wizard goes back to Send, so nothing here asks for the moves.
  if (shortAgain) return null;
  return (
    <Stack spacing={2}>
      {fresh ? <Problems problems={check.problems} /> : null}
      <ChequebookConfirmStep
        check={check}
        reading={read.loading}
        readError={read.error}
        onSent={(answer) => {
          onSent();
          setFollowed({ bulkId: answer.bulkId, items: answer.items, settled: false });
          onStep('progress');
        }}
        onFailed={load}
      />
    </Stack>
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

/** What the run of a purchase follows once it is asked for: its lines, and whether it has come to its end. */
export interface PurchaseProgress {
  lines: ReactNode;
  ended: boolean;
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
 * A purchase in the wizard, whichever stamp it buys: the choice priced afresh (`fresh`, null when it cannot be
 * priced, with `unpriced` saying why), its confirm step, then `purchase`, the call that starts it, and its progress
 * until it comes to its end. A paying node short again at the fresh price sends the wizard back to Send.
 */
export function BuyRun<C>({
  view,
  reading,
  readError,
  reload,
  fresh,
  unpriced,
  purchase,
  progress,
  waiting = null,
  onShort,
  onStep,
}: WizardRunProps & {
  view: FundingView | null;
  reading: boolean;
  readError: string | null;
  /** Reads afresh, after a refusal. */
  reload: () => void;
  fresh: FreshPurchase<C> | null;
  unpriced: string;
  /** Starts the purchase; resolves once it is asked for, and rejects with the API's refusal. */
  purchase: (choice: C) => Promise<void>;
  /** Its progress once asked for, or null before. */
  progress: PurchaseProgress | null;
  /** Why the purchase waits its turn, said over its confirm step while its button is off, or null. */
  waiting?: string | null;
}) {
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);

  const ready = !reading && readError === null && progress === null;
  const shortAgain = ready && fresh?.walletOnly && view ? { needs: fresh.needs, view } : null;
  useShortAgain(shortAgain, onShort);

  const ended = progress?.ended ?? false;
  const told = useRef(false);
  useEffect(() => {
    if (!ended || told.current) return;
    told.current = true;
    onStep('done');
  }, [ended, onStep]);

  const buy = async () => {
    if (!fresh || waiting !== null) return;
    setBusy(true);
    setRefusal(null);
    try {
      await purchase(fresh.choice);
      onStep('progress');
    } catch (e: unknown) {
      setRefusal(purchaseRefusal(e));
      reload();
    } finally {
      setBusy(false);
    }
  };

  if (progress) {
    return (
      <Stack spacing={2}>
        {progress.lines}
        {ended ? <Alert severity="success">{PURCHASE_DONE}</Alert> : null}
      </Stack>
    );
  }
  if (reading || !view) return <Reading />;
  // Short again: the wizard goes back to Send, so nothing here buys the stamp.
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

/** The batch Buy new asks for, as chosen in its dialog: the cost is worked out again at the fresh price. */
export type BuyPick = Omit<BatchBuyChoice, 'costPlur'>;

/**
 * Buy new in the wizard: the batch chosen in Buy new's dialog, priced afresh on its node's wallet as read now, its
 * confirm step, then the purchase, `buyBatchFor`, as the Stamps tab's row follows it, until it
 * comes to its end.
 */
export function BatchBuyRun({ offer, pick, onShort, onStep }: WizardRunProps & { offer: BuyOffer; pick: BuyPick }) {
  const [bought, setBought] = useState(false);
  const onRead = useCallback(() => undefined, []);
  const read = useFundingView(onRead);
  const { view, load } = read;
  const purchases = useBatchPurchases(bought, () => undefined);

  const node = view
    ? ([view.catalogue, ...view.stages.flatMap((stage) => stage.nodes)].find(
        (each) => each?.nodeId === offer.node.nodeId,
      ) ?? null)
    : null;
  const postage = view?.postage ?? null;
  const quote =
    node && postage
      ? batchBuyQuote({ depth: pick.depth, days: pick.days, postage, walletXbzzPlur: node.xbzzPlur })
      : null;
  const choice: BatchBuyChoice | null = quote ? { ...pick, costPlur: quote.costPlur } : null;
  // The offer as the node reads now, so the purchase names the batch it replaces now; null once its row offers none.
  const offered = node ? buyOfferOf(node, view?.catalogue?.nodeId ?? null) : undefined;
  const current = offered ?? offer;
  let fresh: FreshPurchase<BatchBuyChoice> | null = null;
  if (node && choice && quote && offered !== null) {
    const problem = batchBuyProblem(offer.purpose, choice, {
      postage,
      walletXbzzPlur: node.xbzzPlur,
      walletXdaiWei: node.xdaiWei,
    });
    fresh = {
      choice,
      title: BUY_CONFIRM_TITLE,
      content: (refusal) => <BuyConfirmContent offer={current} choice={choice} quote={quote} refusal={refusal} />,
      label: buyConfirmLabel(quote),
      problem,
      walletOnly:
        problem !== null &&
        batchBuyProblem(offer.purpose, choice, { postage, walletXbzzPlur: null, walletXdaiWei: null }) === null,
      needs: payerNeeds(node.nodeId, quote.costPlur, node.xbzzPlur, node.xdaiWei),
    };
  }

  const purchase = bought ? latestPurchases(purchases.purchases ?? []).get(offer.node.nodeId) : undefined;
  const progress: PurchaseProgress | null = bought
    ? {
        lines: purchase ? (
          <BatchPurchaseLines
            purchase={purchase}
            onRestart={async (purchaseId, stageId) => {
              await api.restartPurchaseStage(purchaseId, stageId);
              purchases.reload();
            }}
            onCheck={async (purchaseId) => {
              await api.checkPurchaseAgain(purchaseId);
              purchases.reload();
            }}
          />
        ) : (
          <Reading />
        ),
        ended: purchase !== undefined && !purchaseOpen(purchase),
      }
    : null;

  return (
    <BuyRun
      view={view}
      reading={read.loading}
      readError={read.error}
      reload={load}
      fresh={fresh}
      unpriced={offered === null ? ROW_NO_LONGER_OFFERS : NO_BATCH_PRICE}
      purchase={async (each) => {
        await buyBatchFor(current, each);
        setBought(true);
      }}
      progress={progress}
      onShort={onShort}
      onStep={onStep}
    />
  );
}

/** The archive stamp the buy dialog asks for, as chosen there: the cost is worked out again at the fresh price. */
export type ArchivePick = Omit<ArchiveBuyChoice, 'costPlur'>;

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

/**
 * An archive stamp in the wizard: the stamp chosen in the buy dialog, priced afresh at the terms the admin answers
 * now, on the catalogue node's wallet, its confirm step, then `purchase`, the archive's purchase
 * call, and the purchase's line as the Stamps tab lists it, until it is usable or failed.
 */
export function ArchiveBuyRun({
  pick,
  purchase,
  onShort,
  onStep,
}: WizardRunProps & { pick: ArchivePick; purchase: (choice: ArchiveBuyChoice) => Promise<ArchiveStampPurchase> }) {
  const [bought, setBought] = useState<ArchiveStampPurchase | null>(null);
  const onRead = useCallback(() => undefined, []);
  const read = useFundingView(onRead);
  const { view, load } = read;
  const archive = useArchiveStamps(view, () => undefined);
  const { reload } = archive;
  const terms = archive.stamps?.buy ?? null;
  const nodeId = view?.catalogue?.nodeId ?? null;

  const row =
    terms?.postage && Number.isSafeInteger(pick.days) && pick.days >= terms.minimumDays
      ? (archiveBuyQuote({ days: pick.days, postage: terms.postage }).rows.find((r) => r.depth === pick.depth) ?? null)
      : null;
  let fresh: FreshPurchase<ArchiveBuyChoice> | null = null;
  if (terms && row && nodeId) {
    const choice: ArchiveBuyChoice = { ...pick, costPlur: row.costPlur };
    const problem = archiveBuyProblem(choice, terms);
    fresh = {
      choice,
      title: ARCHIVE_CONFIRM_TITLE,
      content: (refusal) => <ArchiveBuyConfirmContent choice={choice} row={row} refusal={refusal} />,
      label: archiveConfirmLabel(row.costPlur),
      problem,
      walletOnly:
        problem !== null && archiveBuyProblem(choice, { ...terms, walletXbzzPlur: null, walletXdaiWei: null }) === null,
      needs: payerNeeds(nodeId, row.costPlur, terms.walletXbzzPlur, terms.walletXdaiWei),
    };
  }

  const latest = bought ? (archive.stamps?.purchases.find((each) => each.id === bought.id) ?? bought) : null;
  const wait = latest ? archivePurchaseWait(latest) : null;
  const progress: PurchaseProgress | null = latest
    ? {
        lines: (
          <Stack spacing={1}>
            <Typography variant="body2" sx={{ color: latest.state === 'failed' ? 'error.main' : 'text.primary' }}>
              {purchaseLine(latest)}
            </Typography>
            {wait ? <Typography variant="body2">{wait}</Typography> : null}
          </Stack>
        ),
        ended: !purchaseRunning(latest),
      }
    : null;

  return (
    <BuyRun
      view={view}
      reading={read.loading || (archive.stamps === null && archive.error === null)}
      readError={read.error ?? archive.error}
      reload={() => {
        load();
        reload();
      }}
      fresh={fresh}
      unpriced={archive.stamps?.buyUnavailable ?? NO_STAMP_PRICE}
      purchase={async (each) => {
        setBought(await purchase(each));
        reload();
      }}
      progress={progress}
      onShort={onShort}
      onStep={onStep}
    />
  );
}
