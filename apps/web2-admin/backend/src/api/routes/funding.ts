import { UUID_PATTERN } from '@streaming-monorepo/contracts';
import {
  operationNeedsPassword,
  type BatchPurchase,
  type BatchPurchaseRequest,
  type BatchPurchaseRestartRequest,
  type BatchPurchaseSkipRequest,
  type BatchPurchasesResponse,
  type FundingBulkAnswer,
  type FundingChequebookBulkAnswer,
  type FundingChequebookOperationsAnswer,
  type FundingPinsAnswer,
  type FundingStampBulkAnswer,
  type FundingStampOperationsAnswer,
  type FundingTransfersAnswer,
  type FundingView,
} from '@streaming-monorepo/web2-admin-common';
import { clientIpOf } from '@streaming-monorepo/web-auth';
import { Request, RequestHandler, Response, Router } from 'express';
import { object, string } from 'yup';

import type { AuthService } from '../../domain/auth/AuthService.js';
import { RequestShapeError } from '../../domain/errors/index.js';
import type { FundingService } from '../../domain/funding/FundingService.js';
import {
  batchPurchaseSchema,
  chequebookOperationsOf,
  type FundingChequebookOperationsBody,
  type FundingPinsBody,
  type FundingStampOperationsBody,
  addedCommentOf,
  fundingAddedBatchParamSchema,
  fundingAddedBatchSchema,
  fundingAddedChequebookParamSchema,
  fundingAddedChequebookSchema,
  fundingAddedCommentSchema,
  fundingAddedRemovalSchema,
  fundingBulkQuerySchema,
  fundingChequebookOperationsSchema,
  fundingPinsSchema,
  fundingStampOperationsSchema,
  type FundingTransfersBody,
  fundingTransfersSchema,
  stampOperationItemsOf,
} from '../../schemas/funding.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { actorOf, signedInSession } from '../middleware/requireAuth.js';
import { validateBody, validateParams } from '../middleware/validate.js';

export interface FundingRoutesDeps {
  fundingService: Pick<
    FundingService,
    | 'view'
    | 'pin'
    | 'send'
    | 'bulk'
    | 'stampOperations'
    | 'stampBulk'
    | 'chequebookOperations'
    | 'chequebookBulk'
    | 'batchPurchases'
    | 'startBatchPurchase'
    | 'batchPurchase'
    | 'restartBatchPurchase'
    | 'skipBatchPurchase'
    | 'checkBatchPurchase'
    | 'addBatch'
    | 'addChequebook'
    | 'removeAdded'
    | 'setAddedComment'
  >;
  /** The password check a pin and a send ask for, the password change's own. */
  authService: Pick<AuthService, 'confirmPassword'>;
  requireAuth: RequestHandler;
}

/**
 * The Funding page's routes, under `/api/funding` (`FUNDING_PATH`), behind the session; the four writes behind the
 * same-site check as well, which `src/api/server.ts` runs ahead of every console route.
 *
 * - `GET /` answers `FundingView`.
 * - `POST /pins` takes `FundingPinsRequest` and answers `FundingPinsAnswer`.
 * - `POST /transfers` takes `FundingTransfersRequest` and answers `FundingTransfersAnswer` with 202.
 * - `POST /added-batches` takes `FundingAddedBatchRequest` and answers the `FundingAddedBatch` with 201;
 *   `DELETE /added-batches/:batchId` takes `FundingAddedRemovalRequest` and answers 204. `POST /added-chequebooks` and
 *   `DELETE /added-chequebooks/:address` likewise, for a chequebook. Each checks the acting user's own password first,
 *   as a send does. A batch or chequebook the manager refuses to add is answered 409 `funding_refused`.
 *   `PATCH /added-batches/:batchId` and `PATCH /added-chequebooks/:address` take `FundingAddedCommentRequest` and answer
 *   the item with 200. A comment asks for no password, and one not on the list is answered 409 `funding_refused`.
 * - `GET /transfers?bulkId=` answers `FundingBulkAnswer`, refreshed from the manager.
 * - `POST /stamp-operations` takes `FundingStampOperationsRequest` and answers `FundingStampOperationsAnswer` with 202.
 * - `GET /stamp-operations?bulkId=` answers `FundingStampBulkAnswer`, refreshed from the manager.
 * - `POST /chequebook-operations` takes `FundingChequebookOperationsRequest` and answers
 *   `FundingChequebookOperationsAnswer` with 202.
 * - `GET /chequebook-operations?bulkId=` answers `FundingChequebookBulkAnswer`, refreshed from the manager.
 * - `GET /batch-purchases` answers `BatchPurchasesResponse`, read from the manager first.
 * - `POST /batch-purchases` takes `BatchPurchaseRequest` and answers the `BatchPurchase` with 202.
 * - `GET /batch-purchases/:id` answers the `BatchPurchase`; 404 `purchase_not_found` for an id never written.
 * - `POST /batch-purchases/:id/restart` takes `BatchPurchaseRestartRequest` and answers the `BatchPurchase`.
 * - `POST /batch-purchases/:id/skip` takes `BatchPurchaseSkipRequest` and answers the `BatchPurchase`.
 * - `POST /batch-purchases/:id/check` takes no body and answers the `BatchPurchase`.
 *
 * A pin and a send ask for the operator's password first, checked as the password change checks the current one: 401
 * `invalid_credentials` when it is wrong, 429 `too_many_attempts` once locked out. A stamp request and a chequebook
 * request ask for none: the page's confirm dialog stands before them, since a node pays for its own stamp and
 * chequebook operations and nothing leaves the brand wallet. No answer carries a signed transaction: every item goes
 * out through `toFundingTransferItem`.
 */
