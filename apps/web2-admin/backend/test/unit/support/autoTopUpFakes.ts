import { AUTO_TOPUP_JOBS, type AutoTopUpJob, type AutoTopUpSettings } from '@streaming-monorepo/web2-admin-common';

import type { AutoTopUpJobRunner } from '../../../src/domain/funding/autoTopUpJobs.js';
import type { SendLockOutcome } from '../../../src/domain/funding/FundingTransferRepository.js';
import type {
  AutoTopUpAlert,
  AutoTopUpConfirmedTopUp,
  AutoTopUpJobRow,
  AutoTopUpJournalledSends,
  AutoTopUpJournalledTopUp,
  AutoTopUpMarkRow,
  AutoTopUpNoticesRow,
  AutoTopUpSettingsRow,
  AutoTopUpWarningKey,
  AutoTopUpWarningRow,
  NewAutoTopUpMark,
  StampAutoTopUpStore,
} from '../../../src/domain/funding/StampAutoTopUpStore.js';

import type { InMemoryFundingStampStore, InMemoryFundingTransferStore } from './fundingFakes.js';

/** A batch id as migration 034 takes it: `0x` and 64 lower-case hex digits. */
const BATCH_ID = /^0x[0-9a-f]{64}$/;

function sameWarning(a: AutoTopUpWarningKey, b: AutoTopUpWarningKey): boolean {
  return a.kind === b.kind && a.batchId === b.batchId && (a.nodeId ?? null) === (b.nodeId ?? null);
}

/** The three jobs as Run jobs now meets them in a test: each answers that it ran, in a sentence naming it. */
export function jobsThatRun(): AutoTopUpJobRunner[] {
  return AUTO_TOPUP_JOBS.map((job) => ({ job, run: async () => ({ ok: true, outcome: `The ${job} job ran.` }) }));
}

/**
 * Stamp auto top-up's store in memory, with the checks of migrations 034 and 035 that matter to a caller: a job's pause and run are
 * whole, a stamp warning names a marked stamp and goes with its mark, an alert is recorded whole, and a batch id is
 * `0x` and 64 lower-case hex digits.
 *
 * `lastSystemTopUps` and `systemSendsSince` read the in-memory journals it is given, the rows the system asked for, as
 * the SQL reads the two tables, and `lastConfirmedTopUps` the confirmed top-ups, whoever asked, in the stamp journal and
 * as the brand wallet's `topUp` calls. Without
 * them all three answer nothing.
 */
export class InMemoryStampAutoTopUpStore implements StampAutoTopUpStore {
  settingsRow: AutoTopUpSettingsRow | null = null;
  readonly jobRows = new Map<AutoTopUpJob, AutoTopUpJobRow>(
    AUTO_TOPUP_JOBS.map((job) => [
      job,
      { job, paused: false, pausedAt: null, pausedBy: null, lastRunAt: null, lastOk: null, lastOutcome: null },
    ]),
  );
  readonly markRows = new Map<string, AutoTopUpMarkRow>();
  warningRows: AutoTopUpWarningRow[] = [];
  noticesRow: AutoTopUpNoticesRow = { lastComingAt: null, lastRepeatAt: null };

  private locked = false;
  /** How many times the tick's lock was refused to a second taker. */
  lockRefusals = 0;
  /** When set, a taker holds the lock until it resolves before its work runs, so a test can meet it there. */
  lockGate: Promise<void> | null = null;

  constructor(
    private readonly journals: {
      transfers?: InMemoryFundingTransferStore;
      stamps?: InMemoryFundingStampStore;
    } = {},
  ) {}

  async withTickLock<T>(work: () => Promise<T>): Promise<SendLockOutcome<T>> {
    if (this.locked) {
      this.lockRefusals += 1;
      return { locked: false };
    }
    this.locked = true;
    try {
      if (this.lockGate) await this.lockGate;
      return { locked: true, result: await work() };
    } finally {
      this.locked = false;
    }
  }

  async settings(): Promise<AutoTopUpSettingsRow | null> {
    return this.settingsRow ? { ...this.settingsRow } : null;
  }

