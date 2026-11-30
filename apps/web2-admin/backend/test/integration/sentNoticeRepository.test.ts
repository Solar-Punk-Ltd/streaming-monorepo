/**
 * Migration 037's `notification_sends` against the real database, through the repository the notification dispatcher
 * records every try of a notice with: the merge rule, the two states, the range, both orders, the cursor and ties on
 * one moment, two tries at once, and the table's checks. Needs Postgres, like the rest of this suite; `DATABASE_URL`
 * overrides the connection.
 *
 * Every row it writes is in the suite's throwaway database; it empties the table before each test.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';

import { NOTIFICATION_WAIT_SECONDS } from '@streaming-monorepo/web2-admin-common';

import { Database } from '../../src/domain/Database.js';
import { SentNoticeRepository, sentNoticeLockName } from '../../src/domain/notifications/SentNoticeRepository.js';
import type { SentNoticeQuery, SentNoticeRow, SentNoticeTry } from '../../src/domain/notifications/SentNoticeStore.js';

import { releaseStack, requireStack, stack } from './helpers.js';

let database: Database;
let store: SentNoticeRepository;

/** A moment with milliseconds of its own, so every comparison below holds to the millisecond. */
const T0 = new Date('2026-11-30T10:00:00.123Z');
const SUBJECTS = ['auto-top-up/warning/wallet_xbzz/', 'auto-top-up/warning/topup_failed/0x01'];
const DOWN = 'The telegram service answered 500: down for the test.';

function minutesOn(minutes: number): Date {
  return new Date(T0.getTime() + minutes * 60 * 1000);
}

function tried(over: Partial<SentNoticeTry> = {}): SentNoticeTry {
  return {
    channel: 'telegram',
    title: 'Stamp auto top-up: 2 new warnings',
    text: 'The brand wallet holds 1 xBZZ.',
    subjects: SUBJECTS,
    raisedAt: T0,
    at: T0,
    error: null,
    ...over,
  };
}

function query(over: Partial<SentNoticeQuery> = {}): SentNoticeQuery {
  return { states: null, from: null, to: null, order: 'newest', limit: 50, after: null, ...over };
}

/** Every row, the newest first, with no id. */
async function rows(): Promise<Omit<SentNoticeRow, 'id'>[]> {
  return (await store.page(query({ limit: 1000 }))).map(({ id: _id, ...row }) => row);
}

before(async () => {
  await requireStack();
  database = new Database(stack().databaseUrl);
  store = new SentNoticeRepository(database.pool);
});

after(async () => {
  if (database) await database.close();
  await releaseStack();
});

beforeEach(async () => {
  await database.pool.query('DELETE FROM notification_sends');
});

