import {
  AUTO_TOPUP_DEFAULTS,
  AUTO_TOPUP_JOBS,
  type AutoTopUpJob,
  type AutoTopUpSettings,
  FUNDING_HISTORY_SYSTEM_NAME,
  type FundingHistoryActor,
  type FundingHistoryKind,
  type FundingHistoryLine,
  type FundingHistoryResult,
  type FundingHistoryStep,
  type FundingItemState,
  type NotificationChannelKind,
} from '@streaming-monorepo/web2-admin-common';
import { Pool } from 'pg';

import { compareFundingHistoryLines } from './FundingHistoryService.js';
import type { FundingHistorySourceQuery, FundingJournalHistory } from './FundingHistoryStore.js';

/**
 * One table of the history: the kinds of line it holds, a `SELECT` that answers each of its rows as a line's `kind`,
 * `at`, `id` and `result` beside the columns of its own, the parameters that `SELECT` takes from `$8` on, and how a
 * row becomes a line. The `SELECT` answers as well the texts a search looks in: `search_target`, the line's target,
 * `search_user`, who asked for it, and `search_tx`, its transaction hash, each null or empty where the line has none.
 *
 * `at` is the row's moment cut to the millisecond, the precision a line and a cursor carry, and `id` is the line's id
 * in the "C" collation, byte by byte, as a string compares in the code, so the order the database pages by is the
 * order the lines are merged by. The items of one request share their `created_at`, so the id is what orders them.
 */
interface HistoryPart {
  kinds: readonly FundingHistoryKind[];
  sql: string;
  params(kinds: readonly FundingHistoryKind[]): unknown[];
  line(row: Row): FundingHistoryLine;
}

type Row = Record<string, unknown>;

/** The result of an item of a send, a stamp operation or a chequebook operation, from its `state` column. */
function itemResultSql(column: string): string {
  return `CASE ${column} WHEN 'queued' THEN 'pending' WHEN 'submitted' THEN 'pending' WHEN 'confirmed' THEN 'done' ELSE ${column} END`;
}

/** A row's moment as a line carries it: cut to the millisecond. */
function atSql(column: string): string {
  return `date_trunc('milliseconds', ${column})`;
}

/** A line's id: the source's name, a colon and the row's id, compared byte by byte. */
function idSql(source: string, column: string): string {
  return `('${source}:' || ${column}::text) COLLATE "C"`;
}

// ---------------------------------------------------------------- the searches

/** A batch id as a line answers it, `0x` and its hex digits in lower case, whichever way its table keeps it. */
function hexSql(column: string): string {
  return `('0x' || regexp_replace(lower(${column}), '^0x', ''))`;
}

/** The texts a search looks in, one per line, so that no text of one line is found across two of them. */
function joinedSql(...columns: string[]): string {
  return `concat_ws(chr(10), ${columns.join(', ')})`;
}

/** The system's name as an SQL literal. */
const SYSTEM_NAME_SQL = `'${FUNDING_HISTORY_SYSTEM_NAME.replaceAll("'", "''")}'`;

/** Who asked for a row, as a search by executing user reads it: the system's name for the admin's own. */
function userSql(kindColumn: string, nameColumn: string): string {
  return `CASE WHEN ${kindColumn} = 'system' THEN ${SYSTEM_NAME_SQL} ELSE ${nameColumn} END`;
}

/** A JSON array at the path in `details`, or an empty one for anything else. */
function detailsArraySql(path: string): string {
  return `CASE WHEN jsonb_typeof(details -> '${path}') = 'array' THEN details -> '${path}' ELSE '[]'::jsonb END`;
}

/**
 * A text searched for, as an ILIKE pattern that finds it anywhere: its own `%`, `_` and `\` are escaped with a
 * backslash, LIKE's own escape, so each stands for itself. Null for no search.
 */
