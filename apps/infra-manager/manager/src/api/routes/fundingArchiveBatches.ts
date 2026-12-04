import { type NextFunction, type Request, type Response, Router } from 'express';

import {
  FUNDING_BATCH_ID_PATTERN,
  type FundingArchiveBatchRemovalAnswer,
  fundingArchiveBatchRemovalSchema,
} from '@streaming-monorepo/contracts';

import {
  ArchiveBatchNotFoundError,
  ArchiveBatchRefusedError,
  ManagerSettingsChangedError,
} from '../../domain/errors/index.js';
import { FundingApiError } from '../../domain/funding/FundingApiError.js';
import type { ArchiveBatchRemover } from '../../domain/stages/archiveBatchPorts.js';
import { asyncHandler } from '../middleware/asyncHandler.js';

/** Why a removal is refused when other changes kept moving the list while the node was asked. */
export const ARCHIVE_REMOVE_BUSY_REFUSAL =
  'The archive batches kept changing while this one was being removed, so it stays on the list. Try again.';

/**
 * The funding API's archive batch route, mounted behind its gate: `DELETE /archive-batches/:batchId` takes an archive
 * batch off the manager's list for the web2 admin, by the rules of the Manager settings page's Remove. The batch is
 * read from its node now, and only one the node reports expired or gone, or whose deployment is gone, is taken off.
 * The body names the admin user who asked, which the log names.
 *
 * A body the contract does not take is 422 `stamp_refused` naming the field, before anything is read, and so is every
 * refusal of the removal, with the sentence the Manager settings page shows. A path parameter that is no batch id is
 * the manager's own 404, as for any path no route names.
 */
export function createFundingArchiveBatchRouter(remover: ArchiveBatchRemover): Router {
  const router = Router();

  router.delete(
    '/archive-batches/:batchId',
    asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
      const batchId = req.params.batchId as string;
      if (!FUNDING_BATCH_ID_PATTERN.test(batchId)) {
        next();
        return;
      }
      const parsed = fundingArchiveBatchRemovalSchema.safeParse(req.body);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const field = issue?.path.join('.') || 'the body';
        throw new FundingApiError(
          'stamp_refused',
          `The request does not fit the contract: ${field} ${issue?.message ?? 'is not valid'}.`,
        );
      }
      try {
        await remover.removeArchiveBatch(batchId, parsed.data.requestedBy);
      } catch (err) {
        if (err instanceof ArchiveBatchRefusedError || err instanceof ArchiveBatchNotFoundError) {
          throw new FundingApiError('stamp_refused', err.message);
        }
        if (err instanceof ManagerSettingsChangedError) {
          throw new FundingApiError('stamp_refused', ARCHIVE_REMOVE_BUSY_REFUSAL);
        }
        throw err;
      }
      const answer: FundingArchiveBatchRemovalAnswer = { batchId: batchId.toLowerCase() };
      res.setHeader('Cache-Control', 'no-store');
      res.json(answer);
    }),
  );

  return router;
}
