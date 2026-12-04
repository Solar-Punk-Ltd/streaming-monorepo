import { NotificationSendError, type Channel, type ChannelFactory } from '@streaming-monorepo/notifications';
import {
  NOTIFICATION_WAIT_SECONDS,
  type Notice,
  type NotificationChannelKind,
} from '@streaming-monorepo/web2-admin-common';

import type { Logger } from '../Logger.js';

import type { NotificationChannelRow, NotificationStore, WaitingDeliveryRow } from './NotificationStore.js';
import type { NotifyOutcome, Notifier, OutgoingNotice, RetryOutcome } from './Notifier.js';
import type { SentNoticeStore, SentNoticeTry } from './SentNoticeStore.js';
import { ChannelSecretError, openChannelSecret } from './channelSecrets.js';

/**
 * The admin's {@link Notifier} (docs/architecture/notifications.md): it sends a notice on every channel that is on,
 * side by side, records on each how it went, and keeps a notice for each channel that could not take it while another
 * did. It decides nothing of what a notice says or when one goes out.
 *
 * Each try of a notice on a channel, in `notify` and in the retry of a waiting notice, also goes into the record of
 * sent notices that the Funding page's History tab reads (docs/architecture/funding-history.md, "Notices"). A try that
 * cannot be recorded is logged, and the send goes on as if it were.
 *
 * A channel is built for each send from its saved row: its secret is opened for that send and handed to the factory,
 * and nothing keeps it. With no key, as when `BRAND_WALLET_SECRET` is unset, a saved channel cannot be opened, and
 * each send on it fails with a sentence that says so.
 *
 * No log line, recorded error or outcome holds a secret: a failure is the sentence of a `NotificationSendError` or a
 * `ChannelSecretError`, which carry none, or a fixed sentence for anything else.
 */
export interface NotificationDispatcherOptions {
  store: NotificationStore;
  /** The key the channels' secrets are sealed under (`channelSecretKeyFrom`), or null when the admin has none. */
  key: Buffer | null;
  /** Builds a channel from its settings and its opened secret: the package's `channelFrom`, or a fake in a test. */
  channelFrom: ChannelFactory;
  logger: Pick<Logger, 'info' | 'warn'>;
  /** The clock a send is recorded at. */
  now?: () => Date;
  /** The record of sent notices. Absent in the tests that are not about it, and then no try is recorded. */
  sent?: SentNoticeStore;
}

