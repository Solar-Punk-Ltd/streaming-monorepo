import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Alert, Button, CircularProgress, Stack, Typography } from '@mui/material';
import {
  batchBuyProblem,
  batchBuyQuote,
  type BatchBuyChoice,
  type FundingChequebookItem,
  type FundingStampItem,
  type FundingView,
} from '@streaming-monorepo/web2-admin-common';

import * as api from '../../api';
import { purchaseRefusal } from '../archive/archiveText';
import { useArchiveStamps } from './ArchiveStamps';
import { fundingOnly, fundNeeds, fundWithMargin, type FundNeed } from './balance';
import { BUY_CONFIRM_TITLE, BuyConfirmContent, buyConfirmLabel } from './BatchBuyDialog';
import { BatchPurchaseLines } from './BatchPurchaseLines';
import { buyOfferOf, latestPurchases, purchaseOpen, useBatchPurchases, type BuyOffer } from './batchPurchases';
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

function Reading() {
  return (
    <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center' }}>
      <CircularProgress size={16} aria-label="Reading again" />
      <Typography variant="body2">{READING_FOR_RUN}</Typography>
    </Stack>
  );
}

/** A confirm step drawn in the wizard: its title, what it asks for, and the button that asks for it. */
function ConfirmStep({ title, content, action }: { title: string; content: ReactNode; action: ReactNode }) {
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
function Problems({ problems }: { problems: readonly string[] }) {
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

/** The batch Buy new asks for, as chosen in its dialog: the cost is worked out again at the fresh price. */
export type BuyPick = Omit<BatchBuyChoice, 'costPlur'>;

/**
 * Buy new in the wizard: the batch chosen in Buy new's dialog, priced afresh on its node's wallet as read now, its
 * confirm step as the dialog draws it, then the purchase as the Stamps tab's row follows it, until it comes to its end.
 */
export function BuyRun({ offer, pick, onShort, onStep }: WizardRunProps & { offer: BuyOffer; pick: BuyPick }) {
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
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
  // The offer as the node reads now, so the purchase names the batch it replaces now.
  const current = node ? (buyOfferOf(node, view?.catalogue?.nodeId ?? null) ?? offer) : offer;
  const problem =
    node && choice
      ? batchBuyProblem(offer.purpose, choice, { postage, walletXbzzPlur: node.xbzzPlur, walletXdaiWei: node.xdaiWei })
      : null;
  const walletOnly =
    problem !== null &&
    choice !== null &&
    batchBuyProblem(offer.purpose, choice, { postage, walletXbzzPlur: null, walletXdaiWei: null }) === null;
  const ready = !read.loading && read.error === null && !bought;
  const noGas = node !== null && node.xdaiWei !== null && BigInt(node.xdaiWei) === 0n;
  const shortAgain =
    ready && walletOnly && node && quote && view
      ? {
          needs: new Map([[node.nodeId, { fundPlur: fundWithMargin(quote.costPlur, quote.shortfallPlur), noGas }]]),
          view,
        }
      : null;
  useShortAgain(shortAgain, onShort);

  const purchase = bought ? latestPurchases(purchases.purchases ?? []).get(offer.node.nodeId) : undefined;
  const ended = purchase !== undefined && !purchaseOpen(purchase);
  const told = useRef(false);
  useEffect(() => {
    if (!ended || told.current) return;
    told.current = true;
    onStep('done');
  }, [ended, onStep]);

  const buy = async () => {
    if (!choice) return;
    setBusy(true);
    setRefusal(null);
    try {
      await api.buyBatch({
        ...choice,
        purpose: current.purpose,
        nodeId: current.node.nodeId,
        replacesBatchId: current.replacesBatchId,
      });
      setBought(true);
      onStep('progress');
    } catch (e: unknown) {
      setRefusal(purchaseRefusal(e));
      load();
    } finally {
      setBusy(false);
    }
  };

  if (bought) {
    return (
      <Stack spacing={2}>
        {purchase ? (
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
        )}
        {ended ? <Alert severity="success">{PURCHASE_DONE}</Alert> : null}
      </Stack>
    );
  }
  if (read.loading || !view) return <Reading />;
  // Short again: the wizard goes back to Send, so nothing here buys the batch.
  if (shortAgain) return null;
  if (!choice || !quote) {
    return (
      <Alert severity="error">
        {read.error ?? 'The price of postage could not be read, so the batch cannot be priced.'}
      </Alert>
    );
  }
  return (
    <Stack spacing={2}>
      {problem !== null && !walletOnly ? <Problems problems={[problem]} /> : null}
      <ConfirmStep
        title={BUY_CONFIRM_TITLE}
        content={<BuyConfirmContent offer={current} choice={choice} quote={quote} refusal={refusal} />}
        action={
          <Button
            variant="contained"
            disabled={busy || problem !== null}
            startIcon={busy ? <CircularProgress size={16} /> : null}
            onClick={() => void buy()}
          >
            {buyConfirmLabel(quote)}
          </Button>
        }
      />
    </Stack>
  );
}
