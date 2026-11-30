import {
  XBZZ_DECIMALS,
  XDAI_DECIMALS,
  type AutoTopUpJob,
  type AutoTopUpSettings,
  type FundingHistoryAmount,
  type FundingHistoryDetailByKind,
  type FundingItemState,
} from '@streaming-monorepo/web2-admin-common';

import { formatUnits } from './amounts';

/** An amount of a line, exact, with its unit: xBZZ from PLUR with 16 decimals, xDAI from wei with 18. */
export function historyAmountText(amount: FundingHistoryAmount): string {
  const decimals = amount.unit === 'xBZZ' ? XBZZ_DECIMALS : XDAI_DECIMALS;
  return `${formatUnits(amount.value, decimals)} ${amount.unit}`;
}

/** PLUR as exact xBZZ, for a detail. */
export function xbzzExact(plur: string): string {
  return `${formatUnits(plur, XBZZ_DECIMALS)} xBZZ`;
}

/** The start of a day picked in the From field, in the browser's own time zone, as the query takes it. */
export function historyFrom(day: string): string | undefined {
  if (day === '') return undefined;
  const start = new Date(`${day}T00:00:00`);
  return Number.isNaN(start.getTime()) ? undefined : start.toISOString();
}

/**
 * The end of a day picked in the To field: the start of the day after it, since the query shows the lines before
 * `to`, so the day picked is shown whole.
 */
export function historyTo(day: string): string | undefined {
  if (day === '') return undefined;
  const next = new Date(`${day}T00:00:00`);
  if (Number.isNaN(next.getTime())) return undefined;
  next.setDate(next.getDate() + 1);
  return next.toISOString();
}

/** Why the range cannot be read, or null: a To day before the From day shows nothing. */
export function historyRangeProblem(fromDay: string, toDay: string): string | null {
  if (fromDay === '' || toDay === '') return null;
  return toDay < fromDay ? 'To is before From.' : null;
}

/** What a detail calls an item's state. */
export const ITEM_STATE_NAMES: Readonly<Record<FundingItemState, string>> = {
  queued: 'Queued',
  submitted: 'Sent',
  confirmed: 'Confirmed',
  failed: 'Failed',
  unknown: 'Unknown',
};

/** What a detail calls a purchase's own state, or the state as it came for one this console does not know. */
export function purchaseStateName(state: string): string {
  const names: Record<string, string> = {
    buying: 'Buying',
    waiting_usable: 'Waiting to be usable',
    restarting: 'Restarting the stages',
    moving: 'Moving the catalogue',
    done: 'Done',
    usable: 'Usable',
    failed: 'Failed',
  };
  return names[state] ?? state;
}

/** What a purchase bought the batch as. */
export const PURCHASE_PURPOSE_NAMES: Readonly<Record<FundingHistoryDetailByKind['stamp_buy']['purpose'], string>> = {
  rung: "A stage's batch",
  catalogue: 'The catalogue batch',
  archive: 'An archive stamp',
};

/** What the history calls each job. */
export const HISTORY_JOB_NAMES: Readonly<Record<AutoTopUpJob, string>> = {
  alert: 'Alert job',
  wallet: 'Wallet job',
  stamp: 'Stamp job',
};

/** How Run jobs now went, or the outcome as it came for one this console does not know. */
export function runOutcomeText(outcome: string): string {
  const texts: Record<string, string> = {
    ran: 'The jobs ran.',
    unread: 'The manager could not be read, so no job ran.',
    locked: 'Another backend was running the jobs.',
    idle: 'No job ran.',
  };
  return texts[outcome] ?? outcome;
}

/** The numbers of stamp auto top-up, in their order, as the Auto top-up tab names them. */
export const HISTORY_SETTINGS: readonly { key: keyof AutoTopUpSettings; label: string }[] = [
  { key: 'topUpUnderDays', label: 'Top up when under' },
  { key: 'topUpToDays', label: 'Top up to' },
  { key: 'lookAheadDays', label: 'Look ahead' },
  { key: 'marginPercent', label: 'Margin' },
  { key: 'xdaiWarningWei', label: 'xDAI warning' },
  { key: 'dailyCeilingPlur', label: 'Daily ceiling' },
];

/** One of the numbers as a settings line shows it. */
export function settingText(settings: AutoTopUpSettings, key: keyof AutoTopUpSettings): string {
  switch (key) {
    case 'topUpUnderDays':
    case 'topUpToDays':
    case 'lookAheadDays':
      return `${settings[key]} days`;
    case 'marginPercent':
      return `${settings.marginPercent}%`;
    case 'xdaiWarningWei':
      return `${formatUnits(settings.xdaiWarningWei, XDAI_DECIMALS)} xDAI`;
    case 'dailyCeilingPlur':
      return settings.dailyCeilingPlur === null
        ? 'Half the monthly estimate'
        : `${formatUnits(settings.dailyCeilingPlur, XBZZ_DECIMALS)} xBZZ`;
  }
}
