import type { StreamStatus } from '@streaming-monorepo/web2-admin-common';

import { getErrorMessage } from '../utils/errorUtils.js';

import { describeActor, type Actor } from './actor.js';
import { Logger } from './Logger.js';

const logger = Logger.getInstance();

/** Every action the audit log knows. Migration 007 stores them as text. */
export type AuditAction =
  | 'stream.create'
  | 'stream.update'
  | 'stream.stage'
  | 'stream.delete'
  | 'stream.thumbnail.set'
  | 'stream.thumbnail.clear'
  // A test stream's viewer address set, changed or cleared.
  | 'stream.viewer_url.set'
  | 'stream.key.rotate'
  // The key changed for good: by Finish on the stream page, or by the sweep once a stream's restart window ran out.
  | 'stream.finish'
  | 'stream.finish.window'
  | 'stream.publish'
  | 'stream.republish'
  | 'stream.unpublish'
  | 'stream.publish.failed'
  | 'stream.unpublish.failed'
  | 'stream.state.live'
  | 'stream.state.vod'
  | 'stream.rendition.report'
  | 'feed.reconcile'
  | 'stream.publishing.reset'
  | 'user.add'
  | 'user.remove'
  | 'user.sessions.revoke'
  | 'user.password.change'
  | 'stage.register'
  | 'stage.change'
  | 'stage.retire'
  | 'stage.unretire'
  | 'catalogue.stamp.set'
  | 'catalogue.stamp.change'
  | 'catalogue.stamp.clear'
  | 'catalogue.batch.pin'
  | 'catalogue.move.start'
  | 'catalogue.move.done'
  | 'catalogue.move.failed'
  // Checking the recordings: a check started and how it ended, and each lost recording a removal deleted, or kept as a
  // draft off the catalogue for the export file the server keeps of it.
  | 'recording.check.start'
  | 'recording.check.finish'
  | 'recording.lost.delete'
  | 'recording.lost.unlist'
  // Exporting a recording into an MP4: what a user did to it, its pauses on a problem, and the finished file saved.
  | 'export.start'
  | 'export.pause'
  | 'export.resume'
  | 'export.wait'
  | 'export.save'
  | 'export.cancel'
  | 'export.clear'
  | 'export.paused'
  | 'export.done'
  | 'export.file'
  // Archiving a recording onto an archive stamp: what a user did to the job, its pauses, each quality completed, the
  // job done, the stamps bought for it or from the Stamps tab, the "List only archived qualities" switch, and a stamp
  // that has run out removed from the manager's list on the Stamps tab.
  | 'archive.start'
  | 'archive.pause'
  | 'archive.resume'
  | 'archive.wait'
  | 'archive.use_stamp'
  | 'archive.buy_new'
  | 'archive.cancel'
  | 'archive.paused'
  | 'archive.quality.done'
  | 'archive.done'
  | 'archive.purchase.request'
  | 'archive.purchase.usable'
  | 'archive.purchase.failed'
  | 'archive.listing'
  | 'archive.stamp.remove'
  // Uploading a video, which the code calls an import: its start, what a user did to it, its pauses, and the stream
  // given its recording. `docs/architecture/vod-upload.md`, "How it meets the rest".
  | 'import.start'
  | 'import.pause'
  | 'import.resume'
  | 'import.replace_file'
  | 'import.use_stamp'
  | 'import.cancel'
  | 'import.done'
  // Stamp auto top-up's settings, as people change them: the numbers, a mark put on or taken off stamps, and a job's
  // pause; and Run jobs now, with how the run went.
  | 'funding.auto_topup.settings'
  | 'funding.auto_topup.mark'
  | 'funding.auto_topup.unmark'
  | 'funding.auto_topup.job'
  | 'funding.auto_topup.run'
  | 'funding.pin'
  // A batch or a chequebook added by hand, which the brand wallet pays for by contract, its removal from the list, and a
  // change of its label or its comment.
  | 'funding.added.add'
  | 'funding.added.remove'
  | 'funding.added.label'
  | 'funding.added.comment'
  | 'funding.transfer.request'
  | 'funding.transfer.sent'
  | 'funding.transfer.confirmed'
  | 'funding.transfer.failed'
  | 'funding.stamp.request'
  | 'funding.stamp.confirmed'
  | 'funding.stamp.failed'
  | 'funding.chequebook.request'
  | 'funding.chequebook.confirmed'
  | 'funding.chequebook.failed'
  | 'funding.purchase.request'
  | 'funding.purchase.bought'
  | 'funding.purchase.restart'
  | 'funding.purchase.skip'
  | 'funding.purchase.check'
  | 'funding.purchase.release'
  | 'funding.purchase.done'
  | 'funding.purchase.failed'
  // A funding run's steps: started, its needs fixed afresh, a send and its operation asked for under the ids the run
  // named first, cancelled, ended, dismissed; and the read that found its operation at its end.
  | 'funding.run.start'
  | 'funding.run.needs'
  | 'funding.run.send'
  | 'funding.run.operation'
  | 'funding.run.cancel'
  | 'funding.run.end'
  | 'funding.run.dismiss'
  | 'funding.run.finish'
  // The read that dropped the id of an operation never written, named longer ago than a request takes.
  | 'funding.run.ask_dropped'
  // The Notifications page: a channel saved, switched on or off, or removed, and a test notice sent on it.
  | 'notification.channel.save'
  | 'notification.channel.enabled'
  | 'notification.channel.remove'
  | 'notification.channel.test';

/**
 * One row of `audit_log`: who did what to which stream, and what it moved.
 *
 * `details` is whatever the action has to say beyond that — the fields an
 * edit changed, the feed index a write landed at and what it published, the
 * error a publish failed with, the user a user action was done to, the stage
 * a stage action was about, the amounts and nodes of a funding send, the
 * batches, nodes and costs of a stamp operation, the target, nodes and moves
 * of a chequebook operation. Never a secret: no publish
 * key, no password or hash, no session token, no SRT passphrase, no uploader
 * token or its hash, no signed transaction or wallet key, and no notification
 * channel's secret.
 */
export interface AuditEntry {
  actor: Actor;
  action: AuditAction;
  streamId?: string | null;
  topic?: string | null;
  statusBefore?: StreamStatus | null;
  statusAfter?: StreamStatus | null;
  details?: Record<string, unknown> | null;
}

/** Where audit entries go: Postgres in production, memory in the tests. */
export interface AuditLog {
  record(entry: AuditEntry): Promise<void>;
}

/**
 * Records an entry after the mutation it describes has happened, and never
 * fails because of it: the row is already written, so an audit write that
 * throws is logged and the caller carries on. Refusing the operation would not
 * undo it, and answering an error for something that did happen would only
 * make the console retry it.
 */
export async function recordAudit(audit: AuditLog, entry: AuditEntry): Promise<void> {
  try {
    await audit.record(entry);
  } catch (error) {
    logger.error(
      `[Audit] could not record ${entry.action} by ${describeActor(entry.actor)}${
        entry.topic ? ` for topic ${entry.topic}` : ''
      }: ${getErrorMessage(error)}`,
    );
  }
}
