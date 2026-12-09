/**
 * The Funding page's History tab without a database: the service's merge and cut of its sources' lines and its
 * cursor, the notices' source over a record in memory, and the route's query checks behind the session. The
 * journals' own reads are `test/integration/fundingHistoryRepository.test.ts`. `pnpm test`.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';

import {
  FUNDING_HISTORY_KINDS,
  FUNDING_HISTORY_PATH,
  type FundingHistoryKind,
  type FundingHistoryLine,
  type FundingHistoryView,
  SESSION_COOKIE_NAME,
} from '@streaming-monorepo/web2-admin-common';
import express from 'express';

import { errorHandler } from '../../src/api/middleware/errorHandler.js';
import { createRequireAuth } from '../../src/api/middleware/requireAuth.js';
import { createFundingHistoryRouter } from '../../src/api/routes/fundingHistory.js';
import { AuthService } from '../../src/domain/auth/AuthService.js';
import { RequestShapeError } from '../../src/domain/errors/index.js';
import {
  decodeFundingHistoryCursor,
  encodeFundingHistoryCursor,
  type FundingHistoryRequest,
  FundingHistoryService,
  noticeLine,
  noticeLineId,
  readFundingHistoryQuery,
  SentNoticeHistory,
} from '../../src/domain/funding/FundingHistoryService.js';
import type { FundingHistorySource, FundingHistorySourceQuery } from '../../src/domain/funding/FundingHistoryStore.js';
import type { SentNoticeQuery, SentNoticeRow } from '../../src/domain/notifications/SentNoticeStore.js';

import {
  InMemoryCredentialRepository,
  InMemorySessionRepository,
  InMemoryUserRepository,
  TEST_SETUP,
} from './support/authFixtures.js';
import { InMemoryAuditLog } from './support/fakes.js';

const AT = '2026-11-30T12:00:00.000Z';

/** A line of a job paused, which the journals here answer, at a moment and with an id. */
function lineAt(at: string, id: string): FundingHistoryLine {
  return {
    id,
    kind: 'auto_topup_job',
    at,
    node: null,
    stamp: null,
    amount: null,
    actor: { kind: 'user', name: 'operator' },
    result: 'done',
    reason: null,
    txHash: null,
    detail: { job: 'alert', paused: true },
  };
}

/**
 * The journals over lines in memory, answering a query as a source has to: its lines in the order asked for, after the
 * cursor, `limit` at most. It keeps every query it was asked.
 */
class ListSource implements FundingHistorySource {
  readonly queries: FundingHistorySourceQuery[] = [];

  constructor(
    readonly kinds: readonly FundingHistoryKind[],
    private readonly all: FundingHistoryLine[],
  ) {}

  async lines(query: FundingHistorySourceQuery): Promise<FundingHistoryLine[]> {
    this.queries.push(query);
    const sign = query.order === 'newest' ? -1 : 1;
    const compare = (a: { at: string; id: string }, b: { at: string; id: string }) =>
      a.at === b.at ? (a.id === b.id ? 0 : sign * (a.id < b.id ? -1 : 1)) : sign * (a.at < b.at ? -1 : 1);
    const cursor = query.after;
    return this.all
      .filter((line) => cursor === null || compare(line, { at: cursor.at.toISOString(), id: cursor.id }) > 0)
      .sort(compare)
      .slice(0, query.limit);
  }
}

/** A record of notices in memory, paged as its port says: by `at`, then by the row's number. */
class FakeSentNotices {
  readonly queries: SentNoticeQuery[] = [];

  constructor(private readonly rows: SentNoticeRow[]) {}

  async page(query: SentNoticeQuery): Promise<SentNoticeRow[]> {
    this.queries.push(query);
    const sign = query.order === 'newest' ? -1 : 1;
    const compare = (a: { at: Date; id: string }, b: { at: Date; id: string }) => {
      const at = a.at.getTime() - b.at.getTime();
      return at !== 0 ? sign * Math.sign(at) : sign * Math.sign(Number(BigInt(a.id) - BigInt(b.id)));
    };
    const after = query.after;
    return this.rows
      .filter((row) => query.states === null || query.states.includes(row.state))
      .filter((row) => after === null || compare(row, after) > 0)
      .sort(compare)
      .slice(0, query.limit);
  }
}

function noticeRow(id: string, at: string, over: Partial<SentNoticeRow> = {}): SentNoticeRow {
  return {
    id,
    channel: 'telegram',
    title: 'Stamp top-ups coming up',
    text: 'Two stamps are due for a top-up.',
    subjects: ['coming:0xaa'],
    raisedAt: new Date('2026-11-30T11:59:00.000Z'),
    state: 'sent',
    error: null,
    attempts: 1,
    firstAt: new Date(at),
    at: new Date(at),
    ...over,
  };
}

