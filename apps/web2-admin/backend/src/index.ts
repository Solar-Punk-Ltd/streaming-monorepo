import { MANAGER_API_TOKEN_KEY } from '@streaming-monorepo/contracts';
import { channelFrom } from '@streaming-monorepo/notifications';
import { SESSION_ABSOLUTE_TIMEOUT_MS, SESSION_IDLE_TIMEOUT_MS } from '@streaming-monorepo/web2-admin-common';

import { useRestartWindow } from './api/presenters.js';
import { ApiServerHandle, startApiServer } from './api/server.js';
import { AuthService } from './domain/auth/AuthService.js';
import { PostgresCredentialRepository } from './domain/auth/PostgresCredentialRepository.js';
import { PostgresSessionRepository } from './domain/auth/PostgresSessionRepository.js';
import { PostgresUserRepository } from './domain/auth/PostgresUserRepository.js';
import { SessionSweep, startSessionSweep } from './domain/auth/sessionSweep.js';
import { startStreamFinishSweep, StreamFinishService, type StreamFinishSweep } from './domain/StreamFinishService.js';
import { BeeArchiveNode } from './domain/archive/ArchiveNode.js';
import { ArchiveRepository } from './domain/archive/ArchiveRepository.js';
import { ArchiveService } from './domain/archive/ArchiveService.js';
import { streamArchiveThumbnails } from './domain/archive/ArchiveThumbnails.js';
import { ChunkCopier } from './domain/archive/ChunkCopier.js';
import { BeeFeedGateway } from './domain/BeeFeedGateway.js';
import { CatalogueBatchService } from './domain/CatalogueBatch.js';
import { CatalogueMoveService } from './domain/CatalogueMove.js';
import { CatalogueMoveRepository } from './domain/CatalogueMoveRepository.js';
import { ExportRepository } from './domain/export/ExportRepository.js';
import { ExportService } from './domain/export/ExportService.js';
import { FfmpegJoiner } from './domain/export/Joiner.js';
import { BeeRecordingSource } from './domain/export/RecordingSource.js';
import { ConsoleSettingsRepository } from './domain/ConsoleSettingsRepository.js';
import { ConsoleSettingsService } from './domain/ConsoleSettingsService.js';
import { Database } from './domain/Database.js';
import { FakeFeedGateway } from './domain/FakeFeedGateway.js';
import { FeedBootCheckRunner } from './domain/feedBootCheck.js';
import type { CatalogueRestamper, FeedGateway } from './domain/FeedGateway.js';
import { feedIdentityFrom } from './domain/feedIdentity.js';
import { FeedWriteRepository } from './domain/FeedWriteRepository.js';
import { BatchPurchaseRepository } from './domain/funding/BatchPurchaseRepository.js';
import { BatchPurchaseService } from './domain/funding/BatchPurchaseService.js';
import { BrandWallet } from './domain/funding/BrandWallet.js';
import { BrandWalletRepository } from './domain/funding/BrandWalletRepository.js';
import { FundingChequebookRepository } from './domain/funding/FundingChequebookRepository.js';
import { contractChequebookOf, FundingChequebookService } from './domain/funding/FundingChequebookService.js';
import { FundingHistoryRepository } from './domain/funding/FundingHistoryRepository.js';
import { FundingHistoryService } from './domain/funding/FundingHistoryService.js';
import { fundingRunReadings, fundingRunRequests } from './domain/funding/fundingRunAdapters.js';
import { FundingRunRepository } from './domain/funding/FundingRunRepository.js';
import { FundingRunService } from './domain/funding/FundingRunService.js';
import { AutoTopUpAlertJob } from './domain/funding/AutoTopUpAlertJob.js';
import { AutoTopUpStampJob } from './domain/funding/AutoTopUpStampJob.js';
import { AutoTopUpTick } from './domain/funding/AutoTopUpTick.js';
import { AutoTopUpWalletJob } from './domain/funding/AutoTopUpWalletJob.js';
import { FundingPinRepository } from './domain/funding/FundingPinRepository.js';
import { FundingService } from './domain/funding/FundingService.js';
import { FundingStampRepository } from './domain/funding/FundingStampRepository.js';
import { fundingRouting } from './domain/funding/fundingRoutes.js';
import { FundingStampService } from './domain/funding/FundingStampService.js';
import { FundingTransferRepository } from './domain/funding/FundingTransferRepository.js';
import { ManagerFundingClient } from './domain/funding/ManagerFundingClient.js';
import { StampAutoTopUpRepository } from './domain/funding/StampAutoTopUpRepository.js';
import { StampAutoTopUpService } from './domain/funding/StampAutoTopUpService.js';
import { BeeImportNode } from './domain/import/BeeImportNode.js';
import { CatalogueImportTargets } from './domain/import/CatalogueImportTargets.js';
import { FfmpegImportMedia } from './domain/import/FfmpegImportMedia.js';
import { ImportReceiving } from './domain/import/ImportReceiving.js';
import { ImportRepository } from './domain/import/ImportRepository.js';
import { ImportService } from './domain/import/ImportService.js';
import { RecordingWriter } from './domain/import/RecordingWriter.js';
import { IngestService } from './domain/IngestService.js';
import { LadderService } from './domain/LadderService.js';
import { Logger } from './domain/Logger.js';
import { Mutex } from './domain/Mutex.js';
import { channelSecretKeyFrom } from './domain/notifications/channelSecrets.js';
import { NotificationDispatcher } from './domain/notifications/NotificationDispatcher.js';
import { NotificationRepository } from './domain/notifications/NotificationRepository.js';
import { NotificationService } from './domain/notifications/NotificationService.js';
import { SentNoticeRepository } from './domain/notifications/SentNoticeRepository.js';
import { PostgresAuditLog } from './domain/PostgresAuditLog.js';
import { PublishService } from './domain/PublishService.js';
import { createRecordings, type RecordingCheckService } from './domain/recordings/index.js';
import { resetOrphanedPublishing } from './domain/resetOrphanedPublishing.js';
import { CatalogueStampRepository, StageRepository } from './domain/StageRepository.js';
import { StageService } from './domain/StageService.js';
import { StreamRenditionRepository } from './domain/StreamRenditionRepository.js';
import { StreamRepository } from './domain/StreamRepository.js';
import { StreamService } from './domain/StreamService.js';
import { StreamStateService } from './domain/StreamStateService.js';
import { config } from './utils/config.js';
import { getErrorStack } from './utils/errorUtils.js';
import { MANAGER_API_URL_KEY } from './utils/fundingSettings.js';
import { retiredEnvKeysSet } from './utils/retiredEnv.js';

