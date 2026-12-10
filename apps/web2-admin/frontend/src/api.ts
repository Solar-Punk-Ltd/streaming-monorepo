import type {
  AddUserRequest,
  CatalogueMoveRequest,
  CatalogueMoveStatus,
  CatalogueStampResponse,
  CatalogueStampSummary,
  CatalogueWriteStatus,
  ChangePasswordRequest,
  IngestDetails,
  MeResponse,
  PublicConfig,
  PublishResult,
  StageListResponse,
  StageSummary,
  Stream,
  StreamFinishAnswer,
  StreamInput,
  StreamListResponse,
  User,
  UserListResponse,
  UserSummary,
  VersionInfo,
} from '@streaming-monorepo/web2-admin-common';
import {
  ARCHIVE_PATH,
  archiveActionPath,
  archiveConfirmPurchasePath,
  streamArchiveListingPath,
  streamArchivePath,
  type ArchiveActionRequest,
  type ArchiveBuyChoice,
  type ArchiveCurrentResponse,
  type ArchiveJobSummary,
  type ArchiveListingRequest,
  type ArchiveOptionsResponse,
  type ArchiveStartRequest,
} from '@streaming-monorepo/web2-admin-common';
import {
  BACKGROUND_READ_HEADER,
  BACKGROUND_READ_VALUE,
  EXPORT_PATH,
  exportActionPath,
  streamExportPath,
  VERSION_PATH,
  type ExportAction,
  type ExportActionRequest,
  type ExportCurrentResponse,
  type ExportOptionsResponse,
  type ExportStartRequest,
  type ExportSummary,
} from '@streaming-monorepo/web2-admin-common';
import {
  IMPORT_PATH,
  importActionPath,
  importFilePath,
  importPartSearch,
  streamImportPath,
  UPLOAD_STREAMS_PATH,
  type ImportActionRequest,
  type ImportCurrentResponse,
  type ImportOffsetAnswer,
  type ImportOptionsResponse,
  type ImportPartAnswer,
  type ImportStartRequest,
  type ImportSummary,
  type UploadStreamInput,
} from '@streaming-monorepo/web2-admin-common';
import {
  ARCHIVE_STAMP_PURCHASES_PATH,
  ARCHIVE_STAMPS_PATH,
  ARCHIVE_STREAMS_PATH,
  archiveStampPath,
  type ArchivedStream,
  type ArchiveStampPurchase,
  type ArchiveStampsResponse,
  type ArchiveStreamsResponse,
} from '@streaming-monorepo/web2-admin-common';

import {
  FUNDING_ADDED_BATCHES_ADMIN_PATH,
  FUNDING_ADDED_CHEQUEBOOKS_ADMIN_PATH,
  FUNDING_CHEQUEBOOK_OPERATIONS_ADMIN_PATH,
  FUNDING_PATH,
  FUNDING_PINS_PATH,
  FUNDING_STAMP_OPERATIONS_ADMIN_PATH,
  FUNDING_TRANSFERS_ADMIN_PATH,
  fundingAddedBatchAdminPath,
  fundingAddedChequebookAdminPath,
  fundingBulkPath,
  fundingChequebookBulkPath,
  fundingStampBulkPath,
  type FundingAddedBatchRequest,
  type FundingAddedChequebookRequest,
  type FundingAddedCommentRequest,
  type FundingBulkAnswer,
  type FundingChequebookBulkAnswer,
  type FundingChequebookItem,
  type FundingChequebookOperationsAnswer,
  type FundingChequebookOperationsRequest,
  type FundingPinsAnswer,
  type FundingPinsRequest,
  type FundingStampBulkAnswer,
  type FundingStampItem,
  type FundingStampOperationsAnswer,
  type FundingStampOperationsRequest,
  type FundingTransferItem,
  type FundingTransferItemRequest,
  type FundingTransfersAnswer,
  type FundingTransfersRequest,
  type FundingView,
  type StampOperationItemRequest,
} from '@streaming-monorepo/web2-admin-common';

import {
  FUNDING_BATCH_PURCHASES_ADMIN_PATH,
  fundingBatchPurchaseCheckAdminPath,
  fundingBatchPurchaseRestartAdminPath,
  fundingBatchPurchaseSkipAdminPath,
  LOST_RECORDINGS_REMOVAL_PATH,
  RECORDING_CHECK_PATH,
  type BatchPurchaseRequest,
  type BatchPurchaseRestartRequest,
  type BatchPurchaseSkipRequest,
  type BatchPurchasesResponse,
  type LostRecordingsRemovalRequest,
  type LostRecordingsRemovalResponse,
  type RecordingCheckResponse,
} from '@streaming-monorepo/web2-admin-common';

import {
  FUNDING_AUTO_TOPUP_MARKS_PATH,
  FUNDING_AUTO_TOPUP_PATH,
  FUNDING_AUTO_TOPUP_RUN_PATH,
  FUNDING_AUTO_TOPUP_SETTINGS_PATH,
  fundingAutoTopUpJobPath,
  type AutoTopUpJob,
  type AutoTopUpJobRequest,
  type AutoTopUpMarkItem,
  type AutoTopUpMarksRequest,
  type AutoTopUpSettings,
  type AutoTopUpSettingsRequest,
  type AutoTopUpView,
} from '@streaming-monorepo/web2-admin-common';

import {
  FUNDING_HISTORY_PATH,
  fundingHistorySearch,
  type FundingHistoryQuery,
  type FundingHistoryView,
} from '@streaming-monorepo/web2-admin-common';

import {
  FUNDING_RUNS_PATH,
  fundingRunActionsPath,
  fundingRunNeedsPath,
  fundingRunOperationPath,
  fundingRunPath,
  fundingRunSendPath,
  type FundingRun,
  type FundingRunActionRequest,
  type FundingRunNeedRequest,
  type FundingRunNeedsRequest,
  type FundingRunOperationRequest,
  type FundingRunRefusalProblem,
  type FundingRunRefusedAnswer,
  type FundingRunSendRequest,
  type FundingRunsResponse,
  type FundingRunStartRequest,
} from '@streaming-monorepo/web2-admin-common';

