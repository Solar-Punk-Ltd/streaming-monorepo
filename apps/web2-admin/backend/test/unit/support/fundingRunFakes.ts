/**
 * In-memory stand-ins for what the funding run service depends on: the run store, the live readings and the requests.
 *
 * The store copies the semantics of migration 038 that matter: five slots for the open runs, each hold kept to one open
 * run, one `asked` event a run, the events in order by `seq`, and every write refused for a run that is not open. Rows
 * go in and come out as copies. The readings answer what a test set and count each call; the requests record what they
 * were asked for, write the record under the id they were given, and throw a refusal a test set instead.
 */
import {
  FUNDING_RUNS_MAX,
  type ArchiveBuyChoice,
  type ArchiveStampPurchase,
  type BatchPurchase,
  type BatchPurchaseRequest,
  type FundingChequebookItem,
  type FundingChequebookOperationsRequest,
  type FundingRunBatch,
  type FundingRunHold,
  type FundingRunNeed,
  type FundingRunState,
  type FundingStampItem,
  type FundingTransferItem,
  type FundingTransferItemRequest,
  type FundingView,
  type StampOperationItemRequest,
} from '@streaming-monorepo/web2-admin-common';

import type { OperatorActor } from '../../../src/domain/actor.js';
import type {
  FundingRunReadings,
  FundingRunRequests,
  FundingRunSendReading,
} from '../../../src/domain/funding/FundingRunService.js';
import type {
  FundingRunEventRow,
  FundingRunStartOutcome,
  FundingRunStore,
  FundingRunStored,
  NewFundingRun,
} from '../../../src/domain/funding/FundingRunStore.js';

function copy<T>(value: T): T {
  return structuredClone(value);
}

/** The run store in memory, on the test's clock. */
export class InMemoryFundingRunStore implements FundingRunStore {
  readonly runs = new Map<string, FundingRunStored>();
  /** The order runs were started in, which `listed` keeps. */
  private readonly order: string[] = [];

  constructor(private readonly clock: () => number) {}

  private at(): Date {
    return new Date(this.clock());
  }

  private open(runId: string): FundingRunStored | null {
    const stored = this.runs.get(runId);
    return stored && stored.run.state === 'open' ? stored : null;
  }

  private append(
    stored: FundingRunStored,
    kind: FundingRunEventRow['kind'],
    by: OperatorActor | null,
    recordId: string | null = null,
  ): number {
    const seq = Math.max(0, ...stored.events.map((event) => event.seq)) + 1;
    stored.events.push({
      seq,
      kind,
      recordId,
      byUserId: by?.userId ?? null,
      by: by?.username ?? null,
      at: this.at(),
    });
    return seq;
  }

  private leaveOpen(stored: FundingRunStored, state: FundingRunStored['run']['state']): void {
    stored.run.state = state;
    stored.run.slot = null;
    stored.run.finishedAt = this.at();
    stored.holds = [];
  }

  async listed(): Promise<FundingRunStored[]> {
    const runs = this.order.map((id) => this.runs.get(id)!);
    const open = runs.filter((stored) => stored.run.state === 'open');
    const finished = runs.filter(
      (stored) => (stored.run.state === 'done' || stored.run.state === 'failed') && stored.run.dismissedAt === null,
    );
    return copy([...open, ...finished]);
  }

  async get(runId: string): Promise<FundingRunStored | null> {
    const stored = this.runs.get(runId);
    if (!stored || stored.run.state === 'cancelled' || stored.run.dismissedAt !== null) return null;
    return copy(stored);
  }

