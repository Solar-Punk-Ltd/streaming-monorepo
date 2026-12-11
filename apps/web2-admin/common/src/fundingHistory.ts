/**
 * The Funding page's History tab: every funding action taken through the admin, by a person or by stamp auto top-up,
 * as one timeline with filters. `docs/architecture/funding-history.md` is the design, and says where each kind of
 * line is read from.
 *
 * A line is one action: one transfer of a send, one top-up or dilution of a stamp, one chequebook move, one batch
 * bought, one change of stamp auto top-up's settings, one notice on one channel. Every amount is base units as a
 * decimal string, PLUR for xBZZ and wei for xDAI. Every moment on the wire is ISO 8601.
 */

import type { NotificationChannelKind } from '@streaming-monorepo/notifications/rules';

import type { AutoTopUpJob, AutoTopUpSettings } from './autoTopUp.js';
import { FUNDING_PATH, type FundingItemState } from './funding.js';

/** `GET`: one page of the history. A session is enough, as for the rest of the Funding page. */
export const FUNDING_HISTORY_PATH = `${FUNDING_PATH}/history`;

// ---------------------------------------------------------------- the kinds

/**
 * What a line can be, in the order a view lists them.
 *
 * - `wallet_send`: one transfer of a send from the brand wallet to a node, xDAI or xBZZ.
 * - `stamp_buy`: one batch bought: a stage's, the catalogue's, or an archive stamp.
 * - `stamp_topup`, `stamp_dilute`: one stamp's top-up or dilution in a stamp operation.
 * - `chequebook_deposit`, `chequebook_withdraw`: one node's chequebook move.
 * - `contract_approve`, `contract_topup`: the two calls the brand wallet tops an added batch up with: the xBZZ token's
 *   approval of the postage contract, and the postage contract's topUp.
 * - `contract_deposit`: the brand wallet's xBZZ transfer into an added chequebook or a stage gateway's.
 * - `added_add`, `added_remove`: a batch or a chequebook added to the Stamps or Chequebooks tab, or taken off it.
 * - `added_label`: an added batch or chequebook renamed.
 * - `added_comment`: the comment of an added batch or chequebook set, changed or cleared.
 * - `auto_topup_settings`: stamp auto top-up's numbers saved.
 * - `auto_topup_mark`, `auto_topup_unmark`: stamps marked for auto top-up, or the mark taken off them.
 * - `auto_topup_job`: one of the three jobs paused or resumed.
 * - `auto_topup_run`: Run jobs now.
 * - `notice`: one notice on one notification channel.
 * - `test_notice`: one test notice sent on a channel from the Notifications page.
 */
export const FUNDING_HISTORY_KINDS = [
  'wallet_send',
  'stamp_buy',
  'stamp_topup',
  'stamp_dilute',
  'chequebook_deposit',
  'chequebook_withdraw',
  'contract_approve',
  'contract_topup',
  'contract_deposit',
  'added_add',
  'added_remove',
  'added_label',
  'added_comment',
  'auto_topup_settings',
  'auto_topup_mark',
  'auto_topup_unmark',
  'auto_topup_job',
  'auto_topup_run',
  'notice',
  'test_notice',
] as const;
export type FundingHistoryKind = (typeof FUNDING_HISTORY_KINDS)[number];

export function isFundingHistoryKind(value: unknown): value is FundingHistoryKind {
  return (FUNDING_HISTORY_KINDS as readonly unknown[]).includes(value);
}

/** What a line calls its action. */
export const FUNDING_HISTORY_KIND_NAMES: Readonly<Record<FundingHistoryKind, string>> = {
  wallet_send: 'Send',
  stamp_buy: 'Buy stamp',
  stamp_topup: 'Top-up',
  stamp_dilute: 'Dilute',
  chequebook_deposit: 'Chequebook deposit',
  chequebook_withdraw: 'Chequebook withdrawal',
  contract_approve: 'Approve by contract',
  contract_topup: 'Top-up by contract',
  contract_deposit: 'Chequebook deposit by contract',
  added_add: 'Added to the list',
  added_remove: 'Taken off the list',
  added_label: 'Renamed',
  added_comment: 'Comment changed',
  auto_topup_settings: 'Auto top-up settings saved',
  auto_topup_mark: 'Marked for auto top-up',
  auto_topup_unmark: 'Mark taken off',
  auto_topup_job: 'Job paused or resumed',
  auto_topup_run: 'Run jobs now',
  notice: 'Notice',
  test_notice: 'Test notice',
};

