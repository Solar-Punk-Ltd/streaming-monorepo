/**
 * The alert job of stamp auto top-up: the alerts it records and clears, the "top-ups coming up" notice and its
 * once-a-day rule, the warnings it raises, words anew, clears and sends notices of, the waiting notices it has tried
 * again, and a notice no channel took. Unit test over a store in memory and a notifier that records what it is handed,
 * and once over the notification dispatcher with fake channels. `pnpm test`.
 *
 * Addresses are fixtures the leak gate allows (`scripts/public-leaks/allow.json`).
 */
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

import {
  AUTO_TOPUP_DEFAULTS,
  SECONDS_PER_DAY,
  autoTopUpStampPlan,
  type AutoTopUpSettings,
  type FundingPostage,
} from '@streaming-monorepo/web2-admin-common';

import type { FundingBatch, FundingInventory, FundingNode } from '@streaming-monorepo/contracts';
import { NotificationSendError, type ChannelFactory } from '@streaming-monorepo/notifications';

import {
  AutoTopUpAlertJob,
  alertJobInputOf,
  alertReadingOf,
  chequebookNodesOf,
  type AlertChequebookNode,
  type AlertJobHistory,
  type AlertJobInput,
  type AlertStampNode,
  type AlertStampReading,
} from '../../src/domain/funding/AutoTopUpAlertJob.js';
import {
  autoTopUpComingSubject,
  autoTopUpWarningSubject,
  type AutoTopUpAlert,
  type AutoTopUpWarningKey,
  type AutoTopUpWarningRow,
} from '../../src/domain/funding/StampAutoTopUpStore.js';
import type { NotifyOutcome, Notifier, OutgoingNotice, RetryOutcome } from '../../src/domain/notifications/Notifier.js';

import type { FundingStampRow } from '../../src/domain/funding/FundingStampRepository.js';
import { markedStampsOf, type AutoTopUpTickContext } from '../../src/domain/funding/autoTopUpJobs.js';
import { NotificationDispatcher } from '../../src/domain/notifications/NotificationDispatcher.js';
import { channelSecretKeyFrom, sealChannelSecret } from '../../src/domain/notifications/channelSecrets.js';

import { InMemoryStampAutoTopUpStore } from './support/autoTopUpFakes.js';
import { InMemoryNotificationStore } from './support/notificationFakes.js';
import {
  BATCH_CATALOGUE,
  BATCH_STAGE,
  NODE_A,
  NODE_CATALOGUE,
  WALLET_A as FAKE_WALLET_A,
  InMemoryFundingStampStore,
  fundingBatch,
  stampInventory,
} from './support/fundingFakes.js';

const DAY = SECONDS_PER_DAY;
const HOUR = 3600;
const XBZZ = 10n ** 16n;
const XDAI = 10n ** 18n;

const BRAND = '0x1234567890123456789012345678901234567890';
const WALLET_A = '0x1111111111111111111111111111111111111111';
const WALLET_B = '0x2222222222222222222222222222222222222222';
const BATCH_1 = `0x${'b1'.repeat(32)}`;
const BATCH_2 = `0x${'c2'.repeat(32)}`;
const BATCH_3 = `0x${'d3'.repeat(32)}`;

/** 24000 PLUR a chunk a block, 5-second blocks: 7 days of a depth-20 batch cost about 0.3 xBZZ. */
const POSTAGE: FundingPostage = { pricePerChunkPerBlockPlur: '24000', blockSeconds: 5, minimumValidityBlocks: 17_280 };

const T0 = new Date('2026-11-24T12:00:00.000Z');

function at(seconds: number): Date {
  return new Date(T0.getTime() + seconds * 1000);
}

/**
 * A notifier with one channel, email, that records each notice it takes, and fails while `failWith` is set. It records
 * each call to try the waiting notices again, with what stood then.
 */
class RecordingNotifier implements Notifier {
  isOn = true;
  failWith: string | null = null;
  sent: OutgoingNotice[] = [];
  retries: { now: Date; stands: (subject: string) => boolean }[] = [];
  async on(): Promise<boolean> {
    return this.isOn;
  }
  async notify(notice: OutgoingNotice): Promise<NotifyOutcome> {
    if (!this.isOn) return { notified: false, taken: [], failed: [] };
    if (this.failWith !== null) {
      return { notified: false, taken: [], failed: [{ kind: 'email', error: this.failWith }] };
    }
    this.sent.push(notice);
    return { notified: true, taken: ['email'], failed: [] };
  }
  async retryWaiting(now: Date, stands: (subject: string) => boolean): Promise<RetryOutcome> {
    this.retries.push({ now, stands });
    return { sent: 0, dropped: 0, waiting: 0 };
  }
}

const silent = { info: () => undefined, warn: () => undefined };

function node(
  nodeId: string,
  walletAddress: string,
  xbzz: bigint,
  xdai: bigint,
  pin: AlertStampNode['pin'] = 'pinned',
): AlertStampNode {
  return {
    nodeId,
    label: `${nodeId} label`,
    walletAddress,
    xbzzPlur: xbzz.toString(),
    xdaiWei: xdai.toString(),
    pin,
    contract: false,
  };
}

function stampName(batchId: string, nodeLabel = 'node-a label') {
  return { batchId, title: `Stage ${batchId.slice(2, 4)}`, nodeLabel };
}

function operable(batchId: string, ttlSeconds: number, holder: AlertStampNode, depth = 20): AlertStampReading {
  return { state: 'operable', name: stampName(batchId, holder.label), depth, ttlSeconds, node: holder };
}

function unreadOf(batchId: string): AlertStampReading {
  return { state: 'unread', name: stampName(batchId), ttlSeconds: null, reason: "node-a label can't be read" };
}

function plan(ttlSeconds: number, settings: AutoTopUpSettings = AUTO_TOPUP_DEFAULTS, depth = 20) {
  return autoTopUpStampPlan({ depth, ttlSeconds }, settings, POSTAGE);
}

/** The defaults, a rich brand wallet, and these readings. */
function input(
  readings: Record<string, AlertStampReading>,
  now: Date,
  extra: Partial<AlertJobInput> = {},
): AlertJobInput {
  return {
    now,
    settings: AUTO_TOPUP_DEFAULTS,
    postage: POSTAGE,
    brandWallet: { address: BRAND, xbzzPlur: (100n * XBZZ).toString(), xdaiWei: XDAI.toString() },
    walletJobPaused: false,
    readings: new Map(Object.entries(readings)),
    estimateDepths: Object.values(readings).flatMap((reading) => (reading.state === 'operable' ? [reading.depth] : [])),
    settingsSavedAt: null,
    confirmedTopUps: new Map(),
    chequebookNodes: [],
    ...extra,
  };
}

/** No numbers saved and no confirmed top-up. */
const NO_HISTORY: AlertJobHistory = { settingsSavedAt: null, confirmedTopUps: new Map() };

const RICH = node('node-a', WALLET_A, 100n * XBZZ, XDAI);

let store: InMemoryStampAutoTopUpStore;
let notifier: RecordingNotifier;
let job: AutoTopUpAlertJob;

/** One run over these readings, for the marks the store holds. */
async function run(given: AlertJobInput) {
  return job.runReadings(given, await store.marks());
}

function alertOf(batchId: string): AutoTopUpAlert | null {
  return store.markRows.get(batchId)?.alert ?? null;
}

function warningOf(kind: AutoTopUpWarningKey['kind'], batchId: string | null = null): AutoTopUpWarningRow | undefined {
  return store.warningRows.find((row) => row.kind === kind && row.batchId === batchId);
}

beforeEach(async () => {
  store = new InMemoryStampAutoTopUpStore();
  notifier = new RecordingNotifier();
  job = new AutoTopUpAlertJob(store, notifier, silent);
  await store.mark(
    [
      { batchId: BATCH_1, nodeId: 'node-a', nodeLabel: 'node-a label' },
      { batchId: BATCH_2, nodeId: 'node-a', nodeLabel: 'node-a label' },
    ],
    'operator',
    T0,
  );
});

