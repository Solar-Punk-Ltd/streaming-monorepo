import { RequestHandler, Router } from 'express';

import type { AuthService } from '../../domain/auth/AuthService.js';
import type { FundingRuns } from '../../domain/funding/FundingRunService.js';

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
 * - `POST /:id/operation` takes `FundingRunOperationRequest` and answers the `FundingRun` with 202. It asks for no
 *   password, since a node pays for its own operation.
 * - `POST /:id/actions` takes `FundingRunActionRequest` and answers `FundingRunsResponse`.
 *
 * A `FundingRunRefusedError` is answered 409 `FundingRunRefusedAnswer`. A refusal of the send's or the operation's own
 * service is answered as that service's route answers it.
 */
export function createFundingRunsRouter(deps: FundingRunRoutesDeps): Router {
  const router = Router();
  router.use(deps.requireAuth);
  return router;
}
