import {
  FUNDING_HISTORY_KIND_NAMES,
  FUNDING_HISTORY_RESULT_NAMES,
  XBZZ_DECIMALS,
  XDAI_DECIMALS,
  type AutoTopUpSettings,
  type FundingHistoryAmount,
  type FundingHistoryDetailByKind,
  type FundingHistoryGroup,
  type FundingHistoryLine,
  type FundingHistoryResult,
  type FundingItemState,
} from '@streaming-monorepo/web2-admin-common';

import { formatShort, formatUnits } from './amounts';
import { JOB_TITLES } from './autoTopUp';

/** An amount of a line, exact, with its unit: xBZZ from PLUR with 16 decimals, xDAI from wei with 18. */
export function historyAmountText(amount: FundingHistoryAmount): string {
  const decimals = amount.unit === 'xBZZ' ? XBZZ_DECIMALS : XDAI_DECIMALS;
  return `${formatUnits(amount.value, decimals)} ${amount.unit}`;
}

/**
 * An amount of a line as the table shows it: rounded half up to two decimals, and `<0.01` for one above zero that
 * rounds to nothing. The line's details show it exact, and its transaction to the last digit.
 */
export function historyAmountShort(amount: FundingHistoryAmount): string {
  const decimals = amount.unit === 'xBZZ' ? XBZZ_DECIMALS : XDAI_DECIMALS;
  return `${formatShort(amount.value, decimals, 2)} ${amount.unit}`;
}

/**
 * What the Target column says of a line: the node, by the label it had then, and under it the address the action was
 * on, the stamp's batch id or a send's wallet, with what that address is. A line with no node names its stamp by its
 * label, and a change of marks on several stamps counts them. A rename names the item by its new label, and its note
 * the label before. A chequebook move names its node alone, since the admin keeps no chequebook's address.
 */
export interface HistoryTarget {
  name: string | null;
  address: string | null;
  /** What the address is, as a copy of it is called: null with no address. */
  addressLabel: 'Batch id' | 'Wallet address' | 'Chequebook address' | null;
  note: string | null;
}

export function historyTarget(line: FundingHistoryLine): HistoryTarget {
  const stamps =
    line.stamp === null && (line.kind === 'auto_topup_mark' || line.kind === 'auto_topup_unmark')
      ? line.detail.stamps.length
      : 0;
  const wallet = line.kind === 'wallet_send' ? line.detail.toAddress : null;
  // A chequebook added or paid into by contract is named by its address.
  const chequebook =
    line.kind === 'contract_deposit'
      ? line.detail.toAddress
      : (line.kind === 'added_add' ||
            line.kind === 'added_remove' ||
            line.kind === 'added_label' ||
            line.kind === 'added_comment') &&
          line.detail.added === 'chequebook'
        ? line.detail.id
        : null;
  return {
    name: line.node?.label ?? line.stamp?.label ?? null,
    address: line.stamp?.batchId ?? wallet ?? chequebook,
    addressLabel: line.stamp
      ? 'Batch id'
      : wallet !== null
        ? 'Wallet address'
        : chequebook !== null
          ? 'Chequebook address'
          : null,
    note:
      line.kind === 'added_label'
        ? `from ${line.detail.previousLabel}`
        : stamps === 0
          ? null
          : stamps === 1
            ? '1 stamp'
            : `${stamps} stamps`,
  };
}

/** The columns that filter the history, each from an icon in its header. Amount has none. */
export type HistoryFilterColumn = 'date' | 'action' | 'target' | 'user' | 'result' | 'tx';

/** The filters as they are set: the groups and results ticked, the days picked and the texts typed. */
export interface HistoryFilters {
  groups: FundingHistoryGroup[];
  results: FundingHistoryResult[];
  fromDay: string;
  toDay: string;
  target: string;
  user: string;
  tx: string;
}

export const NO_HISTORY_FILTERS: HistoryFilters = {
  groups: [],
  results: [],
  fromDay: '',
  toDay: '',
  target: '',
  user: '',
  tx: '',
};

/** Whether a column's filter holds anything, which its icon shows. */
export function historyFilterOn(filters: HistoryFilters, column: HistoryFilterColumn): boolean {
  switch (column) {
    case 'date':
      return filters.fromDay !== '' || filters.toDay !== '';
    case 'action':
      return filters.groups.length > 0;
    case 'result':
      return filters.results.length > 0;
    case 'target':
    case 'user':
    case 'tx':
      return filters[column].trim() !== '';
  }
}

