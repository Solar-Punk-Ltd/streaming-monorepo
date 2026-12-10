import type { ReactNode } from 'react';
import DeleteIcon from '@mui/icons-material/Delete';
import EditIcon from '@mui/icons-material/Edit';
import {
  Button,
  Checkbox,
  Chip,
  IconButton,
  Paper,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Tooltip,
  Typography,
} from '@mui/material';
import {
  BATCH_PURCHASE_MOVE_OFF,
  batchPurchaseHoldsNode,
  isAddedFundingId,
  operableBatch,
  STAMP_EXPIRY_WARNING_SECONDS,
  XBZZ_DECIMALS,
  type AdminFundingNode,
  type ArchiveStamp,
  type BatchPurchase,
  type FundingAddedBatch,
  type FundingBatch,
  type FundingStampOperationKind,
} from '@streaming-monorepo/web2-admin-common';

import { formatPercent, formatTimeLeft, shortHex } from '../../format';
import { archiveStampRanOut, CHUNK_BYTES, formatCapacity } from '../archive/archiveText';
import { CopyButton } from '../CopyButton';
import { formatShort, formatUnits } from './amounts';
import { AutoTopUpLine, type AutoControls } from './AutoTopUpMarks';
import { BatchPurchaseLines } from './BatchPurchaseLines';
import { NO_BATCH_SET, PURCHASE_TO_CHECK, PURCHASE_UNDER_WAY, purchaseOpen, type BuyOffer } from './batchPurchases';
import { NodeCard } from './NodeTable';
import {
  tickableBatches,
  whyNoTickBox,
  type BatchGroup,
  type BatchRow,
  type NodeLedger,
  type StampCheck,
  type StampLine,
} from './stamps';
import { CHECKBOX_WIDTH, GroupTitle } from './Ticks';
import { monoFont } from '../../theme/createAdminTheme';

/** A column after the batch: its header, and its fixed width, wide enough for the header on one line. */
interface Column {
  label: string;
  width: number;
}

/** The batch's own readings, in every row whichever the operation. */
const READING_COLUMNS: readonly Column[] = [
  { label: 'Depth', width: 80 },
  { label: 'Time left', width: 112 },
  { label: 'Fill', width: 64 },
];

/** The columns a ticked row fills in, for each operation, with fixed widths, so no row changes its size. */
const AFTER_COLUMNS: Readonly<Record<FundingStampOperationKind, readonly Column[]>> = {
  topup: [
    { label: 'Time left after', width: 140 },
    { label: 'Cost', width: 120 },
    { label: 'Wallet after', width: 160 },
  ],
  dilute: [
    { label: 'New depth', width: 112 },
    { label: 'Time left after', width: 176 },
  ],
};

/** The least width the batch column keeps for the batch and its node's card under it. */
const BATCH_MIN_WIDTH = 256;

function widthOf(columns: readonly Column[]): number {
  return columns.reduce((sum, column) => sum + column.width, 0);
}

/**
 * The table's least width: the tick, the batch's least, its readings and the widest operation's columns, so the batch
 * keeps its room whichever operation is on, and a narrow page scrolls the table rather than squeeze it.
 */
const TABLE_MIN_WIDTH =
  CHECKBOX_WIDTH +
  BATCH_MIN_WIDTH +
  widthOf(READING_COLUMNS) +
  Math.max(...Object.values(AFTER_COLUMNS).map((columns) => widthOf(columns)));

/** A header cell on one line, so the header row keeps one height whichever operation's columns it shows. */
const HEADER = { whiteSpace: 'nowrap' } as const;

const NUMBERS = { fontVariantNumeric: 'tabular-nums' } as const;

/** An unticked row's empty cell, or a value that cannot be worked out. */
function Dash() {
  return (
    <Typography variant="body2" sx={{ color: 'text.disabled' }}>
      —
    </Typography>
  );
}

/** An amount of xBZZ to three decimals, its token after it, and the exact amount as its tooltip. */
function Xbzz({ value }: { value: string }) {
  return (
    <Typography variant="body2" noWrap title={`${formatUnits(value, XBZZ_DECIMALS)} xBZZ`} sx={NUMBERS}>
      {formatShort(value, XBZZ_DECIMALS)} xBZZ
    </Typography>
  );
}

