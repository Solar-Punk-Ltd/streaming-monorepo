import {
  AUTO_TOPUP_ONCE_PER_SECONDS,
  AUTO_TOPUP_UNREAD_FAILS_AFTER_SECONDS,
  autoTopUpDailyCeilingPlur,
  autoTopUpMonthlyEstimatePlur,
  autoTopUpSendTiming,
  autoTopUpWithinAlert,
  NODE_GAS_FUND_WEI,
  stampTopUpQuote,
  type AutoTopUpSettings,
  type FundingTransferItemRequest,
} from '@streaming-monorepo/web2-admin-common';

import { randomUUID } from 'node:crypto';

import type { FundingAccountAnswer, FundingPostage } from '@streaming-monorepo/contracts';

import { getErrorMessage } from '../../utils/errorUtils.js';
import { STAMP_AUTO_TOPUP } from '../actor.js';
import { FundingBusyError } from '../errors/index.js';
import { Logger } from '../Logger.js';

import type {
  AutoTopUpFunding,
  AutoTopUpJobResult,
  AutoTopUpJobRunner,
  AutoTopUpTickContext,
} from './autoTopUpJobs.js';
import {
  dueForSeconds,
  estimateDepthsOf,
  readStamp,
  stampNameOf,
  walletGroupsOf,
  type ReadyStamp,
} from './autoTopUpReadings.js';
import { topUpFailedWarningText, xbzzAmount, xbzzText, xdaiText } from './autoTopUpTexts.js';
import { callName, nodeName, type FundingContractPlan, type FundingService } from './FundingService.js';
import type { FundingTransferRow } from './FundingTransferRepository.js';
import type { StampAutoTopUpStore } from './StampAutoTopUpStore.js';

/**
 * What the wallet job uses of the store: what it sent in the last day, the warning of a top-up it cannot send for,
 * which it clears once a top-up by contract is confirmed, and when each added batch's last top-up was confirmed.
 */
export type AutoTopUpWalletJobStore = Pick<
  StampAutoTopUpStore,
  'systemSendsSince' | 'raiseWarning' | 'clearWarning' | 'lastConfirmedTopUps'
>;

export interface AutoTopUpWalletJobDeps {
  /**
   * The send of the Balance tab, behind no password: the job calls the service the route calls. And the brand
   * wallet's contract calls, which top up an added batch, and their follow-up.
   */
  funding: Pick<FundingService, 'send' | 'callContracts' | 'refreshCalls'>;
  store: AutoTopUpWalletJobStore;
}

/** What one node is sent: the xBZZ its due top-ups lack and the gas, for the stamps named. */
export interface AutoTopUpNodeSend {
  nodeId: string;
  nodeLabel: string;
  /** PLUR as a decimal string, `0` when only gas is sent. */
  xbzzPlur: string;
  /** Whether it is sent `NODE_GAS_FUND_WEI`. */
  gas: boolean;
  /** The least time a stamp it is sent for has left, which orders the sends. */
  ttlSeconds: number;
  /** Whether a stamp it is sent for goes at the floor, under two look-aheads left, without the day's notice. */
  floor: boolean;
  batchIds: string[];
}

/**
 * Why a node a send was worked out for gets nothing in a run: no operator confirmed its wallet; it answers another
 * wallet than the one confirmed; the send would pass the daily ceiling; the brand wallet cannot cover it in full; or
 * the admin holds no brand wallet key. The ceiling and the brand wallet hold back the node and every node after it.
 */
export type AutoTopUpSendHold = 'unconfirmed' | 'changed' | 'ceiling' | 'brand_wallet' | 'no_brand_wallet';

/** What the wallet job works out from one reading, before it sends. */
export interface AutoTopUpWalletRun {
  /** The sends to make, the node with the least time left first. */
  sends: AutoTopUpNodeSend[];
  /** The sends worked out and held back, with why. */
  held: { send: AutoTopUpNodeSend; hold: AutoTopUpSendHold }[];
  /**
   * Due top-ups whose node is short and nothing is sent for: its alert is not a look-ahead old yet (`notice`), or the
   * top-up lacks more than its alert said and waits for a new one (`alert`). Every less urgent top-up of the wallet
   * waits with it, since the stamp job tops a wallet's stamps up the least time left first.
   */
  waiting: { batchId: string; why: 'notice' | 'alert' }[];
  /** The nodes that need gas and were sent some within the last day, so none goes now, with the stamps it was for. */
  gasToday: { nodeId: string; nodeLabel: string; batchIds: string[] }[];
}

export interface AutoTopUpWalletInput {
  /** The ready, due stamps. */
  due: readonly ReadyStamp[];
  settings: AutoTopUpSettings;
  /** The moment of the tick, in ms. */
  now: number;
  funding: AutoTopUpFunding;
  /** The daily ceiling in force, PLUR. */
  ceilingPlur: string;
  /** What the system sent in xBZZ within the last day, PLUR. */
  sentTodayPlur: string;
  /** The nodes the system sent xDAI to within the last day. */
  gasNodeIds: readonly string[];
}