const JOURNAL_KINDS = FUNDING_HISTORY_KINDS.filter((kind) => kind !== 'notice');
const N1 = noticeLineId('1');
const N2 = noticeLineId('2');

function request(over: Partial<FundingHistoryRequest> = {}): FundingHistoryRequest {
  return {
    kinds: [...FUNDING_HISTORY_KINDS],
    results: null,
    from: null,
    to: null,
    target: null,
    user: null,
    tx: null,
    order: 'newest',
    limit: 50,
    after: null,
    ...over,
  };
}

/** Reads every page of the history, each through the cursor of the one before, and answers the pages' line ids. */
async function readAll(service: FundingHistoryService, over: Partial<FundingHistoryRequest>): Promise<string[][]> {
  const pages: string[][] = [];
  let cursor: string | null = null;
  do {
    const after: FundingHistoryRequest['after'] = cursor === null ? null : decodeFundingHistoryCursor(cursor);
    const view: FundingHistoryView = await service.page(request({ ...over, after }));
    pages.push(view.lines.map((line) => line.id));
    cursor = view.nextCursor;
  } while (cursor !== null && pages.length < 20);
  return pages;
}

describe("the history's pages", () => {
  // The journals' lines and the notices interleave, and at 12:00:03 audit:7 < notice:… < stamp:a as text.
  const journals = new ListSource(JOURNAL_KINDS, [
    lineAt('2026-11-30T12:00:05.000Z', 'transfer:b'),
    lineAt('2026-11-30T12:00:03.000Z', 'audit:7'),
    lineAt('2026-11-30T12:00:03.000Z', 'stamp:a'),
    lineAt('2026-11-30T12:00:01.000Z', 'chequebook:c'),
  ]);
  const notices = new FakeSentNotices([
    noticeRow('1', '2026-11-30T12:00:04.000Z'),
    noticeRow('2', '2026-11-30T12:00:03.000Z'),
  ]);
  const service = new FundingHistoryService({ journals, notices });

  it('merges the sources by moment, then by id as text, the newest first, and cuts the pages', async () => {
    assert.deepEqual(await readAll(service, { limit: 2 }), [
      ['transfer:b', N1],
      ['stamp:a', N2],
      ['audit:7', 'chequebook:c'],
    ]);
  });

  it('reads them the other way round for the oldest first, no line on two pages', async () => {
    assert.deepEqual(await readAll(service, { limit: 4, order: 'oldest' }), [
      ['chequebook:c', 'audit:7', N2, 'stamp:a'],
      [N1, 'transfer:b'],
    ]);
  });

  it('answers no cursor on a page that ends the history, though it is full', async () => {
    const view = await service.page(request({ limit: 6 }));
    assert.equal(view.lines.length, 6);
    assert.equal(view.nextCursor, null);
    assert.notEqual((await service.page(request({ limit: 5 }))).nextCursor, null);
  });

  it('asks each source for one line more than the page, and no source for none of its kinds', async () => {
    journals.queries.length = 0;
    notices.queries.length = 0;
    await service.page(request({ limit: 3, kinds: ['notice'] }));
    assert.equal(journals.queries.length, 0);
    assert.deepEqual(
      notices.queries.map((query) => query.limit),
      [4],
    );
    await service.page(request({ limit: 3, kinds: ['wallet_send'] }));
    assert.equal(notices.queries.length, 1);
    assert.deepEqual(
      journals.queries.map((query) => query.limit),
      [4],
    );
  });

  it('asks the journals for the searches as they came', async () => {
    journals.queries.length = 0;
    await service.page(request({ kinds: ['wallet_send'], target: 'Node 1', user: 'ada', tx: '0xAB' }));
    assert.deepEqual(
      journals.queries.map(({ target, user, tx }) => ({ target, user, tx })),
      [{ target: 'Node 1', user: 'ada', tx: '0xAB' }],
    );
  });

  it('shows no notice where no record is kept', async () => {
    const without = new FundingHistoryService({ journals, notices: null });
    assert.deepEqual(await readAll(without, { limit: 10 }), [['transfer:b', 'stamp:a', 'audit:7', 'chequebook:c']]);
  });
});