import {
  NOTIFICATION_TEST_TOO_SOON_ERROR,
  NOTIFICATIONS_PATH,
  notificationChannelEnabledPath,
  notificationChannelPath,
  notificationChannelTestPath,
  type NotificationChannelEnabledRequest,
  type NotificationChannelKind,
  type NotificationChannelSaveRequest,
  type NotificationChannelSettingsByKind,
  type NotificationsView,
  type NotificationTestResponse,
  TELEGRAM_CHATS_PATH,
  type TelegramChatsRequest,
  type TelegramChatsResponse,
} from '@streaming-monorepo/web2-admin-common';

import {
  TEST_STREAMS_PATH,
  testStreamViewerUrlPath,
  type TestStreamInput,
  type ViewerUrlInput,
} from '@streaming-monorepo/web2-admin-common';

import { SIGN_IN_MESSAGES, tooManyAttempts } from './authMessages';

import {
  apiFetch,
  extractApiError,
  failWith,
  getJson,
  send,
  sendBytes,
  sendDelete,
  sendEmpty,
  sendJson,
  sessionEnded,
  ApiError,
} from './http';

const API = '/api';

// --- auth -------------------------------------------------------------------

/** Why nobody is signed in, which is the whole of what the login page says. */
export type SignedOutReason = 'notSignedIn' | 'noUsers' | 'ended' | 'unreachable';

export type SessionProbe = { signedIn: true; user: User } | { signedIn: false; reason: SignedOutReason };

export type SignInResult = { ok: true; user: User } | { ok: false; message: string };

/** What to say when a 429 carries neither a body nor a Retry-After header. */
const LOCKOUT_FALLBACK_SECONDS = 60;

/**
 * How long the lockout has left. The body is the authority — it is the number
 * the API actually counted — and the `Retry-After` header is the fallback for
 * a 429 that came from nginx's own rate limit zone rather than from the API,
 * which answers no body at all.
 */
async function retryAfterOf(res: Response): Promise<number> {
  const header = Number(res.headers?.get('retry-after'));
  try {
    const body = (await res.json()) as { retryAfterSeconds?: number };
    if (body.retryAfterSeconds) return body.retryAfterSeconds;
  } catch {
    /* the header below is the fallback */
  }
  return Number.isFinite(header) && header > 0 ? header : LOCKOUT_FALLBACK_SECONDS;
}

/**
 * Who is signed in, asked once on boot.
 *
 * 401 is an answer here rather than a session ending, and its body separates
 * "nobody is signed in" from "no user has been created yet", which are two
 * very different things to tell whoever is looking at the screen.
 */
export async function probeSession(): Promise<SessionProbe> {
  try {
    const res = await apiFetch(`${API}/auth/session`, {}, { allowUnauthorized: true });

    if (res.ok) {
      return { signedIn: true, user: ((await res.json()) as MeResponse).user };
    }
    if (res.status === 401) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      return {
        signedIn: false,
        reason: body.error === 'no_users' ? 'noUsers' : 'notSignedIn',
      };
    }
    return { signedIn: false, reason: 'unreachable' };
  } catch {
    return { signedIn: false, reason: 'unreachable' };
  }
}

/**
 * Logging in. Answers rather than throws, because every way it can fail is
 * something the form has to print above the password field.
 */
export async function signIn(username: string, password: string): Promise<SignInResult> {
  let res: Response;
  try {
    res = await apiFetch(
      `${API}/auth/login`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password }),
      },
      { allowUnauthorized: true },
    );
  } catch {
    return { ok: false, message: SIGN_IN_MESSAGES.unreachable };
  }

  if (res.ok) {
    try {
      return { ok: true, user: ((await res.json()) as MeResponse).user };
    } catch {
      return { ok: false, message: SIGN_IN_MESSAGES.unreachable };
    }
  }
  if (res.status === 429) {
    return { ok: false, message: tooManyAttempts(await retryAfterOf(res)) };
  }
  if (res.status === 401) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    return {
      ok: false,
      message: body.error === 'no_users' ? SIGN_IN_MESSAGES.noUsers : SIGN_IN_MESSAGES.wrongPair,
    };
  }
  return {
    ok: false,
    message: await extractApiError(res, SIGN_IN_MESSAGES.unreachable),
  };
}

/**
 * Whether the session is still alive, asked again when the operator comes back
 * to the tab. Behind the gate on purpose: a 401 here is a session that ended,
 * so it goes through the fetch wrapper's sign-out like any other.
 */
export async function checkSession(): Promise<User> {
  const body = await getJson<MeResponse>(`${API}/auth/me`);
  return body.user;
}

export function logout(): Promise<void> {
  return sendEmpty(`${API}/auth/logout`);
}

/**
 * A 401 here usually means the current password was wrong, not that the
 * session has gone, so it is answered rather than turned into a sign-out. The
 * exception is a 401 whose body says `unauthenticated`: the session itself
 * ended, and the console signs out as it would for any other request.
 *
 * Answers the updated user when the API returns one, so the console can show
 * the new `passwordChangedAt` without another round trip.
 */
export async function changePassword(body: ChangePasswordRequest): Promise<User | null> {
  const res = await apiFetch(
    `${API}/auth/password`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
    { allowUnauthorized: true },
  );

  if (res.status === 401) {
    const answer = (await res.json().catch(() => ({}))) as { error?: string };
    if (answer.error === 'unauthenticated') sessionEnded();
    throw new ApiError('That is not your current password.', 'invalid_credentials', 401);
  }
  if (!res.ok) await failWith(res, 'Could not change the password.');

  const answer = (await res.json().catch(() => null)) as MeResponse | null;
  return answer?.user ?? null;
}

export async function fetchUsers(): Promise<UserSummary[]> {
  const body = await getJson<UserListResponse>(`${API}/auth/users`);
  return body.users;
}