export function createFundingRouter(deps: FundingRoutesDeps): Router {
  const { fundingService, authService, requireAuth } = deps;
  const router = Router();

  router.use(requireAuth);

  router.get(
    '/',
    asyncHandler(async (_req: Request, res: Response) => {
      const response: FundingView = await fundingService.view();
      res.json(response);
    }),
  );

  router.post(
    '/pins',
    validateBody(fundingPinsSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const body = req.body as FundingPinsBody;
      await authService.confirmPassword(signedInSession(req), body.password, 'funding pin', clientIpOf(req));
      const response: FundingPinsAnswer = await fundingService.pin(actorOf(req), body.nodeIds);
      res.json(response);
    }),
  );

  router.post(
    '/transfers',
    validateBody(fundingTransfersSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const body = req.body as FundingTransfersBody;
      await authService.confirmPassword(signedInSession(req), body.password, 'funding send', clientIpOf(req));
      const response: FundingTransfersAnswer = await fundingService.send(actorOf(req), body.items);
      res.status(202).json(response);
    }),
  );

  router.get(
    '/transfers',
    asyncHandler(async (req: Request, res: Response) => {
      const query = await fundingBulkQuerySchema.validate(
        { bulkId: req.query.bulkId },
        { abortEarly: false, stripUnknown: true },
      );
      const response: FundingBulkAnswer = await fundingService.bulk(query.bulkId.toLowerCase());
      res.json(response);
    }),
  );

  router.post(
    '/stamp-operations',
    validateBody(fundingStampOperationsSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const body = req.body as FundingStampOperationsBody;
      const items = stampOperationItemsOf(body);
      refuseContractRoute(operationNeedsPassword({ kind: 'stamps', request: { items } }));
      const response: FundingStampOperationsAnswer = await fundingService.stampOperations(actorOf(req), items);
      res.status(202).json(response);
    }),
  );

  router.get(
    '/stamp-operations',
    asyncHandler(async (req: Request, res: Response) => {
      const query = await fundingBulkQuerySchema.validate(
        { bulkId: req.query.bulkId },
        { abortEarly: false, stripUnknown: true },
      );
      const response: FundingStampBulkAnswer = await fundingService.stampBulk(query.bulkId.toLowerCase());
      res.json(response);
    }),
  );

  router.post(
    '/added-batches',
    validateBody(fundingAddedBatchSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const body = req.body as { password: string; batchId: string; label: string; comment?: string | null };
      await authService.confirmPassword(signedInSession(req), body.password, 'funding added batch', clientIpOf(req));
      const added = await fundingService.addBatch(
        actorOf(req),
        body.batchId,
        body.label.trim(),
        addedCommentOf(body.comment),
      );
      res.status(201).json(added);
    }),
  );

  router.delete(
    '/added-batches/:batchId',
    validateParams(fundingAddedBatchParamSchema),
    validateBody(fundingAddedRemovalSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const { password } = req.body as { password: string };
      await authService.confirmPassword(signedInSession(req), password, 'funding added removal', clientIpOf(req));
      await fundingService.removeAdded(actorOf(req), 'batch', String(req.params.batchId));
      res.status(204).end();
    }),
  );

  router.patch(
    '/added-batches/:batchId',
    validateParams(fundingAddedBatchParamSchema),
    validateBody(fundingAddedCommentSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const { comment } = req.body as { comment: string | null };
      const added = await fundingService.setAddedComment(
        actorOf(req),
        'batch',
        String(req.params.batchId),
        addedCommentOf(comment),
      );
      res.json(added);
    }),
  );

  router.post(
    '/added-chequebooks',
    validateBody(fundingAddedChequebookSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const body = req.body as { password: string; address: string; label: string; comment?: string | null };
      await authService.confirmPassword(
        signedInSession(req),
        body.password,
        'funding added chequebook',
        clientIpOf(req),
      );
      const added = await fundingService.addChequebook(
        actorOf(req),
        body.address,
        body.label.trim(),
        addedCommentOf(body.comment),
      );
      res.status(201).json(added);
    }),
  );

  router.delete(
    '/added-chequebooks/:address',
    validateParams(fundingAddedChequebookParamSchema),
    validateBody(fundingAddedRemovalSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const { password } = req.body as { password: string };
      await authService.confirmPassword(signedInSession(req), password, 'funding added removal', clientIpOf(req));
      await fundingService.removeAdded(actorOf(req), 'chequebook', String(req.params.address));
      res.status(204).end();
    }),
  );

  router.patch(
    '/added-chequebooks/:address',
    validateParams(fundingAddedChequebookParamSchema),
    validateBody(fundingAddedCommentSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const { comment } = req.body as { comment: string | null };
      const added = await fundingService.setAddedComment(
        actorOf(req),
        'chequebook',
        String(req.params.address),
        addedCommentOf(comment),
      );
      res.json(added);
    }),
  );

  router.post(
    '/chequebook-operations',
    validateBody(fundingChequebookOperationsSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const body = req.body as FundingChequebookOperationsBody;
      const request = chequebookOperationsOf(body);
      refuseContractRoute(operationNeedsPassword({ kind: 'chequebooks', request }));
      const response: FundingChequebookOperationsAnswer = await fundingService.chequebookOperations(
        actorOf(req),
        request,
      );
      res.status(202).json(response);
    }),
  );

  router.get(
    '/chequebook-operations',
    asyncHandler(async (req: Request, res: Response) => {
      const query = await fundingBulkQuerySchema.validate(
        { bulkId: req.query.bulkId },
        { abortEarly: false, stripUnknown: true },
      );
      const response: FundingChequebookBulkAnswer = await fundingService.chequebookBulk(query.bulkId.toLowerCase());
      res.json(response);
    }),
  );

  router.get(
    '/batch-purchases',
    asyncHandler(async (_req: Request, res: Response) => {
      const response: BatchPurchasesResponse = await fundingService.batchPurchases();
      res.json(response);
    }),
  );

  router.post(
    '/batch-purchases',
    validateBody(batchPurchaseSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const response: BatchPurchase = await fundingService.startBatchPurchase(
        actorOf(req),
        req.body as BatchPurchaseRequest,
      );
      res.status(202).json(response);
    }),
  );

  router.get(
    '/batch-purchases/:id',
    validateParams(purchaseIdParamSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const id = purchaseIdOf(req);
      answerPurchase(res, id, await fundingService.batchPurchase(id));
    }),
  );

  router.post(
    '/batch-purchases/:id/restart',
    validateParams(purchaseIdParamSchema),
    validateBody(purchaseRestartSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const { stageId } = req.body as BatchPurchaseRestartRequest;
      const id = purchaseIdOf(req);
      answerPurchase(res, id, await fundingService.restartBatchPurchase(actorOf(req), id, stageId.toLowerCase()));
    }),
  );

  router.post(
    '/batch-purchases/:id/skip',
    validateParams(purchaseIdParamSchema),
    validateBody(purchaseSkipSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const { stageId } = req.body as BatchPurchaseSkipRequest;
      const id = purchaseIdOf(req);
      answerPurchase(res, id, await fundingService.skipBatchPurchase(actorOf(req), id, stageId.toLowerCase()));
    }),
  );

  router.post(
    '/batch-purchases/:id/check',
    validateParams(purchaseIdParamSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const id = purchaseIdOf(req);
      answerPurchase(res, id, await fundingService.checkBatchPurchase(actorOf(req), id));
    }),
  );

  return router;
}