function containsPattern(text: string | null): string | null {
  return text === null ? null : `%${text.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
}

// --------------------------------------------------------------- the journals

const TRANSFERS: HistoryPart = {
  kinds: ['wallet_send'],
  sql: `
    SELECT 'wallet_send'::text AS kind, ${atSql('created_at')} AS at, ${idSql('transfer', 'request_id')} AS id,
           ${itemResultSql('state')} AS result,
           bulk_id::text AS bulk_id, node_id, node_label, to_address, kind AS coin, amount::text AS amount,
           tx_hash, state, error, block_number, requested_by, requested_by_kind,
           ${joinedSql('node_label', 'node_id', 'to_address')} AS search_target,
           ${userSql('requested_by_kind', 'requested_by')} AS search_user, tx_hash AS search_tx
      FROM funding_transfers
     WHERE kind IN ('xdai', 'xbzz')`,
  params: () => [],
  line: (row) => ({
    ...base(row),
    kind: 'wallet_send',
    node: nodeOf(row),
    stamp: null,
    amount: { value: String(row.amount), unit: row.coin === 'xdai' ? 'xDAI' : 'xBZZ' },
    actor: requesterOf(row),
    txHash: textOrNull(row.tx_hash),
    detail: {
      bulkId: String(row.bulk_id),
      toAddress: String(row.to_address),
      state: row.state as FundingItemState,
      blockNumber: row.block_number === null ? null : Number(row.block_number),
    },
  }),
};

/** The brand wallet's contract calls, which funding_transfers keeps beside its sends, by the kind of line each is. */
const CONTRACT_CALL_KINDS = {
  postage_approve: 'contract_approve',
  postage_topup: 'contract_topup',
  chequebook_deposit: 'contract_deposit',
} as const satisfies Record<string, FundingHistoryKind>;

const CONTRACT_CALLS: HistoryPart = {
  kinds: Object.values(CONTRACT_CALL_KINDS),
  sql: `
    SELECT CASE kind ${Object.entries(CONTRACT_CALL_KINDS)
      .map(([call, kind]) => `WHEN '${call}' THEN '${kind}'`)
      .join(' ')} END AS kind,
           ${atSql('created_at')} AS at, ${idSql('transfer', 'request_id')} AS id,
           ${itemResultSql('state')} AS result,
           bulk_id::text AS bulk_id, node_id, node_label, to_address, amount::text AS amount, batch_id,
           amount_per_chunk_plur::text AS amount_per_chunk_plur,
           tx_hash, state, error, block_number, requested_by, requested_by_kind,
           ${joinedSql('node_label', 'node_id', 'to_address', 'batch_id')} AS search_target,
           ${userSql('requested_by_kind', 'requested_by')} AS search_user, tx_hash AS search_tx
      FROM funding_transfers
     WHERE kind IN (${Object.keys(CONTRACT_CALL_KINDS)
       .map((call) => `'${call}'`)
       .join(', ')})`,
  params: () => [],
  line: (row) => {
    const batchId = textOrNull(row.batch_id);
    const detail = {
      bulkId: String(row.bulk_id),
      toAddress: String(row.to_address),
      amountPerChunkPlur: textOrNull(row.amount_per_chunk_plur),
      state: row.state as FundingItemState,
      blockNumber: row.block_number === null ? null : Number(row.block_number),
    };
    const common = {
      ...base(row),
      node: nodeOf(row),
      stamp: batchId === null ? null : { batchId: prefixed(batchId), label: textOrNull(row.node_label) },
      amount: { value: String(row.amount), unit: 'xBZZ' as const },
      actor: requesterOf(row),
      txHash: textOrNull(row.tx_hash),
      detail,
    };
    switch (row.kind as FundingHistoryKind) {
      case 'contract_approve':
        return { ...common, kind: 'contract_approve' };
      case 'contract_topup':
        return { ...common, kind: 'contract_topup' };
      default:
        return { ...common, kind: 'contract_deposit' };
    }
  },
};

const STAMP_OPERATIONS: HistoryPart = {
  kinds: ['stamp_topup', 'stamp_dilute'],
  sql: `
    SELECT CASE kind WHEN 'topup' THEN 'stamp_topup' ELSE 'stamp_dilute' END AS kind,
           ${atSql('created_at')} AS at, ${idSql('stamp', 'request_id')} AS id, ${itemResultSql('state')} AS result,
           bulk_id::text AS bulk_id, node_id, node_label, batch_id, days, expected_depth, new_depth,
           amount_per_chunk_plur::text AS amount_per_chunk_plur, cost_plur::text AS cost_plur,
           tx_hash, state, error, requested_by, requested_by_kind,
           ${joinedSql('node_label', 'node_id', hexSql('batch_id'))} AS search_target,
           ${userSql('requested_by_kind', 'requested_by')} AS search_user, tx_hash AS search_tx
      FROM funding_stamp_operations`,
  params: () => [],
  line: (row) => {
    const common = {
      ...base(row),
      node: nodeOf(row),
      stamp: { batchId: prefixed(String(row.batch_id)), label: null },
      actor: requesterOf(row),
      txHash: textOrNull(row.tx_hash),
    };
    const state = row.state as FundingItemState;
    if (row.kind === 'stamp_topup') {
      return {
        ...common,
        kind: 'stamp_topup',
        amount: { value: String(row.cost_plur), unit: 'xBZZ' },
        detail: {
          bulkId: String(row.bulk_id),
          days: Number(row.days),
          amountPerChunkPlur: String(row.amount_per_chunk_plur),
          depth: Number(row.expected_depth),
          state,
        },
      };
    }
    return {
      ...common,
      kind: 'stamp_dilute',
      amount: null,
      detail: {
        bulkId: String(row.bulk_id),
        fromDepth: Number(row.expected_depth),
        toDepth: Number(row.new_depth),
        state,
      },
    };
  },
};

const CHEQUEBOOK_OPERATIONS: HistoryPart = {
  kinds: ['chequebook_deposit', 'chequebook_withdraw'],
  sql: `
    SELECT ('chequebook_' || direction) AS kind, ${atSql('created_at')} AS at,
           ${idSql('chequebook', 'request_id')} AS id, ${itemResultSql('state')} AS result,
           bulk_id::text AS bulk_id, node_id, node_label, amount_plur::text AS amount_plur,
           target_plur::text AS target_plur, available_plur::text AS available_plur,
           tx_hash, state, error, requested_by,
           ${joinedSql('node_label', 'node_id')} AS search_target, requested_by AS search_user, tx_hash AS search_tx
      FROM funding_chequebook_operations`,
  params: () => [],
  line: (row) => ({
    ...base(row),
    kind: row.kind === 'chequebook_deposit' ? 'chequebook_deposit' : 'chequebook_withdraw',
    node: nodeOf(row),
    stamp: null,
    amount: { value: String(row.amount_plur), unit: 'xBZZ' },
    actor: { kind: 'user', name: String(row.requested_by) },
    txHash: textOrNull(row.tx_hash),
    detail: {
      bulkId: String(row.bulk_id),
      targetPlur: String(row.target_plur),
      availablePlur: String(row.available_plur),
      state: row.state as FundingItemState,
    },
  }),
};

// -------------------------------------------------------------- the purchases

const PURCHASES: HistoryPart = {
  kinds: ['stamp_buy'],
  sql: `
    SELECT 'stamp_buy'::text AS kind, ${atSql('started_at')} AS at, ${idSql('purchase', 'id')} AS id,
           CASE state WHEN 'done' THEN 'done' WHEN 'failed' THEN 'failed' ELSE 'pending' END AS result,
           purpose, node_id, node_label, depth, immutable, days,
           amount_per_chunk_plur::text AS amount_per_chunk_plur, cost_plur::text AS cost_plur, replaces_batch_id,
           state, batch_id, tx_hash, error, started_by, NULL::text AS label,
           ${joinedSql('node_label', 'node_id', hexSql('batch_id'))} AS search_target, started_by AS search_user,
           tx_hash AS search_tx
      FROM batch_purchases
    UNION ALL
    SELECT 'stamp_buy'::text, ${atSql('started_at')}, ${idSql('archive-purchase', 'id')},
           CASE state WHEN 'usable' THEN 'done' WHEN 'failed' THEN 'failed' ELSE 'pending' END,
           'archive', NULL, NULL, depth, NULL, days,
           amount_per_chunk_plur::text, cost_plur::text, NULL,
           state, batch_id, tx_hash, error, started_by, label,
           ${joinedSql('label', hexSql('batch_id'))}, started_by, tx_hash
      FROM archive_stamp_purchases`,
  params: () => [],
  line: (row) => ({
    ...base(row),
    kind: 'stamp_buy',
    node: row.node_id === null ? null : nodeOf(row),
    stamp: row.batch_id === null ? null : { batchId: prefixed(String(row.batch_id)), label: textOrNull(row.label) },
    amount: { value: String(row.cost_plur), unit: 'xBZZ' },
    actor: { kind: 'user', name: String(row.started_by) },
    txHash: textOrNull(row.tx_hash),
    detail: {
      purpose: row.purpose as 'rung' | 'catalogue' | 'archive',
      depth: Number(row.depth),
      days: Number(row.days),
      immutable: row.immutable === null ? null : Boolean(row.immutable),
      amountPerChunkPlur: String(row.amount_per_chunk_plur),
      replacesBatchId: row.replaces_batch_id === null ? null : prefixed(String(row.replaces_batch_id)),
      state: String(row.state),
      steps: [],
    },
  }),
};

// -------------------------------------------------------------- the audit log

/**
 * The audit actions the history shows, each the kind of line it is and, where a row is not simply `done` once it is
 * written, its result in SQL over `details`. Another action is one more entry here and its case in `auditLine`.
 */
const AUDIT_ENTRIES: readonly { action: string; kind: FundingHistoryKind; resultSql?: string }[] = [
  { action: 'funding.added.add', kind: 'added_add' },
  { action: 'funding.added.remove', kind: 'added_remove' },
  { action: 'funding.added.label', kind: 'added_label' },
  { action: 'funding.added.comment', kind: 'added_comment' },
  { action: 'funding.auto_topup.settings', kind: 'auto_topup_settings' },
  { action: 'funding.auto_topup.mark', kind: 'auto_topup_mark' },
  { action: 'funding.auto_topup.unmark', kind: 'auto_topup_unmark' },
  { action: 'funding.auto_topup.job', kind: 'auto_topup_job' },
  {
    action: 'funding.auto_topup.run',
    kind: 'auto_topup_run',
    // Done when the jobs ran and each one's run went through.
    resultSql: `CASE WHEN details ->> 'outcome' = 'ran' AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(details -> 'jobs') = 'array' THEN details -> 'jobs' ELSE '[]'::jsonb END
        ) AS job
        WHERE (job ->> 'ok') IS DISTINCT FROM 'true'
      ) THEN 'done' ELSE 'failed' END`,
  },
  {
    action: 'notification.channel.test',
    kind: 'test_notice',
    resultSql: `CASE WHEN details ->> 'sent' = 'true' THEN 'done' ELSE 'failed' END`,
  },
];

/** The stamps a mark names in its `details`, each by its batch id and its node, one per line. */
const MARKED_STAMPS_SQL = `(SELECT string_agg(${joinedSql(hexSql("stamp ->> 'batchId'"), "stamp ->> 'nodeId'")}, chr(10))
       FROM jsonb_array_elements(${detailsArraySql('stamps')}) AS stamp)`;

/** The batch ids a mark taken off names in its `details`, one per line. */
const UNMARKED_STAMPS_SQL = `(SELECT string_agg(${hexSql('batch_id')}, chr(10))
       FROM jsonb_array_elements_text(${detailsArraySql('batchIds')}) AS batch_id)`;

/** What an add, a removal or a comment names in its `details`: the label and the batch id or chequebook address. */
const ADDED_TARGET_SQL = `CASE WHEN action LIKE 'funding.added.%'
       THEN ${joinedSql("details ->> 'label'", "details ->> 'id'")} END`;

const AUDIT: HistoryPart = {
  kinds: AUDIT_ENTRIES.map((entry) => entry.kind),
  sql: `
    WITH entries AS (
      SELECT id, at, actor_kind, actor_name, action, details,
             CASE WHEN action = 'funding.auto_topup.settings'
                  THEN LAG(details -> 'settings') OVER (PARTITION BY action ORDER BY at, id) END AS before_settings
        FROM audit_log
       WHERE action = ANY($8::text[])
    )
    SELECT CASE action ${AUDIT_ENTRIES.map((entry) => `WHEN '${entry.action}' THEN '${entry.kind}'`).join(' ')} END
             AS kind,
           ${atSql('at')} AS at, ${idSql('audit', 'id')} AS id,
           CASE action ${AUDIT_ENTRIES.filter((entry) => entry.resultSql !== undefined)
             .map((entry) => `WHEN '${entry.action}' THEN ${entry.resultSql}`)
             .join(' ')} ELSE 'done' END AS result,
           actor_kind, actor_name, details, before_settings,
           ${joinedSql(MARKED_STAMPS_SQL, UNMARKED_STAMPS_SQL, ADDED_TARGET_SQL)} AS search_target,
           ${userSql('actor_kind', 'actor_name')} AS search_user, NULL::text AS search_tx
      FROM entries`,
  // The actions of the kinds asked for, every row of each, so a settings line's `before` is the save before it
  // whatever the range and the page.
  params: (kinds) => [AUDIT_ENTRIES.filter((entry) => kinds.includes(entry.kind)).map((entry) => entry.action)],
  line: (row) => auditLine(row),
};

/** The order of the settings, as a settings line names the ones that changed. */
const SETTINGS_KEYS: readonly (keyof AutoTopUpSettings)[] = [
  'topUpUnderDays',
  'topUpToDays',
  'lookAheadDays',
  'marginPercent',
  'xdaiWarningWei',
  'chequebookWarningPlur',
  'dailyCeilingPlur',
];

/** The settings an audit row kept, each read as its type, the default standing in for a value it lacks. */
function settingsOf(value: unknown): AutoTopUpSettings {
  const kept = isRecord(value) ? value : {};
  const whole = (key: 'topUpUnderDays' | 'topUpToDays' | 'lookAheadDays' | 'marginPercent'): number =>
    typeof kept[key] === 'number' ? kept[key] : AUTO_TOPUP_DEFAULTS[key];
  return {
    topUpUnderDays: whole('topUpUnderDays'),
    topUpToDays: whole('topUpToDays'),
    lookAheadDays: whole('lookAheadDays'),
    marginPercent: whole('marginPercent'),
    xdaiWarningWei: typeof kept.xdaiWarningWei === 'string' ? kept.xdaiWarningWei : AUTO_TOPUP_DEFAULTS.xdaiWarningWei,
    chequebookWarningPlur:
      typeof kept.chequebookWarningPlur === 'string'
        ? kept.chequebookWarningPlur
        : AUTO_TOPUP_DEFAULTS.chequebookWarningPlur,
    dailyCeilingPlur:
      typeof kept.dailyCeilingPlur === 'string' || kept.dailyCeilingPlur === null
        ? kept.dailyCeilingPlur
        : AUTO_TOPUP_DEFAULTS.dailyCeilingPlur,
  };
}

function isJob(value: unknown): value is AutoTopUpJob {
  return (AUTO_TOPUP_JOBS as readonly unknown[]).includes(value);
}

/** Why Run jobs now did not go through, in a sentence, from its audit row. */
function runReason(details: Row): string {
  switch (details.outcome) {
    case 'unread':
      return typeof details.problem === 'string' && details.problem !== ''
        ? details.problem
        : 'The manager could not be read.';
    case 'locked':
      return 'Another backend was running the jobs.';
    case 'ran': {
      const failed = (Array.isArray(details.jobs) ? details.jobs : [])
        .filter((job): job is Row => isRecord(job) && job.ok !== true)
        .map((job) => String(job.job));
      return failed.length === 1
        ? `The ${failed[0]} job's run did not go through.`
        : `The runs of the ${failed.join(', ')} jobs did not go through.`;
    }
    default:
      return 'No job ran: every job was paused, or the run stopped on an error.';
  }
}

