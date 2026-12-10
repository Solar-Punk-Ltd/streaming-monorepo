import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Stack, Typography } from '@mui/material';
import {
  archiveBuyProblem,
  archiveBuyQuote,
  batchBuyProblem,
  batchBuyQuote,
  XBZZ_DECIMALS,
  type ArchiveBuyChoice,
  type ArchiveStampPurchase,
  type BatchBuyChoice,
  type FundingRun,
  type FundingRunChoice,
  type FundingRunNeedRequest,
  type FundingRunRecord,
} from '@streaming-monorepo/web2-admin-common';

import * as api from '../../api';
import { archiveStatusLine } from '../archive/archiveJobText';
import { useArchive } from '../archive/ArchiveProvider';
import { ARCHIVE_CONFIRM_TITLE, ArchiveBuyConfirmContent, archiveConfirmLabel } from '../archive/BuyStampDialog';
import { formatUnits } from './amounts';
import { purchaseLine, purchaseRunning, useArchiveStamps } from './ArchiveStamps';
import { allNodes, fundingOnly, fundNeeds, type FundNeed } from './balance';
import { BUY_CONFIRM_TITLE, BuyConfirmContent, buyConfirmLabel } from './BatchBuyDialog';
import { BatchPurchaseLines } from './BatchPurchaseLines';
import { buyOfferOf } from './batchPurchases';
import { readChequebooksAgainFailed, useChequebookConfirmWith } from './ChequebookDialog';
import { ChequebookProgress } from './ChequebookProgress';
import { checkChequebooks, type ChequebookCheck } from './chequebooks';
import { useFundingView } from './FundingFrame';
import { useFundingRuns, type FundingRunOperationProps } from './fundingRunSeams';
import { readAgainFailed, useStampConfirmWith } from './StampDialog';
import { StampProgress } from './StampProgress';
import { allBatchRows, checkStamps, DEFAULT_DAYS, stampFundNeeds, type StampCheck } from './stamps';
import {
  archivePurchaseWait,
  BuyRun,
  ConfirmStep,
  NO_BATCH_PRICE,
  NO_STAMP_PRICE,
  payerNeeds,
  Problems,
  ReadFailed,
  Reading,
  ROW_NO_LONGER_OFFERS,
  type FreshPurchase,
} from './WizardRuns';

/*
 * The Run step of a funding run, whichever operation it is: its confirm step at the price read afresh, built from the
 * run's choice, then its progress and its results from the run's operation, which the runs' provider keeps current.
 * `docs/architecture/funding-runs.md`, "The wizard".
 */

/** Said over the confirm step while another stamp operation holds a stamp run up. */
export const WAITS_FOR_STAMPS = 'Waits for another stamp operation. Its confirm comes on once that one has settled.';

/** Said over the confirm step while other chequebook moves hold a chequebook run up. */
export const WAITS_FOR_CHEQUEBOOKS = 'Waits for other chequebook moves. Its confirm comes on once they have settled.';

/** Said over the confirm step while another archive stamp's purchase holds an archive stamp's run up. */
export const WAITS_FOR_ARCHIVE_STAMP =
  "Waits for another archive stamp's purchase. Its confirm comes on once that purchase has ended.";

/** Said when the view read now does not list everything the run chose, so its operation cannot be asked for. */
export const CHOICE_NOT_LISTED =
  'The nodes read now do not list everything this run chose, so it cannot be asked for. Cancel or end the run, then start the wizard again.';

/** Said in the run of an archive's stamp when that archive no longer waits for a stamp to be bought. */
export const JOB_NO_LONGER_WAITS =
  'This archive no longer waits for a stamp to be bought. Cancel or end the run, and see the archive in the archive panel.';

/** Said once the archive the run bought for is no longer the one on the server, or holds no purchase. */
export const JOB_GONE = 'This archive is no longer the one on the server.';

