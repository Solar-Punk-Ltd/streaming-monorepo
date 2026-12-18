import { useCallback, useEffect, useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import { Alert, Box, Button, Paper, Stack, ToggleButton, ToggleButtonGroup, Typography } from '@mui/material';
import {
  batchPurchaseHoldsNode,
  XBZZ_DECIMALS,
  type FundingDiluteSteps,
  type FundingStampItem,
  type FundingStampOperationKind,
  type FundingView,
} from '@streaming-monorepo/web2-admin-common';

import * as api from '../../api';
import { AddAddedButton, AddedEditDialog, RemoveAddedDialog, type AddedEdit, type AddedRemoval } from './AddedItems';
import { formatShort, formatUnits } from './amounts';
import {
  ArchiveStampsFooter,
  RemoveArchiveStampDialog,
  useArchiveStampRemoval,
  useArchiveStamps,
} from './ArchiveStamps';
import { autoTopUpUnread, AutoTopUpBar, useAutoTopUpMarks } from './AutoTopUpMarks';
import { fundingOnly } from './balance';
import { BatchBuyDialog } from './BatchBuyDialog';
import { buyOfferOf, latestPurchases, purchasesReadFailed, useBatchPurchases, type BuyOffer } from './batchPurchases';
import { BatchTable, type BuyControls } from './BatchTable';
import { followBulk, type FollowedBulk } from './BulkProgress';
import { FundingFrame, useFundingView } from './FundingFrame';
import { stampRunStart, useFundingRunStart, useRunChanges } from './fundingRunStart';
import { StampProgress } from './StampProgress';
import { DaysPicker } from './DaysPicker';
import {
  batchCount,
  batchGroups,
  checkStamps,
  dayCount,
  DAYS_MIN,
  readDays,
  reportsBatches,
  stepCount,
  tickableBatches,
  topUpWithMargin,
  type StampCheck,
  type StampSelection,
} from './stamps';
import { SelectAllBar, withTicks } from './Ticks';

/** The caption under the controls, whichever the operation: the times after are a quote. */
export const TODAYS_PRICE_CAPTION = "The time left after is at today's price.";

/** What the days of a top-up apply to, and who pays. */
export const TOP_UP_CAPTION =
  'The days apply to every ticked batch. Each node pays for its own from its wallet, and the brand wallet pays for an added batch.';

/** What the steps of a dilution apply to, what one does, and when it is refused. */
export const DILUTE_CAPTION =
  'The steps apply to every ticked batch. Each step doubles what a batch holds and halves its time left, and a dilution that would leave a batch under 7 days is refused.';

/** Said when the row a buy dialog was open on offers no purchase any more, and no refusal said why. */
export const ROW_OFFERS_NO_PURCHASE = 'That row offers no purchase now, so the dialog was closed.';

/** Said when the manager names no node's batch at all, as one older than the Stamps tab answers. */
export const NO_BATCHES_REPORTED =
  "The manager does not report its nodes' batches. A manager older than this page does not read them.";

/**
 * The operation, then what it takes: for a top-up, the days, on a slider from 1 to 365 with three presets and a field
 * that takes any whole number of days from 1; for a dilution, one step or two. Either applies to every ticked batch.
 */
function StampControls({
  operation,
  onOperation,
  days,
  onDays,
  steps,
  onSteps,
}: {
  operation: FundingStampOperationKind;
  onOperation: (operation: FundingStampOperationKind) => void;
  days: string;
  onDays: (days: string) => void;
  steps: FundingDiluteSteps;
  onSteps: (steps: FundingDiluteSteps) => void;
}) {
  const read = readDays(days);
  return (
    <Paper variant="outlined" sx={{ p: 2 }}>
      <Stack spacing={2}>
        <ToggleButtonGroup
          exclusive
          size="small"
          color="primary"
          value={operation}
          aria-label="Operation"
          onChange={(_event, next: FundingStampOperationKind | null) => {
            if (next) onOperation(next);
          }}
        >
          <ToggleButton value="topup">Top up</ToggleButton>
          <ToggleButton value="dilute">Dilute</ToggleButton>
        </ToggleButtonGroup>

        {operation === 'topup' ? (
          <DaysPicker
            days={days}
            onDays={onDays}
            least={DAYS_MIN}
            sliderLabel="Days to top up by"
            problem={read.kind === 'invalid' ? read.problem : null}
          />
        ) : (
          <ToggleButtonGroup
            exclusive
            size="small"
            value={steps}
            aria-label="Steps"
            onChange={(_event, next: FundingDiluteSteps | null) => {
              if (next !== null) onSteps(next);
            }}
          >
            <ToggleButton value={1}>1 step</ToggleButton>
            <ToggleButton value={2}>2 steps</ToggleButton>
          </ToggleButtonGroup>
        )}

        <Stack spacing={0.5}>
          <Typography variant="caption" sx={{ color: 'text.secondary' }}>
            {operation === 'topup' ? TOP_UP_CAPTION : DILUTE_CAPTION}
          </Typography>
          <Typography variant="caption" sx={{ color: 'text.secondary' }}>
            {TODAYS_PRICE_CAPTION}
          </Typography>
        </Stack>
      </Stack>
    </Paper>
  );
}

/** An amount in the bar's line: xBZZ to three decimals, as the rows have theirs, and the exact amount on hover. */
function LineAmount({ plur }: { plur: string }) {
  return (
    <Box
      component="span"
      title={`${formatUnits(plur, XBZZ_DECIMALS)} xBZZ`}
      sx={{ fontVariantNumeric: 'tabular-nums' }}
    >
      {`${formatShort(plur, XBZZ_DECIMALS)} xBZZ`}
    </Box>
  );
}

/**
 * What the ticked batches come to, in a line: a top-up's total with the funding wizard's price margin, and the margin
 * while a node's batch is ticked (`topUpWithMargin`). The total is the most the brand wallet pays for the top-ups, so a
 * brand wallet funded with it is not left short when the wizard adds the margin.
 */
function Summary({
  check,
  operation,
  days,
  steps,
}: {
  check: StampCheck;
  operation: FundingStampOperationKind;
  days: string;
  steps: FundingDiluteSteps;
}) {
  const batches = batchCount(check.lines.length);
  if (operation === 'dilute') return <>{`To dilute: ${batches}, ${stepCount(steps)} deeper each.`}</>;
  const read = readDays(days);
  const each = read.kind === 'ok' ? `, ${dayCount(read.days)} more each` : '';
  const withMargin = topUpWithMargin(check);
  if (withMargin === null) return <>{`To top up: ${batches}${each}.`}</>;
  return (
    <>
      {`To top up: ${batches}${each}, `}
      <LineAmount plur={withMargin.totalPlur} />
      {withMargin.marginPlur === null ? (
        ' in all.'
      ) : (
        <>
          {' in all (with '}
          <LineAmount plur={withMargin.marginPlur} />
          {' margin).'}
        </>
      )}
    </>
  );
}

/**
 * What the ticked batches come to, why the operation cannot be asked for yet, and Start Wizard, which starts a funding
 * run for it (`onStart`). Start Wizard is on while nothing stands in the way, or only funding: a node short of xBZZ or
 * holding no xDAI, which the run sends. Any other reason turns it off, and so does a start on its way. A stamp bulk
 * still on its way does not: a run started meanwhile waits for its turn at Run. A refused start is said under the
 * reasons.
 */
function StampBar({
  check,
  operation,
  days,
  steps,
  starting,
  refusal,
  onStart,
  onClearRefusal,
}: {
  check: StampCheck;
  operation: FundingStampOperationKind;
  days: string;
  steps: FundingDiluteSteps;
  starting: boolean;
  refusal: string | null;
  onStart: () => void;
  onClearRefusal: () => void;
}) {
  // Said once each: two nodes that share a label would otherwise give the same sentence twice.
  const problems = [...new Set(check.problems)];
  const can = check.problems.length === 0 || fundingOnly(check.problems, check.ledgerOf);
  return (
    <Paper variant="outlined" sx={{ p: 2 }}>
      <Stack spacing={1}>
        <Typography variant="body2">
          <Summary check={check} operation={operation} days={days} steps={steps} />
        </Typography>
        {problems.map((problem) => (
          <Typography key={problem} variant="caption" sx={{ color: 'text.secondary' }}>
            {problem}
          </Typography>
        ))}
        {refusal ? (
          <Alert severity="warning" onClose={onClearRefusal}>
            {refusal}
          </Alert>
        ) : null}
        <Stack direction="row">
          <Button variant="contained" disabled={!can || starting} onClick={onStart}>
            Start Wizard
          </Button>
        </Stack>
      </Stack>
    </Paper>
  );
}

/**
 * Buy new on the Stamps tab: the purchases, read with the view and again while one is under way; whether the catalogue
 * move is switched off, read from `GET /api/catalogue-stamp` with the view, since a catalogue purchase is put to use by
 * that move; the dialog's offer; and the controls the tables take. The dialog buys nothing itself: Start Wizard starts
 * a funding run, whose wizard buys the batch. A purchase that ends reads the view again, so its row shows the new batch.
 * The dialog's offer is built from each reading, so it prices the batch at the price the manager reads now and names
 * the batch the row shows now; once the row offers no purchase, it closes and the tab says why.
 */
function useBuyNew(view: FundingView | null, load: () => void) {
  const purchases = useBatchPurchases(view, load);
  const { reload } = purchases;
  const [moveOff, setMoveOff] = useState(false);
  // The node the dialog is open on. Its offer is built from each reading of the page, so a purchase refused because
  // the row changed is asked for again with what the page shows now.
  const [buyingNodeId, setBuyingNodeId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!view?.configured) return undefined;
    let current = true;
    api
      .fetchCatalogueState()
      .then(({ move }) => {
        if (current) setMoveOff(move?.enabled === false);
      })
      // Not read, the row offers Buy new, and the API refuses a purchase the move cannot follow.
      .catch(() => {
        if (current) setMoveOff(false);
      });
    return () => {
      current = false;
    };
  }, [view]);

  const latest = useMemo(() => latestPurchases(purchases.purchases ?? []), [purchases.purchases]);
  const catalogueNodeId = view?.catalogue?.nodeId ?? null;

  const offer: BuyOffer | null = useMemo(() => {
    if (buyingNodeId === null || !view) return null;
    const node = [view.catalogue, ...view.stages.flatMap((stage) => stage.nodes)].find(
      (each) => each?.nodeId === buyingNodeId,
    );
    const held = latest.get(buyingNodeId);
    if (!node || (held && batchPurchaseHoldsNode(held))) return null;
    return buyOfferOf(node, catalogueNodeId);
  }, [buyingNodeId, view, latest, catalogueNodeId]);

  // The row the dialog was opened on offers no purchase in this reading of the page: the dialog closes, and the tab
  // says why.
  useEffect(() => {
    if (buyingNodeId === null || offer !== null) return;
    setBuyingNodeId(null);
    setNotice(ROW_OFFERS_NO_PURCHASE);
  }, [buyingNodeId, offer]);

  const controls: BuyControls = useMemo(
    () => ({
      offerOf: (node) => buyOfferOf(node, catalogueNodeId),
      purchaseOf: (nodeId) => latest.get(nodeId),
      moveOff,
      onBuy: (next) => {
        setNotice(null);
        setBuyingNodeId(next.node.nodeId);
      },
      onRestart: async (purchaseId, stageId) => {
        await api.restartPurchaseStage(purchaseId, stageId);
        reload();
      },
      onSkip: async (purchaseId, stageId) => {
        await api.skipPurchaseStage(purchaseId, stageId);
        reload();
      },
      onCheck: async (purchaseId) => {
        await api.checkPurchaseAgain(purchaseId);
        reload();
      },
    }),
    [catalogueNodeId, latest, moveOff, reload],
  );

  // Said only where it matters: while a row offers Buy new, or once purchases were read and are now out of date.
  const offers = view
    ? [view.catalogue, ...view.stages.flatMap((stage) => stage.nodes)].some(
        (node) => node !== null && buyOfferOf(node, catalogueNodeId) !== null,
      )
    : false;
  const readError = purchases.error && (offers || purchases.purchases !== null) ? purchases.error : null;

  return {
    controls,
    offer,
    close: () => setBuyingNodeId(null),
    readError,
    notice,
    clearNotice: () => setNotice(null),
  };
}

