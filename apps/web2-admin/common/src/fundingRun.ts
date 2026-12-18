/**
 * A funding run: one use of the funding wizard, kept on the admin server. It holds what was chosen, what each node
 * needs and is to hold, the sends made from the brand wallet, the operation's own record once it is asked for, who did
 * each step, and its state. Every signed-in user sees the runs in the header of every page and can open and continue
 * each. `docs/architecture/funding-runs.md` is the design.
 *
 * A run stores no step. Where it stands is worked out each time it is read, from the state of its send, the nodes'
 * balances against their targets and the progress of its operation ({@link fundingRunStanding}).
 *
 * The routes, all session routes under {@link FUNDING_RUNS_PATH}:
 *
 * - `GET {@link FUNDING_RUNS_PATH}` answers {@link FundingRunsResponse}: the runs that are open, and the finished ones
 *   nobody dismissed yet.
 * - `POST {@link FUNDING_RUNS_PATH}` takes {@link FundingRunStartRequest} and answers 201 {@link FundingRun}, or 409
 *   {@link FundingRunRefusedAnswer}: `limit` when {@link FUNDING_RUNS_MAX} runs are open, and `in_run`, with the id of
 *   the run to open, when an open run holds a batch, a chequebook, a Buy new row or an archive it names.
 * - `GET fundingRunPath(id)` answers {@link FundingRun}; 404 `funding_run_not_found`.
 * - `POST fundingRunNeedsPath(id)` takes {@link FundingRunNeedsRequest} and answers {@link FundingRun}.
 * - `POST fundingRunSendPath(id)` takes {@link FundingRunSendRequest}, the acting user's own password, and answers 202
 *   {@link FundingRun}.
 * - `POST fundingRunOperationPath(id)` takes {@link FundingRunOperationRequest} and answers 202 {@link FundingRun}.
 * - `POST fundingRunActionsPath(id)` takes {@link FundingRunActionRequest}, cancel, end or dismiss, and answers
 *   {@link FundingRunsResponse}.
 *
 * A send and an operation are refused by their own services as they are outside a run, with those services' answers.
 */

import { UUID_PATTERN } from '@streaming-monorepo/contracts';

import type { ArchiveBuyChoice, ArchiveStampPurchase } from './archive.js';
import { NODE_GAS_FUND_WEI } from './autoTopUp.js';
import {
  BATCH_PURCHASE_OPEN_STATES,
  type BatchPurchase,
  type BatchPurchaseRequest,
  type BuyablePurpose,
} from './batchPurchase.js';
import {
  chequebookRouteOf,
  FUNDING_PATH,
  stampRouteOf,
  XBZZ_DECIMALS,
  type FundingChequebookItem,
  type FundingChequebookOperationsRequest,
  type FundingDiluteSteps,
  type FundingStampItem,
  type FundingStampOperationsRequest,
  type FundingTransferItem,
  type FundingTransferItemRequest,
} from './funding.js';
import { roundUpBaseUnits, SHORTFALL_PLACES } from './stampBuy.js';

/** `GET`: the runs. `POST`: start one. */
export const FUNDING_RUNS_PATH = `${FUNDING_PATH}/runs`;

/** `GET`: one run, by its id. */
export function fundingRunPath(runId: string): string {
  if (!UUID_PATTERN.test(runId)) throw new Error('A run id is a UUID.');
  return `${FUNDING_RUNS_PATH}/${runId.toLowerCase()}`;
}

/** `POST` a {@link FundingRunNeedsRequest}: what the run's nodes need now, once Run found a node short again. */
export function fundingRunNeedsPath(runId: string): string {
  return `${fundingRunPath(runId)}/needs`;
}

/** `POST` a {@link FundingRunSendRequest}: send what the run's nodes still lack, from the brand wallet. */
export function fundingRunSendPath(runId: string): string {
  return `${fundingRunPath(runId)}/send`;
}

/** `POST` a {@link FundingRunOperationRequest}: ask for the run's operation. */
export function fundingRunOperationPath(runId: string): string {
  return `${fundingRunPath(runId)}/operation`;
}

