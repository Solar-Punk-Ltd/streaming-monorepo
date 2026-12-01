import type { ReactNode } from 'react';
import { Alert, Button, DialogActions, DialogContent, DialogTitle, Stack, TextField, Typography } from '@mui/material';
import {
  XBZZ_DECIMALS,
  XDAI_DECIMALS,
  walletShortfallPlur,
  type StampBuyWallet,
} from '@streaming-monorepo/web2-admin-common';

import { ModalDialog } from '../ModalDialog';
import { formatShort } from './amounts';
import { fundWithMargin, type FundNeed } from './balance';
import { DaysPicker, readDaysFrom } from './DaysPicker';
import { DepthRows, type DepthRow } from './DepthRows';
import { dayCount } from './stamps';

/** Why the days typed cannot be priced. */
export function buyDaysProblem(least: number): string {
  return `The days are a whole number, ${least} or more.`;
}

/** Said under the days: the least a new stamp lasts, then `end`, which says what the days buy. */
export function buyDaysCaption(least: number, end: string): string {
  return `At least ${dayCount(least)}. ${end}`;
}

/** What the paying node's wallet holds, in a sentence, or that it could not be read. */
export function buyWalletLine(walletOf: string, xbzzPlur: string | null, xdaiWei: string | null): string {
  if (xbzzPlur === null || xdaiWei === null) {
    return `${walletOf} could not be read. The manager checks it again before buying.`;
  }
  const xbzz = formatShort(xbzzPlur, XBZZ_DECIMALS);
  const xdai = formatShort(xdaiWei, XDAI_DECIMALS);
  return `${walletOf} holds ${xbzz} xBZZ and ${xdai} xDAI.`;
}

/** The node that pays for the stamp, from its own wallet. */
export interface StampBuyPayer {
  /** Its node id, which Fund it and the funding wizard fund, or null when it is not known. */
  nodeId: string | null;
  /** Its wallet as a sentence starts with it: "The wallet of rung-720p", "The catalogue node's wallet". */
  walletOf: string;
  xbzzPlur: string | null;
  xdaiWei: string | null;
}

/** The days field's settings: the least it takes, the slider's name, and the caption's last sentence. */
export interface StampBuyDays {
  text: string;
  onText: (text: string) => void;
  least: number;
  sliderLabel: string;
  captionEnd: string;
}

/** The manager's recommendation, in a line, with "Use it" to go back to it once changed. */
export interface StampBuyRecommendation {
  text: string;
  changed: boolean;
  onUse: () => void;
}

/** The optional label of the stamp, as typed. */
export interface StampBuyLabel {
  value: string;
  onValue: (value: string) => void;
  helperText: string;
}

export interface StampBuyFormProps {
  title: string;
  payer: StampBuyPayer;
  days: StampBuyDays;
  /** One row per depth offered, priced for the days, and the depth picked, or null while none is. */
  rows: readonly DepthRow[];
  depth: number | null;
  onDepth: (depth: number) => void;
  scrollToPicked?: boolean;
  /** The picked stamp's cost, in PLUR, or null while it cannot be priced. */
  costPlur: string | null;
  /** True once the days, the depth and the price make a choice that can be confirmed. */
  chosen: boolean;
  /**
   * Why the stamp cannot be bought with the days as read, against `wallet`, or null: the common check of the stamp's
   * kind. The form asks it with the payer's wallet, and with an unread one to tell whether the wallet is all it lacks.
   */
  problemFor: (wallet: StampBuyWallet) => string | null;
  /** What the dialog says before the recommendation: what the stamp is for. */
  intro?: ReactNode;
  recommendation?: StampBuyRecommendation;
  /** What the dialog asks before the days, such as the kind of a batch. */
  options?: ReactNode;
  /** What the dialog says above the depths, and below them. */
  beforeRows?: ReactNode;
  afterRows?: ReactNode;
  label?: StampBuyLabel;
  /** What the dialog says under the wallet line. */
  afterWallet?: ReactNode;
  busy: boolean;
  refusal: string | null;
  /** Next, with every check passed: the dialog's confirm step. */
  onNext: () => void;
  onClose: () => void;
  /** Fund it: opens the Balance tab with what the payer lacks entered, with the price margin on the xBZZ. */
  onFund?: (needs: ReadonlyMap<string, FundNeed>) => void;
  /** Next, while the payer's wallet is all that keeps the stamp from being bought: opens the funding wizard. */
  onWizard?: (needs: ReadonlyMap<string, FundNeed>) => void;
}

