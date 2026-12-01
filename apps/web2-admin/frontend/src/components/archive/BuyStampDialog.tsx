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
  Typography,
} from '@mui/material';
import {
  ARCHIVE_ROOM_MARGIN,
  XBZZ_DECIMALS,
  archiveBuyProblem,
  archiveBuyQuote,
  type ArchiveBuyChoice,
  type ArchiveBuyQuoteRow,
  type ArchiveBuyTerms,
} from '@streaming-monorepo/web2-admin-common';

import { ModalDialog } from '../ModalDialog';
import { formatShort, formatUnits } from '../funding/amounts';
import type { FundNeed } from '../funding/balance';
import { readDaysFrom } from '../funding/DaysPicker';
import { dayCount } from '../funding/stamps';
import { buyDaysCaption, buyDaysProblem, StampBuyForm } from '../funding/StampBuyForm';
import { ArchiveBuyRun } from '../funding/WizardRuns';
import type { BuyStampDialogProps } from './archiveSeams';
import { chunkCount, formatCapacity } from './archiveText';

/** The most characters a stamp's label takes once trimmed, as `ArchiveBuyChoice.label` says. */
export const LABEL_MAX_LENGTH = 64;

/** The caption's last sentence, under the days: what the days buy. */
export const DAYS_END = "The life is bought at today's price; the node reports the life it got.";

/** Said under the days: the least a new stamp lasts, and that the days are bought at today's price. */
export function daysCaption(minimumDays: number): string {
  return buyDaysCaption(minimumDays, DAYS_END);
}

/** Why the days typed cannot be priced. */
export const daysProblem = buyDaysProblem;

/** Said when the price of postage was not read, so no depth can be priced. */
export const NO_PRICE_TEXT = 'The price of postage could not be read, so no stamp can be priced now.';

/** Said when no depth of the table holds the recording. */
export const NOTHING_HOLDS_IT = 'No archive stamp is deep enough to hold this recording.';

/** Said on the confirm step: who pays, and why no password is asked. */
export const PAYS_NOTE =
  'The catalogue node pays from its own wallet, in xBZZ, and the gas in xDAI. Nothing leaves the brand wallet, so no password is asked.';

/** Said under the rows with a recording: what the default is, and that a bigger stamp can be chosen. */
export function sizedFor(chunksNeeded: number): string {
  return `This recording needs ${chunkCount(chunksNeeded)} with the ${Math.round(ARCHIVE_ROOM_MARGIN * 100)}% margin. The smallest stamp that holds it is chosen; a deeper one leaves room for more.`;
}

/** The catalogue node's wallet, as the dialog's sentences start with it. */
export const WALLET_OF = "The catalogue node's wallet";

function xbzz(plur: string): string {
  return `${formatShort(plur, XBZZ_DECIMALS)} xBZZ`;
}

/** The confirm step's title. */
export const ARCHIVE_CONFIRM_TITLE = 'Buy this archive stamp?';

/** The confirm step's button: the stamp's exact cost. */
export function archiveConfirmLabel(costPlur: string): string {
  return `Buy for ${xbzz(costPlur)}`;
}

/**
 * The confirm step's content, as the buy dialog and the funding wizard draw it: the stamp, its exact cost, who pays,
 * and the caller's refusal.
 */
export function ArchiveBuyConfirmContent({
  choice,
  row,
  refusal,
}: {
  choice: ArchiveBuyChoice;
  row: ArchiveBuyQuoteRow;
  refusal: string | null;
}) {
  return (
    <Stack spacing={2}>
      <Typography variant="body2">
        {`A stamp of depth ${row.depth}, holding ${formatCapacity(row.effectiveBytes)} (${chunkCount(row.effectiveChunks)}), for ${dayCount(choice.days)} at today's price${choice.label ? `, labelled “${choice.label}”` : ''}.`}
      </Typography>
      <Typography variant="body1">
        It costs{' '}
        <Box component="strong" sx={{ fontVariantNumeric: 'tabular-nums' }}>
          {`${formatUnits(row.costPlur, XBZZ_DECIMALS)} xBZZ`}
        </Box>
        , plus the gas.
      </Typography>
      <Typography variant="caption" sx={{ color: 'text.secondary' }}>
        {PAYS_NOTE}
      </Typography>
      {refusal ? <Alert severity="error">{refusal}</Alert> : null}
    </Stack>
  );
}

