import { type NextFunction, type Request, type Response, Router } from 'express';

import {
  FUNDING_BATCH_ID_PATTERN,
  fundingAddedBatchAddSchema,
  fundingAddedChequebookAddSchema,
  fundingAddedEditSchema,
  fundingAddedRemovalSchema,
} from '@streaming-monorepo/contracts';

import type { FundingAddedService } from '../../domain/funding/FundingAddedService.js';
import { FundingApiError } from '../../domain/funding/FundingApiError.js';
import { asyncHandler } from '../middleware/asyncHandler.js';

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

type Parsed<T> =
  | { success: true; data: T }
  | { success: false; error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] } };

/** The body, parsed by the contract, or 422 `added_refused` naming the field it does not take. */
function bodyOf<T>(schema: { safeParse(body: unknown): Parsed<T> }, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const field = issue?.path.map(String).join('.') || 'the body';
  throw new FundingApiError(
    'added_refused',
    `The request does not fit the contract: ${field} ${issue?.message ?? 'is not valid'}.`,
  );
}

/**
 * The funding API's routes for the batches and chequebooks added by hand, mounted behind its gate:
 * - `POST /added-batches` adds a batch and answers 201 with it as the inventory lists it;
 * - `DELETE /added-batches/:batchId` takes one off the list;
 * - `PATCH /added-batches/:batchId` changes its label, sets or clears its comment, or both, and answers 200 with it and
 *   the label it had before;
 * - `POST /added-chequebooks` adds a chequebook and answers 201 with it;
 * - `DELETE /added-chequebooks/:address` takes one off the list;
 * - `PATCH /added-chequebooks/:address` does the same for a chequebook.
 *
 * A body the contract does not take, and every refusal, is 422 `added_refused` with the sentence why. Each body names
 * the admin user who asked, which the log names. A path parameter that is no batch id or address is the manager's own
 * 404, as for any path no route names. A removal or a change of label or comment changes nothing on the chain.
 */
export function createFundingAddedRouter(
  service: Pick<
    FundingAddedService,
    'addBatch' | 'addChequebook' | 'removeBatch' | 'removeChequebook' | 'editBatch' | 'editChequebook'
  >,
): Router {
  const router = Router();

  router.post(
    '/added-batches',
    asyncHandler(async (req: Request, res: Response) => {
      const answer = await service.addBatch(bodyOf(fundingAddedBatchAddSchema, req.body));
      res.setHeader('Cache-Control', 'no-store');
      res.status(201).json(answer);
    }),
  );

  router.delete(
    '/added-batches/:batchId',
    asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
      const batchId = req.params.batchId as string;
      if (!FUNDING_BATCH_ID_PATTERN.test(batchId)) {
        next();
        return;
      }
      const { requestedBy } = bodyOf(fundingAddedRemovalSchema, req.body);
      await service.removeBatch(batchId.toLowerCase(), requestedBy);
      res.setHeader('Cache-Control', 'no-store');
      res.json({ batchId: batchId.toLowerCase() });
    }),
  );

  router.patch(
    '/added-batches/:batchId',
    asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
      const batchId = req.params.batchId as string;
      if (!FUNDING_BATCH_ID_PATTERN.test(batchId)) {
        next();
        return;
      }
      const answer = await service.editBatch(batchId, bodyOf(fundingAddedEditSchema, req.body));
      res.setHeader('Cache-Control', 'no-store');
      res.json(answer);
    }),
  );

  router.post(
    '/added-chequebooks',
    asyncHandler(async (req: Request, res: Response) => {
      const answer = await service.addChequebook(bodyOf(fundingAddedChequebookAddSchema, req.body));
      res.setHeader('Cache-Control', 'no-store');
      res.status(201).json(answer);
    }),
  );

  router.delete(
    '/added-chequebooks/:address',
    asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
      const address = req.params.address as string;
      if (!ADDRESS.test(address)) {
        next();
        return;
      }
      const { requestedBy } = bodyOf(fundingAddedRemovalSchema, req.body);
      await service.removeChequebook(address.toLowerCase(), requestedBy);
      res.setHeader('Cache-Control', 'no-store');
      res.json({ address: address.toLowerCase() });
    }),
  );

  router.patch(
    '/added-chequebooks/:address',
    asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
      const address = req.params.address as string;
      if (!ADDRESS.test(address)) {
        next();
        return;
      }
      const answer = await service.editChequebook(address, bodyOf(fundingAddedEditSchema, req.body));
      res.setHeader('Cache-Control', 'no-store');
      res.json(answer);
    }),
  );

  return router;
}
