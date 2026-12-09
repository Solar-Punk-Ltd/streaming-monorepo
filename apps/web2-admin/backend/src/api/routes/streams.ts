import {
  STREAM_LIMITS,
  type ArchiveListingRequest,
  type ArchiveStartRequest,
  type ExportStartRequest,
  type ImportStartRequest,
  type Stream,
  type StreamFinishAnswer,
  type StreamListResponse,
  type TestStreamInput,
  type ViewerUrlInput,
  UPLOAD_STREAMS_PATH,
} from '@streaming-monorepo/web2-admin-common';
import express, { Request, RequestHandler, Response, Router } from 'express';

import type { ArchiveService } from '../../domain/archive/ArchiveService.js';
import { UnsupportedMediaTypeError } from '../../domain/errors/index.js';
import type { ExportService } from '../../domain/export/ExportService.js';
import type { ImportReceiving } from '../../domain/import/ImportReceiving.js';
import type { ImportService } from '../../domain/import/ImportService.js';
import { IngestService } from '../../domain/IngestService.js';
import { PublishService } from '../../domain/PublishService.js';
import { StreamFinishService } from '../../domain/StreamFinishService.js';
import { normaliseThumbnailMime, StreamService } from '../../domain/StreamService.js';
import { archiveListingSchema, archiveStartSchema } from '../../schemas/archive.js';
import { exportStartSchema } from '../../schemas/export.js';
import { importStartSchema } from '../../schemas/import.js';
import {
  StreamInputBody,
  streamIdParamSchema,
  streamInputSchema,
  testStreamInputSchema,
  uploadStreamInputSchema,
  viewerUrlInputSchema,
  type UploadStreamInputBody,
} from '../../schemas/stream.js';
import { THUMBNAIL_MIME_TYPES, type StreamRow } from '../../types/index.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { actorOf } from '../middleware/requireAuth.js';
import { validateBody, validateParams } from '../middleware/validate.js';
import { toPublishResult, toStream } from '../presenters.js';

export interface StreamRoutesDeps {
  streamService: StreamService;
  publishService: PublishService;
  ingestService: IngestService;
  /** Finish: the key changes for good, allowed to whoever may rotate a key. */
  streamFinishService: StreamFinishService;
  /** Exporting a recording: the panel's options, and the start. The export itself lives under `/api/export`. */
  exportService: ExportService;
  /**
   * Archiving a recording: each stream's archive in the list and in its own answer, the panel's options, the start and
   * the "List only archived qualities" switch. The job itself lives under `/api/archive`. Absent in the tests that are
   * not about it, and then streams carry no `archive` and these routes answer 404.
   */
  archiveService?: ArchiveService;
  /**
   * Uploading a video: an upload stream's import options. The import itself lives under `/api/import`. Absent in the
   * tests that are not about it, and then the route answers 404.
   */
  importService?: ImportService;
  /** Receiving an upload: its start, under the stream. Its parts are under `/api/import`. */
  importReceiving?: ImportReceiving;
  requireAuth: RequestHandler;
}

/**
 * Thumbnails arrive as a raw image body rather than multipart: one image per
 * stream, no other fields, so multipart would only add a dependency. Bodies
 * over the limit are rejected by body-parser with a 413 (see errorHandler); a
 * body that is not an image at all never matches `type` here and is refused as
 * 415 by the handler.
 */
const rawImage = express.raw({
  type: 'image/*',
  limit: STREAM_LIMITS.THUMBNAIL_MAX_BYTES,
});

/**
 * The `:id` of the current request. `validateParams(streamIdParamSchema)` has
 * already established that it is a UUID; this only narrows the Express 5
 * `string | string[]` param type.
 */
function streamId(req: Request): string {
  return String(req.params.id);
}