/** A batch's time left: `Expired` once it has run out, in the warning colour under two days, as the Stages page has it. */
function TimeLeft({ seconds }: { seconds: number | null }) {
  if (seconds === null) return <Dash />;
  if (seconds === 0) {
    return (
      <Typography variant="body2" sx={{ color: 'error.main' }}>
        Expired
      </Typography>
    );
  }
  const low = seconds < STAMP_EXPIRY_WARNING_SECONDS;
  return (
    <Typography variant="body2" noWrap sx={{ ...NUMBERS, ...(low ? { color: 'warning.main' } : {}) }}>
      {formatTimeLeft(seconds)}
    </Typography>
  );
}

/** The batch's short id, the whole id on hover and with a copy button, and a chip when it is immutable. */
function BatchLine({ batch }: { batch: FundingBatch }) {
  return (
    <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center', minWidth: 0 }}>
      <Typography variant="body2" noWrap title={batch.batchId} sx={{ fontFamily: monoFont }}>
        {shortHex(batch.batchId)}
      </Typography>
      <CopyButton value={batch.batchId} label="Batch id" />
      {batch.immutable ? <Chip size="small" variant="outlined" label="Immutable" /> : null}
    </Stack>
  );
}

/**
 * What the node's wallet holds after its ticked top-ups, all of them, since one wallet pays for each of its batches;
 * or, when it cannot pay for them, what it lacks in red, rounded up, with the exact amount on hover; and under either,
 * in red, that it holds no xDAI for the gas, as the Chequebooks tab's rows say it. Each is one line, so the cell stays
 * shorter than the batch's beside it and the row keeps its height. Start Wizard, under the tables, opens the funding
 * wizard, which sends the node what it lacks.
 */
function WalletAfter({ ledger }: { ledger: NodeLedger | undefined }) {
  if (!ledger) return <Dash />;
  const { shortPlur, fundPlur, afterPlur, noGas } = ledger;
  let xbzz = afterPlur === null ? <Dash /> : <Xbzz value={afterPlur} />;
  if (shortPlur !== null && fundPlur !== null) {
    xbzz = (
      <Typography
        variant="body2"
        noWrap
        title={`${formatUnits(shortPlur, XBZZ_DECIMALS)} xBZZ short`}
        sx={{ ...NUMBERS, color: 'error.main' }}
      >
        Short {formatShort(fundPlur, XBZZ_DECIMALS)} xBZZ
      </Typography>
    );
  }
  if (!noGas) return xbzz;
  return (
    <Stack spacing={0.25} sx={{ alignItems: 'flex-end' }}>
      {xbzz}
      <Typography variant="body2" noWrap sx={{ color: 'error.main' }}>
        No xDAI for gas
      </Typography>
    </Stack>
  );
}

/** A ticked dilution's time left after, in red with the quote's own refusal under it when it would be under 7 days. */
function DiluteAfter({ line }: { line: StampLine }) {
  if (line.ttlAfterSeconds === null) return <Dash />;
  return (
    <Stack spacing={0.25} sx={{ alignItems: 'flex-end' }}>
      <Typography variant="body2" noWrap sx={{ ...NUMBERS, ...(line.problem ? { color: 'error.main' } : {}) }}>
        {formatTimeLeft(line.ttlAfterSeconds)}
      </Typography>
      {line.problem ? (
        <Typography variant="caption" sx={{ color: 'error.main', textAlign: 'right' }}>
          {line.problem}
        </Typography>
      ) : null}
    </Stack>
  );
}

/**
 * The cells a row fills in once it is ticked: dashes until then, so the row keeps its size. `node` is the row's own,
 * which names the node as its stage does; a batch two stages list is one line, under the first listing that can take
 * an operation.
 */