describe('the record of sent notices, in Postgres: the merge rule', () => {
  it('makes a row of a first try, sent or failed with its reason', async () => {
    await store.recordTry(tried({ channel: 'email' }));
    await store.recordTry(tried({ error: DOWN, at: minutesOn(1) }));

    assert.deepEqual(await rows(), [
      {
        channel: 'telegram',
        title: 'Stamp auto top-up: 2 new warnings',
        text: 'The brand wallet holds 1 xBZZ.',
        subjects: SUBJECTS,
        raisedAt: T0,
        state: 'failed',
        error: DOWN,
        attempts: 1,
        firstAt: minutesOn(1),
        at: minutesOn(1),
      },
      {
        channel: 'email',
        title: 'Stamp auto top-up: 2 new warnings',
        text: 'The brand wallet holds 1 xBZZ.',
        subjects: SUBJECTS,
        raisedAt: T0,
        state: 'sent',
        error: null,
        attempts: 1,
        firstAt: T0,
        at: T0,
      },
    ]);
  });

  it("counts a failed try on the channel's latest row of the same subjects, in any order, while it failed, and turns it sent once taken", async () => {
    await store.recordTry(tried({ error: DOWN }));
    await store.recordTry(
      tried({
        title: 'Stamp auto top-up: 2 warnings',
        text: 'Raised then. The brand wallet holds 1 xBZZ.',
        subjects: [...SUBJECTS].reverse(),
        raisedAt: minutesOn(10),
        at: minutesOn(10),
        error: 'The telegram service did not answer.',
      }),
    );
    assert.deepEqual(await rows(), [
      {
        channel: 'telegram',
        title: 'Stamp auto top-up: 2 warnings',
        text: 'Raised then. The brand wallet holds 1 xBZZ.',
        subjects: SUBJECTS,
        raisedAt: minutesOn(10),
        state: 'failed',
        error: 'The telegram service did not answer.',
        attempts: 2,
        firstAt: T0,
        at: minutesOn(10),
      },
    ]);

    await store.recordTry(tried({ at: minutesOn(20) }));
    const all = await rows();
    assert.equal(all.length, 1);
    assert.equal(all[0]?.state, 'sent');
    assert.equal(all[0]?.error, null);
    assert.equal(all[0]?.attempts, 3);
    assert.deepEqual(all[0]?.firstAt, T0);
    assert.deepEqual(all[0]?.at, minutesOn(20));
  });

  it('makes a new row after a sent one, for other subjects, and on another channel', async () => {
    await store.recordTry(tried());
    await store.recordTry(tried({ at: minutesOn(24 * 60) }));
    await store.recordTry(tried({ subjects: ['auto-top-up/coming/0x01'], error: DOWN, at: minutesOn(24 * 60 + 1) }));
    await store.recordTry(tried({ subjects: SUBJECTS, error: DOWN, at: minutesOn(24 * 60 + 2) }));
    await store.recordTry(
      tried({ channel: 'email', error: 'The email service answered 401.', at: minutesOn(24 * 60 + 3) }),
    );

    assert.deepEqual(
      (await rows()).map((row) => [row.channel, row.state, row.attempts, row.subjects.length]),
      [
        ['email', 'failed', 1, 2],
        ['telegram', 'failed', 1, 2],
        ['telegram', 'failed', 1, 1],
        ['telegram', 'sent', 1, 2],
        ['telegram', 'sent', 1, 2],
      ],
    );
  });

  it('keeps one row for each of two notices tried in turn on one channel, in either order, and turns each sent when taken', async () => {
    const coming = ['auto-top-up/coming/0x01'];
    await store.recordTry(tried({ subjects: coming, error: DOWN, at: T0 }));
    await store.recordTry(tried({ subjects: SUBJECTS, error: DOWN, at: minutesOn(1) }));
    await store.recordTry(tried({ subjects: coming, error: DOWN, at: minutesOn(10) }));
    await store.recordTry(tried({ subjects: SUBJECTS, error: DOWN, at: minutesOn(11) }));
    await store.recordTry(tried({ subjects: SUBJECTS, at: minutesOn(20) }));
    await store.recordTry(tried({ subjects: coming, at: minutesOn(21) }));

    assert.deepEqual(
      (await rows()).map((row) => [row.subjects, row.state, row.attempts, row.firstAt, row.at]),
      [
        [coming, 'sent', 3, T0, minutesOn(21)],
        [SUBJECTS, 'sent', 3, minutesOn(1), minutesOn(20)],
      ],
    );
  });

  it("makes a new row for a try a day or more after its row's last try, and counts one just under a day", async () => {
    const underADay = new Date(T0.getTime() + NOTIFICATION_WAIT_SECONDS * 1000 - 1000);
    const aDayOn = new Date(underADay.getTime() + NOTIFICATION_WAIT_SECONDS * 1000);
    await store.recordTry(tried({ error: DOWN, at: T0 }));
    await store.recordTry(tried({ error: DOWN, at: underADay }));
    await store.recordTry(tried({ error: DOWN, at: aDayOn }));

    assert.deepEqual(
      (await rows()).map((row) => [row.attempts, row.firstAt, row.at]),
      [
        [1, aDayOn, aDayOn],
        [2, T0, underADay],
      ],
    );
  });

  it('takes a notice of fewer or more subjects for another notice, and the same ones repeated for the same', async () => {
    await store.recordTry(tried({ error: DOWN, at: T0 }));
    await store.recordTry(tried({ subjects: [SUBJECTS[0]!], error: DOWN, at: minutesOn(1) }));
    await store.recordTry(tried({ subjects: [...SUBJECTS, 'auto-top-up/coming/0x01'], error: DOWN, at: minutesOn(2) }));
    await store.recordTry(
      tried({ subjects: [SUBJECTS[1]!, SUBJECTS[0]!, SUBJECTS[0]!], error: DOWN, at: minutesOn(3) }),
    );

    assert.deepEqual(
      (await rows()).map((row) => [row.subjects.length, row.attempts, row.at]),
      [
        [2, 2, minutesOn(3)],
        [3, 1, minutesOn(2)],
        [1, 1, minutesOn(1)],
      ],
    );
  });

  it('never moves the last try to before the first', async () => {
    await store.recordTry(tried({ error: DOWN, at: minutesOn(10) }));
    await store.recordTry(tried({ error: DOWN, at: T0 }));
    const all = await rows();
    assert.equal(all[0]?.attempts, 2);
    assert.deepEqual(all[0]?.firstAt, minutesOn(10));
    assert.deepEqual(all[0]?.at, minutesOn(10));
  });

  it('waits while another try holds the channel, and counts on the row that one left', async () => {
    const holder = await database.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtext($1))', [sentNoticeLockName('telegram')]);
      let settled = false;
      const waiting = store.recordTry(tried({ error: DOWN, at: minutesOn(1) })).finally(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(settled, false, 'the try waits for the channel');
      await holder.query(
        `INSERT INTO notification_sends (channel, title, body, subjects, raised_at, state, error, first_at, at)
         VALUES ('telegram', 'The first try', 'Its text.', $1, $2, 'failed', $3, $2, $2)`,
        [SUBJECTS, T0, DOWN],
      );
      await holder.query('COMMIT');
      await waiting;
    } finally {
      holder.release();
    }
    const all = await rows();
    assert.equal(all.length, 1);
    assert.equal(all[0]?.attempts, 2);
    assert.deepEqual(all[0]?.firstAt, T0);
  });

  it('refuses what migration 037 holds a row to, and writes nothing of it', async () => {
    await assert.rejects(store.recordTry(tried({ title: '' })), /notification_sends_title_check/);
    await assert.rejects(store.recordTry(tried({ text: '' })), /notification_sends_body_check/);
    await assert.rejects(store.recordTry(tried({ error: '' })), /notification_sends_error_of_state/);
    await assert.rejects(store.recordTry(tried({ channel: 'pager' as never })), /notification_sends_channel_check/);
    assert.deepEqual(await rows(), []);
  });
});

