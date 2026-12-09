import 'dotenv/config';
import os from 'node:os';
import path from 'node:path';

import { PrivateKey } from '@ethersphere/bee-js';
import {
  ADMIN_API_TOKEN_MIN_LENGTH,
  MANAGER_API_TOKEN_FORMER_KEY_IN_ADMIN,
  MANAGER_API_TOKEN_KEY,
  managerApiTokenFrom,
} from '@streaming-monorepo/contracts';
import type { VersionInfo } from '@streaming-monorepo/web2-admin-common';

import {
  STREAM_RESTART_WINDOW_DEFAULT_MINUTES,
  STREAM_RESTART_WINDOW_MAX_MINUTES,
} from '../domain/StreamFinishService.js';

import { archiveSettingsFrom, type ArchiveSettings } from './archiveSettings.js';
import { versionFrom } from './buildVersion.js';
import { getErrorMessage } from './errorUtils.js';
import {
  BRAND_WALLET_SECRET_KEY,
  brandWalletSecretProblem,
  managerApiTokenProblem,
  managerApiUrlFrom,
  MANAGER_API_URL_KEY,
  managerFundingBaseUrl,
  managerFundingUrlProblem,
} from './fundingSettings.js';

function required(name: string): string {
  const value = process.env[name];
  if (!value || value.trim() === '') {
    throw new Error(`Missing required env var: ${name}`);
  }
  return value;
}

function optional(name: string, fallback: string): string {
  const value = process.env[name];
  return value && value.trim() !== '' ? value : fallback;
}

function optionalNumber(name: string, fallback: number): number {
  const raw = optional(name, String(fallback));
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new Error(`Env var ${name} must be a number, got: ${raw}`);
  }
  return value;
}

/**
 * The registrar token is the manager's only way into the internal API, and it
 * can register a stage and designate the catalogue's batch. A short token would
 * be brute-forceable over a LAN, so the length is enforced here rather than
 * trusted to whoever wrote the .env.
 */
export const INTERNAL_API_TOKEN_MIN_LENGTH = ADMIN_API_TOKEN_MIN_LENGTH;

function requiredSecret(name: string, minLength: number): string {
  const value = required(name).trim();
  if (value.length < minLength) {
    throw new Error(`Env var ${name} must be at least ${minLength} characters, got ${value.length}`);
  }
  return value;
}

export const EXPORT_PARALLEL_READS_DEFAULT = 6;
export const EXPORT_PARALLEL_READS_MAX = 32;

const PRIVATE_KEY_RE = /^0x[0-9a-fA-F]{64}$/;

export type FeedGatewayKind = 'bee' | 'fake';

const FEED_GATEWAY_KINDS: readonly FeedGatewayKind[] = ['bee', 'fake'];

/** Where the manager's funding API is and the bearer token it takes, which come together or not at all. */
export interface ManagerFundingSettings {
  /** The manager's address, https or plain http to this host, with no trailing slash: the API's paths go after it. */
  url: string;
  /**
   * The name the address was read under: `MANAGER_API_URL`, or `MANAGER_FUNDING_URL`, its former name, read when the
   * other is unset. The boot log names it.
   */
  urlKey: string;
  /** The manager's API token, its `MANAGER_API_TOKEN`, the same value. Never logged. */
  token: string;
  /**
   * The name the token was read under: `MANAGER_API_TOKEN`, or `MANAGER_FUNDING_TOKEN`, its former name, read when
   * the other is unset. The boot log names it.
   */
  tokenKey: string;
}