/**
 * The Stamps tab: top up or dilute the batches the nodes upload with, each node paying from its own wallet. The
 * catalogue batch comes on top, then the archive stamps from `GET /api/archive/stamps`, with their room and the
 * qualities on them and "Buy archive stamp" under them, then each stage's batches. Each archive stamp is paid for by
 * the node that holds it, the catalogue node for every stamp bought here, so that node's one wallet pays for them and
 * for the catalogue batch, and its rows' wallet after counts them all. Tick batches and choose the days or the steps,
 * which apply to every ticked one. A ticked batch shows what it costs and leaves, and its node's xBZZ after, or in red
 * what it lacks for its top-ups. Start Wizard, under the tables, starts a funding run for the operation as ticked
 * (`fundingRunStart.ts`), with what each node short of xBZZ, or with no xDAI for the gas, needs from the brand wallet,
 * the xBZZ with the price margin; the run's wizard opens over the page, sends it, and asks for the operation and
 * follows it. A ticked batch that an open run holds opens that run's wizard instead, and a refused start, such as all
 * five places being in use, is said in the bar. A run that starts takes the ticks, and the tab reads its view again
 * each time a run moves on. A stamp bulk on its way, the one the view says is open, is followed above the tables, after
 * a reload too; Start Wizard stays on meanwhile, and a run started then waits for its turn at Run. Switching the
 * operation clears the ticks, since a dilution cannot be undone. Select all, above the tables, ticks every batch that
 * has a tick box, the catalogue's among them, and Clear unticks them all; the tick box in front of a group's name ticks
 * or clears the group's.
 *
 * Every row the tab tops up, and every marked row, has the Auto top-up switch under its batch, and a marked row says
 * its last automatic top-up, its next and what stopped the last; Auto top-up on and off, under the tables, mark or
 * unmark the ticked batches (`AutoTopUpMarks`). `docs/architecture/funding.md`, "Auto top-up".
 *
 * A batch that no longer pays, expired or gone from its node, and a node with no batch, offer Buy new in their row
 * instead, which buys its replacement in a dialog of its own; the purchase is followed under the row, stage by stage
 * or through the catalogue's move. `docs/architecture/funding.md`, "Buying a new batch".
 *
 * The operation, the days, the steps and the ticks, `selection`, are the Funding page's, so they stay while another
 * tab is shown; a run that starts takes the ticks. The tab reads the view again each time it is shown, and a tick left
 * on a batch that has lost its tick box since is neither counted nor asked for.
 */