/** What the run waits for at its confirm step, as its confirm says it, or null when its turn is free. */
export function operationWait(run: FundingRun): string | null {
  if (run.waitingFor !== 'operation') return null;
  switch (run.kind) {
    case 'stamps':
      return WAITS_FOR_STAMPS;
    case 'chequebooks':
      return WAITS_FOR_CHEQUEBOOKS;
    case 'archive_stamp':
    case 'archive_job':
      return WAITS_FOR_ARCHIVE_STAMP;
    case 'batch_purchase':
      return null;
  }
}

/** The needs a confirm step found, as the run takes them. */
export function needRequests(needs: ReadonlyMap<string, FundNeed>): FundingRunNeedRequest[] {
  return [...needs].map(([nodeId, need]) => ({ nodeId, fundPlur: need.fundPlur, noGas: need.noGas }));
}

/** Tells the run once that its nodes are short again at the fresh price, when that is all that stops the operation. */
function useTellShort(short: ReadonlyMap<string, FundNeed> | null, onShort: FundingRunOperationProps['onShort']) {
  const told = useRef(false);
  useEffect(() => {
    if (short === null || told.current) return;
    told.current = true;
    onShort(needRequests(short));
  }, [short, onShort]);
}

/** Whether the run's operation may be asked for now, as the API says: another of its kind may hold it up. */
function mayAsk(run: FundingRun): boolean {
  return run.actions.includes('operation');
}

/** A check with one problem more when the view read now does not list everything the run chose. */
function withChoiceProblem<C extends { problems: string[] }>(check: C, listed: boolean): C {
  return listed ? check : { ...check, problems: [...check.problems, CHOICE_NOT_LISTED] };
}

type StampsChoice = Extract<FundingRunChoice, { kind: 'stamps' }>;
type ChequebooksChoice = Extract<FundingRunChoice, { kind: 'chequebooks' }>;
type BatchPurchaseChoice = Extract<FundingRunChoice, { kind: 'batch_purchase' }>;
type ArchiveStampChoice = Extract<FundingRunChoice, { kind: 'archive_stamp' }>;
type ArchiveJobChoice = Extract<FundingRunChoice, { kind: 'archive_job' }>;

/** What a confirm step is given: the run's `onShort` and `ask`, and the run with its choice. */
type ConfirmProps<C> = Omit<FundingRunOperationProps, 'run'> & { run: FundingRun; choice: C };

/** The run's wait at its confirm step, or nothing. */
function WaitLine({ run }: { run: FundingRun }) {
  const wait = operationWait(run);
  return wait === null ? null : <Typography variant="body2">{wait}</Typography>;
}

/**
 * A top-up or a dilution: the batches the run chose, read afresh with the archive stamps, and its confirm step as the
 * Stamps tab's wizard draws it. Its button asks for the operation through the run.
 */
function StampsConfirm({ run, choice, onShort, ask }: ConfirmProps<StampsChoice>) {
  const onRead = useCallback(() => undefined, []);
  const read = useFundingView(onRead);
  const { view, load } = read;
  const archive = useArchiveStamps(view, load);
  const archiveRead = archive.stamps !== null || archive.error !== null;
  const check: StampCheck | null = useMemo(() => {
    if (!view?.configured || !archiveRead) return null;
    const inventory = { ...view, archiveStamps: archive.stamps?.stamps ?? [] };
    const chosen = new Set(choice.batches.map((batch) => batch.batchId.toLowerCase()));
    const rows = allBatchRows(inventory, choice.operation).filter((row) => chosen.has(row.batch.batchId.toLowerCase()));
    const checked = checkStamps(inventory, {
      operation: choice.operation,
      days: String(choice.operation === 'topup' ? choice.days : DEFAULT_DAYS),
      steps: choice.operation === 'dilute' ? choice.steps : 1,
      ticked: new Set(rows.map((row) => row.batch.batchId)),
    });
    return withChoiceProblem(checked, checked.lines.length === chosen.size);
  }, [view, archiveRead, archive.stamps, choice]);

  const reading = read.loading || !archiveRead;
  const fresh = check !== null && !reading && read.error === null;
  const shortAgain = fresh && check.problems.length > 0 && fundingOnly(check.problems, check.ledgerOf);
  useTellShort(shortAgain ? stampFundNeeds(check.ledgerOf) : null, onShort);

  if (!check) {
    return !reading && read.error !== null ? (
      <ReadFailed line={readAgainFailed(read.error)} onCheckAgain={load} />
    ) : (
      <Reading />
    );
  }
  // Short again: the run takes its needs anew and goes back to What's needed, so nothing here asks for it.
  if (shortAgain) return null;
  return (
    <StampsConfirmStep
      run={run}
      choice={choice}
      check={check}
      reading={reading}
      readError={read.error}
      fresh={fresh}
      onFailed={load}
      ask={ask}
    />
  );
}