describe('the alert job records an alert', () => {
  it('for a stamp within two look-aheads of the threshold, and sends nothing until one turns upcoming', async () => {
    const outcome = await run(input({ [BATCH_1]: operable(BATCH_1, 8.5 * DAY, RICH) }, T0));
    const expected = plan(8.5 * DAY);
    assert.deepEqual(alertOf(BATCH_1), {
      days: 7,
      costPlur: expected.costPlur,
      costWithMarginPlur: expected.costWithMarginPlur,
      sendPlur: '0',
      gasSend: false,
      recordedAt: T0,
      alertedAt: null,
    });
    assert.equal(notifier.sent.length, 0);
    assert.equal(outcome.ok, true);
    assert.match(outcome.outcome, /^1 of 2 marked stamps has a top-up coming, 1 alert recorded/);
  });

  it('sends "top-ups coming up" when one turns upcoming, listing every listed one, and counts them given', async () => {
    await run(
      input({ [BATCH_1]: operable(BATCH_1, 7.5 * DAY, RICH), [BATCH_2]: operable(BATCH_2, 8.5 * DAY, RICH) }, T0),
    );
    assert.equal(notifier.sent.length, 1);
    const notice = notifier.sent[0]!;
    assert.equal(notice.title, '[Funding] 2 stamp top-ups coming up');
    assert.deepEqual(notice.subjects, [autoTopUpComingSubject(BATCH_1), autoTopUpComingSubject(BATCH_2)]);
    assert.equal(notice.raisedAt, T0);
    assert.match(
      notice.text,
      /^- Stage b1 \(node-a label\): 7 d 12 h left, due 25 Nov 00:00 UTC\. \+7 days for 0\.30 xBZZ\. Node has enough\.\n/,
    );
    assert.match(notice.text, /\n- Stage c2 \(node-a label\): 8 d 12 h left, .* Node has enough\.\n/);
    assert.match(notice.text, /\nBrand wallet: 100\.00 xBZZ, 1\.00 xDAI\. Enough\.\n/);
    assert.equal(alertOf(BATCH_1)?.alertedAt, T0);
    assert.equal(alertOf(BATCH_2)?.alertedAt, T0);
    assert.equal(store.noticesRow.lastComingAt, T0);
  });

  it('sends that notice at most once a day, and lists in the next one what the last one did not', async () => {
    await run(input({ [BATCH_1]: operable(BATCH_1, 7.5 * DAY, RICH) }, T0));
    await run(
      input(
        { [BATCH_1]: operable(BATCH_1, 7.25 * DAY, RICH), [BATCH_2]: operable(BATCH_2, 7.6 * DAY, RICH) },
        at(6 * HOUR),
      ),
    );
    assert.equal(notifier.sent.length, 1);
    assert.equal(alertOf(BATCH_2)?.alertedAt, null);
    await run(
      input({ [BATCH_1]: operable(BATCH_1, 6.5 * DAY, RICH), [BATCH_2]: operable(BATCH_2, 6.6 * DAY, RICH) }, at(DAY)),
    );
    assert.equal(notifier.sent.length, 2);
    assert.equal(notifier.sent[1]!.title, '[Funding] 1 stamp top-up coming up');
    assert.match(notifier.sent[1]!.text, /Stage c2/);
    assert.doesNotMatch(notifier.sent[1]!.text, /Stage b1/);
    assert.equal(alertOf(BATCH_2)?.alertedAt?.getTime(), at(DAY).getTime());
  });

  describe('sends it within the day', () => {
    it('for a stamp already due whose alert was not given', async () => {
      await run(input({ [BATCH_1]: operable(BATCH_1, 7.5 * DAY, RICH) }, T0));
      await run(
        input(
          { [BATCH_1]: operable(BATCH_1, 7.25 * DAY, RICH), [BATCH_2]: operable(BATCH_2, 6.5 * DAY, RICH) },
          at(6 * HOUR),
        ),
      );
      assert.equal(notifier.sent.length, 2);
      assert.equal(notifier.sent[1]!.title, '[Funding] 1 stamp top-up coming up');
      assert.match(notifier.sent[1]!.text, /Stage c2/);
      assert.equal(alertOf(BATCH_2)?.alertedAt?.getTime(), at(6 * HOUR).getTime());
      assert.equal(store.noticesRow.lastComingAt?.getTime(), at(6 * HOUR).getTime());
    });

    it('at the first run after the numbers are saved', async () => {
      await run(input({ [BATCH_1]: operable(BATCH_1, 7.5 * DAY, RICH) }, T0));
      // Under the new numbers the stamp with 9.5 days left is within a look-ahead of its top-up.
      const saved = {
        settings: { ...AUTO_TOPUP_DEFAULTS, topUpUnderDays: 9, topUpToDays: 16 },
        settingsSavedAt: at(HOUR),
      };
      await run(
        input(
          { [BATCH_1]: operable(BATCH_1, 7.4 * DAY, RICH), [BATCH_2]: operable(BATCH_2, 9.5 * DAY, RICH) },
          at(2 * HOUR),
          saved,
        ),
      );
      assert.equal(notifier.sent.length, 2);
      assert.match(notifier.sent[1]!.text, /Stage c2/);
      assert.equal(alertOf(BATCH_2)?.alertedAt?.getTime(), at(2 * HOUR).getTime());
    });

    it('at the first run after a stamp is marked', async () => {
      await run(input({ [BATCH_1]: operable(BATCH_1, 7.5 * DAY, RICH) }, T0));
      await store.mark([{ batchId: BATCH_3, nodeId: 'node-a', nodeLabel: 'node-a label' }], 'operator', at(HOUR));
      await run(
        input(
          { [BATCH_1]: operable(BATCH_1, 7.4 * DAY, RICH), [BATCH_3]: operable(BATCH_3, 7.6 * DAY, RICH) },
          at(2 * HOUR),
        ),
      );
      assert.equal(notifier.sent.length, 2);
      assert.match(notifier.sent[1]!.text, /Stage d3/);
      assert.equal(alertOf(BATCH_3)?.alertedAt?.getTime(), at(2 * HOUR).getTime());
    });

    it('but not for a stamp that turned upcoming as time passed, with the numbers saved before the last notice', async () => {
      const history = { settingsSavedAt: at(-HOUR) };
      await run(input({ [BATCH_1]: operable(BATCH_1, 7.5 * DAY, RICH) }, T0, history));
      await run(
        input(
          { [BATCH_1]: operable(BATCH_1, 7.25 * DAY, RICH), [BATCH_2]: operable(BATCH_2, 7.6 * DAY, RICH) },
          at(6 * HOUR),
          history,
        ),
      );
      assert.equal(notifier.sent.length, 1);
      assert.equal(alertOf(BATCH_2)?.alertedAt, null);
    });
  });

  it('with no channel on, counts an alert given when it is recorded, and sends nothing', async () => {
    notifier.isOn = false;
    const outcome = await run(input({ [BATCH_1]: operable(BATCH_1, 7.5 * DAY, RICH) }, T0));
    assert.equal(notifier.sent.length, 0);
    assert.equal(alertOf(BATCH_1)?.alertedAt, T0);
    assert.equal(outcome.ok, true);
    assert.match(outcome.outcome, /no notification channel is on/);
  });

  it('names what the brand wallet sends a short node, and when', async () => {
    await run(input({ [BATCH_1]: operable(BATCH_1, 7.5 * DAY, node('node-a', WALLET_A, 0n, 0n)) }, T0));
    const alert = alertOf(BATCH_1)!;
    assert.equal(alert.sendPlur, plan(7.5 * DAY).costWithMarginPlur);
    assert.equal(alert.gasSend, true);
    assert.match(
      notifier.sent[0]!.text,
      /\n {2}node-a label is short: the brand wallet sends it [\d.]+ xBZZ and 0\.01 xDAI for gas from 25 Nov 12:00 UTC\.\n/,
    );
  });

  it('says a send goes without waiting when a stamp has under two look-aheads left', async () => {
    await run(input({ [BATCH_1]: operable(BATCH_1, 1.5 * DAY, node('node-a', WALLET_A, 0n, XDAI)) }, T0));
    assert.match(
      notifier.sent[0]!.text,
      /node-a label is short: the brand wallet sends it [\d.]+ xBZZ without waiting, as a stamp has under 2 d left\./,
    );
  });

  it('says the wallet job is paused, or that the node waits for its address to be confirmed', async () => {
    const short = node('node-a', WALLET_A, 0n, XDAI);
    await run(input({ [BATCH_1]: operable(BATCH_1, 7.5 * DAY, short) }, T0, { walletJobPaused: true }));
    assert.match(
      notifier.sent[0]!.text,
      /node-a label is short [\d.]+ xBZZ, and the wallet job is paused: fund it on Funding → Balance/,
    );
    store.noticesRow.lastComingAt = null;
    await store.setAlert(BATCH_1, null);
    const unconfirmed = node('node-a', WALLET_A, 0n, XDAI, 'changed');
    await run(input({ [BATCH_1]: operable(BATCH_1, 7.5 * DAY, unconfirmed) }, at(HOUR)));
    assert.match(
      notifier.sent[1]!.text,
      /node-a label is short [\d.]+ xBZZ, and its address isn't confirmed: confirm it on Funding → Balance\./,
    );
  });

  it('records a new alert, to be given afresh, when the node lacks more than the alert said', async () => {
    const short = node('node-a', WALLET_A, 0n, XDAI);
    await run(input({ [BATCH_1]: operable(BATCH_1, 7.5 * DAY, short) }, T0));
    const first = alertOf(BATCH_1)!;
    const dearer = { ...POSTAGE, pricePerChunkPerBlockPlur: '30000' };
    await run(input({ [BATCH_1]: operable(BATCH_1, 7.25 * DAY, short) }, at(6 * HOUR), { postage: dearer }));
    const second = alertOf(BATCH_1)!;
    assert.ok(BigInt(second.sendPlur) > BigInt(first.sendPlur));
    assert.equal(second.recordedAt.getTime(), at(6 * HOUR).getTime());
    assert.equal(second.alertedAt, null);
    await run(input({ [BATCH_1]: operable(BATCH_1, 7.2 * DAY, short) }, at(7 * HOUR), { postage: dearer }));
    assert.deepEqual(alertOf(BATCH_1), second, 'a lack within what the alert said keeps it');
  });

  it('clears the alert of a stamp healthy again, and of one that expired', async () => {
    await run(
      input({ [BATCH_1]: operable(BATCH_1, 7.5 * DAY, RICH), [BATCH_2]: operable(BATCH_2, 7.5 * DAY, RICH) }, T0),
    );
    await run(
      input(
        { [BATCH_1]: operable(BATCH_1, 14 * DAY, RICH), [BATCH_2]: { state: 'expired', name: stampName(BATCH_2) } },
        at(HOUR),
      ),
    );
    assert.equal(alertOf(BATCH_1), null);
    assert.equal(alertOf(BATCH_2), null);
  });

  it('leaves the alert of a stamp it could not read, or one waiting to be usable', async () => {
    await run(
      input({ [BATCH_1]: operable(BATCH_1, 7.5 * DAY, RICH), [BATCH_2]: operable(BATCH_2, 7.5 * DAY, RICH) }, T0),
    );
    const alerts = [alertOf(BATCH_1), alertOf(BATCH_2)];
    await run(
      input({ [BATCH_1]: unreadOf(BATCH_1), [BATCH_2]: { state: 'waiting', name: stampName(BATCH_2) } }, at(HOUR)),
    );
    assert.deepEqual([alertOf(BATCH_1), alertOf(BATCH_2)], alerts);
  });
});