/**
 * The sends of one run (docs/architecture/funding.md, "From alert to top-up", and the wallet job's limits in "Safety
 * rules"). For each wallet, over its due top-ups the least time left first (`autoTopUpWalletPlan`), every top-up it
 * does not cover is sent for in turn: what it lacks for the cost plus the margin, while its notice allows a send
 * (`autoTopUpSendTiming`: `go`, or `floor` under two look-aheads left) and, at `go`, while that is within what its
 * alert said (`autoTopUpWithinAlert`). The first that may not be sent for stops the wallet's sends there. Gas,
 * `NODE_GAS_FUND_WEI`, goes with them when the wallet lacks it, its alert said so or a top-up goes at the floor, and no
 * gas went to the node within the last day. A wallet's send goes to the node of its most urgent top-up, which must
 * answer the wallet an operator confirmed. Then the sends are taken the least time left first, each in full within the
 * daily ceiling and what the brand wallet holds, fees counted as the send counts them; the first that does not fit
 * holds back itself and every send after it.
 */
export function planWalletSends(input: AutoTopUpWalletInput): AutoTopUpWalletRun {
  const { settings, now, funding } = input;
  const run: AutoTopUpWalletRun = { sends: [], held: [], waiting: [], gasToday: [] };
  const worked: AutoTopUpNodeSend[] = [];
  for (const group of walletGroupsOf(input.due)) {
    let xbzz = 0n;
    let gas = false;
    let floor = false;
    let ttlSeconds = Number.POSITIVE_INFINITY;
    let target: ReadyStamp | null = null;
    const batchIds: string[] = [];
    for (const [index, item] of group.plan.items.entries()) {
      if (item.covered) continue;
      const stamp = group.stamps[index]!;
      const alert = stamp.stamp.mark.alert;
      const timing = autoTopUpSendTiming(
        { alertedAt: alert?.alertedAt?.getTime() ?? null, ttlSeconds: stamp.batch.ttlSeconds },
        settings,
        now,
      );
      if (timing === 'wait') {
        run.waiting.push({ batchId: item.batchId, why: 'notice' });
        break;
      }
      if (
        timing === 'go' &&
        BigInt(item.lackPlur) > 0n &&
        !autoTopUpWithinAlert(item.lackPlur, alert?.sendPlur ?? null)
      ) {
        run.waiting.push({ batchId: item.batchId, why: 'alert' });
        break;
      }
      xbzz += BigInt(item.lackPlur);
      if (group.plan.lacksGas && (timing === 'floor' || alert?.gasSend === true)) gas = true;
      floor ||= timing === 'floor';
      ttlSeconds = Math.min(ttlSeconds, stamp.batch.ttlSeconds);
      target ??= stamp;
      batchIds.push(item.batchId);
    }
    if (!target) continue;
    if (gas && input.gasNodeIds.includes(target.node.nodeId)) {
      gas = false;
      run.gasToday.push({ nodeId: target.node.nodeId, nodeLabel: target.node.label, batchIds: [...batchIds] });
    }
    if (xbzz === 0n && !gas) continue;
    const send: AutoTopUpNodeSend = {
      nodeId: target.node.nodeId,
      nodeLabel: target.node.label,
      xbzzPlur: xbzz.toString(),
      gas,
      ttlSeconds,
      floor,
      batchIds,
    };
    const pinned = funding.pins.get(target.node.nodeId);
    if (pinned === undefined) run.held.push({ send, hold: 'unconfirmed' });
    else if (pinned !== target.node.walletAddress.toLowerCase()) run.held.push({ send, hold: 'changed' });
    else worked.push(send);
  }

  worked.sort((a, b) => a.ttlSeconds - b.ttlSeconds || (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0));
  const brand = funding.brandWallet;
  if (!brand) {
    run.held.push(...worked.map((send) => ({ send, hold: 'no_brand_wallet' as const })));
    return run;
  }
  const fee = BigInt(brand.maxFeePerGasWei);
  let ceilingLeft = BigInt(input.ceilingPlur) - BigInt(input.sentTodayPlur);
  let xbzzLeft = BigInt(brand.xbzzPlur);
  let xdaiLeft = BigInt(brand.xdaiWei);
  let stopped: AutoTopUpSendHold | null = null;
  for (const send of worked) {
    const xbzz = BigInt(send.xbzzPlur);
    const xdai =
      (xbzz > 0n ? BigInt(brand.gasBzzTransfer) * fee : 0n) +
      (send.gas ? BigInt(NODE_GAS_FUND_WEI) + BigInt(brand.gasNative) * fee : 0n);
    if (!stopped && xbzz > ceilingLeft) stopped = 'ceiling';
    if (!stopped && (xbzz > xbzzLeft || xdai > xdaiLeft)) stopped = 'brand_wallet';
    if (stopped) {
      run.held.push({ send, hold: stopped });
      continue;
    }
    ceilingLeft -= xbzz;
    xbzzLeft -= xbzz;
    xdaiLeft -= xdai;
    run.sends.push(send);
  }
  return run;
}

/** What the sends to the nodes of a run took from the brand wallet: the xBZZ sent, and the xDAI sent and in fees. */
interface NodeSendsResult {
  ok: boolean;
  outcome: string;
  spent: { xbzzPlur: bigint; xdaiWei: bigint };
}