describe("the history's cursor", () => {
  it('reads back what it wrote', () => {
    const cursor = { at: new Date(AT), id: 'transfer:0b6c6f2e-6d8e-4c3a-9d55-4b9f0f3d1a11' };
    assert.deepEqual(decodeFundingHistoryCursor(encodeFundingHistoryCursor(cursor)), cursor);
  });

  it('refuses a text it did not write', () => {
    const written = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    for (const text of [
      '',
      'not a cursor!',
      written('a string'),
      written({ at: AT }),
      written({ at: '2026-11-30', id: 'audit:1' }),
      written({ at: 'yesterday', id: 'audit:1' }),
      written({ at: AT, id: '' }),
      written({ at: AT, id: 'audit: 1' }),
      written({ at: AT, id: 'x'.repeat(201) }),
      Buffer.from('{not json').toString('base64url'),
    ]) {
      assert.equal(decodeFundingHistoryCursor(text), null, text);
    }
  });
});

function sourceQuery(over: Partial<FundingHistorySourceQuery> = {}): FundingHistorySourceQuery {
  return {
    kinds: ['notice'],
    results: null,
    from: null,
    to: null,
    target: null,
    user: null,
    tx: null,
    order: 'newest',
    limit: 10,
    after: null,
    ...over,
  };
}

describe("the notices' source", () => {
  it("answers a row as a notice line: the system's, done once its channel took it, its details whole", () => {
    assert.deepEqual(noticeLine(noticeRow('42', AT, { attempts: 3, firstAt: new Date('2026-11-30T11:59:30.000Z') })), {
      id: 'notice:0000000000000000042',
      kind: 'notice',
      at: AT,
      node: null,
      stamp: null,
      amount: null,
      actor: { kind: 'system', name: 'Auto top-up' },
      result: 'done',
      reason: null,
      txHash: null,
      detail: {
        channel: 'telegram',
        title: 'Stamp top-ups coming up',
        text: 'Two stamps are due for a top-up.',
        raisedAt: '2026-11-30T11:59:00.000Z',
        attempts: 3,
        firstAt: '2026-11-30T11:59:30.000Z',
      },
    });
    const failed = noticeLine(noticeRow('43', AT, { state: 'failed', error: 'Telegram answered with status 401.' }));
    assert.equal(failed.result, 'failed');
    assert.equal(failed.reason, 'Telegram answered with status 401.');
  });

  it('writes the row number so that ids compare as text as the rows do as numbers', () => {
    assert.ok(noticeLineId('9') < noticeLineId('10'));
    assert.ok(noticeLineId('99') < noticeLineId('100'));
  });

  it('asks the record for the states of the results asked for, and reads nothing for pending or unknown alone', async () => {
    const store = new FakeSentNotices([noticeRow('1', AT)]);
    const source = new SentNoticeHistory(store);
    await source.lines(sourceQuery({ results: ['done', 'pending'] }));
    await source.lines(sourceQuery({ results: ['failed'] }));
    assert.deepEqual(await source.lines(sourceQuery({ results: ['pending', 'unknown'] })), []);
    assert.deepEqual(await source.lines(sourceQuery({ kinds: ['wallet_send'] })), []);
    assert.deepEqual(
      store.queries.map((query) => query.states),
      [['sent'], ['failed']],
    );
  });

  it('answers no notice for a target or a transaction, nor for a user the system is not, and reads nothing for them', async () => {
    const store = new FakeSentNotices([noticeRow('1', AT)]);
    const source = new SentNoticeHistory(store);
    assert.deepEqual(await source.lines(sourceQuery({ target: 'Node 1' })), []);
    assert.deepEqual(await source.lines(sourceQuery({ tx: '0x' })), []);
    assert.deepEqual(await source.lines(sourceQuery({ user: 'ada' })), []);
    assert.equal(store.queries.length, 0);
    const found = await source.lines(sourceQuery({ user: 'TOP-UP' }));
    assert.deepEqual(
      found.map((line) => line.id),
      [noticeLineId('1')],
    );
  });

  it('pages the notices of one moment in the order of their rows, past 9 and 10', async () => {
    const store = new FakeSentNotices([noticeRow('9', AT), noticeRow('10', AT), noticeRow('11', AT)]);
    const service = new FundingHistoryService({ journals: new ListSource([], []), notices: store });
    assert.deepEqual(await readAll(service, { limit: 1 }), [
      [noticeLineId('11')],
      [noticeLineId('10')],
      [noticeLineId('9')],
    ]);
  });

  describe("on a cursor on another source's line at the moment of some notices", () => {
    const T = new Date(AT);
    const BEFORE = new Date(T.getTime() - 1000);
    const LATER = new Date(T.getTime() + 1000);
    // Two notices at T, and one a second either side of it.
    const rows = () => [
      noticeRow('1', BEFORE.toISOString()),
      noticeRow('2', AT),
      noticeRow('3', AT),
      noticeRow('4', LATER.toISOString()),
    ];
    // As text, notice: sorts after these sources' ids and before those.
    const SORT_BEFORE = ['audit:17', 'archive-purchase:0b6c6f2e-6d8e-4c3a-9d55-4b9f0f3d1a11'];
    const SORT_AFTER = [
      'purchase:0b6c6f2e-6d8e-4c3a-9d55-4b9f0f3d1a11',
      'stamp:0b6c6f2e-6d8e-4c3a-9d55-4b9f0f3d1a11',
      'transfer:0b6c6f2e-6d8e-4c3a-9d55-4b9f0f3d1a11',
    ];

    async function read(order: 'newest' | 'oldest', id: string) {
      const store = new FakeSentNotices(rows());
      const found = await new SentNoticeHistory(store).lines(sourceQuery({ order, after: { at: T, id } }));
      return { asked: store.queries[0].after, ids: found.map((line) => line.id) };
    }

    it('newest first, leaves every notice of that moment still to come after a line that sorts after them', async () => {
      for (const id of SORT_AFTER) {
        assert.deepEqual(
          await read('newest', id),
          {
            asked: { at: T, id: '9223372036854775807' },
            ids: [noticeLineId('3'), noticeLineId('2'), noticeLineId('1')],
          },
          id,
        );
      }
    });

    it('newest first, leaves none of them after a line that sorts before them', async () => {
      for (const id of SORT_BEFORE) {
        assert.deepEqual(await read('newest', id), { asked: { at: T, id: '0' }, ids: [noticeLineId('1')] }, id);
      }
    });

    it('oldest first, leaves none of them after a line that sorts after them', async () => {
      for (const id of SORT_AFTER) {
        assert.deepEqual(
          await read('oldest', id),
          { asked: { at: T, id: '9223372036854775807' }, ids: [noticeLineId('4')] },
          id,
        );
      }
    });

    it('oldest first, leaves every one of them still to come after a line that sorts before them', async () => {
      for (const id of SORT_BEFORE) {
        assert.deepEqual(
          await read('oldest', id),
          { asked: { at: T, id: '0' }, ids: [noticeLineId('2'), noticeLineId('3'), noticeLineId('4')] },
          id,
        );
      }
    });
  });

  it("keeps the notices of a moment on their side of another source's line, newest and oldest", async () => {
    // At one moment: audit:1 < notice:… < transfer:x, as text.
    const store = new FakeSentNotices([noticeRow('5', AT)]);
    const journals = new ListSource(JOURNAL_KINDS, [lineAt(AT, 'audit:1'), lineAt(AT, 'transfer:x')]);
    const service = new FundingHistoryService({ journals, notices: store });
    const N5 = noticeLineId('5');
    assert.deepEqual(await readAll(service, { limit: 1 }), [['transfer:x'], [N5], ['audit:1']]);
    assert.deepEqual(await readAll(service, { limit: 1, order: 'oldest' }), [['audit:1'], [N5], ['transfer:x']]);
  });
});

