import type { NotificationChannelKind } from '@streaming-monorepo/web2-admin-common';

/** One try of a notice on one notification channel, as the dispatcher hands it over to be recorded. */
export interface SentNoticeTry {
  channel: NotificationChannelKind;
  title: string;
  text: string;
  /** What the notice tells of, in the names of whoever raised it. One or more. */
  subjects: readonly string[];
  /** When the notice was raised. */
  raisedAt: Date;
  /** When the channel was tried. */
  at: Date;
  /** Why the channel could not take it, in the sentence the channel's row keeps, or null once it took it. */
  error: string | null;
}

/** One row of `notification_sends`, migration 037: a notice on one channel, and how it went. */
export interface SentNoticeRow {
  /** The row's number, in decimal. */
  id: string;
  channel: NotificationChannelKind;
  title: string;
  text: string;
  subjects: string[];
  raisedAt: Date;
  /** `sent` once the channel took it, `failed` while it has not. */
  state: 'sent' | 'failed';
  /** Why the last try failed, or null once the channel took it. */
  error: string | null;
  /** How many times the channel was tried with it. */
  attempts: number;
  /** When it was tried first, and when it was tried last. */
  firstAt: Date;
  at: Date;
}

/** Where a page of the record starts: after the row of this moment and id, in the order asked for. */
export interface SentNoticeCursor {
  at: Date;
  id: string;
}

/** What a read of the record asks for. */
export interface SentNoticeQuery {
  /** The states to read, or null for both. */
  states: readonly SentNoticeRow['state'][] | null;
  /** The range of `at`: at `from` or after it, and before `to`. Null leaves that end open. */
  from: Date | null;
  to: Date | null;
  /** By `at`, then by `id` as a number: `newest` reads both downwards, `oldest` both upwards. */
  order: 'newest' | 'oldest';
  /** The most rows to answer, 1 or more. */
  limit: number;
  /** Null for the first page. */
  after: SentNoticeCursor | null;
}

/**
 * The record of every notice the admin sent on its notification channels: Postgres, migration 037, or memory in the
 * unit tests (docs/architecture/funding-history.md, "Notices"). The Funding page's History tab reads it; nothing
 * decides by it.
 *
 * The `NotificationDispatcher` writes it, at the two places a channel is tried with a notice:
 *
 * - `notify`, once for each channel that was on, where it records on the channel that it took the notice
 *   (`recordSent`) or why it could not (`recordFailed`);
 * - `retryOn`, once for each waiting notice it tries again on its channel, where it removes the one the channel took
 *   and counts the try that failed (`recordAttempt`).
 *
 * A test notice is recorded nowhere here: the audit log keeps it, as `notification.channel.test`. A write that fails is
 * logged and stops no send: the notices go out whether or not their record does.
 */
export interface SentNoticeStore {
  /**
   * Records one try, so that a notice has one row on a channel however many times it is tried. A try is found again
   * by what it tells of: its row is the channel's latest row with the same subjects, whatever their order, whose last
   * try is less than `NOTIFICATION_WAIT_SECONDS` before this one.
   *
   * - A try that failed is counted on that row when the row is `failed`: its `attempts` goes up by one, and its
   *   title, text, `raisedAt`, `error` and `at` become this try's. Any other failed try makes a row, `failed`, with
   *   `attempts` 1 and `firstAt` at `at`.
   * - A try the channel took turns that same `failed` row to `sent`, in the same way and with its `error` cleared.
   *   With no such row it makes one, `sent`, with `attempts` 1.
   *
   * So a notice no channel took, which its sender sends again every tick, and a notice that waits for a channel and
   * is tried again every tick, each stay one row, which ends `sent` or stays `failed` with its last error, whatever
   * other notices the channel is tried with meanwhile. A notice sent again after the channel took it, as a daily
   * repeat is, makes a new row, and so does a try a day or more after its row's last try.
   */
  recordTry(tried: SentNoticeTry): Promise<void>;
  /** The rows the query asks for, in its order, `limit` at most, after its cursor. */
  page(query: SentNoticeQuery): Promise<SentNoticeRow[]>;
}