function StampsConfirmStep({
  run,
  choice,
  check,
  reading,
  readError,
  fresh,
  onFailed,
  ask,
}: {
  run: FundingRun;
  choice: StampsChoice;
  check: StampCheck;
  reading: boolean;
  readError: string | null;
  fresh: boolean;
  onFailed: () => void;
  ask: FundingRunOperationProps['ask'];
}) {
  const confirm = useStampConfirmWith({
    operation: choice.operation,
    check,
    reading,
    readError,
    onSent: () => undefined,
    onFailed,
    send: (items) => ask({ kind: 'stamps', request: { items } }),
    waiting: !mayAsk(run),
  });
  return (
    <Stack spacing={2}>
      {fresh ? <Problems problems={check.problems} /> : null}
      <WaitLine run={run} />
      <ConfirmStep title={confirm.title} content={confirm.content} action={confirm.action} />
    </Stack>
  );
}

/**
 * Chequebook moves: the chequebooks the run chose, read afresh with the wallets and brought to its target, and the
 * moves' confirm step as the Chequebooks tab's wizard draws it. Its button asks for the moves through the run.
 */
function ChequebooksConfirm({ run, choice, onShort, ask }: ConfirmProps<ChequebooksChoice>) {
  const onRead = useCallback(() => undefined, []);
  const read = useFundingView(onRead);
  const { view, load } = read;
  const check: ChequebookCheck | null = useMemo(() => {
    if (!view?.configured) return null;
    const listed = new Set(allNodes(view).map((node) => node.nodeId));
    const checked = checkChequebooks(view, {
      target: formatUnits(choice.targetPlur, XBZZ_DECIMALS),
      ticked: new Set(choice.nodeIds),
    });
    return withChoiceProblem(
      checked,
      choice.nodeIds.every((nodeId) => listed.has(nodeId)),
    );
  }, [view, choice]);

  const fresh = check !== null && !read.loading && read.error === null;
  const shortAgain = fresh && check.problems.length > 0 && fundingOnly(check.problems, check.ledgerOf);
  useTellShort(shortAgain ? fundNeeds(check.ledgerOf) : null, onShort);

  if (!check) {
    return !read.loading && read.error !== null ? (
      <ReadFailed line={readChequebooksAgainFailed(read.error)} onCheckAgain={load} />
    ) : (
      <Reading />
    );
  }
  if (shortAgain) return null;
  return (
    <ChequebooksConfirmStep
      run={run}
      check={check}
      reading={read.loading}
      readError={read.error}
      fresh={fresh}
      onFailed={load}
      ask={ask}
    />
  );
}

function ChequebooksConfirmStep({
  run,
  check,
  reading,
  readError,
  fresh,
  onFailed,
  ask,
}: {
  run: FundingRun;
  check: ChequebookCheck;
  reading: boolean;
  readError: string | null;
  fresh: boolean;
  onFailed: () => void;
  ask: FundingRunOperationProps['ask'];
}) {
  const confirm = useChequebookConfirmWith({
    check,
    reading,
    readError,
    onSent: () => undefined,
    onFailed,
    send: (request) => ask({ kind: 'chequebooks', request }),
    waiting: !mayAsk(run),
  });
  return (
    <Stack spacing={2}>
      {fresh ? <Problems problems={check.problems} /> : null}
      <WaitLine run={run} />
      <ConfirmStep title={confirm.title} content={confirm.content} action={confirm.action} />
    </Stack>
  );
}