  async saveSettings(settings: AutoTopUpSettings, by: string, at: Date): Promise<void> {
    this.settingsRow = { ...settings, updatedAt: at, updatedBy: by };
  }

  async jobs(): Promise<AutoTopUpJobRow[]> {
    return AUTO_TOPUP_JOBS.map((job) => ({ ...this.jobRows.get(job)! }));
  }

  async setPaused(job: AutoTopUpJob, paused: boolean, by: string, at: Date): Promise<void> {
    const row = this.jobRows.get(job)!;
    this.jobRows.set(job, { ...row, paused, pausedAt: paused ? at : null, pausedBy: paused ? by : null });
  }

  async recordRun(job: AutoTopUpJob, at: Date, ok: boolean, outcome: string): Promise<void> {
    const row = this.jobRows.get(job)!;
    this.jobRows.set(job, { ...row, lastRunAt: at, lastOk: ok, lastOutcome: outcome });
  }

  async marks(): Promise<AutoTopUpMarkRow[]> {
    return [...this.markRows.values()]
      .sort((a, b) => a.markedAt.getTime() - b.markedAt.getTime() || a.batchId.localeCompare(b.batchId))
      .map((row) => ({ ...row, alert: row.alert ? { ...row.alert } : null }));
  }

  async mark(items: readonly NewAutoTopUpMark[], by: string, at: Date): Promise<void> {
    for (const item of items) {
      if (!BATCH_ID.test(item.batchId)) throw new Error(`stamp_auto_topup_marks CHECK: ${item.batchId}`);
    }
    for (const item of items) {
      if (this.markRows.has(item.batchId)) continue;
      this.markRows.set(item.batchId, {
        batchId: item.batchId,
        nodeId: item.nodeId,
        nodeLabel: item.nodeLabel,
        markedAt: at,
        markedBy: by,
        alert: null,
        unreadSince: null,
      });
    }
  }

  async unmark(batchIds: readonly string[]): Promise<void> {
    for (const batchId of batchIds) this.markRows.delete(batchId);
    // As the foreign key's ON DELETE CASCADE does.
    this.warningRows = this.warningRows.filter((row) => row.batchId === null || this.markRows.has(row.batchId));
  }

  async setAlert(batchId: string, alert: AutoTopUpAlert | null): Promise<void> {
    const row = this.markRows.get(batchId);
    if (!row) return;
    if (alert && BigInt(alert.costWithMarginPlur) < BigInt(alert.costPlur)) {
      throw new Error('stamp_auto_topup_marks_alert_whole');
    }
    this.markRows.set(batchId, { ...row, alert: alert ? { ...alert } : null });
  }

  async setAlerted(batchIds: readonly string[], at: Date): Promise<void> {
    for (const batchId of batchIds) {
      const row = this.markRows.get(batchId);
      if (!row?.alert || row.alert.alertedAt !== null) continue;
      this.markRows.set(batchId, { ...row, alert: { ...row.alert, alertedAt: at } });
    }
  }

  async setUnreadSince(batchId: string, since: Date | null): Promise<void> {
    const row = this.markRows.get(batchId);
    if (row) this.markRows.set(batchId, { ...row, unreadSince: since });
  }

  async warnings(): Promise<AutoTopUpWarningRow[]> {
    return [...this.warningRows].sort((a, b) => a.since.getTime() - b.since.getTime()).map((row) => ({ ...row }));
  }

  async raiseWarning(key: AutoTopUpWarningKey, message: string, at: Date): Promise<void> {
    // Migration 041's subject check: the brand wallet's name nothing, a stamp's its batch, a chequebook's its node.
    const nodeId = key.nodeId ?? null;
    const subject =
      key.kind === 'wallet_xbzz' || key.kind === 'wallet_xdai'
        ? key.batchId === null && nodeId === null
        : key.kind === 'chequebook_low'
          ? key.batchId === null && nodeId !== null && nodeId !== ''
          : key.batchId !== null && nodeId === null;
    if (!subject) throw new Error('stamp_auto_topup_warnings_subject');
    if (key.batchId !== null && !this.markRows.has(key.batchId)) {
      throw new Error('stamp_auto_topup_warnings_batch_id_fkey');
    }
    const standing = this.warningRows.find((row) => sameWarning(row, key));
    if (standing) {
      standing.message = message;
      return;
    }
    this.warningRows.push({ kind: key.kind, batchId: key.batchId, nodeId, since: at, message, notifiedAt: null });
  }

