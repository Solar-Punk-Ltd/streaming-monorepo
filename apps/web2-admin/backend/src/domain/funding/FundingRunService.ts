import { randomUUID } from 'node:crypto';

import { UUID_PATTERN } from '@streaming-monorepo/contracts';
import {
  addedFundingId,
  FUNDING_RUN_TITLE_MAX,
  FUNDING_RUNS_FULL,
  FUNDING_RUNS_MAX,
  fundingRunArrival,
  fundingRunHolds,
  fundingRunNeeds,
  fundingRunProgress,
  fundingRunStanding,
  fundingRunTransfers,
  isAddedFundingId,
  operationMatchesChoice,
  type ArchiveBuyChoice,
  type ArchiveStampPurchase,
  type BatchPurchase,
  type BatchPurchaseRequest,
  type FundingChequebookItem,
  type FundingChequebookOperationsRequest,
  type FundingRun,
  type FundingRunAction,
  type FundingRunActionRequest,
  type FundingRunBatch,
  type FundingRunChoice,
  type FundingRunKind,
  type FundingRunNeed,
  type FundingRunNeedRequest,
  type FundingRunNeedsRequest,
  type FundingRunNodeReading,
  type FundingRunOperation,
  type FundingRunOperationRequest,
  type FundingRunRecord,
  type FundingRunSend,
  type FundingRunsResponse,
  type FundingRunStartRequest,
  type FundingRunState,
  type FundingRunStep,
  type FundingStampItem,
  type FundingTransferItem,
  type FundingTransferItemRequest,
  type FundingView,
  type StampOperationItemRequest,
} from '@streaming-monorepo/web2-admin-common';

import { quoteForLog } from '../../utils/logText.js';
import { describeActor, type Actor, type OperatorActor } from '../actor.js';
import { recordAudit, type AuditAction, type AuditLog } from '../AuditLog.js';
import {
  FundingManagerUnavailableError,
  FundingRunNotFoundError,
  FundingRunRefusedError,
  RequestShapeError,
} from '../errors/index.js';
import { Logger } from '../Logger.js';

import type { FundingRunStore, FundingRunStored } from './FundingRunStore.js';

/**
 * The funding runs: the funding wizard as a record on the server. `docs/architecture/funding-runs.md` is the design,
 * and `fundingRun.ts` of the admin's common package names the shapes and the rule a run is read by,
 * `fundingRunStanding`. This file is the seam between the routes, the run service and the funding services it reads
 * and asks: each is built against these ports and tested with a fake of the other side.
 */

/**
 * How long one reading of the manager serves every read of the runs, in ms. With a run open, each console asks for the
 * list every few seconds; they share one reading of the nodes, the sends and the records. A step a user takes reads
 * afresh. With no run open the list asks the manager nothing.
 */
export const FUNDING_RUNS_READ_MS = 5_000;

/** What the routes ask of the run service. A refusal is a `FundingRunRefusedError`, an unknown id a `FundingRunNotFoundError`. */
export interface FundingRuns {
  /**
   * `GET /api/funding/runs`. A run whose nodes are first found holding their targets is marked arrived by this read,
   * and one whose operation is found at its end is finished by it.
   */
  list(viewer: OperatorActor): Promise<FundingRunsResponse>;

  /** `GET /api/funding/runs/:id`. */
  get(viewer: OperatorActor, runId: string): Promise<FundingRun>;

  /**
   * `POST /api/funding/runs`. It reads the open runs first, so one that just finished frees its place and what it
   * held, checks that the choice names only nodes and batches the manager lists and that each need names a node the
   * choice makes pay, fixes each node's target from its own reading, and writes the run with what it holds,
   * `fundingRunHolds`.
   */
  start(actor: OperatorActor, request: FundingRunStartRequest): Promise<FundingRun>;

  /** `POST /api/funding/runs/:id/needs`, at `confirm` alone: fixes the needs and the targets afresh. */
  needs(actor: OperatorActor, runId: string, request: FundingRunNeedsRequest): Promise<FundingRun>;

  /**
   * `POST /api/funding/runs/:id/send`, once the route checked the acting user's password: one send of the brand
   * wallet, `fundingRunTransfers`, under a bulk id the run named first. The first send since the needs were fixed
   * takes the needs themselves; a further one, at a slow arrival, what the nodes still lack of their targets.
   */
  send(actor: OperatorActor, runId: string): Promise<FundingRun>;

  /**
   * `POST /api/funding/runs/:id/operation`, at `confirm` alone: asks the operation's own service for a request that
   * names what the run chose, `operationMatchesChoice`, under a record id the run named first.
   */
  operation(actor: OperatorActor, runId: string, request: FundingRunOperationRequest): Promise<FundingRun>;

