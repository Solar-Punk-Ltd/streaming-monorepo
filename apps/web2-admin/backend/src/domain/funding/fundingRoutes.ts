import type {
  FundingChequebookOperationAnswer,
  FundingChequebookOperationStatus,
  FundingStampOperationAnswer,
  FundingStampOperationStatus,
  FundingTransferState,
} from '@streaming-monorepo/contracts';
import { chequebookRouteOf, type FundingRoute, stampRouteOf } from '@streaming-monorepo/web2-admin-common';

import type { FundingRequester } from '../actor.js';
import { FundingBusyError, FundingRefusedError } from '../errors/index.js';

import { chequebookRequestOf, type FundingChequebookRow } from './FundingChequebookRepository.js';
import type { FundingContractPlan, FundingService } from './FundingService.js';
import { stampRequestOf, type FundingStampRow } from './FundingStampRepository.js';
import type { FundingTransferRow } from './FundingTransferRepository.js';
import { ManagerFundingError, type ManagerFundingClient } from './ManagerFundingClient.js';

export type { FundingRoute };

/**
 * How a stamp operation or a chequebook operation the admin journalled is carried out (docs/architecture/funding.md,
 * "Who does what"). The stamp service and the chequebook service journal, check and follow every item the same way,
 * and hand each one to its route to be asked for and read back.
 *
 * - `node`: the manager asks the node that holds the batch or the chequebook, through its Bee API, and the node pays
 *   from its own wallet.
 * - `contract`: the brand wallet signs the contract calls itself and pays, and the manager relays them
 *   (`FundingService.callContracts`): a top-up of an added batch, a deposit into an added chequebook or a stage
 *   gateway's. No node takes part.
 *
 * A route answers in the manager's words: a relay answers the operation's state as `POST` of the funding API does,
 * and a status read where it stands as `GET` does, each under the item's request id. A route that cannot carry the
 * item out throws `ManagerFundingError`, with the code the manager would have answered, so the services tell a
 * refusal from a manager out of reach as they always have.
 */
export const FUNDING_ROUTES: readonly FundingRoute[] = ['node', 'contract'];

/** The route a stamp operation is asked for and read back through. */
export interface StampOperationRoute {
  readonly route: FundingRoute;
  /** Asks for the journalled item, under its request id. The same item asked again is answered, never run twice. */
  relay(row: FundingStampRow): Promise<FundingStampOperationAnswer>;
  /** Where the item stands; `unknown_request` when nothing was ever taken under its request id. */
  status(row: FundingStampRow): Promise<FundingStampOperationStatus>;
}

/** The route a chequebook operation is asked for and read back through. */
export interface ChequebookOperationRoute {
  readonly route: FundingRoute;
  /** Asks for the journalled item, under its request id. The same item asked again is answered, never run twice. */
  relay(row: FundingChequebookRow): Promise<FundingChequebookOperationAnswer>;
  /** Where the item stands; `unknown_request` when nothing was ever taken under its request id. */
  status(row: FundingChequebookRow): Promise<FundingChequebookOperationStatus>;
}

/** The node route of a stamp operation: the manager's stamp operation, which the node carries out and pays for. */
export function nodeStampRoute(
  manager: Pick<ManagerFundingClient, 'stampOperation' | 'stampOperationStatus'>,
): StampOperationRoute {
  return {
    route: 'node',
    relay: (row) => manager.stampOperation(stampRequestOf(row)),
    status: (row) => manager.stampOperationStatus(row.requestId),
  };
}

/** The node route of a chequebook operation: the manager's chequebook operation, which the node carries out. */
export function nodeChequebookRoute(
  manager: Pick<ManagerFundingClient, 'chequebookOperation' | 'chequebookOperationStatus'>,
): ChequebookOperationRoute {
  return {
    route: 'node',
    relay: (row) => manager.chequebookOperation(chequebookRequestOf(row)),
    status: (row) => manager.chequebookOperationStatus(row.requestId),
  };
}

/** What the contract routes use of the funding service: the brand wallet's contract calls. */
export type FundingContractCalls = Pick<FundingService, 'callContracts' | 'refreshCalls'>;

/** Who asked for a journalled item, by its requester columns: the operator while that user exists, else the system. */
function requesterOf(row: {
  requestedByUserId: string | null;
  requestedBy: string;
  requestedByKind?: string;
}): FundingRequester {
  return row.requestedByUserId !== null && row.requestedByKind !== 'system'
    ? { kind: 'operator', userId: row.requestedByUserId, username: row.requestedBy }
    : { kind: 'system', reason: row.requestedBy };
}

/** Where the calls of one item stand together: as the first that failed, or the last once all are in. */
function callsStanding(calls: readonly FundingTransferRow[]): {
  state: FundingTransferState;
  txHash: string | null;
  error: string | null;
} {
  const last = calls.at(-1);
  if (!last) throw new ManagerFundingError('unknown_request', 404, 'No call was journalled for this item.');
  const failed = calls.find((call) => call.state === 'failed');
  if (failed) return { state: 'failed', txHash: failed.txHash, error: failed.error };
  if (calls.every((call) => call.state === 'confirmed'))
    return { state: 'confirmed', txHash: last.txHash, error: null };
  if (calls.some((call) => call.state === 'unknown')) {
    const unknown = calls.find((call) => call.state === 'unknown');
    return { state: 'unknown', txHash: unknown?.txHash ?? last.txHash, error: unknown?.error ?? null };
  }
  return { state: 'submitted', txHash: last.txHash, error: null };
}