/** `POST` a {@link FundingRunActionRequest}: cancel, end or dismiss. */
export function fundingRunActionsPath(runId: string): string {
  return `${fundingRunPath(runId)}/actions`;
}

/** How many runs are open at once, for the whole admin. */
export const FUNDING_RUNS_MAX = 5;

/** What a start is refused with while {@link FUNDING_RUNS_MAX} runs are open. */
export const FUNDING_RUNS_FULL =
  'All five funding runs are in use. Wait for one to finish, then start the wizard again.';

/** How long a settled send may take to show on the nodes before the run says it is slow and offers a further send. */
export const FUNDING_RUN_ARRIVAL_SLOW_MS = 2 * 60_000;

/**
 * What a run is for:
 * - `stamps`: a top-up or a dilution of the ticked batches, on the Stamps tab.
 * - `chequebooks`: the moves that bring the ticked chequebooks to a target, on the Chequebooks tab.
 * - `batch_purchase`: Buy new, a batch in place of a rung's or the catalogue's.
 * - `archive_stamp`: Buy archive stamp, on the Stamps tab.
 * - `archive_job`: the stamp an archive waits to buy, from the archive panel.
 */
export const FUNDING_RUN_KINDS = ['stamps', 'chequebooks', 'batch_purchase', 'archive_stamp', 'archive_job'] as const;
export type FundingRunKind = (typeof FUNDING_RUN_KINDS)[number];

/** One ticked batch: the batch, `0x` and 64 hex digits in lower case, and the node that holds it and pays. */
export interface FundingRunBatch {
  nodeId: string;
  batchId: string;
}

/**
 * What was chosen, fixed when the run starts. The price, the costs and the moves are read again at Run, so they are
 * no part of it.
 */
export type FundingRunChoice =
  | { kind: 'stamps'; operation: 'topup'; days: number; batches: FundingRunBatch[] }
  | { kind: 'stamps'; operation: 'dilute'; steps: FundingDiluteSteps; batches: FundingRunBatch[] }
  | { kind: 'chequebooks'; targetPlur: string; nodeIds: string[] }
  | {
      kind: 'batch_purchase';
      purpose: BuyablePurpose;
      nodeId: string;
      depth: number;
      immutable: boolean;
      days: number;
    }
  | { kind: 'archive_stamp'; depth: number; days: number; label: string | null }
  | { kind: 'archive_job'; jobId: string; depth: number; days: number; label: string | null };

/**
 * What an open run holds, so that no other open run takes it: what its operation acts on, and nothing else.
 * - `batch`: each batch it tops up or dilutes.
 * - `chequebook`: each chequebook it moves, named by its node.
 * - `row`: the row Buy new buys for, named by its node, as a purchase under way holds that row.
 * - `archive_job`: the archive whose stamp it buys.
 *
 * A run holds no node: several runs fund one node and pay from its wallet, each for its own operation. An archive stamp
 * bought on the Stamps tab holds nothing. A finished run holds nothing.
 */
export const FUNDING_RUN_HOLD_KINDS = ['batch', 'chequebook', 'row', 'archive_job'] as const;
export type FundingRunHoldKind = (typeof FUNDING_RUN_HOLD_KINDS)[number];

export interface FundingRunHold {
  kind: FundingRunHoldKind;
  /** A batch's id for `batch`, a node's id for `chequebook` and `row`, an archive's id for `archive_job`. */
  key: string;
}

/** What a run of `choice` holds, each hold named once. */
export function fundingRunHolds(choice: FundingRunChoice): FundingRunHold[] {
  const holds = new Map<string, FundingRunHold>();
  const hold = (kind: FundingRunHoldKind, key: string) => holds.set(`${kind}:${key}`, { kind, key });
  switch (choice.kind) {
    case 'stamps':
      for (const batch of choice.batches) hold('batch', batch.batchId);
      break;
    case 'chequebooks':
      for (const nodeId of choice.nodeIds) hold('chequebook', nodeId);
      break;
    case 'batch_purchase':
      hold('row', choice.nodeId);
      break;
    case 'archive_job':
      hold('archive_job', choice.jobId);
      break;
    case 'archive_stamp':
      break;
  }
  return [...holds.values()];
}