function AfterCells({
  operation,
  node,
  line,
  check,
}: {
  operation: FundingStampOperationKind;
  node: AdminFundingNode;
  line: StampLine | undefined;
  check: StampCheck | null;
}) {
  if (operation === 'dilute') {
    return (
      <>
        <TableCell align="right">
          {line?.newDepth == null ? (
            <Dash />
          ) : (
            <Typography variant="body2" sx={NUMBERS}>
              {line.newDepth}
            </Typography>
          )}
        </TableCell>
        <TableCell align="right">{line ? <DiluteAfter line={line} /> : <Dash />}</TableCell>
      </>
    );
  }
  return (
    <>
      <TableCell align="right">
        {line?.ttlAfterSeconds == null ? (
          <Dash />
        ) : (
          <Typography variant="body2" noWrap sx={{ ...NUMBERS, color: 'success.main' }}>
            {formatTimeLeft(line.ttlAfterSeconds)}
          </Typography>
        )}
      </TableCell>
      <TableCell align="right">{line?.costPlur ? <Xbzz value={line.costPlur} /> : <Dash />}</TableCell>
      <TableCell align="right">
        {!line ? (
          <Dash />
        ) : isAddedFundingId(node.nodeId) ? (
          <Typography variant="body2" noWrap sx={{ color: 'text.secondary' }}>
            Brand wallet
          </Typography>
        ) : (
          <WalletAfter ledger={check?.ledgerOf.get(node.nodeId)} />
        )}
      </TableCell>
    </>
  );
}

/** `1 quality`, `3 qualities`. */
function qualityCount(count: number): string {
  return `${count} ${count === 1 ? 'quality' : 'qualities'}`;
}

/**
 * Under an archive stamp's id, in place of a node's card: its label, whether it is topped up only, the node that holds
 * it, its room and the qualities on it as the admin read them, and a warning when its time left is under the warning
 * threshold.
 */
function ArchiveLines({
  stamp,
  holder,
  operable,
  warningDays,
}: {
  stamp: ArchiveStamp;
  holder: AdminFundingNode;
  /**
   * Whether the stamp can take an operation at all, so "Top-ups only" is worth saying: its batch can, and it is not on
   * a node that is the catalogue node no longer, which the admin neither tops up nor dilutes.
   */
  operable: boolean;
  warningDays: number | null;
}) {
  const facts = [
    `On ${holder.label}`,
    stamp.roomChunks !== null ? `Room for ${formatCapacity(stamp.roomChunks * CHUNK_BYTES)}` : null,
    `${qualityCount(stamp.qualitiesArchived)} on it`,
  ].filter((fact): fact is string => fact !== null);
  return (
    <Stack spacing={0.25} sx={{ minWidth: 0 }}>
      <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center', minWidth: 0 }}>
        <Typography variant="body2" noWrap sx={{ fontWeight: 600 }}>
          {stamp.label ?? 'No label'}
        </Typography>
        {!stamp.writable && operable ? <Chip size="small" variant="outlined" label="Top-ups only" /> : null}
      </Stack>
      <Typography variant="caption" sx={{ color: 'text.secondary' }}>
        {facts.join(' · ')}
      </Typography>
      {stamp.expiresSoon ? (
        <Typography variant="caption" sx={{ color: 'warning.main' }}>
          {warningDays === null ? 'Its time left is running low.' : `Under ${warningDays} days left.`}
        </Typography>
      ) : null}
    </Stack>
  );
}

/**
 * What the tab gives a group for Buy new: the offer a node's row makes, the latest purchase of a node, whether the
 * catalogue move is switched off, and what Buy new, Restart now, Skip restart and Try again ask for.
 */
export interface BuyControls {
  offerOf: (node: AdminFundingNode) => BuyOffer | null;
  purchaseOf: (nodeId: string) => BatchPurchase | undefined;
  /** True while `CATALOGUE_MOVE_ENABLED` is off, when the catalogue's row says so in place of Buy new. */
  moveOff: boolean;
  onBuy: (offer: BuyOffer) => void;
  onRestart: (purchaseId: string, stageId: string) => Promise<void>;
  onSkip: (purchaseId: string, stageId: string) => Promise<void>;
  onCheck: (purchaseId: string) => Promise<void>;
}