export interface AppConfig {
  port: number;
  host: string;
  databaseUrl: string;
  feedGateway: FeedGatewayKind;
  feedPrivateKey: string;
  feedTopic: string;
  viewerBaseUrl: string;
  /**
   * The registrar token the manager pushes stages with on /api/internal. No uploader is given it, and the uploader's
   * routes refuse it.
   */
  internalApiToken: string;
  /**
   * `CATALOGUE_MOVE_ENABLED`: whether an operator may move the catalogue's history onto another batch from the
   * Stages page. On unless set to false or 0, which turns the move off (docs/architecture/stages.md).
   */
  catalogueMoveEnabled: boolean;
  /**
   * `BRAND_WALLET_SECRET`: the 32 bytes, as 64 hex characters, the brand wallet's key is encrypted under in the
   * database, or null when it is unset, and then no wallet is created or opened. Never logged.
   */
  brandWalletSecret: string | null;
  /**
   * `MANAGER_API_URL` and `MANAGER_API_TOKEN`, or null when neither is set, and then funding is not set up
   * (docs/architecture/funding.md). The address is read as `MANAGER_FUNDING_URL` when `MANAGER_API_URL` is unset,
   * and the token as `MANAGER_FUNDING_TOKEN` when `MANAGER_API_TOKEN` is unset.
   */
  managerFunding: ManagerFundingSettings | null;
  /**
   * `STREAM_RESTART_WINDOW_MINUTES`: how long after a stream ends it can still go live again on its key, 30 unless set.
   * A whole number from 0, the key changes as soon as the stream ends, to 10080, a week. Then the admin changes the
   * key itself, so an old encoder profile cannot bring the stream back by mistake (StreamFinishService).
   */
  streamRestartWindowMinutes: number;
  /**
   * `EXPORT_DIR`: where exported recordings are kept, one folder per export, named by its id. Only folders named that
   * way are ever deleted in it. Unset, a folder in the system's temporary directory, which suits development; the
   * production compose file sets it to the volume it mounts.
   */
  exportDir: string;
  /** `EXPORT_PARALLEL_READS`: how many segments an export reads from the node at once, 6 unless set, 1 to 32. */
  exportParallelReads: number;
  /** `IMPORT_FFMPEG_THREADS`: the threads ffmpeg takes to cut an uploaded video, 0 unless set, which leaves it to ffmpeg. */
  importFfmpegThreads: number;
  /** `IMPORT_MAX_BYTES`: the largest file an upload takes, or null unless set, when the free disk alone decides. */
  importMaxBytes: number | null;
  /** The `ARCHIVE_*` settings of archiving a recording (`archiveSettings.ts`). */
  archive: ArchiveSettings;
  /**
   * `WEB2_ADMIN_VERSION` and `WEB2_ADMIN_COMMIT`: the build this process runs, which deploy/deploy.sh builds into the
   * api image. Signed-in users read it at GET /api/version.
   */
  version: VersionInfo;
}

/** `true` or `1` and `false` or `0`, in any case; `fallback` when unset or empty; anything else stops the start. */
function optionalFlag(name: string, fallback: boolean): boolean {
  const raw = optional(name, String(fallback)).trim().toLowerCase();
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  throw new Error(`Env var ${name} must be true or false, got: ${raw}`);
}

function feedGateway(): FeedGatewayKind {
  const raw = optional('FEED_GATEWAY', 'bee').trim().toLowerCase();
  if (!FEED_GATEWAY_KINDS.includes(raw as FeedGatewayKind)) {
    throw new Error(`Env var FEED_GATEWAY must be one of ${FEED_GATEWAY_KINDS.join(' | ')}, got: ${raw}`);
  }
  return raw as FeedGatewayKind;
}

function feedPrivateKey(): string {
  const value = required('FEED_PRIVATE_KEY');
  if (!PRIVATE_KEY_RE.test(value)) {
    // Checked here, not where bee-js first touches it: a malformed key would
    // otherwise surface as an opaque byte-length error on the first publish.
    throw new Error('Env var FEED_PRIVATE_KEY must be 0x + 64 hex chars');
  }
  try {
    // The regex accepts hex that is not a valid secp256k1 key — all zeroes,
    // for one. Deriving the address now turns bee-js's unattributed "Invalid
    // private key" into a startup error that names the variable.
    new PrivateKey(value).publicKey().address();
  } catch (error) {
    throw new Error(`Env var FEED_PRIVATE_KEY is not a usable secp256k1 private key: ${getErrorMessage(error)}`, {
      cause: error,
    });
  }
  return value;
}

/** `BRAND_WALLET_SECRET`, or null when it is unset. A value that is not 64 hex characters stops the start. */
function brandWalletSecret(): string | null {
  const value = optional(BRAND_WALLET_SECRET_KEY, '').trim();
  if (value === '') return null;
  const problem = brandWalletSecretProblem(value);
  if (problem) throw new Error(`Env var ${problem}`);
  return value;
}

/**
 * The manager's address with its API token, or null when neither is set. The address is `MANAGER_API_URL`, and
 * `MANAGER_FUNDING_URL`, its former name, when that is unset (`managerApiUrlFrom`). The token is `MANAGER_API_TOKEN`,
 * and `MANAGER_FUNDING_TOKEN`, its former name, when that is unset (`managerApiTokenFrom`). One without the other, an
 * address the funding rules refuse, a token they refuse, or the address without `BRAND_WALLET_SECRET` stops the
 * start, with a sentence that names the keys read and never repeats a value. Funding signs every transfer with the
 * brand wallet, so it is not set up without one.
 */