describe("the history's query", () => {
  it('reads every value, and leaves out what is not asked for', () => {
    assert.deepEqual(readFundingHistoryQuery({}), request());
    const read = readFundingHistoryQuery({
      group: 'chequebook_deposit,chequebook_withdraw,notification',
      result: 'failed,unknown',
      from: '2026-11-01',
      to: '2026-11-30T12:00:00+01:00',
      target: '  Node 1  ',
      user: 'ada',
      tx: `${'0xAB'.padEnd(100, 'c')}   `,
      order: 'oldest',
      limit: '200',
      cursor: encodeFundingHistoryCursor({ at: new Date(AT), id: 'audit:3' }),
      other: 'passed over',
    });
    assert.deepEqual(read, {
      kinds: ['chequebook_deposit', 'chequebook_withdraw', 'contract_deposit', 'notice', 'test_notice'],
      results: ['failed', 'unknown'],
      from: new Date('2026-11-01T00:00:00.000Z'),
      to: new Date('2026-11-30T11:00:00.000Z'),
      target: 'Node 1',
      user: 'ada',
      // 100 characters once trimmed, the most a search holds.
      tx: '0xAB'.padEnd(100, 'c'),
      order: 'oldest',
      limit: 200,
      after: { at: new Date(AT), id: 'audit:3' },
    });
    assert.deepEqual(readFundingHistoryQuery({ target: '', user: '   ', tx: '\t' }), request());
  });

  it('refuses each value outside it, a sentence each', () => {
    assert.throws(
      () =>
        readFundingHistoryQuery({
          group: 'wallet,spam',
          result: 'done,',
          from: '30/11/2026',
          to: ['2026-11-01', '2026-11-02'],
          target: 'x'.repeat(101),
          user: ['ada', 'grace'],
          tx: { hash: '0x' },
          order: 'random',
          limit: '201',
          cursor: 'nope',
        }),
      (error: { problems?: string[] }) => {
        assert.deepEqual(error.problems, [
          'group is one or more of wallet, buy, topup, dilute, chequebook_deposit, chequebook_withdraw, added, auto_topup, notification, joined by commas',
          'result is one or more of pending, done, failed, unknown, joined by commas',
          'from is a moment in ISO 8601, such as 2026-11-30T12:00:00Z',
          'to is a moment in ISO 8601, such as 2026-11-30T12:00:00Z',
          'target is a text of up to 100 characters',
          'user is a text of up to 100 characters',
          'tx is a text of up to 100 characters',
          'order is newest or oldest',
          'limit is a whole number from 1 to 200',
          'cursor is the nextCursor of the page before, as it was answered',
        ]);
        return true;
      },
    );
    for (const limit of ['0', '-1', '1.5', 'ten', '']) {
      assert.throws(() => readFundingHistoryQuery({ limit }), RequestShapeError, limit);
    }
  });

  it('reads each chequebook move as a group of its own, and no longer knows one chequebook group', () => {
    assert.deepEqual(readFundingHistoryQuery({ group: 'chequebook_deposit' }).kinds, [
      'chequebook_deposit',
      'contract_deposit',
    ]);
    assert.deepEqual(readFundingHistoryQuery({ group: 'chequebook_withdraw' }).kinds, ['chequebook_withdraw']);
    assert.throws(() => readFundingHistoryQuery({ group: 'chequebook' }), RequestShapeError);
  });
});