/**
 * Buy new on a node's row, or why there is none: a purchase on the node is under way, or waits for Check again while
 * the batch it bought is still on the node (the common `batchPurchaseHoldsNode`), or the catalogue move is switched
 * off. Nothing for a node whose batch still pays.
 */
function BuyAction({ node, buy }: { node: AdminFundingNode; buy: BuyControls }) {
  const purchase = buy.purchaseOf(node.nodeId);
  if (purchase && batchPurchaseHoldsNode(purchase)) {
    return (
      <Typography variant="body2" sx={{ color: 'text.secondary' }}>
        {purchaseOpen(purchase) ? PURCHASE_UNDER_WAY : PURCHASE_TO_CHECK}
      </Typography>
    );
  }
  const offer = buy.offerOf(node);
  if (!offer) return null;
  if (offer.purpose === 'catalogue' && buy.moveOff) {
    return (
      <Typography variant="body2" sx={{ color: 'text.secondary' }}>
        {BATCH_PURCHASE_MOVE_OFF}
      </Typography>
    );
  }
  return (
    <Button
      size="small"
      variant="contained"
      onClick={() => buy.onBuy(offer)}
      aria-label={offer.purpose === 'catalogue' ? 'Buy a new catalogue batch' : `Buy a new batch for ${node.label}`}
    >
      Buy new
    </Button>
  );
}

/** The trash button of an archive stamp that has run out: it asks before the manager takes the stamp off its list. */
function RemoveAction({ name, onRemove }: { name: string; onRemove: () => void }) {
  return (
    <Tooltip title="Remove from the list">
      <IconButton size="small" aria-label={`Remove the archive stamp ${name}`} onClick={onRemove}>
        <DeleteIcon fontSize="small" />
      </IconButton>
    </Tooltip>
  );
}

/**
 * Under an added batch's id, in place of a node's card: its label, its comment when it has one, and the pencil that
 * sets the comment and the trash button that takes it off the list, behind the password.
 */
function AddedLines({
  added,
  onRemove,
  onComment,
}: {
  added: FundingAddedBatch;
  onRemove: ((added: FundingAddedBatch) => void) | null;
  onComment: ((added: FundingAddedBatch) => void) | null;
}) {
  return (
    <Stack direction="row" spacing={1} sx={{ alignItems: 'center', justifyContent: 'space-between', minWidth: 0 }}>
      <Stack spacing={0.25} sx={{ minWidth: 0 }}>
        <Typography variant="body2" noWrap>
          {added.label}
        </Typography>
        {added.comment ? (
          <Typography variant="caption" sx={{ color: 'text.secondary', overflowWrap: 'anywhere' }}>
            {added.comment}
          </Typography>
        ) : null}
      </Stack>
      <Stack direction="row" sx={{ flexShrink: 0 }}>
        {onComment ? (
          <Tooltip title="Comment">
            <IconButton
              size="small"
              aria-label={`Comment on the added batch ${added.label}`}
              onClick={() => onComment(added)}
            >
              <EditIcon fontSize="small" />
            </IconButton>
          </Tooltip>
        ) : null}
        {onRemove ? (
          <Tooltip title="Remove from the list">
            <IconButton
              size="small"
              aria-label={`Remove the added batch ${added.label}`}
              onClick={() => onRemove(added)}
            >
              <DeleteIcon fontSize="small" />
            </IconButton>
          </Tooltip>
        ) : null}
      </Stack>
    </Stack>
  );
}

/**
 * The cell after the readings of a row with no tick box: why, and Buy new or why there is none. `remove`, the trash
 * button of an archive stamp that has run out, stands at the cell's end, in line with why.
 */
function WhyCell({
  why,
  error,
  node,
  buy,
  remove = null,
  columns,
}: {
  why: string | null;
  error: boolean;
  node: AdminFundingNode;
  buy: BuyControls | null;
  remove?: ReactNode;
  columns: number;
}) {
  const lines = (
    <Stack spacing={0.75} sx={{ alignItems: 'flex-start' }}>
      {why ? (
        <Typography variant="body2" sx={{ color: error ? 'error.main' : 'text.secondary' }}>
          {why}
        </Typography>
      ) : null}
      {buy ? <BuyAction node={node} buy={buy} /> : null}
    </Stack>
  );
  return (
    <TableCell colSpan={columns}>
      {remove ? (
        <Stack direction="row" spacing={1} sx={{ alignItems: 'center', justifyContent: 'space-between' }}>
          {lines}
          {remove}
        </Stack>
      ) : (
        lines
      )}
    </TableCell>
  );
}