  async start(run: NewFundingRun, actor: OperatorActor): Promise<FundingRunStartOutcome> {
    const open = [...this.runs.values()].filter((stored) => stored.run.state === 'open');
    if (open.length >= FUNDING_RUNS_MAX) return { refused: 'limit' };
    const wanted = new Set(run.holds.map((hold) => `${hold.kind}:${hold.key}`));
    const holder = open.find((stored) => stored.holds.some((hold) => wanted.has(`${hold.kind}:${hold.key}`)));
    if (holder) return { refused: 'in_run', runId: holder.run.id };
    const taken = new Set(open.map((stored) => stored.run.slot));
    let slot = 1;
    while (taken.has(slot)) slot += 1;
    const stored: FundingRunStored = {
      run: {
        id: run.id,
        kind: run.kind,
        title: run.title,
        choice: copy(run.choice),
        needs: copy(run.needs),
        state: 'open',
        slot,
        failure: null,
        startedByUserId: actor.userId,
        startedBy: actor.username,
        startedAt: this.at(),
        finishedAt: null,
        dismissedAt: null,
      },
      holds: copy(run.holds),
      events: [],
    };
    this.append(stored, 'started', actor);
    this.runs.set(run.id, stored);
    this.order.push(run.id);
    return { started: copy(stored) };
  }

  async fixNeeds(runId: string, needs: readonly FundingRunNeed[], actor: OperatorActor): Promise<boolean> {
    const stored = this.open(runId);
    if (!stored) return false;
    stored.run.needs = copy([...needs]);
    this.append(stored, 'needs', actor);
    return true;
  }

  async nameRecord(
    runId: string,
    kind: 'sent' | 'asked',
    recordId: string,
    actor: OperatorActor,
  ): Promise<number | null> {
    const stored = this.open(runId);
    if (!stored) return null;
    if (kind === 'asked' && stored.events.some((event) => event.kind === 'asked')) return null;
    return this.append(stored, kind, actor, recordId);
  }

  async dropEvent(runId: string, seq: number): Promise<void> {
    const stored = this.runs.get(runId);
    if (stored) stored.events = stored.events.filter((event) => event.seq !== seq);
  }

  async markArrived(runId: string): Promise<boolean> {
    const stored = this.open(runId);
    if (!stored) return false;
    const fixedAt = Math.max(
      0,
      ...stored.events.filter((event) => event.kind === 'started' || event.kind === 'needs').map((event) => event.seq),
    );
    if (stored.events.some((event) => event.kind === 'arrived' && event.seq > fixedAt)) return false;
    this.append(stored, 'arrived', null);
    return true;
  }

  async finish(
    runId: string,
    state: Exclude<FundingRunState, 'open'>,
    failure: string | null,
    endedBy: OperatorActor | null,
  ): Promise<boolean> {
    const stored = this.open(runId);
    if (!stored) return false;
    this.leaveOpen(stored, state);
    stored.run.failure = failure;
    this.append(stored, endedBy ? 'ended' : 'finished', endedBy);
    return true;
  }

  async cancel(runId: string, actor: OperatorActor): Promise<boolean> {
    const stored = this.open(runId);
    if (!stored || stored.events.some((event) => event.kind === 'asked')) return false;
    this.leaveOpen(stored, 'cancelled');
    this.append(stored, 'cancelled', actor);
    return true;
  }

  async dismiss(runId: string, actor: OperatorActor): Promise<boolean> {
    const stored = this.runs.get(runId);
    if (!stored || (stored.run.state !== 'done' && stored.run.state !== 'failed') || stored.run.dismissedAt !== null) {
      return false;
    }
    stored.run.dismissedAt = this.at();
    this.append(stored, 'dismissed', actor);
    return true;
  }

  /** The kinds of a run's events, in order, however it stands. */
  kindsOf(runId: string): FundingRunEventRow['kind'][] {
    return (this.runs.get(runId)?.events ?? []).map((event) => event.kind);
  }

  /** What a run holds now, however it stands. */
  holdsOf(runId: string): FundingRunHold[] {
    return copy(this.runs.get(runId)?.holds ?? []);
  }
}