  /** `POST /api/funding/runs/:id/actions`: cancel, end or dismiss, each where `fundingRunStanding` offers it. */
  act(actor: OperatorActor, runId: string, request: FundingRunActionRequest): Promise<FundingRunsResponse>;
}

/** A send as a run reads it: its transfers, and when the last of them settled, in ms, or null while one has not. */
export interface FundingRunSendReading {
  items: FundingTransferItem[];
  settledAt: number | null;
}

/**
 * What a run is read from, each refreshed from the manager as the Funding page's own reads are. A record read by an
 * id nothing was journalled under answers null: it was never asked for.
 */
export interface FundingRunReadings {
  /** The Funding page's view: the nodes with their balances, and the send, stamp bulk and chequebook bulk still open. */
  view(): Promise<FundingView>;
  /** The archive stamps the manager lists, each with the node that holds it. */
  archiveBatches(): Promise<FundingRunBatch[]>;
  send(bulkId: string): Promise<FundingRunSendReading | null>;
  stampBulk(bulkId: string): Promise<FundingStampItem[] | null>;
  chequebookBulk(bulkId: string): Promise<FundingChequebookItem[] | null>;
  batchPurchase(purchaseId: string): Promise<BatchPurchase | null>;
  archivePurchase(purchaseId: string): Promise<ArchiveStampPurchase | null>;
  /**
   * Whether an archive stamp's purchase is under way, a Stamps tab's or an archive's: the archive service buys one at
   * a time, so another archive stamp's run waits its turn at Run.
   */
  archivePurchaseUnderWay(): Promise<boolean>;
}

/**
 * What a run asks for, each through the service that carries it out outside a run, with that service's checks and
 * refusals, under the id the run named first: a send's and a bulk's `bulkId`, a purchase's id.
 */
export interface FundingRunRequests {
  send(actor: OperatorActor, bulkId: string, items: readonly FundingTransferItemRequest[]): Promise<void>;
  stampOperations(actor: OperatorActor, bulkId: string, items: readonly StampOperationItemRequest[]): Promise<void>;
  chequebookOperations(
    actor: OperatorActor,
    bulkId: string,
    request: FundingChequebookOperationsRequest,
  ): Promise<void>;
  buyBatch(actor: OperatorActor, purchaseId: string, request: BatchPurchaseRequest): Promise<void>;
  buyArchiveStamp(actor: OperatorActor, purchaseId: string, choice: ArchiveBuyChoice): Promise<void>;
  /** Confirms the stamp the archive `jobId` waits to buy, as the purchase `purchaseId`. */
  confirmArchivePurchase(
    actor: OperatorActor,
    purchaseId: string,
    jobId: string,
    choice: ArchiveBuyChoice,
  ): Promise<void>;
}

const logger = Logger.getInstance();

/** Who finishes a run when a read finds its operation at its end. */
const FUNDING_RUN_READ: Actor = { kind: 'system', reason: 'funding run' };

/**
 * How long an operation's id named with no record under it is taken for a request still in flight, in ms. The run names
 * the id before it asks, and every operation's service writes its record within seconds of being asked, the manager's
 * answer waited for a moment at most. An id still without a record after this was left by an admin that stopped between
 * the two writes: the read drops it, and the run may ask again, or be cancelled while nothing was sent.
 */
export const FUNDING_RUN_ASK_GRACE_MS = 5 * 60_000;

/** Why a run cannot be read at all while the admin has no manager funding settings. */
const NOT_SET_UP = 'Funding is not set up: the admin has no manager funding settings.';

/** Where a run stands, as a refusal's sentence says it. */
const STEP_WORDS: Record<FundingRunStep, string> = {
  needs: 'waits for its send',
  sending: 'is sending',
  arriving: 'waits for its funds to arrive',
  confirm: 'waits for its confirm',
  running: 'has its operation under way',
  done: 'has finished',
};

/** What a refused step would have done, as a refusal's sentence says it. */
const ACTION_WORDS: Record<FundingRunAction, string> = {
  needs: 'take its needs afresh',
  send: 'send',
  operation: 'ask for its operation',
  cancel: 'be cancelled',
  end: 'be ended',
  dismiss: 'be dismissed',
};

const TURN_SEND = 'Another send from the brand wallet is on its way. Send once it has settled.';

function turnOperation(kind: FundingRunKind): string {
  switch (kind) {
    case 'stamps':
      return 'Another stamp operation is on its way. Confirm once it has settled.';
    case 'chequebooks':
      return 'Other chequebook moves are on their way. Confirm once they have settled.';
    default:
      return "Another archive stamp's purchase is under way. Confirm once it is done.";
  }
}

function notNow(run: FundingRun, action: FundingRunAction): FundingRunRefusedError {
  return new FundingRunRefusedError(
    'not_now',
    `The run ${STEP_WORDS[run.step]}, so it cannot ${ACTION_WORDS[action]} now.`,
  );
}

