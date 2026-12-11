import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import {
  Accordion,
  AccordionDetails,
  AccordionSummary,
  Alert,
  Box,
  Button,
  Checkbox,
  CircularProgress,
  DialogContent,
  DialogTitle,
  Divider,
  FormControlLabel,
  FormGroup,
  IconButton,
  Link,
  Paper,
  Popover,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TableSortLabel,
  TextField,
  Typography,
} from '@mui/material';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import FilterAltIcon from '@mui/icons-material/FilterAlt';
import FilterAltOutlinedIcon from '@mui/icons-material/FilterAltOutlined';
import {
  FUNDING_HISTORY_GROUP_NAMES,
  FUNDING_HISTORY_GROUPS,
  FUNDING_HISTORY_KIND_NAMES,
  FUNDING_HISTORY_RESULT_NAMES,
  FUNDING_HISTORY_RESULTS,
  FUNDING_HISTORY_SEARCH_MAX,
  NOTIFICATION_CHANNEL_NAMES,
  type FundingHistoryLine,
  type FundingHistoryOrder,
  type FundingHistoryQuery,
  type FundingHistoryResult,
  type FundingHistoryView,
} from '@streaming-monorepo/web2-admin-common';

import * as api from '../../api';
import { copyText } from '../../clipboard';
import { formatDateTime } from '../../dateUtil';
import { errorMessage } from '../../errors';
import { shortHex } from '../../format';
import { monoFont } from '../../theme/createAdminTheme';
import { CopyButton } from '../CopyButton';
import { ModalDialog } from '../ModalDialog';
import { useSnackbar } from '../Snackbar';
import { txUrl } from './balance';
import {
  clearHistoryFilter,
  HISTORY_JOB_NAMES,
  HISTORY_SETTINGS,
  historyAmountShort,
  historyAmountText,
  historyFilterOn,
  historyFrom,
  historyRangeProblem,
  historyTarget,
  historyTo,
  ITEM_STATE_NAMES,
  NO_HISTORY_FILTERS,
  PURCHASE_PURPOSE_NAMES,
  purchaseStateName,
  runOutcomeText,
  settingText,
  sortHistoryLines,
  toggledChoice,
  xbzzExact,
  type HistoryFilterColumn,
  type HistoryFilters,
  type HistorySortDirection,
  type HistorySortKey,
} from './history';

/** A label with its value beside it, the value the label's next sibling. */
function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Stack direction={{ xs: 'column', sm: 'row' }} spacing={{ xs: 0, sm: 2 }}>
      <Typography variant="body2" sx={{ color: 'text.secondary', minWidth: { sm: 180 } }}>
        {label}
      </Typography>
      <Typography component="div" variant="body2" sx={{ fontVariantNumeric: 'tabular-nums', overflowWrap: 'anywhere' }}>
        {children}
      </Typography>
    </Stack>
  );
}

/** An id read character by character, short, with the whole of it on hover. */
function Hex({ value }: { value: string }) {
  return (
    <Box component="span" title={value} sx={{ fontFamily: monoFont }}>
      {shortHex(value)}
    </Box>
  );
}

/**
 * A value that copies itself whole when it is clicked, and says so: an address, a hash or an id. It shows the value
 * short, or whole when asked to, and the whole of it on hover.
 */
function CopyOnClick({ value, label, whole = false }: { value: string; label: string; whole?: boolean }) {
  const snackbar = useSnackbar();
  const shown = whole ? value : shortHex(value);
  const copy = async () => {
    if ((await copyText(value)) === 'copied') snackbar.success(`${label} copied to your clipboard.`);
    else snackbar.error(`Could not copy the ${label.toLowerCase()}.`);
  };
  return (
    <Link
      component="button"
      type="button"
      underline="hover"
      title={`${value}\nClick to copy`}
      aria-label={`Copy ${label.toLowerCase()} ${shown}`}
      onClick={(event: MouseEvent) => {
        event.stopPropagation();
        void copy();
      }}
      sx={{
        color: 'inherit',
        fontFamily: monoFont,
        verticalAlign: 'baseline',
        textAlign: 'left',
        overflowWrap: 'anywhere',
      }}
    >
      {shown}
    </Link>
  );
}

/** Text kept on one line: a short value that reads worse broken, such as an amount, a result, or an id in short. */
const ONE_LINE = { whiteSpace: 'nowrap' } as const;

/**
 * A column name, on the table's own background while the lines scroll under it. Like the Date, the Action, the
 * Target's name and the Executing user, it wraps at its spaces when the table needs the room.
 */
const HEAD_CELL = { bgcolor: 'background.paper' } as const;

/**
 * The table itself: 8 px either side of a cell rather than 16, and 16 at the table's outer edges, so that its lines
 * keep each cell on one line on a screen 1280 px wide and wrap less on one 1024 px wide.
 */
