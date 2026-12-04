/**
 * The admin's notifier: a notice goes out on every channel that is on, side by side; each channel's outcome is
 * recorded; a notice another channel took waits for the one that failed, and is tried again with a line that says when
 * it was raised, until it is a day old or nothing it tells of stands. Unit test on the in-memory store and a fake
 * channel factory. `pnpm test`. Every secret here is made up for the test.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  NotificationSendError,
  type Channel,
  type ChannelConfig,
  type ChannelFactory,
} from '@streaming-monorepo/notifications';
import {
  NOTIFICATION_WAIT_SECONDS,
  type Notice,
  type NotificationChannelKind,
} from '@streaming-monorepo/web2-admin-common';

import type { OperatorActor } from '../../src/domain/actor.js';
import { NotificationDispatcher, lateNoticeText } from '../../src/domain/notifications/NotificationDispatcher.js';
import { NotificationService } from '../../src/domain/notifications/NotificationService.js';
import type { OutgoingNotice } from '../../src/domain/notifications/Notifier.js';
import type { SentNoticeStore } from '../../src/domain/notifications/SentNoticeStore.js';
import { channelSecretKeyFrom, sealChannelSecret } from '../../src/domain/notifications/channelSecrets.js';

import { InMemoryAuditLog } from './support/fakes.js';
import { InMemoryNotificationStore, InMemorySentNoticeStore } from './support/notificationFakes.js';

const KEY = channelSecretKeyFrom('ab'.repeat(32));
const SECRETS = {
  email: 'xkeysib-made-up-for-the-test',
  slack: 'https://hooks.slack.com/services/T000/B000/made-up-for-the-test',
  telegram: `1234567890:${'A'.repeat(35)}`,
} as const;
const SETTINGS = {
  email: {
    provider: 'brevo' as const,
    senderAddress: 'alerts@example.com',
    senderName: '',
    recipients: ['ops@example.com'],
  },
  slack: {},
  telegram: { chatId: '-1001234567890' },
};

const NOW = new Date('2026-11-25T12:00:00Z');
const HOUR_MS = 3600 * 1000;

type Behaviour = 'take' | 'fail' | 'throw';

/** A channel factory whose channels take or refuse as told, and record what they were built from and sent. */
class FakeChannels {
  behaviour: Record<NotificationChannelKind, Behaviour> = { email: 'take', slack: 'take', telegram: 'take' };
  readonly configs: ChannelConfig[] = [];
  readonly sent: { kind: NotificationChannelKind; notice: Notice }[] = [];
  /** What a channel's send waits on before it answers, by kind. */
  readonly gates = new Map<NotificationChannelKind, () => Promise<void>>();

  readonly factory: ChannelFactory = (config) => {
    this.configs.push(config);
    const channel: Channel = {
      kind: config.kind,
      send: async (notice) => {
        this.sent.push({ kind: config.kind, notice });
        await this.gates.get(config.kind)?.();
        switch (this.behaviour[config.kind]) {
          case 'take':
            return;
          case 'fail':
            throw new NotificationSendError(`The ${config.kind} service answered 500: down for the test.`, {
              status: 500,
            });
          case 'throw':
            throw new Error(`boom with ${config.secret}`);
        }
      },
    };
    return channel;
  };
}

function logger() {
  const lines: string[] = [];
  const write = (...args: unknown[]) => {
    lines.push(args.join(' '));
  };
  return { lines, info: write, warn: write };
}

async function save(store: InMemoryNotificationStore, ...kinds: NotificationChannelKind[]): Promise<void> {
  for (const kind of kinds) {
    const secret = sealChannelSecret(kind, SECRETS[kind], KEY);
    if (kind === 'email') await store.saveChannel({ kind, settings: SETTINGS.email, secret }, 'operator', NOW);
    if (kind === 'slack') await store.saveChannel({ kind, settings: SETTINGS.slack, secret }, 'operator', NOW);
    if (kind === 'telegram') await store.saveChannel({ kind, settings: SETTINGS.telegram, secret }, 'operator', NOW);
  }
}

function setUp(options: { key?: Buffer | null; sent?: SentNoticeStore; now?: () => Date } = {}) {
  const store = new InMemoryNotificationStore();
  const channels = new FakeChannels();
  const log = logger();
  const dispatcher = new NotificationDispatcher({
    store,
    key: options.key === undefined ? KEY : options.key,
    channelFrom: channels.factory,
    logger: log,
    now: options.now ?? (() => NOW),
    sent: options.sent,
  });
  return { store, channels, log, dispatcher };
}