function auditLine(row: Row): FundingHistoryLine {
  const details = isRecord(row.details) ? row.details : {};
  const common = {
    ...base(row),
    node: null,
    stamp: null,
    amount: null,
    actor: auditActorOf(row),
    txHash: null,
  };
  switch (row.kind as FundingHistoryKind) {
    case 'added_add':
    case 'added_remove': {
      const added = details.kind === 'chequebook' ? 'chequebook' : 'batch';
      const id = prefixed(String(details.id));
      const label = textOrNull(details.label);
      const target = {
        ...common,
        node: { id: `added:${id}`, label: label ?? id },
        stamp: added === 'batch' ? { batchId: id, label } : null,
        detail: { added, id },
      } as const;
      return row.kind === 'added_add' ? { ...target, kind: 'added_add' } : { ...target, kind: 'added_remove' };
    }
    case 'added_label': {
      const added = details.kind === 'chequebook' ? 'chequebook' : 'batch';
      const id = prefixed(String(details.id));
      const label = textOrNull(details.label) ?? id;
      const previousLabel = textOrNull(details.previousLabel) ?? id;
      return {
        ...common,
        kind: 'added_label',
        node: { id: `added:${id}`, label },
        stamp: added === 'batch' ? { batchId: id, label } : null,
        detail: { added, id, previousLabel, label },
      };
    }
    case 'added_comment': {
      const added = details.kind === 'chequebook' ? 'chequebook' : 'batch';
      const id = prefixed(String(details.id));
      const label = textOrNull(details.label);
      return {
        ...common,
        kind: 'added_comment',
        node: { id: `added:${id}`, label: label ?? id },
        stamp: added === 'batch' ? { batchId: id, label } : null,
        detail: { added, id, comment: textOrNull(details.comment) },
      };
    }
    case 'auto_topup_settings': {
      const before = row.before_settings === null ? AUTO_TOPUP_DEFAULTS : settingsOf(row.before_settings);
      const after = settingsOf(details.settings);
      return {
        ...common,
        kind: 'auto_topup_settings',
        detail: { before, after, changed: SETTINGS_KEYS.filter((key) => before[key] !== after[key]) },
      };
    }
    case 'auto_topup_mark':
    case 'auto_topup_unmark': {
      const stamps =
        row.kind === 'auto_topup_mark'
          ? (Array.isArray(details.stamps) ? details.stamps : []).filter(isRecord).map((stamp) => ({
              batchId: prefixed(String(stamp.batchId)),
              nodeId: typeof stamp.nodeId === 'string' ? stamp.nodeId : null,
            }))
          : (Array.isArray(details.batchIds) ? details.batchIds : []).map((batchId) => ({
              batchId: prefixed(String(batchId)),
              nodeId: null,
            }));
      const stamp = stamps.length === 1 ? { batchId: stamps[0].batchId, label: null } : null;
      return row.kind === 'auto_topup_mark'
        ? { ...common, stamp, kind: 'auto_topup_mark', detail: { stamps } }
        : { ...common, stamp, kind: 'auto_topup_unmark', detail: { stamps } };
    }
    case 'auto_topup_job':
      return {
        ...common,
        kind: 'auto_topup_job',
        detail: { job: isJob(details.job) ? details.job : 'alert', paused: details.paused === true },
      };
    case 'auto_topup_run': {
      const jobs =
        details.outcome === 'ran' && Array.isArray(details.jobs)
          ? details.jobs
              .filter((job): job is Row => isRecord(job) && isJob(job.job))
              .map((job) => ({ job: job.job as AutoTopUpJob, ok: job.ok === true }))
          : [];
      return {
        ...common,
        reason: row.result === 'failed' ? runReason(details) : null,
        kind: 'auto_topup_run',
        detail: { outcome: typeof details.outcome === 'string' ? details.outcome : 'idle', jobs },
      };
    }
    case 'test_notice':
      return {
        ...common,
        reason:
          row.result === 'failed'
            ? typeof details.error === 'string' && details.error !== ''
              ? details.error
              : 'The channel did not take it.'
            : null,
        kind: 'test_notice',
        detail: { channel: details.kind as NotificationChannelKind },
      };
    default:
      throw new Error(`the history has no line for the audit row ${String(row.id)}`);
  }
}

