import type { ReactNode } from 'react';
import DeleteIcon from '@mui/icons-material/Delete';
import EditIcon from '@mui/icons-material/Edit';
import {
  Checkbox,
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
  chequebookUncashedPlur,
  isAddedFundingId,
  XBZZ_DECIMALS,
  type AdminFundingNode,
  type ChequebookMove,
  type FundingChequebook,
} from '@streaming-monorepo/web2-admin-common';

import { formatShort, formatUnits } from './amounts';
import {
  byContract,
  CONTRACT_PAYER_TEXT,
  movableChequebooks,
  moveText,
  NO_ADDED_CHEQUEBOOK,
  NO_BREAK,
  NO_CATALOGUE_CHEQUEBOOK,
  NO_CHEQUEBOOK_IN_STAGE,
  whyNotMovable,
  type ChequebookCheck,
  type ChequebookGroup,
  type ChequebookLedger,
} from './chequebooks';
import { BalanceLine, NodeCard } from './NodeTable';
import { CHECKBOX_WIDTH, GroupTitle } from './Ticks';
import { HexValue } from '../HexValue';

/** A column after the node: its header, and its fixed width, wide enough for the header on one line. */
interface Column {
  label: string;
  width: number;
}

/**
 * The columns after the node, with fixed widths, so no row changes its size when it is ticked or a target is typed.
 * The chequebook's is as wide as its exact amounts need: every digit of a balance under 1000 xBZZ, on one line beside
 * its name. A move's amount is exact too, and wraps after its direction when it is long. The others are as narrow as
 * their content lets them, so that on the console's page the node's column keeps the width its card's address line
 * needs beside a New address or Address changed chip, and such a row is no taller than the others.
 */
const COLUMNS: readonly Column[] = [
  { label: 'Chequebook', width: 304 },
  { label: 'Wallet', width: 120 },
  { label: 'Move', width: 214 },
  { label: 'Wallet after', width: 150 },
];

/** The least width the node column keeps for the node's card. */
const NODE_MIN_WIDTH = 240;

/**
 * The table's least width: the tick, the node's least and the fixed columns, under the width of the console's page, so
 * the page never scrolls sideways; a narrower window scrolls the table rather than squeeze it.
 */
const TABLE_MIN_WIDTH = CHECKBOX_WIDTH + NODE_MIN_WIDTH + COLUMNS.reduce((sum, column) => sum + column.width, 0);

/** A header cell on one line, so the header row keeps one height. */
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

/** One of the chequebook's balances, named, with every digit of it: the one place the tab shows amounts exactly. */
function ExactLine({ label, value }: { label: string; value: string | null }) {
  return (
    <Stack direction="row" spacing={1.5} sx={{ justifyContent: 'space-between', alignItems: 'baseline' }}>
      <Typography variant="caption" sx={{ color: 'text.secondary' }}>
        {label}
      </Typography>
      <Typography variant="body2" sx={NUMBERS}>
        {value === null ? '—' : `${formatUnits(value, XBZZ_DECIMALS)}${NO_BREAK}xBZZ`}
      </Typography>
    </Stack>
  );
}

/**
 * The chequebook's available balance, its total and the cheques its peers have not cashed yet, the total less the
 * available, each exact; or, when its node could not be read about it, why, in their place.
 */
function ChequebookLines({ chequebook, totalOnly }: { chequebook: FundingChequebook; totalOnly: boolean }) {
  if (chequebook.readError) {
    return (
      <Typography variant="body2" sx={{ color: 'error.main', textAlign: 'right' }}>
        {chequebook.readError}
      </Typography>
    );
  }
  // An added chequebook's total is all the chain says: only the node that wrote its cheques knows what is uncashed.
  if (totalOnly) return <ExactLine label="Total" value={chequebook.totalPlur} />;
  return (
    <Stack spacing={0.25}>
      <ExactLine label="Available" value={chequebook.availablePlur} />
      <ExactLine label="Total" value={chequebook.totalPlur} />
      <ExactLine label="Uncashed" value={chequebookUncashedPlur(chequebook)} />
    </Stack>
  );
}

/** A ticked chequebook's move, every digit of its amount, as `moveText` says it. */
function MoveLine({ move }: { move: ChequebookMove | null }) {
  return (
    <Typography variant="body2" sx={{ ...NUMBERS, ...(move === null ? { color: 'text.secondary' } : {}) }}>
      {moveText(move)}
    </Typography>
  );
}

/**
 * What the node's wallet holds after its chequebook's move, to three decimals with the exact amount on hover; or, when
 * it cannot pay for its deposit, what it lacks in red, rounded up; and no xDAI for the gas in red. Start Wizard, under
 * the tables, opens the funding wizard, which sends the node what it lacks for it.
 */
