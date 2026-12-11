import {
  type FundingRun,
  type FundingRunsResponse,
  operationNeedsPassword,
} from '@streaming-monorepo/web2-admin-common';
import { clientIpOf } from '@streaming-monorepo/web-auth';
import { Request, RequestHandler, Response, Router } from 'express';

import type { AuthService } from '../../domain/auth/AuthService.js';
import { RequestShapeError } from '../../domain/errors/index.js';
import type { FundingRuns } from '../../domain/funding/FundingRunService.js';
import {
  fundingRunActionOf,
  fundingRunActionSchema,
  fundingRunIdParamSchema,
  fundingRunNeedsOf,
  fundingRunNeedsSchema,
  fundingRunOperationOf,
  fundingRunOperationSchema,
  fundingRunSendSchema,
  fundingRunStartOf,
  fundingRunStartSchema,
} from '../../schemas/fundingRun.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { actorOf, signedInSession } from '../middleware/requireAuth.js';
import { validateBody, validateParams } from '../middleware/validate.js';

export interface FundingRunRoutesDeps {
  fundingRuns: FundingRuns;
  /** The password check a run's send asks for, the Balance tab's own. */
  authService: Pick<AuthService, 'confirmPassword'>;
  requireAuth: RequestHandler;
}

/**
 * The funding runs' routes, under `/api/funding/runs` (`FUNDING_RUNS_PATH`), behind the session; the writes behind the
 * same-site check as well, which `src/api/server.ts` runs ahead of every console route. Every signed-in user reads
 * every run and takes every step.
 *
 * - `GET /` answers `FundingRunsResponse`, with `Cache-Control: no-store`.
 * - `POST /` takes `FundingRunStartRequest` and answers the `FundingRun` with 201.
 * - `GET /:id` answers the `FundingRun`; 404 `funding_run_not_found`.
 * - `POST /:id/needs` takes `FundingRunNeedsRequest` and answers the `FundingRun`.
 * - `POST /:id/send` takes `FundingRunSendRequest` and answers the `FundingRun` with 202. It checks the acting user's
 *   own password first, as `POST /api/funding/transfers` does: 401 `invalid_credentials` when it is wrong, 429
 *   `too_many_attempts` once locked out.
 * - `POST /:id/operation` takes `FundingRunOperationRequest` and answers the `FundingRun` with 202. An operation the
 *   brand wallet pays for by contract, a top-up of an added batch or a deposit into an added chequebook or a stage
 *   gateway's, checks the acting user's own password first, as the send does: 400 `validation_error` without one, 401
 *   `invalid_credentials` when it is wrong, 429 `too_many_attempts` once locked out. Any other operation asks for no
 *   password, since a node pays for its own operation.
 * - `POST /:id/actions` takes `FundingRunActionRequest` and answers `FundingRunsResponse`.
 *
 * A body or an id of the wrong shape is answered 400 `validation_error`. A `FundingRunRefusedError` is answered 409
 * `FundingRunRefusedAnswer`, and a `FundingRunNotFoundError` 404 `funding_run_not_found`. A refusal of the send's or
 * the operation's own service is answered as that service's route answers it.
 */
export function createFundingRunsRouter(deps: FundingRunRoutesDeps): Router {
  const { fundingRuns, authService, requireAuth } = deps;
  const router = Router();
  router.use(requireAuth);

  router.get(
    '/',
    asyncHandler(async (req: Request, res: Response) => {
      const response: FundingRunsResponse = await fundingRuns.list(actorOf(req));
      res.setHeader('Cache-Control', 'no-store');
      res.json(response);
    }),
  );

  router.post(
    '/',
    validateBody(fundingRunStartSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const run: FundingRun = await fundingRuns.start(actorOf(req), fundingRunStartOf(req.body));
      res.status(201).json(run);
    }),
  );

  router.get(
    '/:id',
    validateParams(fundingRunIdParamSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const run: FundingRun = await fundingRuns.get(actorOf(req), runIdOf(req));
      res.json(run);
    }),
  );

  router.post(
    '/:id/needs',
    validateParams(fundingRunIdParamSchema),
    validateBody(fundingRunNeedsSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const run: FundingRun = await fundingRuns.needs(actorOf(req), runIdOf(req), fundingRunNeedsOf(req.body));
      res.json(run);
    }),
  );

  router.post(
    '/:id/send',
    validateParams(fundingRunIdParamSchema),
    validateBody(fundingRunSendSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const { password } = req.body as { password: string };
      await authService.confirmPassword(signedInSession(req), password, 'funding run send', clientIpOf(req));
      const run: FundingRun = await fundingRuns.send(actorOf(req), runIdOf(req));
      res.status(202).json(run);
    }),
  );

  router.post(
    '/:id/operation',
    validateParams(fundingRunIdParamSchema),
    validateBody(fundingRunOperationSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const operation = fundingRunOperationOf(req.body);
      if (operationNeedsPassword(operation)) {
        const { password } = req.body as { password?: string };
        if (password === undefined) {
          throw new RequestShapeError(['password is required: the brand wallet pays for this operation']);
        }
        await authService.confirmPassword(signedInSession(req), password, 'funding run operation', clientIpOf(req));
      }
      const run: FundingRun = await fundingRuns.operation(actorOf(req), runIdOf(req), operation);
      res.status(202).json(run);
    }),
  );

  router.post(
    '/:id/actions',
    validateParams(fundingRunIdParamSchema),
    validateBody(fundingRunActionSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const response: FundingRunsResponse = await fundingRuns.act(
        actorOf(req),
        runIdOf(req),
        fundingRunActionOf(req.body),
      );
      res.json(response);
    }),
  );

  return router;
}

/** A run's id from the path, which {@link fundingRunIdParamSchema} held to a UUID, in lower case. */
function runIdOf(req: Request): string {
  return String(req.params.id).toLowerCase();
}