describe('an alert covers one top-up', () => {
  /** Under 3 days, to 5, a day ahead: a stamp under 5 days is listed, and one topped up to the level stays listed. */
  const UNDER_3_TO_5: AutoTopUpSettings = {
    ...AUTO_TOPUP_DEFAULTS,
    topUpUnderDays: 3,
    topUpToDays: 5,
    lookAheadDays: 1,
  };
  const UNDER_3_TO_4: AutoTopUpSettings = { ...UNDER_3_TO_5, topUpToDays: 4 };
  const SHORT = node('node-a', WALLET_A, 0n, XDAI);
  const SHORT_OF_GAS = node('node-a', WALLET_A, 0n, 0n);

  /** The figures the plan gives now. */
  function planned(ttlSeconds: number, settings: AutoTopUpSettings) {
    const { days, costPlur, costWithMarginPlur } = plan(ttlSeconds, settings);
    return { days, costPlur, costWithMarginPlur };
  }

  function figures(alert: AutoTopUpAlert | null) {
    return alert === null
      ? null
      : { days: alert.days, costPlur: alert.costPlur, costWithMarginPlur: alert.costWithMarginPlur };
  }

  describe('a top-up confirmed after the alert', () => {
    it('gives a stamp still listed fresh figures, to be given afresh', async () => {
      await run(input({ [BATCH_1]: operable(BATCH_1, 2.5 * DAY, RICH) }, T0, { settings: UNDER_3_TO_5 }));
      assert.equal(alertOf(BATCH_1)?.days, 2);
      assert.equal(alertOf(BATCH_1)?.alertedAt, T0, 'given');

      const confirmedTopUps = new Map([[BATCH_1, at(50 * 60)]]);
      await run(
        input({ [BATCH_1]: operable(BATCH_1, 4.9 * DAY, RICH) }, at(HOUR), { settings: UNDER_3_TO_5, confirmedTopUps }),
      );
      const alert = alertOf(BATCH_1)!;
      assert.deepEqual(figures(alert), planned(4.9 * DAY, UNDER_3_TO_5));
      assert.equal(alert.recordedAt.getTime(), at(HOUR).getTime());
      assert.equal(alert.alertedAt, null, 'the next top-up, to be given afresh');
    });

    it('takes no figures from a reading made before the top-up was confirmed, and takes them at the next run', async () => {
      await run(input({ [BATCH_1]: operable(BATCH_1, 2.5 * DAY, RICH) }, T0, { settings: UNDER_3_TO_5 }));
      const before = alertOf(BATCH_1);

      const confirmedTopUps = new Map([[BATCH_1, at(HOUR + 5 * 60)]]);
      await run(
        input({ [BATCH_1]: operable(BATCH_1, 2.45 * DAY, RICH) }, at(HOUR), {
          settings: UNDER_3_TO_5,
          confirmedTopUps,
        }),
      );
      assert.deepEqual(alertOf(BATCH_1), before, 'the reading may not hold the top-up yet');

      await run(
        input({ [BATCH_1]: operable(BATCH_1, 4.9 * DAY, RICH) }, at(HOUR + 10 * 60), {
          settings: UNDER_3_TO_5,
          confirmedTopUps,
        }),
      );
      const alert = alertOf(BATCH_1)!;
      assert.deepEqual(figures(alert), planned(4.9 * DAY, UNDER_3_TO_5));
      assert.equal(alert.recordedAt.getTime(), at(HOUR + 10 * 60).getTime());
      assert.equal(alert.alertedAt, null);
    });
  });

  describe('the numbers saved after the alert', () => {
    it('give fresh figures, and keep the notice given while the send does not grow', async () => {
      await run(input({ [BATCH_1]: operable(BATCH_1, 3.5 * DAY, RICH) }, T0, { settings: UNDER_3_TO_5 }));
      assert.equal(alertOf(BATCH_1)?.days, 2);
      assert.equal(alertOf(BATCH_1)?.alertedAt, T0);

      await run(
        input({ [BATCH_1]: operable(BATCH_1, 3.45 * DAY, RICH) }, at(HOUR), {
          settings: UNDER_3_TO_4,
          settingsSavedAt: at(30 * 60),
        }),
      );
      const alert = alertOf(BATCH_1)!;
      assert.deepEqual(figures(alert), planned(3.45 * DAY, UNDER_3_TO_4));
      assert.equal(alert.days, 1);
      assert.equal(alert.recordedAt.getTime(), at(HOUR).getTime());
      assert.equal(alert.alertedAt, T0, 'the notice given covers a send that did not grow');
    });

    it('give fresh figures to be given afresh when the send grows, or a gas send is added', async () => {
      await run(input({ [BATCH_1]: operable(BATCH_1, 3.5 * DAY, SHORT) }, T0, { settings: UNDER_3_TO_4 }));
      const first = alertOf(BATCH_1)!;
      assert.equal(first.alertedAt, T0);

      await run(
        input({ [BATCH_1]: operable(BATCH_1, 3.45 * DAY, SHORT) }, at(HOUR), {
          settings: UNDER_3_TO_5,
          settingsSavedAt: at(30 * 60),
        }),
      );
      const grown = alertOf(BATCH_1)!;
      assert.ok(BigInt(grown.sendPlur) > BigInt(first.sendPlur));
      assert.equal(grown.alertedAt?.getTime(), at(HOUR).getTime(), 'given afresh, by a new notice at this run');
      assert.equal(notifier.sent.length, 2);

      await run(
        input({ [BATCH_1]: operable(BATCH_1, 3.4 * DAY, SHORT_OF_GAS) }, at(3 * HOUR), {
          settings: UNDER_3_TO_4,
          settingsSavedAt: at(150 * 60),
        }),
      );
      const gas = alertOf(BATCH_1)!;
      assert.ok(BigInt(gas.sendPlur) <= BigInt(grown.sendPlur), 'the send is within the last one');
      assert.equal(gas.gasSend, true);
      assert.equal(gas.days, 1);
      assert.equal(gas.alertedAt?.getTime(), at(3 * HOUR).getTime(), 'the notice given named no gas: a new one went');
      assert.equal(notifier.sent.length, 3);
    });
  });

  it('keeps an alert recorded after the last save and the last confirmed top-up', async () => {
    const history = { settingsSavedAt: at(-HOUR), confirmedTopUps: new Map([[BATCH_1, at(-30 * 60)]]) };
    await run(input({ [BATCH_1]: operable(BATCH_1, 3.5 * DAY, RICH) }, T0, { settings: UNDER_3_TO_5, ...history }));
    const recorded = alertOf(BATCH_1);
    assert.equal(recorded?.recordedAt, T0);
    await run(
      input({ [BATCH_1]: operable(BATCH_1, 2.9 * DAY, RICH) }, at(14 * HOUR), { settings: UNDER_3_TO_5, ...history }),
    );
    assert.deepEqual(alertOf(BATCH_1), recorded);
  });
});