export function createStreamsRouter(deps: StreamRoutesDeps): Router {
  const {
    streamService,
    publishService,
    ingestService,
    streamFinishService,
    exportService,
    archiveService,
    importService,
    importReceiving,
    requireAuth,
  } = deps;
  /** The stream as the console reads it, with its archive when anything of it was copied. */
  const present = async (row: StreamRow): Promise<Stream> => {
    const archive = archiveService ? (await archiveService.summaries([row])).get(row.id) : undefined;
    return toStream(row, archive);
  };
  const router = Router();

  router.use(requireAuth);

  router.get(
    '/',
    asyncHandler(async (_req: Request, res: Response) => {
      const streams = await streamService.list();
      const archives = archiveService ? await archiveService.summaries(streams) : new Map();
      const response: StreamListResponse = { streams: streams.map((row) => toStream(row, archives.get(row.id))) };
      res.json(response);
    }),
  );

  router.post(
    '/',
    validateBody(streamInputSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const created = await streamService.create(actorOf(req), req.body as StreamInputBody);
      const response: Stream = toStream(created);
      res.status(201).json(response);
    }),
  );

  // A test stream: created from a title, a media type and a stage, marked as a test for good, and never on the
  // catalogue. docs/architecture/test-streams.md.
  router.post(
    '/test',
    validateBody(testStreamInputSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const created = await streamService.createTest(actorOf(req), req.body as TestStreamInput);
      const response: Stream = toStream(created);
      res.status(201).json(response);
    }),
  );

  // An upload stream: created from a title, a description, tags and a date, marked for good, with no stage. An
  // import gives it its recording. docs/architecture/vod-upload.md.
  router.post(
    UPLOAD_STREAMS_PATH.slice('/api/streams'.length),
    validateBody(uploadStreamInputSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const created = await streamService.createUpload(actorOf(req), req.body as UploadStreamInputBody);
      const response: Stream = toStream(created);
      res.status(201).json(response);
    }),
  );

  router.get(
    '/:id',
    validateParams(streamIdParamSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const stream = await streamService.get(streamId(req));
      res.json(await present(stream));
    }),
  );

  router.put(
    '/:id',
    validateParams(streamIdParamSchema),
    validateBody(streamInputSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const updated = await streamService.update(actorOf(req), streamId(req), req.body as StreamInputBody);
      res.json(await present(updated));
    }),
  );

  // A test stream's viewer address: set, changed, or cleared by null or an empty one, in every status it has. A stream
  // that is no test stream answers 409 not_test_stream.
  router.put(
    '/:id/viewer-url',
    validateParams(streamIdParamSchema),
    validateBody(viewerUrlInputSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const { url } = req.body as ViewerUrlInput;
      const updated = await streamService.setViewerUrl(actorOf(req), streamId(req), url);
      res.json(await present(updated));
    }),
  );

  router.delete(
    '/:id',
    validateParams(streamIdParamSchema),
    asyncHandler(async (req: Request, res: Response) => {
      await streamService.remove(actorOf(req), streamId(req));
      res.status(204).end();
    }),
  );

  router.put(
    '/:id/thumbnail',
    validateParams(streamIdParamSchema),
    rawImage,
    asyncHandler(async (req: Request, res: Response) => {
      const contentType = req.headers['content-type'] ?? '';
      const mime = normaliseThumbnailMime(contentType);
      if (!THUMBNAIL_MIME_TYPES.includes(mime)) {
        // A body express.raw did not match is left untouched, so this has to
        // be checked before looking at it.
        throw new UnsupportedMediaTypeError(contentType, THUMBNAIL_MIME_TYPES);
      }
      const body: unknown = req.body;
      if (!Buffer.isBuffer(body) || body.length === 0) {
        res.status(400).json({
          error: 'validation_error',
          errors: ['thumbnail body is empty'],
        });
        return;
      }
      const updated = await streamService.setThumbnail(actorOf(req), streamId(req), contentType, body);
      res.json(await present(updated));
    }),
  );

  router.get(
    '/:id/thumbnail',
    validateParams(streamIdParamSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const thumbnail = await streamService.getThumbnail(streamId(req));
      res.type(thumbnail.thumbnail_mime ?? 'application/octet-stream');
      res.send(thumbnail.thumbnail);
    }),
  );

  router.delete(
    '/:id/thumbnail',
    validateParams(streamIdParamSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const updated = await streamService.removeThumbnail(actorOf(req), streamId(req));
      res.json(await present(updated));
    }),
  );

  router.post(
    '/:id/publish',
    validateParams(streamIdParamSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const outcome = await publishService.publish(actorOf(req), streamId(req));
      res.json(toPublishResult(outcome));
    }),
  );

  router.post(
    '/:id/unpublish',
    validateParams(streamIdParamSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const outcome = await publishService.unpublish(actorOf(req), streamId(req));
      res.json(toPublishResult(outcome));
    }),
  );

  router.get(
    '/:id/ingest',
    validateParams(streamIdParamSchema),
    asyncHandler(async (req: Request, res: Response) => {
      res.json(await ingestService.detailsFor(streamId(req)));
    }),
  );

  router.post(
    '/:id/ingest/rotate-key',
    validateParams(streamIdParamSchema),
    asyncHandler(async (req: Request, res: Response) => {
      res.json(await ingestService.rotateKey(actorOf(req), streamId(req)));
    }),
  );

  // Finish: the key changes at once, behind the page's confirmation, with the same gate as rotating it. Answers the
  // stream as it now stands and the ingest details with the new key (StreamFinishAnswer).
  router.post(
    '/:id/finish',
    validateParams(streamIdParamSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const { stream, ingest } = await streamFinishService.finish(actorOf(req), streamId(req));
      const answer: StreamFinishAnswer = { stream: await present(stream), ingest };
      res.json(answer);
    }),
  );

  // Exporting the recording into an MP4. GET answers what the panel offers: the qualities with their estimated sizes,
  // why none can start now if so, and the export on the server. POST starts one, 409 with the sentence when it
  // cannot (ExportRefusedError), and answers the export as it starts.
  router.get(
    '/:id/export',
    validateParams(streamIdParamSchema),
    asyncHandler(async (req: Request, res: Response) => {
      res.set('Cache-Control', 'no-store');
      res.json(await exportService.optionsFor(streamId(req), actorOf(req).userId));
    }),
  );

  router.post(
    '/:id/export',
    validateParams(streamIdParamSchema),
    validateBody(exportStartSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const { rendition } = req.body as ExportStartRequest;
      res.status(201).json(await exportService.start(actorOf(req), streamId(req), rendition));
    }),
  );

  if (importService) {
    // Uploading a video into an upload stream. GET answers what the upload panel offers: the largest file a start takes
    // now, the qualities it may name, whether it deletes a kept export file, why none can start now if so, and the
    // import on the server.
    router.get(
      '/:id/import',
      validateParams(streamIdParamSchema),
      asyncHandler(async (req: Request, res: Response) => {
        res.set('Cache-Control', 'no-store');
        res.json(await importService.optionsFor(streamId(req), actorOf(req).userId));
      }),
    );

    // POST starts one: the file, the archive stamp and the qualities. The answer is the import, receiving, with nothing
    // received; the file's parts go to `PUT /api/import/:id/file`.
    if (importReceiving) {
      router.post(
        '/:id/import',
        validateParams(streamIdParamSchema),
        validateBody(importStartSchema),
        asyncHandler(async (req: Request, res: Response) => {
          const started = await importReceiving.start(actorOf(req), streamId(req), req.body as ImportStartRequest);
          if (!started) throw new Error('the import started cannot be read back');
          res.status(201).json(started);
        }),
      );
    }
  }

  if (archiveService) {
    // Archiving the recording onto an archive stamp. GET answers what the panel and the stream's archive card offer:
    // the qualities with their state and estimates, the stamps that fit, why none can start now if so, and the job on
    // the server. POST starts one, 409 with the sentence when it cannot (ArchiveRefusedError), and answers 202 with the
    // job as it starts. PUT .../listing turns "List only archived qualities", and rewrites the stream's entry.
    router.get(
      '/:id/archive',
      validateParams(streamIdParamSchema),
      asyncHandler(async (req: Request, res: Response) => {
        res.set('Cache-Control', 'no-store');
        res.json(await archiveService.optionsFor(streamId(req), actorOf(req).userId));
      }),
    );

    router.post(
      '/:id/archive',
      validateParams(streamIdParamSchema),
      validateBody(archiveStartSchema),
      asyncHandler(async (req: Request, res: Response) => {
        const archive = await archiveService.start(actorOf(req), streamId(req), req.body as ArchiveStartRequest);
        res.status(202).json({ archive });
      }),
    );

    router.put(
      '/:id/archive/listing',
      validateParams(streamIdParamSchema),
      validateBody(archiveListingSchema),
      asyncHandler(async (req: Request, res: Response) => {
        const { archivedOnly } = req.body as ArchiveListingRequest;
        res.json(await archiveService.setListing(actorOf(req), streamId(req), archivedOnly));
      }),
    );
  }

  return router;
}