const logger = Logger.getInstance();

function redactDatabaseUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  } catch {
    return '<unparseable>';
  }
}

/** Enough of a secret to recognise it in a log, not enough to use it. */
function redactSecret(value: string): string {
  if (value === '') return '(unset)';
  return `${value.slice(0, 6)}…(${value.length} chars)`;
}

/** The build as the boot log names it: the label the deploy built in, or a development build, and the whole commit. */
function describeVersion(): string {
  const { label, commit } = config.version;
  const name = label ?? 'development build';
  return commit === null ? name : `${name} at ${commit}`;
}

function logStartupConfig(owner: string, topicHex: string): void {
  logger.info('[Boot] configuration:');
  logger.info(`[Boot]   version: ${describeVersion()}`);
  logger.info(`[Boot]   listen: ${config.host}:${config.port}`);
  logger.info(`[Boot]   database: ${redactDatabaseUrl(config.databaseUrl)}`);
  logger.info(
    `[Boot]   sessions: idle ${SESSION_IDLE_TIMEOUT_MS / 3_600_000}h, absolute ${
      SESSION_ABSOLUTE_TIMEOUT_MS / 86_400_000
    }d, cookie Secure decided per request from X-Forwarded-Proto`,
  );
  logger.info(
    `[Boot]   feed gateway: ${config.feedGateway}, through the catalogue stamp the manager pushes${
      config.feedGateway === 'fake' ? ' (none needed while fake)' : ''
    }`,
  );
  logger.info(`[Boot]   feed key: ${redactSecret(config.feedPrivateKey)}`);
  logger.info(`[Boot]   feed: owner ${owner} topic "${config.feedTopic}" (${topicHex})`);
  logger.info(`[Boot]   viewer: ${config.viewerBaseUrl || '(unset → no player links)'}`);
  logger.info(`[Boot]   internal API token: ${redactSecret(config.internalApiToken)}`);
  logger.info(`[Boot]   catalogue move: ${config.catalogueMoveEnabled ? 'enabled' : 'off'}`);
  logger.info(`[Boot]   exports: ${config.exportDir}, ${config.exportParallelReads} segment reads at once`);
  logger.info(
    `[Boot]   archive: ${config.archive.parallelChunks} chunks at once, push window ${config.archive.pushWindowChunks}, chequebook floor ${config.archive.chequebookFloorPlur} PLUR, stamp warning under ${config.archive.ttlWarningDays} days, new stamps ${config.archive.buyDefaultDays} days`,
  );
  logger.info(
    `[Boot]   uploads: into ${config.exportDir}, ${
      config.importMaxBytes === null
        ? 'files as large as the disk takes'
        : `files of ${config.importMaxBytes} bytes at most`
    }, ffmpeg threads ${config.importFfmpegThreads === 0 ? "ffmpeg's own" : config.importFfmpegThreads}`,
  );
  // Neither the secret nor the token is logged, not even in part.
  logger.info(
    `[Boot]   brand wallet secret: ${config.brandWalletSecret === null ? '(unset → no brand wallet)' : 'set'}`,
  );
  logger.info(
    `[Boot]   manager funding: ${
      config.managerFunding
        ? `${config.managerFunding.url} (${config.managerFunding.urlKey}), with its token (${config.managerFunding.tokenKey})`
        : '(unset → funding is not set up)'
    }`,
  );
  if (config.managerFunding && config.managerFunding.urlKey !== MANAGER_API_URL_KEY) {
    logger.warn(
      `[Boot] the manager's address is read under ${config.managerFunding.urlKey}, its former name. Rename it ${MANAGER_API_URL_KEY} in the env file.`,
    );
  }
  if (config.managerFunding && config.managerFunding.tokenKey !== MANAGER_API_TOKEN_KEY) {
    logger.warn(
      `[Boot] the manager's API token is read under ${config.managerFunding.tokenKey}, its former name. Rename it ${MANAGER_API_TOKEN_KEY} in the env file.`,
    );
  }
  logger.info("[Boot]   ingest: from each stream's stage, as the manager pushed it");
  const retired = retiredEnvKeysSet();
  if (retired.length > 0) {
    logger.warn(
      `[Boot] ${retired.join(', ')} ${retired.length === 1 ? 'is' : 'are'} set but no longer read: each stream's OBS details come from its stage, and the catalogue is written through the catalogue stamp the manager pushes. Remove ${retired.length === 1 ? 'it' : 'them'} from the env file.`,
    );
  }
}