function WalletAfter({ ledger }: { ledger: ChequebookLedger | undefined }) {
  if (!ledger) return <Dash />;
  const { afterPlur, shortPlur, fundPlur, noGas } = ledger;
  let xbzz = <Dash />;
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
  } else if (afterPlur !== null) {
    xbzz = <BalanceLine value={afterPlur} kind="xbzz" />;
  }
  return (
    <Stack spacing={0.25} sx={{ alignItems: 'flex-end' }}>
      {xbzz}
      {noGas ? (
        <Typography variant="body2" noWrap sx={{ color: 'error.main' }}>
          No xDAI for gas
        </Typography>
      ) : null}
    </Stack>
  );
}

/**
 * Under an added chequebook, in place of a node's card: its label, its address, its comment when it has one, and its
 * pencil and trash buttons.
 */
function AddedCard({
  node,
  comment,
  onRemove,
  onEdit,
}: {
  node: AdminFundingNode;
  comment: string | null;
  onRemove: ((node: AdminFundingNode) => void) | null;
  onEdit: ((node: AdminFundingNode) => void) | null;
}) {
  return (
    <Stack direction="row" spacing={1} sx={{ alignItems: 'center', justifyContent: 'space-between', minWidth: 0 }}>
      <Stack spacing={0.25} sx={{ minWidth: 0 }}>
        <Typography variant="body2" noWrap>
          {node.label}
        </Typography>
        {node.chequebook?.address ? (
          <HexValue
            value={node.chequebook.address}
            label="Chequebook address"
            variant="caption"
            color="text.secondary"
          />
        ) : null}
        {comment ? (
          <Typography variant="caption" sx={{ color: 'text.secondary', overflowWrap: 'anywhere' }}>
            {comment}
          </Typography>
        ) : null}
      </Stack>
      <Stack direction="row" sx={{ flexShrink: 0 }}>
        {onEdit ? (
          <Tooltip title="Edit">
            <IconButton
              size="small"
              aria-label={`Edit the added chequebook ${node.label}`}
              onClick={() => onEdit(node)}
            >
              <EditIcon fontSize="small" />
            </IconButton>
          </Tooltip>
        ) : null}
        {onRemove ? (
          <Tooltip title="Remove from the list">
            <IconButton
              size="small"
              aria-label={`Remove the added chequebook ${node.label}`}
              onClick={() => onRemove(node)}
            >
              <DeleteIcon fontSize="small" />
            </IconButton>
          </Tooltip>
        ) : null}
      </Stack>
    </Stack>
  );
}

/** Who pays, in the wallet columns of a chequebook the brand wallet deposits into. */
function BrandWallet() {
  return (
    <Typography variant="body2" noWrap sx={{ color: 'text.secondary' }}>
      Brand wallet
    </Typography>
  );
}

function ChequebookRow({
  node,
  group,
  ticked,
  check,
  onTick,
  onRemoveAdded,
  onEditAdded,
}: {
  node: AdminFundingNode;
  group: ChequebookGroup;
  ticked: boolean;
  check: ChequebookCheck | null;
  onTick: (nodeId: string) => void;
  onRemoveAdded: ((node: AdminFundingNode) => void) | null;
  onEditAdded: ((node: AdminFundingNode) => void) | null;
}) {
  const why = whyNotMovable(node);
  const line = why === null && ticked ? check?.lineOf.get(node.nodeId) : undefined;
  const contract = byContract(node);
  const added = isAddedFundingId(node.nodeId);
  return (
    <TableRow selected={why === null && ticked}>
      <TableCell padding="checkbox">
        {why === null ? (
          <Checkbox
            checked={ticked}
            onChange={() => onTick(node.nodeId)}
            slotProps={{ input: { 'aria-label': `Bring the chequebook of ${node.label} to the target` } }}
          />
        ) : null}
      </TableCell>
      <TableCell>
        {added ? (
          <AddedCard
            node={node}
            comment={group.comments?.get(node.nodeId) ?? null}
            onRemove={onRemoveAdded}
            onEdit={onEditAdded}
          />
        ) : (
          <Stack spacing={0.25} sx={{ minWidth: 0 }}>
            <NodeCard node={node} group={group.nodes} />
            {contract ? (
              <Typography variant="caption" sx={{ color: 'text.secondary' }}>
                {CONTRACT_PAYER_TEXT}
              </Typography>
            ) : null}
          </Stack>
        )}
      </TableCell>
      <TableCell align="right">
        {node.chequebook ? <ChequebookLines chequebook={node.chequebook} totalOnly={added} /> : <Dash />}
      </TableCell>
      <TableCell align="right">
        {added ? (
          <BrandWallet />
        ) : (
          <Stack spacing={0.25} sx={{ alignItems: 'flex-end' }}>
            <BalanceLine value={node.xbzzPlur} kind="xbzz" />
            <BalanceLine value={node.xdaiWei} kind="xdai" />
          </Stack>
        )}
      </TableCell>
      {why === null ? (
        <>
          <TableCell align="right">{line ? <MoveLine move={line.move} /> : <Dash />}</TableCell>
          <TableCell align="right">
            {!line?.move ? (
              <Dash />
            ) : contract ? (
              <BrandWallet />
            ) : (
              <WalletAfter ledger={check?.ledgerOf.get(node.nodeId)} />
            )}
          </TableCell>
        </>
      ) : (
        <TableCell colSpan={2}>
          <Typography variant="body2" sx={{ color: 'text.secondary' }}>
            {why}
          </Typography>
        </TableCell>
      )}
    </TableRow>
  );
}

