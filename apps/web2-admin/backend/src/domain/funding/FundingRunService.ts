import type {
  ArchiveBuyChoice,
  ArchiveStampPurchase,
  BatchPurchase,
  BatchPurchaseRequest,
  FundingChequebookItem,
  FundingChequebookOperationsRequest,
  FundingRun,
  FundingRunActionRequest,
  FundingRunBatch,
  FundingRunNeedsRequest,
  FundingRunOperationRequest,
  FundingRunsResponse,
  FundingRunStartRequest,
  FundingStampItem,
  FundingTransferItem,
  FundingTransferItemRequest,
  FundingView,
  StampOperationItemRequest,
} from '@streaming-monorepo/web2-admin-common';

import type { OperatorActor } from '../actor.js';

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
