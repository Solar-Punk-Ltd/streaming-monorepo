import {
  AUTO_TOPUP_ONCE_PER_SECONDS,
  AUTO_TOPUP_UNREAD_FAILS_AFTER_SECONDS,
  NODE_GAS_FUND_WEI,
  SECONDS_PER_DAY,
  addedFundingId,
  autoTopUpMonthlyEstimatePlur,
  autoTopUpStampPlan,
  autoTopUpWalletPlan,
  autoTopUpWithinAlert,
  movableChequebook,
  type AutoTopUpSettings,
  type AutoTopUpStampPlan,
  type AutoTopUpWalletTopUp,
  type FundingPinState,
  type FundingPostage,
  type Notice,
} from '@streaming-monorepo/web2-admin-common';

import type { FundingInventory, FundingNode } from '@streaming-monorepo/contracts';

import type { Logger } from '../Logger.js';
import type { Notifier } from '../notifications/Notifier.js';

import {
  autoTopUpComingSubject,
  autoTopUpWarningSubject,
  type AutoTopUpAlert,
  type AutoTopUpMarkRow,
  type AutoTopUpNoticesRow,
  type AutoTopUpWarningKey,
  type AutoTopUpWarningRow,
  type StampAutoTopUpStore,
} from './StampAutoTopUpStore.js';
import {
  chequebookLowWarningText,
  comingNotice,
  newWarningsNotice,
  stampExpiredWarningText,
  standingWarningsNotice,
  topUpFailedWarningText,
  walletXbzzWarningText,
  walletXdaiWarningText,
  type ComingNodeText,
  type ComingTopUpText,
  type StampName,
  type WarningNoticeItem,
} from './autoTopUpTexts.js';
import type {
  AutoTopUpJobResult,
  AutoTopUpJobRunner,
  AutoTopUpMarkedStamp,
  AutoTopUpTickContext,
} from './autoTopUpJobs.js';
import { estimateDepthsOf, stampNameOf } from './autoTopUpReadings.js';

/**
 * The alert job of stamp auto top-up (docs/architecture/funding.md, "Auto top-up"). It moves no money. Each run it
 * reads every marked stamp against the rule and:
 *
 * - records the alert of a stamp that comes within two look-aheads of the threshold: the days, the cost, the cost plus
 *   the margin and what the brand wallet sends its node, and records it anew when the node lacks more than it said,
 *   once a top-up of the stamp was confirmed after it, and when the numbers were saved after it, since it covers one
 *   top-up at the numbers it was recorded under;
 * - clears the alert of a stamp that is healthy again, which a top-up makes it, or that expired;
 * - sends the "top-ups coming up" notice when a stamp turns upcoming, listing every recorded alert not given yet: at
 *   most once a day, but at the next run for a stamp already due and after the numbers are saved or a stamp is marked;
 *   with no notification channel on it counts an alert as given when it is recorded;
 * - raises, words anew and clears the warnings, and sends each one's first notice at once and the daily repeats of the
 *   standing ones together; a node's chequebook under the chequebook warning is warned about for every node the
 *   manager lists, whether or not any stamp is marked;
 * - tries the notices that wait for a channel again, through the `Notifier`, before it sends any new one, so a paused
 *   alert job sends and retries nothing.
 *
 * Every notice goes out through the admin's `Notifier`, on the channels of the Notifications page. A notice no channel
 * took is sent again at the next run. It never stops a run.
 */

/** The node that holds a marked stamp and pays for its top-ups, as the funding view reads it. */
export interface AlertStampNode {
  nodeId: string;
  label: string;
  /** Null when the manager could not read it. */
  walletAddress: string | null;
  xbzzPlur: string | null;
  xdaiWei: string | null;
  /**
   * Whether the brand wallet may send to it: `pinned` while its address is the one an operator confirmed, `new` or
   * `changed` while it waits for a person, or null for a node the brand wallet never sends to.
   */
  pin: FundingPinState | null;
  /**
   * Whether it is an added batch, which the brand wallet tops up itself by contract: its wallet is the brand wallet,
   * and its alert's send is the top-up's cost.
   */
  contract: boolean;
}

/**
 * A marked stamp as the funding view reads it now.
 *
 * - `operable`: read whole and usable, with its time left, on a node whose chain view is current.
 * - `expired`: its time ran out, or its node holds it no more.
 * - `waiting`: bought and not usable yet.
 * - `unread`: its node could not be read, or its chain view is behind; `ttlSeconds` is what the node said, if anything,
 *   and `reason` says which in a sentence.
 */
export type AlertStampReading =
  | { state: 'operable'; name: StampName; depth: number; ttlSeconds: number; node: AlertStampNode }
  | { state: 'expired'; name: StampName }
  | { state: 'waiting'; name: StampName }
  | { state: 'unread'; name: StampName; ttlSeconds: number | null; reason: string };