/** The dialog's content, mounted afresh each time it opens, so a second purchase starts from the defaults again. */
function BuyDialogBody({
  terms,
  chunkCount: measured,
  busy,
  refusal,
  onConfirm,
  onClose,
  payerNodeId,
  onFund,
  onWizard,
  purchase,
}: Omit<BuyStampDialogProps, 'open'>) {
  const chunks = measured ?? null;
  const [daysText, setDaysText] = useState(String(terms.defaultDays));
  const [picked, setPicked] = useState<number | null>(null);
  const [label, setLabel] = useState('');
  const [confirming, setConfirming] = useState(false);

  const days = readDaysFrom(daysText, terms.minimumDays);
  const quote =
    days !== null && terms.postage !== null ? archiveBuyQuote({ chunks, days, postage: terms.postage }) : null;
  // A depth picked stays picked while the days change; one the rows no longer offer falls back to the default.
  const depth = quote ? (quote.rows.some((row) => row.depth === picked) ? picked : quote.defaultDepth) : null;
  const row = quote?.rows.find((r) => r.depth === depth) ?? null;
  const choice: ArchiveBuyChoice | null =
    row && days !== null
      ? { depth: row.depth, days, label: label.trim() === '' ? null : label.trim(), costPlur: row.costPlur }
      : null;

  /** Why the stamp cannot be bought with the days read, against `wallet`, or null. */
  const problemFor = (wallet: Pick<ArchiveBuyTerms, 'walletXbzzPlur' | 'walletXdaiWei'>): string | null => {
    if (terms.postage === null) return NO_PRICE_TEXT;
    if (quote && quote.rows.length === 0) return NOTHING_HOLDS_IT;
    if (choice) return archiveBuyProblem(choice, { postage: terms.postage, ...wallet }, quote?.chunksNeeded ?? null);
    return null;
  };

  if (confirming && choice && row && days !== null) {
    return (
      <ModalDialog open onClose={onClose} closeDisabled={busy} maxWidth="sm" fullWidth>
        <DialogTitle>{ARCHIVE_CONFIRM_TITLE}</DialogTitle>
        <DialogContent>
          <ArchiveBuyConfirmContent choice={choice} row={row} refusal={refusal} />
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
            {archiveConfirmLabel(row.costPlur)}
          </Button>
        </DialogActions>
      </ModalDialog>
    );
  }

  // The wizard takes the stamp as chosen here, and buys it in its own modal once the catalogue node holds what it needs.
  const wizard =
    onWizard && purchase && choice
      ? (needs: ReadonlyMap<string, FundNeed>) => {
          const pick = { depth: choice.depth, days: choice.days, label: choice.label };
          onWizard({
            action: 'Buy',
            needs,
            run: (props) => <ArchiveBuyRun pick={pick} purchase={purchase} {...props} />,
            onClosed: () => undefined,
          });
          onClose();
        }
      : undefined;

  return (
    <StampBuyForm
      title="Buy an archive stamp"
      payer={{
        nodeId: payerNodeId ?? null,
        walletOf: WALLET_OF,
        xbzzPlur: terms.walletXbzzPlur,
        xdaiWei: terms.walletXdaiWei,
      }}
      days={{
        text: daysText,
        onText: setDaysText,
        least: terms.minimumDays,
        sliderLabel: 'Days the stamp lasts',
        captionEnd: DAYS_END,
      }}
      rows={(quote?.rows ?? []).map((r) => ({
        depth: r.depth,
        bytes: r.effectiveBytes,
        chunks: r.effectiveChunks,
        costPlur: r.costPlur,
      }))}
      depth={depth}
      onDepth={setPicked}
      costPlur={row?.costPlur ?? null}
      chosen={choice !== null}
      problemFor={problemFor}
      beforeRows={
        quote && quote.chunksNeeded !== null ? (
          <Typography variant="body2">{sizedFor(quote.chunksNeeded)}</Typography>
        ) : null
      }
      label={{
        value: label,
        onValue: (value) => setLabel(value.slice(0, LABEL_MAX_LENGTH)),
        helperText: 'Shown beside the stamp on the Stamps tab and the Archive page.',
      }}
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
 * The one buy dialog for an archive stamp, on the Stamps tab and in the archive panel: `archiveSeams.ts` says what it
 * takes. A row per depth, each with what it holds and costs for the days typed: with a recording's `chunkCount`, from
 * the smallest that holds it with the 5% margin, which it starts on, to the deepest; without one, every depth, starting
 * on the shallowest. The days start at the default and are 2 or more. A confirm step names the depth and the exact
 * cost before `onConfirm`, whose choice carries the depth, the days, the label and that cost, so the API can refuse it
 * when the price moved. The dialog sends nothing itself, and shows the caller's `refusal`. Its first step is the
 * shared `StampBuyForm`: with the catalogue node's id, `onFund` and `onWizard`, as on the Stamps tab, a wallet short of
 * the stamp offers Fund it, and while the wallet is all that keeps it from being bought, Next closes the dialog and
 * opens the funding wizard, which buys the stamp as chosen here with `purchase` in its own modal.
 */
export function BuyStampDialog({ open, ...rest }: BuyStampDialogProps) {
  return open ? <BuyDialogBody {...rest} /> : null;
}