/** Why a step is refused where the run stands: it waits its turn, or the step does not apply there. */
function refusalOf(run: FundingRun, action: FundingRunAction): FundingRunRefusedError {
  if (action === 'send' && run.waitingFor === 'send') return new FundingRunRefusedError('turn', TURN_SEND);
  if (action === 'operation' && run.waitingFor === 'operation') {
    return new FundingRunRefusedError('turn', turnOperation(run.kind));
  }
  return notNow(run, action);
}

/** Every node of the view, the catalogue node included, as often as the view lists it. */
function listedNodes(view: FundingView): FundingView['stages'][number]['nodes'] {
  return [...view.stages.flatMap((stage) => stage.nodes), ...(view.catalogue ? [view.catalogue] : [])];
}

function nodeReadings(view: FundingView): FundingRunNodeReading[] {
  return listedNodes(view).map((node) => ({
    nodeId: node.nodeId,
    label: node.label,
    xbzzPlur: node.xbzzPlur,
    xdaiWei: node.xdaiWei,
  }));
}

function asRequest(need: FundingRunNeed): FundingRunNeedRequest {
  return { nodeId: need.nodeId, fundPlur: need.fundPlur, noGas: need.noGas };
}

/** The choice with its batch ids in lower case, as the funding API names a batch and a hold keys one. */
function normalChoice(choice: FundingRunChoice): FundingRunChoice {
  if (choice.kind !== 'stamps') return choice;
  return {
    ...choice,
    batches: choice.batches.map((batch) => ({ nodeId: batch.nodeId, batchId: batch.batchId.toLowerCase() })),
  };
}

/** The nodes a run of `choice` makes pay, which its needs may name. */
function payingNodes(choice: FundingRunChoice, view: FundingView): Set<string> {
  switch (choice.kind) {
    case 'stamps':
      return new Set(choice.batches.map((batch) => batch.nodeId));
    case 'chequebooks':
      return new Set(choice.nodeIds);
    case 'batch_purchase':
      return new Set([choice.nodeId]);
    case 'archive_stamp':
    case 'archive_job':
      return new Set(view.catalogue ? [view.catalogue.nodeId] : []);
  }
}

function shortBatch(batchId: string): string {
  return `${batchId.slice(0, 10)}…`;
}

/** Why a run whose operation failed failed, in a sentence. */
function failureOf(record: FundingRunRecord): string {
  switch (record.kind) {
    case 'stamps':
    case 'chequebooks': {
      const what = record.kind === 'stamps' ? 'A stamp operation' : 'A chequebook move';
      const item = record.items.find((one) => one.state !== 'confirmed');
      const on = item ? ` on ${item.nodeLabel}` : '';
      return item?.error ? `${what}${on} failed: ${item.error}` : `${what}${on} did not complete.`;
    }
    case 'batch_purchase':
      return record.purchase.error ?? 'The batch purchase failed.';
    case 'archive_stamp':
    case 'archive_job':
      return record.purchase?.error ?? "The archive stamp's purchase failed.";
  }
}

/** The operation's record under `recordId`, or null for an id nothing was written under: it was never asked for. */
async function recordOf(
  readings: FundingRunReadings,
  choice: FundingRunChoice,
  recordId: string,
): Promise<FundingRunRecord | null> {
  switch (choice.kind) {
    case 'stamps': {
      const items = await readings.stampBulk(recordId);
      return items === null ? null : { kind: 'stamps', bulkId: recordId, items };
    }
    case 'chequebooks': {
      const items = await readings.chequebookBulk(recordId);
      return items === null ? null : { kind: 'chequebooks', bulkId: recordId, items };
    }
    case 'batch_purchase': {
      const purchase = await readings.batchPurchase(recordId);
      return purchase === null ? null : { kind: 'batch_purchase', purchase };
    }
    case 'archive_stamp': {
      const purchase = await readings.archivePurchase(recordId);
      return purchase === null ? null : { kind: 'archive_stamp', purchase };
    }
    case 'archive_job': {
      const purchase = await readings.archivePurchase(recordId);
      return purchase === null ? null : { kind: 'archive_job', jobId: choice.jobId, purchase };
    }
  }
}

/**
 * One reading of the manager for the runs, which every read within {@link FUNDING_RUNS_READ_MS} of it shares: the
 * Funding page's view, the archive stamps' turn, and each send and record, each read once and only when a run asks for
 * it. A read that failed is not kept, so the next one asks again.
 */
class RunsReading {
  private readonly reads = new Map<string, Promise<unknown>>();

  constructor(
    private readonly readings: FundingRunReadings,
    readonly at: number,
  ) {}

