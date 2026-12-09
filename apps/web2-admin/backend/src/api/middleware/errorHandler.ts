import { ADMIN_ERROR_STREAM_NOT_FOUND, ADMIN_ERROR_UNAUTHENTICATED } from '@streaming-monorepo/contracts';
import {
  AUTO_TOPUP_JOBS_RUNNING_ERROR,
  AUTO_TOPUP_NOT_MARKABLE_ERROR,
  type FundingRunRefusedAnswer,
} from '@streaming-monorepo/web2-admin-common';
import {
  NOT_TEST_STREAM_ERROR,
  NOTIFICATION_CHANNEL_NOT_SAVED_ERROR,
  NOTIFICATION_TEST_TOO_SOON_ERROR,
  NOTIFICATIONS_UNAVAILABLE_ERROR,
  TEST_STREAM_ERROR,
  UPLOAD_STREAM_ERROR,
  type TestStreamRefusal,
  type UploadStreamRefusal,
} from '@streaming-monorepo/web2-admin-common';
import { NextFunction, Request, Response } from 'express';
import { ValidationError as YupValidationError } from 'yup';

import {
  AdminRequiredError,
  ArchiveNotFoundError,
  ArchiveRefusedError,
  AutoTopUpJobsRunningError,
  AutoTopUpNotMarkableError,
  CannotRemoveUserError,
  CatalogueMoveRefusedError,
  CatalogueStampUnavailableError,
  CrossSiteRequestError,
  ExportNotFoundError,
  ExportRefusedError,
  FeedOwnerMismatchError,
  FundingBulkNotFoundError,
  FundingBusyError,
  FundingManagerUnavailableError,
  FundingRefusedError,
  FundingRunNotFoundError,
  FundingRunRefusedError,
  ImportNotFoundError,
  ImportRefusedError,
  InvalidCredentialsError,
  InvalidStateError,
  InvalidStateTransitionError,
  InvalidUsernameError,
  MediaTypeLockedError,
  NoUsersError,
  NotTestStreamError,
  NotificationChannelNotSavedError,
  NotificationsUnavailableError,
  NotificationTestTooSoonError,
  PublishFailedError,
  RequestShapeError,
  StageLockedError,
  StageRequiredError,
  StageUnavailableError,
  StreamBusyError,
  StreamFinishedError,
  StreamLiveError,
  StreamLockedError,
  StreamNotFoundError,
  StreamNotStartedError,
  StreamPublishedError,
  TestStreamError,
  UploadStreamError,
  ThumbnailNotAnImageError,
  ThumbnailNotFoundError,
  TooManyAttemptsError,
  UnauthenticatedError,
  UnsupportedMediaTypeError,
  UserExistsError,
  UserNotFoundError,
  WeakPasswordError,
} from '../../domain/errors/index.js';
import { Logger } from '../../domain/Logger.js';
import { getErrorMessage, getErrorStack } from '../../utils/errorUtils.js';

const logger = Logger.getInstance();

/** body-parser rejections carry a `type` and a `status`; map the two we can hit. */
function bodyParserType(err: unknown): string | null {
  if (typeof err !== 'object' || err === null) return null;
  const type = (err as { type?: unknown }).type;
  return typeof type === 'string' ? type : null;
}

/**
 * Centralised error → HTTP mapping. Domain errors get specific status codes;
 * everything else becomes a 500 with the message logged but not echoed back.
 */