describe('GET /api/funding/history', () => {
  const PASSWORD = 'a-long-enough-password';
  let server: http.Server;
  let url: string;
  let cookie: string;
  const asked: FundingHistoryRequest[] = [];

  before(async () => {
    const users = new InMemoryUserRepository();
    const sessions = new InMemorySessionRepository(users);
    const audit = new InMemoryAuditLog();
    const auth = new AuthService(users, sessions, new InMemoryCredentialRepository(users, sessions), audit);
    await auth.addUser(TEST_SETUP, 'owner', PASSWORD);
    const { token } = await auth.signIn({ username: 'owner', password: PASSWORD, ip: '127.0.0.1', userAgent: null });
    cookie = `${SESSION_COOKIE_NAME}=${token}`;

    const history = {
      async page(read: FundingHistoryRequest): Promise<FundingHistoryView> {
        asked.push(read);
        return { lines: [lineAt(AT, 'audit:1')], nextCursor: null };
      },
    };
    const app = express();
    app.use(FUNDING_HISTORY_PATH, createFundingHistoryRouter({ history, requireAuth: createRequireAuth(auth) }));
    app.use(errorHandler);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('test server did not report a port');
    url = `http://127.0.0.1:${address.port}`;
  });

  after(
    () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  );

  const get = (search: string, signedIn = true) =>
    fetch(`${url}${FUNDING_HISTORY_PATH}${search}`, { headers: signedIn ? { cookie } : {} });

  it('answers 401 without a session, and asks nothing', async () => {
    const res = await get('?group=wallet', false);
    assert.equal(res.status, 401);
    assert.equal(asked.length, 0);
  });

  it('answers the page of what the query asks for', async () => {
    const res = await get('?group=wallet&result=done&target=Node%201&user=ada&tx=0xab&order=oldest&limit=20');
    assert.equal(res.status, 200);
    assert.deepEqual(((await res.json()) as FundingHistoryView).lines, [lineAt(AT, 'audit:1')]);
    assert.deepEqual(
      asked.at(-1),
      request({
        kinds: ['wallet_send'],
        results: ['done'],
        target: 'Node 1',
        user: 'ada',
        tx: '0xab',
        order: 'oldest',
        limit: 20,
      }),
    );
  });

  it('answers 400 validation_error with a sentence for each bad value, a value given twice among them', async () => {
    const count = asked.length;
    const res = await get('?group=wallet&group=buy&limit=0');
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), {
      error: 'validation_error',
      errors: [
        'group is one or more of wallet, buy, topup, dilute, chequebook_deposit, chequebook_withdraw, added, auto_topup, notification, joined by commas',
        'limit is a whole number from 1 to 200',
      ],
    });
    assert.equal(asked.length, count);
  });

  it('answers 400 for the one chequebook group the filter had before', async () => {
    const count = asked.length;
    const res = await get('?group=chequebook');
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { error: string }).error, 'validation_error');
    assert.equal(asked.length, count);
  });
});