/** Every column of a row: the tick, the batch, its readings and the operation's. */
function columnCount(operation: FundingStampOperationKind): number {
  return 2 + READING_COLUMNS.length + AFTER_COLUMNS[operation].length;
}

/** Under a node's row, its latest purchase, across every column but the tick's. */
function PurchaseRow({ node, buy, columns }: { node: AdminFundingNode; buy: BuyControls | null; columns: number }) {
  const purchase = buy?.purchaseOf(node.nodeId);
  if (!buy || !purchase) return null;
  return (
    <TableRow>
      <TableCell />
      <TableCell colSpan={columns - 1}>
        <BatchPurchaseLines purchase={purchase} onRestart={buy.onRestart} onSkip={buy.onSkip} onCheck={buy.onCheck} />
      </TableCell>
    </TableRow>
  );
}

/** The row of a node with no batch, which the manager recommends one for: its card, and Buy new. */
function MissingRowView({
  node,
  group,
  operation,
  buy,
}: {
  node: AdminFundingNode;
  group: BatchGroup;
  operation: FundingStampOperationKind;
  buy: BuyControls | null;
}) {
  return (
    <>
      <TableRow>
        <TableCell padding="checkbox" />
        <TableCell>
          <Stack spacing={0.5} sx={{ minWidth: 0 }}>
            <Typography variant="body2" sx={{ color: 'text.secondary' }}>
              No batch
            </Typography>
            <NodeCard node={node} group={group.nodes} />
          </Stack>
        </TableCell>
        {READING_COLUMNS.map((column) => (
          <TableCell key={column.label} align="right">
            <Dash />
          </TableCell>
        ))}
        <WhyCell why={NO_BATCH_SET} error={false} node={node} buy={buy} columns={AFTER_COLUMNS[operation].length} />
      </TableRow>
      <PurchaseRow node={node} buy={buy} columns={columnCount(operation)} />
    </>
  );
}