/** The open run that holds any of `holds`, or null: the run Start Wizard opens in place of a new one. */
export function runHolding<R extends { state: FundingRunState; holds: readonly FundingRunHold[] }>(
  runs: readonly R[],
  holds: readonly FundingRunHold[],
): R | null {
  const wanted = new Set(holds.map((each) => `${each.kind}:${each.key}`));
  return (
    runs.find((run) => run.state === 'open' && run.holds.some((each) => wanted.has(`${each.kind}:${each.key}`))) ?? null
  );
}

/**
 * What one node needs, as the console works it out for the operation: the xBZZ the brand wallet sends it, in PLUR, with
 * the price margin for a stamp operation and exact for a chequebook deposit, or null when it lacks none, and whether it
 * holds no xDAI for the gas.
 */
export interface FundingRunNeedRequest {
  nodeId: string;
  fundPlur: string | null;
  noGas: boolean;
}

/**
 * A node's need as the run holds it, with the target the admin fixed from its own reading of the node. A need and its
 * target count this run's operation alone, at this run's own reading: what another run sends the same node, or pays
 * from its wallet, is no part of them.
 */
export interface FundingRunNeed extends FundingRunNeedRequest {
  /** The node's label when the need was fixed. */
  nodeLabel: string;
  /**
   * The xBZZ this run's operation needs the node to hold, in PLUR: what the node held when the need was fixed plus
   * `fundPlur`. Null when no xBZZ is asked for.
   */
  targetXbzzPlur: string | null;
}

/** A node's balances as the admin reads them from the manager, each null when it could not be read. */
export interface FundingRunNodeReading {
  nodeId: string;
  label: string;
  xbzzPlur: string | null;
  xdaiWei: string | null;
}

/** A balance as BigInt, or null when it was not read. */
function unitsOf(value: string | null | undefined): bigint | null {
  return value !== null && value !== undefined && /^\d+$/.test(value) ? BigInt(value) : null;
}

/**
 * The needs with their targets, fixed from `nodes` as read now: each target is the xBZZ the node holds plus what it
 * needs. A node whose balance could not be read counts from none, and one the reading does not hold keeps its id as
 * its label. A need that asks for nothing is left out.
 */
export function fundingRunNeeds(
  nodes: readonly FundingRunNodeReading[],
  needs: readonly FundingRunNeedRequest[],
): FundingRunNeed[] {
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  return needs
    .filter((need) => need.fundPlur !== null || need.noGas)
    .map((need) => {
      const node = byId.get(need.nodeId);
      const held = unitsOf(node?.xbzzPlur) ?? 0n;
      return {
        nodeId: need.nodeId,
        nodeLabel: node?.label ?? need.nodeId,
        fundPlur: need.fundPlur,
        noGas: need.noGas,
        targetXbzzPlur: need.fundPlur === null ? null : (held + BigInt(need.fundPlur)).toString(),
      };
    });
}

/** Where the nodes stand against their targets. */
export interface FundingRunArrival {
  /** What each node still lacks: the xBZZ rounded up to three decimals, in PLUR, and the gas. Empty once all arrived. */
  missing: FundingRunNeedRequest[];
  /** Whether a node's balance could not be read, so whether its funds arrived cannot be told. */
  unread: boolean;
}

/**
 * What the nodes still lack of their targets in `nodes` as read now. A node that could not be read counts as lacking
 * what it was to be sent, and sets `unread`. With no needs nothing is missing.
 */
