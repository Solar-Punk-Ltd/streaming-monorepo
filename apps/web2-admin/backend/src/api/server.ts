import http from 'node:http';

import {
  ARCHIVE_PATH,
  EXPORT_PATH,
  FUNDING_AUTO_TOPUP_PATH,
  FUNDING_HISTORY_PATH,
  FUNDING_PATH,
  FUNDING_RUNS_PATH,
  IMPORT_PATH,
  NOTIFICATIONS_PATH,
  VERSION_PATH,
  type VersionInfo,
} from '@streaming-monorepo/web2-admin-common';
import express from 'express';

import { AuthService } from '../domain/auth/AuthService.js';
import type { CatalogueBatchService } from '../domain/CatalogueBatch.js';
import type { CatalogueMoveService } from '../domain/CatalogueMove.js';
import type { ConsoleSettingsService } from '../domain/ConsoleSettingsService.js';
import { Database } from '../domain/Database.js';
import type { ArchiveService } from '../domain/archive/ArchiveService.js';
import type { ExportService } from '../domain/export/ExportService.js';
import type { FeedIdentity } from '../domain/feedIdentity.js';
import type { FundingHistoryService } from '../domain/funding/FundingHistoryService.js';
import type { FundingRuns } from '../domain/funding/FundingRunService.js';
import type { FundingService } from '../domain/funding/FundingService.js';
import type { StampAutoTopUpService } from '../domain/funding/StampAutoTopUpService.js';
import type { ImportReceiving } from '../domain/import/ImportReceiving.js';
import type { ImportService } from '../domain/import/ImportService.js';
import { IngestService } from '../domain/IngestService.js';
import { LadderService } from '../domain/LadderService.js';
import { Logger } from '../domain/Logger.js';
import type { NotificationService } from '../domain/notifications/NotificationService.js';
import { PublishService } from '../domain/PublishService.js';
import type { RecordingCheckService } from '../domain/recordings/index.js';
import { StageService } from '../domain/StageService.js';
import type { StreamFinishService } from '../domain/StreamFinishService.js';
import { StreamService } from '../domain/StreamService.js';
import { StreamStateService } from '../domain/StreamStateService.js';

import { errorHandler } from './middleware/errorHandler.js';
import { notFound } from './middleware/notFound.js';
import { createRequireAuth } from './middleware/requireAuth.js';
import { createRequireInternalToken } from './middleware/requireInternalToken.js';
import { createRequireUploaderToken, type UploaderTokenStore } from './middleware/requireUploaderToken.js';
import { requireSameSite } from './middleware/requireSameSite.js';
import { requestLogger } from './middleware/requestLogger.js';
import { createAuthRouter } from './routes/auth.js';
import { createConfigRouter } from './routes/config.js';
import { createArchiveRouter } from './routes/archive.js';
import { createExportRouter } from './routes/exports.js';
import { createFeedRouter } from './routes/feed.js';
import { createAutoTopUpRouter } from './routes/autoTopUp.js';
import { createFundingRouter } from './routes/funding.js';
import { createFundingHistoryRouter } from './routes/fundingHistory.js';
import { createFundingRunsRouter } from './routes/fundingRuns.js';
import { createHealthRouter } from './routes/health.js';
import { createImportRouter } from './routes/imports.js';
import { createInternalRouter } from './routes/internal.js';
import { createNotificationsRouter } from './routes/notifications.js';
import { createRecordingsRouter, RECORDINGS_PATH } from './routes/recordings.js';
import { createCatalogueStampRouter, createStagesRouter } from './routes/stages.js';
import { createStreamsRouter } from './routes/streams.js';
import { createVersionRouter } from './routes/version.js';

const logger = Logger.getInstance();

const SHUTDOWN_TIMEOUT_MS = 10_000;