/**
 * One stage's chequebooks, a row each: the tick box, the node's card, the chequebook's available balance, total and
 * uncashed cheques, every digit of each, the node's wallet, then, once the row is ticked and a target typed, the move
 * that brings the chequebook to the target and the node's xBZZ after it. A chequebook that cannot be ticked says why
 * in place of those. The columns keep fixed widths, and no row changes its size when it is ticked or a target typed.
 * The stage's name has a tick box in front of it, in line with the rows' tick boxes, which ticks or clears every
 * chequebook of the stage that has one; a node two stages share is ticked by its id, so it shows ticked under both.
 *
 * A chequebook the brand wallet deposits into by contract, a gateway's or an added one, says the brand wallet in its
 * wallet columns, and a gateway's says so under its card as well. The added chequebooks' group lists each with its
 * label, its address and its comment, when it has one, in place of a node's card, and its total alone; with
 * `onRemoveAdded`, each has a trash button, and with `onEditAdded` a pencil. `footer` goes under the rows.
 */
export function ChequebookTable({
  group,
  ticked,
  check,
  onTick,
  onTicks,
  footer = null,
  onRemoveAdded = null,
  onEditAdded = null,
}: {
  group: ChequebookGroup;
  ticked: ReadonlySet<string>;
  check: ChequebookCheck | null;
  onTick: (nodeId: string) => void;
  /** Ticks every one of `nodeIds`, or clears them: what the stage's tick box asks for. */
  onTicks: (nodeIds: readonly string[], tick: boolean) => void;
  footer?: ReactNode;
  /** Asks for an added chequebook's removal from the list; left out, no row offers it. */
  onRemoveAdded?: ((node: AdminFundingNode) => void) | null;
  /** Asks to change an added chequebook's label or comment; left out, no row offers it. */
  onEditAdded?: ((node: AdminFundingNode) => void) | null;
}) {
  return (
    <Stack spacing={1}>
      <GroupTitle
        title={group.title}
        label={
          group.nodes.catalogue
            ? "Bring the catalogue node's chequebook to the target"
            : group.added
              ? 'Bring every added chequebook to the target'
              : `Bring every chequebook of ${group.title} to the target`
        }
        keys={movableChequebooks(group)}
        ticked={ticked}
        onTicks={onTicks}
      />
      {group.rows.length === 0 ? (
        <Typography variant="body2" sx={{ color: 'text.secondary' }}>
          {group.nodes.catalogue ? NO_CATALOGUE_CHEQUEBOOK : group.added ? NO_ADDED_CHEQUEBOOK : NO_CHEQUEBOOK_IN_STAGE}
        </Typography>
      ) : (
        <TableContainer component={Paper} variant="outlined">
          <Table
            size="small"
            aria-label={`Chequebooks of ${group.title}`}
            sx={{ tableLayout: 'fixed', minWidth: TABLE_MIN_WIDTH }}
          >
            <TableHead>
              <TableRow>
                <TableCell sx={{ ...HEADER, width: CHECKBOX_WIDTH }} />
                <TableCell sx={HEADER}>Node</TableCell>
                {COLUMNS.map((column) => (
                  <TableCell key={column.label} align="right" sx={{ ...HEADER, width: column.width }}>
                    {column.label}
                  </TableCell>
                ))}
              </TableRow>
            </TableHead>
            <TableBody>
              {group.rows.map((node, index) => (
                <ChequebookRow
                  key={`${index}:${node.nodeId}`}
                  node={node}
                  group={group}
                  ticked={ticked.has(node.nodeId)}
                  check={check}
                  onTick={onTick}
                  onRemoveAdded={onRemoveAdded}
                  onEditAdded={onEditAdded}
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