export function errorHandler(err: unknown, req: Request, res: Response, next: NextFunction): void {
  if (res.headersSent) {
    // Something already started writing — a streamed thumbnail, say. Nothing
    // useful can be said in the body now; hand it back so Express closes the
    // connection instead of throwing ERR_HTTP_HEADERS_SENT over the real error.
    next(err);
    return;
  }
  if (err instanceof YupValidationError) {
    res.status(400).json({ error: 'validation_error', errors: err.errors });
    return;
  }
  if (err instanceof RequestShapeError) {
    res.status(400).json({ error: 'validation_error', errors: err.problems });
    return;
  }
  if (err instanceof WeakPasswordError || err instanceof InvalidUsernameError) {
    // Same shape as a schema rejection: the reason is the only useful text, and
    // the console already renders `errors` from a 400.
    res.status(400).json({ error: 'validation_error', errors: [err.reason] });
    return;
  }
  if (err instanceof CrossSiteRequestError) {
    // Before the body is read, so this is the answer to a write from another
    // site whatever its body looked like.
    res.status(403).json({ error: 'cross_site_request', message: err.reason });
    return;
  }
  if (err instanceof AdminRequiredError) {
    res.status(403).json({ error: 'admin_required', message: err.message });
    return;
  }
  if (err instanceof UnauthenticatedError) {
    res.status(401).json({ error: ADMIN_ERROR_UNAUTHENTICATED });
    return;
  }
  if (err instanceof NoUsersError) {
    // 401 and not 404: nobody is signed in and nobody can be, which is what the
    // sign-in page needs to know to show the CLI command instead of a form.
    res.status(401).json({ error: 'no_users' });
    return;
  }
  if (err instanceof InvalidCredentialsError) {
    res.status(401).json({ error: 'invalid_credentials' });
    return;
  }
  if (err instanceof TooManyAttemptsError) {
    res.setHeader('Retry-After', String(err.retryAfterSeconds));
    res.status(429).json({
      error: 'too_many_attempts',
      retryAfterSeconds: err.retryAfterSeconds,
    });
    return;
  }
  if (err instanceof UserExistsError) {
    res.status(409).json({ error: 'user_exists', username: err.username });
    return;
  }
  if (err instanceof UserNotFoundError) {
    res.status(404).json({ error: 'user_not_found', id: err.userId });
    return;
  }
  if (err instanceof CannotRemoveUserError) {
    res.status(409).json({ error: 'cannot_remove_user', message: err.reason });
    return;
  }
  if (err instanceof StreamNotFoundError) {
    res.status(404).json({ error: ADMIN_ERROR_STREAM_NOT_FOUND, id: err.streamId });
    return;
  }
  if (err instanceof ThumbnailNotFoundError) {
    res.status(404).json({ error: 'thumbnail_not_found', id: err.streamId });
    return;
  }
  if (err instanceof StreamBusyError) {
    res.status(409).json({
      error: 'stream_busy',
      id: err.streamId,
      status: err.currentStatus,
    });
    return;
  }
  if (err instanceof StreamPublishedError) {
    res.status(409).json({
      error: 'stream_published',
      id: err.streamId,
      status: err.currentStatus,
    });
    return;
  }
  if (err instanceof StreamLiveError) {
    res.status(409).json({
      error: 'stream_live',
      id: err.streamId,
      message: err.message,
    });
    return;
  }
  // The two refusals of Finish (StreamFinishAnswer in web2-admin-common): the page shows each sentence as it is.
  if (err instanceof StreamNotStartedError) {
    res.status(409).json({ error: 'stream_not_started', id: err.streamId, message: err.message });
    return;
  }
  if (err instanceof StreamFinishedError) {
    res.status(409).json({ error: 'stream_finished', id: err.streamId, message: err.message });
    return;
  }
  if (err instanceof StreamLockedError) {
    res.status(409).json({
      error: 'stream_locked',
      id: err.streamId,
      field: err.field,
      message: err.message,
    });
    return;
  }
  if (err instanceof InvalidStateError) {
    res.status(409).json({
      error: 'invalid_state',
      id: err.streamId,
      status: err.currentStatus,
    });
    return;
  }
  if (err instanceof InvalidStateTransitionError) {
    res.status(409).json({
      error: 'invalid_state_transition',
      from: err.from,
      to: err.to,
    });
    return;
  }
  if (err instanceof FeedOwnerMismatchError) {
    res
      .status(409)
      .json({ error: 'feed_owner_mismatch', id: err.streamId, stageId: err.stageId, message: err.message });
    return;
  }
  if (err instanceof StageLockedError) {
    res.status(409).json({ error: 'stage_locked', id: err.streamId, reason: err.reason, message: err.message });
    return;
  }
  if (err instanceof StageUnavailableError) {
    // 409 for all three reasons, an unknown id included: the id is well formed, and whether a stage takes streams
    // is the admin's state, which the manager changes under the form.
    res
      .status(409)
      .json({ error: 'stage_unavailable', stageId: err.stageId, reason: err.reason, message: err.message });
    return;
  }
  if (err instanceof TestStreamError) {
    const body: TestStreamRefusal = {
      error: TEST_STREAM_ERROR,
      id: err.streamId,
      action: err.action,
      message: err.message,
    };
    res.status(409).json(body);
    return;
  }
  if (err instanceof UploadStreamError) {
    const body: UploadStreamRefusal = { error: UPLOAD_STREAM_ERROR, action: err.action, message: err.message };
    res.status(409).json(body);
    return;
  }
  if (err instanceof NotTestStreamError) {
    res.status(409).json({ error: NOT_TEST_STREAM_ERROR, id: err.streamId, message: err.message });
    return;
  }
  if (err instanceof StageRequiredError) {
    res.status(409).json({ error: 'stage_required', id: err.streamId, message: err.message });
    return;
  }
  if (err instanceof MediaTypeLockedError) {
    res.status(409).json({ error: 'media_type_locked', message: err.message });
    return;
  }
  if (err instanceof ThumbnailNotAnImageError) {
    res.status(415).json({ error: 'thumbnail_not_an_image', message: err.message });
    return;
  }
  if (err instanceof UnsupportedMediaTypeError) {
    res.status(415).json({ error: 'unsupported_media_type', message: err.message });
    return;
  }
  if (err instanceof CatalogueMoveRefusedError) {
    res.status(409).json({ error: 'catalogue_move_refused', problem: err.problem, message: err.message });
    return;
  }
  if (err instanceof ArchiveRefusedError) {
    res.status(409).json({ error: 'archive_refused', problem: err.problem, message: err.message });
    return;
  }
  if (err instanceof ArchiveNotFoundError) {
    res.status(404).json({ error: 'archive_not_found', id: err.archiveId });
    return;
  }
  if (err instanceof ExportRefusedError) {
    res.status(409).json({ error: 'export_refused', problem: err.problem, message: err.message });
    return;
  }
  if (err instanceof ExportNotFoundError) {
    res.status(404).json({ error: 'export_not_found', id: err.exportId });
    return;
  }
  if (err instanceof ImportRefusedError) {
    res.status(409).json({ error: 'import_refused', problem: err.problem, message: err.message });
    return;
  }
  if (err instanceof ImportNotFoundError) {
    res.status(404).json({ error: 'import_not_found', id: err.importId });
    return;
  }
  if (err instanceof CatalogueStampUnavailableError) {
    // 503: the admin cannot write the catalogue until the manager designates a usable batch, which is a state that
    // ends, not a request that was wrong. The uploader retries a 5xx, and a state report refused here must be retried.
    res.status(503).json({ error: 'catalogue_stamp_unavailable', problem: err.problem, message: err.message });
    return;
  }
  if (err instanceof FundingBusyError) {
    // Exactly this, as the Funding page's contract says: the console knows the one reason it has.
    res.status(409).json({ error: 'conflict' });
    return;
  }
  if (err instanceof AutoTopUpNotMarkableError) {
    res.status(409).json({ error: AUTO_TOPUP_NOT_MARKABLE_ERROR, message: err.message, problems: err.problems });
    return;
  }
  if (err instanceof AutoTopUpJobsRunningError) {
    res.status(409).json({ error: AUTO_TOPUP_JOBS_RUNNING_ERROR, message: err.message });
    return;
  }
  if (err instanceof FundingRefusedError) {
    res.status(409).json({ error: 'funding_refused', problem: err.problem, message: err.message });
    return;
  }
  // A funding run's refusal (FundingRunRefusedAnswer in web2-admin-common): `runId` names the run to open for `in_run`.
  if (err instanceof FundingRunRefusedError) {
    const answer: FundingRunRefusedAnswer = {
      error: 'funding_run_refused',
      problem: err.problem,
      message: err.message,
      ...(err.runId === null ? {} : { runId: err.runId }),
    };
    res.status(409).json(answer);
    return;
  }
  if (err instanceof FundingRunNotFoundError) {
    res.status(404).json({ error: 'funding_run_not_found', id: err.runId });
    return;
  }
  if (err instanceof FundingManagerUnavailableError) {
    res.status(502).json({ error: 'manager_unavailable', message: err.message });
    return;
  }
  if (err instanceof FundingBulkNotFoundError) {
    res.status(404).json({ error: 'bulk_not_found', bulkId: err.bulkId });
    return;
  }
  if (err instanceof PublishFailedError) {
    res.status(502).json({ error: 'publish_failed', id: err.streamId, message: err.reason });
    return;
  }
  // The Notifications page's refusals (notifications.ts in web2-admin-common): the page shows each sentence as it is.
  if (err instanceof NotificationsUnavailableError) {
    res.status(409).json({ error: NOTIFICATIONS_UNAVAILABLE_ERROR, message: err.message });
    return;
  }
  if (err instanceof NotificationChannelNotSavedError) {
    res.status(409).json({ error: NOTIFICATION_CHANNEL_NOT_SAVED_ERROR, kind: err.kind, message: err.message });
    return;
  }
  if (err instanceof NotificationTestTooSoonError) {
    res.setHeader('Retry-After', String(err.retryAfterSeconds));
    res.status(429).json({
      error: NOTIFICATION_TEST_TOO_SOON_ERROR,
      kind: err.kind,
      retryAfterSeconds: err.retryAfterSeconds,
      message: err.message,
    });
    return;
  }

  const parserType = bodyParserType(err);
  if (parserType === 'entity.too.large') {
    res.status(413).json({ error: 'payload_too_large' });
    return;
  }
  if (parserType === 'entity.parse.failed') {
    res.status(400).json({ error: 'validation_error', errors: ['body is not valid JSON'] });
    return;
  }

  logger.error(`[HTTP] ${req.method} ${req.originalUrl} unhandled:`, getErrorMessage(err));
  const stack = getErrorStack(err);
  if (stack) logger.error(stack);
  res.status(500).json({ error: 'internal_error' });
}