export function fundingRunArrival(
  nodes: readonly FundingRunNodeReading[],
  needs: readonly FundingRunNeed[],
): FundingRunArrival {
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const missing: FundingRunNeedRequest[] = [];
  let unread = false;
  for (const need of needs) {
    const node = byId.get(need.nodeId);
    const xbzz = unitsOf(node?.xbzzPlur);
    const xdai = unitsOf(node?.xdaiWei);
    let fundPlur: string | null = null;
    if (need.targetXbzzPlur !== null) {
      if (xbzz === null) {
        unread = true;
        fundPlur = need.fundPlur;
      } else if (xbzz < BigInt(need.targetXbzzPlur)) {
        fundPlur = roundUpBaseUnits(BigInt(need.targetXbzzPlur) - xbzz, XBZZ_DECIMALS, SHORTFALL_PLACES).toString();
      }
    }
    if (need.noGas && xdai === null) unread = true;
    const noGas = need.noGas && (xdai === null || xdai === 0n);
    if (fundPlur !== null || noGas) missing.push({ nodeId: need.nodeId, fundPlur, noGas });
  }
  return { missing, unread };
}

/**
 * The transfers of a run's send: to each node its xBZZ, and {@link NODE_GAS_FUND_WEI} of xDAI for the gas. The first
 * send after the needs were fixed takes the needs themselves, so a run sends what its own operation needs whatever
 * another run sent the node meanwhile. A further send, once an arrival is slow, takes what is still missing
 * ({@link fundingRunArrival}), the difference alone.
 */
export function fundingRunTransfers(missing: readonly FundingRunNeedRequest[]): FundingTransferItemRequest[] {
  return missing.flatMap((need) => [
    ...(need.noGas ? [{ nodeId: need.nodeId, kind: 'xdai' as const, amount: NODE_GAS_FUND_WEI }] : []),
    ...(need.fundPlur !== null ? [{ nodeId: need.nodeId, kind: 'xbzz' as const, amount: need.fundPlur }] : []),
  ]);
}

/**
 * A run's state, the one thing about where it stands that is stored:
 * - `open`: it is in use, holds one of the {@link FUNDING_RUNS_MAX} places and what {@link fundingRunHolds} names.
 * - `done`: its operation came to its end with nothing failed.
 * - `failed`: its operation came to its end with something failed, or a user ended the run before it was asked for.
 *
 * A cancelled run is answered by no route.
 */
export const FUNDING_RUN_STATES = ['open', 'done', 'failed'] as const;
export type FundingRunState = (typeof FUNDING_RUN_STATES)[number];

/**
 * Where a run stands, as the wizard's steps name it:
 * - `needs`: What's needed. Nodes lack funds, and no send was made for them.
 * - `sending`: Send. The run's send is on its way.
 * - `arriving`: Arrival. The send has settled, and the nodes do not hold their targets yet.
 * - `confirm`: Run. The nodes hold what they need, or needed nothing, and the operation waits for its confirm.
 * - `running`: Run. The operation was asked for and is under way.
 * - `done`: Done. The run finished, `done` or `failed` as its state says.
 */
export const FUNDING_RUN_STEPS = ['needs', 'sending', 'arriving', 'confirm', 'running', 'done'] as const;
export type FundingRunStep = (typeof FUNDING_RUN_STEPS)[number];

/**
 * Whose turn a run waits for, or null:
 * - `send`: another send from the brand wallet is on its way, so this run's send waits.
 * - `operation`: another operation of the run's kind is on its way, so this run's operation waits: another stamp
 *   operation for a `stamps` run, other chequebook moves for a `chequebooks` run, another archive stamp's purchase for
 *   an `archive_stamp` and an `archive_job` run.
 */
export type FundingRunWait = 'send' | 'operation';

/**
 * What can be done to a run:
 * - `needs`: fix what its nodes need afresh, once Run found a node short again at the price read then.
 * - `send`: send what its nodes still lack from the brand wallet, behind the acting user's password.
 * - `operation`: ask for its operation.
 * - `cancel`: give it up while nothing has moved: no send made and no operation asked for. It leaves the list.
 * - `end`: end it once a send was made and has settled, before its operation is asked for. What was sent stays on the
 *   nodes, and the run is `failed`.
 * - `dismiss`: take a finished run off the list, for everyone.
 */