/** The live readings as a test sets them, each call counted. */
export class FakeFundingRunReadings implements FundingRunReadings {
  viewAnswer: FundingView;
  archived: FundingRunBatch[] = [];
  /** Each send journalled, by its bulk id. */
  readonly sends = new Map<string, FundingRunSendReading>();
  readonly stampBulks = new Map<string, FundingStampItem[]>();
  readonly chequebookBulks = new Map<string, FundingChequebookItem[]>();
  readonly batchPurchases = new Map<string, BatchPurchase>();
  readonly archivePurchases = new Map<string, ArchiveStampPurchase>();
  archiveTurn = false;
  readonly calls = {
    view: 0,
    archiveBatches: 0,
    send: 0,
    stampBulk: 0,
    chequebookBulk: 0,
    batchPurchase: 0,
    archivePurchase: 0,
    archivePurchaseUnderWay: 0,
  };

  constructor(view: FundingView) {
    this.viewAnswer = view;
  }

  async view(): Promise<FundingView> {
    this.calls.view += 1;
    return copy(this.viewAnswer);
  }

  async archiveBatches(): Promise<FundingRunBatch[]> {
    this.calls.archiveBatches += 1;
    return copy(this.archived);
  }

  async send(bulkId: string): Promise<FundingRunSendReading | null> {
    this.calls.send += 1;
    return copy(this.sends.get(bulkId) ?? null);
  }

  async stampBulk(bulkId: string): Promise<FundingStampItem[] | null> {
    this.calls.stampBulk += 1;
    return copy(this.stampBulks.get(bulkId) ?? null);
  }

  async chequebookBulk(bulkId: string): Promise<FundingChequebookItem[] | null> {
    this.calls.chequebookBulk += 1;
    return copy(this.chequebookBulks.get(bulkId) ?? null);
  }

  async batchPurchase(purchaseId: string): Promise<BatchPurchase | null> {
    this.calls.batchPurchase += 1;
    return copy(this.batchPurchases.get(purchaseId) ?? null);
  }

  async archivePurchase(purchaseId: string): Promise<ArchiveStampPurchase | null> {
    this.calls.archivePurchase += 1;
    return copy(this.archivePurchases.get(purchaseId) ?? null);
  }

  async archivePurchaseUnderWay(): Promise<boolean> {
    this.calls.archivePurchaseUnderWay += 1;
    return this.archiveTurn;
  }
}

/** One request a run made, with the id it named. */
export type FundingRunAsk =
  | { kind: 'send'; id: string; items: FundingTransferItemRequest[] }
  | { kind: 'stamps'; id: string; items: StampOperationItemRequest[] }
  | { kind: 'chequebooks'; id: string; request: FundingChequebookOperationsRequest }
  | { kind: 'batch_purchase'; id: string; request: BatchPurchaseRequest }
  | { kind: 'archive_stamp'; id: string; choice: ArchiveBuyChoice }
  | { kind: 'archive_job'; id: string; jobId: string; choice: ArchiveBuyChoice };

/**
 * The requests: each is recorded, `before` is called with it first, and then it throws `refusal` when a test set one,
 * writing the record first when `writeBeforeRefusal` is set, or writes its record into the readings under the id it
 * was given, as each service journals it.
 */
export class FakeFundingRunRequests implements FundingRunRequests {
  readonly asked: FundingRunAsk[] = [];
  refusal: Error | null = null;
  writeBeforeRefusal = false;
  before: ((ask: FundingRunAsk) => void) | null = null;

  constructor(
    private readonly readings: FakeFundingRunReadings,
    private readonly clock: () => number,
  ) {}

  private take(ask: FundingRunAsk, write: () => void): void {
    this.asked.push(ask);
    this.before?.(ask);
    if (this.refusal) {
      if (this.writeBeforeRefusal) write();
      throw this.refusal;
    }
    write();
  }

  async send(_actor: OperatorActor, bulkId: string, items: readonly FundingTransferItemRequest[]): Promise<void> {
    this.take({ kind: 'send', id: bulkId, items: [...items] }, () =>
      this.readings.sends.set(bulkId, {
        items: items.map((item, index) => transferItem(item, index)),
        settledAt: null,
      }),
    );
  }

  async stampOperations(
    _actor: OperatorActor,
    bulkId: string,
    items: readonly StampOperationItemRequest[],
  ): Promise<void> {
    this.take({ kind: 'stamps', id: bulkId, items: [...items] }, () =>
      this.readings.stampBulks.set(
        bulkId,
        items.map((item, index) => stampItem(item, index)),
      ),
    );
  }