/**
 * Buy new: the batch the run chose, priced afresh on its node's wallet as read now, and its confirm step as Buy new's
 * wizard draws it. Its button asks for the purchase through the run, naming the batch the row replaces now.
 */
function BatchPurchaseConfirm({ choice, onShort, ask }: ConfirmProps<BatchPurchaseChoice>) {
  const onRead = useCallback(() => undefined, []);
  const read = useFundingView(onRead);
  const { view, load } = read;

  const node = view ? (allNodes(view).find((each) => each.nodeId === choice.nodeId) ?? null) : null;
  const postage = view?.postage ?? null;
  const quote =
    node && postage
      ? batchBuyQuote({ depth: choice.depth, days: choice.days, postage, walletXbzzPlur: node.xbzzPlur })
      : null;
  const offer = node ? buyOfferOf(node, view?.catalogue?.nodeId ?? null) : null;
  let fresh: FreshPurchase<BatchBuyChoice> | null = null;
  if (node && quote && offer) {
    const bought: BatchBuyChoice = {
      depth: choice.depth,
      immutable: choice.immutable,
      days: choice.days,
      costPlur: quote.costPlur,
    };
    const problem = batchBuyProblem(choice.purpose, bought, {
      postage,
      walletXbzzPlur: node.xbzzPlur,
      walletXdaiWei: node.xdaiWei,
    });
    fresh = {
      choice: bought,
      title: BUY_CONFIRM_TITLE,
      content: (refusal) => <BuyConfirmContent offer={offer} choice={bought} quote={quote} refusal={refusal} />,
      label: buyConfirmLabel(quote),
      problem,
      walletOnly:
        problem !== null &&
        batchBuyProblem(choice.purpose, bought, { postage, walletXbzzPlur: null, walletXdaiWei: null }) === null,
      needs: payerNeeds(node.nodeId, quote.costPlur, node.xbzzPlur, node.xdaiWei),
    };
  }

  return (
    <BuyRun
      view={view}
      reading={read.loading}
      readError={read.error}
      reload={load}
      fresh={fresh}
      unpriced={node && !offer ? ROW_NO_LONGER_OFFERS : NO_BATCH_PRICE}
      purchase={(bought) =>
        ask({
          kind: 'batch_purchase',
          request: {
            ...bought,
            purpose: choice.purpose,
            nodeId: choice.nodeId,
            replacesBatchId: offer?.replacesBatchId ?? null,
          },
        })
      }
      onShort={(needs) => onShort(needRequests(needs))}
    />
  );
}

/**
 * Buy archive stamp: the stamp the run chose, priced afresh at the terms the admin answers now, on the catalogue
 * node's wallet, and its confirm step as the Stamps tab's wizard draws it. Its button asks for the purchase through
 * the run.
 */