describe('the record of sent notices, in Postgres: a page', () => {
  /** Six rows, two on each of three moments, failed and sent in turn, each of its own subject. */
  async function sixRows(): Promise<SentNoticeRow[]> {
    for (let index = 0; index < 6; index += 1) {
      await store.recordTry(
        tried({
          channel: index % 2 === 0 ? 'email' : 'telegram',
          subjects: [`subject-${index}`],
          error: index % 2 === 0 ? DOWN : null,
          at: minutesOn(Math.floor(index / 2) * 10),
        }),
      );
    }
    // So the planner reads the table as small as it is and sorts it, rather than reading the index in its order: the
    // order then holds by the query alone.
    await database.pool.query('ANALYZE notification_sends');
    return store.page(query({ order: 'oldest' }));
  }

  it('reads the states asked for, or both', async () => {
    await sixRows();
    assert.deepEqual(
      (await store.page(query({ states: ['failed'] }))).map((row) => row.state),
      ['failed', 'failed', 'failed'],
    );
    assert.deepEqual(
      (await store.page(query({ states: ['sent'] }))).map((row) => row.state),
      ['sent', 'sent', 'sent'],
    );
    assert.equal((await store.page(query({ states: ['sent', 'failed'] }))).length, 6);
    assert.equal((await store.page(query())).length, 6);
  });

  it('reads the range asked for: from its start, up to and not at its end', async () => {
    const all = await sixRows();
    const ranged = await store.page(query({ from: minutesOn(10), to: minutesOn(20), order: 'oldest' }));
    assert.deepEqual(
      ranged.map((row) => row.id),
      all.slice(2, 4).map((row) => row.id),
    );
    assert.equal((await store.page(query({ from: minutesOn(20) }))).length, 2);
    assert.equal((await store.page(query({ to: minutesOn(10) }))).length, 2);
  });

  it('reads the newest first or the oldest first, by the moment and then by the id', async () => {
    const all = await sixRows();
    const ids = all.map((row) => row.id);
    assert.deepEqual(
      all.map((row) => row.at),
      [T0, T0, minutesOn(10), minutesOn(10), minutesOn(20), minutesOn(20)],
    );
    assert.ok(Number(ids[0]) < Number(ids[1]), 'on one moment, the lower id first');
    assert.deepEqual(
      (await store.page(query({ order: 'newest' }))).map((row) => row.id),
      [...ids].reverse(),
    );
    assert.deepEqual(
      (await store.page(query({ order: 'newest', limit: 2 }))).map((row) => row.id),
      [ids[5], ids[4]],
    );
  });

  it('keeps every moment to the millisecond it was given, and pages on across rows a millisecond apart', async () => {
    const raised = new Date('2026-11-30T09:59:59.999Z');
    const first = new Date('2026-11-30T10:00:00.001Z');
    const next = new Date('2026-11-30T10:00:00.002Z');
    await store.recordTry(tried({ raisedAt: raised, at: first, error: DOWN }));
    const [made] = await store.page(query());
    assert.equal(made?.at.getTime(), first.getTime());
    assert.equal(made?.firstAt.getTime(), first.getTime());
    assert.equal(made?.raisedAt.getTime(), raised.getTime());

    await store.recordTry(tried({ raisedAt: first, at: next, error: DOWN }));
    const [counted] = await store.page(query());
    assert.equal(counted?.attempts, 2);
    assert.equal(counted?.at.getTime(), next.getTime());
    assert.equal(counted?.firstAt.getTime(), first.getTime());
    assert.equal(counted?.raisedAt.getTime(), first.getTime());

    // What Postgres holds is the millisecond itself, with no microseconds a cursor read back from a Date would miss.
    const held = await database.pool.query<{ micro: string }>(
      `SELECT (extract(microseconds FROM at)::bigint % 1000)::text AS micro FROM notification_sends
       UNION ALL
       SELECT (extract(microseconds FROM first_at)::bigint % 1000)::text FROM notification_sends`,
    );
    assert.deepEqual(
      held.rows.map((row) => row.micro),
      ['0', '0'],
    );

    // Three rows a millisecond apart, paged one at a time in both orders: each once, none skipped.
    await database.pool.query('DELETE FROM notification_sends');
    for (const [index, ms] of [1, 2, 3].entries()) {
      await store.recordTry(tried({ subjects: [`subject-${index}`], at: new Date(first.getTime() + ms - 1) }));
    }
    for (const order of ['newest', 'oldest'] as const) {
      const read: number[] = [];
      let after: SentNoticeQuery['after'] = null;
      for (let page = 0; page < 5; page += 1) {
        const [row] = await store.page(query({ order, limit: 1, after }));
        if (row === undefined) break;
        read.push(row.at.getTime());
        after = { at: row.at, id: row.id };
      }
      const moments = [0, 1, 2].map((ms) => first.getTime() + ms);
      assert.deepEqual(read, order === 'oldest' ? moments : [...moments].reverse(), `the ${order} first`);
    }
  });

  it('pages on from a cursor in both orders, ties on one moment included, never skipping or repeating a row', async () => {
    const all = await sixRows();
    for (const order of ['newest', 'oldest'] as const) {
      const expected = order === 'oldest' ? all.map((row) => row.id) : all.map((row) => row.id).reverse();
      const read: string[] = [];
      let after: SentNoticeQuery['after'] = null;
      for (let page = 0; page < 10; page += 1) {
        const rowsOfPage = await store.page(query({ order, limit: 2, after }));
        if (rowsOfPage.length === 0) break;
        read.push(...rowsOfPage.map((row) => row.id));
        const last = rowsOfPage[rowsOfPage.length - 1]!;
        after = { at: last.at, id: last.id };
      }
      assert.deepEqual(read, expected, `the ${order} first`);
    }

    // A cursor in the middle of a tie: the other row of that same moment comes next.
    assert.deepEqual(
      (await store.page(query({ order: 'oldest', limit: 1, after: { at: all[2]!.at, id: all[2]!.id } }))).map(
        (row) => row.id,
      ),
      [all[3]!.id],
    );
    assert.deepEqual(
      (await store.page(query({ order: 'newest', limit: 1, after: { at: all[3]!.at, id: all[3]!.id } }))).map(
        (row) => row.id,
      ),
      [all[2]!.id],
    );
  });
});