  private once<T>(key: string, read: () => Promise<T>): Promise<T> {
    const kept = this.reads.get(key);
    if (kept) return kept as Promise<T>;
    const promise = read();
    this.reads.set(key, promise);
    void promise.catch(() => {
      if (this.reads.get(key) === promise) this.reads.delete(key);
    });
    return promise;
  }

  view(): Promise<FundingView> {
    return this.once('view', () => this.readings.view());
  }

  archivePurchaseUnderWay(): Promise<boolean> {
    return this.once('archive-turn', () => this.readings.archivePurchaseUnderWay());
  }

  send(bulkId: string): Promise<FundingRunSendReading | null> {
    return this.once(`send:${bulkId}`, () => this.readings.send(bulkId));
  }

  record(choice: FundingRunChoice, recordId: string): Promise<FundingRunRecord | null> {
    return this.once(`record:${recordId}`, () => recordOf(this.readings, choice, recordId));
  }
}

/** A run as one read found it, and what that read records. */
interface Assessed {
  run: FundingRun;
  /** Whether a send was made since the needs were last fixed. */
  sentSinceNeeds: boolean;
  /** What the read records: the operation at its end, which finishes the run, or the funds arrived. */
  write:
    | { kind: 'finish'; state: Exclude<FundingRunState, 'open'>; failure: string | null }
    | { kind: 'forget'; seq: number; recordId: string }
    | { kind: 'arrive' }
    | null;
}

export interface FundingRunServiceDeps {
  store: FundingRunStore;
  /** The live readings a run is read from. */
  readings: FundingRunReadings;
  /** The send and the operations a run asks for, each through its own service. */
  requests: FundingRunRequests;
  audit: AuditLog;
  /** The admin's clock, in ms: `Date.now` by default. */
  now?: () => number;
  /** A new run id, send id or record id: `randomUUID` by default. */
  newId?: () => string;
}

/**
 * The funding runs, as `docs/architecture/funding-runs.md` describes them. A run stores no step: each read works it out
 * with `fundingRunStanding` from the run's send, the nodes' balances against their targets, and its operation's record.
 * The read that first finds every node holding its target records the arrival, and the read that finds the operation at
 * its end finishes the run. A step a user takes is done one at a time on a run in this process, reads afresh first, and
 * names the id of its send or its record before it asks for it; a request refused before anything was written under
 * that id takes the id back.
 */
export class FundingRunService implements FundingRuns {
  private readonly store: FundingRunStore;
  private readonly readings: FundingRunReadings;
  private readonly requests: FundingRunRequests;
  private readonly audit: AuditLog;
  private readonly now: () => number;
  private readonly newId: () => string;
  /** The reading the reads of the runs share, until it is {@link FUNDING_RUNS_READ_MS} old. */
  private shared: RunsReading | null = null;
  /** The step under way on each run in this process, which the next one waits for. */
  private readonly steps = new Map<string, Promise<unknown>>();

  constructor(deps: FundingRunServiceDeps) {
    this.store = deps.store;
    this.readings = deps.readings;
    this.requests = deps.requests;
    this.audit = deps.audit;
    this.now = deps.now ?? Date.now;
    this.newId = deps.newId ?? randomUUID;
  }

  async list(viewer: OperatorActor): Promise<FundingRunsResponse> {
    return this.listWith(viewer, this.sharedReading());
  }

  async get(viewer: OperatorActor, runId: string): Promise<FundingRun> {
    const id = this.idOf(runId);
    const stored = await this.store.get(id);
    const presented = stored ? await this.present(viewer, stored, this.sharedReading()) : null;
    if (!presented) throw new FundingRunNotFoundError(runId);
    return presented.run;
  }

  async start(actor: OperatorActor, request: FundingRunStartRequest): Promise<FundingRun> {
    const title = request.title.trim();
    if (title.length === 0 || title.length > FUNDING_RUN_TITLE_MAX) {
      throw new RequestShapeError([`A run's title is 1 to ${FUNDING_RUN_TITLE_MAX} characters.`]);
    }
    const reading = this.freshReading();
    // The open runs first: one whose operation came to its end frees its place and what it held.
    const open = (await this.store.listed()).filter((stored) => stored.run.state === 'open');
    await Promise.all(open.map((stored) => this.present(actor, stored, reading)));

    const view = await reading.view();
    if (!view.configured) {
      throw new FundingRunRefusedError('not_set_up', 'Funding is not set up, so no funding run can start.');
    }
    if (view.managerError !== null) throw new FundingManagerUnavailableError(view.managerError);
    const choice = normalChoice(request.choice);
    await this.checkChoice(choice, view);
    this.checkNeeds(request.needs, payingNodes(choice, view), 'so the run did not start');
    const needs = fundingRunNeeds(nodeReadings(view), request.needs);

    const outcome = await this.store.start(
      { id: this.newId(), kind: choice.kind, title, choice, needs, holds: fundingRunHolds(choice) },
      actor,
    );
    if ('refused' in outcome) {
      if (outcome.refused === 'limit') throw new FundingRunRefusedError('limit', FUNDING_RUNS_FULL);
      throw new FundingRunRefusedError(
        'in_run',
        'An open funding run holds what this one names. Go on with that run.',
        outcome.runId,
      );
    }
    const runId = outcome.started.run.id;
    logger.info(`[Funding] ${describeActor(actor)} started the funding run ${quoteForLog(title)} (${runId})`);
    await this.audited(actor, 'funding.run.start', runId, { kind: choice.kind, title, choice, needs });
    const presented = await this.present(actor, outcome.started, reading);
    if (!presented) throw new FundingRunNotFoundError(runId);
    return presented.run;
  }