const TABLE = {
  '& .MuiTableCell-root': { px: 1 },
  '& .MuiTableCell-root:first-of-type': { pl: 2 },
  '& .MuiTableCell-root:last-of-type': { pr: 2 },
} as const;

/**
 * The table's frame, in which the lines scroll under the column names: as tall as the screen leaves below the page's
 * heading and tabs, and 320 px at least, so the column names stay in view. The cells wrap, so the table fits the
 * frame's width on a screen 1024 px wide or wider; on a narrower one, such as a phone's, the frame scrolls it sideways
 * rather than cut it off.
 */
const TABLE_FRAME = {
  overflowX: 'auto',
  overflowY: 'auto',
  maxHeight: 'max(320px, calc(100dvh - 264px))',
} as const;

/**
 * What the Target column says of a line: the node, and under it the address the action was on, centred. A click on
 * the address copies it whole.
 */
function Target({ line }: { line: FundingHistoryLine }) {
  const target = historyTarget(line);
  if (target.name === null && target.address === null && target.note === null) return <>—</>;
  return (
    <Stack sx={{ alignItems: 'center' }}>
      {target.name ? <Typography variant="body2">{target.name}</Typography> : null}
      {target.address && target.addressLabel ? (
        <Typography variant="caption" sx={{ ...ONE_LINE, color: 'text.secondary' }}>
          (<CopyOnClick value={target.address} label={target.addressLabel} />)
        </Typography>
      ) : null}
      {target.note ? <Typography variant="caption">{target.note}</Typography> : null}
    </Stack>
  );
}

/** The colour each result is said in. */
const RESULT_COLORS: Readonly<Record<FundingHistoryResult, string | undefined>> = {
  pending: undefined,
  done: 'success.main',
  failed: 'error.main',
  unknown: 'warning.main',
};