// ---------------------------------------------------------- a purchase's steps

/** A batch id as a step names it: `0x` and its first 8 hex digits. */
function shortBatch(value: unknown): string {
  const bare = String(value).replace(/^0x/, '');
  return `0x${bare.slice(0, 8)}…`;
}

/** One audit row of a purchase, as its line's details word it. */
function stepText(action: string, details: Row): string {
  switch (action) {
    case 'funding.purchase.request': {
      const purpose = details.purpose === 'catalogue' ? "the catalogue's" : "a stage's";
      return `Asked for ${purpose} batch of depth ${String(details.depth)} for ${String(details.days)} days.`;
    }
    case 'archive.purchase.request':
      return `Asked for an archive stamp of depth ${String(details.depth)} for ${String(details.days)} days.`;
    case 'funding.purchase.bought':
      return `Bought the batch ${shortBatch(details.batchId)}.`;
    case 'funding.purchase.restart':
      return `Restarted the stage "${String(details.stageName)}".`;
    case 'funding.purchase.skip':
      return `Skipped the restart of the stage "${String(details.stageName)}".`;
    case 'funding.purchase.check':
      return 'Checked again.';
    case 'funding.purchase.release':
      return `Released the batch it replaced, ${shortBatch(details.previousBatchId)}.`;
    case 'funding.purchase.done':
      return 'Done.';
    case 'archive.purchase.usable':
      return `Bought the batch ${shortBatch(details.batchId)}, and it is usable.`;
    case 'funding.purchase.failed':
    case 'archive.purchase.failed':
      return `Failed: ${typeof details.error === 'string' ? details.error : 'no reason was kept.'}`;
    default:
      return `${action}.`;
  }
}