  async needs(actor: OperatorActor, runId: string, request: FundingRunNeedsRequest): Promise<FundingRun> {
    const id = this.idOf(runId);
    return this.step(actor, id, async ({ run }, reading) => {
      if (!run.actions.includes('needs')) throw refusalOf(run, 'needs');
      const view = await reading.view();
      if (view.managerError !== null) throw new FundingManagerUnavailableError(view.managerError);
      this.checkNeeds(request.needs, payingNodes(run.choice, view), 'so the needs stay as they were');
      const needs = fundingRunNeeds(nodeReadings(view), request.needs);
      if (!(await this.store.fixNeeds(id, needs, actor))) throw notNow(run, 'needs');
      logger.info(`[Funding] ${describeActor(actor)} fixed the needs of the funding run ${id} afresh`);
      await this.audited(actor, 'funding.run.needs', id, { needs });
      return this.answer(actor, id);
    });
  }

  async send(actor: OperatorActor, runId: string): Promise<FundingRun> {
    const id = this.idOf(runId);
    return this.step(actor, id, async ({ run, sentSinceNeeds }) => {
      if (!run.actions.includes('send')) throw refusalOf(run, 'send');
      // The first send since the needs were fixed takes the needs themselves; a further one, what is still missing.
      const items = fundingRunTransfers(sentSinceNeeds ? run.missing : run.needs.map(asRequest));
      if (items.length === 0) throw notNow(run, 'send');
      const bulkId = this.newId();
      const seq = await this.store.nameRecord(id, 'sent', bulkId, actor);
      if (seq === null) throw notNow(run, 'send');
      try {
        await this.requests.send(actor, bulkId, items);
      } catch (error) {
        await this.takeBack(id, seq, () => this.readings.send(bulkId));
        throw error;
      }
      logger.info(`[Funding] ${describeActor(actor)} sent for the funding run ${id} (send ${bulkId})`);
      await this.audited(actor, 'funding.run.send', id, { bulkId, items });
      return this.answer(actor, id);
    });
  }

  async operation(actor: OperatorActor, runId: string, request: FundingRunOperationRequest): Promise<FundingRun> {
    const id = this.idOf(runId);
    return this.step(actor, id, async ({ run }) => {
      if (!run.actions.includes('operation')) throw refusalOf(run, 'operation');
      if (!operationMatchesChoice(run.choice, request)) {
        throw new FundingRunRefusedError(
          'not_chosen',
          'The operation names something the run did not choose, so nothing was asked for. Open the run again.',
        );
      }
      const recordId = this.newId();
      const seq = await this.store.nameRecord(id, 'asked', recordId, actor);
      if (seq === null) throw notNow(run, 'operation');
      try {
        await this.ask(actor, recordId, run.choice, request);
      } catch (error) {
        await this.takeBack(id, seq, () => recordOf(this.readings, run.choice, recordId));
        throw error;
      }
      logger.info(
        `[Funding] ${describeActor(actor)} asked for the operation of the funding run ${id} (${run.kind} ${recordId})`,
      );
      await this.audited(actor, 'funding.run.operation', id, { kind: run.kind, recordId });
      return this.answer(actor, id);
    });
  }