/** What `sends` take from the brand wallet, fees counted as `planWalletSends` counts them. */
function sendsCost(
  sends: readonly AutoTopUpNodeSend[],
  brand: FundingAccountAnswer | null,
): { xbzzPlur: bigint; xdaiWei: bigint } {
  if (!brand) return { xbzzPlur: 0n, xdaiWei: 0n };
  const fee = BigInt(brand.maxFeePerGasWei);
  let xbzzPlur = 0n;
  let xdaiWei = 0n;
  for (const send of sends) {
    const xbzz = BigInt(send.xbzzPlur);
    xbzzPlur += xbzz;
    xdaiWei +=
      (xbzz > 0n ? BigInt(brand.gasBzzTransfer) * fee : 0n) +
      (send.gas ? BigInt(NODE_GAS_FUND_WEI) + BigInt(brand.gasNative) * fee : 0n);
  }
  return { xbzzPlur, xdaiWei };
}

/** A due added batch's top-up, which the brand wallet pays for itself by contract, as one run works it out. */
export interface AutoTopUpContractTopUp {
  stamp: ReadyStamp;
  plan: Extract<FundingContractPlan, { kind: 'stamp_topup' }>;
  /** Whether it goes at the floor, under two look-aheads left, without the day's notice. */
  floor: boolean;
}

/**
 * Why a top-up by contract is held back in a run: it would pass the daily ceiling; the brand wallet cannot cover it
 * and its gas; the admin holds no brand wallet key; or the manager gives no gas limits for the calls. The ceiling and
 * the brand wallet hold back the top-up and every one after it.
 */
export type AutoTopUpContractHold = 'ceiling' | 'brand_wallet' | 'no_brand_wallet' | 'no_gas_limits';

export interface AutoTopUpContractRun {
  /** The top-ups to ask for, the least time left first. */
  calls: AutoTopUpContractTopUp[];
  held: { topUp: AutoTopUpContractTopUp; hold: AutoTopUpContractHold }[];
  /** Due top-ups that wait for their alert's notice, or for a new alert since they cost more than it said. */
  waiting: { batchId: string; why: 'notice' | 'alert' }[];
}

export interface AutoTopUpContractInput {
  /** The ready, due added batches. */
  due: readonly ReadyStamp[];
  settings: AutoTopUpSettings;
  now: number;
  postage: FundingPostage;
  brandWallet: FundingAccountAnswer | null;
  /** What the daily ceiling has left after the last day's sends and this run's, PLUR. */
  ceilingLeftPlur: bigint;
  /** What the brand wallet holds after this run's sends to the nodes. */
  xbzzLeftPlur: bigint;
  xdaiLeftWei: bigint;
}

/**
 * The top-ups by contract of one run (docs/architecture/funding.md, "Added batches and chequebooks"), under the wallet
 * job's limits. Each due added batch, the least time left first, is topped up by the days its rule gives, paid by the
 * brand wallet with an approval and the postage contract's `topUp`: while its notice allows it (`autoTopUpSendTiming`:
 * `go` a look-ahead after its alert, or `floor` at once under two look-aheads left) and, at `go`, while its cost is
 * within what its alert said (`autoTopUpWithinAlert`). Then each in full within the daily ceiling, counted with the
 * sends to the nodes, and what the brand wallet holds, the gas of both calls counted; the first that does not fit holds
 * back itself and every one after it.
 */
export function planContractTopUps(input: AutoTopUpContractInput): AutoTopUpContractRun {
  const run: AutoTopUpContractRun = { calls: [], held: [], waiting: [] };
  const due = [...input.due].sort((a, b) => a.batch.ttlSeconds - b.batch.ttlSeconds);
  const worked: AutoTopUpContractTopUp[] = [];
  for (const stamp of due) {
    const batchId = stamp.batch.batchId.toLowerCase();
    const alert = stamp.stamp.mark.alert;
    const timing = autoTopUpSendTiming(
      { alertedAt: alert?.alertedAt?.getTime() ?? null, ttlSeconds: stamp.batch.ttlSeconds },
      input.settings,
      input.now,
    );
    if (timing === 'wait' || stamp.plan.days < 1) {
      run.waiting.push({ batchId, why: 'notice' });
      continue;
    }
    const quote = stampTopUpQuote(stamp.plan.days, stamp.batch.depth, stamp.batch.ttlSeconds, input.postage);
    if (timing === 'go' && !autoTopUpWithinAlert(quote.costPlur, alert?.sendPlur ?? null)) {
      run.waiting.push({ batchId, why: 'alert' });
      continue;
    }
    worked.push({
      stamp,
      plan: {
        kind: 'stamp_topup',
        targetId: stamp.node.nodeId,
        targetLabel: stamp.node.label,
        batchId,
        amountPerChunkPlur: quote.amountPerChunkPlur,
        costPlur: quote.costPlur,
      },
      floor: timing === 'floor',
    });
  }

  const brand = input.brandWallet;
  if (!brand) {
    run.held.push(...worked.map((topUp) => ({ topUp, hold: 'no_brand_wallet' as const })));
    return run;
  }
  let ceilingLeft = input.ceilingLeftPlur;
  let xbzzLeft = input.xbzzLeftPlur;
  let xdaiLeft = input.xdaiLeftWei;
  let stopped: AutoTopUpContractHold | null = null;
  for (const topUp of worked) {
    if (brand.gasBzzApprove === undefined || brand.gasPostageTopUp === undefined) {
      run.held.push({ topUp, hold: 'no_gas_limits' });
      continue;
    }
    const cost = BigInt(topUp.plan.costPlur);
    const gas = (BigInt(brand.gasBzzApprove) + BigInt(brand.gasPostageTopUp)) * BigInt(brand.maxFeePerGasWei);
    if (!stopped && cost > ceilingLeft) stopped = 'ceiling';
    if (!stopped && (cost > xbzzLeft || gas > xdaiLeft)) stopped = 'brand_wallet';
    if (stopped) {
      run.held.push({ topUp, hold: stopped });
      continue;
    }
    ceilingLeft -= cost;
    xbzzLeft -= cost;
    xdaiLeft -= gas;
    run.calls.push(topUp);
  }
  return run;
}