export const FUNDING_RUN_ACTIONS = ['needs', 'send', 'operation', 'cancel', 'end', 'dismiss'] as const;
export type FundingRunAction = (typeof FUNDING_RUN_ACTIONS)[number];

/** Where a run's operation stands: not asked for, under way, or at its end. */
export type FundingRunProgress = 'none' | 'running' | 'done' | 'failed';

/** What a run is read from. Every field is live but `state`. */
export interface FundingRunFacts {
  state: FundingRunState;
  /** Whether the run ever made a send. */
  sent: boolean;
  /**
   * The latest send made since the needs were last fixed, or null: whether every transfer of it has settled, and when
   * the last one did, in ms.
   */
  send: { settled: boolean; settledAt: number | null } | null;
  /**
   * Whether the nodes were once read holding their targets since the needs were last fixed: the run's `arrived` event.
   * From then the run is at Run for good, whatever another run's operation pays from the same wallets after.
   */
  arrived: boolean;
  /** How many nodes lack their target now ({@link fundingRunArrival}). */
  missing: number;
  /** Whether a node could not be read. */
  unread: boolean;
  /** The operation's record: `none` until it exists. */
  operation: FundingRunProgress;
  /** Whether a send from the brand wallet that is not this run's holds up a new one. */
  otherSend: boolean;
  /**
   * Whether another operation of the run's kind holds up a new one: a stamp bulk for a `stamps` run, a chequebook bulk
   * for a `chequebooks` run, an archive stamp's purchase under way for an `archive_stamp` and an `archive_job` run.
   */
  otherOperation: boolean;
  /** The admin's clock, in ms. */
  now: number;
}

/** Where a run stands, whose turn it waits for, and what can be done to it now. */
export interface FundingRunStanding {
  step: FundingRunStep;
  waitingFor: FundingRunWait | null;
  /** Whether a settled send has not shown on the nodes for {@link FUNDING_RUN_ARRIVAL_SLOW_MS}. */
  slow: boolean;
  actions: FundingRunAction[];
}

/**
 * Where a run stands, from what is read now:
 *
 * 1. A finished run is at `done` and takes `dismiss` alone. An open run whose operation is at its end is at `done`
 *    and takes nothing: the read that finds it so finishes it.
 * 2. An operation that exists puts the run at `running`.
 * 3. A send of the run that has not settled puts it at `sending`.
 * 4. Once the nodes were read holding their targets, now or at an earlier read (`arrived`), it is at `confirm`,
 *    whether or not a send was made. The read that first finds them so records it, so the run stays at `confirm` when
 *    another run's operation pays from the same wallet after; the confirm step's own fresh reading then says what the
 *    node lacks, and `needs` fixes it.
 * 5. With a settled send and something missing, it is at `arriving`, and `slow` after two minutes.
 * 6. Otherwise it is at `needs`.
 *
 * `send` is offered at `needs`, and at `arriving` once slow, while every node is read and no other send holds the
 * brand wallet. `operation` and `needs` are offered at `confirm`; `operation` waits while another of its kind is on its
 * way. `cancel` is offered while no send was ever made and no operation asked for; `end` once a send was made, none is
 * on its way and no operation was asked for.
 */
export function fundingRunStanding(facts: FundingRunFacts): FundingRunStanding {
  if (facts.state !== 'open' || facts.operation === 'done' || facts.operation === 'failed') {
    return { step: 'done', waitingFor: null, slow: false, actions: facts.state === 'open' ? [] : ['dismiss'] };
  }
  if (facts.operation === 'running') return { step: 'running', waitingFor: null, slow: false, actions: [] };
  if (facts.send !== null && !facts.send.settled) {
    return { step: 'sending', waitingFor: null, slow: false, actions: [] };
  }

  const leave: FundingRunAction = facts.sent ? 'end' : 'cancel';
  if (facts.arrived || (facts.missing === 0 && !facts.unread)) {
    return {
      step: 'confirm',
      waitingFor: facts.otherOperation ? 'operation' : null,
      slow: false,
      actions: facts.otherOperation ? ['needs', leave] : ['operation', 'needs', leave],
    };
  }

  const settledAt = facts.send?.settledAt ?? null;
  const arriving = facts.send !== null;
  const slow = arriving && settledAt !== null && facts.now - settledAt >= FUNDING_RUN_ARRIVAL_SLOW_MS;
  const maySend = (!arriving || slow) && !facts.unread;
  return {
    step: arriving ? 'arriving' : 'needs',
    waitingFor: maySend && facts.otherSend ? 'send' : null,
    slow,
    actions: maySend && !facts.otherSend ? ['send', leave] : [leave],
  };
}

