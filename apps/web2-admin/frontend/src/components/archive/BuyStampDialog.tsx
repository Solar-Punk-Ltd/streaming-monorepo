import { useState } from 'react';
import { Alert, Box, Stack, Typography } from '@mui/material';
import {
  ARCHIVE_ROOM_MARGIN,
  XBZZ_DECIMALS,
  archiveBuyProblem,
  archiveBuyQuote,
  type ArchiveBuyChoice,
  type ArchiveBuyQuoteRow,
  type ArchiveBuyTerms,
} from '@streaming-monorepo/web2-admin-common';

import { formatShort, formatUnits } from '../funding/amounts';
import type { FundNeed } from '../funding/balance';
import { readDaysFrom } from '../funding/DaysPicker';
import { archiveStampRunStart } from '../funding/fundingRunStart';
import { dayCount } from '../funding/stamps';
import { buyDaysCaption, buyDaysProblem, StampBuyForm } from '../funding/StampBuyForm';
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

/** The dialog's title, and the title of the funding run that buys the stamp. */
export const BUY_ARCHIVE_STAMP = 'Buy an archive stamp';

/** The confirm step's title, as the funding wizard draws it. */
export const ARCHIVE_CONFIRM_TITLE = 'Buy this archive stamp?';

/** The confirm step's button, in the funding wizard: the stamp's exact cost. */
export function archiveConfirmLabel(costPlur: string): string {
  return `Buy for ${xbzz(costPlur)}`;
}

/**
 * The confirm step's content, as the funding wizard draws it: the stamp, its exact cost, who pays, and the API's
 * refusal.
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
  onClose,
  payerNodeId,
  jobId,
}: Omit<BuyStampDialogProps, 'open'>) {
  const chunks = measured ?? null;
  const [daysText, setDaysText] = useState(String(terms.defaultDays));
  const [picked, setPicked] = useState<number | null>(null);
  const [label, setLabel] = useState('');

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

  // The run takes the stamp as chosen here, for the archive the dialog was opened for if any, and its wizard buys it once
  // the catalogue node holds what it needs. The form starts it only with a choice made.
  const startOf = (needs: ReadonlyMap<string, FundNeed>) =>
    choice
      ? archiveStampRunStart(
          BUY_ARCHIVE_STAMP,
          { depth: choice.depth, days: choice.days, label: choice.label },
          needs,
          jobId ?? null,
        )
      : null;

  return (
    <StampBuyForm
      title={BUY_ARCHIVE_STAMP}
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
      onClose={onClose}
      startOf={startOf}
    />
  );
}

/**
 * The one buy dialog for an archive stamp, on the Stamps tab, in the archive panel and in the upload panel:
 * `archiveSeams.ts` says what it takes. A row per depth, each with what it holds and costs for the days typed: with a
 * recording's `chunkCount`, from the smallest that holds it with the 5% margin, which it starts on, to the deepest;
 * without one, every depth, starting on the shallowest. The days start at the default and are 2 or more. It is the
 * shared `StampBuyForm`: Start Wizard starts a funding run, "Buy an archive stamp", for the archive `jobId` when the
 * archive panel names one, and closes the dialog once the run's wizard is open. The run funds the catalogue node when
 * its wallet, short of the stamp, is all that keeps it from being bought, and otherwise starts at Run: a confirm step
 * that names the depth and the exact cost at the price read afresh, the purchase, whose choice carries that cost so the
 * API can refuse it when the price moved, and its progress. The dialog sends nothing to the manager itself.
 */
export function BuyStampDialog({ open, ...rest }: BuyStampDialogProps) {
  return open ? <BuyDialogBody {...rest} /> : null;
}