// ---------------------------------------------------------------- the columns

function isRecord(value: unknown): value is Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function textOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/** A batch id as a line answers it: `0x` and 64 hex digits in lower case, whichever way the source keeps it. */
function prefixed(batchId: string): string {
  return `0x${batchId.toLowerCase().replace(/^0x/, '')}`;
}

/** What every line holds from its row's common columns: its id, moment and result, and why it failed. */
function base(row: Row): { id: string; at: string; result: FundingHistoryResult; reason: string | null } {
  const result = row.result as FundingHistoryResult;
  return {
    id: String(row.id),
    at: (row.at as Date).toISOString(),
    result,
    reason: result === 'failed' ? textOrNull(row.error) : null,
  };
}

function nodeOf(row: Row): { id: string; label: string } {
  return { id: String(row.node_id), label: String(row.node_label) };
}

const SYSTEM: FundingHistoryActor = { kind: 'system', name: FUNDING_HISTORY_SYSTEM_NAME };

/** Who asked for a send or a stamp operation: the system for stamp auto top-up's own, else the user it names. */
function requesterOf(row: Row): FundingHistoryActor {
  return row.requested_by_kind === 'system' ? SYSTEM : { kind: 'user', name: String(row.requested_by) };
}

function auditActorOf(row: Row): FundingHistoryActor {
  return row.actor_kind === 'system' ? SYSTEM : { kind: 'user', name: textOrNull(row.actor_name) ?? '' };
}