/** The details of a settings save: each number before and after, the ones that changed marked. */
function SettingsDetail({
  detail,
}: {
  detail: Extract<FundingHistoryLine, { kind: 'auto_topup_settings' }>['detail'];
}) {
  const changed = HISTORY_SETTINGS.filter(({ key }) => detail.changed.includes(key)).map(({ label }) => label);
  return (
    <Stack spacing={1}>
      <Typography variant="body2">
        {changed.length > 0 ? `Changed: ${changed.join(', ')}.` : 'Nothing changed.'}
      </Typography>
      <Table size="small" aria-label="The numbers before and after">
        <TableHead>
          <TableRow>
            <TableCell>Number</TableCell>
            <TableCell>Before</TableCell>
            <TableCell>After</TableCell>
          </TableRow>
        </TableHead>
        <TableBody>
          {HISTORY_SETTINGS.map(({ key, label }) => (
            <TableRow key={key} selected={detail.changed.includes(key)}>
              <TableCell>{label}</TableCell>
              <TableCell>{settingText(detail.before, key)}</TableCell>
              <TableCell>{settingText(detail.after, key)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Stack>
  );
}

/** What opening a line shows beside the line itself, by its kind. */
function Detail({ line }: { line: FundingHistoryLine }) {
  switch (line.kind) {
    case 'wallet_send':
      return (
        <Stack spacing={0.5}>
          <Fact label="To">
            <CopyOnClick value={line.detail.toAddress} label="Wallet address" whole />
          </Fact>
          <Fact label="State">{ITEM_STATE_NAMES[line.detail.state]}</Fact>
          <Fact label="Block">{line.detail.blockNumber ?? '—'}</Fact>
          <Fact label="Part of send">
            <Hex value={line.detail.bulkId} />
          </Fact>
        </Stack>
      );
    case 'stamp_buy':
      return (
        <Stack spacing={0.5}>
          <Fact label="Bought as">{PURCHASE_PURPOSE_NAMES[line.detail.purpose]}</Fact>
          <Fact label="Depth">{line.detail.depth}</Fact>
          <Fact label="Days">{line.detail.days}</Fact>
          {line.detail.immutable === null ? null : (
            <Fact label="Immutable">{line.detail.immutable ? 'Yes' : 'No'}</Fact>
          )}
          <Fact label="Amount per chunk">{line.detail.amountPerChunkPlur} PLUR</Fact>
          {line.detail.replacesBatchId ? (
            <Fact label="In place of">
              <CopyOnClick value={line.detail.replacesBatchId} label="Batch id" />
            </Fact>
          ) : null}
          <Fact label="State">{purchaseStateName(line.detail.state)}</Fact>
          <Fact label="Steps">
            {line.detail.steps.length === 0 ? (
              '—'
            ) : (
              <Box component="ol" sx={{ m: 0, pl: 2.5 }} aria-label="Steps">
                {line.detail.steps.map((step) => (
                  <li key={`${step.at}:${step.text}`}>
                    {formatDateTime(step.at)}: {step.text}
                  </li>
                ))}
              </Box>
            )}
          </Fact>
        </Stack>
      );
    case 'stamp_topup':
      return (
        <Stack spacing={0.5}>
          <Fact label="Days added">{line.detail.days}</Fact>
          <Fact label="Depth">{line.detail.depth}</Fact>
          <Fact label="Amount per chunk">{line.detail.amountPerChunkPlur} PLUR</Fact>
          <Fact label="State">{ITEM_STATE_NAMES[line.detail.state]}</Fact>
          <Fact label="Part of operation">
            <Hex value={line.detail.bulkId} />
          </Fact>
        </Stack>
      );
    case 'stamp_dilute':
      return (
        <Stack spacing={0.5}>
          <Fact label="Depth">
            {line.detail.fromDepth} to {line.detail.toDepth}
          </Fact>
          <Fact label="State">{ITEM_STATE_NAMES[line.detail.state]}</Fact>
          <Fact label="Part of operation">
            <Hex value={line.detail.bulkId} />
          </Fact>
        </Stack>
      );
    case 'chequebook_deposit':
    case 'chequebook_withdraw':
      return (
        <Stack spacing={0.5}>
          <Fact label="Target balance">{xbzzExact(line.detail.targetPlur)}</Fact>
          <Fact label="Available then">{xbzzExact(line.detail.availablePlur)}</Fact>
          <Fact label="State">{ITEM_STATE_NAMES[line.detail.state]}</Fact>
          <Fact label="Part of operation">
            <Hex value={line.detail.bulkId} />
          </Fact>
        </Stack>
      );
    case 'contract_approve':
    case 'contract_topup':
    case 'contract_deposit':
      return (
        <Stack spacing={0.5}>
          <Fact label="Paid by">The brand wallet, by contract</Fact>
          <Fact label={line.kind === 'contract_deposit' ? 'Chequebook' : 'Contract'}>
            <CopyOnClick
              value={line.detail.toAddress}
              label={line.kind === 'contract_deposit' ? 'Chequebook address' : 'Contract address'}
              whole
            />
          </Fact>
          {line.detail.amountPerChunkPlur === null ? null : (
            <Fact label="Amount per chunk">{line.detail.amountPerChunkPlur} PLUR</Fact>
          )}
          <Fact label="State">{ITEM_STATE_NAMES[line.detail.state]}</Fact>
          <Fact label="Block">{line.detail.blockNumber ?? '—'}</Fact>
          <Fact label="Part of operation">
            <Hex value={line.detail.bulkId} />
          </Fact>
        </Stack>
      );
    case 'added_add':
    case 'added_remove':
      return (
        <Stack spacing={0.5}>
          <Fact label={line.detail.added === 'batch' ? 'Batch' : 'Chequebook'}>
            <CopyOnClick
              value={line.detail.id}
              label={line.detail.added === 'batch' ? 'Batch id' : 'Chequebook address'}
              whole
            />
          </Fact>
          <Fact label="On chain">Nothing changed</Fact>
        </Stack>
      );
    case 'added_label':
      return (
        <Stack spacing={0.5}>
          <Fact label={line.detail.added === 'batch' ? 'Batch' : 'Chequebook'}>
            <CopyOnClick
              value={line.detail.id}
              label={line.detail.added === 'batch' ? 'Batch id' : 'Chequebook address'}
              whole
            />
          </Fact>
          <Fact label="Label">
            {line.detail.previousLabel} → {line.detail.label}
          </Fact>
          <Fact label="On chain">Nothing changed</Fact>
        </Stack>
      );
    case 'added_comment':
      return (
        <Stack spacing={0.5}>
          <Fact label={line.detail.added === 'batch' ? 'Batch' : 'Chequebook'}>
            <CopyOnClick
              value={line.detail.id}
              label={line.detail.added === 'batch' ? 'Batch id' : 'Chequebook address'}
              whole
            />
          </Fact>
          <Fact label="Comment">{line.detail.comment ?? 'Cleared'}</Fact>
          <Fact label="On chain">Nothing changed</Fact>
        </Stack>
      );
    case 'auto_topup_settings':
      return <SettingsDetail detail={line.detail} />;
    case 'auto_topup_mark':
    case 'auto_topup_unmark':
      return (
        <Box component="ul" sx={{ m: 0, pl: 2.5 }} aria-label="Stamps">
          {line.detail.stamps.map((stamp) => (
            <li key={stamp.batchId}>
              <CopyOnClick value={stamp.batchId} label="Batch id" />
              {stamp.nodeId ? ` on ${stamp.nodeId}` : null}
            </li>
          ))}
        </Box>
      );
    case 'auto_topup_job':
      return (
        <Typography variant="body2">
          {HISTORY_JOB_NAMES[line.detail.job]} {line.detail.paused ? 'paused' : 'resumed'}.
        </Typography>
      );
    case 'auto_topup_run':
      return (
        <Stack spacing={0.5}>
          <Typography variant="body2">{runOutcomeText(line.detail.outcome)}</Typography>
          {line.detail.jobs.map((job) => (
            <Fact key={job.job} label={HISTORY_JOB_NAMES[job.job]}>
              {job.ok ? 'Went through' : 'Did not go through'}
            </Fact>
          ))}
        </Stack>
      );
    case 'notice':
      return (
        <Stack spacing={0.5}>
          <Fact label="Channel">{NOTIFICATION_CHANNEL_NAMES[line.detail.channel]}</Fact>
          <Fact label="Title">{line.detail.title}</Fact>
          <Fact label="Text">
            <Box component="span" sx={{ whiteSpace: 'pre-wrap' }}>
              {line.detail.text}
            </Box>
          </Fact>
          <Fact label="Raised">{formatDateTime(line.detail.raisedAt)}</Fact>
          <Fact label="Tries">
            {line.detail.attempts === 1
              ? `1, at ${formatDateTime(line.detail.firstAt)}`
              : `${line.detail.attempts}, the first at ${formatDateTime(line.detail.firstAt)}`}
          </Fact>
        </Stack>
      );
    case 'test_notice':
      return <Fact label="Channel">{NOTIFICATION_CHANNEL_NAMES[line.detail.channel]}</Fact>;
  }
}

/**
 * What a line holds for debugging: its id, its node's id, its moment in UTC, and the line whole as the API answered
 * it, to copy as JSON. It is open from the start for a line that failed or whose result is unknown.
 */
function DebugDetails({ line }: { line: FundingHistoryLine }) {
  const snackbar = useSnackbar();
  const json = JSON.stringify(line, null, 2);
  const copyJson = async () => {
    if ((await copyText(json)) === 'copied') snackbar.success('The line copied to your clipboard as JSON.');
    else snackbar.error('Could not copy the line.');
  };
  return (
    <Accordion
      defaultExpanded={line.result === 'failed' || line.result === 'unknown'}
      disableGutters
      variant="outlined"
      slotProps={{ transition: { unmountOnExit: true } }}
    >
      <AccordionSummary expandIcon={<ExpandMoreIcon />}>
        <Typography variant="subtitle2">For debugging</Typography>
      </AccordionSummary>
      <AccordionDetails>
        <Stack spacing={1}>
          <Stack spacing={0.5}>
            <Fact label="Line id">
              <CopyOnClick value={line.id} label="Line id" whole />
            </Fact>
            {line.node ? (
              <Fact label="Node id">
                <CopyOnClick value={line.node.id} label="Node id" whole />
              </Fact>
            ) : null}
            <Fact label="Moment, UTC">{line.at}</Fact>
          </Stack>
          <Typography variant="caption" sx={{ color: 'text.secondary' }}>
            The line as the API answered it:
          </Typography>
          <Box
            component="pre"
            sx={{
              m: 0,
              p: 1,
              maxHeight: 240,
              overflow: 'auto',
              fontFamily: monoFont,
              fontSize: '0.75rem',
              bgcolor: 'action.hover',
              borderRadius: 1,
              whiteSpace: 'pre-wrap',
              overflowWrap: 'anywhere',
            }}
          >
            {json}
          </Box>
          <Box>
            <Button size="small" startIcon={<ContentCopyIcon />} onClick={() => void copyJson()}>
              Copy as JSON
            </Button>
          </Box>
        </Stack>
      </AccordionDetails>
    </Accordion>
  );
}

/**
 * A word of a line that opens the line's details when it is clicked, or reached with Tab and pressed: the Action's
 * name and the Result's word. It keeps the colour it has in the table, with a hand cursor and an underline on hover.
 */
function OpensDetails({ text, color, onDetails }: { text: string; color: string | undefined; onDetails: () => void }) {
  return (
    <Link
      component="button"
      type="button"
      underline="hover"
      aria-haspopup="dialog"
      aria-label={`${text}: open the line's details`}
      onClick={onDetails}
      sx={{
        color: color ?? 'inherit',
        cursor: 'pointer',
        font: 'inherit',
        verticalAlign: 'baseline',
        textAlign: 'left',
      }}
    >
      {text}
    </Link>
  );
}

/** One action on one line. Its Action and its Result open all that is known of it. */
function Line({ line, onDetails }: { line: FundingHistoryLine; onDetails: () => void }) {
  return (
    <TableRow data-line={line.id}>
      <TableCell>{formatDateTime(line.at)}</TableCell>
      <TableCell>
        <OpensDetails text={FUNDING_HISTORY_KIND_NAMES[line.kind]} color={undefined} onDetails={onDetails} />
      </TableCell>
      <TableCell align="center">
        <Target line={line} />
      </TableCell>
      <TableCell
        align="right"
        title={line.amount ? historyAmountText(line.amount) : undefined}
        sx={{ ...ONE_LINE, fontVariantNumeric: 'tabular-nums' }}
      >
        {line.amount ? historyAmountShort(line.amount) : '—'}
      </TableCell>
      <TableCell>{line.actor.name}</TableCell>
      <TableCell sx={ONE_LINE}>
        <OpensDetails
          text={FUNDING_HISTORY_RESULT_NAMES[line.result]}
          color={RESULT_COLORS[line.result]}
          onDetails={onDetails}
        />
      </TableCell>
      <TableCell sx={ONE_LINE}>
        {line.txHash ? (
          <Link href={txUrl(line.txHash)} target="_blank" rel="noopener noreferrer" sx={{ fontFamily: monoFont }}>
            {shortHex(line.txHash)}
          </Link>
        ) : null}
      </TableCell>
    </TableRow>
  );
}

/**
 * A line's details, in a modal: what the table shows, in full, why it failed, what is known of its kind, and what
 * it holds for debugging. Its X at the top right closes it.
 */
function LineDetails({ line, onClose }: { line: FundingHistoryLine; onClose: () => void }) {
  const target = historyTarget(line);
  const noTarget = target.name === null && target.address === null && target.note === null;
  return (
    <ModalDialog open onClose={onClose} maxWidth="sm" fullWidth aria-labelledby="history-line-title">
      <DialogTitle id="history-line-title">{FUNDING_HISTORY_KIND_NAMES[line.kind]}</DialogTitle>
      <DialogContent>
        <Stack spacing={2}>
          <Stack spacing={0.5}>
            <Fact label="Date">{formatDateTime(line.at)}</Fact>
            <Fact label="Target">
              {noTarget ? (
                '—'
              ) : (
                <Stack component="span">
                  {target.name ? <span>{target.name}</span> : null}
                  {target.address && target.addressLabel ? (
                    <span>
                      <CopyOnClick value={target.address} label={target.addressLabel} whole />
                    </span>
                  ) : null}
                  {target.note ? <span>{target.note}</span> : null}
                </Stack>
              )}
            </Fact>
            <Fact label="Amount">{line.amount ? historyAmountText(line.amount) : '—'}</Fact>
            <Fact label="Executing user">{line.actor.name}</Fact>
            <Fact label="Result">{FUNDING_HISTORY_RESULT_NAMES[line.result]}</Fact>
            {line.reason ? <Fact label="Why it failed">{line.reason}</Fact> : null}
            <Fact label="Transaction">
              {line.txHash ? (
                <Stack component="span" direction="row" sx={{ alignItems: 'center' }}>
                  <Link
                    href={txUrl(line.txHash)}
                    target="_blank"
                    rel="noopener noreferrer"
                    sx={{ fontFamily: monoFont, overflowWrap: 'anywhere' }}
                  >
                    {line.txHash}
                  </Link>
                  <CopyButton value={line.txHash} label="Transaction hash" />
                </Stack>
              ) : (
                '—'
              )}
            </Fact>
          </Stack>
          <Divider />
          <Detail line={line} />
          <DebugDetails line={line} />
        </Stack>
      </DialogContent>
    </ModalDialog>
  );
}

/**
 * The table's columns: the key each sorts by and the filter its header opens, null where it has none. Tx, the
 * transaction, does not sort, and Amount does not filter.
 */
const COLUMNS: readonly {
  label: string;
  sort: HistorySortKey | null;
  filter: HistoryFilterColumn | null;
  align?: 'center' | 'right';
}[] = [
  { label: 'Date', sort: 'date', filter: 'date' },
  { label: 'Action', sort: 'action', filter: 'action' },
  { label: 'Target', sort: 'target', filter: 'target', align: 'center' },
  { label: 'Amount', sort: 'amount', filter: null, align: 'right' },
  { label: 'Executing user', sort: 'user', filter: 'user' },
  { label: 'Result', sort: 'result', filter: 'result' },
  { label: 'Tx', sort: null, filter: 'tx' },
];

/** The name of the column each filter is in. */
const FILTER_COLUMN_NAMES: Readonly<Record<HistoryFilterColumn, string>> = {
  date: 'Date',
  action: 'Action',
  target: 'Target',
  user: 'Executing user',
  result: 'Result',
  tx: 'Tx',
};

type Sort = { key: HistorySortKey; direction: HistorySortDirection };

/** The icon in front of a column's name that opens its filter, filled in the primary colour while the filter is on. */
function FilterButton({
  column,
  on,
  onOpen,
}: {
  column: HistoryFilterColumn;
  on: boolean;
  onOpen: (column: HistoryFilterColumn, anchor: HTMLElement) => void;
}) {
  const name = `Filter by ${FILTER_COLUMN_NAMES[column]}${on ? ' (on)' : ''}`;
  return (
    <IconButton
      size="small"
      color={on ? 'primary' : 'default'}
      aria-label={name}
      aria-haspopup="dialog"
      title={name}
      onClick={(event) => onOpen(column, event.currentTarget)}
      sx={{ p: 0.25 }}
    >
      {on ? <FilterAltIcon fontSize="inherit" /> : <FilterAltOutlinedIcon fontSize="inherit" />}
    </IconButton>
  );
}

/**
 * A column's header: the icon of its filter, then its name, which sorts the table by it and shows the way it sorts
 * while it does. The header is named by the column alone.
 */
function HeaderCell({
  column,
  sort,
  onSort,
  filterOn,
  onFilter,
}: {
  column: (typeof COLUMNS)[number];
  sort: Sort;
  onSort: (key: HistorySortKey) => void;
  filterOn: boolean;
  onFilter: (column: HistoryFilterColumn, anchor: HTMLElement) => void;
}) {
  const sortKey = column.sort;
  const active = sortKey !== null && sort.key === sortKey;
  return (
    <TableCell
      align={column.align}
      aria-label={column.label}
      sortDirection={active ? sort.direction : false}
      sx={HEAD_CELL}
    >
      <Box sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.25 }}>
        {column.filter ? <FilterButton column={column.filter} on={filterOn} onOpen={onFilter} /> : null}
        {sortKey ? (
          <TableSortLabel active={active} direction={active ? sort.direction : 'asc'} onClick={() => onSort(sortKey)}>
            {column.label}
          </TableSortLabel>
        ) : (
          column.label
        )}
      </Box>
    </TableCell>
  );
}

/**
 * A column's filter, popped up from the icon in its header: the From and To days for Date, the groups for Action and
 * the results for Result as boxes to tick, and a text for Target, Executing user and Tx. Each change reads the
 * history again; Clear empties this column's filter alone.
 */
function FilterPopover({
  column,
  anchor,
  filters,
  rangeProblem,
  onChange,
  onClose,
}: {
  column: HistoryFilterColumn;
  anchor: HTMLElement;
  filters: HistoryFilters;
  rangeProblem: string | null;
  onChange: (filters: HistoryFilters) => void;
  onClose: () => void;
}) {
  const titleId = `history-filter-${column}`;
  const text = (key: 'target' | 'user' | 'tx', help: string) => (
    <TextField
      autoFocus
      size="small"
      label={`${FILTER_COLUMN_NAMES[key]} contains`}
      value={filters[key]}
      onChange={(event) => onChange({ ...filters, [key]: event.target.value })}
      helperText={help}
      slotProps={{ htmlInput: { maxLength: FUNDING_HISTORY_SEARCH_MAX, spellCheck: false } }}
    />
  );

  let body: ReactNode;
  switch (column) {
    case 'date':
      body = (
        <Stack spacing={2} sx={{ pt: 1 }}>
          <TextField
            type="date"
            size="small"
            label="From"
            value={filters.fromDay}
            onChange={(event) => onChange({ ...filters, fromDay: event.target.value })}
            slotProps={{ inputLabel: { shrink: true } }}
          />
          <TextField
            type="date"
            size="small"
            label="To"
            value={filters.toDay}
            onChange={(event) => onChange({ ...filters, toDay: event.target.value })}
            error={rangeProblem !== null}
            helperText={rangeProblem ?? undefined}
            slotProps={{ inputLabel: { shrink: true } }}
          />
        </Stack>
      );
      break;
    case 'action':
      body = (
        <FormGroup>
          {FUNDING_HISTORY_GROUPS.map((group) => (
            <FormControlLabel
              key={group}
              label={FUNDING_HISTORY_GROUP_NAMES[group]}
              control={
                <Checkbox
                  size="small"
                  checked={filters.groups.includes(group)}
                  onChange={() =>
                    onChange({ ...filters, groups: toggledChoice(filters.groups, group, FUNDING_HISTORY_GROUPS) })
                  }
                />
              }
            />
          ))}
        </FormGroup>
      );
      break;
    case 'result':
      body = (
        <FormGroup>
          {FUNDING_HISTORY_RESULTS.map((result) => (
            <FormControlLabel
              key={result}
              label={FUNDING_HISTORY_RESULT_NAMES[result]}
              control={
                <Checkbox
                  size="small"
                  checked={filters.results.includes(result)}
                  onChange={() =>
                    onChange({ ...filters, results: toggledChoice(filters.results, result, FUNDING_HISTORY_RESULTS) })
                  }
                />
              }
            />
          ))}
        </FormGroup>
      );
      break;
    case 'target':
      body = text('target', "A node's name or id, a batch id, or a wallet address.");
      break;
    case 'user':
      body = text('user', 'A username, or Auto top-up.');
      break;
    case 'tx':
      body = text('tx', 'Any part of the transaction hash.');
      break;
  }

  return (
    <Popover
      open
      anchorEl={anchor}
      onClose={onClose}
      anchorOrigin={{ vertical: 'bottom', horizontal: 'left' }}
      slotProps={{
        paper: {
          role: 'dialog',
          'aria-labelledby': titleId,
          sx: { p: 2, width: 300, maxWidth: 'calc(100vw - 32px)' },
        },
      }}
    >
      <Stack spacing={1}>
        <Typography id={titleId} variant="subtitle2">
          {`Filter by ${FILTER_COLUMN_NAMES[column]}`}
        </Typography>
        {body}
        <Box sx={{ display: 'flex', justifyContent: 'flex-end' }}>
          <Button
            size="small"
            disabled={!historyFilterOn(filters, column)}
            onClick={() => onChange(clearHistoryFilter(filters, column))}
          >
            Clear
          </Button>
        </Box>
      </Stack>
    </Popover>
  );
}

/** A row of the table that says something of the lines rather than showing one. */
function StatusRow({ children }: { children: ReactNode }) {
  return (
    <TableRow>
      <TableCell colSpan={COLUMNS.length} sx={{ color: 'text.secondary' }}>
        {children}
      </TableCell>
    </TableRow>
  );
}

/** How long a text filter waits after the last key before the history is read again. */
const SEARCH_SETTLE_MS = 1_000;

/** A value once it has stayed the same for `wait` milliseconds: what a text filter asks for while it is typed in. */
function useSettled<T>(value: T, wait: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), wait);
    return () => clearTimeout(timer);
  }, [value, wait]);
  return settled;
}