export interface ApiDeps {
  database: Database;
  authService: AuthService;
  streamService: StreamService;
  streamStateService: StreamStateService;
  ladderService: LadderService;
  publishService: PublishService;
  ingestService: IngestService;
  /** Finish, and the restart window's sweep: a finished stream cannot be restarted by mistake. */
  streamFinishService: StreamFinishService;
  stageService: StageService;
  catalogueBatch: CatalogueBatchService;
  /** Moving the catalogue's history onto another batch, started from the Stages page. */
  catalogueMove: CatalogueMoveService;
  /** Exporting a recording into an MP4, one at a time, kept on the server until the next one starts. */
  exportService: ExportService;
  /**
   * Archiving a recording onto an archive stamp, sharing the export's place. Absent in the tests that are not about
   * it, and then `/api/archive` answers 404.
   */
  archiveService?: ArchiveService;
  /**
   * Uploading a video into an upload stream: the job that turns the file into a recording, sharing the export's place.
   * Absent in the tests that are not about it, and then `/api/import` and a stream's `/import` answer 404.
   */
  importService?: ImportService;
  /** The part of an upload that starts it and receives its file. Absent, the start and the parts are not served. */
  importReceiving?: ImportReceiving;
  /**
   * Checking the recordings and removing the lost ones, from the Streams page. Absent in the tests that are not about
   * it, and then `/api/recordings` answers 404.
   */
  recordings?: RecordingCheckService;
  /**
   * The Funding page: the brand wallet, the nodes' pins, and the sends, stamp operations and chequebook operations
   * relayed through the manager.
   */
  fundingService: FundingService;
  /**
   * Stamp auto top-up's settings: the numbers, the marks and the jobs' pauses. Absent in the tests that are not about
   * it, and then `/api/funding/auto-top-up` answers 404.
   */
  autoTopUp?: StampAutoTopUpService;
  /**
   * The Funding page's History tab: one timeline of the funding actions taken through the admin. Absent in the tests
   * that are not about it, and then `/api/funding/history` answers 404.
   */
  fundingHistory?: FundingHistoryService;
  /**
   * The funding runs: the funding wizard kept on the server, in the header of every page. Absent in the tests that are
   * not about it, and then `/api/funding/runs` answers 404.
   */
  fundingRuns?: FundingRuns;
  /**
   * The Notifications page: the channels a notice goes out on, and their save, switch, removal and test notice. Absent
   * in the tests that are not about it, and then `/api/notifications` answers 404.
   */
  notifications?: NotificationService;
  /** The console's settings for this host: the look it starts in, on `/api/config`. */
  consoleSettings: ConsoleSettingsService;
  /**
   * The registrar token: the only one the manager's routes under /api/internal take. An uploader's routes refuse it.
   * Never accepted anywhere else.
   */
  internalApiToken: string;
  /** Where an uploader's own token is looked up by its sha256: the stages the manager pushed. */
  uploaderTokens: UploaderTokenStore;
  feed: FeedIdentity;
  viewerBaseUrl: string;
  /** The build this process runs, as the deploy built it into the image. */
  version: VersionInfo;
}

export interface ApiServerHandle {
  close(): Promise<void>;
}