// ------------------------------------------------------------------ the store

const PARTS: readonly HistoryPart[] = [
  TRANSFERS,
  CONTRACT_CALLS,
  STAMP_OPERATIONS,
  CHEQUEBOOK_OPERATIONS,
  PURCHASES,
  AUDIT,
];

/**
 * The history's lines from the admin's own journals, its purchases and its audit log, in Postgres: the
 * `FundingJournalHistory` of `FundingHistoryStore.ts`, which says where each kind is read from. Each table asked for
 * any of its kinds is read for one page, with the filters and searches asked for, in the order asked for and after the
 * cursor; the lines are merged and cut to the page, and the purchases on it read their steps. It writes nothing.
 */
export class FundingHistoryRepository implements FundingJournalHistory {
  readonly kinds: readonly FundingHistoryKind[] = PARTS.flatMap((part) => part.kinds);

  constructor(private readonly pool: Pool) {}

  async lines(query: FundingHistorySourceQuery): Promise<FundingHistoryLine[]> {
    const parts = PARTS.filter((part) => part.kinds.some((kind) => query.kinds.includes(kind)));
    const pages = await Promise.all(parts.map((part) => this.page(part, query)));
    const lines = pages.flat().sort(compareFundingHistoryLines(query.order)).slice(0, query.limit);
    await this.addSteps(lines);
    return lines;
  }