/** Why a top-up by contract was held back, in a sentence. */
function contractHoldText(
  { topUp, hold }: { topUp: AutoTopUpContractTopUp; hold: AutoTopUpContractHold },
  input: Pick<AutoTopUpWalletInput, 'ceilingPlur' | 'sentTodayPlur'>,
): string {
  const label = topUp.plan.targetLabel;
  const cost = xbzzText(topUp.plan.costPlur);
  switch (hold) {
    case 'ceiling':
      return `${label} was not topped up: its ${cost} would pass the daily ceiling of ${xbzzText(input.ceilingPlur)}, of which ${xbzzText(input.sentTodayPlur)} went in the last 24 hours.`;
    case 'brand_wallet':
      return `${label} was not topped up: the brand wallet cannot cover its ${cost} in full, gas counted.`;
    case 'no_brand_wallet':
      return `${label} was not topped up: there is no brand wallet to pay for it, since BRAND_WALLET_SECRET is unset.`;
    case 'no_gas_limits':
      return `${label} was not topped up: the manager gives no gas limits for a top-up by contract.`;
  }
}

/** Why a held top-up by contract cannot be paid for, and what a person can do, for its warning. */
function contractHoldFailure(
  { topUp, hold }: { topUp: AutoTopUpContractTopUp; hold: AutoTopUpContractHold },
  input: Pick<AutoTopUpWalletInput, 'ceilingPlur' | 'sentTodayPlur' | 'funding'>,
): { reason: string; action: string } {
  const label = topUp.plan.targetLabel;
  const who = `The brand wallet's top-up of ${label} costs ${xbzzText(topUp.plan.costPlur)}`;
  switch (hold) {
    case 'ceiling':
      return {
        reason: `${who}, over the daily ceiling (${xbzzAmount(input.sentTodayPlur)} of ${xbzzText(input.ceilingPlur)} used).`,
        action: `Top ${label} up on Funding → Stamps, or raise the daily ceiling.`,
      };
    case 'brand_wallet':
      return {
        reason: `${who}; the brand wallet can't cover it, gas counted.`,
        action: `Send xBZZ and xDAI to ${input.funding.brandWallet?.address ?? 'the brand wallet'} on Gnosis Chain.`,
      };
    case 'no_brand_wallet':
      return {
        reason: `${who}; there is no brand wallet (BRAND_WALLET_SECRET is unset).`,
        action: `Top ${label} up outside the admin, or give the admin a brand wallet.`,
      };
    case 'no_gas_limits':
      return {
        reason: `${who}; the manager gives no gas limits for a top-up by contract.`,
        action: 'Update the manager, or top it up outside the admin.',
      };
  }
}

/** The added batches nothing is asked for yet, and why, in sentences. */
function contractWaitingText(run: AutoTopUpContractRun): string[] {
  const notice = run.waiting.filter((wait) => wait.why === 'notice').length;
  const alert = run.waiting.filter((wait) => wait.why === 'alert').length;
  return [
    ...(notice > 0 ? [`Added batches waiting for their top-up's alert to be a look-ahead old: ${notice}.`] : []),
    ...(alert > 0
      ? [`Added batches whose top-up costs more than their alert said, waiting for a new alert: ${alert}.`]
      : []),
  ];
}

function plural(count: number, one: string): string {
  return `${count} ${count === 1 ? one : `${one}s`}`;
}

const logger = Logger.getInstance();

/** The transfers of the sends: xBZZ for what each node lacks, and xDAI for its gas. */
export function transfersOf(sends: readonly AutoTopUpNodeSend[]): FundingTransferItemRequest[] {
  return sends.flatMap((send) => [
    ...(BigInt(send.xbzzPlur) > 0n ? [{ nodeId: send.nodeId, kind: 'xbzz' as const, amount: send.xbzzPlur }] : []),
    ...(send.gas ? [{ nodeId: send.nodeId, kind: 'xdai' as const, amount: NODE_GAS_FUND_WEI }] : []),
  ]);
}

function nameOf(send: AutoTopUpNodeSend): string {
  return nodeName({ label: send.nodeLabel, nodeId: send.nodeId });
}

