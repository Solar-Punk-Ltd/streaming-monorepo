import type { FundingHistoryView } from '@streaming-monorepo/web2-admin-common';
import { Request, RequestHandler, Response, Router } from 'express';

import { type FundingHistoryService, readFundingHistoryQuery } from '../../domain/funding/FundingHistoryService.js';
import { asyncHandler } from '../middleware/asyncHandler.js';

export interface FundingHistoryRoutesDeps {
  history: Pick<FundingHistoryService, 'page'>;
  requireAuth: RequestHandler;
}

/**
 * The Funding page's History tab, `GET /api/funding/history` (`FUNDING_HISTORY_PATH`), behind the session as the rest
 * of the Funding page is: 401 without one. It answers one page, `FundingHistoryView`, of what the query
 * (`FundingHistoryQuery`) asks for; each value outside it answers 400 `validation_error` with a sentence for each in
 * `errors`. Nothing is written or audited.
 */
export function createFundingHistoryRouter(deps: FundingHistoryRoutesDeps): Router {
  const { history, requireAuth } = deps;
  const router = Router();

  router.use(requireAuth);

  router.get(
    '/',
    asyncHandler(async (req: Request, res: Response) => {
      const response: FundingHistoryView = await history.page(readFundingHistoryQuery(req.query));
      res.json(response);
    }),
  );

  return router;
}