/** The groups the action filter offers, in the order a view lists them. A line belongs to one. */
export const FUNDING_HISTORY_GROUPS = [
  'wallet',
  'buy',
  'topup',
  'dilute',
  'chequebook_deposit',
  'chequebook_withdraw',
  'added',
  'auto_topup',
  'notification',
] as const;
export type FundingHistoryGroup = (typeof FUNDING_HISTORY_GROUPS)[number];

export function isFundingHistoryGroup(value: unknown): value is FundingHistoryGroup {
  return (FUNDING_HISTORY_GROUPS as readonly unknown[]).includes(value);
}

/** What the filter calls each group. */
export const FUNDING_HISTORY_GROUP_NAMES: Readonly<Record<FundingHistoryGroup, string>> = {
  wallet: 'Wallet',
  buy: 'Buy stamps',
  topup: 'Top-up',
  dilute: 'Dilute',
  chequebook_deposit: 'Chequebook deposit',
  chequebook_withdraw: 'Chequebook withdrawal',
  added: 'Added batches and chequebooks',
  auto_topup: 'Auto top-up settings',
  notification: 'Notifications',
};

/** The group each kind of line is filtered by. */
export const FUNDING_HISTORY_KIND_GROUP: Readonly<Record<FundingHistoryKind, FundingHistoryGroup>> = {
  wallet_send: 'wallet',
  stamp_buy: 'buy',
  stamp_topup: 'topup',
  stamp_dilute: 'dilute',
  chequebook_deposit: 'chequebook_deposit',
  chequebook_withdraw: 'chequebook_withdraw',
  contract_approve: 'topup',
  contract_topup: 'topup',
  contract_deposit: 'chequebook_deposit',
  added_add: 'added',
  added_remove: 'added',
  added_label: 'added',
  added_comment: 'added',
  auto_topup_settings: 'auto_topup',
  auto_topup_mark: 'auto_topup',
  auto_topup_unmark: 'auto_topup',
  auto_topup_job: 'auto_topup',
  auto_topup_run: 'auto_topup',
  notice: 'notification',
  test_notice: 'notification',
};

/** The kinds of line a choice of groups shows: every kind for an empty choice, which is no filter. */
export function fundingHistoryKindsOf(groups: readonly FundingHistoryGroup[]): FundingHistoryKind[] {
  return FUNDING_HISTORY_KINDS.filter(
    (kind) => groups.length === 0 || groups.includes(FUNDING_HISTORY_KIND_GROUP[kind]),
  );
}

// --------------------------------------------------------------- the result

/**
 * How an action went, one word for every kind of line:
 *
 * - `pending`: asked for and not settled yet. A send, a stamp operation or a chequebook move that is `queued` or
 *   `submitted`; a purchase that is buying, waiting to be usable, restarting its stages or moving the catalogue.
 * - `done`: it went through. A `confirmed` item; a purchase that is done, or an archive stamp that is usable; a notice
 *   a channel took; and every change of stamp auto top-up's settings, which is done once it is saved.
 * - `failed`: it did not, and `reason` says why.
 * - `unknown`: a transaction whose outcome the manager could not tell, which the item's own tab settles.
 */
export const FUNDING_HISTORY_RESULTS = ['pending', 'done', 'failed', 'unknown'] as const;
export type FundingHistoryResult = (typeof FUNDING_HISTORY_RESULTS)[number];

export function isFundingHistoryResult(value: unknown): value is FundingHistoryResult {
  return (FUNDING_HISTORY_RESULTS as readonly unknown[]).includes(value);
}

/** What a view calls each result, in one word: why a line failed is in its details. */
export const FUNDING_HISTORY_RESULT_NAMES: Readonly<Record<FundingHistoryResult, string>> = {
  pending: 'Pending',
  done: 'Success',
  failed: 'Failure',
  unknown: 'Unknown',
};