/**
 * A run's operation, as its own record stands now. An archive job's `purchase` is null once that archive is no longer
 * the one on the server, or holds no purchase.
 */
export type FundingRunRecord =
  | { kind: 'stamps'; bulkId: string; items: FundingStampItem[] }
  | { kind: 'chequebooks'; bulkId: string; items: FundingChequebookItem[] }
  | { kind: 'batch_purchase'; purchase: BatchPurchase }
  | { kind: 'archive_stamp'; purchase: ArchiveStampPurchase }
  | { kind: 'archive_job'; jobId: string; purchase: ArchiveStampPurchase | null };

/** Where the items of a bulk stand together: under way while one still holds up a new bulk, done when all confirmed. */
function bulkProgress(items: readonly { state: string; settled: boolean }[]): FundingRunProgress {
  if (items.some((item) => !item.settled)) return 'running';
  return items.every((item) => item.state === 'confirmed') ? 'done' : 'failed';
}

function archivePurchaseProgress(purchase: ArchiveStampPurchase | null): FundingRunProgress {
  if (purchase === null || purchase.state === 'failed') return 'failed';
  return purchase.state === 'usable' ? 'done' : 'running';
}

/**
 * Where a run's operation stands, from its record:
 * - a stamp bulk and a chequebook bulk run while an item is not settled, are done with every item confirmed, and
 *   failed otherwise;
 * - a batch purchase runs through `buying`, `waiting_usable`, `restarting` and `moving`, and ends `done` or `failed`;
 * - an archive stamp's purchase, an archive job's among them, runs until the stamp is `usable`, which is done, or the
 *   purchase `failed`. An archive job that holds no purchase any more is failed.
 *
 * A run finishes at the first end its record comes to. What is done to the record after that, such as Check again on a
 * failed batch purchase, is the record's own.
 */
export function fundingRunProgress(record: FundingRunRecord | null): FundingRunProgress {
  if (record === null) return 'none';
  switch (record.kind) {
    case 'stamps':
    case 'chequebooks':
      return bulkProgress(record.items);
    case 'batch_purchase':
      if (BATCH_PURCHASE_OPEN_STATES.includes(record.purchase.state)) return 'running';
      return record.purchase.state === 'done' ? 'done' : 'failed';
    case 'archive_stamp':
    case 'archive_job':
      return archivePurchaseProgress(record.purchase);
  }
}

/** One send of a run: who made it, when, and its transfers as they stand now. */
export interface FundingRunSend {
  bulkId: string;
  sentBy: string;
  sentAt: string;
  items: FundingTransferItem[];
}

/** The run's operation once asked for: who asked, when, and its record. */
export interface FundingRunOperation {
  askedBy: string;
  askedAt: string;
  record: FundingRunRecord;
}

/**
 * What was done to a run, by whom:
 * - `started`, `needs`, `sent`, `asked`, `cancelled`, `ended`, `dismissed`: a user's step, as {@link FundingRunAction}
 *   names them.
 * - `arrived`: the read that first found every node holding its target, since the needs were last fixed. It has no
 *   user.
 * - `finished`: the read that found the operation at its end. It has no user.
 */
export const FUNDING_RUN_EVENT_KINDS = [
  'started',
  'needs',
  'sent',
  'arrived',
  'asked',
  'cancelled',
  'ended',
  'finished',
  'dismissed',
] as const;
export type FundingRunEventKind = (typeof FUNDING_RUN_EVENT_KINDS)[number];