  /** One table's lines for the query, `limit` of them at most. */
  private async page(part: HistoryPart, query: FundingHistorySourceQuery): Promise<FundingHistoryLine[]> {
    const newest = query.order === 'newest';
    const params = part.params(query.kinds);
    // The searches take the parameters after the table's own, which start at $8. A line with nothing to search in
    // answers null to ILIKE, so a search leaves it out.
    const search = 8 + params.length;
    const result = await this.pool.query<Row>(
      `SELECT * FROM (${part.sql}) AS line
        WHERE line.kind = ANY($1::text[])
          AND ($2::text[] IS NULL OR line.result = ANY($2::text[]))
          AND ($3::timestamptz IS NULL OR line.at >= $3::timestamptz)
          AND ($4::timestamptz IS NULL OR line.at < $4::timestamptz)
          AND ($5::timestamptz IS NULL
               OR (line.at, line.id COLLATE "C") ${newest ? '<' : '>'} ($5::timestamptz, $6::text COLLATE "C"))
          AND ($${search}::text IS NULL OR line.search_target ILIKE $${search}::text)
          AND ($${search + 1}::text IS NULL OR line.search_user ILIKE $${search + 1}::text)
          AND ($${search + 2}::text IS NULL OR line.search_tx ILIKE $${search + 2}::text)
        ORDER BY line.at ${newest ? 'DESC' : 'ASC'}, line.id COLLATE "C" ${newest ? 'DESC' : 'ASC'}
        LIMIT $7`,
      [
        [...query.kinds],
        query.results === null ? null : [...query.results],
        query.from,
        query.to,
        query.after?.at ?? null,
        query.after?.id ?? null,
        query.limit,
        ...params,
        containsPattern(query.target),
        containsPattern(query.user),
        containsPattern(query.tx),
      ],
    );
    return result.rows.map((row) => part.line(row));
  }

  /** Fills in each purchase's steps on the page: the audit rows that name it, the earliest first. */
  private async addSteps(lines: readonly FundingHistoryLine[]): Promise<void> {
    const purchases = new Map<string, FundingHistoryStep[]>();
    for (const line of lines) {
      if (line.kind !== 'stamp_buy') continue;
      purchases.set(line.id.slice(line.id.indexOf(':') + 1), line.detail.steps);
    }
    if (purchases.size === 0) return;
    const result = await this.pool.query<{ purchase_id: string; at: Date; action: string; details: Row }>(
      `SELECT details ->> 'purchaseId' AS purchase_id, ${atSql('at')} AS at, action, details
         FROM audit_log
        WHERE (action LIKE 'funding.purchase.%' OR action LIKE 'archive.purchase.%')
          AND details ->> 'purchaseId' = ANY($1::text[])
        ORDER BY at, id`,
      [[...purchases.keys()]],
    );
    for (const row of result.rows) {
      purchases.get(row.purchase_id)?.push({ at: row.at.toISOString(), text: stepText(row.action, row.details) });
    }
  }
}