export function startApiServer(deps: ApiDeps, port: number, host: string): ApiServerHandle {
  const app = express();

  app.use(requestLogger);

  // Thumbnails are raw image bodies with their own, much larger limit; see the
  // streams router. Everything else is small JSON.
  const json = express.json({ limit: '256kb' });

  // The uploader's and the manager's routes, mounted ahead of the cross-site
  // check and with a body parser of their own.
  //
  // /api/internal is for machine callers: swarm-hls-stream posts from a server,
  // and the manager pushes stage records from one, with no Origin, no
  // Sec-Fetch-Site and no custom header, and each authenticates
  // with a bearer token that no browser holds: the manager with the registrar
  // token, an uploader with its stage's own token. Putting it behind requireSameSite
  // would refuse every report it makes and break the live streaming loop, while
  // buying nothing: a cross-site page cannot forge the token either, and the
  // session cookie is never accepted here. Mounted first so the check that
  // follows never sees these requests at all.
  app.use(
    '/api/internal',
    json,
    createInternalRouter({
      streamStateService: deps.streamStateService,
      ladderService: deps.ladderService,
      stageService: deps.stageService,
      requireRegistrarToken: createRequireInternalToken(deps.internalApiToken),
      requireUploaderToken: createRequireUploaderToken({
        registrarToken: deps.internalApiToken,
        stages: deps.uploaderTokens,
      }),
    }),
  );

  // Ahead of the body parser: a write from another site is refused before its
  // body is read, not after.
  app.use(requireSameSite);
  app.use(json);

  const requireAuth = createRequireAuth(deps.authService);

  app.use('/api/health', createHealthRouter(deps.database));
  app.use(
    '/api/config',
    createConfigRouter({
      feed: deps.feed,
      viewerBaseUrl: deps.viewerBaseUrl,
      consoleSettings: deps.consoleSettings,
    }),
  );
  app.use('/api/auth', createAuthRouter(deps.authService, requireAuth));
  app.use(VERSION_PATH, createVersionRouter({ version: deps.version, requireAuth }));
  app.use(
    '/api/feed',
    createFeedRouter({
      publishService: deps.publishService,
      requireAuth,
    }),
  );
  app.use(
    '/api/streams',
    createStreamsRouter({
      streamService: deps.streamService,
      publishService: deps.publishService,
      ingestService: deps.ingestService,
      streamFinishService: deps.streamFinishService,
      exportService: deps.exportService,
      archiveService: deps.archiveService,
      importService: deps.importService,
      importReceiving: deps.importReceiving,
      requireAuth,
    }),
  );
  app.use(EXPORT_PATH, createExportRouter({ exportService: deps.exportService, requireAuth }));
  if (deps.archiveService) {
    app.use(ARCHIVE_PATH, createArchiveRouter({ archiveService: deps.archiveService, requireAuth }));
  }
  if (deps.importService) {
    app.use(
      IMPORT_PATH,
      createImportRouter({
        importService: deps.importService,
        importReceiving: deps.importReceiving,
        requireAuth,
      }),
    );
  }
  if (deps.recordings) {
    app.use(RECORDINGS_PATH, createRecordingsRouter({ recordings: deps.recordings, requireAuth }));
  }
  app.use('/api/stages', createStagesRouter({ stageService: deps.stageService, requireAuth }));
  app.use(
    '/api/catalogue-stamp',
    createCatalogueStampRouter({
      stageService: deps.stageService,
      catalogueBatch: deps.catalogueBatch,
      catalogueMove: deps.catalogueMove,
      requireAuth,
    }),
  );

  if (deps.autoTopUp) {
    app.use(
      FUNDING_AUTO_TOPUP_PATH,
      createAutoTopUpRouter({ autoTopUp: deps.autoTopUp, authService: deps.authService, requireAuth }),
    );
  }

  if (deps.fundingHistory) {
    app.use(FUNDING_HISTORY_PATH, createFundingHistoryRouter({ history: deps.fundingHistory, requireAuth }));
  }
  if (deps.fundingRuns) {
    app.use(
      FUNDING_RUNS_PATH,
      createFundingRunsRouter({ fundingRuns: deps.fundingRuns, authService: deps.authService, requireAuth }),
    );
  }

  app.use(
    FUNDING_PATH,
    createFundingRouter({ fundingService: deps.fundingService, authService: deps.authService, requireAuth }),
  );

  if (deps.notifications) {
    app.use(
      NOTIFICATIONS_PATH,
      createNotificationsRouter({ notifications: deps.notifications, authService: deps.authService, requireAuth }),
    );
  }

  app.use(notFound);
  app.use(errorHandler);

  const server = http.createServer(app);

  server.listen(port, host, () => {
    logger.info(`[ApiServer] Listening on ${host}:${port}`);
  });

  return {
    async close() {
      return new Promise<void>((resolve, reject) => {
        const forceTimer = setTimeout(() => {
          logger.warn(`[ApiServer] Shutdown timed out after ${SHUTDOWN_TIMEOUT_MS}ms, forcing close`);
          server.closeAllConnections?.();
        }, SHUTDOWN_TIMEOUT_MS);

        server.close((err) => {
          clearTimeout(forceTimer);
          if (err) {
            reject(err);
          } else {
            logger.info('[ApiServer] Server closed');
            resolve();
          }
        });
      });
    },
  };
}