/** A purchase's id from the path, which {@link purchaseIdParamSchema} held to a UUID, in lower case. */
function purchaseIdOf(req: Request): string {
  return String(req.params.id).toLowerCase();
}

/** The purchase, or 404 `purchase_not_found` for an id the admin never wrote. */
function answerPurchase(res: Response, id: string, purchase: BatchPurchase | null): void {
  if (purchase === null) {
    res.status(404).json({ error: 'purchase_not_found', id });
    return;
  }
  res.json(purchase);
}

/** The id of a purchase in its path. */
const purchaseIdParamSchema = object({
  id: string().required().matches(UUID_PATTERN, 'id must be a UUID'),
}).strict();

/** `POST /api/funding/batch-purchases/:id/skip`: a `BatchPurchaseSkipRequest`. */
const purchaseSkipSchema = object({
  stageId: string().strict().required('stageId is required').matches(UUID_PATTERN, 'stageId must be a UUID'),
});

/** `POST /api/funding/batch-purchases/:id/restart`: a `BatchPurchaseRestartRequest`. */
const purchaseRestartSchema = object({
  stageId: string().strict().required('stageId is required').matches(UUID_PATTERN, 'stageId must be a UUID'),
});

/**
 * Refuses an item the brand wallet pays for by contract outside a funding run: such an item is asked for through a run's
 * operation, which checks the acting user's password first.
 */
function refuseContractRoute(holdsOne: boolean): void {
  if (holdsOne) {
    throw new RequestShapeError([
      'An added batch, an added chequebook or a gateway chequebook is paid for by the brand wallet: ask for it through the funding wizard, which asks for your password.',
    ]);
  }
}