export interface FundingRunEvent {
  kind: FundingRunEventKind;
  /** The user, as the audit log names them, or null for `arrived` and `finished`. */
  by: string | null;
  at: string;
}

/** A run, as every signed-in user reads it. */
export interface FundingRun {
  id: string;
  kind: FundingRunKind;
  /** The operation as its button or its dialog named it: `Top up 3 batches`, `Buy an archive stamp`. */
  title: string;
  choice: FundingRunChoice;
  state: FundingRunState;
  step: FundingRunStep;
  waitingFor: FundingRunWait | null;
  /** What each node needs and is to hold, as last fixed. Empty for a run with nothing to fund. */
  needs: FundingRunNeed[];
  /** What the nodes still lack of their targets now. */
  missing: FundingRunNeedRequest[];
  /** Whether a node could not be read, so the run stays where it is until it can. */
  unread: boolean;
  /** Why the manager could not be read at all, in a sentence, or null. */
  readError: string | null;
  /** The run's sends, oldest first. */
  sends: FundingRunSend[];
  slow: boolean;
  operation: FundingRunOperation | null;
  /** What it holds while open. Empty once it has finished. */
  holds: FundingRunHold[];
  /** Why a `failed` run failed, in a sentence, or null. */
  failure: string | null;
  events: FundingRunEvent[];
  startedBy: string;
  /** Whether the user asking started it. */
  startedByYou: boolean;
  startedAt: string;
  finishedAt: string | null;
  /** What can be done to it now, as the API decides. */
  actions: FundingRunAction[];
}

/** `GET /api/funding/runs`: the open runs, oldest first, then the finished ones nobody dismissed, oldest first. */
export interface FundingRunsResponse {
  runs: FundingRun[];
  /** {@link FUNDING_RUNS_MAX}. */
  max: number;
}

/** The most characters a run's title has. */
export const FUNDING_RUN_TITLE_MAX = 120;

/**
 * `POST /api/funding/runs`: what was chosen, the operation's name, and what each node needs as the console worked it
 * out. A need names only a node the choice makes pay: a ticked batch's node, a ticked chequebook's node, the node
 * Buy new buys for, or the catalogue node for an archive stamp.
 */
export interface FundingRunStartRequest {
  choice: FundingRunChoice;
  /** 1 to {@link FUNDING_RUN_TITLE_MAX} characters once trimmed. */
  title: string;
  needs: FundingRunNeedRequest[];
}

/** `POST fundingRunNeedsPath(id)`: what the run's nodes need now, in place of what the run held. */
export interface FundingRunNeedsRequest {
  needs: FundingRunNeedRequest[];
}

/** `POST fundingRunSendPath(id)`: the acting user's own password. The admin works the transfers out itself. */
export interface FundingRunSendRequest {
  password: string;
}

/**
 * `POST fundingRunOperationPath(id)`: the operation's own request, as its confirm step built it at the price read
 * then. It names what the run chose and nothing else ({@link operationMatchesChoice}). `password`, the acting user's
 * own, goes with an operation the brand wallet pays for itself ({@link operationNeedsPassword}), and is checked as a
 * send's is; any other operation is paid for by its nodes and asks for none.
 */
export type FundingRunOperationRequest = (
  | { kind: 'stamps'; request: FundingStampOperationsRequest }
  | { kind: 'chequebooks'; request: FundingChequebookOperationsRequest }
  | { kind: 'batch_purchase'; request: BatchPurchaseRequest }
  | { kind: 'archive_stamp'; request: ArchiveBuyChoice }
  | { kind: 'archive_job'; request: ArchiveBuyChoice }
) & { password?: string };

/**
 * Whether an operation holds an item the brand wallet pays for by contract: a top-up of an added batch, or a deposit
 * into an added chequebook or a stage gateway's. Such an operation asks for the acting user's password.
 */