function BatchRowView({
  row,
  group,
  operation,
  ticked,
  check,
  onTick,
  warningDays,
  buy,
  auto,
  onRemove,
  onRemoveAdded,
  onCommentAdded,
}: {
  row: BatchRow;
  group: BatchGroup;
  operation: FundingStampOperationKind;
  ticked: boolean;
  check: StampCheck | null;
  onTick: (batchId: string) => void;
  warningDays: number | null;
  /** Buy new and the purchases, for a row of a node's own batch; null for an archive stamp's. */
  buy: BuyControls | null;
  /** The Auto top-up switch and a marked row's lines, or null while the marks were not read. */
  auto: AutoControls | null;
  /** Asks for the removal of an archive stamp that has run out; null, no row offers it. */
  onRemove: ((stamp: ArchiveStamp) => void) | null;
  /** Asks for an added batch's removal from the list; null, no row offers it. */
  onRemoveAdded: ((added: FundingAddedBatch) => void) | null;
  /** Asks to set an added batch's comment; null, no row offers it. */
  onCommentAdded: ((added: FundingAddedBatch) => void) | null;
}) {
  const { node, batch } = row;
  const why = whyNoTickBox(row, operation);
  const verb = operation === 'topup' ? 'Top up' : 'Dilute';
  const line = why === null && ticked ? check?.lineOf.get(batch.batchId) : undefined;
  const stamp = row.archive;
  // A stamp that has run out never takes an operation, so its row always has the cell that says why.
  const remove =
    stamp && onRemove && archiveStampRanOut(stamp) ? (
      <RemoveAction name={stamp.label ?? shortHex(batch.batchId)} onRemove={() => onRemove(stamp)} />
    ) : null;
  return (
    <>
      <TableRow selected={why === null && ticked}>
        <TableCell padding="checkbox">
          {why === null ? (
            <Checkbox
              checked={ticked}
              onChange={() => onTick(batch.batchId)}
              slotProps={{
                input: {
                  'aria-label': row.archive
                    ? `${verb} the archive stamp ${row.archive.label ?? shortHex(batch.batchId)}`
                    : row.added
                      ? `${verb} the added batch ${row.added.label}`
                      : `${verb} the batch of ${node.label}`,
                },
              }}
            />
          ) : null}
        </TableCell>
        <TableCell>
          <Stack spacing={0.5} sx={{ minWidth: 0 }}>
            <BatchLine batch={batch} />
            {row.archive ? (
              <ArchiveLines
                stamp={row.archive}
                holder={node}
                operable={operableBatch(batch) && !row.formerCatalogue}
                warningDays={warningDays}
              />
            ) : row.added ? (
              <AddedLines added={row.added} onRemove={onRemoveAdded} onComment={onCommentAdded} />
            ) : (
              <NodeCard node={node} group={group.nodes} />
            )}
            {auto ? <AutoTopUpLine row={row} auto={auto} /> : null}
          </Stack>
        </TableCell>
        <TableCell align="right">
          {batch.depth === null ? (
            <Dash />
          ) : (
            <Typography variant="body2" sx={NUMBERS}>
              {batch.depth}
            </Typography>
          )}
        </TableCell>
        <TableCell align="right">
          <TimeLeft seconds={batch.ttlSeconds} />
        </TableCell>
        <TableCell align="right">
          {batch.fillRatio === null ? (
            <Dash />
          ) : (
            <Typography variant="body2" sx={NUMBERS}>
              {formatPercent(batch.fillRatio)}
            </Typography>
          )}
        </TableCell>
        {why === null ? (
          <AfterCells operation={operation} node={node} line={line} check={check} />
        ) : (
          <WhyCell
            why={why}
            error={batch.readError !== null}
            node={node}
            buy={buy}
            remove={remove}
            columns={AFTER_COLUMNS[operation].length}
          />
        )}
      </TableRow>
      <PurchaseRow node={node} buy={buy} columns={columnCount(operation)} />
    </>
  );
}

/** Said in the archive group while the catalogue node has no archive stamp. */
export const NO_ARCHIVE_STAMPS = 'No archive stamps yet.';

const NO_ROWS: Readonly<Record<BatchGroup['kind'], string>> = {
  catalogue: 'The manager reports no catalogue batch.',
  archive: NO_ARCHIVE_STAMPS,
  stage: 'The manager reports no batch for this stage.',
  added: 'No batch added yet.',
};

function groupTickLabel(group: BatchGroup, verb: string): string {
  if (group.kind === 'catalogue') return `${verb} the catalogue batch`;
  if (group.kind === 'archive') return `${verb} every archive stamp`;
  if (group.kind === 'added') return `${verb} every added batch`;
  return `${verb} every batch of ${group.title}`;
}

function tableLabel(group: BatchGroup): string {
  if (group.kind === 'catalogue') return 'Catalogue batch';
  if (group.kind === 'archive') return 'Archive stamps';
  if (group.kind === 'added') return 'Added batches';
  return `Batches of ${group.title}`;
}

/**
 * One group of batches, the catalogue's, the archive stamps or one stage's, a row each: the tick box, the batch with
 * its node's card under it, or an archive stamp's label, room and qualities, its depth, time left and fill, then, once
 * it is ticked, what the operation leaves and costs. A batch that cannot be ticked says why in place of those. The
 * columns keep fixed widths, and no row changes its size when it is ticked. The group's name has a tick box in front
 * of it, in line with the rows' tick boxes, which ticks or clears every batch of the group that has one; a batch two
 * stages list is ticked by its id, so it shows ticked under both. `footer`, under the rows, is the archive group's
 * purchases and its Buy button.
 *
 * With `auto`, the Auto top-up switch stands under the batch of each row that can be topped up and of each marked row,
 * with a marked row's lines under it.
 *
 * With `buy`, a row whose batch no longer pays offers Buy new beside why it has no tick box, as does the row of a node
 * with no batch, which the group lists after the rest; and under a node's row comes its latest purchase, with a line
 * for each stage, Restart now, Try again, Skip restart and the catalogue's move.
 *
 * With `onRemove`, the row of an archive stamp that has run out has a trash button at the end of why it has no tick
 * box, which asks for the stamp's removal from the manager's list.
 *
 * The added batches' group lists each batch with its label and its comment, when it has one, in place of a node's card,
 * and no fill, which only the node that writes with it knows; with `onRemoveAdded`, each has a trash button that asks
 * for its removal from the list, and with `onCommentAdded` a pencil that sets its comment.
 */