function createFeedGateway(): FeedGateway & CatalogueRestamper {
  if (config.feedGateway === 'fake') {
    logger.warn('[Boot] FEED_GATEWAY=fake: feed writes and thumbnail uploads stay in memory, nothing reaches Swarm');
    return new FakeFeedGateway();
  }
  return new BeeFeedGateway({ feedPrivateKey: config.feedPrivateKey, feedTopic: config.feedTopic });
}

let apiServer: ApiServerHandle | undefined;
let database: Database | undefined;
let sessionSweep: SessionSweep | undefined;
let streamFinishSweep: StreamFinishSweep | undefined;
let catalogueMove: CatalogueMoveService | undefined;
let exportService: ExportService | undefined;
let archiveService: ArchiveService | undefined;
let importService: ImportService | undefined;
let recordings: RecordingCheckService | undefined;
let batchPurchases: BatchPurchaseService | undefined;
let autoTopUpTick: AutoTopUpTick | undefined;
let isShuttingDown = false;

async function gracefulShutdown(signal: string): Promise<void> {
  if (isShuttingDown) {
    logger.warn('Shutdown already in progress...');
    return;
  }
  isShuttingDown = true;
  logger.info(`Received ${signal}. Shutting down gracefully...`);

  try {
    if (sessionSweep) {
      sessionSweep.stop();
      sessionSweep = undefined;
    }
    if (streamFinishSweep) {
      streamFinishSweep.stop();
      streamFinishSweep = undefined;
    }
    if (autoTopUpTick) {
      // The tick under way ends first, so no send or stamp operation of its is left half asked.
      await autoTopUpTick.stop();
      autoTopUpTick = undefined;
    }
    if (apiServer) {
      await apiServer.close();
      apiServer = undefined;
    }
    if (batchPurchases) {
      // Before the move, which a purchase's look asks. The look in flight ends; a purchase stays as recorded, and the
      // next start reads it from the manager again.
      await batchPurchases.shutdown();
      batchPurchases = undefined;
    }
    if (catalogueMove) {
      // After the slot it is on, so the move stays running and the next start resumes it.
      await catalogueMove.shutdown();
      catalogueMove = undefined;
    }
    if (exportService) {
      // The reads in flight are dropped and the export stays in its state, so the next start carries on with it.
      await exportService.shutdown();
      exportService = undefined;
    }
    if (importService) {
      // The cut or the post in flight is dropped and the upload stays in its state, so the next start carries on with it.
      await importService.shutdown();
      importService = undefined;
    }
    if (archiveService) {
      // The chunks in flight are dropped and the archive stays in its state, so the next start carries on with it.
      await archiveService.shutdown();
      archiveService = undefined;
    }
    if (recordings) {
      await recordings.shutdown();
      recordings = undefined;
    }
    if (database) {
      await database.close();
      database = undefined;
    }
    logger.info('Graceful shutdown completed');
    process.exit(0);
  } catch (error) {
    logger.error('Error during graceful shutdown:', error);
    const stack = getErrorStack(error);
    if (stack) logger.error(stack);
    process.exit(1);
  }
}

