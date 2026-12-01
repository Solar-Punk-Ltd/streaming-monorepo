import { useState, type ReactNode } from 'react';
import {
  Alert,
  Button,
  CircularProgress,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableRow,
  Typography,
} from '@mui/material';
import {
  XBZZ_DECIMALS,
  type FundingStampOperationKind,
  type FundingStampOperationsAnswer,
  type StampOperationItemRequest,
} from '@streaming-monorepo/web2-admin-common';

import * as api from '../../api';
import { errorMessage } from '../../errors';
import { formatTimeLeft, shortHex } from '../../format';
import { formatUnits } from './amounts';
import { batchCount, dayCount, type StampCheck } from './stamps';
import { monoFont } from '../../theme/createAdminTheme';

/** Said under the top-ups to confirm: who pays for what, and that the time they buy is at today's price. */
export const TOP_UP_NOTE =
  "Each node pays for its own batches from its wallet, in xBZZ, and the gas in xDAI. The time left after is at today's price.";

/** Said under the dilutions to confirm: what they cost, and that they cannot be undone. */
export const DILUTE_NOTE =
  'A dilution costs no xBZZ: each node pays only the gas, in xDAI. A batch cannot be made shallower again.';

/** Said in place of the list while the view is read again. */
export const READING_AGAIN = "Reading the batches and today's price of postage again…";

/** Said when the view could not be read again, with why: the confirm step then asks for nothing. */
export function readAgainFailed(error: string): string {
  return `The batches could not be read again, so nothing is asked for: ${error}`;
}

/** A stamp operation's confirm step, as the funding wizard draws it. */
export interface StampConfirm {
  title: string;
  /** What it asks for, batch by batch, what it comes to, the note under it, and a refusal. */
  content: ReactNode;
  /** The button that asks for it. */
  action: ReactNode;
  /** Whether it is being asked for: nothing closes it meanwhile. */
  busy: boolean;
}

/**
 * What a stamp operation asks for, batch by batch, with what each costs, and the button that asks for it. It lists
 * what it asks for, and what each costs, from the view read again alone: while the reading is on its way, or when it
 * failed, it lists and asks for nothing. A refusal is said in it, and `onFailed` lets the caller read the view again,
 * which finds a stamp bulk that went out even though its answer did not come back. It asks for no password: a stamp
 * operation pays from the nodes' own wallets and moves nothing out of the brand wallet.
 */
export function useStampConfirm(args: StampConfirmArgs<FundingStampOperationsAnswer>): StampConfirm {
  return useStampConfirmWith({ ...args, send: api.sendFundingStampOperations });
}

/** What a stamp operation's confirm step is drawn from; `onSent` takes what its request answered. */
export interface StampConfirmArgs<A> {
  operation: FundingStampOperationKind;
  check: StampCheck;
  /** Whether the view is being read again: `check` is worked out from the view as it was before. */
  reading: boolean;
  /** Why the view could not be read again, or null. */
  readError: string | null;
  onSent: (answer: A) => void;
  onFailed: () => void;
}

/**
 * {@link useStampConfirm}, which asks for the operation with `send`: a funding run asks for it through the run. While
 * `waiting`, another stamp operation holds it up, and its button is off.
 */
export function useStampConfirmWith<A>({
  operation,
  check,
  reading,
  readError,
  onSent,
  onFailed,
  send,
  waiting = false,
}: StampConfirmArgs<A> & {
  send: (items: StampOperationItemRequest[]) => Promise<A>;
  waiting?: boolean;
}): StampConfirm {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const topUp = operation === 'topup';
  /** Whether `check` comes from the view read again, so the confirm step lists it and may ask for it. */
  const fresh = !reading && readError === null;

  const confirm = async () => {
    if (!fresh || waiting) return;
    // The view can change while the confirm step is shown, so what the operation may ask for is checked again now.
    const items = check.lines.flatMap((line) => (line.request ? [line.request] : []));
    const problem = check.problems[0] ?? (items.length === check.lines.length ? null : 'Check the days first.');
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      onSent(await send(items));
    } catch (e: unknown) {
      setError(errorMessage(e, 'The stamp operations could not be sent.'));
      setBusy(false);
      onFailed();
    }
  };

  return {
    title: `${topUp ? 'Top up' : 'Dilute'} ${batchCount(check.lines.length)}?`,
    busy,
    content: (
      <Stack spacing={2}>
        {reading ? (
          <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center' }}>
            <CircularProgress size={16} aria-label="Reading the batches again" />
            <Typography variant="body2">{READING_AGAIN}</Typography>
          </Stack>
        ) : null}
        {!reading && readError !== null ? <Alert severity="error">{readAgainFailed(readError)}</Alert> : null}
        {fresh ? (
          <Table size="small" aria-label={topUp ? 'Top-ups to ask for' : 'Dilutions to ask for'}>
            <TableBody>
              {check.lines.map((line) => (
                <TableRow key={line.batch.batchId}>
                  <TableCell>
                    <Stack spacing={0.25}>
                      <Typography variant="body2">{line.node.label}</Typography>
                      <Typography
                        variant="caption"
                        title={line.batch.batchId}
                        sx={{ fontFamily: monoFont, color: 'text.secondary' }}
                      >
                        {shortHex(line.batch.batchId)}
                      </Typography>
                    </Stack>
                  </TableCell>
                  {topUp ? (
                    <>
                      <TableCell align="right">
                        {line.request?.kind === 'topup' ? dayCount(line.request.days) : '—'}
                      </TableCell>
                      <TableCell align="right">
                        {line.costPlur === null ? '—' : `${formatUnits(line.costPlur, XBZZ_DECIMALS)} xBZZ`}
                      </TableCell>
                    </>
                  ) : (
                    <>
                      <TableCell align="right">
                        Depth {line.batch.depth} to {line.newDepth}
                      </TableCell>
                      <TableCell align="right">{formatTimeLeft(line.ttlAfterSeconds)} left after</TableCell>
                    </>
                  )}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        ) : null}
        {fresh && topUp && check.totalCostPlur !== null ? (
          <Typography variant="body2">In all: {formatUnits(check.totalCostPlur, XBZZ_DECIMALS)} xBZZ.</Typography>
        ) : null}
        <Typography variant="caption" sx={{ color: 'text.secondary' }}>
          {topUp ? TOP_UP_NOTE : DILUTE_NOTE}
        </Typography>
        {error ? <Alert severity="error">{error}</Alert> : null}
      </Stack>
    ),
    action: (
      <Button
        variant="contained"
        disabled={busy || !fresh || waiting}
        startIcon={busy ? <CircularProgress size={16} /> : null}
        onClick={() => void confirm()}
      >
        {topUp ? 'Top up' : 'Dilute'}
      </Button>
    ),
  };
}