describe('the alert job keeps the warnings', () => {
  it('raises the brand wallet low on xBZZ under the monthly estimate, sends its notice at once, clears it once covered', async () => {
    const poor = { address: BRAND, xbzzPlur: XBZZ.toString(), xdaiWei: XDAI.toString() };
    await run(input({ [BATCH_1]: operable(BATCH_1, 10 * DAY, RICH) }, T0, { brandWallet: poor }));
    const warning = warningOf('wallet_xbzz')!;
    assert.match(
      warning.message,
      /^Brand wallet low on xBZZ\n1\.00 xBZZ left; a month of top-ups needs \d+\.\d{2} \(lasts about \d+ days\)\.\n/,
    );
    assert.match(
      warning.message,
      /\nSend at least \d+\.\d{2} xBZZ to 0x1234567890123456789012345678901234567890 on Gnosis Chain\.$/,
    );
    assert.equal(notifier.sent.length, 1);
    assert.equal(notifier.sent[0]!.title, '[Funding] Brand wallet low on xBZZ');
    assert.deepEqual(notifier.sent[0]!.subjects, [autoTopUpWarningSubject({ kind: 'wallet_xbzz', batchId: null })]);
    assert.equal(warning.notifiedAt, T0);
    await run(input({ [BATCH_1]: operable(BATCH_1, 10 * DAY, RICH) }, at(HOUR)));
    assert.equal(warningOf('wallet_xbzz'), undefined);
  });

  it('raises the brand wallet low on xDAI under the threshold', async () => {
    const dry = { address: BRAND, xbzzPlur: (100n * XBZZ).toString(), xdaiWei: (XDAI / 20n).toString() };
    await run(input({ [BATCH_1]: operable(BATCH_1, 10 * DAY, RICH) }, T0, { brandWallet: dry }));
    assert.match(
      warningOf('wallet_xdai')!.message,
      /^Brand wallet low on xDAI\n0\.05 xDAI left \(warning at 0\.10\)\./,
    );
  });

  it('keeps a wallet warning as it stands while the balance could not be read', async () => {
    const dry = { address: BRAND, xbzzPlur: (100n * XBZZ).toString(), xdaiWei: (XDAI / 20n).toString() };
    await run(input({}, T0, { brandWallet: dry }));
    await run(input({}, at(HOUR), { brandWallet: { address: BRAND, xbzzPlur: null, xdaiWei: null } }));
    assert.ok(warningOf('wallet_xdai'));
  });

  it('sends the standing warnings again together once a day', async () => {
    const dry = { address: BRAND, xbzzPlur: XBZZ.toString(), xdaiWei: (XDAI / 20n).toString() };
    const readings = { [BATCH_1]: operable(BATCH_1, 10 * DAY, RICH) };
    await run(input(readings, T0, { brandWallet: dry }));
    assert.equal(notifier.sent.length, 1);
    assert.equal(notifier.sent[0]!.title, '[Funding] 2 new warnings');
    await run(input(readings, at(12 * HOUR), { brandWallet: dry }));
    assert.equal(notifier.sent.length, 1, 'no repeat within a day');
    await run(input(readings, at(DAY), { brandWallet: dry }));
    assert.equal(notifier.sent.length, 2);
    const repeat = notifier.sent[1]!;
    assert.equal(repeat.title, '[Funding] 2 warnings still open');
    assert.match(repeat.text, /^- Brand wallet low on xBZZ, since 24 Nov 12:00 UTC\n/);
    assert.match(
      repeat.text,
      /\n- Brand wallet low on xDAI, since 24 Nov 12:00 UTC\nDetails on Funding → Auto top-up\.\n$/,
    );
    assert.equal(store.noticesRow.lastRepeatAt?.getTime(), at(DAY).getTime());
    await run(input(readings, at(DAY + HOUR), { brandWallet: dry }));
    assert.equal(notifier.sent.length, 2);
  });

  it('raises a marked stamp that expired, sends its notice once and never again, and clears it once it reads again', async () => {
    const expired: AlertStampReading = { state: 'expired', name: stampName(BATCH_1) };
    await run(input({ [BATCH_1]: expired }, T0));
    assert.match(
      warningOf('stamp_expired', BATCH_1)!.message,
      /^Stamp expired: Stage b1\nOn node-a label, batch 0xb1b1…b1b1\. It can't be topped up\.\nBuy a new one/,
    );
    assert.equal(notifier.sent[0]!.title, '[Funding] Stamp expired: Stage b1');
    await run(input({ [BATCH_1]: expired }, at(2 * DAY)));
    assert.equal(notifier.sent.length, 1);
    await run(input({ [BATCH_1]: operable(BATCH_1, 10 * DAY, RICH) }, at(3 * DAY)));
    assert.equal(warningOf('stamp_expired', BATCH_1), undefined);
  });

  it('raises a failed top-up for a stamp with a top-up coming whose node is unread for an hour', async () => {
    await run(input({ [BATCH_1]: operable(BATCH_1, 7.5 * DAY, RICH) }, T0));
    await run(input({ [BATCH_1]: unreadOf(BATCH_1) }, at(10 * 60)));
    assert.equal(store.markRows.get(BATCH_1)!.unreadSince?.getTime(), at(10 * 60).getTime());
    assert.equal(warningOf('topup_failed', BATCH_1), undefined, 'not within the hour');
    await run(input({ [BATCH_1]: unreadOf(BATCH_1) }, at(70 * 60)));
    assert.match(
      warningOf('topup_failed', BATCH_1)!.message,
      /^Top-up failed: Stage b1\nTime left unread\. node-a label can't be read, for an hour or more\.\nCheck node-a label; top the stamp up on Funding → Stamps once it reads\.$/,
    );
    await run(input({ [BATCH_1]: operable(BATCH_1, 14 * DAY, RICH) }, at(80 * 60)));
    assert.equal(store.markRows.get(BATCH_1)!.unreadSince, null);
    assert.equal(warningOf('topup_failed', BATCH_1), undefined, 'cleared once it is no longer due');
  });

  it('raises a failed top-up for a due stamp on a short node an hour after it fell due, with the wallet job paused', async () => {
    const short = node('node-a', WALLET_A, 0n, XDAI);
    await run(input({ [BATCH_1]: operable(BATCH_1, 7 * DAY - 30 * 60, short) }, T0, { walletJobPaused: true }));
    assert.equal(warningOf('topup_failed', BATCH_1), undefined);
    await run(input({ [BATCH_1]: operable(BATCH_1, 7 * DAY - 61 * 60, short) }, at(HOUR), { walletJobPaused: true }));
    assert.match(
      warningOf('topup_failed', BATCH_1)!.message,
      /^Top-up failed: Stage b1\n6 d 22 h left\. node-a label is short of xBZZ and the wallet job is paused\.\nFund node-a label on Funding → Balance, or resume the wallet job on Funding → Auto top-up\.$/,
    );
  });

  it('clears a failed top-up another job raised once the stamp is topped up', async () => {
    await store.raiseWarning({ kind: 'topup_failed', batchId: BATCH_1 }, 'The operation failed.', T0);
    await run(input({ [BATCH_1]: operable(BATCH_1, 6.5 * DAY, RICH) }, at(HOUR)));
    assert.ok(warningOf('topup_failed', BATCH_1), 'stands while the stamp is due');
    await run(input({ [BATCH_1]: operable(BATCH_1, 14 * DAY, RICH) }, at(2 * HOUR)));
    assert.equal(warningOf('topup_failed', BATCH_1), undefined);
  });
});

