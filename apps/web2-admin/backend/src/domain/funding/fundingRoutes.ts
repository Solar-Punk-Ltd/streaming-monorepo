import type {
  FundingChequebookOperationAnswer,
  FundingChequebookOperationStatus,
  FundingStampOperationAnswer,
  FundingStampOperationStatus,
} from '@streaming-monorepo/contracts';

import { chequebookRequestOf, type FundingChequebookRow } from './FundingChequebookRepository.js';
import { stampRequestOf, type FundingStampRow } from './FundingStampRepository.js';
import type { ManagerFundingClient } from './ManagerFundingClient.js';

/**
 * How a stamp operation or a chequebook operation the admin journalled is carried out (docs/architecture/funding.md,
 * "Who does what"). The stamp service and the chequebook service journal, check and follow every item the same way,
 * and hand each one to its route to be asked for and read back.
 *
 * - `node`: the manager asks the node that holds the batch or the chequebook, through its Bee API, and the node pays
 *   from its own wallet.
 *
 * A route answers in the manager's words: a relay answers the operation's state as `POST` of the funding API does,
 * and a status read where it stands as `GET` does, each under the item's request id. A route that cannot carry the
 * item out throws `ManagerFundingError`, with the code the manager would have answered, so the services tell a
 * refusal from a manager out of reach as they always have.
 */
export const FUNDING_ROUTES = ['node'] as const;
export type FundingRoute = (typeof FUNDING_ROUTES)[number];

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
