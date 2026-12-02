import {
  FUNDING_HISTORY_GROUPS,
  FUNDING_HISTORY_PAGE_MAX,
  FUNDING_HISTORY_PAGE_SIZE,
  FUNDING_HISTORY_RESULTS,
  FUNDING_HISTORY_SEARCH_MAX,
  FUNDING_HISTORY_SYSTEM_NAME,
  type FundingHistoryKind,
  type FundingHistoryLine,
  type FundingHistoryOrder,
  type FundingHistoryResult,
  type FundingHistoryView,
  fundingHistoryKindsOf,
  isFundingHistoryGroup,
  isFundingHistoryResult,
} from '@streaming-monorepo/web2-admin-common';

import { RequestShapeError } from '../errors/index.js';
import type { SentNoticeCursor, SentNoticeRow, SentNoticeStore } from '../notifications/SentNoticeStore.js';

import type {
  FundingHistoryCursor,
  FundingHistorySource,
  FundingHistorySourceQuery,
  FundingJournalHistory,
} from './FundingHistoryStore.js';

// ---------------------------------------------------------------- the order

/**
 * The order lines are merged and paged in: by their moment, then by their id as text, code unit by code unit, both
 * downwards for `newest` and both upwards for `oldest`. Every source answers its lines in this order.
 */
export function compareFundingHistoryLines(
  order: FundingHistoryOrder,
): (a: Pick<FundingHistoryLine, 'at' | 'id'>, b: Pick<FundingHistoryLine, 'at' | 'id'>) => number {
  const sign = order === 'newest' ? -1 : 1;
  return (a, b) => {
    const at = Date.parse(a.at) - Date.parse(b.at);
    if (at !== 0) return sign * Math.sign(at);
    return a.id === b.id ? 0 : sign * (a.id < b.id ? -1 : 1);
  };
}

/** Whether a line comes after the cursor in the order. */
function isAfter(
  line: Pick<FundingHistoryLine, 'at' | 'id'>,
  cursor: FundingHistoryCursor,
  order: FundingHistoryOrder,
): boolean {
  return compareFundingHistoryLines(order)(line, { at: cursor.at.toISOString(), id: cursor.id }) > 0;
}

// --------------------------------------------------------------- the cursor

/** The longest a line's id is in a cursor. */
const CURSOR_ID_MAX_LENGTH = 200;

/** The cursor as `nextCursor` carries it: the moment and the id of the last line of the page, as base64url JSON. */
export function encodeFundingHistoryCursor(cursor: FundingHistoryCursor): string {
  return Buffer.from(JSON.stringify({ at: cursor.at.toISOString(), id: cursor.id }), 'utf8').toString('base64url');
}

/** The cursor a `cursor` value carries, or null when it is not one {@link encodeFundingHistoryCursor} wrote. */
export function decodeFundingHistoryCursor(text: string): FundingHistoryCursor | null {
  if (!/^[A-Za-z0-9_-]{1,1024}$/.test(text)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const { at, id } = parsed as Record<string, unknown>;
  if (typeof at !== 'string' || typeof id !== 'string') return null;
  if (id === '' || id.length > CURSOR_ID_MAX_LENGTH || /[^\x21-\x7e]/.test(id)) return null;
  const moment = new Date(at);
  if (Number.isNaN(moment.getTime()) || moment.toISOString() !== at) return null;
  return { at: moment, id };
}

// ---------------------------------------------------------------- the query

/** A read of the history, once its query is checked. */
export interface FundingHistoryRequest {
  kinds: FundingHistoryKind[];
  results: FundingHistoryResult[] | null;
  from: Date | null;
  to: Date | null;
  /** Texts a line's target, executing user and transaction hash hold, any case, or null for no search. */
  target: string | null;
  user: string | null;
  tx: string | null;
  order: FundingHistoryOrder;
  limit: number;
  after: FundingHistoryCursor | null;
}

/** A moment in ISO 8601: a date, or a date and a time with its zone. */
const ISO_MOMENT = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2}))?$/;

/**
 * The request a `GET /api/funding/history` query string asks for (`FundingHistoryQuery` of common). Each value outside
 * it is a sentence of the `RequestShapeError` it throws, which the route answers as 400 `validation_error`. A
 * parameter given twice is refused, and one the query does not name is passed over.
 */