export function addUser(body: AddUserRequest): Promise<void> {
  return send('POST', `${API}/auth/users`, body);
}

export function removeUser(id: string): Promise<void> {
  return send('DELETE', `${API}/auth/users/${encodeURIComponent(id)}`);
}

export function revokeSessions(id: string): Promise<void> {
  return send('POST', `${API}/auth/users/${encodeURIComponent(id)}/revoke`, {});
}

// --- streams ----------------------------------------------------------------

export async function fetchStreams(): Promise<Stream[]> {
  const body = await getJson<StreamListResponse>(`${API}/streams`);
  return body.streams;
}

export function fetchStream(id: string): Promise<Stream> {
  return getJson<Stream>(`${API}/streams/${encodeURIComponent(id)}`);
}

export function createStream(input: StreamInput): Promise<Stream> {
  return sendJson<Stream>('POST', `${API}/streams`, input);
}

export function updateStream(id: string, input: StreamInput): Promise<Stream> {
  return sendJson<Stream>('PUT', `${API}/streams/${encodeURIComponent(id)}`, input);
}

export async function deleteStream(id: string): Promise<void> {
  await sendDelete(`${API}/streams/${encodeURIComponent(id)}`);
}

// --- test streams -----------------------------------------------------------

/** Creates a test stream from a title, a media type and a stage, answered with the stream. */
export function createTestStream(input: TestStreamInput): Promise<Stream> {
  return sendJson<Stream>('POST', TEST_STREAMS_PATH, input);
}

/** Sets, changes or, with null, clears a test stream's viewer address, answered with the stream as stored. */
export function setTestStreamViewerUrl(id: string, url: string | null): Promise<Stream> {
  const body: ViewerUrlInput = { url };
  return sendJson<Stream>('PUT', testStreamViewerUrlPath(encodeURIComponent(id)), body);
}

// --- thumbnail --------------------------------------------------------------

export function uploadThumbnail(id: string, file: File): Promise<Stream> {
  return sendBytes<Stream>(
    `${API}/streams/${encodeURIComponent(id)}/thumbnail`,
    file,
    file.type || 'application/octet-stream',
    { fallback: 'The thumbnail is larger than the 5MB limit.' },
  );
}

export async function deleteThumbnail(id: string): Promise<Stream | null> {
  return sendDelete<Stream>(`${API}/streams/${encodeURIComponent(id)}/thumbnail`);
}

/**
 * `updatedAt` busts the browser cache: the URL is stable per stream, so
 * without it a replaced image keeps showing the old bytes.
 */
export function thumbnailUrl(stream: Stream): string {
  return `${API}/streams/${encodeURIComponent(stream.id)}/thumbnail?v=${encodeURIComponent(stream.updatedAt)}`;
}

// --- publish ----------------------------------------------------------------

export function publishStream(id: string): Promise<PublishResult> {
  return sendJson<PublishResult>('POST', `${API}/streams/${encodeURIComponent(id)}/publish`);
}

export function unpublishStream(id: string): Promise<PublishResult> {
  return sendJson<PublishResult>('POST', `${API}/streams/${encodeURIComponent(id)}/unpublish`);
}

// --- ingest -----------------------------------------------------------------

export function fetchIngest(id: string): Promise<IngestDetails> {
  return getJson<IngestDetails>(`${API}/streams/${encodeURIComponent(id)}/ingest`);
}

export function rotateIngestKey(id: string): Promise<IngestDetails> {
  return sendJson<IngestDetails>('POST', `${API}/streams/${encodeURIComponent(id)}/ingest/rotate-key`);
}

/**
 * Finalize: changes the key of an ended stream for good, and answers the stream with its new
 * OBS details. The API refuses a live stream, as `stream_live`.
 */
export function finishStream(id: string): Promise<StreamFinishAnswer> {
  return sendJson<StreamFinishAnswer>('POST', `${API}/streams/${encodeURIComponent(id)}/finish`);
}

// --- stages -----------------------------------------------------------------

export async function fetchStages(): Promise<StageSummary[]> {
  const body = await getJson<StageListResponse>(`${API}/stages`);
  return body.stages;
}

/**
 * The catalogue batch and the move of its history, as the Stages page shows them. An answer without the move (an
 * admin older than it) reads as no move to show.
 */
export async function fetchCatalogueState(): Promise<{
  stamp: CatalogueStampSummary | null;
  move: CatalogueMoveStatus | null;
}> {
  const body = await getJson<Partial<CatalogueStampResponse>>(`${API}/catalogue-stamp`);
  return { stamp: body.catalogueStamp ?? null, move: body.catalogueMove ?? null };
}

/** Starts the move of the catalogue's history to the batch the page named, or retries a failed one. */
export function startCatalogueMove(targetBatchId: string): Promise<CatalogueMoveStatus> {
  const body: CatalogueMoveRequest = { targetBatchId };
  return sendJson<CatalogueMoveStatus>('POST', `${API}/catalogue-stamp/move`, body);
}

/** What the next catalogue write does: the batch it goes through, why it is refused, and a move that is waiting. */
export async function fetchCatalogueWrite(): Promise<CatalogueWriteStatus> {
  const body = await getJson<CatalogueStampResponse>(`${API}/catalogue-stamp`);
  return body.catalogueWrite;
}

// --- funding ----------------------------------------------------------------

/** The brand wallet and every stage's nodes with their balances and address checks, as the Funding page shows them. */
export function fetchFunding(): Promise<FundingView> {
  return getJson<FundingView>(FUNDING_PATH);
}

/**
 * A funding write that carries the operator's own password. As with the password change, a 401 here is a wrong
 * password and not a session that ended, unless the API says the session ended, and a 429 is the login limiter's
 * lockout.
 */