/** `0.36 xBZZ and 0.01 xDAI for gas`: what a node lacks, as a warning says it. */
function lackText(send: AutoTopUpNodeSend): string {
  const parts = [
    ...(BigInt(send.xbzzPlur) > 0n ? [xbzzText(send.xbzzPlur)] : []),
    ...(send.gas ? [`${xdaiText(NODE_GAS_FUND_WEI)} for gas`] : []),
  ];
  return parts.join(' and ');
}

/** What a send gives a node, in words. */
function sendText(send: AutoTopUpNodeSend): string {
  const parts = [
    ...(BigInt(send.xbzzPlur) > 0n ? [xbzzText(send.xbzzPlur)] : []),
    ...(send.gas ? [`${xdaiText(NODE_GAS_FUND_WEI)} for its gas`] : []),
  ];
  const floor = send.floor ? ', without the day of notice, since a stamp of it has under two look-aheads left' : '';
  return `${parts.join(' and ')} to ${nameOf(send)}${floor}`;
}

/** Why a node got nothing, in a sentence. */
function holdText(
  { send, hold }: { send: AutoTopUpNodeSend; hold: AutoTopUpSendHold },
  input: Pick<AutoTopUpWalletInput, 'ceilingPlur' | 'sentTodayPlur'>,
): string {
  const who = nameOf(send);
  switch (hold) {
    case 'unconfirmed':
      return `Nothing was sent to ${who}: no operator has confirmed its wallet. Confirm it on the Balance tab.`;
    case 'changed':
      return `Nothing was sent to ${who}: it answers another wallet than the one an operator confirmed. Check it, and confirm it again on the Balance tab.`;
    case 'ceiling':
      return `Nothing was sent to ${who}: its ${xbzzText(send.xbzzPlur)} would pass the daily ceiling of ${xbzzText(input.ceilingPlur)}, of which ${xbzzText(input.sentTodayPlur)} went in the last 24 hours.`;
    case 'brand_wallet':
      return `Nothing was sent to ${who}: the brand wallet cannot cover its ${xbzzText(send.xbzzPlur)}${send.gas ? ` and ${xdaiText(NODE_GAS_FUND_WEI)}` : ''} in full, fees counted.`;
    case 'no_brand_wallet':
      return `Nothing was sent to ${who}: there is no brand wallet to send from, since BRAND_WALLET_SECRET is unset.`;
  }
}

/** The short nodes nothing is sent to yet, and why, in sentences. */
function waitingText(plan: AutoTopUpWalletRun): string[] {
  const notice = plan.waiting.filter((wait) => wait.why === 'notice').length;
  const alert = plan.waiting.filter((wait) => wait.why === 'alert').length;
  return [
    ...(notice > 0 ? [`Short nodes waiting for their top-up's alert to be a look-ahead old: ${notice}.`] : []),
    ...(alert > 0
      ? [`Short nodes that lack more than their top-up's alert said, waiting for a new alert: ${alert}.`]
      : []),
  ];
}

/**
 * The wallet job of stamp auto top-up (docs/architecture/funding.md, "The three jobs"): it sends a short node from
 * the brand wallet what its due top-ups lack, with no password, through the send of the Balance tab, as the system
 * (`STAMP_AUTO_TOPUP`). It works over the marked stamps that are ready and due (`readStamp`), however recently the
 * system topped one up before. What it sends is `planWalletSends`'s. A send
 * another send holds up (`FundingBusyError`) sends nothing in that run, and the next run works it out again.
 *
 * A due added batch it tops up itself, from the brand wallet by contract (`planContractTopUps`), under the same
 * limits: the alert's notice and amount, the daily ceiling counted with its sends, and the send lock. One goes at a
 * time; it follows each up at its next runs, and clears the batch's warning once the top-up is confirmed.
 *
 * A due top-up it cannot send for, once its stamp has been due for an hour, raises the warning of a failed top-up
 * (`topup_failed`): the daily ceiling, the brand wallet's balance, an address not confirmed or changed, no brand
 * wallet, gas already sent within the day, an earlier send not settled, or a send refused or failed. Waiting for the
 * notice or for a new alert is no failure. The stamp job and the alert job clear the warning.
 */
export class AutoTopUpWalletJob implements AutoTopUpJobRunner {
  readonly job = 'wallet' as const;
  /** The top-ups by contract this process asked for whose calls have not all ended, which the next run follows up. */
  private pending: string[] = [];

  constructor(private readonly deps: AutoTopUpWalletJobDeps) {}