export function readFundingHistoryQuery(query: Readonly<Record<string, unknown>>): FundingHistoryRequest {
  const problems: string[] = [];

  const list = <T extends string>(
    name: string,
    allowed: readonly T[],
    isOne: (value: unknown) => value is T,
  ): T[] | null => {
    const value = query[name];
    if (value === undefined) return null;
    const parts = typeof value === 'string' ? value.split(',') : null;
    if (parts === null || !parts.every(isOne)) {
      problems.push(`${name} is one or more of ${allowed.join(', ')}, joined by commas`);
      return null;
    }
    return [...new Set(parts)];
  };

  const moment = (name: 'from' | 'to'): Date | null => {
    const value = query[name];
    if (value === undefined) return null;
    const date = typeof value === 'string' && ISO_MOMENT.test(value) ? new Date(value) : null;
    if (date === null || Number.isNaN(date.getTime())) {
      problems.push(`${name} is a moment in ISO 8601, such as 2026-11-30T12:00:00Z`);
      return null;
    }
    return date;
  };

  /** A text searched for, trimmed, or null for none or an empty one. */
  const text = (name: 'target' | 'user' | 'tx'): string | null => {
    const value = query[name];
    if (value === undefined) return null;
    const trimmed = typeof value === 'string' ? value.trim() : null;
    if (trimmed === null || trimmed.length > FUNDING_HISTORY_SEARCH_MAX) {
      problems.push(`${name} is a text of up to ${FUNDING_HISTORY_SEARCH_MAX} characters`);
      return null;
    }
    return trimmed === '' ? null : trimmed;
  };

  const groups = list('group', FUNDING_HISTORY_GROUPS, isFundingHistoryGroup);
  const results = list('result', FUNDING_HISTORY_RESULTS, isFundingHistoryResult);
  const from = moment('from');
  const to = moment('to');
  const target = text('target');
  const user = text('user');
  const tx = text('tx');

  let order: FundingHistoryOrder = 'newest';
  if (query.order !== undefined) {
    if (query.order === 'newest' || query.order === 'oldest') order = query.order;
    else problems.push('order is newest or oldest');
  }

  let limit = FUNDING_HISTORY_PAGE_SIZE;
  if (query.limit !== undefined) {
    const value = typeof query.limit === 'string' && /^[0-9]{1,4}$/.test(query.limit) ? Number(query.limit) : NaN;
    if (Number.isInteger(value) && value >= 1 && value <= FUNDING_HISTORY_PAGE_MAX) limit = value;
    else problems.push(`limit is a whole number from 1 to ${FUNDING_HISTORY_PAGE_MAX}`);
  }

  let after: FundingHistoryCursor | null = null;
  if (query.cursor !== undefined) {
    after = typeof query.cursor === 'string' ? decodeFundingHistoryCursor(query.cursor) : null;
    if (after === null) problems.push('cursor is the nextCursor of the page before, as it was answered');
  }

  if (problems.length > 0) throw new RequestShapeError(problems);
  return { kinds: fundingHistoryKindsOf(groups ?? []), results, from, to, target, user, tx, order, limit, after };
}

// -------------------------------------------------------------- the notices

/** The most digits a row number of `notification_sends` has: a BIGINT's 19. */
const NOTICE_ID_DIGITS = 19;

/** What a notice's line id starts with. */
const NOTICE_ID_PREFIX = 'notice:';

/** A notice's line id, as {@link noticeLineId} writes it. */
const NOTICE_ID = /^notice:(\d{1,19})$/;

/** The largest row number, which no row passes. */
const NOTICE_ROW_MAX = '9223372036854775807';

/**
 * A notice's line id: `notice:` and the row's number, written with {@link NOTICE_ID_DIGITS} digits, so that two lines
 * of one moment compare as text as their rows do as numbers, which is the order the record pages by.
 */
export function noticeLineId(rowId: string): string {
  return `${NOTICE_ID_PREFIX}${rowId.padStart(NOTICE_ID_DIGITS, '0')}`;
}

/** A row of the record of notices, as a `notice` line: the system's, done once its channel took it. */
export function noticeLine(row: SentNoticeRow): FundingHistoryLine {
  const sent = row.state === 'sent';
  return {
    id: noticeLineId(row.id),
    kind: 'notice',
    at: row.at.toISOString(),
    node: null,
    stamp: null,
    amount: null,
    actor: { kind: 'system', name: FUNDING_HISTORY_SYSTEM_NAME },
    result: sent ? 'done' : 'failed',
    reason: sent ? null : (row.error ?? 'The channel did not take it.'),
    txHash: null,
    detail: {
      channel: row.channel,
      title: row.title,
      text: row.text,
      raisedAt: row.raisedAt.toISOString(),
      attempts: row.attempts,
      firstAt: row.firstAt.toISOString(),
    },
  };
}