const UNREAD_WALLET: StampBuyWallet = { walletXbzzPlur: null, walletXdaiWei: null };

/**
 * The first step of a stamp's buy dialog, Buy new's and the archive stamp's: the days, a row per depth with what it
 * holds and costs, the paying node's wallet, why the stamp cannot be bought, the caller's refusal, and Next with the
 * cost. While the payer lacks xBZZ or holds no xDAI, Fund it opens the Balance tab with that entered, the xBZZ with the
 * price margin; while that is all that keeps it from being bought, Next opens the funding wizard instead of the
 * confirm step. What differs between the dialogs comes as settings and slots; the confirm step is the dialog's own.
 */
export function StampBuyForm(props: StampBuyFormProps) {
  const { title, payer, days, rows, depth, costPlur, busy, refusal, onClose } = props;
  const read = readDaysFrom(days.text, days.least);
  const wallet: StampBuyWallet = { walletXbzzPlur: payer.xbzzPlur, walletXdaiWei: payer.xdaiWei };
  const problem = read === null ? buyDaysProblem(days.least) : props.problemFor(wallet);

  const shortfall = costPlur === null ? null : walletShortfallPlur(costPlur, payer.xbzzPlur);
  const noGas = payer.xdaiWei !== null && BigInt(payer.xdaiWei) === 0n;
  // What the payer needs: the cost plus the price margin, less what it holds, and 0.01 xDAI when it holds none.
  const needs: ReadonlyMap<string, FundNeed> | null =
    payer.nodeId !== null && (shortfall !== null || noGas)
      ? new Map([[payer.nodeId, { fundPlur: costPlur ? fundWithMargin(costPlur, shortfall) : null, noGas }]])
      : null;
  const fund = props.onFund && needs ? () => props.onFund?.(needs) : null;
  // Every check but the wallet's passes, so the stamp can be bought once its payer holds what it needs.
  const fundingOnly =
    problem !== null && needs !== null && props.chosen && read !== null && props.problemFor(UNREAD_WALLET) === null;
  const wizard = props.onWizard && needs && fundingOnly ? () => props.onWizard?.(needs) : null;

  return (
    <ModalDialog open onClose={onClose} closeDisabled={busy} maxWidth="sm" fullWidth>
      <DialogTitle>{title}</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 1 }}>
          {props.intro}
          {props.recommendation ? (
            <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
              <Typography variant="body2" sx={{ color: 'text.secondary' }}>
                {props.recommendation.text}
              </Typography>
              {props.recommendation.changed ? (
                <Button size="small" disabled={busy} onClick={props.recommendation.onUse}>
                  Use it
                </Button>
              ) : null}
            </Stack>
          ) : null}
          {props.options}

          <Stack spacing={0.5}>
            <DaysPicker
              days={days.text}
              onDays={days.onText}
              least={days.least}
              sliderLabel={days.sliderLabel}
              problem={read === null ? buyDaysProblem(days.least) : null}
              disabled={busy}
            />
            <Typography variant="caption" sx={{ color: 'text.secondary' }}>
              {buyDaysCaption(days.least, days.captionEnd)}
            </Typography>
          </Stack>

          {props.beforeRows}
          {rows.length > 0 ? (
            <DepthRows
              rows={rows}
              depth={depth}
              onPick={props.onDepth}
              disabled={busy}
              scrollToPicked={props.scrollToPicked ?? false}
            />
          ) : null}
          {props.afterRows}
          {props.label ? (
            <TextField
              size="small"
              label="Label (optional)"
              value={props.label.value}
              disabled={busy}
              onChange={(e) => props.label?.onValue(e.target.value)}
              helperText={props.label.helperText}
            />
          ) : null}
          <Typography variant="body2">{buyWalletLine(payer.walletOf, payer.xbzzPlur, payer.xdaiWei)}</Typography>
          {props.afterWallet}
          {problem ? (
            <Alert
              severity="warning"
              action={
                fund ? (
                  <Button color="inherit" size="small" onClick={fund}>
                    Fund it
                  </Button>
                ) : undefined
              }
            >
              {problem}
            </Alert>
          ) : null}
          {refusal ? <Alert severity="error">{refusal}</Alert> : null}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        <Button
          variant="contained"
          disabled={busy || (problem !== null && wizard === null) || !props.chosen}
          onClick={wizard ?? props.onNext}
        >
          {costPlur !== null ? `Next: ${formatShort(costPlur, XBZZ_DECIMALS)} xBZZ` : 'Next'}
        </Button>
      </DialogActions>
    </ModalDialog>
  );
}
