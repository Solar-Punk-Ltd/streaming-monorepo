import { useState } from 'react';
import {
  Alert,
  Box,
  Button,
  CircularProgress,
  DialogActions,
  DialogContent,
  DialogTitle,
  Stack,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from '@mui/material';
import {
  BATCH_BUY_DEFAULT_DAYS,
  BATCH_BUY_MIN_DAYS,
  batchBuyDepthRange,
  batchBuyProblem,
  batchBuyQuote,
  XBZZ_DECIMALS,
  type BatchBuyChoice,
  type BatchBuyQuote,
  type FundingPostage,
} from '@streaming-monorepo/web2-admin-common';

import { formatTimeLeft, shortHex } from '../../format';
import { ModalDialog } from '../ModalDialog';
import { chunkCount, formatCapacity } from '../archive/archiveText';
import { formatShort, formatUnits, roundUpUnits } from './amounts';
import type { FundNeed } from './balance';
import type { BuyOffer } from './batchPurchases';
import { readDaysFrom } from './DaysPicker';
import type { DepthRow } from './DepthRows';
import { dayCount } from './stamps';
import { buyDaysCaption, buyDaysProblem, StampBuyForm } from './StampBuyForm';
import type { FundingWizardRequest } from './wizard';
import { BatchBuyRun } from './WizardRuns';

/** Why the days typed cannot be priced. */
export const BUY_DAYS_PROBLEM = buyDaysProblem(BATCH_BUY_MIN_DAYS);

/** The caption's last sentence, under the days: what the days buy. */
export const BUY_DAYS_END = "The life is bought at today's price; a price that rises shortens it.";

/** Said under the days: the least a new batch lasts, and that the days are bought at today's price. */
export const BUY_DAYS_CAPTION = buyDaysCaption(BATCH_BUY_MIN_DAYS, BUY_DAYS_END);

/** What the kinds of a rung's batch do. */
export const KIND_CAPTION =
  'An immutable batch refuses an upload into a full bucket. A mutable one takes it, and overwrites the oldest chunks of that bucket.';

/** Said in place of the kind for the catalogue. */
export const CATALOGUE_KIND_CAPTION = 'The catalogue is written with an immutable batch.';

/** Said on the confirm step: who pays, and why no password is asked. */
export function paysNote(nodeLabel: string): string {
  return `${nodeLabel} pays from its own wallet, in xBZZ, and the gas in xDAI. Nothing leaves the brand wallet, so no password is asked.`;
}

/** Said on the confirm step: what happens once the batch is bought, by itself. */
export const FOLLOW_UP_TEXT = {
  rung: "Once the batch is usable, the manager sets it on the rung and restarts the uploader of each stage that follows it, a stage at a time, when no broadcast is live there. This row shows each stage's line.",
  catalogue:
    'Once the batch is usable, the manager designates it, the admin moves the catalogue onto it, and the manager then releases the previous batch. This row shows the move.',
} as const;

function xbzz(plur: string): string {
  return `${formatShort(plur, XBZZ_DECIMALS)} xBZZ`;
}

function kindName(immutable: boolean): string {
  return immutable ? 'immutable' : 'mutable';
}

/** The manager's recommendation, in a line: the depth and kind of the batch it replaces, when there is one. */
export function recommendationLine(depth: number, immutable: boolean, replaces: boolean): string {
  const like = replaces ? ', as the batch it replaces' : '';
  return `Recommended: depth ${depth}, ${kindName(immutable)}, ${dayCount(BATCH_BUY_DEFAULT_DAYS)}${like}.`;
}

/**
 * What the picked depth comes to, in a line: its life at today's price, what it holds before its fullest bucket fills,
 * and what it costs.
 */
export function quoteLine(quote: BatchBuyQuote): string {
  return `Lasts ${formatTimeLeft(quote.ttlSeconds)} at today's price, holds ${formatCapacity(quote.effectiveBytes)} (${chunkCount(quote.effectiveChunks)}), and costs ${xbzz(quote.costPlur)} plus the gas.`;
}

export interface BatchBuyDialogProps {
  offer: BuyOffer;
  /** Today's price, from the Funding view, or null when it was not read. */
  postage: FundingPostage | null;
  /** True while the choice is being sent, when the dialog takes no second confirm. */
  busy: boolean;
  /** The API's sentence when it refused the choice, or null: the new cost when the price moved, what the wallet lacks. */
  refusal: string | null;
  /** The user confirmed this choice, after the confirm step that names its cost. The caller sends it. */
  onConfirm: (choice: BatchBuyChoice) => void;
  onClose: () => void;
  /** Opens the Balance tab with what the node lacks entered, as Fund all does. */
  onFund?: (needs: ReadonlyMap<string, FundNeed>) => void;
  /** Opens the funding wizard for the batch, while the node's wallet is all that keeps it from being bought. */
  onWizard?: (request: FundingWizardRequest) => void;
}

/** The confirm step's title. */
export const BUY_CONFIRM_TITLE = 'Buy this batch?';

/** The confirm step's button: the batch's exact cost. */
export function buyConfirmLabel(quote: Pick<BatchBuyQuote, 'costPlur'>): string {
  return `Buy for ${xbzz(quote.costPlur)}`;
}

/**
 * The confirm step's content, as Buy new's dialog and the funding wizard draw it: the batch, its exact cost, what
 * follows the purchase, who pays, and the caller's refusal.
 */
export function BuyConfirmContent({
  offer,
  choice,
  quote,
  refusal,
}: {
  offer: BuyOffer;
  choice: BatchBuyChoice;
  quote: BatchBuyQuote;
  refusal: string | null;
}) {
  const { node, purpose, replacesBatchId } = offer;
  const replaces = replacesBatchId ? `, in place of batch ${shortHex(replacesBatchId)}` : '';
  return (
    <Stack spacing={2}>
      <Typography variant="body2">
        {`A ${kindName(choice.immutable)} batch of depth ${choice.depth}, holding ${formatCapacity(quote.effectiveBytes)}, for ${dayCount(choice.days)} at today's price, on ${node.label}${replaces}.`}
      </Typography>
      <Typography variant="body1">
        It costs{' '}
        <Box component="strong" sx={{ fontVariantNumeric: 'tabular-nums' }}>
          {`${formatUnits(quote.costPlur, XBZZ_DECIMALS)} xBZZ`}
        </Box>
        , plus the gas.
      </Typography>
      <Typography variant="body2">{FOLLOW_UP_TEXT[purpose]}</Typography>
      <Typography variant="caption" sx={{ color: 'text.secondary' }}>
        {paysNote(node.label)}
      </Typography>
      {refusal ? <Alert severity="error">{refusal}</Alert> : null}
    </Stack>
  );
}

/** The dialog's content, mounted afresh each time it opens, so a second purchase starts from the recommendation. */
function BuyBody({ offer, postage, busy, refusal, onConfirm, onClose, onFund, onWizard }: BatchBuyDialogProps) {
  const { node, purpose, replacesBatchId } = offer;
  const [least, most] = batchBuyDepthRange(purpose);
  const recommended = node.replacement ?? { depth: least, immutable: true };
  const startDepth = Math.min(most, Math.max(least, recommended.depth));
  const startImmutable = purpose === 'catalogue' ? true : recommended.immutable;
  const [daysText, setDaysText] = useState(String(BATCH_BUY_DEFAULT_DAYS));
  const [depth, setDepth] = useState(startDepth);
  const [immutable, setImmutable] = useState(startImmutable);
  const [confirming, setConfirming] = useState(false);

  const days = readDaysFrom(daysText, BATCH_BUY_MIN_DAYS);
  const quoteAt = (d: number) =>
    days !== null && postage !== null
      ? batchBuyQuote({ depth: d, days, postage, walletXbzzPlur: node.xbzzPlur })
      : null;
  const rows: DepthRow[] = [];
  for (let d = least; d <= most; d += 1) {
    const q = quoteAt(d);
    if (q) rows.push({ depth: d, bytes: q.effectiveBytes, chunks: q.effectiveChunks, costPlur: q.costPlur });
  }
  const quote = quoteAt(depth);
  const choice: BatchBuyChoice | null =
    quote && days !== null ? { depth, immutable, days, costPlur: quote.costPlur } : null;
  const changed = days !== BATCH_BUY_DEFAULT_DAYS || depth !== startDepth || immutable !== startImmutable;
  const title = purpose === 'catalogue' ? 'Buy a new catalogue batch' : `Buy a new batch for ${node.label}`;

  if (confirming && choice && quote && days !== null) {
    return (
      <ModalDialog open onClose={onClose} closeDisabled={busy} maxWidth="sm" fullWidth>
        <DialogTitle>{BUY_CONFIRM_TITLE}</DialogTitle>
        <DialogContent>
          <BuyConfirmContent offer={offer} choice={choice} quote={quote} refusal={refusal} />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setConfirming(false)} disabled={busy}>
            Back
          </Button>
          <Button
            variant="contained"
            disabled={busy}
            startIcon={busy ? <CircularProgress size={16} /> : null}
            onClick={() => onConfirm(choice)}
          >
            {buyConfirmLabel(quote)}
          </Button>
        </DialogActions>
      </ModalDialog>
    );
  }

  const shortfall = quote?.shortfallPlur ?? null;
  // The wizard takes the batch as chosen here, and buys it in its own modal once the node holds what it needs.
  const wizard =
    onWizard && choice
      ? (needs: ReadonlyMap<string, FundNeed>) => {
          const pick = { depth: choice.depth, immutable: choice.immutable, days: choice.days };
          onWizard({
            action: 'Buy',
            needs,
            run: (props) => <BatchBuyRun offer={offer} pick={pick} {...props} />,
            onClosed: () => undefined,
          });
          onClose();
        }
      : undefined;

  return (
    <StampBuyForm
      title={title}
      payer={{
        nodeId: node.nodeId,
        walletOf: `The wallet of ${node.label}`,
        xbzzPlur: node.xbzzPlur,
        xdaiWei: node.xdaiWei,
      }}
      days={{
        text: daysText,
        onText: setDaysText,
        least: BATCH_BUY_MIN_DAYS,
        sliderLabel: 'Days the batch lasts',
        captionEnd: BUY_DAYS_END,
      }}
      rows={rows}
      depth={depth}
      onDepth={setDepth}
      scrollToPicked
      costPlur={quote?.costPlur ?? null}
      chosen={choice !== null}
      problemFor={(wallet) =>
        batchBuyProblem(purpose, choice ?? { depth, immutable, days: days ?? 0, costPlur: '0' }, { postage, ...wallet })
      }
      intro={
        <Typography variant="body2">
          {replacesBatchId
            ? `It takes the place of batch ${shortHex(replacesBatchId)}, which no longer pays for uploads.`
            : `${node.label} has no batch set. This is its first.`}
        </Typography>
      }
      recommendation={{
        text: recommendationLine(startDepth, startImmutable, replacesBatchId !== null),
        changed,
        onUse: () => {
          setDaysText(String(BATCH_BUY_DEFAULT_DAYS));
          setDepth(startDepth);
          setImmutable(startImmutable);
        },
      }}
      options={
        purpose === 'rung' ? (
          <Stack spacing={0.5}>
            <ToggleButtonGroup
              exclusive
              size="small"
              value={immutable}
              disabled={busy}
              aria-label="Kind"
              onChange={(_event, next: boolean | null) => {
                if (next !== null) setImmutable(next);
              }}
            >
              <ToggleButton value={false}>Mutable</ToggleButton>
              <ToggleButton value>Immutable</ToggleButton>
            </ToggleButtonGroup>
            <Typography variant="caption" sx={{ color: 'text.secondary' }}>
              {KIND_CAPTION}
            </Typography>
          </Stack>
        ) : (
          <Typography variant="caption" sx={{ color: 'text.secondary' }}>
            {CATALOGUE_KIND_CAPTION}
          </Typography>
        )
      }
      afterRows={quote ? <Typography variant="body2">{quoteLine(quote)}</Typography> : null}
      afterWallet={
        shortfall !== null ? (
          <Typography
            variant="body2"
            sx={{ color: 'error.main' }}
            title={`${formatUnits(shortfall, XBZZ_DECIMALS)} xBZZ`}
          >
            {`Short ${xbzz(roundUpUnits(BigInt(shortfall), XBZZ_DECIMALS).toString())} for this batch.`}
          </Typography>
        ) : null
      }
      busy={busy}
      refusal={refusal}
      onNext={() => setConfirming(true)}
      onClose={onClose}
      {...(onFund ? { onFund } : {})}
      {...(wizard ? { onWizard: wizard } : {})}
    />
  );
}

/**
 * Buy new's dialog, for a rung's batch or the catalogue's that no longer pays. It opens on the manager's
 * recommendation, the depth and kind of the batch it replaces and {@link BATCH_BUY_DEFAULT_DAYS} days, with a way back
 * to it once changed. The calculator is the Stamps tab's days and the buy dialogs' depth rows, priced with the common
 * `batchBuyQuote`: each depth's size and cost for the days, then for the picked one its life at today's price, the
 * paying node's wallet and what it is short of, with Fund it, which opens the Balance tab with that entered, with the
 * price margin on the xBZZ. The common `batchBuyProblem` says why a choice cannot be bought; while the wallet is all it
 * refuses, Next stays on, closes the dialog and opens the funding wizard, which buys the batch as chosen here in its
 * own modal once the node holds what it needs. A confirm step names the batch, the exact cost and what follows the
 * purchase before `onConfirm`, whose choice carries the cost, so the API refuses it when the price moved. The dialog
 * sends nothing itself, and shows the caller's `refusal`.
 */
export function BatchBuyDialog({ open, ...props }: BatchBuyDialogProps & { open: boolean }) {
  return open ? <BuyBody {...props} /> : null;
}