/**
 * A node's chequebook as the manager lists it now, once for each node id:
 *
 * - `read`: what the chequebook can still pay out, PLUR;
 * - `none`: the node answered that it has no chequebook;
 * - `unread`: the node could not be read about it, or the manager says nothing of chequebooks.
 */
export type AlertChequebookState = { state: 'read'; availablePlur: string } | { state: 'none' } | { state: 'unread' };

/** One node the manager lists, or a chequebook added by hand, with its chequebook. */
export interface AlertChequebookNode {
  nodeId: string;
  label: string;
  /** Whether it is a gateway, whose chequebook the brand wallet deposits into by contract. */
  gateway: boolean;
  /** Whether it is a chequebook added by hand, read by its total, which the brand wallet deposits into by contract. */
  added: boolean;
  chequebook: AlertChequebookState;
}

/** What one run of the alert job reads. */
export interface AlertJobInput {
  now: Date;
  settings: AutoTopUpSettings;
  /** The price, which the tick ends without when the manager could not give it. */
  postage: FundingPostage;
  /** The brand wallet, or null when there is none; a balance is null when it could not be read. */
  brandWallet: { address: string; xbzzPlur: string | null; xdaiWei: string | null } | null;
  /** Whether the wallet job is paused. */
  walletJobPaused: boolean;
  /** Every marked stamp, with how the funding view reads it now, by batch id. A mark with none is left as it is. */
  readings: ReadonlyMap<string, AlertStampReading>;
  /** When the numbers were last saved, or null while none were: an alert recorded before it is recorded again. */
  settingsSavedAt: Date | null;
  /**
   * When each marked stamp's latest top-up, by the stamp job or by hand, was recorded confirmed, by batch id: an alert
   * recorded before it is recorded again, from a reading made after it.
   */
  confirmedTopUps: ReadonlyMap<string, Date>;
  /**
   * The depths the monthly estimate counts, one for each marked stamp that can be topped up (`estimateDepthsOf`), so
   * the warning counts the stamps the Auto top-up tab's estimate and the wallet job's daily ceiling count.
   */
  estimateDepths: readonly number[];
  /** Every node the manager lists, the stages' and the catalogue node, once by node id ({@link chequebookNodesOf}). */
  chequebookNodes: readonly AlertChequebookNode[];
}

const DAY_MS = SECONDS_PER_DAY * 1000;
const ONCE_PER_MS = AUTO_TOPUP_ONCE_PER_SECONDS * 1000;
const FAILS_AFTER_MS = AUTO_TOPUP_UNREAD_FAILS_AFTER_SECONDS * 1000;