/** `2026-11-25 14:10 UTC`. */
function momentText(at: Date): string {
  return `${at.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** The text of a notice a channel takes late: a line that says when it was raised, then the notice's own text. */
export function lateNoticeText(text: string, raisedAt: Date): string {
  return `Raised ${momentText(raisedAt)}. This channel could not take it then.\n\n${text}`;
}

/** A waiting notice's try on its channel, as the channel is handed it: with the line that says when it was raised. */
function waitingTry(delivery: WaitingDeliveryRow, at: Date, error: string | null): SentNoticeTry {
  return {
    channel: delivery.channel,
    title: delivery.title,
    text: lateNoticeText(delivery.text, delivery.raisedAt),
    subjects: delivery.subjects,
    raisedAt: delivery.raisedAt,
    at,
    error,
  };
}

/** Why a send failed, in a sentence that holds no secret. */
function failureSentence(kind: NotificationChannelKind, error: unknown): string {
  if (error instanceof NotificationSendError || error instanceof ChannelSecretError) return error.message;
  return `The ${kind} channel could not send the notice: an unexpected error.`;
}

export class NotificationDispatcher implements Notifier {
  private readonly store: NotificationStore;
  private readonly key: Buffer | null;
  private readonly channelFrom: ChannelFactory;
  private readonly logger: Pick<Logger, 'info' | 'warn'>;
  private readonly now: () => Date;
  private readonly sent: SentNoticeStore | null;

  constructor(options: NotificationDispatcherOptions) {
    this.store = options.store;
    this.key = options.key;
    this.channelFrom = options.channelFrom;
    this.logger = options.logger;
    this.now = options.now ?? (() => new Date());
    this.sent = options.sent ?? null;
  }

  async on(): Promise<boolean> {
    return (await this.store.channels()).some((channel) => channel.enabled);
  }

  async notify(notice: OutgoingNotice): Promise<NotifyOutcome> {
    const channels = (await this.store.channels()).filter((channel) => channel.enabled);
    const results = await Promise.all(
      channels.map(async (row) => ({
        kind: row.kind,
        error: await this.sendOn(row, { title: notice.title, text: notice.text }),
      })),
    );
    const at = this.now();
    const taken: NotificationChannelKind[] = [];
    const failed: NotifyOutcome['failed'] = [];
    for (const { kind, error } of results) {
      if (error === null) {
        taken.push(kind);
        await this.store.recordSent(kind, at);
      } else {
        failed.push({ kind, error });
        await this.store.recordFailed(kind, at, error);
        this.logger.warn(`[Notifications] the ${kind} channel could not take "${notice.title}": ${error}`);
      }
      const { title, text, subjects, raisedAt } = notice;
      await this.recordTry({ channel: kind, title, text, subjects, raisedAt, at, error });
    }
    if (taken.length > 0) {
      this.logger.info(`[Notifications] "${notice.title}" went out on ${taken.join(', ')}`);
      if (failed.length > 0) {
        await this.store.addWaiting(
          failed.map(({ kind, error }) => ({
            channel: kind,
            title: notice.title,
            text: notice.text,
            subjects: notice.subjects,
            raisedAt: notice.raisedAt,
            error,
          })),
        );
      }
    }
    return { notified: taken.length > 0, taken, failed };
  }

  /**
   * Drops the waiting notices raised `NOTIFICATION_WAIT_SECONDS` ago or more, the ones none of whose subjects stands,
   * and any whose channel is off, then tries the rest, the earliest raised first, each channel side by side. A channel
   * that fails a notice is tried no more in this run: its other notices wait for the next.
   */
  async retryWaiting(now: Date, stands: (subject: string) => boolean): Promise<RetryOutcome> {
    const rows = await this.store.waiting();
    if (rows.length === 0) return { sent: 0, dropped: 0, waiting: 0 };
    const channels = new Map((await this.store.channels()).map((channel) => [channel.kind, channel]));
    const oldest = now.getTime() - NOTIFICATION_WAIT_SECONDS * 1000;

    const drop: string[] = [];
    const byChannel = new Map<NotificationChannelKind, WaitingDeliveryRow[]>();
    for (const row of rows) {
      const channel = channels.get(row.channel);
      if (
        row.raisedAt.getTime() <= oldest ||
        !row.subjects.some((subject) => stands(subject)) ||
        channel === undefined ||
        !channel.enabled
      ) {
        drop.push(row.id);
        continue;
      }
      byChannel.set(row.channel, [...(byChannel.get(row.channel) ?? []), row]);
    }
    if (drop.length > 0) await this.store.removeWaiting(drop);

    const tries = await Promise.all(
      [...byChannel].map(([kind, waiting]) => this.retryOn(channels.get(kind)!, waiting, now)),
    );
    const sent = tries.reduce((sum, count) => sum + count, 0);
    return { sent, dropped: drop.length, waiting: rows.length - drop.length - sent };
  }

  /** Tries one channel's waiting notices in order until one fails. Answers how many it took. */
  private async retryOn(
    row: NotificationChannelRow,
    waiting: readonly WaitingDeliveryRow[],
    now: Date,
  ): Promise<number> {
    const opened = this.channelOf(row);
    if ('error' in opened) {
      await this.store.recordAttempt(waiting[0]!.id, opened.error);
      await this.store.recordFailed(row.kind, now, opened.error);
      await this.recordTry(waitingTry(waiting[0]!, now, opened.error));
      return 0;
    }
    let sent = 0;
    for (const delivery of waiting) {
      const tried = waitingTry(delivery, now, null);
      const error = await this.sendWith(opened.channel, row.kind, { title: tried.title, text: tried.text });
      if (error !== null) {
        await this.store.recordAttempt(delivery.id, error);
        await this.store.recordFailed(row.kind, now, error);
        await this.recordTry({ ...tried, error });
        this.logger.warn(`[Notifications] the ${row.kind} channel could not take "${delivery.title}" again: ${error}`);
        break;
      }
      await this.store.removeWaiting([delivery.id]);
      await this.store.recordSent(row.kind, now);
      await this.recordTry(tried);
      sent += 1;
    }
    if (sent > 0) this.logger.info(`[Notifications] ${sent} waiting notice(s) went out on ${row.kind}`);
    return sent;
  }

  /** Records one try of a notice on a channel. A try that cannot be recorded is logged, and stops nothing. */
  private async recordTry(tried: SentNoticeTry): Promise<void> {
    if (this.sent === null) return;
    try {
      await this.sent.recordTry(tried);
    } catch (error) {
      this.logger.warn(
        `[Notifications] the try of "${tried.title}" on the ${tried.channel} channel could not be recorded: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /** Sends one notice on a saved channel. Answers null once it took it, or why it could not. */
  private async sendOn(row: NotificationChannelRow, notice: Notice): Promise<string | null> {
    const opened = this.channelOf(row);
    if ('error' in opened) return opened.error;
    return this.sendWith(opened.channel, row.kind, notice);
  }

  private async sendWith(channel: Channel, kind: NotificationChannelKind, notice: Notice): Promise<string | null> {
    try {
      await channel.send(notice);
      return null;
    } catch (error) {
      return failureSentence(kind, error);
    }
  }

  /** The channel built from its row, its secret opened for it, or why it could not be. */
  private channelOf(row: NotificationChannelRow): { channel: Channel } | { error: string } {
    if (this.key === null) {
      return { error: `The ${row.kind} channel's secret cannot be opened: the admin has no BRAND_WALLET_SECRET.` };
    }
    try {
      const secret = openChannelSecret(row.kind, row.secret, this.key);
      const channel =
        row.kind === 'email'
          ? this.channelFrom({ kind: 'email', settings: row.settings, secret })
          : row.kind === 'slack'
            ? this.channelFrom({ kind: 'slack', settings: row.settings, secret })
            : this.channelFrom({ kind: 'telegram', settings: row.settings, secret });
      return { channel };
    } catch (error) {
      return { error: failureSentence(row.kind, error) };
    }
  }
}