export function StampsTab({
  selection,
  onSelection,
}: {
  selection: StampSelection;
  onSelection: Dispatch<SetStateAction<StampSelection>>;
}) {
  const { operation, days, steps, ticked } = selection;
  const [followed, setFollowed] = useState<FollowedBulk<FundingStampItem> | null>(null);

  const onRead = useCallback(
    (next: FundingView) => setFollowed((current) => followBulk(current, next.openStampBulkId)),
    [],
  );
  const read = useFundingView(onRead);
  const { view, load } = read;
  // A run that moved on may have topped up, diluted or bought what the tab lists.
  useRunChanges(load);
  const runStart = useFundingRunStart();

  // Read with the view, so a purchase that has turned into a batch is listed with what the admin knows of it.
  const archive = useArchiveStamps(view, load);
  const removal = useArchiveStampRemoval(archive);
  // The view's batches and the archive stamps, each stamp with the node that holds it, which pays for it.
  const inventory = useMemo(() => (view ? { ...view, archiveStamps: removal.listed } : null), [view, removal.listed]);
  const groups = useMemo(() => (inventory ? batchGroups(inventory) : []), [inventory]);
  const buyNew = useBuyNew(view, load);
  const tickable = useMemo(
    () => [...new Set(groups.flatMap((group) => tickableBatches(group, operation)))],
    [groups, operation],
  );
  const check = useMemo(() => (inventory ? checkStamps(inventory, selection) : null), [inventory, selection]);

  const marks = useAutoTopUpMarks(inventory, ticked, view?.postage ?? null, read.now);
  // The added batch whose removal from the list is asked for.
  const [removingAdded, setRemovingAdded] = useState<AddedRemoval | null>(null);
  const [editingAdded, setEditingAdded] = useState<AddedEdit | null>(null);

  const onSettled = useCallback(() => {
    setFollowed((current) => current && { ...current, settled: true });
    load();
  }, [load]);

  const tick = useCallback(
    (batchId: string) =>
      onSelection((current) => {
        const next = new Set(current.ticked);
        if (!next.delete(batchId)) next.add(batchId);
        return { ...current, ticked: next };
      }),
    [onSelection],
  );
  const setTicks = useCallback(
    (batchIds: readonly string[], on: boolean) =>
      onSelection((current) => ({ ...current, ticked: withTicks(current.ticked, batchIds, on) })),
    [onSelection],
  );
  const clearTicks = useCallback(() => onSelection((current) => ({ ...current, ticked: new Set() })), [onSelection]);

  const switchOperation = (next: FundingStampOperationKind) =>
    onSelection((current) => ({ ...current, operation: next, ticked: new Set() }));
  const setDays = (next: string) => onSelection((current) => ({ ...current, days: next }));
  const setSteps = (next: FundingDiluteSteps) => onSelection((current) => ({ ...current, steps: next }));

  /**
   * Starts a funding run for the operation as ticked now, or opens the run that holds a ticked batch. A run that starts
   * takes the ticks: it asks for the batches as they were ticked, whatever is ticked here after.
   */
  const startWizard = async () => {
    const request = check ? stampRunStart(check, selection) : null;
    if (request === null) return;
    if ((await runStart.start(request)) === 'started') clearTicks();
  };

  return (
    <Stack spacing={3}>
      <FundingFrame read={read} readLine={(ago) => `Batches as the manager read them ${ago}.`} />

      {view?.configured ? (
        <>
          {followed ? (
            <StampProgress
              key={followed.bulkId}
              bulkId={followed.bulkId}
              initial={followed.items}
              onSettled={onSettled}
              onDismiss={() => setFollowed(null)}
            />
          ) : null}
          <StampControls
            operation={operation}
            onOperation={switchOperation}
            days={days}
            onDays={setDays}
            steps={steps}
            onSteps={setSteps}
          />
          {groups.length === 0 ? (
            <Paper variant="outlined" sx={{ p: 6, textAlign: 'center' }}>
              <Typography variant="body2" sx={{ color: 'text.secondary' }}>
                The manager reports no nodes yet.
              </Typography>
            </Paper>
          ) : null}
          {groups.length > 0 && !reportsBatches(view) ? <Alert severity="info">{NO_BATCHES_REPORTED}</Alert> : null}
          {buyNew.readError ? <Alert severity="warning">{purchasesReadFailed(buyNew.readError)}</Alert> : null}
          {buyNew.notice ? (
            <Alert severity="info" onClose={buyNew.clearNotice}>
              {buyNew.notice}
            </Alert>
          ) : null}
          {marks.unread ? (
            <Alert
              severity="warning"
              action={
                <Button color="inherit" size="small" onClick={marks.reload}>
                  Retry
                </Button>
              }
            >
              {autoTopUpUnread(marks.unread)}
            </Alert>
          ) : null}
          {marks.error ? (
            <Alert severity="error" onClose={marks.clearError}>
              {marks.error}
            </Alert>
          ) : null}
          {marks.notices.length > 0 ? (
            <Alert severity="info" onClose={marks.clearNotices}>
              <Stack spacing={0.5}>
                {marks.notices.map((notice) => (
                  <span key={notice}>{notice}</span>
                ))}
              </Stack>
            </Alert>
          ) : null}
          {groups.length > 0 ? (
            <SelectAllBar keys={tickable} ticked={ticked} onTicks={setTicks} onClear={clearTicks} />
          ) : null}
          {groups.map((group) => (
            <BatchTable
              key={group.key}
              group={group}
              operation={operation}
              ticked={ticked}
              check={check}
              onTick={tick}
              onTicks={setTicks}
              {...(group.kind === 'archive'
                ? {
                    warningDays: archive.stamps?.ttlWarningDays ?? null,
                    footer: <ArchiveStampsFooter read={archive} payerNodeId={view.catalogue?.nodeId ?? null} />,
                    onRemove: removal.ask,
                  }
                : group.kind === 'added'
                  ? {
                      footer: <AddAddedButton kind="batch" onAdded={load} />,
                      onRemoveAdded: (added) =>
                        setRemovingAdded({ kind: 'batch', id: added.batchId, label: added.label }),
                      onEditAdded: (added) =>
                        setEditingAdded({
                          kind: 'batch',
                          id: added.batchId,
                          label: added.label,
                          comment: added.comment,
                        }),
                    }
                  : { buy: buyNew.controls })}
              auto={marks.controls}
            />
          ))}
          {check ? (
            <StampBar
              check={check}
              operation={operation}
              days={days}
              steps={steps}
              starting={runStart.starting}
              refusal={runStart.refusal}
              onStart={() => void startWizard()}
              onClearRefusal={runStart.clearRefusal}
            />
          ) : null}
          {marks.controls ? (
            <AutoTopUpBar on={marks.on.length} off={marks.off.length} busy={marks.busy} onMark={marks.markTicked} />
          ) : null}
        </>
      ) : null}

      {buyNew.offer ? (
        <BatchBuyDialog open offer={buyNew.offer} postage={view?.postage ?? null} onClose={buyNew.close} />
      ) : null}
      <RemoveArchiveStampDialog removal={removal} />
      {removingAdded ? (
        <RemoveAddedDialog
          removal={removingAdded}
          onClose={() => setRemovingAdded(null)}
          onRemoved={() => {
            setRemovingAdded(null);
            load();
          }}
        />
      ) : null}
      {editingAdded ? (
        <AddedEditDialog
          edit={editingAdded}
          onClose={() => setEditingAdded(null)}
          onSaved={() => {
            setEditingAdded(null);
            load();
          }}
        />
      ) : null}
    </Stack>
  );
}