  async act(actor: OperatorActor, runId: string, request: FundingRunActionRequest): Promise<FundingRunsResponse> {
    const id = this.idOf(runId);
    switch (request.action) {
      case 'cancel':
        await this.step(actor, id, async ({ run }) => {
          if (!run.actions.includes('cancel')) throw refusalOf(run, 'cancel');
          if (!(await this.store.cancel(id, actor))) throw notNow(run, 'cancel');
          logger.info(`[Funding] ${describeActor(actor)} cancelled the funding run ${id}`);
          await this.audited(actor, 'funding.run.cancel', id);
        });
        break;
      case 'end':
        await this.step(actor, id, async ({ run }) => {
          if (!run.actions.includes('end')) throw refusalOf(run, 'end');
          const failure = `Ended by ${actor.username} before the operation was asked for. What was sent stays on the nodes.`;
          if (!(await this.store.finish(id, 'failed', failure, actor))) throw notNow(run, 'end');
          logger.info(`[Funding] ${describeActor(actor)} ended the funding run ${id}`);
          await this.audited(actor, 'funding.run.end', id);
        });
        break;
      case 'dismiss':
        await this.exclusive(id, async () => {
          const stored = await this.store.get(id);
          if (!stored) throw new FundingRunNotFoundError(runId);
          if (stored.run.state === 'open' || !(await this.store.dismiss(id, actor))) {
            throw new FundingRunRefusedError('not_now', 'The run has not finished, so it cannot be dismissed now.');
          }
          logger.info(`[Funding] ${describeActor(actor)} dismissed the funding run ${id}`);
          await this.audited(actor, 'funding.run.dismiss', id);
        });
        break;
      default:
        throw new RequestShapeError(['A run takes cancel, end or dismiss.']);
    }
    return this.listWith(actor, this.freshReading());
  }

  /** A run id as the store keys it, or not found for one that is no UUID. */
  private idOf(runId: string): string {
    if (!UUID_PATTERN.test(runId)) throw new FundingRunNotFoundError(runId);
    return runId.toLowerCase();
  }

  private sharedReading(): RunsReading {
    const now = this.now();
    if (!this.shared || now - this.shared.at >= FUNDING_RUNS_READ_MS) this.shared = new RunsReading(this.readings, now);
    return this.shared;
  }

  /** A reading taken now, which the reads after it share. */
  private freshReading(): RunsReading {
    this.shared = new RunsReading(this.readings, this.now());
    return this.shared;
  }

  private async listWith(viewer: OperatorActor, reading: RunsReading): Promise<FundingRunsResponse> {
    const stored = await this.store.listed();
    const runs = await Promise.all(stored.map((one) => this.present(viewer, one, reading)));
    return { runs: runs.flatMap((one) => (one ? [one.run] : [])), max: FUNDING_RUNS_MAX };
  }

  /** The run after a step, read afresh. */
  private async answer(viewer: OperatorActor, runId: string): Promise<FundingRun> {
    const stored = await this.store.get(runId);
    const presented = stored ? await this.present(viewer, stored, this.freshReading()) : null;
    if (!presented) throw new FundingRunNotFoundError(runId);
    return presented.run;
  }

  /** One step on a run, after the step before it on the same run, with the run read afresh. */
  private step<T>(
    actor: OperatorActor,
    runId: string,
    work: (assessed: Assessed, reading: RunsReading) => Promise<T>,
  ): Promise<T> {
    return this.exclusive(runId, async () => {
      const reading = this.freshReading();
      const stored = await this.store.get(runId);
      const assessed = stored ? await this.present(actor, stored, reading) : null;
      if (!assessed) throw new FundingRunNotFoundError(runId);
      return work(assessed, reading);
    });
  }

  private exclusive<T>(runId: string, work: () => Promise<T>): Promise<T> {
    const before = this.steps.get(runId) ?? Promise.resolve();
    const result = before.then(() => work());
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.steps.set(runId, tail);
    void tail.then(() => {
      if (this.steps.get(runId) === tail) this.steps.delete(runId);
    });
    return result;
  }

  /**
   * Takes back the event a refused send or operation left behind, once nothing was written under its id. When the
   * record cannot be read, the event stays: an id with no record reads as never asked for anyway.
   */
  private async takeBack(runId: string, seq: number, read: () => Promise<unknown>): Promise<void> {
    try {
      if ((await read()) === null) await this.store.dropEvent(runId, seq);
    } catch (error) {
      logger.warn(`[Funding] the funding run ${runId} keeps the id of a refused step: ${String(error)}`);
    }
  }

  private async ask(
    actor: OperatorActor,
    recordId: string,
    choice: FundingRunChoice,
    request: FundingRunOperationRequest,
  ): Promise<void> {
    switch (request.kind) {
      case 'stamps':
        return this.requests.stampOperations(actor, recordId, request.request.items);
      case 'chequebooks':
        return this.requests.chequebookOperations(actor, recordId, request.request);
      case 'batch_purchase':
        return this.requests.buyBatch(actor, recordId, request.request);
      case 'archive_stamp':
        return this.requests.buyArchiveStamp(actor, recordId, request.request);
      case 'archive_job':
        if (choice.kind !== 'archive_job') throw new Error('An archive job run chose an archive job.');
        return this.requests.confirmArchivePurchase(actor, recordId, choice.jobId, request.request);
    }
  }