/** The result of an item of a send, a stamp operation or a chequebook operation, from its state. */
export function fundingHistoryResultOfItem(state: FundingItemState): FundingHistoryResult {
  switch (state) {
    case 'queued':
    case 'submitted':
      return 'pending';
    case 'confirmed':
      return 'done';
    case 'failed':
      return 'failed';
    case 'unknown':
      return 'unknown';
  }
}

// ---------------------------------------------------------------- the query

/** The order of the lines by their moment: the newest first, which is how the tab opens, or the oldest first. */
export const FUNDING_HISTORY_ORDERS = ['newest', 'oldest'] as const;
export type FundingHistoryOrder = (typeof FUNDING_HISTORY_ORDERS)[number];

/** The lines a page holds when the query names no `limit`. */
export const FUNDING_HISTORY_PAGE_SIZE = 50;

/** The most lines a page holds. */
export const FUNDING_HISTORY_PAGE_MAX = 200;

/** The most characters a text the history is searched for holds, once trimmed. */
export const FUNDING_HISTORY_SEARCH_MAX = 100;

/**
 * `GET /api/funding/history`, as its query string:
 *
 * - `group`: the groups to show, their names joined by commas, such as `group=wallet,chequebook_deposit`. Left out, every
 *   group shows.
 * - `result`: the results to show, joined the same way. Left out, every result shows.
 * - `from`, `to`: the range of moments, ISO 8601: a line shows when its moment is at `from` or after it, and before
 *   `to`. Either may be left out.
 * - `target`, `user`, `tx`: texts a line's target, executing user and transaction hash hold, any case, up to
 *   {@link FUNDING_HISTORY_SEARCH_MAX} characters each. The target is the node's label and id, the stamp's batch id
 *   with `0x` and its label, and a send's wallet; the user is the username, or "Auto top-up" for the admin's own. A
 *   line with nothing there shows for no such text. Left out or empty, they search nothing.
 * - `order`: `newest` or `oldest`. Left out, `newest`.
 * - `limit`: the lines of the page, 1 to {@link FUNDING_HISTORY_PAGE_MAX}. Left out, {@link FUNDING_HISTORY_PAGE_SIZE}.
 * - `cursor`: the `nextCursor` of the page before, with the same filters and order, for the page after it. Left out,
 *   the first page.
 *
 * A value outside these answers 400 `validation_error` with a sentence for each in `errors`.
 */
export interface FundingHistoryQuery {
  groups?: readonly FundingHistoryGroup[];
  results?: readonly FundingHistoryResult[];
  from?: string;
  to?: string;
  target?: string;
  user?: string;
  tx?: string;
  order?: FundingHistoryOrder;
  limit?: number;
  cursor?: string;
}

/** The query string of a history request, with its `?`, or empty for the first page of everything. */
export function fundingHistorySearch(query: FundingHistoryQuery): string {
  const params = new URLSearchParams();
  if (query.groups && query.groups.length > 0) params.set('group', query.groups.join(','));
  if (query.results && query.results.length > 0) params.set('result', query.results.join(','));
  if (query.from) params.set('from', query.from);
  if (query.to) params.set('to', query.to);
  for (const name of ['target', 'user', 'tx'] as const) {
    const text = query[name]?.trim() ?? '';
    if (text !== '') params.set(name, text);
  }
  if (query.order && query.order !== 'newest') params.set('order', query.order);
  if (query.limit !== undefined && query.limit !== FUNDING_HISTORY_PAGE_SIZE) params.set('limit', String(query.limit));
  if (query.cursor) params.set('cursor', query.cursor);
  const search = params.toString();
  return search === '' ? '' : `?${search}`;
}

// ----------------------------------------------------------------- the line

/** The node a line is about: its id at the manager, and its label when the action was taken. */
export interface FundingHistoryNode {
  id: string;
  label: string;
}

/** The stamp a line is about. */
export interface FundingHistoryStamp {
  /** `0x` and 64 hex digits, lower case, whichever way the source keeps it. */
  batchId: string;
  /** The name a person gave it, which an archive stamp can have, or null. */
  label: string | null;
}

