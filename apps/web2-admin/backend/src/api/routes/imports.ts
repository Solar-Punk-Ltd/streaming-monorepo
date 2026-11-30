import type { ImportActionRequest, ImportCurrentResponse } from '@streaming-monorepo/web2-admin-common';
import { Request, RequestHandler, Response, Router } from 'express';

import type { ImportService } from '../../domain/import/ImportService.js';
import { importActionSchema, importIdParamSchema } from '../../schemas/import.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { actorOf } from '../middleware/requireAuth.js';
import { validateBody, validateParams } from '../middleware/validate.js';

export interface ImportRoutesDeps {
  importService: ImportService;
  requireAuth: RequestHandler;
}

/**
 * The import on the server, which every signed-in user sees and can act on.
 *
 * - `GET /api/import` answers it, or null: the widget reads it every few seconds.
 * - `POST /api/import/:id/actions` pauses, resumes, takes another file, carries on onto another archive stamp, cancels,
 *   or closes the widget for the user who asks. 409 with the sentence when the import is in a state the action does
 *   not apply to, or the stamp cannot be written, and 404 when the import is gone.
 *
 * The options an import starts from are under the stream: `GET /api/streams/:id/import`.
 */
export function createImportRouter(deps: ImportRoutesDeps): Router {
  const { importService, requireAuth } = deps;
  const router = Router();

  router.use(requireAuth);

  router.get(
    '/',
    asyncHandler(async (req: Request, res: Response) => {
      const response: ImportCurrentResponse = { import: await importService.current(actorOf(req).userId) };
      res.set('Cache-Control', 'no-store');
      res.json(response);
    }),
  );

  router.post(
    '/:id/actions',
    validateParams(importIdParamSchema),
    validateBody(importActionSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const response: ImportCurrentResponse = {
        import: await importService.act(actorOf(req), String(req.params.id), req.body as ImportActionRequest),
      };
      res.json(response);
    }),
  );

  return router;
}
