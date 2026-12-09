import {
  IMPORT_PART_MAX_BYTES,
  type ImportActionRequest,
  type ImportCurrentResponse,
  type ImportOffsetAnswer,
  type ImportPartAnswer,
} from '@streaming-monorepo/web2-admin-common';
import express, { Request, RequestHandler, Response, Router } from 'express';

import { RequestShapeError } from '../../domain/errors/index.js';
import { ImportOffsetError, type ImportReceiving } from '../../domain/import/ImportReceiving.js';
import type { ImportService } from '../../domain/import/ImportService.js';
import { importActionSchema, importIdParamSchema, partOffsetOf } from '../../schemas/import.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { actorOf } from '../middleware/requireAuth.js';
import { validateBody, validateParams } from '../middleware/validate.js';

export interface ImportRoutesDeps {
  importService: ImportService;
  /** Receiving the file's parts. Absent, the parts route is not served. */
  importReceiving?: ImportReceiving;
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
 * - `PUT /api/import/:id/file?offset=` takes one part of the file, `application/octet-stream`, up to
 *   `IMPORT_PART_MAX_BYTES`, at the offset the server holds, and answers how many bytes it holds now. A part at another
 *   offset is answered 409 `import_offset` with the offset the next part starts at, and a part for an import that is
 *   paused or past receiving 409 `import_refused` `not_now`. The part that makes the file whole moves the import to
 *   `checking`.
 *
 * The options an import starts from, and its start, are under the stream: `/api/streams/:id/import`.
 */
export function createImportRouter(deps: ImportRoutesDeps): Router {
  const { importService, importReceiving, requireAuth } = deps;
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

  if (importReceiving) {
    router.put(
      '/:id/file',
      validateParams(importIdParamSchema),
      express.raw({ type: 'application/octet-stream', limit: IMPORT_PART_MAX_BYTES }),
      asyncHandler(async (req: Request, res: Response) => {
        const offset = partOffsetOf(req.query);
        if (offset === null) throw new RequestShapeError(['offset must be a whole number of bytes']);
        if (!Buffer.isBuffer(req.body)) {
          throw new RequestShapeError(['a part is sent as application/octet-stream']);
        }
        try {
          const answer: ImportPartAnswer = {
            bytesReceived: await importReceiving.receivePart(String(req.params.id), offset, req.body),
          };
          res.json(answer);
        } catch (error) {
          if (!(error instanceof ImportOffsetError)) throw error;
          const answer: ImportOffsetAnswer = { error: 'import_offset', bytesReceived: error.bytesReceived };
          res.status(409).json(answer);
        }
      }),
    );
  }

  return router;
}