async function main(): Promise<void> {
  const feed = feedIdentityFrom(config.feedPrivateKey, config.feedTopic);
  logStartupConfig(feed.owner, feed.topicHex);

  database = new Database(config.databaseUrl);
  await database.migrate();

  // Right after the migrations, so a BRAND_WALLET_SECRET that does not open the stored wallet stops the start before
  // anything else runs. The first start with a secret creates the wallet.
  const brandWallet = await BrandWallet.start(new BrandWalletRepository(database.pool), config.brandWalletSecret);
  logger.info(`[Boot] brand wallet: ${brandWallet.address() ?? '(none)'}`);

  const userRepository = new PostgresUserRepository(database.pool);
  const sessionRepository = new PostgresSessionRepository(database.pool);
  const streamRepository = new StreamRepository(database.pool);
  const renditionRepository = new StreamRenditionRepository(database.pool);
  const feedWriteRepository = new FeedWriteRepository(database.pool);
  const auditLog = new PostgresAuditLog(database.pool);

  await resetOrphanedPublishing(streamRepository, auditLog);

  const authService = new AuthService(
    userRepository,
    sessionRepository,
    new PostgresCredentialRepository(database.pool),
    auditLog,
  );
  // Prunes what has run out now, and once a day after that. There is no
  // sign-up and no seeded account: a database with no users refuses every
  // sign-in until the CLI has made one.
  sessionSweep = startSessionSweep(authService);

  if ((await authService.countUsers()) === 0) {
    logger.warn(
      '[Boot] no users exist yet. Every route but /api/health, /api/config and /api/internal refuses until one is created with: node dist/cli.js user:add <username>',
    );
  }

  const stageRepository = new StageRepository(database.pool);
  const streamService = new StreamService(streamRepository, stageRepository, feed, auditLog);
  const catalogueStampRepository = new CatalogueStampRepository(database.pool);
  const catalogueBatch = new CatalogueBatchService(catalogueStampRepository, feedWriteRepository, feed, auditLog, {
    stampRequired: config.feedGateway === 'bee',
  });
  const gateway = createFeedGateway();
  // Every catalogue write goes through this one mutex, and the last step of a catalogue move takes it as well, so
  // nothing is written between the move's catch-up and its switch to the new batch.
  const feedMutex = new Mutex();
  const publishService = new PublishService(
    streamRepository,
    renditionRepository,
    stageRepository,
    feedWriteRepository,
    gateway,
    catalogueBatch,
    feed,
    auditLog,
    feedMutex,
  );
  catalogueMove = new CatalogueMoveService(
    new CatalogueMoveRepository(database.pool),
    catalogueStampRepository,
    feedWriteRepository,
    streamRepository,
    gateway,
    feedMutex,
    feed,
    auditLog,
    { enabled: config.catalogueMoveEnabled },
    publishService,
  );
  // After the orphan reset, so the dry-run diff sees the repaired statuses.
  // Never fatal: this is a cross-check of the feed, and the API is fully
  // usable whatever it finds. With no catalogue batch designated yet it waits
  // for the manager's first designation, below.
  const feedBootCheck = new FeedBootCheckRunner(publishService);
  await feedBootCheck.run();
  // A move of the catalogue left running by the last process goes on where it stopped, in the background.
  await catalogueMove.resumeOnBoot();
  // Exporting a recording: read through the node the catalogue is read through, joined by ffmpeg, one at a time. An
  // export left reading or joining by the last process goes on where it stopped.
  exportService = new ExportService(
    new ExportRepository(database.pool),
    streamRepository,
    renditionRepository,
    catalogueBatch,
    new BeeRecordingSource(),
    new FfmpegJoiner(),
    auditLog,
    {
      dir: config.exportDir,
      parallelReads: config.exportParallelReads,
      // The archive and the import are created below; until then nothing can hold the place.
      archives: { archiveHoldingPlace: async () => (await archiveService?.archiveHoldingPlace()) ?? null },
      imports: { importHoldingPlace: async () => (await importService?.importHoldingPlace()) ?? null },
    },
  );
  await exportService.boot();

  const ingestService = new IngestService(streamRepository, stageRepository, auditLog);
  // A finished stream cannot be restarted by mistake: Finish, and the sweep that changes a stream's key once its
  // restart window (STREAM_RESTART_WINDOW_MINUTES) has run out. Every stream is presented with the same window.
  useRestartWindow(config.streamRestartWindowMinutes);
  const streamFinishService = new StreamFinishService(
    streamRepository,
    ingestService,
    auditLog,
    config.streamRestartWindowMinutes,
  );
  // A test stream's reports write nothing to the catalogue, and are stored in its serialised step all the same.
  const testStreamReports = { feed, mutex: feedMutex };
  const streamStateService = new StreamStateService(
    streamRepository,
    publishService,
    auditLog,
    () => streamFinishService.finishEnded(),
    testStreamReports,
  );
  // Once now, before the API listens, so the first start after migration 022 finishes every older recording, then
  // every minute. A failed run is logged and never stops the start.
  streamFinishSweep = await startStreamFinishSweep(streamFinishService);
  const ladderService = new LadderService(
    streamRepository,
    renditionRepository,
    publishService,
    auditLog,
    testStreamReports,
  );
  const stageService = new StageService(stageRepository, catalogueStampRepository, auditLog, {
    registrarToken: config.internalApiToken,
  });
  stageService.onCatalogueStampStored(() => void feedBootCheck.catalogueStampStored());
  // The brand wallet started above, its address null without BRAND_WALLET_SECRET, and the client of the manager's
  // funding API, none without MANAGER_API_URL and MANAGER_API_TOKEN: then the Funding page answers that
  // funding is not set up, and every pin, send, stamp request and chequebook request is refused.
  const managerFunding = config.managerFunding ? new ManagerFundingClient(config.managerFunding) : null;
  // A new batch bought on the Stamps tab: written, sent to the manager and followed up, a catalogue batch moved onto
  // through the catalogue move. The purchases left under way by the last process are read again from now on.
  batchPurchases = new BatchPurchaseService({
    manager: managerFunding,
    store: new BatchPurchaseRepository(database.pool),
    move: catalogueMove,
    audit: auditLog,
  });
  batchPurchases.boot();
  // The admin's notification channels, set on the Notifications page, and the notices that wait for one.
  const notificationStore = new NotificationRepository(database.pool);
  // The record of every notice tried on a channel, which the Funding page's History tab reads.
  const sentNotices = new SentNoticeRepository(database.pool);
  // Stamp auto top-up's settings, marks and pauses, and what its three jobs keep between their runs.
  const autoTopUpStore = new StampAutoTopUpRepository(database.pool);
  // A channel's secret is sealed under a key derived from BRAND_WALLET_SECRET: without that secret no channel can be
  // saved or tested, and the Notifications page says so.
  const channelSecretKey = config.brandWalletSecret === null ? null : channelSecretKeyFrom(config.brandWalletSecret);
  // The Notifications page: a channel's save, switch, removal and test notice.
  const notifications = new NotificationService({
    store: notificationStore,
    secretKey: channelSecretKey,
    channelFrom,
    audit: auditLog,
  });
  // Each stamp and chequebook item goes by its route: the node route, or the contract route, on which the brand wallet
  // pays for an added batch, an added chequebook or a stage gateway's chequebook itself, through the funding service
  // built just below.
  let contractCalls: FundingService | null = null;
  const routing = managerFunding
    ? fundingRouting(
        managerFunding,
        () => {
          if (!contractCalls) throw new Error('The funding service is not built yet.');
          return contractCalls;
        },
        async (row) => {
          const address = contractChequebookOf(row.nodeId, await managerFunding.inventory())?.chequebook?.address;
          if (!address) throw new Error(`The manager no longer lists the chequebook of ${row.nodeId}.`);
          return address;
        },
      )
    : null;
  const fundingService = new FundingService({
    wallet: brandWallet,
    manager: managerFunding,
    transfers: new FundingTransferRepository(database.pool),
    pins: new FundingPinRepository(database.pool),
    stamps: new FundingStampService({
      manager: managerFunding,
      ...(routing ? { routeOf: routing.stamps } : {}),
      journal: new FundingStampRepository(database.pool),
      audit: auditLog,
    }),
    chequebooks: new FundingChequebookService({
      manager: managerFunding,
      ...(routing ? { routeOf: routing.chequebooks } : {}),
      journal: new FundingChequebookRepository(database.pool),
      audit: auditLog,
    }),
    purchases: batchPurchases,
    audit: auditLog,
  });
  contractCalls = fundingService;
  // Stamp auto top-up's tick: every 10 minutes, from three minutes after the start, under a lock one backend holds,
  // the alert job, the wallet job and the stamp job. The alert job sends its notices on the channels of the
  // Notifications page, opened under the same key. The wallet job sends through the Balance tab's send, and the stamp
  // job asks through the Stamps tab's stamp operation, as the system.
  autoTopUpTick = new AutoTopUpTick({
    store: autoTopUpStore,
    manager: managerFunding,
    wallet: brandWallet,
    pins: new FundingPinRepository(database.pool),
    jobs: [
      new AutoTopUpAlertJob(
        autoTopUpStore,
        new NotificationDispatcher({
          store: notificationStore,
          key: channelSecretKey,
          channelFrom,
          logger,
          sent: sentNotices,
        }),
        logger,
      ),
      new AutoTopUpWalletJob({ funding: fundingService, store: autoTopUpStore }),
      new AutoTopUpStampJob({
        stamps: {
          request: (actor, items) => fundingService.stampOperations(actor, items),
          bulk: (bulkId) => fundingService.stampBulk(bulkId),
        },
        store: autoTopUpStore,
      }),
    ],
  });
  // The Auto top-up tab's view and writes, and Run jobs now, which runs this tick at once. Its view shows each
  // notification channel's status.
  const autoTopUp = new StampAutoTopUpService({
    store: autoTopUpStore,
    manager: managerFunding,
    audit: auditLog,
    notifications: notificationStore,
    tick: autoTopUpTick,
  });
  autoTopUpTick.start();

  // The Funding page's History tab: one timeline of the funding actions taken through the admin, read from the
  // journals, the purchases, the audit log and the record of the notices sent.
  const fundingHistory = new FundingHistoryService({
    journals: new FundingHistoryRepository(database.pool),
    notices: sentNotices,
  });

  // Archiving a recording: copied through the catalogue node onto an archive stamp, sharing the export's place. A job
  // left running by the last process goes on where it stopped. While a stream's "List only archived qualities"
  // switch is on, its catalogue entry lists the archived qualities alone.
  const exports = exportService;
  archiveService = new ArchiveService(
    new ArchiveRepository(database.pool),
    streamRepository,
    renditionRepository,
    catalogueStampRepository,
    new BeeArchiveNode(),
    new ChunkCopier(new BeeArchiveNode()),
    streamArchiveThumbnails(streamRepository, gateway),
    managerFunding,
    publishService,
    {
      exportHoldingPlace: () => exports.exportHoldingPlace(),
      // The import is created below; until then it holds no place.
      importHoldingPlace: async () => (await importService?.importHoldingPlace()) ?? null,
    },
    auditLog,
    { settings: config.archive },
  );
  publishService.listArchivedOnlyWith(archiveService);
  // A publish whose entry names an image stamps it under the stream's archive stamps, after the publish.
  publishService.stampArchiveImagesWith(archiveService);
  await archiveService.boot();

  // Uploading a video: the file received in parts into the export's buffer, then checked, cut by ffmpeg and written
  // through the catalogue node onto an archive stamp, sharing the export's and the archive's place. An upload left
  // working by the last process goes on where it stopped. The job and the part that receives the file each reach the
  // other through a closure, since each is built with the other.
  const archives = archiveService;
  const importStore = new ImportRepository(database.pool);
  const importTargets = new CatalogueImportTargets(catalogueStampRepository, managerFunding, {
    chequebookFloorPlur: config.archive.chequebookFloorPlur,
  });
  // The brand key signs the playlists, the key the catalogue is signed with.
  const importNode = new BeeImportNode(config.feedPrivateKey);
  // The cut's settings go with every cut the job asks for, so the threads are the job's as well as the media's.
  const importSettings = { threads: config.importFfmpegThreads };
  const imports = new ImportService(
    {
      store: importStore,
      streams: streamRepository,
      media: new FfmpegImportMedia({ settings: importSettings }),
      node: importNode,
      writers: (admit) => new RecordingWriter(importNode, importStore, { admit }),
      targets: importTargets,
      receiver: { maxBytes: () => importReceiving.maxBytes() },
      jobs: {
        exportHoldingPlace: () => exports.exportHoldingPlace(),
        archiveHoldingPlace: () => archives.archiveHoldingPlace(),
        keptExport: () => exports.keptExport(),
      },
      audit: auditLog,
      publisher: publishService,
    },
    {
      dir: config.exportDir,
      pushWindowChunks: config.archive.pushWindowChunks,
      settings: importSettings,
      receiving: { bytesPerSecond: (importId) => importReceiving.bytesPerSecond(importId) },
    },
  );
  const importReceiving = new ImportReceiving(
    {
      store: importStore,
      streams: streamRepository,
      targets: importTargets,
      jobs: {
        exportHoldingPlace: () => exports.exportHoldingPlace(),
        archiveHoldingPlace: () => archives.archiveHoldingPlace(),
      },
      job: imports,
      feedOwner: () => feed.owner,
      audit: auditLog,
    },
    { dir: config.exportDir, maxBytes: config.importMaxBytes },
  );
  importService = imports;
  await imports.boot();

  // The funding wizard's runs, kept here so every signed-in user sees each one and a reload loses nothing. A run reads
  // the funding view and asks for its send and its operation through the funding and archive services.
  const runAdapters = {
    funding: fundingService,
    transfers: new FundingTransferRepository(database.pool),
    archive: archiveService,
    archivePurchases: new ArchiveRepository(database.pool),
    manager: managerFunding,
  };
  const fundingRuns = new FundingRunService({
    store: new FundingRunRepository(database.pool),
    readings: fundingRunReadings(runAdapters),
    requests: fundingRunRequests(runAdapters),
    audit: auditLog,
  });

  // Checking the recordings and removing the lost ones from the Streams page. A check the last process left running
  // is stopped.
  recordings = createRecordings({
    pool: database.pool,
    streams: streamRepository,
    renditions: renditionRepository,
    catalogue: catalogueBatch,
    publish: publishService,
    exports: exportService,
    archives: archiveService,
    audit: auditLog,
    restartWindowMinutes: config.streamRestartWindowMinutes,
  });
  await recordings.boot();

  const consoleSettings = new ConsoleSettingsService(new ConsoleSettingsRepository(database.pool));

  apiServer = startApiServer(
    {
      database,
      authService,
      streamService,
      streamStateService,
      ladderService,
      publishService,
      ingestService,
      streamFinishService,
      stageService,
      catalogueBatch,
      catalogueMove,
      exportService,
      archiveService,
      importService: imports,
      importReceiving,
      recordings,
      fundingService,
      autoTopUp,
      fundingHistory,
      fundingRuns,
      notifications,
      consoleSettings,
      internalApiToken: config.internalApiToken,
      uploaderTokens: stageRepository,
      feed,
      viewerBaseUrl: config.viewerBaseUrl,
      version: config.version,
    },
    config.port,
    config.host,
  );
}

function stop() {
  setTimeout(() => process.exit(1), 1000).unref();
}

// gracefulShutdown catches every failure and exits with its status, so the signal need not await it.
process.on('SIGTERM', () => void gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => void gracefulShutdown('SIGINT'));

process.on('uncaughtException', (error) => {
  logger.error('Uncaught Exception:', error);
  stop();
});

process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled Rejection:', reason);
  const stack = getErrorStack(reason);
  if (stack) logger.error(stack);
  stop();
});

main().catch((err) => {
  logger.error('Fatal startup error:', err);
  const stack = getErrorStack(err);
  if (stack) logger.error(stack);
  stop();
});