function notice(overrides: Partial<OutgoingNotice> = {}): OutgoingNotice {
  return {
    title: 'Stamp auto top-up: a top-up failed',
    text: 'The catalogue batch could not be topped up.',
    raisedAt: NOW,
    subjects: ['auto-top-up/warning/topup_failed/0x01'],
    ...overrides,
  };
}

describe('NotificationDispatcher.on', () => {
  it('is off with no channel saved, and with every saved channel switched off', async () => {
    const { store, dispatcher } = setUp();
    assert.equal(await dispatcher.on(), false);
    await save(store, 'slack');
    await store.setEnabled('slack', false);
    assert.equal(await dispatcher.on(), false);
  });

  it('is on once one saved channel is', async () => {
    const { store, dispatcher } = setUp();
    await save(store, 'slack', 'telegram');
    await store.setEnabled('slack', false);
    assert.equal(await dispatcher.on(), true);
  });
});

describe('NotificationDispatcher.notify', () => {
  it('with no channel on, sends nothing, keeps nothing and answers not notified', async () => {
    const { store, channels, dispatcher } = setUp();
    await save(store, 'email');
    await store.setEnabled('email', false);
    const outcome = await dispatcher.notify(notice());
    assert.deepEqual(outcome, { notified: false, taken: [], failed: [] });
    assert.equal(channels.sent.length, 0);
    assert.equal(store.waitingRows.length, 0);
  });

  it('sends the title and the text on every channel that is on, built from its settings and its opened secret', async () => {
    const { store, channels, dispatcher } = setUp();
    await save(store, 'email', 'slack', 'telegram');
    await store.setEnabled('slack', false);
    const outcome = await dispatcher.notify(notice());

    assert.deepEqual(outcome, { notified: true, taken: ['email', 'telegram'], failed: [] });
    assert.deepEqual(
      channels.configs.map((config) => [config.kind, config.secret, config.settings]),
      [
        ['email', SECRETS.email, SETTINGS.email],
        ['telegram', SECRETS.telegram, SETTINGS.telegram],
      ],
    );
    for (const sent of channels.sent) {
      assert.deepEqual(sent.notice, {
        title: 'Stamp auto top-up: a top-up failed',
        text: 'The catalogue batch could not be topped up.',
      });
    }
    assert.deepEqual(store.channelRows.get('email')?.lastSentAt, NOW);
    assert.deepEqual(store.channelRows.get('telegram')?.lastSentAt, NOW);
    assert.equal(store.channelRows.get('slack')?.lastSentAt, null);
    assert.equal(store.waitingRows.length, 0);
  });

  it('calls the channels side by side, so one that is slow holds up none of the others', async () => {
    const { store, channels, dispatcher } = setUp();
    await save(store, 'email', 'telegram');
    // Email, called first, answers only once Telegram has been called: one after the other, it would never answer.
    let telegramCalled!: () => void;
    const called = new Promise<void>((resolve) => {
      telegramCalled = resolve;
    });
    channels.gates.set('email', async () => {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          called,
          new Promise<void>((_, reject) => {
            timer = setTimeout(() => reject(new Error('called one after the other')), 1000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    });
    channels.gates.set('telegram', async () => telegramCalled());
    const outcome = await dispatcher.notify(notice());
    assert.deepEqual(outcome.taken, ['email', 'telegram']);
  });

  it('keeps the notice for a channel that failed while another took it, with its subjects and when it was raised', async () => {
    const { store, channels, dispatcher } = setUp();
    await save(store, 'email', 'slack', 'telegram');
    channels.behaviour.slack = 'fail';
    const raisedAt = new Date(NOW.getTime() - HOUR_MS);
    const subjects = ['auto-top-up/warning/wallet_xbzz/', 'auto-top-up/warning/topup_failed/0x01'];
    const outcome = await dispatcher.notify(notice({ raisedAt, subjects }));

    const error = 'The slack service answered 500: down for the test.';
    assert.deepEqual(outcome, { notified: true, taken: ['email', 'telegram'], failed: [{ kind: 'slack', error }] });
    assert.equal(store.channelRows.get('slack')?.lastError, error);
    assert.deepEqual(store.channelRows.get('slack')?.lastErrorAt, NOW);
    assert.deepEqual(
      store.waitingRows.map(({ id: _id, ...row }) => row),
      [
        {
          channel: 'slack',
          title: 'Stamp auto top-up: a top-up failed',
          text: 'The catalogue batch could not be topped up.',
          subjects,
          raisedAt,
          attempts: 1,
          lastError: error,
        },
      ],
    );
  });

  it('keeps nothing when no channel took the notice, and records why on each', async () => {
    const { store, channels, dispatcher } = setUp();
    await save(store, 'email', 'telegram');
    channels.behaviour.email = 'fail';
    channels.behaviour.telegram = 'fail';
    const outcome = await dispatcher.notify(notice());
    assert.equal(outcome.notified, false);
    assert.deepEqual(
      outcome.failed.map((failure) => failure.kind),
      ['email', 'telegram'],
    );
    assert.equal(store.waitingRows.length, 0);
    assert.match(store.channelRows.get('email')?.lastError ?? '', /email service answered 500/);
    assert.match(store.channelRows.get('telegram')?.lastError ?? '', /telegram service answered 500/);
  });

  it('clears the error a channel recorded once it takes a notice', async () => {
    const { store, channels, dispatcher } = setUp();
    await save(store, 'telegram');
    channels.behaviour.telegram = 'fail';
    await dispatcher.notify(notice());
    channels.behaviour.telegram = 'take';
    await dispatcher.notify(notice());
    assert.equal(store.channelRows.get('telegram')?.lastError, null);
  });

  it('words an unexpected error in a fixed sentence, so no secret reaches the row, the outcome or the log', async () => {
    const { store, channels, log, dispatcher } = setUp();
    await save(store, 'slack', 'telegram');
    channels.behaviour.telegram = 'throw';
    const outcome = await dispatcher.notify(notice());

    const error = 'The telegram channel could not send the notice: an unexpected error.';
    assert.deepEqual(outcome.failed, [{ kind: 'telegram', error }]);
    assert.equal(store.channelRows.get('telegram')?.lastError, error);
    assert.equal(store.waitingRows[0]?.lastError, error);
    const everything = JSON.stringify({ outcome, rows: [...store.channelRows.values()], log: log.lines });
    for (const secret of Object.values(SECRETS)) assert.equal(everything.includes(secret), false);
  });

  it('with no key, builds no channel and fails each in a sentence that names BRAND_WALLET_SECRET', async () => {
    const { store, channels, dispatcher } = setUp({ key: null });
    await save(store, 'email');
    const outcome = await dispatcher.notify(notice());
    assert.equal(outcome.notified, false);
    assert.equal(channels.configs.length, 0);
    assert.match(outcome.failed[0]?.error ?? '', /BRAND_WALLET_SECRET/);
  });

  it('fails a channel whose secret does not open under the key', async () => {
    const { store, channels, dispatcher } = setUp({ key: channelSecretKeyFrom('cd'.repeat(32)) });
    await save(store, 'email');
    const outcome = await dispatcher.notify(notice());
    assert.equal(outcome.notified, false);
    assert.equal(channels.configs.length, 0);
    assert.match(outcome.failed[0]?.error ?? '', /does not open/);
  });
});

describe('NotificationDispatcher.retryWaiting', () => {
  /** Email took a notice and Telegram could not: it waits for Telegram. */
  async function waitingForTelegram(subjects: readonly string[], raisedAt = NOW) {
    const setup = setUp();
    await save(setup.store, 'email', 'telegram');
    setup.channels.behaviour.telegram = 'fail';
    await setup.dispatcher.notify(notice({ subjects, raisedAt }));
    setup.channels.behaviour.telegram = 'take';
    setup.channels.sent.length = 0;
    return setup;
  }

  it('sends a waiting notice on its channel alone, with a first line that says when it was raised', async () => {
    const raisedAt = new Date(NOW.getTime() - 2 * HOUR_MS);
    const { store, channels, dispatcher } = await waitingForTelegram(['a'], raisedAt);
    const later = new Date(NOW.getTime() + 10 * 60 * 1000);
    const outcome = await dispatcher.retryWaiting(later, () => true);

    assert.deepEqual(outcome, { sent: 1, dropped: 0, waiting: 0 });
    assert.deepEqual(channels.sent, [
      {
        kind: 'telegram',
        notice: {
          title: 'Stamp auto top-up: a top-up failed',
          text:
            'Raised 2026-11-25 10:00 UTC. This channel could not take it then.\n\n' +
            'The catalogue batch could not be topped up.',
        },
      },
    ]);
    assert.equal(store.waitingRows.length, 0);
    assert.deepEqual(store.channelRows.get('telegram')?.lastSentAt, later);
    assert.equal(store.channelRows.get('telegram')?.lastError, null);
  });

  it('drops a notice a day old or more, and tries one just under', async () => {
    const old = await waitingForTelegram(['a']);
    const dayOn = new Date(NOW.getTime() + NOTIFICATION_WAIT_SECONDS * 1000);
    assert.deepEqual(await old.dispatcher.retryWaiting(dayOn, () => true), { sent: 0, dropped: 1, waiting: 0 });
    assert.equal(old.store.waitingRows.length, 0);
    assert.equal(old.channels.sent.length, 0);

    const young = await waitingForTelegram(['a']);
    const justUnder = new Date(NOW.getTime() + NOTIFICATION_WAIT_SECONDS * 1000 - 1000);
    assert.deepEqual(await young.dispatcher.retryWaiting(justUnder, () => true), { sent: 1, dropped: 0, waiting: 0 });
  });

  it('tries a notice while any of its subjects stands, and drops one none of whose subjects does', async () => {
    const standing = await waitingForTelegram(['first', 'second']);
    assert.deepEqual(await standing.dispatcher.retryWaiting(NOW, (subject) => subject === 'second'), {
      sent: 1,
      dropped: 0,
      waiting: 0,
    });

    const gone = await waitingForTelegram(['first', 'second']);
    assert.deepEqual(await gone.dispatcher.retryWaiting(NOW, () => false), { sent: 0, dropped: 1, waiting: 0 });
    assert.equal(gone.channels.sent.length, 0);
    assert.equal(gone.store.waitingRows.length, 0);
  });

  it('counts a failed try on the notice and the channel, and tries that channel no more in the run', async () => {
    const { store, channels, dispatcher } = await waitingForTelegram(['a']);
    channels.behaviour.telegram = 'fail';
    await dispatcher.notify(notice({ title: 'A second notice', subjects: ['b'] }));
    channels.sent.length = 0;

    const later = new Date(NOW.getTime() + 10 * 60 * 1000);
    const outcome = await dispatcher.retryWaiting(later, () => true);
    assert.deepEqual(outcome, { sent: 0, dropped: 0, waiting: 2 });
    assert.equal(channels.sent.length, 1);
    const [first, second] = await store.waiting();
    assert.equal(first?.attempts, 2);
    assert.equal(second?.attempts, 1);
    assert.deepEqual(store.channelRows.get('telegram')?.lastErrorAt, later);
  });

  it('never sends a notice again on a channel that took it', async () => {
    const { channels, dispatcher } = await waitingForTelegram(['a']);
    await dispatcher.retryWaiting(NOW, () => true);
    await dispatcher.retryWaiting(NOW, () => true);
    assert.deepEqual(
      channels.sent.map((sent) => sent.kind),
      ['telegram'],
    );
  });

  it('drops a waiting notice whose channel is off', async () => {
    const { store, channels, dispatcher } = await waitingForTelegram(['a']);
    // A row the switch did not drop, as a store written by another backend at the same moment could leave.
    store.channelRows.set('telegram', { ...store.channelRows.get('telegram')!, enabled: false });
    assert.deepEqual(await dispatcher.retryWaiting(NOW, () => true), { sent: 0, dropped: 1, waiting: 0 });
    assert.equal(channels.sent.length, 0);
  });

  it('answers nothing done with no notice waiting', async () => {
    const { dispatcher } = setUp();
    assert.deepEqual(await dispatcher.retryWaiting(NOW, () => true), { sent: 0, dropped: 0, waiting: 0 });
  });
});

describe('the record of sent notices', () => {
  const SUBJECTS = ['auto-top-up/warning/wallet_xbzz/', 'auto-top-up/warning/topup_failed/0x01'];

  function minutesOn(minutes: number): Date {
    return new Date(NOW.getTime() + minutes * 60 * 1000);
  }

  /** A dispatcher over a record in memory, on a clock the test moves with `at`. */
  function recording() {
    const sent = new InMemorySentNoticeStore();
    let clock = NOW;
    const setup = setUp({ sent, now: () => clock });
    return {
      ...setup,
      sent,
      at: (moment: Date) => {
        clock = moment;
      },
    };
  }

  it('records a row for each channel that was on: sent, or failed with its reason', async () => {
    const { store, channels, sent, dispatcher } = recording();
    await save(store, 'email', 'slack', 'telegram');
    await store.setEnabled('slack', false);
    channels.behaviour.telegram = 'fail';
    const raisedAt = new Date(NOW.getTime() - HOUR_MS);
    await dispatcher.notify(notice({ raisedAt, subjects: SUBJECTS }));

    const row = {
      title: 'Stamp auto top-up: a top-up failed',
      text: 'The catalogue batch could not be topped up.',
      subjects: SUBJECTS,
      raisedAt,
      attempts: 1,
      firstAt: NOW,
      at: NOW,
    };
    assert.deepEqual(
      sent.rows.map(({ id: _id, ...recorded }) => recorded),
      [
        { ...row, channel: 'email', state: 'sent', error: null },
        {
          ...row,
          channel: 'telegram',
          state: 'failed',
          error: 'The telegram service answered 500: down for the test.',
        },
      ],
    );
  });

  it('counts a notice a channel failed and then took on one row, with attempts 2', async () => {
    const { store, channels, sent, dispatcher } = recording();
    await save(store, 'email', 'telegram');
    channels.behaviour.telegram = 'fail';
    await dispatcher.notify(notice({ subjects: SUBJECTS }));
    channels.behaviour.telegram = 'take';
    await dispatcher.retryWaiting(minutesOn(10), () => true);

    const telegram = sent.rows.filter((row) => row.channel === 'telegram');
    assert.equal(telegram.length, 1);
    assert.equal(telegram[0]?.state, 'sent');
    assert.equal(telegram[0]?.error, null);
    assert.equal(telegram[0]?.attempts, 2);
    assert.deepEqual(telegram[0]?.firstAt, NOW);
    assert.deepEqual(telegram[0]?.at, minutesOn(10));
    assert.equal(telegram[0]?.text, lateNoticeText('The catalogue batch could not be topped up.', NOW));
    assert.equal(sent.rows.filter((row) => row.channel === 'email').length, 1);
  });

  it('counts a retry that failed, and one whose channel could not be opened, on that same row', async () => {
    const { store, channels, log, sent, dispatcher } = recording();
    await save(store, 'email', 'telegram');
    channels.behaviour.telegram = 'fail';
    await dispatcher.notify(notice({ subjects: SUBJECTS }));
    await dispatcher.retryWaiting(minutesOn(10), () => true);
    const keyless = new NotificationDispatcher({
      store,
      key: null,
      channelFrom: channels.factory,
      logger: log,
      now: () => minutesOn(20),
      sent,
    });
    await keyless.retryWaiting(minutesOn(20), () => true);

    const telegram = sent.rows.filter((row) => row.channel === 'telegram');
    assert.equal(telegram.length, 1);
    assert.equal(telegram[0]?.state, 'failed');
    assert.equal(telegram[0]?.attempts, 3);
    assert.match(telegram[0]?.error ?? '', /BRAND_WALLET_SECRET/);
    assert.deepEqual(telegram[0]?.at, minutesOn(20));
  });

  it('counts a notice no channel took and that its sender sends again on the one row each channel has of it', async () => {
    const { store, channels, sent, dispatcher, at } = recording();
    await save(store, 'email', 'telegram');
    channels.behaviour.email = 'fail';
    channels.behaviour.telegram = 'fail';
    await dispatcher.notify(notice({ subjects: SUBJECTS }));
    at(minutesOn(10));
    await dispatcher.notify(notice({ raisedAt: minutesOn(10), subjects: [...SUBJECTS].reverse() }));

    assert.deepEqual(
      sent.rows.map((row) => [row.channel, row.state, row.attempts, row.raisedAt, row.firstAt, row.at]),
      [
        ['email', 'failed', 2, minutesOn(10), NOW, minutesOn(10)],
        ['telegram', 'failed', 2, minutesOn(10), NOW, minutesOn(10)],
      ],
    );

    channels.behaviour.email = 'take';
    channels.behaviour.telegram = 'take';
    at(minutesOn(20));
    await dispatcher.notify(notice({ raisedAt: minutesOn(20), subjects: SUBJECTS }));
    assert.deepEqual(
      sent.rows.map((row) => [row.channel, row.state, row.attempts, row.error]),
      [
        ['email', 'sent', 3, null],
        ['telegram', 'sent', 3, null],
      ],
    );
  });

  it('records a notice sent again after its channel took it, as a daily repeat is, on a new row', async () => {
    const { store, sent, dispatcher, at } = recording();
    await save(store, 'telegram');
    await dispatcher.notify(notice({ subjects: SUBJECTS }));
    at(minutesOn(24 * 60));
    await dispatcher.notify(notice({ raisedAt: minutesOn(24 * 60), subjects: SUBJECTS }));

    assert.deepEqual(
      sent.rows.map((row) => [row.state, row.attempts, row.at]),
      [
        ['sent', 1, NOW],
        ['sent', 1, minutesOn(24 * 60)],
      ],
    );
  });

  it('sends and keeps as before when the record cannot be written, and logs each try it lost', async () => {
    const broken: SentNoticeStore = {
      recordTry: async () => {
        throw new Error('the database did not answer');
      },
      page: async () => [],
    };
    const plain = setUp();
    const failing = setUp({ sent: broken });
    for (const { store, channels } of [plain, failing]) {
      await save(store, 'email', 'telegram');
      channels.behaviour.telegram = 'fail';
    }

    assert.deepEqual(await failing.dispatcher.notify(notice()), await plain.dispatcher.notify(notice()));
    assert.deepEqual(failing.store.waitingRows, plain.store.waitingRows);
    assert.equal(failing.channels.sent.length, 2);
    failing.channels.behaviour.telegram = 'take';
    assert.deepEqual(await failing.dispatcher.retryWaiting(minutesOn(10), () => true), {
      sent: 1,
      dropped: 0,
      waiting: 0,
    });

    const lost = failing.log.lines.filter((line) => line.includes('could not be recorded'));
    assert.equal(lost.length, 3, 'email and Telegram in the notice, Telegram in the retry');
    assert.match(lost[0] ?? '', /the database did not answer/);
  });

  it('keeps one row for each of two notices waiting for a channel, retried in either order, and turns each sent when the channel takes it', async () => {
    const coming = { title: 'Stamp auto top-up: 1 top-up coming up', subjects: ['auto-top-up/coming/0x01'] };
    const warnings = { title: 'Stamp auto top-up: 2 new warnings', subjects: SUBJECTS };
    // A channel's waiting notices are tried the earliest raised first: here in the order they were sent, then the
    // other way round. A try that fails ends the channel's retry for the tick, so the second waits a tick more.
    for (const firstRaisedFirst of [true, false]) {
      const { store, channels, sent, dispatcher } = recording();
      await save(store, 'email', 'telegram');
      channels.behaviour.telegram = 'fail';
      const earlier = new Date(NOW.getTime() - 2 * HOUR_MS);
      const later = new Date(NOW.getTime() - HOUR_MS);
      await dispatcher.notify(notice({ ...coming, raisedAt: firstRaisedFirst ? earlier : later }));
      await dispatcher.notify(notice({ ...warnings, raisedAt: firstRaisedFirst ? later : earlier }));
      await dispatcher.retryWaiting(minutesOn(10), () => true);
      channels.behaviour.telegram = 'take';
      await dispatcher.retryWaiting(minutesOn(20), () => true);

      const telegram = sent.rows.filter((row) => row.channel === 'telegram');
      assert.deepEqual(
        telegram.map((row) => [row.title, row.state, row.attempts]),
        [
          [coming.title, 'sent', firstRaisedFirst ? 3 : 2],
          [warnings.title, 'sent', firstRaisedFirst ? 2 : 3],
        ],
      );
    }
  });

  it('keeps one row for each of two notices no channel took, sent again together', async () => {
    const { store, channels, sent, dispatcher, at } = recording();
    await save(store, 'email', 'telegram');
    channels.behaviour.email = 'fail';
    channels.behaviour.telegram = 'fail';
    const coming = { title: 'Stamp auto top-up: 1 top-up coming up', subjects: ['auto-top-up/coming/0x01'] };
    const warnings = { title: 'Stamp auto top-up: 2 new warnings', subjects: SUBJECTS };
    await dispatcher.notify(notice(coming));
    await dispatcher.notify(notice(warnings));
    at(minutesOn(10));
    await dispatcher.notify(notice({ ...coming, raisedAt: minutesOn(10) }));
    await dispatcher.notify(notice({ ...warnings, raisedAt: minutesOn(10) }));

    assert.deepEqual(
      sent.rows.map((row) => [row.channel, row.title, row.state, row.attempts]),
      [
        ['email', coming.title, 'failed', 2],
        ['telegram', coming.title, 'failed', 2],
        ['email', warnings.title, 'failed', 2],
        ['telegram', warnings.title, 'failed', 2],
      ],
    );
  });

  it("makes a new row for a try a day or more after its row's last try, and counts one just under a day", async () => {
    const { store, channels, sent, dispatcher, at } = recording();
    await save(store, 'telegram');
    channels.behaviour.telegram = 'fail';
    await dispatcher.notify(notice({ subjects: SUBJECTS }));
    const underADay = new Date(NOW.getTime() + NOTIFICATION_WAIT_SECONDS * 1000 - 1000);
    at(underADay);
    await dispatcher.notify(notice({ subjects: SUBJECTS }));
    const aDayOn = new Date(underADay.getTime() + NOTIFICATION_WAIT_SECONDS * 1000);
    at(aDayOn);
    await dispatcher.notify(notice({ subjects: SUBJECTS }));

    assert.deepEqual(
      sent.rows.map((row) => [row.attempts, row.firstAt, row.at]),
      [
        [2, NOW, underADay],
        [1, aDayOn, aDayOn],
      ],
    );
  });

  it("gives the daily repeat of warnings whose first notice still waits for a channel that notice's row, and the first notice a second row once its retry goes out", async () => {
    const { store, channels, sent, dispatcher, at } = recording();
    await save(store, 'email', 'telegram');
    channels.behaviour.telegram = 'fail';
    await dispatcher.notify(notice({ title: 'Stamp auto top-up: 2 new warnings', text: 'Fresh.', subjects: SUBJECTS }));
    const repeatAt = minutesOn(20 * 60);
    at(repeatAt);
    channels.behaviour.telegram = 'take';
    const repeat = { title: 'Stamp auto top-up: 2 warnings still standing', text: 'Still standing.' };
    await dispatcher.notify(notice({ ...repeat, raisedAt: repeatAt, subjects: [...SUBJECTS].reverse() }));

    const shared = sent.rows.filter((row) => row.channel === 'telegram');
    assert.deepEqual(
      shared.map((row) => [row.title, row.text, row.state, row.attempts, row.firstAt, row.at]),
      [[repeat.title, repeat.text, 'sent', 2, NOW, repeatAt]],
      "the repeat shares the waiting notice's row, and turns it sent with its own text",
    );

    await dispatcher.retryWaiting(minutesOn(20 * 60 + 10), () => true);
    assert.deepEqual(
      sent.rows.filter((row) => row.channel === 'telegram').map((row) => [row.text, row.state, row.attempts]),
      [
        [repeat.text, 'sent', 2],
        [lateNoticeText('Fresh.', NOW), 'sent', 1],
      ],
    );
  });

  it('records no test notice', async () => {
    const { store, channels, sent, dispatcher } = recording();
    await save(store, 'telegram');
    const service = new NotificationService({
      store,
      secretKey: KEY,
      channelFrom: channels.factory,
      audit: new InMemoryAuditLog(),
      now: () => NOW.getTime(),
    });
    const alice: OperatorActor = {
      kind: 'operator',
      userId: '00000000-0000-4000-8000-0000000000a1',
      username: 'alice',
    };
    const tested = await service.test(alice, 'telegram');
    assert.equal(tested.sent, true);
    assert.equal(channels.sent.length, 1);
    assert.deepEqual(sent.rows, []);

    await dispatcher.notify(notice());
    assert.equal(sent.rows.length, 1, 'a notice through the dispatcher is recorded beside it');
  });
});

describe('lateNoticeText', () => {
  it('puts the moment the notice was raised in front of its text', () => {
    assert.equal(
      lateNoticeText('Body.', new Date('2026-11-24T08:05:59Z')),
      'Raised 2026-11-24 08:05 UTC. This channel could not take it then.\n\nBody.',
    );
  });
});