  async chequebookOperations(
    _actor: OperatorActor,
    bulkId: string,
    request: FundingChequebookOperationsRequest,
  ): Promise<void> {
    this.take({ kind: 'chequebooks', id: bulkId, request }, () =>
      this.readings.chequebookBulks.set(
        bulkId,
        request.items.map((item, index) => ({
          requestId: `${bulkId}-${index}`,
          nodeId: item.nodeId,
          nodeLabel: item.nodeId,
          direction: 'deposit',
          amountPlur: '1',
          targetPlur: request.targetPlur,
          state: 'queued',
          txHash: null,
          error: null,
          mined: false,
          settled: false,
          watched: false,
        })),
      ),
    );
  }

  async buyBatch(_actor: OperatorActor, purchaseId: string, request: BatchPurchaseRequest): Promise<void> {
    this.take({ kind: 'batch_purchase', id: purchaseId, request }, () =>
      this.readings.batchPurchases.set(purchaseId, batchPurchase(purchaseId, request)),
    );
  }

  async buyArchiveStamp(_actor: OperatorActor, purchaseId: string, choice: ArchiveBuyChoice): Promise<void> {
    this.take({ kind: 'archive_stamp', id: purchaseId, choice }, () =>
      this.readings.archivePurchases.set(purchaseId, archivePurchase(purchaseId, choice, this.clock())),
    );
  }

  async confirmArchivePurchase(
    _actor: OperatorActor,
    purchaseId: string,
    jobId: string,
    choice: ArchiveBuyChoice,
  ): Promise<void> {
    this.take({ kind: 'archive_job', id: purchaseId, jobId, choice }, () =>
      this.readings.archivePurchases.set(purchaseId, archivePurchase(purchaseId, choice, this.clock())),
    );
  }
}

/** A transfer as a send journals it: queued, not settled. */
export function transferItem(item: FundingTransferItemRequest, index = 0): FundingTransferItem {
  return {
    requestId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    nodeId: item.nodeId,
    kind: item.kind,
    amount: item.amount,
    state: 'queued',
    txHash: null,
    blockNumber: null,
    error: null,
    settled: false,
    watched: false,
  };
}

/** A stamp item as a request journals it: queued, not settled. */
export function stampItem(item: StampOperationItemRequest, index = 0): FundingStampItem {
  return {
    requestId: `00000000-0000-4000-9000-${String(index).padStart(12, '0')}`,
    kind: item.kind,
    nodeId: item.nodeId,
    nodeLabel: item.nodeId,
    batchId: item.batchId.toLowerCase(),
    days: item.kind === 'topup' ? item.days : null,
    steps: item.kind === 'dilute' ? item.steps : null,
    costPlur: null,
    state: 'queued',
    txHash: null,
    error: null,
    settled: false,
    watched: false,
  };
}

export function batchPurchase(id: string, request: BatchPurchaseRequest): BatchPurchase {
  return {
    id,
    purpose: request.purpose,
    nodeId: request.nodeId,
    nodeLabel: request.nodeId,
    depth: request.depth,
    immutable: request.immutable,
    days: request.days,
    amountPerChunkPlur: '1',
    costPlur: request.costPlur,
    replacesBatchId: request.replacesBatchId,
    state: 'buying',
    batchId: null,
    error: null,
    stages: [],
    move: null,
    canCheckAgain: false,
    startedBy: 'test-operator',
    startedAt: new Date(0).toISOString(),
  };
}

export function archivePurchase(id: string, choice: ArchiveBuyChoice, at: number): ArchiveStampPurchase {
  return {
    id,
    depth: choice.depth,
    days: choice.days,
    amountPerChunkPlur: '1',
    costPlur: choice.costPlur,
    label: choice.label,
    state: 'buying',
    batchId: null,
    error: null,
    startedBy: 'test-operator',
    startedAt: new Date(at).toISOString(),
  };
}