  async clearWarning(key: AutoTopUpWarningKey): Promise<void> {
    this.warningRows = this.warningRows.filter((row) => !sameWarning(row, key));
  }

  async setWarningsNotified(keys: readonly AutoTopUpWarningKey[], at: Date): Promise<void> {
    for (const row of this.warningRows) {
      if (keys.some((key) => sameWarning(row, key))) row.notifiedAt = at;
    }
  }

  async notices(): Promise<AutoTopUpNoticesRow> {
    return { ...this.noticesRow };
  }

  async recordNotices(update: Partial<AutoTopUpNoticesRow>): Promise<void> {
    this.noticesRow = { ...this.noticesRow, ...update };
  }

  async lastSystemTopUps(batchIds: readonly string[]): Promise<AutoTopUpJournalledTopUp[]> {
    const latest = new Map<string, AutoTopUpJournalledTopUp>();
    for (const row of this.journals.stamps?.rows.values() ?? []) {
      if (row.requestedByKind !== 'system' || row.kind !== 'topup' || row.state === 'failed') continue;
      if (!batchIds.includes(row.batchId) || row.days === null || row.costPlur === null) continue;
      const known = latest.get(row.batchId);
      if (known && known.at.getTime() >= row.createdAt.getTime()) continue;
      latest.set(row.batchId, {
        batchId: row.batchId,
        at: row.createdAt,
        days: row.days,
        costPlur: row.costPlur,
        state: row.state,
      });
    }
    return batchIds.flatMap((batchId) => (latest.has(batchId) ? [latest.get(batchId)!] : []));
  }

  async lastConfirmedTopUps(batchIds: readonly string[]): Promise<AutoTopUpConfirmedTopUp[]> {
    const latest = new Map<string, Date>();
    for (const row of this.journals.stamps?.rows.values() ?? []) {
      if (row.kind !== 'topup' || row.state !== 'confirmed' || !batchIds.includes(row.batchId)) continue;
      const known = latest.get(row.batchId);
      if (known === undefined || row.updatedAt.getTime() > known.getTime()) latest.set(row.batchId, row.updatedAt);
    }
    // An added batch's top-up by contract, as the brand wallet's `topUp` call.
    for (const row of this.journals.transfers?.rows.values() ?? []) {
      const batchId = row.batchId ?? null;
      if (row.kind !== 'postage_topup' || row.state !== 'confirmed' || batchId === null) continue;
      if (!batchIds.includes(batchId)) continue;
      const known = latest.get(batchId);
      if (known === undefined || row.updatedAt.getTime() > known.getTime()) latest.set(batchId, row.updatedAt);
    }
    return batchIds.flatMap((batchId) => {
      const confirmedAt = latest.get(batchId);
      return confirmedAt ? [{ batchId, confirmedAt }] : [];
    });
  }

  async systemSendsSince(since: Date): Promise<AutoTopUpJournalledSends> {
    let xbzz = 0n;
    const gasNodeIds = new Set<string>();
    for (const row of this.journals.transfers?.rows.values() ?? []) {
      if (row.requestedByKind !== 'system' || row.state === 'failed') continue;
      if (row.createdAt.getTime() < since.getTime()) continue;
      // A top-up by contract counts once, by its topUp: its approval allows the same amount.
      if (row.kind === 'xbzz' || row.kind === 'postage_topup') xbzz += BigInt(row.amount);
      else if (row.kind === 'xdai') gasNodeIds.add(row.nodeId);
    }
    return { xbzzPlur: xbzz.toString(), gasNodeIds: [...gasNodeIds].sort() };
  }
}
