import { type DeploymentSettingEntry, fullestBucketFillRatio } from '@streaming-infra-manager/common';

import type { BeeStamp } from '../BeeClient.js';

/**
 * The uploader's start check on its postage batches, as the manager reads it before it restarts a stage for a batch
 * purchase: the stack's `PostageGate`, under the mode `UPLOADER_START_GATES` sets. An uploader restarted while one of
 * its rungs has a batch that check refuses does not start, and Docker restarts it into the same refusal, so the
 * manager restarts a stage only once every rung passes. It is never stricter than the check: what the uploader would
 * only warn about holds nothing here.
 *
 * The rules, in the check's own order:
 * - a batch its node answers 4xx about, bee's 404 "issuer does not exist" for one it does not hold among them, is
 *   refused, and so is one the node calls not usable, one with less time left than `STAMP_MIN_TTL_HOURS`, and an
 *   immutable one fuller than `STAMP_MAX_UTILIZATION`: the node answered;
 * - a node that does not answer, answers 5xx, or answers without the fields the check reads is unreadable;
 * - `chequebook-warn`, the mode the stack ships, refuses what the node answered and warns about the unreadable;
 *   `refuse` refuses both; `warn` refuses neither.
 */

/** The uploader's own defaults, `packages/stream-uploader/src/utils/config.ts` in the stack, for a stage that sets none. */
export const UPLOADER_STAMP_MIN_TTL_HOURS = 12;
export const UPLOADER_STAMP_MAX_UTILIZATION = 0.9;
export const UPLOADER_START_GATES_MODES = ['chequebook-warn', 'warn', 'refuse'] as const;
export type UploaderStartGatesMode = (typeof UPLOADER_START_GATES_MODES)[number];

/** The stage's own settings for the check. */
export interface RungBatchGate {
  minTtlSeconds: number;
  maxUtilization: number;
  mode: UploaderStartGatesMode;
}

/** What one batch earns: it passes, the node answered something the check refuses, or no reading arrived. */
export type RungBatchFinding = 'passes' | 'answered' | 'unreadable';

/** One read of a rung's batch on its node: the node's answer, or what the read threw. */
export type RungBatchRead = { stamp: BeeStamp } | { error: unknown };

/** A number a setting's value spells, or null when it spells none in the range. */
function numberIn(value: string | null | undefined, min: number, max: number): number | null {
  if (value === null || value === undefined || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= min && parsed <= max ? parsed : null;
}

/**
 * The check's settings as the stage's next deploy writes them, the uploader's defaults where it sets none. A value
 * the uploader would not take stops it whatever its batches; the defaults stand in for it here.
 */
export function rungBatchGateOf(entries: readonly DeploymentSettingEntry[]): RungBatchGate {
  const value = (key: string) => entries.find((entry) => entry.key === key)?.value ?? null;
  const written = value('UPLOADER_START_GATES')?.trim().toLowerCase() ?? '';
  const mode = (UPLOADER_START_GATES_MODES as readonly string[]).includes(written)
    ? (written as UploaderStartGatesMode)
    : 'chequebook-warn';
  const hours = numberIn(value('STAMP_MIN_TTL_HOURS'), 0, 24 * 365) ?? UPLOADER_STAMP_MIN_TTL_HOURS;
  const ceiling = numberIn(value('STAMP_MAX_UTILIZATION'), 0, 1) ?? UPLOADER_STAMP_MAX_UTILIZATION;
  return { minTtlSeconds: hours * 3600, maxUtilization: ceiling, mode };
}

/** The HTTP status a failed read carries, or null when no node answered. */
function statusOf(error: unknown): number | null {
  const carrier = error as { status?: unknown; response?: { status?: unknown } } | null | undefined;
  const status = typeof carrier?.status === 'number' ? carrier.status : carrier?.response?.status;
  return typeof status === 'number' && Number.isFinite(status) ? status : null;
}

/** What one batch earns under the check's rules, before the mode decides whether it holds the start. */
export function rungBatchFinding(
  read: RungBatchRead,
  gate: Pick<RungBatchGate, 'minTtlSeconds' | 'maxUtilization'>,
): RungBatchFinding {
  if ('error' in read) {
    const status = statusOf(read.error);
    return status !== null && status >= 400 && status < 500 ? 'answered' : 'unreadable';
  }
  const stamp = read.stamp;
  const usage = typeof stamp === 'object' && stamp !== null ? fullestBucketFillRatio(stamp) : null;
  const ttl = typeof stamp?.batchTTL === 'number' && Number.isFinite(stamp.batchTTL) ? stamp.batchTTL : null;
  if (usage === null || ttl === null) return 'unreadable';
  if (stamp.usable !== true) return 'answered';
  // Bee answers -1 for a lifetime it cannot work out, which the uploader's client reads as one second.
  if (Math.max(ttl, 1) < gate.minTtlSeconds) return 'answered';
  if (stamp.immutableFlag !== false && usage > gate.maxUtilization) return 'answered';
  return 'passes';
}

/** Whether a finding stops the uploader's start under the mode. */
export function holdsStart(finding: RungBatchFinding, mode: UploaderStartGatesMode): boolean {
  if (finding === 'passes' || mode === 'warn') return false;
  return finding === 'answered' || mode === 'refuse';
}

/** The words a list of rung names is said in: `a`, `a and b`, `a, b and c`. */
function listed(names: readonly string[]): string {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/** Why a stage waits for its rungs' batches, naming the rungs whose batch the uploader's check refuses. */
export function waitingBatchesMessage(rungs: readonly string[]): string {
  const one = rungs.length === 1;
  return `${listed(rungs)} ${one ? 'has' : 'have'} no usable batch, and the uploader starts only when every rung has one. The manager restarts it once ${one ? 'it does' : 'they do'}.`;
}