export function BatchTable({
  group,
  operation,
  ticked,
  check,
  onTick,
  onTicks,
  warningDays = null,
  footer = null,
  buy = null,
  auto = null,
  onRemove = null,
  onRemoveAdded = null,
  onCommentAdded = null,
}: {
  group: BatchGroup;
  operation: FundingStampOperationKind;
  ticked: ReadonlySet<string>;
  check: StampCheck | null;
  onTick: (batchId: string) => void;
  /** Ticks every one of `batchIds`, or clears them: what the group's tick box asks for. */
  onTicks: (batchIds: readonly string[], tick: boolean) => void;
  /** The days under which an archive stamp's time left is warned about, or null when they were not read. */
  warningDays?: number | null;
  footer?: ReactNode;
  /** Buy new and the purchases of the group's nodes; left out, as for the archive stamps, no row offers a purchase. */
  buy?: BuyControls | null;
  /** The Auto top-up switch on each row the tab tops up and each marked row; left out, no row has one. */
  auto?: AutoControls | null;
  /** Asks for the removal of an archive stamp that has run out; left out, no row offers it. */
  onRemove?: ((stamp: ArchiveStamp) => void) | null;
  /** Asks for an added batch's removal from the list; left out, no row offers it. */
  onRemoveAdded?: ((added: FundingAddedBatch) => void) | null;
  /** Asks to set an added batch's comment; left out, no row offers it. */
  onCommentAdded?: ((added: FundingAddedBatch) => void) | null;
}) {
  const verb = operation === 'topup' ? 'Top up' : 'Dilute';
  return (
    <Stack spacing={1}>
      <GroupTitle
        title={group.title}
        label={groupTickLabel(group, verb)}
        keys={tickableBatches(group, operation)}
        ticked={ticked}
        onTicks={onTicks}
      />
      {group.rows.length === 0 && group.missing.length === 0 ? (
        <Typography variant="body2" sx={{ color: 'text.secondary' }}>
          {NO_ROWS[group.kind]}
        </Typography>
      ) : (
        <TableContainer component={Paper} variant="outlined">
          <Table size="small" aria-label={tableLabel(group)} sx={{ tableLayout: 'fixed', minWidth: TABLE_MIN_WIDTH }}>
            <TableHead>
              <TableRow>
                <TableCell sx={{ ...HEADER, width: CHECKBOX_WIDTH }} />
                <TableCell sx={HEADER}>Batch</TableCell>
                {[...READING_COLUMNS, ...AFTER_COLUMNS[operation]].map((column) => (
                  <TableCell key={column.label} align="right" sx={{ ...HEADER, width: column.width }}>
                    {column.label}
                  </TableCell>
                ))}
              </TableRow>
            </TableHead>
            <TableBody>
              {group.rows.map((row, index) => (
                <BatchRowView
                  key={`${index}:${row.batch.batchId}`}
                  row={row}
                  group={group}
                  operation={operation}
                  ticked={ticked.has(row.batch.batchId)}
                  check={check}
                  onTick={onTick}
                  warningDays={warningDays}
                  buy={row.archive ? null : buy}
                  auto={auto}
                  onRemove={onRemove}
                  onRemoveAdded={onRemoveAdded}
                  onCommentAdded={onCommentAdded}
                />
              ))}
              {group.missing.map((node) => (
                <MissingRowView
                  key={`missing:${node.nodeId}`}
                  node={node}
                  group={group}
                  operation={operation}
                  buy={buy}
                />
              ))}
            </TableBody>
          </Table>
        </TableContainer>
      )}
      {footer}
    </Stack>
  );
}