/** The filters with one column's emptied, the others kept. */
export function clearHistoryFilter(filters: HistoryFilters, column: HistoryFilterColumn): HistoryFilters {
  switch (column) {
    case 'date':
      return { ...filters, fromDay: '', toDay: '' };
    case 'action':
      return { ...filters, groups: [] };
    case 'result':
      return { ...filters, results: [] };
    case 'target':
    case 'user':
    case 'tx':
      return { ...filters, [column]: '' };
  }
}

/**
 * A choice ticked or unticked: added when it was not chosen, taken out when it was, the choices kept in the order they
 * are offered in, so one set of choices always asks the same query.
 */
export function toggledChoice<T>(chosen: readonly T[], choice: T, offered: readonly T[]): T[] {
  const next = chosen.includes(choice) ? chosen.filter((each) => each !== choice) : [...chosen, choice];
  return offered.filter((each) => next.includes(each));
}

/** The columns the table sorts by. Date is the order the server reads the lines in; the others sort the lines read. */
export type HistorySortKey = 'date' | 'action' | 'target' | 'amount' | 'user' | 'result';
export type HistorySortDirection = 'asc' | 'desc';

/** What a line sorts by in a text column, or '' for a line with nothing there. */
function sortText(line: FundingHistoryLine, key: Exclude<HistorySortKey, 'date' | 'amount'>): string {
  switch (key) {
    case 'action':
      return FUNDING_HISTORY_KIND_NAMES[line.kind];
    case 'target': {
      const target = historyTarget(line);
      return [target.name, target.address, target.note].filter((part) => part !== null).join(' ');
    }
    case 'user':
      return line.actor.name;
    case 'result':
      return FUNDING_HISTORY_RESULT_NAMES[line.result];
  }
}

/** An amount's base units, or null for a line with none, or with one that is not a whole number. */
function amountUnits(amount: FundingHistoryAmount | null): bigint | null {
  if (amount === null || !/^\d+$/.test(amount.value)) return null;
  return BigInt(amount.value);
}

/**
 * The lines read, sorted by a column other than Date in `direction`. Amounts sort by their unit first, xBZZ before
 * xDAI, then by their value. A line with nothing in the column comes last either way, and lines that tie keep the
 * order they were read in, which is by their moment. Date leaves the lines as the server read them.
 */
export function sortHistoryLines(
  lines: readonly FundingHistoryLine[],
  key: HistorySortKey,
  direction: HistorySortDirection,
): FundingHistoryLine[] {
  if (key === 'date') return [...lines];
  const sign = direction === 'asc' ? 1 : -1;
  const compare = (a: FundingHistoryLine, b: FundingHistoryLine): number => {
    if (key === 'amount') {
      const [ua, ub] = [amountUnits(a.amount), amountUnits(b.amount)];
      if (ua === null || ub === null) return ua === ub ? 0 : ua === null ? 1 : -1;
      if (a.amount?.unit !== b.amount?.unit) return (a.amount?.unit ?? '').localeCompare(b.amount?.unit ?? '');
      return ua === ub ? 0 : sign * (ua < ub ? -1 : 1);
    }
    const [ta, tb] = [sortText(a, key), sortText(b, key)];
    if (ta === '' || tb === '') return ta === tb ? 0 : ta === '' ? 1 : -1;
    return sign * ta.localeCompare(tb);
  };
  return lines
    .map((line, index) => ({ line, index }))
    .sort((a, b) => compare(a.line, b.line) || a.index - b.index)
    .map(({ line }) => line);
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

/** What the history calls each job: the Auto top-up tab's own titles. */
export const HISTORY_JOB_NAMES = JOB_TITLES;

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
  { key: 'chequebookWarningPlur', label: 'Chequebook warning' },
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
    case 'chequebookWarningPlur':
      return `${formatUnits(settings.chequebookWarningPlur, XBZZ_DECIMALS)} xBZZ`;
    case 'dailyCeilingPlur':
      return settings.dailyCeilingPlur === null
        ? 'Half the monthly estimate'
        : `${formatUnits(settings.dailyCeilingPlur, XBZZ_DECIMALS)} xBZZ`;
  }
}