  async run(context: AutoTopUpTickContext): Promise<AutoTopUpJobResult> {
    const { settings, funding } = context;
    const now = context.now.getTime();
    const followed = await this.followUp(context);
    const due = context.stamps
      .map((stamp) => readStamp(stamp, settings, funding.postage))
      .filter((reading): reading is ReadyStamp => reading.state === 'ready' && reading.plan.phase === 'due');
    if (due.length === 0) {
      return {
        ok: followed.ok,
        outcome: ['No marked stamp is due, so nothing was sent.', ...followed.notes].join(' '),
      };
    }

    const sent = await this.deps.store.systemSendsSince(new Date(now - AUTO_TOPUP_ONCE_PER_SECONDS * 1000));
    const input: AutoTopUpWalletInput = {
      due: due.filter((stamp) => stamp.stamp.added === null),
      settings,
      now,
      funding,
      ceilingPlur: autoTopUpDailyCeilingPlur(
        settings,
        autoTopUpMonthlyEstimatePlur(estimateDepthsOf(context.stamps), funding.postage),
      ),
      sentTodayPlur: sent.xbzzPlur,
      gasNodeIds: sent.gasNodeIds,
    };
    const nodes = input.due.length > 0 ? await this.sendToNodes(context, input) : null;
    const { fresh: addedDue, toppedUp } = await this.addedStillDue(
      context,
      due.filter((stamp) => stamp.stamp.added !== null),
    );
    const contract = addedDue.length > 0 ? await this.topUpByContract(context, input, addedDue, nodes) : null;
    return {
      ok: followed.ok && (nodes?.ok ?? true) && (contract?.ok ?? true),
      outcome: [
        ...(nodes ? [nodes.outcome] : []),
        ...(contract ? [contract.outcome] : []),
        ...toppedUp.map(
          (stamp) =>
            `${stamp.stamp.added?.label ?? stamp.node.label} was topped up after the reading this run works from, so it waits for the next reading.`,
        ),
        ...followed.notes,
      ].join(' '),
    };
  }

  /**
   * The due added batches whose last top-up was confirmed before the inventory was read, and those confirmed after it,
   * whose time left the reading does not hold yet: a top-up that `followUp` or a person's run just found confirmed would
   * otherwise read as due still, with the send lock free, and be asked for again.
   */
  private async addedStillDue(
    context: AutoTopUpTickContext,
    due: readonly ReadyStamp[],
  ): Promise<{ fresh: ReadyStamp[]; toppedUp: ReadyStamp[] }> {
    if (due.length === 0) return { fresh: [], toppedUp: [] };
    const observedAt = Date.parse(context.funding.inventory.observedAt);
    // The brand wallet's top-ups keep the batch id in lower case, as `0x` and 64 hex digits.
    const idOf = (stamp: ReadyStamp) => stamp.stamp.mark.batchId.toLowerCase();
    const confirmed = await this.deps.store.lastConfirmedTopUps(due.map(idOf));
    const after = new Set(
      confirmed.filter((topUp) => topUp.confirmedAt.getTime() >= observedAt).map((topUp) => topUp.batchId),
    );
    return {
      fresh: due.filter((stamp) => !after.has(idOf(stamp))),
      toppedUp: due.filter((stamp) => after.has(idOf(stamp))),
    };
  }

  /** The sends to short nodes of one run, `planWalletSends`'s, and what they took from the brand wallet. */
  private async sendToNodes(context: AutoTopUpTickContext, input: AutoTopUpWalletInput): Promise<NodeSendsResult> {
    const { due } = input;
    const plan = planWalletSends(input);
    const notes = [
      ...plan.held.map((held) => holdText(held, input)),
      ...plan.gasToday.map(({ nodeId }) => `${nodeId} was sent gas within the last day, so no more went to it.`),
      ...waitingText(plan),
    ];
    const failures: AutoTopUpSendFailure[] = [
      ...plan.held.map((held) => ({ batchIds: held.send.batchIds, ...holdFailure(held, input) })),
      ...plan.gasToday.map(({ nodeLabel, batchIds }) => ({
        batchIds,
        reason: `${nodeLabel} needs xDAI for gas, and was sent gas in the last day already.`,
        action: `Fund ${nodeLabel} with xDAI on Funding → Balance.`,
      })),
    ];
    const ok = plan.held.length === 0;
    const nothingSpent = { xbzzPlur: 0n, xdaiWei: 0n };
    if (plan.sends.length === 0) {
      await this.raise(context, due, failures);
      const nothing =
        notes.length === 0 ? ["Every due stamp's node holds what its top-up costs, so nothing was sent."] : [];
      return { ok, outcome: [...nothing, ...notes].join(' '), spent: nothingSpent };
    }

    let answer: Awaited<ReturnType<FundingService['send']>>;
    try {
      answer = await this.deps.funding.send(STAMP_AUTO_TOPUP, transfersOf(plan.sends));
    } catch (error) {
      const busy = error instanceof FundingBusyError;
      failures.push(
        ...plan.sends.map((send) => ({
          batchIds: send.batchIds,
          reason: busy
            ? `${send.nodeLabel} is short; an earlier brand wallet send isn't settled yet.`
            : `${send.nodeLabel} is short; the send was refused: ${getErrorMessage(error)}`,
          action: busy
            ? 'Check the open send on Funding → Balance. The next run tries again.'
            : `Check Funding → Balance, and fund ${send.nodeLabel} there if it needs it.`,
        })),
      );
      await this.raise(context, due, failures);
      if (busy) {
        return {
          ok,
          outcome: [
            'An earlier send from the brand wallet is not settled yet, so nothing was sent. The next run tries again.',
            ...notes,
          ].join(' '),
          spent: nothingSpent,
        };
      }
      return {
        ok: false,
        outcome: [`Nothing was sent: ${getErrorMessage(error)}`, ...notes].join(' '),
        spent: nothingSpent,
      };
    }
    const failed = answer.items.filter((item) => item.state === 'failed');
    for (const item of failed) {
      const send = plan.sends.find((candidate) => candidate.nodeId === item.nodeId);
      if (!send) continue;
      failures.push({
        batchIds: send.batchIds,
        reason: `${send.nodeLabel} is short; the transfer failed: ${item.error ?? 'no reason given.'}`,
        action: `Check Funding → Balance, and fund ${send.nodeLabel} there if it needs it.`,
      });
    }
    await this.raise(context, due, failures);
    const failedText = failed.map(
      (item) =>
        `The ${item.kind === 'xbzz' ? 'xBZZ' : 'xDAI'} transfer to ${item.nodeId} failed: ${item.error ?? 'no reason was given.'}`,
    );
    return {
      ok: ok && failed.length === 0,
      outcome: [`Sent ${plan.sends.map(sendText).join('; ')}.`, ...failedText, ...notes].join(' '),
      spent: sendsCost(plan.sends, input.funding.brandWallet),
    };
  }