function managerFunding(): ManagerFundingSettings | null {
  const address = managerApiUrlFrom(process.env);
  const read = managerApiTokenFrom(process.env, MANAGER_API_TOKEN_FORMER_KEY_IN_ADMIN);
  if (address === null) {
    if (read === null) return null;
    throw new Error(
      `Env var ${read.key} is set without ${MANAGER_API_URL_KEY}: set both to set funding up, or neither`,
    );
  }
  const problem =
    managerFundingUrlProblem(address.value, address.key) ??
    (read === null
      ? `${MANAGER_API_TOKEN_KEY} is required with ${address.key}: it is the manager's ${MANAGER_API_TOKEN_KEY}, the same value`
      : managerApiTokenProblem(read.value, read.key)) ??
    (optional(BRAND_WALLET_SECRET_KEY, '').trim() === ''
      ? `${BRAND_WALLET_SECRET_KEY} is required with ${address.key}: funding signs every transfer with the brand wallet, whose key is encrypted under it`
      : null);
  if (problem) throw new Error(`Env var ${problem}`);
  return { url: managerFundingBaseUrl(address.value), urlKey: address.key, token: read!.value, tokenKey: read!.key };
}

/**
 * STREAM_RESTART_WINDOW_MINUTES, or the start stops with a sentence that names it. Digits only, spaces around them
 * trimmed: `Number()` alone would read `1e3`, `0x1E`, `30.0` or `+30` as a number of minutes nobody wrote.
 */
function streamRestartWindowMinutes(): number {
  const name = 'STREAM_RESTART_WINDOW_MINUTES';
  const raw = optional(name, String(STREAM_RESTART_WINDOW_DEFAULT_MINUTES)).trim();
  const minutes = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!(minutes >= 0 && minutes <= STREAM_RESTART_WINDOW_MAX_MINUTES)) {
    throw new Error(
      `Env var ${name} must be a whole number of minutes from 0 to ${STREAM_RESTART_WINDOW_MAX_MINUTES}, got: ${raw}`,
    );
  }
  return minutes;
}

/** EXPORT_PARALLEL_READS, or the start stops with a sentence that names it. Digits only, as the restart window. */
function exportParallelReads(): number {
  const name = 'EXPORT_PARALLEL_READS';
  const raw = optional(name, String(EXPORT_PARALLEL_READS_DEFAULT)).trim();
  const reads = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!(reads >= 1 && reads <= EXPORT_PARALLEL_READS_MAX)) {
    throw new Error(`Env var ${name} must be a whole number from 1 to ${EXPORT_PARALLEL_READS_MAX}, got: ${raw}`);
  }
  return reads;
}

/** The most threads `IMPORT_FFMPEG_THREADS` gives ffmpeg. */
export const IMPORT_FFMPEG_THREADS_MAX = 64;

/** IMPORT_FFMPEG_THREADS, or the start stops with a sentence that names it. 0 unless set: ffmpeg decides. */
function importFfmpegThreads(): number {
  const name = 'IMPORT_FFMPEG_THREADS';
  const raw = optional(name, '0').trim();
  const threads = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!(threads >= 0 && threads <= IMPORT_FFMPEG_THREADS_MAX)) {
    throw new Error(`Env var ${name} must be a whole number from 0 to ${IMPORT_FFMPEG_THREADS_MAX}, got: ${raw}`);
  }
  return threads;
}

/** IMPORT_MAX_BYTES, or the start stops with a sentence that names it. Null unless set: the free disk alone decides. */
function importMaxBytes(): number | null {
  const name = 'IMPORT_MAX_BYTES';
  const raw = optional(name, '').trim();
  if (raw === '') return null;
  const bytes = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!(Number.isSafeInteger(bytes) && bytes >= 1)) {
    throw new Error(`Env var ${name} must be a whole number of bytes, 1 or more, got: ${raw}`);
  }
  return bytes;
}

export const config: AppConfig = {
  port: optionalNumber('WEB2_ADMIN_PORT', 9877),
  host: optional('WEB2_ADMIN_HOST', '0.0.0.0'),
  databaseUrl: required('DATABASE_URL'),
  feedGateway: feedGateway(),
  feedPrivateKey: feedPrivateKey(),
  feedTopic: optional('FEED_TOPIC', 'swarm-stream'),
  viewerBaseUrl: optional('VIEWER_BASE_URL', ''),
  internalApiToken: requiredSecret('INTERNAL_API_TOKEN', INTERNAL_API_TOKEN_MIN_LENGTH),
  catalogueMoveEnabled: optionalFlag('CATALOGUE_MOVE_ENABLED', true),
  brandWalletSecret: brandWalletSecret(),
  managerFunding: managerFunding(),
  streamRestartWindowMinutes: streamRestartWindowMinutes(),
  exportDir: optional('EXPORT_DIR', path.join(os.tmpdir(), 'web2-admin-exports')),
  exportParallelReads: exportParallelReads(),
  importFfmpegThreads: importFfmpegThreads(),
  importMaxBytes: importMaxBytes(),
  archive: archiveSettingsFrom(process.env),
  version: versionFrom(process.env),
};