/**
 * The Funding page's History tab (`docs/architecture/funding-history.md`): every funding action taken through the
 * admin, a page at a time, from `GET /api/funding/history`.
 *
 * - **Filters** open from the icon in front of a column's name: Date's From and To, Action's groups and Result's
 *   results to tick, and a text Target, Executing user and Tx hold. Amount has none. A change reads the first
 *   page again, a text once its typing stops; the server filters, so every page holds only matching lines.
 * - **Pages** follow on as the end of the list scrolls into view, read with the last page's `nextCursor`.
 * - **Sorting**: each column but Tx sorts by its name. Date reads the lines again in its order, the newest
 *   first as the tab opens or the oldest first, and another column sorts the lines read so far, which the tab says
 *   while more are left.
 * - **Details**: a line's Action or its Result, clicked, opens all that is known of the line in a modal.
 * - **Width**: the cells wrap, so the table fits its frame on a screen 1024 px wide or wider, with no sideways scroll.
 *
 * The range is of whole days in the browser's own time zone: From is the start of its day, and To the end of its day,
 * which the query takes as the start of the day after it.
 */
export function HistoryTab() {
  const [filters, setFilters] = useState<HistoryFilters>(NO_HISTORY_FILTERS);
  const [order, setOrder] = useState<FundingHistoryOrder>('newest');
  const [page, setPage] = useState<FundingHistoryView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [reads, setReads] = useState(0);
  const [sort, setSort] = useState<Sort>({ key: 'date', direction: 'desc' });
  const [detailOf, setDetailOf] = useState<FundingHistoryLine | null>(null);
  const [filtering, setFiltering] = useState<{ column: HistoryFilterColumn; anchor: HTMLElement } | null>(null);
  // Which read the page on screen comes from, so a page after it that lands once the filters changed is dropped.
  const generation = useRef(0);
  // Whether the page after the last one is being read, so the end coming into view twice reads it once.
  const reading = useRef(false);
  // The end of the list: once it is in view, the page after the last one is read.
  const end = useRef<HTMLDivElement | null>(null);
  // The table's frame, in which the lines scroll: the end is watched coming into view in it.
  const frame = useRef<HTMLDivElement | null>(null);

  const target = useSettled(filters.target.trim(), SEARCH_SETTLE_MS);
  const user = useSettled(filters.user.trim(), SEARCH_SETTLE_MS);
  const tx = useSettled(filters.tx.trim(), SEARCH_SETTLE_MS);
  const { groups, results, fromDay, toDay } = filters;
  const rangeProblem = historyRangeProblem(fromDay, toDay);
  const query = useMemo<FundingHistoryQuery>(
    () => ({ groups, results, from: historyFrom(fromDay), to: historyTo(toDay), target, user, tx, order }),
    [groups, results, fromDay, toDay, target, user, tx, order],
  );

  useEffect(() => {
    const current = ++generation.current;
    reading.current = false;
    setPage(null);
    setError(null);
    setMoreError(null);
    setLoadingMore(false);
    setDetailOf(null);
    if (rangeProblem) return;
    api
      .fetchFundingHistory(query)
      .then((view) => {
        if (current === generation.current) setPage(view);
      })
      .catch((e: unknown) => {
        if (current === generation.current) setError(errorMessage(e, 'The history could not be read.'));
      });
  }, [query, rangeProblem, reads]);

  const nextCursor = page?.nextCursor ?? null;

  const readMore = useCallback(async () => {
    if (nextCursor === null || reading.current) return;
    const current = generation.current;
    reading.current = true;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const next = await api.fetchFundingHistory({ ...query, cursor: nextCursor });
      if (current !== generation.current) return;
      setPage((shown) => (shown ? { lines: [...shown.lines, ...next.lines], nextCursor: next.nextCursor } : shown));
    } catch (e) {
      if (current === generation.current) setMoreError(errorMessage(e, 'The next lines could not be read.'));
    } finally {
      if (current === generation.current) {
        reading.current = false;
        setLoadingMore(false);
      }
    }
  }, [query, nextCursor]);

  // The end of the list coming into view in the table's frame, or within 400 px of the frame's bottom, reads the page
  // after the last one. The end is watched again after each page, so an end still in view, as in a frame the lines do
  // not fill, reads on; nothing watches it while a page is read, after a page that could not be read, or once the last
  // page is in.
  useEffect(() => {
    const at = end.current;
    if (at === null || nextCursor === null || loadingMore || moreError !== null) return;
    if (typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) void readMore();
      },
      { root: frame.current, rootMargin: '0px 0px 400px 0px' },
    );
    observer.observe(at);
    return () => observer.disconnect();
  }, [nextCursor, loadingMore, moreError, readMore]);

  /** A header pressed: Date reads the lines again in the other order, and another column sorts the lines read. */
  const sortBy = (key: HistorySortKey) => {
    if (key === 'date') {
      const direction: HistorySortDirection =
        sort.key !== 'date' ? (order === 'newest' ? 'desc' : 'asc') : sort.direction === 'desc' ? 'asc' : 'desc';
      setSort({ key, direction });
      setOrder(direction === 'desc' ? 'newest' : 'oldest');
      return;
    }
    setSort((current) =>
      current.key === key
        ? { key, direction: current.direction === 'asc' ? 'desc' : 'asc' }
        : { key, direction: 'asc' },
    );
  };

  const openFilter = (column: HistoryFilterColumn, anchor: HTMLElement) => setFiltering({ column, anchor });

  const lines = useMemo(() => (page ? sortHistoryLines(page.lines, sort.key, sort.direction) : []), [page, sort]);
  const shown = page !== null && page.lines.length > 0;

  return (
    <Stack spacing={2}>
      {error ? (
        <Alert
          severity="error"
          action={
            <Button color="inherit" size="small" onClick={() => setReads((count) => count + 1)}>
              Retry
            </Button>
          }
        >
          {error}
        </Alert>
      ) : null}

      {shown && sort.key !== 'date' && nextCursor !== null ? (
        <Typography variant="caption" sx={{ color: 'text.secondary' }}>
          {`Sorted among the ${page.lines.length} lines read so far. Scrolling down reads more.`}
        </Typography>
      ) : null}

      <TableContainer component={Paper} variant="outlined" ref={frame} sx={TABLE_FRAME}>
        <Table size="small" stickyHeader aria-label="Funding history" sx={TABLE}>
          <TableHead>
            <TableRow>
              {COLUMNS.map((column) => (
                <HeaderCell
                  key={column.label}
                  column={column}
                  sort={sort}
                  onSort={sortBy}
                  filterOn={column.filter !== null && historyFilterOn(filters, column.filter)}
                  onFilter={openFilter}
                />
              ))}
            </TableRow>
          </TableHead>
          <TableBody>
            {lines.map((line) => (
              <Line key={line.id} line={line} onDetails={() => setDetailOf(line)} />
            ))}
            {rangeProblem ? <StatusRow>{rangeProblem}</StatusRow> : null}
            {!error && !rangeProblem && page === null ? (
              <StatusRow>
                <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                  <CircularProgress size={18} />
                  <span>Reading the history…</span>
                </Stack>
              </StatusRow>
            ) : null}
            {page !== null && page.lines.length === 0 ? <StatusRow>No action matches.</StatusRow> : null}
          </TableBody>
        </Table>
        {shown ? <Box ref={end} aria-hidden sx={{ height: '1px' }} /> : null}
      </TableContainer>

      {loadingMore ? (
        <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
          <CircularProgress size={18} />
          <Typography variant="body2">Reading more lines…</Typography>
        </Stack>
      ) : null}
      {moreError ? (
        <Alert
          severity="error"
          action={
            <Button color="inherit" size="small" onClick={() => void readMore()}>
              Retry
            </Button>
          }
        >
          {moreError}
        </Alert>
      ) : null}
      {shown && nextCursor === null ? (
        <Typography variant="caption" sx={{ color: 'text.secondary' }}>
          No more lines.
        </Typography>
      ) : null}

      {filtering ? (
        <FilterPopover
          column={filtering.column}
          anchor={filtering.anchor}
          filters={filters}
          rangeProblem={rangeProblem}
          onChange={setFilters}
          onClose={() => setFiltering(null)}
        />
      ) : null}
      {detailOf ? <LineDetails line={detailOf} onClose={() => setDetailOf(null)} /> : null}
    </Stack>
  );
}