/**
 * The record's cursor for a history cursor: the row itself for a notice's line. For another source's line, the notices
 * of its moment all sort above its id or all below it, so the cursor is that moment with the lowest row number when
 * they sort above it and the highest when they sort below it. The record then answers every one of them that comes
 * after the line in the order asked for, and none that comes before it, newest or oldest.
 */
function noticeCursorOf(cursor: FundingHistoryCursor): SentNoticeCursor {
  const own = NOTICE_ID.exec(cursor.id);
  if (own) return { at: cursor.at, id: BigInt(own[1]).toString() };
  return { at: cursor.at, id: cursor.id < NOTICE_ID_PREFIX ? '0' : NOTICE_ROW_MAX };
}

/** The notices' source of lines: the `SentNoticeStore`'s rows, read for the page, as `notice` lines. */
export class SentNoticeHistory implements FundingHistorySource {
  readonly kinds: readonly FundingHistoryKind[] = ['notice'];

  constructor(private readonly store: Pick<SentNoticeStore, 'page'>) {}

  async lines(query: FundingHistorySourceQuery): Promise<FundingHistoryLine[]> {
    if (!query.kinds.includes('notice')) return [];
    // A notice has no target and no transaction, and it is the admin's own, which the history calls "Auto top-up".
    if (query.target !== null || query.tx !== null) return [];
    if (query.user !== null && !FUNDING_HISTORY_SYSTEM_NAME.toLowerCase().includes(query.user.toLowerCase())) return [];
    let states: SentNoticeRow['state'][] | null = null;
    if (query.results !== null) {
      states = [];
      if (query.results.includes('done')) states.push('sent');
      if (query.results.includes('failed')) states.push('failed');
      if (states.length === 0) return [];
    }
    const after = query.after;
    const rows = await this.store.page({
      states,
      from: query.from,
      to: query.to,
      order: query.order,
      limit: query.limit,
      after: after === null ? null : noticeCursorOf(after),
    });
    return rows
      .map(noticeLine)
      .filter((line) => after === null || isAfter(line, after, query.order))
      .sort(compareFundingHistoryLines(query.order))
      .slice(0, query.limit);
  }
}

// -------------------------------------------------------------- the service

export interface FundingHistoryServiceDeps {
  /** The journals, the purchases and the audit log. */
  journals: FundingJournalHistory;
  /** The record of notices, or null where none is kept, and then no `notice` line shows. */
  notices: Pick<SentNoticeStore, 'page'> | null;
}

/**
 * The Funding page's History tab (docs/architecture/funding-history.md): one page of every funding action taken
 * through the admin. It asks each source that holds a kind asked for for one line more than the page, merges their
 * lines by moment then id, cuts the page, and answers the cursor of its last line while a line is left after it.
 */
export class FundingHistoryService {
  private readonly sources: readonly FundingHistorySource[];

  constructor(deps: FundingHistoryServiceDeps) {
    this.sources = deps.notices === null ? [deps.journals] : [deps.journals, new SentNoticeHistory(deps.notices)];
  }

  async page(request: FundingHistoryRequest): Promise<FundingHistoryView> {
    const query: FundingHistorySourceQuery = {
      kinds: request.kinds,
      results: request.results,
      from: request.from,
      to: request.to,
      target: request.target,
      user: request.user,
      tx: request.tx,
      order: request.order,
      // One more than the page, so a page that ends the history answers no cursor.
      limit: request.limit + 1,
      after: request.after,
    };
    const asked = this.sources.filter((source) => source.kinds.some((kind) => request.kinds.includes(kind)));
    const lines = (await Promise.all(asked.map((source) => source.lines(query))))
      .flat()
      .sort(compareFundingHistoryLines(request.order));
    const page = lines.slice(0, request.limit);
    const last = page.at(-1);
    return {
      lines: page,
      nextCursor:
        lines.length > request.limit && last !== undefined
          ? encodeFundingHistoryCursor({ at: new Date(last.at), id: last.id })
          : null,
    };
  }
}
