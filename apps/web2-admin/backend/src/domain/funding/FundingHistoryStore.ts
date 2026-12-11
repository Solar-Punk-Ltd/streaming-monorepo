import type {
  FundingHistoryKind,
  FundingHistoryLine,
  FundingHistoryOrder,
  FundingHistoryResult,
} from '@streaming-monorepo/web2-admin-common';

/**
 * Where a page of the history starts: after the line of this moment and id, in the order asked for. The route writes
 * it into the `nextCursor` it answers and reads it back from `cursor`, in a text of its own that a console passes on
 * as it is. A `cursor` that is not such a text answers 400 `validation_error`.
 */
export interface FundingHistoryCursor {
  at: Date;
  /** The line's id, `FundingHistoryLineBase.id`. */
  id: string;
}

/** What a read of the history asks one source for. */
export interface FundingHistorySourceQuery {
  /** The kinds of line to read: the ones the groups asked for show, every kind for no choice. One or more. */
  kinds: readonly FundingHistoryKind[];
  /** The results to read, or null for every result. */
  results: readonly FundingHistoryResult[] | null;
  /** The range of a line's moment: at `from` or after it, and before `to`. Null leaves that end open. */
  from: Date | null;
  to: Date | null;
  /**
   * Texts a line's target, executing user and transaction hash must hold, any case, or null for no search: the target
   * is the node's label and id, the stamp's batch id with `0x` and its label, and a send's wallet; the user is the
   * username, or the system's name for the admin's own. A line with nothing there matches no such text.
   */
  target: string | null;
  user: string | null;
  tx: string | null;
  order: FundingHistoryOrder;
  /** The most lines to answer, 1 or more. */
  limit: number;
  /** Null for the first page. */
  after: FundingHistoryCursor | null;
}

/**
 * One source of history lines. The history is read from several, each of which answers its own lines for the same
 * query, and the lines are merged by their order and cut to the page.
 *
 * `lines` answers the source's lines of the kinds, results and range asked for, in the order asked for, after the
 * cursor, and `limit` of them at most. The order is by a line's moment, then by its id as text, both downwards for
 * `newest` and both upwards for `oldest`, so two lines of one moment keep one order on every read and no line is on
 * two pages. A source asked for none of its kinds answers no line and reads nothing.
 */
export interface FundingHistorySource {
  /** The kinds of line this source holds. */
  readonly kinds: readonly FundingHistoryKind[];
  lines(query: FundingHistorySourceQuery): Promise<FundingHistoryLine[]>;
}

/**
 * The history's lines from the admin's own journals and its audit log, in Postgres
 * (docs/architecture/funding-history.md, "Where each line is read from"). It is a read alone: it writes nothing, and
 * the journals stay the record their own tabs go by.
 *
 * | Kind                                        | Read from                                                          |
 * | ------------------------------------------- | ------------------------------------------------------------------ |
 * | `wallet_send`                               | `funding_transfers`, a line for each `xdai` or `xbzz` row          |
 * | `contract_approve`, `contract_topup`        | `funding_transfers`, its `postage_approve` and `postage_topup`     |
 * | `contract_deposit`                          | `funding_transfers`, its `chequebook_deposit`                      |
 * | `stamp_topup`, `stamp_dilute`               | `funding_stamp_operations`, by its `kind`                          |
 * | `chequebook_deposit`, `chequebook_withdraw` | `funding_chequebook_operations`, by its `direction`                |
 * | `stamp_buy`                                 | `batch_purchases` and `archive_stamp_purchases`                    |
 * | `added_add`, `added_remove`                 | `audit_log`, `funding.added.add` and `.remove`                     |
 * | `added_label`                               | `audit_log`, `funding.added.label`                                 |
 * | `added_comment`                             | `audit_log`, `funding.added.comment`                               |
 * | `auto_topup_settings`                       | `audit_log`, `funding.auto_topup.settings`                         |
 * | `auto_topup_mark`, `auto_topup_unmark`      | `audit_log`, `funding.auto_topup.mark` and `.unmark`               |
 * | `auto_topup_job`, `auto_topup_run`          | `audit_log`, `funding.auto_topup.job` and `.run`                   |
 * | `test_notice`                               | `audit_log`, `notification.channel.test`                           |
 *
 * A line's id is its source's name, a colon and the row's id: `transfer:`, `stamp:`, `chequebook:`, `purchase:`,
 * `archive-purchase:` and `audit:`. Its moment is the row's `created_at`, `started_at` or `at`.
 *
 * - **The actor** is a user by the name the row kept, or the system, named `FUNDING_HISTORY_SYSTEM_NAME`, for a row
 *   whose `requested_by_kind` or `actor_kind` is `system`.
 * - **A batch id** is answered as `0x` and 64 hex digits in lower case; the purchases keep theirs without the `0x`.
 * - **A settings line's `before`** is the settings of the `funding.auto_topup.settings` row before it, or
 *   `AUTO_TOPUP_DEFAULTS` for the first, whatever the filters and the page.
 * - **A purchase's steps** are the audit rows that name it in `details.purchaseId`, `funding.purchase.*` and
 *   `archive.purchase.*`, the earliest first, each worded as a sentence.
 * - **Run jobs now** is `done` when it ran and every job's run went through, and `failed` otherwise, its reason the
 *   manager's problem, the jobs that did not go through, or that another backend was running the jobs.
 * - **A test notice** is `done` when its row says it was sent, and `failed` with the row's error otherwise.
 *
 * The `notice` lines come from the `SentNoticeStore`, through a source of their own.
 */
export type FundingJournalHistory = FundingHistorySource;
