import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Alert,
  Box,
  Button,
  CircularProgress,
  DialogContent,
  DialogTitle,
  Divider,
  Link,
  Paper,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TableSortLabel,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from '@mui/material';
import {
  FUNDING_HISTORY_GROUP_NAMES,
  FUNDING_HISTORY_GROUPS,
  FUNDING_HISTORY_KIND_NAMES,
  FUNDING_HISTORY_RESULT_NAMES,
  FUNDING_HISTORY_RESULTS,
  NOTIFICATION_CHANNEL_NAMES,
  type FundingHistoryGroup,
  type FundingHistoryLine,
  type FundingHistoryOrder,
  type FundingHistoryQuery,
  type FundingHistoryResult,
  type FundingHistoryView,
} from '@streaming-monorepo/web2-admin-common';

import * as api from '../../api';
import { formatDateTime } from '../../dateUtil';
import { errorMessage } from '../../errors';
import { shortHex } from '../../format';
import { monoFont } from '../../theme/createAdminTheme';
import { ModalDialog } from '../ModalDialog';
import { txUrl } from './balance';
import {
  HISTORY_JOB_NAMES,
  HISTORY_SETTINGS,
  historyAmountShort,
  historyAmountText,
  historyFrom,
  historyRangeProblem,
  historyTarget,
  historyTo,
  ITEM_STATE_NAMES,
  PURCHASE_PURPOSE_NAMES,
  purchaseStateName,
  runOutcomeText,
  settingText,
  sortHistoryLines,
  xbzzExact,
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

/** Text kept on one line, so a narrow screen scrolls the table rather than breaking its cells. */
const ONE_LINE = { whiteSpace: 'nowrap' } as const;

/** What the Target column says of a line: the node, and under it the address the action was on, centred. */
function Target({ line }: { line: FundingHistoryLine }) {
  const target = historyTarget(line);
  if (target.name === null && target.address === null && target.note === null) return <>—</>;
  return (
    <Stack sx={{ alignItems: 'center' }}>
      {target.name ? (
        <Typography variant="body2" sx={ONE_LINE}>
          {target.name}
        </Typography>
      ) : null}
      {target.address ? (
        <Typography
          variant="caption"
          title={target.address}
          sx={{ ...ONE_LINE, fontFamily: monoFont, color: 'text.secondary' }}
        >
          ({shortHex(target.address)})
        </Typography>
      ) : null}
      {target.note ? (
        <Typography variant="caption" sx={ONE_LINE}>
          {target.note}
        </Typography>
      ) : null}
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
            <Box component="span" sx={{ fontFamily: monoFont }}>
              {line.detail.toAddress}
            </Box>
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
              <Hex value={line.detail.replacesBatchId} />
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
    case 'auto_topup_settings':
      return <SettingsDetail detail={line.detail} />;
    case 'auto_topup_mark':
    case 'auto_topup_unmark':
      return (
        <Box component="ul" sx={{ m: 0, pl: 2.5 }} aria-label="Stamps">
          {line.detail.stamps.map((stamp) => (
            <li key={stamp.batchId}>
              <Hex value={stamp.batchId} />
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

/** One action on one line, and Details, which opens all that is known of it. */
function Line({ line, onDetails }: { line: FundingHistoryLine; onDetails: () => void }) {
  return (
    <TableRow data-line={line.id}>
      <TableCell sx={ONE_LINE}>{formatDateTime(line.at)}</TableCell>
      <TableCell sx={ONE_LINE}>{FUNDING_HISTORY_KIND_NAMES[line.kind]}</TableCell>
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
      <TableCell sx={ONE_LINE}>{line.actor.name}</TableCell>
      <TableCell sx={{ ...ONE_LINE, color: RESULT_COLORS[line.result] }}>
        {FUNDING_HISTORY_RESULT_NAMES[line.result]}
      </TableCell>
      <TableCell sx={ONE_LINE}>
        {line.txHash ? (
          <Link href={txUrl(line.txHash)} target="_blank" rel="noopener noreferrer" sx={{ fontFamily: monoFont }}>
            {shortHex(line.txHash)}
          </Link>
        ) : null}
      </TableCell>
      <TableCell align="right" sx={ONE_LINE}>
        <Button size="small" onClick={onDetails} aria-haspopup="dialog">
          Details
        </Button>
      </TableCell>
    </TableRow>
  );
}

/**
 * A line's details, in a modal: what the table shows, in full, why it failed, and what is known of its kind. Its X at
 * the top right closes it.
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
                  {target.address ? (
                    <Box component="span" sx={{ fontFamily: monoFont }}>
                      {target.address}
                    </Box>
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
                <Link href={txUrl(line.txHash)} target="_blank" rel="noopener noreferrer" sx={{ fontFamily: monoFont }}>
                  {line.txHash}
                </Link>
              ) : (
                '—'
              )}
            </Fact>
          </Stack>
          <Divider />
          <Detail line={line} />
        </Stack>
      </DialogContent>
    </ModalDialog>
  );
}

/** The table's columns: the key each sorts by, or null for one that does not sort. */
const COLUMNS: readonly { key: HistorySortKey | null; label: string; align?: 'center' | 'right' }[] = [
  { key: 'date', label: 'Date' },
  { key: 'action', label: 'Action' },
  { key: 'target', label: 'Target', align: 'center' },
  { key: 'amount', label: 'Amount', align: 'right' },
  { key: 'user', label: 'Executing user' },
  { key: 'result', label: 'Result' },
  { key: null, label: 'Transaction' },
];

/** A column's header that sorts the table by it, and shows the way it sorts while it does. */
function SortHeader({
  sortKey,
  label,
  align,
  sort,
  onSort,
}: {
  sortKey: HistorySortKey;
  label: string;
  align?: 'center' | 'right';
  sort: { key: HistorySortKey; direction: HistorySortDirection };
  onSort: (key: HistorySortKey) => void;
}) {
  const active = sort.key === sortKey;
  return (
    <TableCell align={align} sx={ONE_LINE} sortDirection={active ? sort.direction : false}>
      <TableSortLabel active={active} direction={active ? sort.direction : 'asc'} onClick={() => onSort(sortKey)}>
        {label}
      </TableSortLabel>
    </TableCell>
  );
}

/**
 * The Funding page's History tab (`docs/architecture/funding-history.md`): every funding action taken through the
 * admin, a page at a time, from `GET /api/funding/history`. The filters, the action groups, the results and a range
 * of days, read the first page again when they change, and Show more reads the page after the last one shown with its
 * `nextCursor`. Each column but Transaction sorts by its header: Date reads the lines again in its order, the newest
 * first as the tab opens or the oldest first, and another column sorts the lines read, which the tab says while more
 * are left. Details opens all that is known of a line in a modal.
 *
 * The range is of whole days in the browser's own time zone: From is the start of its day, and To the end of its day,
 * which the query takes as the start of the day after it.
 */
export function HistoryTab() {
  const [groups, setGroups] = useState<FundingHistoryGroup[]>([]);
  const [results, setResults] = useState<FundingHistoryResult[]>([]);
  const [fromDay, setFromDay] = useState('');
  const [toDay, setToDay] = useState('');
  const [order, setOrder] = useState<FundingHistoryOrder>('newest');
  const [page, setPage] = useState<FundingHistoryView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [reads, setReads] = useState(0);
  const [sort, setSort] = useState<{ key: HistorySortKey; direction: HistorySortDirection }>({
    key: 'date',
    direction: 'desc',
  });
  const [detailOf, setDetailOf] = useState<FundingHistoryLine | null>(null);
  // Which read the page on screen comes from, so a page after it that lands once the filters changed is dropped.
  const generation = useRef(0);

  const rangeProblem = historyRangeProblem(fromDay, toDay);
  const query = useMemo<FundingHistoryQuery>(
    () => ({ groups, results, from: historyFrom(fromDay), to: historyTo(toDay), order }),
    [groups, results, fromDay, toDay, order],
  );

  useEffect(() => {
    const current = ++generation.current;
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

  const showMore = async () => {
    if (!page?.nextCursor) return;
    const current = generation.current;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const next = await api.fetchFundingHistory({ ...query, cursor: page.nextCursor });
      if (current !== generation.current) return;
      setPage((shown) => (shown ? { lines: [...shown.lines, ...next.lines], nextCursor: next.nextCursor } : shown));
    } catch (e) {
      if (current === generation.current) setMoreError(errorMessage(e, 'The next page could not be read.'));
    } finally {
      if (current === generation.current) setLoadingMore(false);
    }
  };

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

  const lines = useMemo(() => (page ? sortHistoryLines(page.lines, sort.key, sort.direction) : []), [page, sort]);

  return (
    <Stack spacing={2}>
      <Paper variant="outlined" sx={{ p: 2 }}>
        <Stack spacing={1.5}>
          <Stack spacing={0.5}>
            <Typography variant="subtitle2" id="history-action">
              Action
            </Typography>
            <ToggleButtonGroup
              size="small"
              value={groups}
              onChange={(_event, next: FundingHistoryGroup[]) => setGroups(next)}
              aria-labelledby="history-action"
              sx={{ flexWrap: 'wrap' }}
            >
              {FUNDING_HISTORY_GROUPS.map((group) => (
                <ToggleButton key={group} value={group}>
                  {FUNDING_HISTORY_GROUP_NAMES[group]}
                </ToggleButton>
              ))}
            </ToggleButtonGroup>
          </Stack>
          <Stack spacing={0.5}>
            <Typography variant="subtitle2" id="history-result">
              Result
            </Typography>
            <ToggleButtonGroup
              size="small"
              value={results}
              onChange={(_event, next: FundingHistoryResult[]) => setResults(next)}
              aria-labelledby="history-result"
              sx={{ flexWrap: 'wrap' }}
            >
              {FUNDING_HISTORY_RESULTS.map((result) => (
                <ToggleButton key={result} value={result}>
                  {FUNDING_HISTORY_RESULT_NAMES[result]}
                </ToggleButton>
              ))}
            </ToggleButtonGroup>
          </Stack>
          <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2} useFlexGap sx={{ alignItems: { sm: 'center' } }}>
            <TextField
              type="date"
              size="small"
              label="From"
              value={fromDay}
              onChange={(event) => setFromDay(event.target.value)}
              slotProps={{ inputLabel: { shrink: true } }}
            />
            <TextField
              type="date"
              size="small"
              label="To"
              value={toDay}
              onChange={(event) => setToDay(event.target.value)}
              error={rangeProblem !== null}
              helperText={rangeProblem ?? undefined}
              slotProps={{ inputLabel: { shrink: true } }}
            />
          </Stack>
        </Stack>
      </Paper>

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

      {!error && !rangeProblem && page === null ? (
        <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
          <CircularProgress size={18} />
          <Typography variant="body2">Reading the history…</Typography>
        </Stack>
      ) : null}

      {page !== null && page.lines.length === 0 ? (
        <Typography variant="body2" sx={{ color: 'text.secondary' }}>
          No action matches.
        </Typography>
      ) : null}

      {page !== null && page.lines.length > 0 ? (
        <TableContainer component={Paper} variant="outlined" sx={{ overflowX: 'auto' }}>
          <Table size="small" aria-label="Funding history">
            <TableHead>
              <TableRow>
                {COLUMNS.map((column) =>
                  column.key === null ? (
                    <TableCell key={column.label} sx={ONE_LINE}>
                      {column.label}
                    </TableCell>
                  ) : (
                    <SortHeader
                      key={column.key}
                      sortKey={column.key}
                      label={column.label}
                      sort={sort}
                      onSort={sortBy}
                      {...(column.align ? { align: column.align } : {})}
                    />
                  ),
                )}
                <TableCell />
              </TableRow>
            </TableHead>
            <TableBody>
              {lines.map((line) => (
                <Line key={line.id} line={line} onDetails={() => setDetailOf(line)} />
              ))}
            </TableBody>
          </Table>
        </TableContainer>
      ) : null}

      {page !== null && sort.key !== 'date' && page.nextCursor ? (
        <Typography variant="caption" sx={{ color: 'text.secondary' }}>
          {`Sorted among the ${page.lines.length} lines read. Show more reads further lines.`}
        </Typography>
      ) : null}

      {moreError ? <Alert severity="error">{moreError}</Alert> : null}
      {page?.nextCursor ? (
        <Box>
          <Button variant="outlined" onClick={() => void showMore()} disabled={loadingMore}>
            {loadingMore ? 'Reading…' : 'Show more'}
          </Button>
        </Box>
      ) : null}

      {detailOf ? <LineDetails line={detailOf} onClose={() => setDetailOf(null)} /> : null}
    </Stack>
  );
}