/** The units an amount is in. A view writes xBZZ from PLUR with 16 decimals and xDAI from wei with 18. */
export const FUNDING_HISTORY_UNITS = ['xBZZ', 'xDAI'] as const;
export type FundingHistoryUnit = (typeof FUNDING_HISTORY_UNITS)[number];

/** What an action moved or cost: base units as a decimal string, PLUR or wei, and the unit a view writes it in. */
export interface FundingHistoryAmount {
  value: string;
  unit: FundingHistoryUnit;
}

/**
 * Who took the action: a signed-in user, by the username they had then, or the admin on its own account, which is
 * stamp auto top-up and is named so.
 */
export interface FundingHistoryActor {
  kind: 'user' | 'system';
  name: string;
}

/** What the admin calls itself as an actor. */
export const FUNDING_HISTORY_SYSTEM_NAME = 'Auto top-up';

/** One step of a purchase, as its line's details list them, the earliest first. */
export interface FundingHistoryStep {
  at: string;
  /** What happened, in a sentence. */
  text: string;
}

/** What a line's details hold, by its kind: what opening the line shows beside the line itself. */
export interface FundingHistoryDetailByKind {
  wallet_send: {
    /** The send the transfer was part of. Transfers of one send share it. */
    bulkId: string;
    /** The node's wallet address the transfer went to, `0x` and 40 hex digits in lower case. */
    toAddress: string;
    state: FundingItemState;
    /** The block it was mined in, or null. */
    blockNumber: number | null;
  };
  stamp_buy: {
    /** What the batch was bought as: a rung's or a single-node stage's own, the catalogue's, or an archive stamp. */
    purpose: 'rung' | 'catalogue' | 'archive';
    depth: number;
    days: number;
    /** Null for an archive stamp, which is always immutable. */
    immutable: boolean | null;
    amountPerChunkPlur: string;
    /** The batch it was bought in place of, as {@link FundingHistoryStamp.batchId} is written, or null. */
    replacesBatchId: string | null;
    /** The purchase's own state: `buying`, `waiting_usable`, `restarting`, `moving`, `done`, `usable` or `failed`. */
    state: string;
    /** What the purchase went through, from the audit log: asked, bought, each stage restarted, released, done. */
    steps: FundingHistoryStep[];
  };
  stamp_topup: {
    /** The stamp operation the top-up was part of. */
    bulkId: string;
    /** The whole days it adds. */
    days: number;
    amountPerChunkPlur: string;
    /** The batch's depth when it was asked for. */
    depth: number;
    state: FundingItemState;
  };
  stamp_dilute: {
    bulkId: string;
    /** The depth it had, and the depth the dilution takes it to. */
    fromDepth: number;
    toDepth: number;
    state: FundingItemState;
  };
  chequebook_deposit: FundingHistoryChequebookDetail;
  chequebook_withdraw: FundingHistoryChequebookDetail;
  contract_approve: FundingHistoryContractDetail;
  contract_topup: FundingHistoryContractDetail;
  contract_deposit: FundingHistoryContractDetail;
  added_add: FundingHistoryAddedDetail;
  added_remove: FundingHistoryAddedDetail;
  added_label: FundingHistoryLabelDetail;
  added_comment: FundingHistoryCommentDetail;
  auto_topup_settings: {
    /** The numbers before this save: the save before it, or the defaults when it is the first. */
    before: AutoTopUpSettings;
    after: AutoTopUpSettings;
    /** The numbers that differ between the two, in the order of the settings. Empty for a save that changed none. */
    changed: (keyof AutoTopUpSettings)[];
  };
  auto_topup_mark: FundingHistoryMarksDetail;
  auto_topup_unmark: FundingHistoryMarksDetail;
  auto_topup_job: {
    job: AutoTopUpJob;
    /** True for a pause, false for a resume. */
    paused: boolean;
  };
  auto_topup_run: {
    /** `ran`, `unread` when the manager could not be read, `locked` when another backend was running the jobs, `idle`. */
    outcome: string;
    /** The jobs that ran, each with whether its run went through. Empty when none ran. */
    jobs: { job: AutoTopUpJob; ok: boolean }[];
  };
  notice: {
    channel: NotificationChannelKind;
    title: string;
    /** The notice's text, as the channel was handed it at its last try. */
    text: string;
    /** When the notice was raised. */
    raisedAt: string;
    /** How many times the channel was tried, and when it was tried first. The line's moment is the last try. */
    attempts: number;
    firstAt: string;
  };
  test_notice: {
    channel: NotificationChannelKind;
  };
}