describe("the alert job warns of a node's low chequebook", () => {
  /** A node the manager lists, whose chequebook can pay out this much, has none, or could not be read. */
  function chequebookNode(
    nodeId: string,
    chequebook: bigint | 'none' | 'unread',
    over: Partial<AlertChequebookNode> = {},
  ): AlertChequebookNode {
    return {
      nodeId,
      label: `${nodeId} label`,
      gateway: false,
      added: false,
      chequebook:
        typeof chequebook === 'bigint'
          ? { state: 'read', availablePlur: chequebook.toString() }
          : { state: chequebook },
      ...over,
    };
  }

  function lowOf(nodeId: string): AutoTopUpWarningRow | undefined {
    return store.warningRows.find((row) => row.kind === 'chequebook_low' && row.nodeId === nodeId);
  }

  it('is kept by the store in memory as migration 041 keeps it: one for each node, and only with a node', async () => {
    const low = (nodeId: string | null) => ({ kind: 'chequebook_low' as const, batchId: null, nodeId });
    await store.raiseWarning(low('node-a'), 'Low.', T0);
    await store.raiseWarning(low('node-b'), 'Low.', T0);
    await store.raiseWarning(low('node-a'), 'Lower.', at(600));
    assert.deepEqual(
      store.warningRows.map((row) => [row.nodeId, row.message]),
      [
        ['node-a', 'Lower.'],
        ['node-b', 'Low.'],
      ],
    );
    await assert.rejects(() => store.raiseWarning(low(null), 'No node.', T0), /subject/);
    await assert.rejects(() => store.raiseWarning({ kind: 'wallet_xdai', batchId: null, nodeId: 'node-a' }, 'x', T0));
    await store.clearWarning(low('node-a'));
    assert.deepEqual(
      store.warningRows.map((row) => row.nodeId),
      ['node-b'],
    );
  });

  it('raises one for each node under the chequebook warning, and sends its notice at once', async () => {
    await run(
      input({}, T0, {
        chequebookNodes: [
          chequebookNode('node-a', XBZZ / 2n),
          chequebookNode('node-b', 2n * XBZZ),
          chequebookNode('catalogue', XBZZ - 1n),
        ],
      }),
    );
    assert.deepEqual(
      store.warningRows.map((row) => [row.kind, row.batchId, row.nodeId]),
      [
        ['chequebook_low', null, 'node-a'],
        ['chequebook_low', null, 'catalogue'],
      ],
    );
    assert.equal(
      lowOf('node-a')!.message,
      'Chequebook low: node-a label\n0.50 xBZZ left (warning at 1.00). Deposit on Funding → Chequebooks.',
    );
    assert.equal(notifier.sent.length, 1);
    assert.equal(notifier.sent[0]!.title, '[Funding] 2 new warnings');
    assert.deepEqual(notifier.sent[0]!.subjects, [
      'auto-top-up/warning/chequebook_low/node-a',
      'auto-top-up/warning/chequebook_low/catalogue',
    ]);
    assert.equal(lowOf('node-a')!.notifiedAt, T0);
  });

  it('works to the saved chequebook warning, and warns of none at zero', async () => {
    const settings = { ...AUTO_TOPUP_DEFAULTS, chequebookWarningPlur: (3n * XBZZ).toString() };
    await run(input({}, T0, { settings, chequebookNodes: [chequebookNode('node-a', 2n * XBZZ)] }));
    assert.match(lowOf('node-a')!.message, /\n2\.00 xBZZ left \(warning at 3\.00\)\./);
    const none = { ...AUTO_TOPUP_DEFAULTS, chequebookWarningPlur: '0' };
    await run(input({}, at(600), { settings: none, chequebookNodes: [chequebookNode('node-a', 0n)] }));
    assert.equal(lowOf('node-a'), undefined);
  });

  it('clears it once the chequebook holds the chequebook warning, or the node has none', async () => {
    const low = [chequebookNode('node-a', 0n), chequebookNode('node-b', 0n)];
    await run(input({}, T0, { chequebookNodes: low }));
    assert.ok(lowOf('node-a') && lowOf('node-b'));
    await run(
      input({}, at(600), { chequebookNodes: [chequebookNode('node-a', XBZZ), chequebookNode('node-b', 'none')] }),
    );
    assert.equal(lowOf('node-a'), undefined);
    assert.equal(lowOf('node-b'), undefined);
  });

  it('leaves it as it stands while the chequebook could not be read', async () => {
    await run(input({}, T0, { chequebookNodes: [chequebookNode('node-a', XBZZ / 4n)] }));
    const raised = { ...lowOf('node-a')! };
    await run(input({}, at(600), { chequebookNodes: [chequebookNode('node-a', 'unread')] }));
    assert.deepEqual(lowOf('node-a'), raised);
    await run(input({}, at(1200), { chequebookNodes: [] }));
    assert.equal(lowOf('node-a'), undefined, 'a node the manager lists no more is cleared');
  });

  it('words it anew with the balance, keeping since when it stands and its notice', async () => {
    await run(input({}, T0, { chequebookNodes: [chequebookNode('node-a', XBZZ / 2n)] }));
    await run(input({}, at(600), { chequebookNodes: [chequebookNode('node-a', XBZZ / 5n)] }));
    const warning = lowOf('node-a')!;
    assert.match(warning.message, /\n0\.20 xBZZ left/);
    assert.equal(warning.since, T0);
    assert.equal(warning.notifiedAt, T0);
    assert.equal(notifier.sent.length, 1);
  });

  it("tells of a gateway's, pointing to the Chequebooks tab, where the brand wallet deposits into it", async () => {
    await run(input({}, T0, { chequebookNodes: [chequebookNode('gw', 0n, { gateway: true })] }));
    assert.match(lowOf('gw')!.message, /Deposit on Funding → Chequebooks; the brand wallet pays by contract\.$/);
  });

  it('tells of an added chequebook by its total, and never deposits into it by itself', async () => {
    await run(
      input({}, T0, {
        chequebookNodes: [chequebookNode('added:0xabc', XBZZ / 2n, { added: true, label: 'Partner chequebook' })],
      }),
    );
    const message = lowOf('added:0xabc')!.message;
    assert.match(message, /^Chequebook low: Partner chequebook\n0\.50 xBZZ in all/);
    assert.match(message, /Deposit on Funding → Chequebooks; the brand wallet pays by contract\.$/);
  });

  it('repeats a standing one daily beside a new one for another node', async () => {
    await run(input({}, T0, { chequebookNodes: [chequebookNode('node-a', 0n)] }));
    const later = at(DAY + 600);
    await run(input({}, later, { chequebookNodes: [chequebookNode('node-a', 0n), chequebookNode('node-b', 0n)] }));
    assert.deepEqual(
      notifier.sent.map((notice) => notice.title),
      [
        '[Funding] Chequebook low: node-a label',
        '[Funding] Chequebook low: node-b label',
        '[Funding] 1 warning still open',
      ],
    );
    assert.deepEqual(notifier.sent[2]!.subjects, ['auto-top-up/warning/chequebook_low/node-a']);
    assert.equal(lowOf('node-a')!.notifiedAt, later);
    assert.equal(lowOf('node-b')!.notifiedAt, later);
  });

  it('runs on the tick context with no stamp marked, over every node the manager lists', async () => {
    store = new InMemoryStampAutoTopUpStore();
    job = new AutoTopUpAlertJob(store, notifier, silent);
    const inventory = stampInventory();
    const chequebook = (plur: bigint) => ({
      address: null,
      availablePlur: plur.toString(),
      totalPlur: plur.toString(),
      readError: null,
    });
    const [uploader, gateway, rung] = inventory.stages[0]!.nodes;
    uploader!.chequebook = chequebook(0n);
    gateway!.chequebook = chequebook(2n * XBZZ);
    rung!.chequebook = null;
    inventory.catalogue!.chequebook = chequebook(XBZZ / 10n);
    const result = await job.run({
      now: T0,
      settings: AUTO_TOPUP_DEFAULTS,
      funding: { inventory, postage: POSTAGE, brandWallet: null, pins: new Map() },
      stamps: [],
    });
    assert.equal(result.ok, true);
    assert.match(result.outcome, /^0 of 0 marked stamps have a top-up coming, 2 warnings standing/);
    assert.deepEqual(
      store.warningRows.map((row) => row.nodeId),
      [NODE_A, NODE_CATALOGUE],
    );
    assert.match(lowOf(NODE_CATALOGUE)!.message, /^Chequebook low: Catalogue node\n0\.10 xBZZ left/);
  });
});