function msSince(at: Date | null, now: Date): number {
  return at === null ? Number.POSITIVE_INFINITY : now.getTime() - at.getTime();
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** How a run's outcome begins the note of a notice no channel took. */
const NOT_TAKEN = 'No channel took the notice';

function warningId(key: AutoTopUpWarningKey): string {
  return `${key.kind}:${key.batchId ?? ''}:${key.nodeId ?? ''}`;
}

/** An operable marked stamp with the rule's answer for it. */
interface PlannedStamp {
  mark: AutoTopUpMarkRow;
  reading: Extract<AlertStampReading, { state: 'operable' }>;
  plan: AutoTopUpStampPlan;
}

/** What one wallet lacks for its listed top-ups, by batch id, and whether it lacks gas for them. */
interface WalletLack {
  lackByBatch: Map<string, string>;
  lacksGas: boolean;
}

/** Nodes that answer one wallet are counted together: by its address, or by the node while the address is unread. */
function walletKey(node: AlertStampNode): string {
  return node.walletAddress?.toLowerCase() ?? `node:${node.nodeId}`;
}

/**
 * Each wallet against its listed top-ups, every stamp within two look-aheads of the threshold, the least time left
 * first. An unread balance counts as none, so the alert names the most the node could need.
 */
function walletLacks(stamps: readonly PlannedStamp[]): Map<string, WalletLack> {
  const byWallet = new Map<string, PlannedStamp[]>();
  for (const stamp of stamps) {
    const key = walletKey(stamp.reading.node);
    byWallet.set(key, [...(byWallet.get(key) ?? []), stamp]);
  }
  const lacks = new Map<string, WalletLack>();
  for (const [key, walletStamps] of byWallet) {
    const node = walletStamps[0]!.reading.node;
    const topUps: AutoTopUpWalletTopUp[] = walletStamps.map((stamp) => ({
      batchId: stamp.mark.batchId,
      ttlSeconds: stamp.reading.ttlSeconds,
      costPlur: stamp.plan.costPlur,
      costWithMarginPlur: stamp.plan.costWithMarginPlur,
    }));
    const plan = autoTopUpWalletPlan({ xbzzPlur: node.xbzzPlur ?? '0', xdaiWei: node.xdaiWei ?? '0' }, topUps);
    lacks.set(key, {
      lackByBatch: new Map(plan.items.map((item) => [item.batchId, item.lackPlur])),
      lacksGas: plan.lacksGas,
    });
  }
  return lacks;
}

/**
 * How long a stamp under the threshold has been due: its time left counts down a second a second at a steady price,
 * so it crossed the threshold that long ago.
 */
function dueForMs(stamp: PlannedStamp, settings: AutoTopUpSettings): number {
  return stamp.plan.phase === 'due' ? (settings.topUpUnderDays * SECONDS_PER_DAY - stamp.reading.ttlSeconds) * 1000 : 0;
}

export class AutoTopUpAlertJob implements AutoTopUpJobRunner {
  readonly job = 'alert' as const;

  constructor(
    private readonly store: StampAutoTopUpStore,
    private readonly notifier: Notifier,
    private readonly logger: Pick<Logger, 'info' | 'warn'>,
  ) {}

  /** One run in a tick: the tick's reading of the marked stamps, and whether the wallet job is paused. */
  async run(context: AutoTopUpTickContext): Promise<AutoTopUpJobResult> {
    const walletJob = (await this.store.jobs()).find((row) => row.job === 'wallet');
    const marks = context.stamps.map((stamp) => stamp.mark);
    const [saved, topUps] = await Promise.all([
      this.store.settings(),
      this.store.lastConfirmedTopUps(marks.map((mark) => mark.batchId)),
    ]);
    const input = alertJobInputOf(context, walletJob?.paused === true, {
      settingsSavedAt: saved?.updatedAt ?? null,
      confirmedTopUps: new Map(topUps.map((topUp) => [topUp.batchId, topUp.confirmedAt])),
    });
    return this.runReadings(input, marks);
  }

  /** The run over readings already made, for these marks. */
  async runReadings(input: AlertJobInput, marks: readonly AutoTopUpMarkRow[]): Promise<AutoTopUpJobResult> {
    const { now, settings } = input;
    const planned: PlannedStamp[] = [];
    let unread = 0;

    for (const mark of marks) {
      const reading = input.readings.get(mark.batchId);
      if (reading === undefined) continue;
      if (reading.state === 'unread') {
        unread += 1;
        if (mark.unreadSince === null) await this.store.setUnreadSince(mark.batchId, now);
      } else if (mark.unreadSince !== null) {
        await this.store.setUnreadSince(mark.batchId, null);
      }
      if (reading.state === 'operable') {
        planned.push({ mark, reading, plan: autoTopUpStampPlan(reading, settings, input.postage) });
      }
    }

    // An added batch's top-up is paid by the brand wallet itself: no node's wallet is counted for it.
    const lacks = walletLacks(planned.filter((stamp) => stamp.plan.listed && !stamp.reading.node.contract));
    const alerts = new Map(marks.map((mark) => [mark.batchId, mark.alert]));

    // The alerts.
    let recorded = 0;
    for (const stamp of planned) {
      const { mark, plan, reading } = stamp;
      if (!plan.listed) {
        if (mark.alert !== null) await this.store.setAlert(mark.batchId, null);
        alerts.set(mark.batchId, null);
        continue;
      }
      const lack = reading.node.contract ? null : lacks.get(walletKey(reading.node))!;
      const sendPlur = lack ? (lack.lackByBatch.get(mark.batchId) ?? '0') : plan.costPlur;
      const lacksGas = lack?.lacksGas ?? false;
      let alertedAt: Date | null = null;
      const old = mark.alert;
      if (old !== null) {
        const renewal = alertRenewal(old, input.confirmedTopUps.get(mark.batchId) ?? null, input.settingsSavedAt, now);
        if (renewal === 'wait') continue;
        const within = BigInt(sendPlur) === 0n || autoTopUpWithinAlert(sendPlur, old.sendPlur);
        if (renewal === 'keep' && within) continue;
        // The notice already given covers fresh figures whose send is within it and adds no gas.
        if (renewal === 'saved' && within && (old.gasSend || !lacksGas)) alertedAt = old.alertedAt;
      }
      const alert: AutoTopUpAlert = {
        days: plan.days,
        costPlur: plan.costPlur,
        costWithMarginPlur: plan.costWithMarginPlur,
        sendPlur,
        gasSend: lacksGas,
        recordedAt: now,
        alertedAt,
      };
      await this.store.setAlert(mark.batchId, alert);
      alerts.set(mark.batchId, alert);
      recorded += 1;
    }
    for (const mark of marks) {
      if (input.readings.get(mark.batchId)?.state === 'expired' && mark.alert !== null) {
        await this.store.setAlert(mark.batchId, null);
        alerts.set(mark.batchId, null);
      }
    }

    const warnings = await this.reckonWarnings(input, marks, planned, lacks);

    // The notices. With no channel on, the tab alone shows the alerts and the warnings.
    const on = await this.notifier.on();
    const noticesRow = await this.store.notices();
    const notes: string[] = [];
    const retryNote = await this.retryWaiting(now, alerts, warnings);
    if (retryNote !== null) notes.push(retryNote);
    const comingNote = await this.giveComingAlerts(input, planned, alerts, lacks, on, noticesRow);
    if (comingNote !== null) notes.push(comingNote);
    const warningNote = await this.noticeWarnings(now, warnings, on, noticesRow);
    if (warningNote !== null) notes.push(warningNote);

    const coming = planned.filter((stamp) => stamp.plan.listed).length;
    const summary = [
      `${coming} of ${plural(marks.length, 'marked stamp')} ${coming === 1 ? 'has' : 'have'} a top-up coming`,
      ...(recorded > 0 ? [`${plural(recorded, 'alert')} recorded`] : []),
      ...(unread > 0 ? [`${unread} could not be read`] : []),
      `${plural(warnings.length, 'warning')} standing`,
      ...(on ? [] : ['no notification channel is on']),
    ].join(', ');
    return {
      ok: !notes.some((note) => note.startsWith(NOT_TAKEN)),
      outcome: `${[summary, ...notes].join('. ')}.`,
    };
  }

  /**
   * Raises the warnings whose cause stands, words them anew, and clears the ones whose cause ended. A failed top-up is
   * raised here for the causes this job sees from the funding view: a stamp with a top-up coming whose node has been
   * unread for an hour, and a due stamp on a short node for an hour while the wallet job is paused. It is cleared once
   * the stamp is no longer due. Answers the warnings that stand after it.
   */
  private async reckonWarnings(
    input: AlertJobInput,
    marks: readonly AutoTopUpMarkRow[],
    planned: readonly PlannedStamp[],
    lacks: ReadonlyMap<string, WalletLack>,
  ): Promise<AutoTopUpWarningRow[]> {
    const { now, settings } = input;
    const wallet = input.brandWallet;

    // The brand wallet's xBZZ against 30 days of top-ups for the stamps that can be topped up, with no margin.
    const xbzzKey: AutoTopUpWarningKey = { kind: 'wallet_xbzz', batchId: null };
    const estimate = autoTopUpMonthlyEstimatePlur(input.estimateDepths, input.postage);
    if (wallet === null) {
      await this.store.clearWarning(xbzzKey);
    } else if (wallet.xbzzPlur !== null) {
      if (BigInt(wallet.xbzzPlur) < BigInt(estimate)) {
        const message = walletXbzzWarningText({
          balancePlur: wallet.xbzzPlur,
          monthlyEstimatePlur: estimate,
          walletAddress: wallet.address,
        });
        await this.store.raiseWarning(xbzzKey, message, now);
      } else {
        await this.store.clearWarning(xbzzKey);
      }
    }

    const xdaiKey: AutoTopUpWarningKey = { kind: 'wallet_xdai', batchId: null };
    if (wallet === null) {
      await this.store.clearWarning(xdaiKey);
    } else if (wallet.xdaiWei !== null) {
      if (BigInt(wallet.xdaiWei) < BigInt(settings.xdaiWarningWei)) {
        const message = walletXdaiWarningText({
          balanceWei: wallet.xdaiWei,
          thresholdWei: settings.xdaiWarningWei,
          walletAddress: wallet.address,
        });
        await this.store.raiseWarning(xdaiKey, message, now);
      } else {
        await this.store.clearWarning(xdaiKey);
      }
    }

    await this.reckonChequebooks(input);

    const plannedById = new Map(planned.map((stamp) => [stamp.mark.batchId, stamp]));
    for (const mark of marks) {
      const reading = input.readings.get(mark.batchId);
      if (reading === undefined) continue;
      const failedKey: AutoTopUpWarningKey = { kind: 'topup_failed', batchId: mark.batchId };
      const expiredKey: AutoTopUpWarningKey = { kind: 'stamp_expired', batchId: mark.batchId };

      if (reading.state === 'expired') {
        await this.store.clearWarning(failedKey);
        await this.store.raiseWarning(expiredKey, stampExpiredWarningText(reading.name), now);
        continue;
      }
      await this.store.clearWarning(expiredKey);

      if (reading.state === 'unread') {
        // A stamp with a top-up coming at its last reading, unread for an hour, may be running out unseen.
        const due = reading.ttlSeconds !== null && reading.ttlSeconds < settings.topUpUnderDays * SECONDS_PER_DAY;
        if ((mark.alert !== null || due) && msSince(mark.unreadSince ?? now, now) >= FAILS_AFTER_MS) {
          const message = topUpFailedWarningText({
            stamp: reading.name,
            ttlSeconds: reading.ttlSeconds,
            reason: `${reading.reason}, for an hour or more.`,
            action: `Check ${reading.name.nodeLabel}; top the stamp up on Funding → Stamps once it reads.`,
          });
          await this.store.raiseWarning(failedKey, message, now);
        }
        continue;
      }
      if (reading.state === 'waiting') continue;

      const stamp = plannedById.get(mark.batchId)!;
      if (stamp.plan.phase !== 'due') {
        await this.store.clearWarning(failedKey);
        continue;
      }
      if (stamp.reading.node.contract) {
        // Nothing but the wallet job tops an added batch up.
        if (input.walletJobPaused && dueForMs(stamp, settings) >= FAILS_AFTER_MS) {
          const message = topUpFailedWarningText({
            stamp: stamp.reading.name,
            ttlSeconds: stamp.reading.ttlSeconds,
            reason: `The brand wallet tops ${stamp.reading.node.label} up by contract, and the wallet job is paused.`,
            action: `Top it up on Funding → Stamps, or resume the wallet job on Funding → Auto top-up.`,
          });
          await this.store.raiseWarning(failedKey, message, now);
        }
        continue;
      }
      const lack = lacks.get(walletKey(stamp.reading.node));
      const short = BigInt(lack?.lackByBatch.get(mark.batchId) ?? '0') > 0n;
      if (input.walletJobPaused && short && dueForMs(stamp, settings) >= FAILS_AFTER_MS) {
        const message = topUpFailedWarningText({
          stamp: stamp.reading.name,
          ttlSeconds: stamp.reading.ttlSeconds,
          reason: `${stamp.reading.node.label} is short of xBZZ and the wallet job is paused.`,
          action: `Fund ${stamp.reading.node.label} on Funding → Balance, or resume the wallet job on Funding → Auto top-up.`,
        });
        await this.store.raiseWarning(failedKey, message, now);
      }
    }
    return this.store.warnings();
  }

  /**
   * The chequebook warning, for every node the manager lists, each once: raised while the chequebook can pay out less
   * than the chequebook warning, cleared at or above it and for a node with no chequebook, and left as it stands while
   * the chequebook could not be read. A node the manager lists no more has its warning cleared.
   */
  private async reckonChequebooks(input: AlertJobInput): Promise<void> {
    const floor = BigInt(input.settings.chequebookWarningPlur);
    const listed = new Set<string>();
    for (const node of input.chequebookNodes) {
      listed.add(node.nodeId);
      const key: AutoTopUpWarningKey = { kind: 'chequebook_low', batchId: null, nodeId: node.nodeId };
      const { chequebook } = node;
      if (chequebook.state === 'unread') continue;
      if (chequebook.state === 'read' && BigInt(chequebook.availablePlur) < floor) {
        const message = chequebookLowWarningText({
          nodeLabel: node.label,
          gateway: node.gateway,
          added: node.added,
          availablePlur: chequebook.availablePlur,
          thresholdPlur: input.settings.chequebookWarningPlur,
        });
        await this.store.raiseWarning(key, message, input.now);
      } else {
        await this.store.clearWarning(key);
      }
    }
    for (const warning of await this.store.warnings()) {
      if (warning.kind === 'chequebook_low' && (warning.nodeId === null || !listed.has(warning.nodeId))) {
        await this.store.clearWarning(warning);
      }
    }
  }

  /**
   * Tries the notices that wait for a channel again. A waiting notice tells of a warning that stands, or of a stamp
   * whose alert is recorded; one about nothing that stands any more is dropped. Answers a note, or null with nothing
   * to tell.
   */
  private async retryWaiting(
    now: Date,
    alerts: ReadonlyMap<string, AutoTopUpAlert | null>,
    warnings: readonly AutoTopUpWarningRow[],
  ): Promise<string | null> {
    const standing = new Set([
      ...warnings.map(autoTopUpWarningSubject),
      ...[...alerts].flatMap(([batchId, alert]) => (alert === null ? [] : [autoTopUpComingSubject(batchId)])),
    ]);
    const outcome = await this.notifier.retryWaiting(now, (subject) => standing.has(subject));
    const parts = [
      ...(outcome.sent > 0 ? [`${plural(outcome.sent, 'waiting notice')} sent again`] : []),
      ...(outcome.waiting > 0 ? [`${plural(outcome.waiting, 'notice')} still waiting for a channel`] : []),
    ];
    return parts.length > 0 ? parts.join(', ') : null;
  }

  /**
   * Gives the recorded alerts not given yet. With a channel on, the "top-ups coming up" notice goes once a stamp among
   * them is upcoming or due, and lists every one of them; they count as given once one channel took it. It goes at
   * most once a day for stamps that turned upcoming as time passed. A stamp among them already due, or marked since the
   * last notice, and the numbers saved since then, send it at this run, so what the tab shows after a change is told
   * at once and the wallet job's wait starts. With no channel on each counts as given when it was recorded, since the
   * tab has shown it since.
   */
  private async giveComingAlerts(
    input: AlertJobInput,
    planned: readonly PlannedStamp[],
    alerts: ReadonlyMap<string, AutoTopUpAlert | null>,
    lacks: ReadonlyMap<string, WalletLack>,
    on: boolean,
    noticesRow: AutoTopUpNoticesRow,
  ): Promise<string | null> {
    const { now, settings } = input;
    const ungiven = planned
      .filter((stamp) => {
        const alert = alerts.get(stamp.mark.batchId) ?? null;
        return stamp.plan.listed && alert !== null && alert.alertedAt === null;
      })
      .sort((a, b) => a.reading.ttlSeconds - b.reading.ttlSeconds);
    if (ungiven.length === 0) return null;
    if (!on) {
      for (const stamp of ungiven) {
        await this.store.setAlerted([stamp.mark.batchId], alerts.get(stamp.mark.batchId)!.recordedAt);
      }
      return null;
    }
    const turned = ungiven.filter((stamp) => stamp.plan.phase !== 'healthy');
    if (turned.length === 0) return null;
    const last = noticesRow.lastComingAt;
    const changedSince = (at: Date | null) => at !== null && (last === null || at.getTime() > last.getTime());
    const atOnce =
      changedSince(input.settingsSavedAt) ||
      turned.some((stamp) => stamp.plan.phase === 'due' || changedSince(stamp.mark.markedAt));
    if (!atOnce && msSince(last, now) < ONCE_PER_MS) return null;

    const topUps: ComingTopUpText[] = ungiven.map((stamp) => ({
      stamp: stamp.reading.name,
      ttlSeconds: stamp.reading.ttlSeconds,
      dueAt: new Date(now.getTime() + stamp.plan.dueInSeconds * 1000),
      due: stamp.plan.phase === 'due',
      days: stamp.plan.days,
      costPlur: stamp.plan.costPlur,
    }));
    const notice = comingNotice({
      topUps,
      nodes: comingNodes(input, ungiven, alerts, lacks),
      lookAheadDays: settings.lookAheadDays,
      brandWallet: input.brandWallet,
    });
    const batchIds = ungiven.map((stamp) => stamp.mark.batchId);
    const failed = await this.send(notice, batchIds.map(autoTopUpComingSubject), now);
    if (failed !== null) return failed;
    await this.store.setAlerted(batchIds, now);
    await this.store.recordNotices({ lastComingAt: now });
    return `Sent the notice of ${plural(ungiven.length, 'coming top-up')}`;
  }

  /**
   * Sends the notices of the warnings: the first notice of each one not notified yet goes at once, all of them in one
   * notice, and the daily repeat of those still standing goes as one notice once a day. A stamp that expired is told
   * of once.
   */
  private async noticeWarnings(
    now: Date,
    warnings: readonly AutoTopUpWarningRow[],
    on: boolean,
    noticesRow: AutoTopUpNoticesRow,
  ): Promise<string | null> {
    if (!on || warnings.length === 0) return null;
    const notes: string[] = [];
    const item = (warning: AutoTopUpWarningRow): WarningNoticeItem => ({
      kind: warning.kind,
      message: warning.message,
      since: warning.since,
    });

    const fresh = warnings.filter((warning) => warning.notifiedAt === null);
    if (fresh.length > 0) {
      const failed = await this.send(newWarningsNotice(fresh.map(item)), fresh.map(autoTopUpWarningSubject), now);
      if (failed !== null) return failed;
      await this.store.setWarningsNotified(fresh, now);
      notes.push(`Sent the notice of ${plural(fresh.length, 'new warning')}`);
    }

    const freshIds = new Set(fresh.map(warningId));
    const standing = warnings.filter(
      (warning) => warning.kind !== 'stamp_expired' && !freshIds.has(warningId(warning)),
    );
    const repeatDue =
      standing.some((warning) => msSince(warning.notifiedAt, now) >= ONCE_PER_MS) &&
      msSince(noticesRow.lastRepeatAt, now) >= ONCE_PER_MS;
    if (repeatDue) {
      const failed = await this.send(
        standingWarningsNotice(standing.map(item)),
        standing.map(autoTopUpWarningSubject),
        now,
      );
      if (failed !== null) return [...notes, failed].join('. ');
      await this.store.setWarningsNotified(standing, now);
      await this.store.recordNotices({ lastRepeatAt: now });
      notes.push(`Sent the notice of ${plural(standing.length, 'standing warning')} again`);
    }
    return notes.length > 0 ? notes.join('. ') : null;
  }

  /**
   * Sends one notice, raised now, through the notifier. Answers null once one channel took it, or the note of why none
   * did, which is logged and never thrown; the next run sends it again. A channel that failed while another took it
   * gets it again from the notifier.
   */
  private async send(notice: Notice, subjects: readonly string[], now: Date): Promise<string | null> {
    const outcome = await this.notifier.notify({ ...notice, raisedAt: now, subjects });
    if (outcome.notified) return null;
    const why =
      outcome.failed.length === 0
        ? 'no channel is on.'
        : outcome.failed.map((failure) => `${failure.kind}: ${failure.error}`).join(' ');
    this.logger.warn(`[AutoTopUp] no channel took the notice "${notice.title}": ${why}`);
    return `${NOT_TAKEN} "${notice.title}": ${why}`;
  }
}

/** Per node of the coming top-ups: what it holds, what the brand wallet sends it, and when. */
function comingNodes(
  input: AlertJobInput,
  stamps: readonly PlannedStamp[],
  alerts: ReadonlyMap<string, AutoTopUpAlert | null>,
  lacks: ReadonlyMap<string, WalletLack>,
): ComingNodeText[] {
  const { now, settings } = input;
  const byNode = new Map<string, PlannedStamp[]>();
  for (const stamp of stamps) {
    const id = stamp.reading.node.nodeId;
    byNode.set(id, [...(byNode.get(id) ?? []), stamp]);
  }
  return [...byNode.values()].map((nodeStamps): ComingNodeText => {
    const node = nodeStamps[0]!.reading.node;
    const sendPlur = nodeStamps
      .reduce((sum, stamp) => sum + BigInt(alerts.get(stamp.mark.batchId)?.sendPlur ?? '0'), 0n)
      .toString();
    const floor = nodeStamps.some((stamp) => stamp.reading.ttlSeconds < 2 * settings.lookAheadDays * SECONDS_PER_DAY);
    const firstDueMs = Math.min(...nodeStamps.map((stamp) => stamp.plan.dueInSeconds)) * 1000;
    const when: ComingNodeText['when'] = node.contract
      ? input.walletJobPaused
        ? { kind: 'paused' }
        : floor
          ? { kind: 'now' }
          : { kind: 'at', at: new Date(now.getTime() + Math.max(settings.lookAheadDays * DAY_MS, firstDueMs)) }
      : node.pin === null
        ? { kind: 'not_sendable' }
        : node.pin !== 'pinned'
          ? { kind: 'unconfirmed' }
          : input.walletJobPaused
            ? { kind: 'paused' }
            : floor
              ? { kind: 'now' }
              : { kind: 'at', at: new Date(now.getTime() + Math.max(settings.lookAheadDays * DAY_MS, firstDueMs)) };
    return {
      nodeLabel: node.label,
      sendPlur,
      gasSendWei: !node.contract && lacks.get(walletKey(node))?.lacksGas === true ? NODE_GAS_FUND_WEI : null,
      when,
      contract: node.contract,
    };
  });
}

/** Whether the brand wallet may send to this node now: its address against the one an operator confirmed. */
function pinOf(context: AutoTopUpTickContext, nodeId: string, walletAddress: string | null): FundingPinState {
  const pinned = context.funding.pins.get(nodeId);
  if (pinned === undefined) return 'new';
  return walletAddress !== null && walletAddress.toLowerCase() === pinned ? 'pinned' : 'changed';
}

/**
 * One marked stamp as the alert job reads it, or null for one whose node the admin funds no more, which the stamp job
 * reports. A batch the node holds no more, or with no time left, is expired; a node or batch that could not be read,
 * or a node whose view of the chain is not known to be current, is unread; a batch not usable yet is waiting.
 */
export function alertReadingOf(context: AutoTopUpTickContext, stamp: AutoTopUpMarkedStamp): AlertStampReading | null {
  const { node, batch } = stamp;
  if (node === null) return null;
  const name: StampName = stampNameOf(context, stamp);
  if (batch === null || batch.state === 'expired' || batch.state === 'gone' || batch.ttlSeconds === 0) {
    return { state: 'expired', name };
  }
  if (node.readError !== null || batch.readError !== null || batch.depth === null || batch.ttlSeconds === null) {
    return { state: 'unread', name, ttlSeconds: batch.ttlSeconds, reason: `${name.nodeLabel} can't be read` };
  }
  if (stamp.chainCurrent !== true) {
    const reason =
      stamp.chainCurrent === false
        ? `${name.nodeLabel}'s view of the chain is behind`
        : `${name.nodeLabel}'s view of the chain is unknown`;
    return { state: 'unread', name, ttlSeconds: batch.ttlSeconds, reason };
  }
  if (batch.usable !== true) return { state: 'waiting', name };
  return {
    state: 'operable',
    name,
    depth: batch.depth,
    ttlSeconds: batch.ttlSeconds,
    node: {
      nodeId: node.nodeId,
      label: node.label,
      walletAddress: node.walletAddress,
      xbzzPlur: node.xbzzPlur,
      xdaiWei: node.xdaiWei,
      pin: stamp.added ? null : pinOf(context, node.nodeId, node.walletAddress),
      contract: stamp.added !== null,
    },
  };
}

/**
 * Whether a recorded alert still covers the stamp's coming top-up, since an alert covers one top-up only:
 *
 * - `toppedUp`: a top-up of the stamp was confirmed after it was recorded, and the reading, made after `now`, holds it;
 * - `wait`: one was confirmed after it was recorded but after `now` too, so the reading may not hold it yet, and the
 *   alert waits for the next run as it is;
 * - `saved`: the numbers were saved after it was recorded;
 * - `keep`: neither, and the amount rule alone records it again.
 */
function alertRenewal(
  alert: AutoTopUpAlert,
  confirmedTopUpAt: Date | null,
  settingsSavedAt: Date | null,
  now: Date,
): 'toppedUp' | 'wait' | 'saved' | 'keep' {
  if (confirmedTopUpAt !== null && confirmedTopUpAt.getTime() > alert.recordedAt.getTime()) {
    return confirmedTopUpAt.getTime() <= now.getTime() ? 'toppedUp' : 'wait';
  }
  if (settingsSavedAt !== null && settingsSavedAt.getTime() > alert.recordedAt.getTime()) return 'saved';
  return 'keep';
}

/** What the alert job reads of the store beside the tick: when the numbers were saved, and the confirmed top-ups. */
export type AlertJobHistory = Pick<AlertJobInput, 'settingsSavedAt' | 'confirmedTopUps'>;

/** The alert job's input from a tick's context. */
export function alertJobInputOf(
  context: AutoTopUpTickContext,
  walletJobPaused: boolean,
  history: AlertJobHistory,
): AlertJobInput {
  const readings = new Map<string, AlertStampReading>();
  for (const stamp of context.stamps) {
    const reading = alertReadingOf(context, stamp);
    if (reading !== null) readings.set(stamp.mark.batchId, reading);
  }
  const wallet = context.funding.brandWallet;
  return {
    now: context.now,
    settings: context.settings,
    postage: context.funding.postage,
    brandWallet:
      wallet === null ? null : { address: wallet.address, xbzzPlur: wallet.xbzzPlur, xdaiWei: wallet.xdaiWei },
    walletJobPaused,
    readings,
    estimateDepths: estimateDepthsOf(context.stamps),
    chequebookNodes: chequebookNodesOf(context.funding.inventory),
    ...history,
  };
}

/**
 * Every node the inventory lists, each stage's nodes and then the catalogue node, once by node id, and then every
 * chequebook added by hand, under its `added:` id. A node listed in
 * several places, a node pool two stages share or the catalogue node that is a stage's too, is kept where its
 * chequebook can be moved, as the Chequebooks tab keeps it, or else where it is first listed.
 */
export function chequebookNodesOf(inventory: FundingInventory): AlertChequebookNode[] {
  const byId = new Map<string, FundingNode>();
  for (const node of [
    ...inventory.stages.flatMap((stage) => stage.nodes),
    ...(inventory.catalogue ? [inventory.catalogue] : []),
  ]) {
    const kept = byId.get(node.nodeId);
    if (!kept || (!movableChequebook(kept) && movableChequebook(node))) byId.set(node.nodeId, node);
  }
  const nodes = [...byId.values()].map((node): AlertChequebookNode => {
    const chequebook = node.chequebook;
    let state: AlertChequebookState;
    if (chequebook === null) state = { state: 'none' };
    else if (chequebook === undefined || chequebook.readError !== null || chequebook.availablePlur === null) {
      state = { state: 'unread' };
    } else state = { state: 'read', availablePlur: chequebook.availablePlur };
    return {
      nodeId: node.nodeId,
      label: node.label,
      gateway: node.role === 'gateway',
      added: false,
      chequebook: state,
    };
  });
  // An added chequebook goes by its total: only the node that wrote its cheques knows what is not cashed yet.
  const added = (inventory.addedChequebooks ?? []).map((chequebook): AlertChequebookNode => ({
    nodeId: addedFundingId(chequebook.address.toLowerCase()),
    label: chequebook.label,
    gateway: false,
    added: true,
    chequebook:
      chequebook.readError !== null || chequebook.totalPlur === null
        ? { state: 'unread' }
        : { state: 'read', availablePlur: chequebook.totalPlur },
  }));
  return [...nodes, ...added];
}
