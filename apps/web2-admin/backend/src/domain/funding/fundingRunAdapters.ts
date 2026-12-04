import type { ArchiveStampPurchaseState, FundingRunBatch } from '@streaming-monorepo/web2-admin-common';

import type { ArchiveStore } from '../archive/ArchiveRepository.js';
import type { ArchiveService } from '../archive/ArchiveService.js';
import {
  ArchiveNotFoundError,
  FundingBulkNotFoundError,
  FundingManagerUnavailableError,
  FundingRefusedError,
} from '../errors/index.js';

import type { FundingRunReadings, FundingRunRequests, FundingRunSendReading } from './FundingRunService.js';
import { managerProblem, type FundingService } from './FundingService.js';
import {
  FUNDING_UNKNOWN_SETTLES_AFTER_MS,
  type FundingTransferRow,
  type FundingTransferStore,
} from './FundingTransferRepository.js';
import type { ManagerFundingClient } from './ManagerFundingClient.js';

/**
 * The funding run service's ports over the services that carry out a run's send and operations outside a run:
 * `docs/architecture/funding-runs.md`. Each reading is the one the Funding page and the archive panel read, refreshed
 * from the manager as theirs are; a record that nothing was written under reads as null. Each request is that service's
 * own, with its checks and its refusals, under the id the run named first.
 */
export interface FundingRunAdapterDeps {
  /** The Funding page's service: the view, the sends, and through it the stamp, chequebook and purchase services. */
  funding: Pick<
    FundingService,
    | 'view'
    | 'bulk'
    | 'send'
    | 'stampBulk'
    | 'stampOperations'
    | 'chequebookBulk'
    | 'chequebookOperations'
    | 'batchPurchase'
    | 'startBatchPurchase'
  >;
  /** The send journal, read for when a send's transfers settled. */
  transfers: Pick<FundingTransferStore, 'listBulk'>;
  /** The archive service: an archive stamp's purchase, from the Stamps tab or for an archive. */
  archive: Pick<ArchiveService, 'purchase' | 'buy' | 'confirmPurchase'>;
  /** The archive stamp purchases, read for whether one is under way. */
  archivePurchases: Pick<ArchiveStore, 'listPurchases'>;
  /** The client of the manager's funding API, read for the archive stamps it lists; null without funding settings. */
  manager: Pick<ManagerFundingClient, 'inventory'> | null;
}

/** The states in which an archive stamp's purchase is under way: one at a time, `archive_stamp_purchases_one_open`. */
const ARCHIVE_PURCHASE_UNDER_WAY: readonly ArchiveStampPurchaseState[] = ['buying', 'waiting_usable'];

/** The moment a settled transfer settled: when its row last changed, or for an `unknown` one, when its window ran out. */
function settledAtOf(row: FundingTransferRow): number {
  const changed = row.updatedAt.getTime();
  if (row.state !== 'unknown') return changed;
  return Math.max(changed, (row.relayedAt ?? row.createdAt).getTime() + FUNDING_UNKNOWN_SETTLES_AFTER_MS);
}

/** Null for an id nothing was written under, which the service answers with `missing`. */
async function orNull<T>(read: Promise<T>, missing: (error: unknown) => boolean): Promise<T | null> {
  try {
    return await read;
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

const bulkMissing = (error: unknown) => error instanceof FundingBulkNotFoundError;

export function fundingRunReadings(deps: FundingRunAdapterDeps): FundingRunReadings {
  return {
    view: () => deps.funding.view(),

    async archiveBatches(): Promise<FundingRunBatch[]> {
      if (!deps.manager) return [];
      try {
        const inventory = await deps.manager.inventory();
        return (inventory.archiveBatches ?? []).map((batch) => ({
          nodeId: batch.nodeId,
          batchId: batch.batchId.toLowerCase(),
        }));
      } catch (error) {
        throw new FundingManagerUnavailableError(managerProblem(error));
      }
    },

    async send(bulkId: string): Promise<FundingRunSendReading | null> {
      const answer = await orNull(deps.funding.bulk(bulkId), bulkMissing);
      if (!answer) return null;
      if (!answer.items.every((item) => item.settled)) return { items: answer.items, settledAt: null };
      const rows = await deps.transfers.listBulk(bulkId);
      return { items: answer.items, settledAt: Math.max(0, ...rows.map(settledAtOf)) };
    },

    async stampBulk(bulkId) {
      return (await orNull(deps.funding.stampBulk(bulkId), bulkMissing))?.items ?? null;
    },

    async chequebookBulk(bulkId) {
      return (await orNull(deps.funding.chequebookBulk(bulkId), bulkMissing))?.items ?? null;
    },

    // Without batch purchases set up, no purchase was ever written.
    batchPurchase: (purchaseId) =>
      orNull(
        deps.funding.batchPurchase(purchaseId),
        (error) => error instanceof FundingRefusedError && error.problem === 'not_set_up',
      ),

    archivePurchase: (purchaseId) =>
      orNull(deps.archive.purchase(purchaseId), (error) => error instanceof ArchiveNotFoundError),

    async archivePurchaseUnderWay(): Promise<boolean> {
      // The purchases under way come first.
      const [first] = await deps.archivePurchases.listPurchases(1);
      return first !== undefined && ARCHIVE_PURCHASE_UNDER_WAY.includes(first.state);
    },
  };
}

export function fundingRunRequests(deps: FundingRunAdapterDeps): FundingRunRequests {
  return {
    async send(actor, bulkId, items) {
      await deps.funding.send(actor, items, bulkId);
    },
    async stampOperations(actor, bulkId, items) {
      await deps.funding.stampOperations(actor, items, bulkId);
    },
    async chequebookOperations(actor, bulkId, request) {
      await deps.funding.chequebookOperations(actor, request, bulkId);
    },
    async buyBatch(actor, purchaseId, request) {
      await deps.funding.startBatchPurchase(actor, request, purchaseId);
    },
    async buyArchiveStamp(actor, purchaseId, choice) {
      await deps.archive.buy(actor, choice, purchaseId);
    },
    async confirmArchivePurchase(actor, purchaseId, jobId, choice) {
      await deps.archive.confirmPurchase(actor, jobId, choice, purchaseId);
    },
  };
}