  /** That the choice names only nodes and batches the manager lists, and for an archive stamp a catalogue node. */
  private async checkChoice(choice: FundingRunChoice, view: FundingView): Promise<void> {
    const listed = listedNodes(view);
    const unknown = (message: string) => new FundingRunRefusedError('unknown', message);
    const nodeOf = (nodeId: string) => {
      const node = listed.find((one) => one.nodeId === nodeId);
      if (!node) throw unknown(`The manager lists no node ${nodeId}, so the run did not start.`);
      return node;
    };
    switch (choice.kind) {
      case 'stamps': {
        if (choice.batches.length === 0) throw new RequestShapeError(['A run tops up or dilutes one batch or more.']);
        let archived: FundingRunBatch[] | null = null;
        for (const batch of choice.batches) {
          if (isAddedFundingId(batch.nodeId)) {
            // An added batch, which the brand wallet tops up by contract: listed under its own `added:` id.
            const added = view.addedBatches.some(
              (one) => addedFundingId(one.batchId) === batch.nodeId && one.batchId === batch.batchId,
            );
            if (!added) {
              throw unknown(
                `Batch ${shortBatch(batch.batchId)} is not on the list of added batches, so the run did not start.`,
              );
            }
            if (choice.operation !== 'topup') {
              throw unknown(`An added batch takes top-ups only, so the run did not start.`);
            }
            continue;
          }
          const node = nodeOf(batch.nodeId);
          const own = listed.some(
            (one) => one.nodeId === batch.nodeId && one.batch?.batchId.toLowerCase() === batch.batchId,
          );
          if (own) continue;
          archived ??= await this.readings.archiveBatches();
          const held = archived.some(
            (one) => one.nodeId === batch.nodeId && one.batchId.toLowerCase() === batch.batchId,
          );
          if (!held) {
            throw unknown(
              `The manager lists no batch ${shortBatch(batch.batchId)} on ${node.label} (${node.nodeId}), so the run did not start.`,
            );
          }
        }
        return;
      }
      case 'chequebooks':
        if (choice.nodeIds.length === 0) throw new RequestShapeError(['A run moves one chequebook or more.']);
        for (const nodeId of choice.nodeIds) {
          if (!isAddedFundingId(nodeId)) {
            nodeOf(nodeId);
            continue;
          }
          // An added chequebook, which the brand wallet deposits into by contract.
          if (!view.addedChequebooks.some((one) => addedFundingId(one.address) === nodeId)) {
            throw unknown(
              `The chequebook ${nodeId} is not on the list of added chequebooks, so the run did not start.`,
            );
          }
        }
        return;
      case 'batch_purchase':
        nodeOf(choice.nodeId);
        return;
      case 'archive_stamp':
      case 'archive_job':
        if (!view.catalogue) {
          throw unknown('The manager lists no catalogue node to pay for an archive stamp, so the run did not start.');
        }
        return;
    }
  }

  /** That each need names a node the choice makes pay, once. */
  private checkNeeds(needs: readonly FundingRunNeedRequest[], paying: Set<string>, outcome: string): void {
    const seen = new Set<string>();
    for (const need of needs) {
      if (seen.has(need.nodeId)) throw new RequestShapeError([`The needs name ${need.nodeId} twice.`]);
      seen.add(need.nodeId);
      if (!paying.has(need.nodeId)) {
        throw new FundingRunRefusedError(
          'unknown',
          `A need names ${need.nodeId}, which this run does not make pay, ${outcome}.`,
        );
      }
    }
  }

  /**
   * A run as `reading` finds it, after what the read records: the operation at its end finishes the run, and every node
   * first found holding its target records the arrival. Null for a run that left the list meanwhile.
   */
  private async present(
    viewer: OperatorActor,
    stored: FundingRunStored,
    reading: RunsReading,
  ): Promise<Assessed | null> {
    const first = await this.assess(viewer, stored, reading);
    const { write } = first;
    if (!write) return first;
    const runId = stored.run.id;
    if (write.kind === 'finish') {
      if (await this.store.finish(runId, write.state, write.failure, null)) {
        logger.info(`[Funding] the funding run ${runId} finished ${write.state}`);
        await this.audited(FUNDING_RUN_READ, 'funding.run.finish', runId, {
          state: write.state,
          failure: write.failure,
        });
      }
    } else if (write.kind === 'forget') {
      await this.store.dropEvent(runId, write.seq);
      logger.warn(
        `[Funding] the funding run ${runId} named the operation ${write.recordId}, which was never written; it may ask again`,
      );
      await this.audited(FUNDING_RUN_READ, 'funding.run.ask_dropped', runId, { recordId: write.recordId });
    } else {
      await this.store.markArrived(runId);
    }
    const again = await this.store.get(runId);
    return again ? this.assess(viewer, again, reading) : null;
  }