export function operationNeedsPassword(operation: Pick<FundingRunOperationRequest, 'kind' | 'request'>): boolean {
  switch (operation.kind) {
    case 'stamps':
      return (operation.request as FundingStampOperationsRequest).items.some(
        (item) => stampRouteOf(item.nodeId) === 'contract',
      );
    case 'chequebooks':
      return (operation.request as FundingChequebookOperationsRequest).items.some(
        (item) => chequebookRouteOf(item.nodeId) === 'contract',
      );
    default:
      return false;
  }
}

/** `POST fundingRunActionsPath(id)`. */
export interface FundingRunActionRequest {
  action: Extract<FundingRunAction, 'cancel' | 'end' | 'dismiss'>;
}

/**
 * Why a run refuses:
 * - `limit`: {@link FUNDING_RUNS_MAX} runs are open.
 * - `in_run`: an open run holds a batch, a chequebook, a Buy new row or an archive the start names, and the answer
 *   carries that run's id.
 * - `unknown`: the start names a node or a batch the manager does not list, or a need names a node the choice does
 *   not make pay.
 * - `not_chosen`: the operation's request names something the run did not choose.
 * - `turn`: another send, or another operation of the run's kind, is on its way.
 * - `not_now`: the action does not apply where the run stands.
 * - `not_set_up`: funding is not set up.
 */
export type FundingRunRefusalProblem =
  | 'limit'
  | 'in_run'
  | 'unknown'
  | 'not_chosen'
  | 'turn'
  | 'not_now'
  | 'not_set_up';

/** The 409 the API answers when a run cannot start or a step cannot be done now. */
export interface FundingRunRefusedAnswer {
  error: 'funding_run_refused';
  problem: FundingRunRefusalProblem;
  message: string;
  /** With `in_run`: the open run that holds what the start named, which the console opens. */
  runId?: string;
}

/**
 * Whether an operation's request names what the run chose and nothing else: the same batches, each once, with the same
 * days or steps; the same target and chequebooks, of which one that reached the target since is left out; the same
 * node, purpose, depth, kind and days; the same archive stamp. The price, the costs, the depths and the balances the
 * request carries are what its confirm step read, and are the operation's own service's to check.
 */
export function operationMatchesChoice(choice: FundingRunChoice, operation: FundingRunOperationRequest): boolean {
  if (choice.kind !== operation.kind) return false;
  switch (operation.kind) {
    case 'stamps': {
      if (choice.kind !== 'stamps') return false;
      const { items } = operation.request;
      const chosen = new Set(choice.batches.map((batch) => `${batch.nodeId} ${batch.batchId}`));
      const asked = new Set(items.map((item) => `${item.nodeId} ${item.batchId.toLowerCase()}`));
      if (asked.size !== items.length || asked.size !== chosen.size) return false;
      return items.every(
        (item) =>
          chosen.has(`${item.nodeId} ${item.batchId.toLowerCase()}`) &&
          (item.kind === 'topup'
            ? choice.operation === 'topup' && item.days === choice.days
            : choice.operation === 'dilute' && item.steps === choice.steps),
      );
    }
    case 'chequebooks': {
      if (choice.kind !== 'chequebooks') return false;
      const { items, targetPlur } = operation.request;
      const chosen = new Set(choice.nodeIds);
      const asked = new Set(items.map((item) => item.nodeId));
      return (
        targetPlur === choice.targetPlur &&
        asked.size === items.length &&
        asked.size > 0 &&
        items.every((item) => chosen.has(item.nodeId))
      );
    }
    case 'batch_purchase': {
      if (choice.kind !== 'batch_purchase') return false;
      const { request } = operation;
      return (
        request.purpose === choice.purpose &&
        request.nodeId === choice.nodeId &&
        request.depth === choice.depth &&
        request.immutable === choice.immutable &&
        request.days === choice.days
      );
    }
    case 'archive_stamp':
    case 'archive_job': {
      if (choice.kind !== 'archive_stamp' && choice.kind !== 'archive_job') return false;
      const { request } = operation;
      return request.depth === choice.depth && request.days === choice.days && request.label === choice.label;
    }
  }
}