function ArchiveStampConfirm({ run, choice, onShort, ask }: ConfirmProps<ArchiveStampChoice>) {
  const onRead = useCallback(() => undefined, []);
  const read = useFundingView(onRead);
  const { view, load } = read;
  const archive = useArchiveStamps(view, () => undefined);
  const { reload } = archive;
  const terms = archive.stamps?.buy ?? null;
  const nodeId = view?.catalogue?.nodeId ?? null;

  const row =
    terms?.postage && Number.isSafeInteger(choice.days) && choice.days >= terms.minimumDays
      ? (archiveBuyQuote({ days: choice.days, postage: terms.postage }).rows.find((r) => r.depth === choice.depth) ??
        null)
      : null;
  let fresh: FreshPurchase<ArchiveBuyChoice> | null = null;
  if (terms && row && nodeId) {
    const bought: ArchiveBuyChoice = {
      depth: choice.depth,
      days: choice.days,
      label: choice.label,
      costPlur: row.costPlur,
    };
    const problem = archiveBuyProblem(bought, terms);
    fresh = {
      choice: bought,
      title: ARCHIVE_CONFIRM_TITLE,
      content: (refusal) => <ArchiveBuyConfirmContent choice={bought} row={row} refusal={refusal} />,
      label: archiveConfirmLabel(row.costPlur),
      problem,
      walletOnly:
        problem !== null && archiveBuyProblem(bought, { ...terms, walletXbzzPlur: null, walletXdaiWei: null }) === null,
      needs: payerNeeds(nodeId, row.costPlur, terms.walletXbzzPlur, terms.walletXdaiWei),
    };
  }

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
      purchase={(bought) => ask({ kind: 'archive_stamp', request: bought })}
      waiting={operationWait(run)}
      onShort={(needs) => onShort(needRequests(needs))}
    />
  );
}

/**
 * The archive panel's new stamp: the stamp the run chose for its archive, priced afresh from that archive's proposal
 * as the admin answers it now, on the catalogue node's wallet, and its confirm step as the Stamps tab's run draws it.
 * Its button asks, through the run, for the confirm of the purchase the archive waits for.
 */
function ArchiveJobConfirm({ run, choice, onShort, ask }: ConfirmProps<ArchiveJobChoice>) {
  const { current, refresh } = useArchive();
  const [refreshing, setRefreshing] = useState(true);
  const onRead = useCallback(() => undefined, []);
  const read = useFundingView(onRead);
  const { view, load } = read;

  // The proposal is read afresh as the step is shown, so the confirm step prices at the terms the admin answers now.
  const reread = useCallback(() => {
    setRefreshing(true);
    void refresh().finally(() => setRefreshing(false));
  }, [refresh]);
  useEffect(reread, [reread]);

  const job = current?.id === choice.jobId ? current : null;
  const proposal = job?.state === 'awaiting_purchase' ? job.proposal : null;
  const terms = proposal?.terms ?? null;
  const nodeId = view?.catalogue?.nodeId ?? null;

  const quote =
    terms?.postage && proposal && Number.isSafeInteger(choice.days) && choice.days >= terms.minimumDays
      ? archiveBuyQuote({ chunks: proposal.chunkCount, days: choice.days, postage: terms.postage })
      : null;
  const row = quote?.rows.find((r) => r.depth === choice.depth) ?? null;
  let fresh: FreshPurchase<ArchiveBuyChoice> | null = null;
  if (terms && quote && row && nodeId) {
    const bought: ArchiveBuyChoice = {
      depth: choice.depth,
      days: choice.days,
      label: choice.label,
      costPlur: row.costPlur,
    };
    const problem = archiveBuyProblem(bought, terms, quote.chunksNeeded);
    fresh = {
      choice: bought,
      title: ARCHIVE_CONFIRM_TITLE,
      content: (refusal) => <ArchiveBuyConfirmContent choice={bought} row={row} refusal={refusal} />,
      label: archiveConfirmLabel(row.costPlur),
      problem,
      walletOnly:
        problem !== null &&
        archiveBuyProblem(bought, { ...terms, walletXbzzPlur: null, walletXdaiWei: null }, quote.chunksNeeded) === null,
      needs: payerNeeds(nodeId, row.costPlur, terms.walletXbzzPlur, terms.walletXdaiWei),
    };
  }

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
      purchase={async (bought) => {
        await ask({ kind: 'archive_job', request: bought });
        void refresh();
      }}
      waiting={operationWait(run)}
      onShort={(needs) => onShort(needRequests(needs))}
    />
  );
}