describe("a node's chequebook as the alert job reads it", () => {
  it('reads every node the manager lists once by its id, the stages first and then the catalogue node', () => {
    const inventory = stampInventory();
    const [uploader, gateway, rung] = inventory.stages[0]!.nodes;
    uploader!.chequebook = { address: null, availablePlur: '5', totalPlur: '7', readError: null };
    gateway!.chequebook = null;
    rung!.chequebook = { address: null, availablePlur: null, totalPlur: null, readError: 'It did not answer.' };
    // The catalogue node says nothing of a chequebook, as a manager that does not read them answers.
    assert.deepEqual(chequebookNodesOf(inventory), [
      {
        nodeId: NODE_A,
        label: 'Main stage uploader',
        gateway: false,
        added: false,
        chequebook: { state: 'read', availablePlur: '5' },
      },
      {
        nodeId: 'stage-1:gateway',
        label: 'Main stage gateway',
        gateway: true,
        added: false,
        chequebook: { state: 'none' },
      },
      {
        nodeId: 'stage-2:uploader',
        label: 'Main stage 720p rung',
        gateway: false,
        added: false,
        chequebook: { state: 'unread' },
      },
      {
        nodeId: NODE_CATALOGUE,
        label: 'Catalogue node',
        gateway: false,
        added: false,
        chequebook: { state: 'unread' },
      },
    ]);
  });

  it('reads an added chequebook by its total, under its added id, after the nodes', () => {
    const inventory = stampInventory();
    inventory.addedChequebooks = [
      {
        address: '0x1234567890123456789012345678901234567890',
        label: 'Partner chequebook',
        comment: null,
        totalPlur: '7',
        readError: null,
        addedAt: '2026-12-09T10:00:00.000Z',
      },
      {
        address: '0x2222222222222222222222222222222222222222',
        label: 'Unread chequebook',
        comment: null,
        totalPlur: null,
        readError: 'The chain did not answer.',
        addedAt: '2026-12-09T10:00:00.000Z',
      },
    ];
    assert.deepEqual(chequebookNodesOf(inventory).slice(-2), [
      {
        nodeId: 'added:0x1234567890123456789012345678901234567890',
        label: 'Partner chequebook',
        gateway: false,
        added: true,
        chequebook: { state: 'read', availablePlur: '7' },
      },
      {
        nodeId: 'added:0x2222222222222222222222222222222222222222',
        label: 'Unread chequebook',
        gateway: false,
        added: true,
        chequebook: { state: 'unread' },
      },
    ]);
  });

  it('keeps a node two stages list once, where its chequebook can be moved', () => {
    const inventory = stampInventory();
    const shared = {
      ...inventory.stages[0]!.nodes[0]!,
      nodeId: 'pool:uploader',
      label: 'Pool, unread here',
      chequebook: { address: null, availablePlur: null, totalPlur: null, readError: 'It did not answer.' },
    };
    inventory.stages = [
      { stageId: 'one', name: 'One', nodes: [shared] },
      {
        stageId: 'two',
        name: 'Two',
        nodes: [
          {
            ...shared,
            label: 'Pool, read here',
            chequebook: { address: null, availablePlur: '9', totalPlur: '9', readError: null },
          },
        ],
      },
    ];
    inventory.catalogue = null;
    assert.deepEqual(chequebookNodesOf(inventory), [
      {
        nodeId: 'pool:uploader',
        label: 'Pool, read here',
        gateway: false,
        added: false,
        chequebook: { state: 'read', availablePlur: '9' },
      },
    ]);
  });
});

describe('a notice no channel took', () => {
  it('leaves the alert not given and sends it again at the next run, whose day counts from then', async () => {
    notifier.failWith = 'The email service answered 401: unauthorised.';
    const outcome = await run(input({ [BATCH_1]: operable(BATCH_1, 7.5 * DAY, RICH) }, T0));
    assert.equal(outcome.ok, false);
    assert.match(
      outcome.outcome,
      /No channel took the notice "\[Funding\] 1 stamp top-up coming up": email: The email service answered 401/,
    );
    assert.ok(alertOf(BATCH_1) !== null, 'the alert is recorded all the same');
    assert.equal(alertOf(BATCH_1)?.alertedAt, null);
    assert.equal(store.noticesRow.lastComingAt, null);

    notifier.failWith = null;
    const retried = await run(input({ [BATCH_1]: operable(BATCH_1, 7.4 * DAY, RICH) }, at(10 * 60)));
    assert.equal(retried.ok, true);
    assert.equal(notifier.sent.length, 1);
    assert.equal(notifier.sent[0]!.raisedAt.getTime(), at(10 * 60).getTime());
    assert.equal(alertOf(BATCH_1)?.alertedAt?.getTime(), at(10 * 60).getTime());
    assert.equal((await store.notices()).lastComingAt?.getTime(), at(10 * 60).getTime());
  });

  it('leaves a new warning not notified, and sends it at the next run', async () => {
    notifier.failWith = 'The telegram service answered 400: chat not found.';
    const dry = { address: BRAND, xbzzPlur: (100n * XBZZ).toString(), xdaiWei: (XDAI / 20n).toString() };
    await run(input({}, T0, { brandWallet: dry }));
    assert.equal(warningOf('wallet_xdai')?.notifiedAt, null);
    notifier.failWith = null;
    await run(input({}, at(10 * 60), { brandWallet: dry }));
    assert.equal(warningOf('wallet_xdai')?.notifiedAt?.getTime(), at(10 * 60).getTime());
    assert.equal(notifier.sent[0]!.title, '[Funding] Brand wallet low on xDAI');
  });
});