/** A chequebook move's details. */
export interface FundingHistoryChequebookDetail {
  bulkId: string;
  /** The balance the move brings the chequebook to, and the balance it was worked out from, PLUR. */
  targetPlur: string;
  availablePlur: string;
  state: FundingItemState;
}

/** A contract call of the brand wallet's: what it called, and how it stands. */
export interface FundingHistoryContractDetail {
  /** The calls of one top-up or deposit share it. */
  bulkId: string;
  /**
   * The contract or chequebook the call went to, `0x` and 40 hex digits in lower case: the postage contract for an
   * approval and a top-up, the chequebook for a deposit.
   */
  toAddress: string;
  /** The PLUR per chunk a top-up adds, as its approval and its topUp name it; null for a deposit. */
  amountPerChunkPlur: string | null;
  state: FundingItemState;
  /** The block it was mined in, or null. */
  blockNumber: number | null;
}

/** A batch or a chequebook added to its tab, or taken off it. Nothing changes on the chain either way. */
export interface FundingHistoryAddedDetail {
  /** What was added: a batch of the Stamps tab, or a chequebook of the Chequebooks tab. */
  added: 'batch' | 'chequebook';
  /** The batch id, or the chequebook's address, `0x` and hex digits in lower case. */
  id: string;
}

/** An added batch or chequebook renamed: its label before and after. Nothing changes on the chain. */
export interface FundingHistoryLabelDetail extends FundingHistoryAddedDetail {
  /** The label it had before, and the label it has since. */
  previousLabel: string;
  label: string;
}

/** The comment of an added batch or chequebook as a change left it. Nothing changes on the chain. */
export interface FundingHistoryCommentDetail extends FundingHistoryAddedDetail {
  /** The comment as it was set, or null when the change cleared it. */
  comment: string | null;
}

/** The stamps a mark was put on or taken off. A line of one stamp names it as its `stamp` as well. */
export interface FundingHistoryMarksDetail {
  stamps: {
    /** As {@link FundingHistoryStamp.batchId} is written. */
    batchId: string;
    /** The node that held it, or null where the audit row keeps none. */
    nodeId: string | null;
  }[];
}

/** What every line holds, whatever its kind. */
export interface FundingHistoryLineBase {
  /**
   * What names the line, unique in the history and the same on every read: the source's name, a colon, and the row's
   * id there, such as `transfer:` and a request id, or `audit:` and a number.
   */
  id: string;
  /**
   * The line's moment, which the order, the range and the pages go by: when the action was asked for, and for a
   * notice when its channel was last tried.
   */
  at: string;
  /** The node it is about, or null: a notice, a change of the settings, an archive stamp's purchase. */
  node: FundingHistoryNode | null;
  /** The stamp it is about, or null: a send, a chequebook move, a purchase with no batch yet, several stamps at once. */
  stamp: FundingHistoryStamp | null;
  /** What it moved or cost, or null where no amount is kept: a dilution, a change of the settings, a notice. */
  amount: FundingHistoryAmount | null;
  actor: FundingHistoryActor;
  result: FundingHistoryResult;
  /** Why it failed, in the sentence the source kept, or null. */
  reason: string | null;
  /** Its transaction on Gnosis Chain, `0x` and 64 hex digits in lower case, or null where there is none. */
  txHash: string | null;
}

/** One line of the history: what every line holds, its kind, and the details of that kind. */
export type FundingHistoryLine = {
  [K in FundingHistoryKind]: FundingHistoryLineBase & { kind: K; detail: FundingHistoryDetailByKind[K] };
}[FundingHistoryKind];

/** `GET /api/funding/history`: one page of lines in the order asked for. */
export interface FundingHistoryView {
  lines: FundingHistoryLine[];
  /**
   * What to pass as `cursor` for the page after this one, or null when this page ends the history. Its text is the
   * backend's own. Lines that arrive while a person pages show on the first page of a new read, and no line shows on
   * two pages of one read.
   */
  nextCursor: string | null;
}