  private async assess(viewer: OperatorActor, stored: FundingRunStored, reading: RunsReading): Promise<Assessed> {
    const { run: row, holds, events } = stored;
    const fixedAt = Math.max(
      0,
      ...events.filter((event) => event.kind === 'started' || event.kind === 'needs').map((event) => event.seq),
    );
    const sentEvents = events.filter((event) => event.kind === 'sent' && event.recordId !== null);
    const sendReads = await Promise.all(sentEvents.map((event) => reading.send(event.recordId!)));
    const sends: FundingRunSend[] = [];
    let latest: FundingRunSendReading | null = null;
    for (const [index, event] of sentEvents.entries()) {
      const read = sendReads[index];
      // A send's id with nothing journalled under it was never asked for.
      if (!read) continue;
      sends.push({
        bulkId: event.recordId!,
        sentBy: event.by ?? '',
        sentAt: event.at.toISOString(),
        items: read.items,
      });
      if (event.seq > fixedAt) latest = read;
    }
    const asked = events.find((event) => event.kind === 'asked' && event.recordId !== null) ?? null;
    const record = asked ? await reading.record(row.choice, asked.recordId!) : null;
    const progress = fundingRunProgress(record);
    const operation: FundingRunOperation | null =
      asked && record ? { askedBy: asked.by ?? '', askedAt: asked.at.toISOString(), record } : null;
    const state: FundingRunState = row.state === 'cancelled' ? 'failed' : row.state;
    const base = {
      id: row.id,
      kind: row.kind,
      title: row.title,
      choice: row.choice,
      state,
      needs: row.needs,
      sends,
      operation,
      holds,
      failure: row.failure,
      events: events.map((event) => ({ kind: event.kind, by: event.by, at: event.at.toISOString() })),
      startedBy: row.startedBy,
      startedByYou: row.startedByUserId !== null && row.startedByUserId === viewer.userId,
      startedAt: row.startedAt.toISOString(),
      finishedAt: row.finishedAt?.toISOString() ?? null,
    };
    const sentSinceNeeds = latest !== null;

    if (state !== 'open') {
      // A finished run asks the manager nothing: neither the view nor whose turn it is is read for it.
      const standing = fundingRunStanding({
        state,
        sent: sends.length > 0,
        send: null,
        arrived: false,
        missing: 0,
        unread: false,
        operation: progress,
        otherSend: false,
        otherOperation: false,
        now: this.now(),
      });
      return {
        run: { ...base, ...standing, missing: [], unread: false, readError: null },
        sentSinceNeeds,
        write: null,
      };
    }

    const view = await reading.view();
    const arrival = fundingRunArrival(nodeReadings(view), row.needs);
    const arrived = events.some((event) => event.kind === 'arrived' && event.seq > fixedAt);
    const own = new Set(sentEvents.map((event) => event.recordId));
    const otherSend = view.openBulkId !== null && !own.has(view.openBulkId);
    const otherOperation = record === null && (await this.otherOperation(row.choice.kind, view, reading));
    const standing = fundingRunStanding({
      state,
      sent: sends.length > 0,
      send: latest ? { settled: latest.items.every((item) => item.settled), settledAt: latest.settledAt } : null,
      arrived,
      missing: arrival.missing.length,
      unread: arrival.unread,
      operation: progress,
      otherSend,
      otherOperation,
      now: this.now(),
    });
    let write: Assessed['write'] = null;
    if (progress === 'done' || progress === 'failed') {
      write = { kind: 'finish', state: progress, failure: progress === 'failed' && record ? failureOf(record) : null };
    } else if (asked && record === null && this.now() - asked.at.getTime() >= FUNDING_RUN_ASK_GRACE_MS) {
      write = { kind: 'forget', seq: asked.seq, recordId: asked.recordId! };
    } else if (!arrived && record === null && row.needs.length > 0 && arrival.missing.length === 0 && !arrival.unread) {
      write = { kind: 'arrive' };
    }
    return {
      run: {
        ...base,
        ...standing,
        missing: arrival.missing,
        unread: arrival.unread,
        readError: view.configured ? view.managerError : NOT_SET_UP,
      },
      sentSinceNeeds,
      write,
    };
  }

  /** Whether another operation of the run's kind holds up a new one. */
  private async otherOperation(kind: FundingRunKind, view: FundingView, reading: RunsReading): Promise<boolean> {
    switch (kind) {
      case 'stamps':
        return view.openStampBulkId !== null;
      case 'chequebooks':
        return view.openChequebookBulkId !== null;
      case 'batch_purchase':
        return false;
      case 'archive_stamp':
      case 'archive_job':
        return reading.archivePurchaseUnderWay();
    }
  }

  private async audited(
    actor: Actor,
    action: AuditAction,
    runId: string,
    details: Record<string, unknown> = {},
  ): Promise<void> {
    await recordAudit(this.audit, { actor, action, details: { runId, ...details } });
  }
}