describe('the waiting notices', () => {
  it('are tried again on each run, before any new notice, with what stands: warnings and recorded alerts', async () => {
    const dry = { address: BRAND, xbzzPlur: (100n * XBZZ).toString(), xdaiWei: (XDAI / 20n).toString() };
    const order: string[] = [];
    const notify = notifier.notify.bind(notifier);
    const retry = notifier.retryWaiting.bind(notifier);
    notifier.notify = async (notice) => {
      order.push('notify');
      return notify(notice);
    };
    notifier.retryWaiting = async (now, stands) => {
      order.push('retry');
      return retry(now, stands);
    };
    await run(
      input({ [BATCH_1]: operable(BATCH_1, 7.5 * DAY, RICH), [BATCH_2]: operable(BATCH_2, 14 * DAY, RICH) }, T0, {
        brandWallet: dry,
      }),
    );
    assert.equal(order[0], 'retry');
    assert.deepEqual(order.slice(1), ['notify', 'notify']);
    const { now, stands } = notifier.retries[0]!;
    assert.equal(now, T0);
    assert.equal(stands(autoTopUpWarningSubject({ kind: 'wallet_xdai', batchId: null })), true);
    assert.equal(stands(autoTopUpWarningSubject({ kind: 'wallet_xbzz', batchId: null })), false);
    assert.equal(stands(autoTopUpComingSubject(BATCH_1)), true);
    assert.equal(stands(autoTopUpComingSubject(BATCH_2)), false, 'a healthy stamp has no alert');
  });

  it('are tried with no channel on as well', async () => {
    notifier.isOn = false;
    await run(input({}, T0));
    assert.equal(notifier.retries.length, 1);
  });

  it('wait for a channel that failed while another took the notice, and are dropped once their warning clears', async () => {
    const notices = new InMemoryNotificationStore();
    const key = channelSecretKeyFrom('ab'.repeat(32));
    await notices.saveChannel(
      {
        kind: 'email',
        settings: {
          provider: 'brevo',
          senderAddress: 'alerts@example.com',
          senderName: '',
          recipients: ['ops@example.com'],
        },
        secret: sealChannelSecret('email', 'xkeysib-made-up-for-the-test', key),
      },
      'operator',
      T0,
    );
    await notices.saveChannel(
      {
        kind: 'telegram',
        settings: { chatId: '-1001234567890' },
        secret: sealChannelSecret('telegram', `1234567890:${'A'.repeat(35)}`, key),
      },
      'operator',
      T0,
    );
    const taken: string[] = [];
    const channelFrom: ChannelFactory = (config) => ({
      kind: config.kind,
      send: async (notice) => {
        if (config.kind === 'telegram') throw new NotificationSendError('The telegram service answered 502.');
        taken.push(notice.title);
      },
    });
    job = new AutoTopUpAlertJob(
      store,
      new NotificationDispatcher({ store: notices, key, channelFrom, logger: silent }),
      silent,
    );

    const dry = { address: BRAND, xbzzPlur: (100n * XBZZ).toString(), xdaiWei: (XDAI / 20n).toString() };
    await run(input({}, T0, { brandWallet: dry }));
    assert.deepEqual(taken, ['[Funding] Brand wallet low on xDAI']);
    assert.equal(warningOf('wallet_xdai')?.notifiedAt, T0, 'notified once one channel took it');
    assert.equal(notices.waitingRows.length, 1);
    assert.deepEqual(notices.waitingRows[0]!.subjects, [
      autoTopUpWarningSubject({ kind: 'wallet_xdai', batchId: null }),
    ]);

    await run(input({}, at(10 * 60), { brandWallet: dry }));
    assert.equal(notices.waitingRows[0]?.attempts, 2, 'tried again while the warning stands');

    const outcome = await run(input({}, at(20 * 60)));
    assert.equal(warningOf('wallet_xdai'), undefined);
    assert.equal(notices.waitingRows.length, 0, 'dropped once nothing it tells of stands');
    assert.equal(outcome.ok, true);
  });
});

describe('the notices', () => {
  it('carry node names, stamps, amounts and the brand wallet address, and nothing secret', async () => {
    const poor = { address: BRAND, xbzzPlur: (XBZZ / 10n).toString(), xdaiWei: (XDAI / 20n).toString() };
    await store.mark([{ batchId: BATCH_3, nodeId: 'node-b', nodeLabel: 'node-b label' }], 'operator', T0);
    await run(
      input(
        {
          [BATCH_1]: operable(BATCH_1, 7.5 * DAY, RICH),
          [BATCH_3]: operable(BATCH_3, 6 * DAY, node('node-b', WALLET_B, 0n, 0n)),
        },
        T0,
        { brandWallet: poor },
      ),
    );
    assert.equal(notifier.sent.length, 2);
    const text = notifier.sent.map((sent) => `${sent.title}\n${sent.text}`).join('\n');
    assert.match(text, /node-b label is short: the brand wallet sends it [\d.]+ xBZZ and 0\.01 xDAI for gas/);
    assert.match(text, /Not enough: send it the rest, to 0x1234567890123456789012345678901234567890 on Gnosis Chain\./);
    const addresses = new Set(text.match(/0x[0-9a-f]{40}(?![0-9a-f])/g));
    assert.deepEqual([...addresses], [BRAND]);
    assert.doesNotMatch(text, /password|secret|stream key|token/i);
  });
});