  /**
   * The top-ups of due added batches, which the brand wallet pays for itself by contract (`planContractTopUps`), under
   * what the sends to the nodes of the run left of the daily ceiling and of the brand wallet. One goes at a time, under
   * the send lock: the next run asks for the next once it is settled.
   */
  private async topUpByContract(
    context: AutoTopUpTickContext,
    input: AutoTopUpWalletInput,
    due: readonly ReadyStamp[],
    nodes: NodeSendsResult | null,
  ): Promise<{ ok: boolean; outcome: string }> {
    const spent = nodes?.spent ?? { xbzzPlur: 0n, xdaiWei: 0n };
    const brand = input.funding.brandWallet;
    const plan = planContractTopUps({
      due,
      settings: input.settings,
      now: input.now,
      postage: input.funding.postage,
      brandWallet: brand,
      ceilingLeftPlur: BigInt(input.ceilingPlur) - BigInt(input.sentTodayPlur) - spent.xbzzPlur,
      xbzzLeftPlur: brand ? BigInt(brand.xbzzPlur) - spent.xbzzPlur : 0n,
      xdaiLeftWei: brand ? BigInt(brand.xdaiWei) - spent.xdaiWei : 0n,
    });
    const notes = [...plan.held.map((held) => contractHoldText(held, input)), ...contractWaitingText(plan)];
    const failures: AutoTopUpSendFailure[] = plan.held.map((held) => ({
      batchIds: [held.topUp.plan.batchId.toLowerCase()],
      ...contractHoldFailure(held, input),
    }));
    const ok = plan.held.length === 0;
    const [first, ...later] = plan.calls;
    if (!first) {
      await this.raise(context, due, failures);
      return { ok, outcome: notes.length > 0 ? notes.join(' ') : 'No added batch was topped up.' };
    }
    const label = first.plan.targetLabel;
    const batchIds = [first.plan.batchId.toLowerCase()];
    const waits =
      later.length > 0
        ? [
            `${plural(later.length, 'more top-up')} by contract ${later.length === 1 ? 'waits' : 'wait'} for the next run.`,
          ]
        : [];
    let rows: FundingTransferRow[];
    try {
      const bulkId = randomUUID();
      rows = await this.deps.funding.callContracts(STAMP_AUTO_TOPUP, first.plan, bulkId);
      this.pending.push(bulkId);
    } catch (error) {
      const busy = error instanceof FundingBusyError;
      failures.push({
        batchIds,
        reason: busy
          ? `The brand wallet's top-up of ${label} waits: an earlier send or call isn't settled yet.`
          : `The brand wallet's top-up of ${label} was refused: ${getErrorMessage(error)}`,
        action: busy
          ? 'Check the open send on Funding → Balance. The next run tries again.'
          : `Top ${label} up on Funding → Stamps.`,
      });
      await this.raise(context, due, failures);
      const outcome = busy
        ? `An earlier send from the brand wallet is not settled yet, so ${label} was not topped up. The next run tries again.`
        : `${label} was not topped up: ${getErrorMessage(error)}`;
      return { ok: ok && busy, outcome: [outcome, ...waits, ...notes].join(' ') };
    }
    const failed = rows.filter((row) => row.state === 'failed');
    if (failed.length > 0) {
      failures.push({
        batchIds,
        reason: `The brand wallet's top-up of ${label} failed: ${failed[0]!.error ?? 'no reason given.'}`,
        action: `Top ${label} up on Funding → Stamps.`,
      });
    }
    await this.raise(context, due, failures);
    const topUp = `Asked the postage contract to top up ${label} for ${xbzzText(first.plan.costPlur)}, paid by the brand wallet${
      first.floor ? ', without the day of notice, since it has under two look-aheads left' : ''
    }.`;
    const failedText = failed.map((row) => `Its ${callName(row.kind)} failed: ${row.error ?? 'no reason was given.'}`);
    return { ok: ok && failed.length === 0, outcome: [topUp, ...failedText, ...waits, ...notes].join(' ') };
  }