/**
 * The calls of an item, signed and relayed under its request id; the funding service's refusals in the manager's
 * words, `refused` for one that refuses the item for good. A wallet another send holds stays a plain error: the item
 * stays journalled for a refresh to ask again.
 */
async function called(
  calls: FundingContractCalls,
  requester: FundingRequester,
  plan: FundingContractPlan,
  requestId: string,
  refused: 'stamp_refused' | 'chequebook_refused',
): Promise<FundingTransferRow[]> {
  try {
    return await calls.callContracts(requester, plan, requestId);
  } catch (error) {
    if (error instanceof FundingRefusedError) throw new ManagerFundingError(refused, 422, error.message);
    if (error instanceof FundingBusyError) throw new Error(error.message, { cause: error });
    throw error;
  }
}

/**
 * The contract route of a stamp operation: a top-up of an added batch, which the brand wallet pays for with an
 * approval and the postage contract's `topUp`. A dilution has no contract route, and is refused.
 */
export function contractStampRoute(calls: FundingContractCalls): StampOperationRoute {
  return {
    route: 'contract',
    relay: async (row) => {
      if (row.kind !== 'topup' || row.amountPerChunkPlur === null || row.costPlur === null) {
        throw new ManagerFundingError('stamp_refused', 422, 'An added batch takes top-ups only.');
      }
      const plan: FundingContractPlan = {
        kind: 'stamp_topup',
        targetId: row.nodeId,
        targetLabel: row.nodeLabel,
        batchId: row.batchId,
        amountPerChunkPlur: row.amountPerChunkPlur,
        costPlur: row.costPlur,
      };
      const standing = callsStanding(await called(calls, requesterOf(row), plan, row.requestId, 'stamp_refused'));
      return { requestId: row.requestId, kind: row.kind, state: standing.state, txHash: standing.txHash };
    },
    status: async (row) => {
      const standing = callsStanding(await calls.refreshCalls(row.requestId));
      return { requestId: row.requestId, kind: row.kind, ...standing };
    },
  };
}

/**
 * The contract route of a chequebook operation: a deposit into an added chequebook or a stage gateway's, an xBZZ
 * transfer the brand wallet pays for. `chequebookOf` names the chequebook's address. A withdrawal has no contract
 * route, since only a chequebook's issuer may withdraw, and is refused.
 */
export function contractChequebookRoute(
  calls: FundingContractCalls,
  chequebookOf: (row: FundingChequebookRow) => Promise<string>,
): ChequebookOperationRoute {
  return {
    route: 'contract',
    relay: async (row) => {
      if (row.direction !== 'deposit') {
        throw new ManagerFundingError(
          'chequebook_refused',
          422,
          'Only a chequebook’s own node withdraws from it: this one takes deposits only.',
        );
      }
      const plan: FundingContractPlan = {
        kind: 'chequebook_deposit',
        targetId: row.nodeId,
        targetLabel: row.nodeLabel,
        chequebook: await chequebookOf(row),
        amountPlur: row.amountPlur,
      };
      const standing = callsStanding(await called(calls, requesterOf(row), plan, row.requestId, 'chequebook_refused'));
      return { requestId: row.requestId, direction: row.direction, state: standing.state, txHash: standing.txHash };
    },
    status: async (row) => {
      const standing = callsStanding(await calls.refreshCalls(row.requestId));
      return { requestId: row.requestId, direction: row.direction, ...standing, mined: false };
    },
  };
}

/** The route of each stamp item and each chequebook item, by the id it names. */
export interface FundingRouting {
  stamps: (row: FundingStampRow) => StampOperationRoute;
  chequebooks: (row: FundingChequebookRow) => ChequebookOperationRoute;
}

/**
 * The routes of the admin: the node route over `manager`, and the contract route over the funding service's
 * contract calls for an added batch, an added chequebook and a stage gateway's chequebook ({@link stampRouteOf},
 * {@link chequebookRouteOf}). `calls` is read when an item is relayed, so the funding service, which holds the stamp
 * and chequebook services, can be built after them. `chequebookOf` names the address of a contract-route chequebook.
 */
export function fundingRouting(
  manager: Pick<
    ManagerFundingClient,
    'stampOperation' | 'stampOperationStatus' | 'chequebookOperation' | 'chequebookOperationStatus'
  >,
  calls: () => FundingContractCalls,
  chequebookOf: (row: FundingChequebookRow) => Promise<string>,
): FundingRouting {
  const late: FundingContractCalls = {
    callContracts: (requester, plan, bulkId) => calls().callContracts(requester, plan, bulkId),
    refreshCalls: (bulkId) => calls().refreshCalls(bulkId),
  };
  const nodeStamp = nodeStampRoute(manager);
  const contractStamp = contractStampRoute(late);
  const nodeChequebook = nodeChequebookRoute(manager);
  const contractChequebook = contractChequebookRoute(late, chequebookOf);
  return {
    stamps: (row) => (stampRouteOf(row.nodeId) === 'contract' ? contractStamp : nodeStamp),
    chequebooks: (row) => (chequebookRouteOf(row.nodeId) === 'contract' ? contractChequebook : nodeChequebook),
  };
}