describe('the alert job in a tick', () => {
  /** A tick's context over the stamp inventory, with the stage's node marked, and these pins. */
  async function context(
    inventory: FundingInventory,
    pins: ReadonlyMap<string, string> = new Map([[NODE_A, FAKE_WALLET_A]]),
  ): Promise<AutoTopUpTickContext> {
    return {
      now: T0,
      settings: AUTO_TOPUP_DEFAULTS,
      funding: {
        inventory,
        postage: POSTAGE,
        brandWallet: null,
        pins,
      },
      stamps: markedStampsOf(inventory, await store.marks()),
    };
  }

  function withStageBatch(over: Partial<FundingBatch>, node: Partial<FundingNode> = {}): FundingInventory {
    const inventory = stampInventory();
    const stageNodes = inventory.stages[0]!.nodes;
    stageNodes[0] = { ...stageNodes[0]!, chainLagBlocks: 3, ...node, batch: fundingBatch(over) };
    return inventory;
  }

  beforeEach(async () => {
    store = new InMemoryStampAutoTopUpStore();
    job = new AutoTopUpAlertJob(store, notifier, silent);
    await store.mark([{ batchId: BATCH_STAGE, nodeId: NODE_A, nodeLabel: 'Main stage uploader' }], 'operator', T0);
  });

  it('is the alert job, and reads an operable stamp with its node, wallet and pin', async () => {
    assert.equal(job.job, 'alert');
    const tick = await context(withStageBatch({ ttlSeconds: 7.5 * DAY }));
    const reading = alertReadingOf(tick, tick.stamps[0]!);
    assert.deepEqual(reading, {
      state: 'operable',
      name: { batchId: BATCH_STAGE, title: 'Stage "Main stage"', nodeLabel: 'Main stage uploader' },
      depth: 20,
      ttlSeconds: 7.5 * DAY,
      node: {
        nodeId: NODE_A,
        label: 'Main stage uploader',
        walletAddress: FAKE_WALLET_A,
        xbzzPlur: (5n * XBZZ).toString(),
        xdaiWei: (XDAI / 10n).toString(),
        pin: 'pinned',
        contract: false,
      },
    });
    assert.equal(alertJobInputOf(tick, false, NO_HISTORY).readings.size, 1);
  });

  it('reads a pin that is missing or names another address as one waiting for a person', async () => {
    const unpinned = await context(withStageBatch({}), new Map());
    assert.equal((alertReadingOf(unpinned, unpinned.stamps[0]!) as { node: { pin: string } }).node.pin, 'new');
    const moved = await context(withStageBatch({}), new Map([[NODE_A, WALLET_B]]));
    assert.equal((alertReadingOf(moved, moved.stamps[0]!) as { node: { pin: string } }).node.pin, 'changed');
  });

  it('reads a batch the node holds no more, or with no time left, as expired', async () => {
    const gone = stampInventory();
    gone.stages[0]!.nodes[0] = { ...gone.stages[0]!.nodes[0]!, batch: null };
    const goneTick = await context(gone);
    assert.equal(alertReadingOf(goneTick, goneTick.stamps[0]!)?.state, 'expired');
    for (const over of [{ ttlSeconds: 0 }, { state: 'expired' as const }, { state: 'gone' as const }]) {
      const tick = await context(withStageBatch(over));
      assert.equal(alertReadingOf(tick, tick.stamps[0]!)?.state, 'expired', JSON.stringify(over));
    }
  });

  it('reads an unread node or batch, or a chain view not known to be current, as unread', async () => {
    const cases: [FundingInventory, string][] = [
      [withStageBatch({}, { readError: 'The node did not answer.' }), "Main stage uploader can't be read"],
      [
        withStageBatch({ readError: 'No answer.', depth: null, ttlSeconds: null, usable: null }),
        "Main stage uploader can't be read",
      ],
      [withStageBatch({}, { chainLagBlocks: 500 }), "Main stage uploader's view of the chain is behind"],
      [withStageBatch({}, { chainLagBlocks: null }), "Main stage uploader's view of the chain is unknown"],
    ];
    for (const [inventory, reason] of cases) {
      const tick = await context(inventory);
      const reading = alertReadingOf(tick, tick.stamps[0]!);
      assert.equal(reading?.state, 'unread');
      assert.equal((reading as { reason: string }).reason, reason);
    }
  });

  it('counts a stamp whose node reads behind on the chain in the monthly estimate, as the tab and the ceiling do', async () => {
    const behind = await context(withStageBatch({}, { chainLagBlocks: 500 }));
    assert.equal(alertReadingOf(behind, behind.stamps[0]!)?.state, 'unread');
    assert.deepEqual(alertJobInputOf(behind, false, NO_HISTORY).estimateDepths, [20]);
  });

  it('reads a batch not usable yet as waiting, and leaves a stamp whose node the admin funds no more', async () => {
    const waiting = await context(withStageBatch({ usable: false }));
    assert.equal(alertReadingOf(waiting, waiting.stamps[0]!)?.state, 'waiting');
    const inventory = stampInventory();
    inventory.stages[0]!.nodes.splice(0, 1);
    const orphan = await context(inventory);
    assert.equal(alertReadingOf(orphan, orphan.stamps[0]!), null);
    assert.equal(alertJobInputOf(orphan, false, NO_HISTORY).readings.size, 0);
  });

  it('names the catalogue batch and an archive stamp as the Stamps tab does', async () => {
    const inventory = stampInventory();
    inventory.catalogue = { ...inventory.catalogue!, chainLagBlocks: 0 };
    inventory.archiveBatches = [
      {
        ...fundingBatch({ batchId: BATCH_3 }),
        nodeId: NODE_CATALOGUE,
        nodeLabel: 'Catalogue node',
        label: 'Keynotes',
        writable: false,
      },
    ];
    await store.mark(
      [
        { batchId: BATCH_CATALOGUE, nodeId: NODE_CATALOGUE, nodeLabel: 'Catalogue node' },
        { batchId: BATCH_3, nodeId: NODE_CATALOGUE, nodeLabel: 'Catalogue node' },
      ],
      'operator',
      T0,
    );
    const tick = await context(inventory);
    const titles = tick.stamps.map((stamp) => alertReadingOf(tick, stamp)?.name.title);
    assert.deepEqual(titles, ['Stage "Main stage"', 'Catalogue batch', 'Archive stamp "Keynotes"']);
  });

  it('runs on the tick context: records the alert and sends its notice, and reads the wallet job paused from the store', async () => {
    await store.setPaused('wallet', true, 'operator', T0);
    const inventory = withStageBatch({ ttlSeconds: 7.5 * DAY }, { xbzzPlur: '0' });
    const result = await job.run(await context(inventory));
    assert.equal(result.ok, true);
    assert.ok(alertOf(BATCH_STAGE) !== null);
    assert.match(notifier.sent.at(-1)!.text, /the wallet job is paused/);
  });

  describe('reads from the store what renews an alert', () => {
    let journal: InMemoryFundingStampStore;
    /** An alert recorded two hours before the tick, with figures no plan gives. */
    const stale: AutoTopUpAlert = {
      days: 9,
      costPlur: '1',
      costWithMarginPlur: '2',
      sendPlur: '0',
      gasSend: false,
      recordedAt: at(-2 * HOUR),
      alertedAt: at(-2 * HOUR),
    };

    /** A top-up of the stage's batch in the journal, asked for by `kind`, in `state` since `at`. */
    async function journalled(kind: FundingStampRow['requestedByKind'], state: FundingStampRow['state'], since: Date) {
      const requestId = `00000000-0000-4000-8000-${String(journal.rows.size).padStart(12, '0')}`;
      await journal.insertAll([
        {
          requestId,
          bulkId: requestId,
          position: 0,
          nodeId: NODE_A,
          nodeLabel: 'Main stage uploader',
          batchId: BATCH_STAGE,
          kind: 'topup',
          days: 7,
          steps: null,
          expectedDepth: 20,
          newDepth: null,
          amountPerChunkPlur: '1',
          costPlur: '1',
          requestedByUserId: null,
          requestedBy: kind === 'system' ? 'stamp auto top-up' : 'operator',
          requestedByKind: kind,
        },
      ]);
      journal.rows.set(requestId, { ...journal.rows.get(requestId)!, state, updatedAt: since });
    }

    beforeEach(async () => {
      journal = new InMemoryFundingStampStore();
      store = new InMemoryStampAutoTopUpStore({ stamps: journal });
      job = new AutoTopUpAlertJob(store, notifier, silent);
      await store.mark([{ batchId: BATCH_STAGE, nodeId: NODE_A, nodeLabel: 'Main stage uploader' }], 'operator', T0);
      await store.setAlert(BATCH_STAGE, stale);
    });

    it('a top-up by hand confirmed after the alert', async () => {
      await journalled('operator', 'confirmed', at(-HOUR));
      await job.run(await context(withStageBatch({ ttlSeconds: 7.5 * DAY })));
      assert.equal(alertOf(BATCH_STAGE)?.days, plan(7.5 * DAY).days);
      assert.equal(alertOf(BATCH_STAGE)?.recordedAt, T0);
    });

    it('the numbers saved after the alert', async () => {
      await store.saveSettings(AUTO_TOPUP_DEFAULTS, 'operator', at(-HOUR));
      await job.run(await context(withStageBatch({ ttlSeconds: 7.5 * DAY })));
      assert.equal(alertOf(BATCH_STAGE)?.days, plan(7.5 * DAY).days);
      assert.equal(alertOf(BATCH_STAGE)?.alertedAt, stale.alertedAt, 'the send did not grow');
    });

    it('and nothing for a top-up not confirmed, or confirmed before the alert', async () => {
      await journalled('system', 'submitted', at(-HOUR));
      await journalled('system', 'confirmed', at(-3 * HOUR));
      await store.saveSettings(AUTO_TOPUP_DEFAULTS, 'operator', at(-3 * HOUR));
      await job.run(await context(withStageBatch({ ttlSeconds: 7.5 * DAY })));
      assert.deepEqual(alertOf(BATCH_STAGE), stale);
    });
  });
});

describe('the alert job: an added batch, which the brand wallet tops up by contract', () => {
  /** The added batch as the alert job reads it: its wallet the brand wallet, holding nothing here. */
  const ADDED_NODE: AlertStampNode = {
    nodeId: `added:${BATCH_1}`,
    label: 'Partner batch',
    walletAddress: BRAND,
    xbzzPlur: '0',
    xdaiWei: '0',
    pin: null,
    contract: true,
  };

  it("records the top-up's cost as what the brand wallet pays, with no gas, and tells it is topped up by contract", async () => {
    const ttl = 5 * DAY;
    await run(input({ [BATCH_1]: operable(BATCH_1, ttl, ADDED_NODE) }, T0));
    const recorded = alertOf(BATCH_1);
    assert.equal(recorded?.sendPlur, plan(ttl).costPlur);
    assert.equal(recorded?.gasSend, false);
    const text = notifier.sent.map((notice) => notice.text).join('\n');
    assert.match(text, /Partner batch: the brand wallet tops it up by contract for /);
    assert.doesNotMatch(text, /Partner batch is short/);
  });

  it('warns once it has been due for an hour while the wallet job is paused', async () => {
    await run(input({ [BATCH_1]: operable(BATCH_1, 5 * DAY, ADDED_NODE) }, T0, { walletJobPaused: true }));
    assert.match(
      warningOf('topup_failed', BATCH_1)?.message ?? '',
      /The brand wallet tops Partner batch up by contract, and the wallet job is paused\./,
    );
  });
});