  /**
   * The top-ups by contract asked for earlier, as they stand now: a confirmed top-up clears its batch's warning, a
   * failed one raises it, and one whose calls have all ended is not followed up again.
   */
  private async followUp(context: AutoTopUpTickContext): Promise<{ ok: boolean; notes: string[] }> {
    const byBatch = new Map(context.stamps.map((stamp) => [stamp.mark.batchId.toLowerCase(), stamp]));
    const still: string[] = [];
    const notes: string[] = [];
    let ok = true;
    for (const bulkId of this.pending) {
      let rows: FundingTransferRow[];
      try {
        rows = await this.deps.funding.refreshCalls(bulkId);
      } catch (error) {
        logger.warn(`[AutoTopUp] could not follow up the top-up by contract ${bulkId}: ${getErrorMessage(error)}`);
        still.push(bulkId);
        continue;
      }
      const topUp = rows.find((row) => row.kind === 'postage_topup');
      const batchId = topUp?.batchId?.toLowerCase() ?? null;
      if (topUp && batchId) {
        if (topUp.state === 'confirmed') {
          await this.deps.store.clearWarning({ kind: 'topup_failed', batchId });
        } else if (topUp.state === 'failed') {
          ok = false;
          const error = rows.find((row) => row.state === 'failed')?.error ?? 'no reason given.';
          notes.push(`${topUp.nodeLabel}: the top-up by contract failed: ${error}`);
          const stamp = byBatch.get(batchId);
          if (stamp) {
            await this.deps.store.raiseWarning(
              { kind: 'topup_failed', batchId: stamp.mark.batchId },
              topUpFailedWarningText({
                stamp: stampNameOf(context, stamp),
                ttlSeconds: stamp.batch?.ttlSeconds ?? null,
                reason: `The brand wallet's top-up of ${topUp.nodeLabel} failed: ${error}`,
                action: `Top ${topUp.nodeLabel} up on Funding → Stamps.`,
              }),
              context.now,
            );
          }
        }
      }
      if (rows.some((row) => row.state !== 'confirmed' && row.state !== 'failed')) still.push(bulkId);
    }
    this.pending = still;
    return { ok, notes };
  }

  /**
   * Raises, or words anew, the warning that a due stamp could not be topped up, for each stamp of `failures` that has
   * been due for an hour or more (`dueForSeconds`), as its time left says.
   */
  private async raise(
    context: AutoTopUpTickContext,
    due: readonly ReadyStamp[],
    failures: readonly AutoTopUpSendFailure[],
  ): Promise<void> {
    const byBatch = new Map(due.map((stamp) => [stamp.batch.batchId.toLowerCase(), stamp]));
    for (const failure of failures) {
      for (const batchId of failure.batchIds) {
        const stamp = byBatch.get(batchId);
        if (!stamp) continue;
        if (dueForSeconds(stamp.batch.ttlSeconds, context.settings) < AUTO_TOPUP_UNREAD_FAILS_AFTER_SECONDS) continue;
        const message = topUpFailedWarningText({
          stamp: stampNameOf(context, stamp.stamp),
          ttlSeconds: stamp.batch.ttlSeconds,
          reason: failure.reason,
          action: failure.action,
        });
        await this.deps.store.raiseWarning(
          { kind: 'topup_failed', batchId: stamp.stamp.mark.batchId },
          message,
          context.now,
        );
      }
    }
  }
}

/** Due top-ups the wallet job cannot send for, why, and what a person can do, for the warning of each. */
interface AutoTopUpSendFailure {
  batchIds: readonly string[];
  reason: string;
  action: string;
}

/** Why a held send's top-ups cannot be paid for, and what a person can do, for their warnings. */
function holdFailure(
  { send, hold }: { send: AutoTopUpNodeSend; hold: AutoTopUpSendHold },
  input: Pick<AutoTopUpWalletInput, 'ceilingPlur' | 'sentTodayPlur' | 'funding'>,
): { reason: string; action: string } {
  const label = send.nodeLabel;
  const who = `${label} needs ${lackText(send)}`;
  switch (hold) {
    case 'unconfirmed':
      return {
        reason: `${who}, and its address isn't confirmed.`,
        action: `Confirm ${label}'s address on Funding → Balance.`,
      };
    case 'changed':
      return {
        reason: `${who}, and its address changed since it was confirmed.`,
        action: `Check ${label}, then confirm its address again on Funding → Balance.`,
      };
    case 'ceiling':
      return {
        reason: `${who}, over the daily ceiling (${xbzzAmount(input.sentTodayPlur)} of ${xbzzText(input.ceilingPlur)} used).`,
        action: `Fund ${label} on Funding → Balance, or raise the daily ceiling.`,
      };
    case 'brand_wallet':
      return {
        reason: `${who}; the brand wallet can't cover it, fees counted.`,
        action: `Send xBZZ and xDAI to ${input.funding.brandWallet?.address ?? 'the brand wallet'} on Gnosis Chain.`,
      };
    case 'no_brand_wallet':
      return {
        reason: `${who}; there is no brand wallet (BRAND_WALLET_SECRET is unset).`,
        action: `Fund ${label} by hand, or give the admin a brand wallet.`,
      };
  }
}