/** An archive stamp's purchase as the Stamps tab lists it, with what it waits for while it runs. */
export function ArchivePurchaseLines({ purchase }: { purchase: ArchiveStampPurchase }) {
  const wait = purchaseRunning(purchase) ? archivePurchaseWait(purchase) : null;
  return (
    <Stack spacing={1}>
      <Typography variant="body2" sx={{ color: purchase.state === 'failed' ? 'error.main' : 'text.primary' }}>
        {purchaseLine(purchase)}
      </Typography>
      {wait ? <Typography variant="body2">{wait}</Typography> : null}
    </Stack>
  );
}

/** The archive's stamp purchase as the run holds it, and where the archive is once the purchase has ended. */
function ArchiveJobLines({ record }: { record: Extract<FundingRunRecord, { kind: 'archive_job' }> }) {
  const { current } = useArchive();
  if (record.purchase === null) return <Typography variant="body2">{JOB_GONE}</Typography>;
  const job = current?.id === record.jobId ? current : null;
  return (
    <Stack spacing={1}>
      <ArchivePurchaseLines purchase={record.purchase} />
      {job && !purchaseRunning(record.purchase) ? (
        <Typography variant="body2">{archiveStatusLine(job)}</Typography>
      ) : null}
    </Stack>
  );
}

/** A batch purchase as the run holds it, with Restart now, Skip restart and Try again as the Stamps tab offers them. */
function RunBatchPurchaseLines({ record }: { record: Extract<FundingRunRecord, { kind: 'batch_purchase' }> }) {
  const { refresh } = useFundingRuns();
  return (
    <BatchPurchaseLines
      purchase={record.purchase}
      onRestart={async (purchaseId, stageId) => {
        await api.restartPurchaseStage(purchaseId, stageId);
        await refresh();
      }}
      onSkip={async (purchaseId, stageId) => {
        await api.skipPurchaseStage(purchaseId, stageId);
        await refresh();
      }}
      onCheck={async (purchaseId) => {
        await api.checkPurchaseAgain(purchaseId);
        await refresh();
      }}
    />
  );
}

/**
 * The operation's progress and results, from its record as the run holds it: a bulk's operations with each
 * transaction on the block explorer, a batch purchase's lines, an archive stamp's purchase.
 */
export function RunRecord({ record }: { record: FundingRunRecord }): ReactNode {
  switch (record.kind) {
    case 'stamps':
      return (
        <StampProgress key={record.bulkId} bulkId={record.bulkId} initial={record.items} onSettled={() => undefined} />
      );
    case 'chequebooks':
      return (
        <ChequebookProgress
          key={record.bulkId}
          bulkId={record.bulkId}
          initial={record.items}
          onSettled={() => undefined}
        />
      );
    case 'batch_purchase':
      return <RunBatchPurchaseLines record={record} />;
    case 'archive_stamp':
      return <ArchivePurchaseLines purchase={record.purchase} />;
    case 'archive_job':
      return <ArchiveJobLines record={record} />;
  }
}

/**
 * The Run step of a run: once its operation was asked for, its progress and results from the run; before, its confirm
 * step at the price read afresh, each time it is shown. A node short again at that price is told through `onShort`
 * with what each such node needs now.
 */
export function RunOperation({ run, onShort, ask }: FundingRunOperationProps): ReactNode {
  if (run.operation !== null) return <RunRecord record={run.operation.record} />;
  const { choice } = run;
  switch (choice.kind) {
    case 'stamps':
      return <StampsConfirm run={run} choice={choice} onShort={onShort} ask={ask} />;
    case 'chequebooks':
      return <ChequebooksConfirm run={run} choice={choice} onShort={onShort} ask={ask} />;
    case 'batch_purchase':
      return <BatchPurchaseConfirm run={run} choice={choice} onShort={onShort} ask={ask} />;
    case 'archive_stamp':
      return <ArchiveStampConfirm run={run} choice={choice} onShort={onShort} ask={ask} />;
    case 'archive_job':
      return <ArchiveJobConfirm run={run} choice={choice} onShort={onShort} ask={ask} />;
  }
}