async function sendWithPassword<T>(
  path: string,
  body: unknown,
  fallback: string,
  method: 'POST' | 'PUT' | 'DELETE' = 'POST',
): Promise<T> {
  const res = await apiFetch(
    path,
    { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
    { allowUnauthorized: true },
  );
  if (res.status === 401) {
    const answer = (await res.json().catch(() => ({}))) as { error?: string };
    if (answer.error === 'unauthenticated') sessionEnded();
    throw new ApiError('That is not your password.', 'invalid_credentials', 401);
  }
  if (res.status === 429) throw new ApiError(tooManyAttempts(await retryAfterOf(res)), 'too_many_attempts', 429);
  if (!res.ok) await failWith(res, fallback);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

/** Adds a batch the brand wallet tops up by contract; the manager checks it on the chain first. */
export function addFundingBatch(
  password: string,
  batchId: string,
  label: string,
  comment: string | null,
): Promise<unknown> {
  const body: FundingAddedBatchRequest = { password, batchId, label, comment };
  return sendWithPassword(FUNDING_ADDED_BATCHES_ADMIN_PATH, body, 'The batch could not be added.');
}

/** Adds a chequebook the brand wallet deposits into by contract; the manager checks it on the chain first. */
export function addFundingChequebook(
  password: string,
  address: string,
  label: string,
  comment: string | null,
): Promise<unknown> {
  const body: FundingAddedChequebookRequest = { password, address, label, comment };
  return sendWithPassword(FUNDING_ADDED_CHEQUEBOOKS_ADMIN_PATH, body, 'The chequebook could not be added.');
}

/** Sets the comment of an added batch or chequebook, or clears it with null. It asks for no password. */
export function setFundingAddedComment(
  kind: 'batch' | 'chequebook',
  id: string,
  comment: string | null,
): Promise<unknown> {
  const path = kind === 'batch' ? fundingAddedBatchAdminPath(id) : fundingAddedChequebookAdminPath(id);
  const body: FundingAddedCommentRequest = { comment };
  return sendJson('PATCH', path, body, { fallback: 'The comment could not be saved.' });
}

/** Takes an added batch or chequebook off the list. Nothing changes on the chain. */
export function removeFundingAdded(password: string, kind: 'batch' | 'chequebook', id: string): Promise<void> {
  const path = kind === 'batch' ? fundingAddedBatchAdminPath(id) : fundingAddedChequebookAdminPath(id);
  return sendWithPassword<void>(path, { password }, `The ${kind} could not be removed.`, 'DELETE');
}

/** Confirms the wallet addresses the manager reports for these nodes now, the only ones a transfer may go to. */
export function confirmFundingPins(password: string, nodeIds: string[]): Promise<FundingPinsAnswer> {
  const body: FundingPinsRequest = { password, nodeIds };
  return sendWithPassword(FUNDING_PINS_PATH, body, 'The addresses could not be confirmed.');
}

/** Sends these amounts from the brand wallet, one transfer each, and answers the bulk they went out under. */
export function sendFundingTransfers(
  password: string,
  items: FundingTransferItemRequest[],
): Promise<FundingTransfersAnswer> {
  const body: FundingTransfersRequest = { password, items };
  return sendWithPassword<FundingTransfersAnswer>(
    FUNDING_TRANSFERS_ADMIN_PATH,
    body,
    'The transfers could not be sent.',
  ).catch((e: unknown) => {
    if (e instanceof ApiError && e.code === 'conflict') throw new ApiError(EARLIER_SEND_SETTLING, e.code, e.status);
    throw e;
  });
}

/** What a send says when the API refuses it, 409 `conflict`, because an earlier one has not settled yet. */
export const EARLIER_SEND_SETTLING = 'An earlier send is still settling; check it again or wait.';

/** Where each transfer of a bulk stands, as the admin last heard from the manager. */
export async function fetchFundingTransfers(bulkId: string): Promise<FundingTransferItem[]> {
  return (await getJson<FundingBulkAnswer>(fundingBulkPath(bulkId))).items;
}

/**
 * Tops up or dilutes these batches, each paid for from its own node's wallet, and answers the stamp bulk they went out
 * under. No password: a stamp operation moves nothing out of the brand wallet, so the page asks in a confirm dialog.
 */
export function sendFundingStampOperations(items: StampOperationItemRequest[]): Promise<FundingStampOperationsAnswer> {
  const body: FundingStampOperationsRequest = { items };
  return sendJson<FundingStampOperationsAnswer>('POST', FUNDING_STAMP_OPERATIONS_ADMIN_PATH, body, {
    fallback: 'The stamp operations could not be sent.',
  }).catch((e: unknown) => {
    if (e instanceof ApiError && e.code === 'conflict') {
      throw new ApiError(EARLIER_STAMP_OPERATIONS_SETTLING, e.code, e.status);
    }
    throw e;
  });
}

/** What a stamp bulk says when the API refuses it, 409 `conflict`, because an earlier one has not settled yet. */
export const EARLIER_STAMP_OPERATIONS_SETTLING =
  'Earlier stamp operations are still settling; check them again or wait.';

/** Where each operation of a stamp bulk stands, as the admin last heard from the manager. */
export async function fetchFundingStampOperations(bulkId: string): Promise<FundingStampItem[]> {
  return (await getJson<FundingStampBulkAnswer>(fundingStampBulkPath(bulkId))).items;
}

/**
 * Brings these chequebooks to the target, each with a deposit from its own node's wallet or a withdrawal into it, and
 * answers the chequebook bulk they went out under, with the moves as the API journalled them. Each item names the
 * available balance the page showed, from which, and the balance it reads when the request comes in, the API works the
 * move out again, never more than the page showed. No password: nothing leaves the brand wallet, so the page asks in a
 * confirm dialog.
 */
export function sendFundingChequebookOperations(
  request: FundingChequebookOperationsRequest,
): Promise<FundingChequebookOperationsAnswer> {
  return sendJson<FundingChequebookOperationsAnswer>('POST', FUNDING_CHEQUEBOOK_OPERATIONS_ADMIN_PATH, request, {
    fallback: 'The chequebook operations could not be sent.',
  }).catch((e: unknown) => {
    if (e instanceof ApiError && e.code === 'conflict') {
      throw new ApiError(EARLIER_CHEQUEBOOK_OPERATIONS_SETTLING, e.code, e.status);
    }
    throw e;
  });
}

/** What a chequebook bulk says when the API refuses it, 409 `conflict`, because an earlier one has not settled yet. */
export const EARLIER_CHEQUEBOOK_OPERATIONS_SETTLING =
  'Earlier chequebook operations are still settling; check them again or wait.';

/** Where each operation of a chequebook bulk stands, as the admin last heard from the manager. */
export async function fetchFundingChequebookOperations(bulkId: string): Promise<FundingChequebookItem[]> {
  return (await getJson<FundingChequebookBulkAnswer>(fundingChequebookBulkPath(bulkId))).items;
}

// --- stamp auto top-up -------------------------------------------------------

/**
 * The Auto top-up tab's view: the numbers, the jobs, how each notification channel stands, the marked stamps and the
 * warnings.
 */
export function fetchAutoTopUp(): Promise<AutoTopUpView> {
  return getJson<AutoTopUpView>(FUNDING_AUTO_TOPUP_PATH);
}

/**
 * Saves the numbers behind the operator's password, since they bound what the wallet job sends from the brand wallet
 * with none. A 401 is a wrong password, as for a send.
 */
export function saveAutoTopUpSettings(password: string, settings: AutoTopUpSettings): Promise<AutoTopUpView> {
  const body: AutoTopUpSettingsRequest = { password, settings };
  return sendWithPassword<AutoTopUpView>(
    FUNDING_AUTO_TOPUP_SETTINGS_PATH,
    body,
    'The auto top-up numbers could not be saved.',
    'PUT',
  );
}

/**
 * Marks these stamps for auto top-up, or takes the mark off them. A 409 `not_markable` carries the API's sentence, and
 * nothing is marked.
 */
export function setAutoTopUpMarks(marked: boolean, items: AutoTopUpMarkItem[]): Promise<AutoTopUpView> {
  const body: AutoTopUpMarksRequest = { marked, items };
  return sendJson<AutoTopUpView>('PUT', FUNDING_AUTO_TOPUP_MARKS_PATH, body, {
    fallback: 'The auto top-up marks could not be saved.',
  });
}

/** Pauses one of the three jobs, or lets it run again. */
export function setAutoTopUpJob(job: AutoTopUpJob, paused: boolean): Promise<AutoTopUpView> {
  const body: AutoTopUpJobRequest = { paused };
  return sendJson<AutoTopUpView>('PUT', fundingAutoTopUpJobPath(job), body, {
    fallback: 'The job could not be paused or resumed.',
  });
}

/**
 * Run jobs now: the jobs that are not paused run at once, as the next tick would run them, and the view answered shows
 * their runs. A 409 `jobs_running` carries the API's sentence: another backend is running them.
 */
export function runAutoTopUpJobs(): Promise<AutoTopUpView> {
  return sendJson<AutoTopUpView>('POST', FUNDING_AUTO_TOPUP_RUN_PATH, undefined, {
    fallback: 'The jobs could not be run.',
  });
}

// --- funding history ---------------------------------------------------------

/**
 * One page of the History tab: the lines the filters and the order pick, and with `cursor` the page after the one
 * whose `nextCursor` it is. The query string is the contract's own `fundingHistorySearch`.
 */
export function fetchFundingHistory(query: FundingHistoryQuery = {}): Promise<FundingHistoryView> {
  return getJson<FundingHistoryView>(`${FUNDING_HISTORY_PATH}${fundingHistorySearch(query)}`);
}

// --- funding runs ------------------------------------------------------------

/**
 * A run that could not start, or a step it could not take now: the API's 409 `funding_run_refused`, its sentence as the
 * message. `problem` says why, and with `in_run` `runId` names the open run that holds what the start named.
 */
export class FundingRunRefusal extends ApiError {
  constructor(
    message: string,
    public readonly problem: FundingRunRefusalProblem,
    public readonly runId: string | null,
  ) {
    super(message, 'funding_run_refused', 409);
    this.name = 'FundingRunRefusal';
  }
}

/** What a step on a run says when the run is no longer on the server: another user cancelled or dismissed it. */
export const FUNDING_RUN_GONE = 'This funding run is no longer on the server. The list shows what is there now.';

function isRunRefusal(body: unknown): body is FundingRunRefusedAnswer {
  if (typeof body !== 'object' || body === null) return false;
  const answer = body as Partial<FundingRunRefusedAnswer>;
  return (
    answer.error === 'funding_run_refused' && typeof answer.message === 'string' && typeof answer.problem === 'string'
  );
}

/** A refusal of a run whose run is gone, in the console's sentence; any other error as it came. */
function runGone(error: unknown): never {
  if (error instanceof ApiError && error.code === 'funding_run_not_found') {
    throw new ApiError(FUNDING_RUN_GONE, error.code, error.status);
  }
  throw error;
}

/**
 * Throws what a run's route answered when it did not answer OK: a {@link FundingRunRefusal} for its own refusal, and
 * otherwise the refusal as every route's is shown, such as the operation's own service refusing the operation.
 */
async function runFailure(res: Response, fallback: string): Promise<never> {
  const body: unknown = await res.json().catch(() => null);
  if (isRunRefusal(body)) throw new FundingRunRefusal(body.message, body.problem, body.runId ?? null);
  // The body is read, so the refusal goes on as an answer that holds it, which is read as any other.
  const answered = {
    status: res.status,
    json: async () => {
      if (body === null) throw new Error('no body');
      return body;
    },
  } as unknown as Response;
  return failWith(answered, fallback).catch(runGone);
}

/** A run's route: the run, or the runs, it answers. */
async function runRoute<T>(path: string, body: unknown, fallback: string): Promise<T> {
  const res = await apiFetch(
    path,
    body === undefined
      ? { method: 'GET' }
      : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
  );
  if (!res.ok) await runFailure(res, fallback);
  return (await res.json()) as T;
}

/**
 * The funding runs on the server, which every signed-in user sees: the open ones, then the finished ones nobody
 * dismissed. A `background` look, the header's timer, says so in a header, as the export's widget does.
 */
export function fetchFundingRuns(options: { background?: boolean } = {}): Promise<FundingRunsResponse> {
  const headers = options.background ? { [BACKGROUND_READ_HEADER]: BACKGROUND_READ_VALUE } : undefined;
  return getJson<FundingRunsResponse>(FUNDING_RUNS_PATH, headers);
}

/** One run, as it stands now. */
export function fetchFundingRun(runId: string): Promise<FundingRun> {
  return runRoute<FundingRun>(fundingRunPath(runId), undefined, 'The funding run could not be read.');
}

/**
 * Starts a run with what was chosen, its title and what each node needs. A {@link FundingRunRefusal} says why it did
 * not start: `limit` while five runs are open, `in_run` with the open run that holds what it names.
 */
export function startFundingRun(request: FundingRunStartRequest): Promise<FundingRun> {
  return runRoute<FundingRun>(FUNDING_RUNS_PATH, request, 'The funding run could not be started.');
}

/** What the run's nodes need now, in place of what it held, once its Run step found a node short again. */
export function fixFundingRunNeeds(runId: string, needs: readonly FundingRunNeedRequest[]): Promise<FundingRun> {
  const body: FundingRunNeedsRequest = { needs: [...needs] };
  return runRoute<FundingRun>(fundingRunNeedsPath(runId), body, 'The needs could not be fixed.');
}

/**
 * Sends what the run's nodes still lack from the brand wallet, behind the acting user's own password: as for the
 * Balance tab's send, a 401 is a wrong password and a 429 the lockout.
 */
export function sendFundingRun(runId: string, password: string): Promise<FundingRun> {
  const body: FundingRunSendRequest = { password };
  return sendWithPassword<FundingRun>(fundingRunSendPath(runId), body, 'The send could not be made.').catch(runGone);
}

/** Asks for the run's operation, as its confirm step built it. A refusal of the operation's own service says why. */
export function askFundingRunOperation(runId: string, operation: FundingRunOperationRequest): Promise<FundingRun> {
  return runRoute<FundingRun>(fundingRunOperationPath(runId), operation, 'The operation could not be asked for.');
}

/** Cancels, ends or dismisses a run; the answer is the runs as they stand then. */
export function actOnFundingRun(
  runId: string,
  action: FundingRunActionRequest['action'],
): Promise<FundingRunsResponse> {
  const body: FundingRunActionRequest = { action };
  return runRoute<FundingRunsResponse>(fundingRunActionsPath(runId), body, 'The funding run could not be changed.');
}

// --- notifications ----------------------------------------------------------

/** The Notifications page's view: whether a channel can be saved, and every channel, saved or not. */
export function fetchNotifications(): Promise<NotificationsView> {
  return getJson<NotificationsView>(NOTIFICATIONS_PATH);
}

/**
 * Saves a channel's settings and its secret behind the operator's password, since a changed channel changes where the
 * alerts go. `secret` null keeps the stored one. A 401 is a wrong password, as for a send.
 */
export function saveNotificationChannel<K extends NotificationChannelKind>(
  kind: K,
  password: string,
  settings: NotificationChannelSettingsByKind[K],
  secret: string | null,
): Promise<NotificationsView> {
  const body: NotificationChannelSaveRequest<K> = { password, settings, secret };
  return sendWithPassword<NotificationsView>(
    notificationChannelPath(kind),
    body,
    'The channel could not be saved.',
    'PUT',
  );
}

/** Switches a saved channel on or off. No password, as pausing a job. */
export function setNotificationChannelEnabled(
  kind: NotificationChannelKind,
  enabled: boolean,
): Promise<NotificationsView> {
  const body: NotificationChannelEnabledRequest = { enabled };
  return sendJson<NotificationsView>('PUT', notificationChannelEnabledPath(kind), body, {
    fallback: 'The channel could not be switched.',
  });
}

/** Removes a channel with its secret. No password. */
export async function removeNotificationChannel(kind: NotificationChannelKind): Promise<NotificationsView> {
  const view = await sendDelete<NotificationsView>(notificationChannelPath(kind));
  if (view === null) throw new ApiError('The channel was removed, but the page could not be read.', null, 204);
  return view;
}

/** The sentence for a test refused as too soon: how long is left until the next may go. */
export function testTooSoonMessage(seconds: number): string {
  const wait = seconds === 1 ? '1 second' : `${seconds} seconds`;
  return `A test notice went out on this channel less than a minute ago. Send another in ${wait}.`;
}

/**
 * Sends a test notice on a saved channel and answers what became of it. A 429 `test_too_soon` says how long is left,
 * from its `retryAfterSeconds`.
 */
export async function sendNotificationTest(kind: NotificationChannelKind): Promise<NotificationTestResponse> {
  const res = await apiFetch(notificationChannelTestPath(kind), { method: 'POST' });
  if (res.status === 429) {
    const seconds = await retryAfterOf(res);
    throw new ApiError(testTooSoonMessage(seconds), NOTIFICATION_TEST_TOO_SOON_ERROR, 429);
  }
  if (!res.ok) await failWith(res, 'The test notice could not be sent.');
  return (await res.json()) as NotificationTestResponse;
}

/**
 * Find chat id: the chats that wrote to the Telegram bot within the last day, read with the token as typed, or with
 * the saved channel's when `secret` is null. Why Telegram could not be asked is the answer's `error`. No password.
 */
export function findTelegramChats(secret: string | null): Promise<TelegramChatsResponse> {
  const body: TelegramChatsRequest = { secret };
  return sendJson<TelegramChatsResponse>('POST', TELEGRAM_CHATS_PATH, body, {
    fallback: "The bot's chats could not be read.",
  });
}

// --- public config ----------------------------------------------------------

export function fetchPublicConfig(): Promise<PublicConfig> {
  return getJson<PublicConfig>(`${API}/config`);
}

// --- version ----------------------------------------------------------------

/** The build the API runs, as its deploy built it in. Behind the session, so a 401 here signs out like any other. */
export function fetchVersion(): Promise<VersionInfo> {
  return getJson<VersionInfo>(VERSION_PATH);
}

// --- archiving a recording ------------------------------------------------------

/** What the archive panel and the stream's archive card offer for one stream: its qualities, the stamps, the switch. */
export function fetchArchiveOptions(streamId: string): Promise<ArchiveOptionsResponse> {
  return getJson<ArchiveOptionsResponse>(streamArchivePath(streamId));
}

/** Starts archiving the chosen qualities of the stream's recording; the answer is the archive as it starts. */
export async function startArchive(streamId: string, request: ArchiveStartRequest): Promise<ArchiveJobSummary | null> {
  return (await sendJson<ArchiveCurrentResponse>('POST', streamArchivePath(streamId), request)).archive;
}

/**
 * The archive on the server, which every signed-in user sees, or null. A `background` look, the widget's timer, says
 * so in a header, and the gate leaves the session's idle clock alone for it.
 */
export async function fetchCurrentArchive(options: { background?: boolean } = {}): Promise<ArchiveJobSummary | null> {
  const headers = options.background ? { [BACKGROUND_READ_HEADER]: BACKGROUND_READ_VALUE } : undefined;
  return (await getJson<ArchiveCurrentResponse>(ARCHIVE_PATH, headers)).archive;
}

/** Pause, resume, wait, another stamp, a new stamp, cancel, or close the widget; null once the archive is gone. */
export async function actOnArchive(jobId: string, request: ArchiveActionRequest): Promise<ArchiveJobSummary | null> {
  return (await sendJson<ArchiveCurrentResponse>('POST', archiveActionPath(jobId), request)).archive;
}

/** Confirms the new stamp the archive `jobId` waits to buy, at the cost the buy dialog showed. */
export async function confirmArchivePurchase(
  jobId: string,
  choice: ArchiveBuyChoice,
): Promise<ArchiveJobSummary | null> {
  return (await sendJson<ArchiveCurrentResponse>('POST', archiveConfirmPurchasePath(jobId), choice)).archive;
}

/** The "List only archived qualities" switch of one stream; the answer is the stream's archive as it now stands. */
export function setArchiveListing(streamId: string, archivedOnly: boolean): Promise<ArchiveOptionsResponse> {
  const body: ArchiveListingRequest = { archivedOnly };
  return sendJson<ArchiveOptionsResponse>('PUT', streamArchiveListingPath(streamId), body);
}

// --- exporting a recording -------------------------------------------------------

/** What the Download panel offers for one stream: its qualities with estimated sizes, and why none can start now. */
export function fetchExportOptions(streamId: string): Promise<ExportOptionsResponse> {
  return getJson<ExportOptionsResponse>(streamExportPath(streamId));
}

/** Starts exporting one quality of the stream's recording; the answer is the export as it starts. */
export function startExport(streamId: string, rendition: string): Promise<ExportSummary> {
  const body: ExportStartRequest = { rendition };
  return sendJson<ExportSummary>('POST', streamExportPath(streamId), body);
}

/**
 * The export on the server, which every signed-in user sees, or null. A `background` look, the widget's timer, says
 * so in a header, and the gate leaves the session's idle clock alone for it.
 */
export async function fetchCurrentExport(options: { background?: boolean } = {}): Promise<ExportSummary | null> {
  const headers = options.background ? { [BACKGROUND_READ_HEADER]: BACKGROUND_READ_VALUE } : undefined;
  return (await getJson<ExportCurrentResponse>(EXPORT_PATH, headers)).export;
}

/** Pause, resume, wait, save what was read, cancel, or close the widget; null once the export is gone. */
export async function actOnExport(exportId: string, action: ExportAction): Promise<ExportSummary | null> {
  const body: ExportActionRequest = { action };
  return (await sendJson<ExportCurrentResponse>('POST', exportActionPath(exportId), body)).export;
}

// --- uploading a video into a stream ---------------------------------------------

/** Creates an upload stream: a draft with the upload mark and no stage, which takes one import. */
export function createUploadStream(input: UploadStreamInput): Promise<Stream> {
  return sendJson<Stream>('POST', UPLOAD_STREAMS_PATH, input);
}

/**
 * The import on the server, which every signed-in user sees, or null. A `background` look, the widget's timer, says
 * so in a header, and the gate leaves the session's idle clock alone for it.
 */
export async function fetchCurrentImport(options: { background?: boolean } = {}): Promise<ImportSummary | null> {
  const headers = options.background ? { [BACKGROUND_READ_HEADER]: BACKGROUND_READ_VALUE } : undefined;
  return (await getJson<ImportCurrentResponse>(IMPORT_PATH, headers)).import;
}

/** What the upload panel needs for one stream: the qualities, the largest file, and why none can start now. */
export function fetchImportOptions(streamId: string): Promise<ImportOptionsResponse> {
  return getJson<ImportOptionsResponse>(streamImportPath(streamId));
}

/** Starts an import of this file into the stream; the answer is the import, receiving, with nothing received. */
export function startImport(streamId: string, start: ImportStartRequest): Promise<ImportSummary> {
  return sendJson<ImportSummary>('POST', streamImportPath(streamId), start);
}

/** Pause, resume, another file, another stamp, cancel, or close the widget; null once the import is gone. */
export async function actOnImport(importId: string, request: ImportActionRequest): Promise<ImportSummary | null> {
  return (await sendJson<ImportCurrentResponse>('POST', importActionPath(importId), request)).import;
}

/** The server holds another amount of the file than the part assumed: go on from `bytesReceived`. */
export class ImportOffsetError extends Error {
  constructor(public readonly bytesReceived: number) {
    super(`The server holds ${bytesReceived} bytes of the file.`);
    this.name = 'ImportOffsetError';
  }
}

/**
 * Sends one part of the file at `offset`, and answers how much of the file the server holds now. A part the server
 * refuses for its offset throws {@link ImportOffsetError} with where the server's copy ends. Not a background read:
 * a file being sent is the operator's own work, so it keeps their session awake.
 */
export async function sendImportPart(
  importId: string,
  offset: number,
  part: Blob,
  signal?: AbortSignal,
): Promise<number> {
  const res = await apiFetch(`${importFilePath(importId)}${importPartSearch(offset)}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/octet-stream' },
    body: part,
    signal,
  });
  if (res.status === 409) {
    let answer: Partial<ImportOffsetAnswer> | null = null;
    try {
      answer = (await res.json()) as Partial<ImportOffsetAnswer>;
    } catch {
      answer = null;
    }
    if (answer?.error === 'import_offset' && typeof answer.bytesReceived === 'number') {
      throw new ImportOffsetError(answer.bytesReceived);
    }
    throw new ApiError(
      (answer as { message?: string } | null)?.message ?? 'The server did not take that part of the file.',
      answer?.error ?? null,
      409,
    );
  }
  if (!res.ok) await failWith(res, 'The server did not take that part of the file.');
  return ((await res.json()) as ImportPartAnswer).bytesReceived;
}

// --- archive stamps and the Archive page ----------------------------------------

/**
 * The archive stamps with their room, the purchases still running and what a purchase needs: the Stamps tab's group.
 * A `background` look, the tab's timer while a purchase runs, says so in a header, as the export's widget does.
 */
export function fetchArchiveStamps(options: { background?: boolean } = {}): Promise<ArchiveStampsResponse> {
  const headers = options.background ? { [BACKGROUND_READ_HEADER]: BACKGROUND_READ_VALUE } : undefined;
  return getJson<ArchiveStampsResponse>(ARCHIVE_STAMPS_PATH, headers);
}

/** Starts buying an archive stamp on the catalogue node, from the Stamps tab; the answer is the purchase as it starts. */
export function buyArchiveStamp(choice: ArchiveBuyChoice): Promise<ArchiveStampPurchase> {
  return sendJson<ArchiveStampPurchase>('POST', ARCHIVE_STAMP_PURCHASES_PATH, choice);
}

/**
 * Removes an archive stamp that has run out from the manager's list, from the Stamps tab. Rejects with the sentence
 * why when the manager does not remove it: one with time left, or one its node did not answer for.
 */
export async function removeArchiveStamp(batchId: string): Promise<void> {
  await sendDelete(archiveStampPath(batchId));
}

/** The streams that have an archive, newest copy first: the Archive page. */
export async function fetchArchivedStreams(): Promise<ArchivedStream[]> {
  return (await getJson<ArchiveStreamsResponse>(ARCHIVE_STREAMS_PATH)).streams;
}

// --- buying a new batch on the Stamps tab ----------------------------------------

/**
 * The batch purchases under way and the ones that ended in the last day. A `background` look, the tab's timer while
 * one is under way, says so in a header, as the archive stamps' does.
 */
export function fetchBatchPurchases(options: { background?: boolean } = {}): Promise<BatchPurchasesResponse> {
  const headers = options.background ? { [BACKGROUND_READ_HEADER]: BACKGROUND_READ_VALUE } : undefined;
  return getJson<BatchPurchasesResponse>(FUNDING_BATCH_PURCHASES_ADMIN_PATH, headers);
}

/**
 * Starts buying a batch in place of the one a node pays with. The tab reads the purchases again afterwards, so the
 * answer is not read; a refusal rejects with the API's sentence.
 */
export function buyBatch(request: BatchPurchaseRequest): Promise<void> {
  return send('POST', FUNDING_BATCH_PURCHASES_ADMIN_PATH, request);
}

/** Restarts now the uploader of one stage that a purchase waits to restart while a broadcast is live, or may be. */
export function restartPurchaseStage(purchaseId: string, stageId: string): Promise<void> {
  const body: BatchPurchaseRestartRequest = { stageId };
  return send('POST', fundingBatchPurchaseRestartAdminPath(purchaseId), body);
}

/**
 * Skips the restart of one stage that a purchase waits to restart until its rungs have usable batches, or whose
 * restart failed. The batch stays set on the rung.
 */
export function skipPurchaseStage(purchaseId: string, stageId: string): Promise<void> {
  const body: BatchPurchaseSkipRequest = { stageId };
  return send('POST', fundingBatchPurchaseSkipAdminPath(purchaseId), body);
}

/** Takes up again what stopped after a purchase's batch was bought. Nothing is bought a second time. */
export function checkPurchaseAgain(purchaseId: string): Promise<void> {
  return sendEmpty(fundingBatchPurchaseCheckAdminPath(purchaseId));
}

// --- checking the recordings and removing the lost ones -------------------------------

/** The latest check of the recordings, and whether a new one can start and its lost recordings be removed. */
export function fetchRecordingCheck(options: { background?: boolean } = {}): Promise<RecordingCheckResponse> {
  const headers = options.background ? { [BACKGROUND_READ_HEADER]: BACKGROUND_READ_VALUE } : undefined;
  return getJson<RecordingCheckResponse>(RECORDING_CHECK_PATH, headers);
}

/** Starts a check of the recordings. The page reads the check again afterwards, so the answer is not read. */
export function startRecordingCheck(): Promise<void> {
  return sendEmpty(RECORDING_CHECK_PATH);
}

/** Removes the lost recordings of a finished check: the list the confirm showed. */
export function removeLostRecordings(checkId: string, streamIds: string[]): Promise<LostRecordingsRemovalResponse> {
  const body: LostRecordingsRemovalRequest = { checkId, streamIds };
  return sendJson<LostRecordingsRemovalResponse>('POST', LOST_RECORDINGS_REMOVAL_PATH, body);
}
