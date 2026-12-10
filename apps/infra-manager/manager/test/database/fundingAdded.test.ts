/**
 * The batches and chequebooks the web2 admin added by hand, `funding_added_batches` and `funding_added_chequebooks` of
 * migrations 059 and 060, against a real PostgreSQL.
 *
 * `pnpm test:database` in manager/, or on its own with CHEQUEBOOK_TEST_PG_PORT set.
 *
 * What only the database can show: that a row comes back as it was written, its comment included, in the order the
 * items were added; that an item is listed once and a second insert writes nothing; that a comment is set and cleared
 * on a listed item alone, leaving its label and the other rows as they were; that a removal deletes the row; and that
 * the columns refuse a row the service would never write, an empty or long comment among them.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { afterEach, beforeEach, describe, it } from 'node:test';

import pg, { type Pool } from 'pg';

import { type FundingAddedRow, PostgresFundingAddedStore } from '../../src/domain/funding/FundingAddedRepository.js';

const port = Number(process.env.CHEQUEBOOK_TEST_PG_PORT);
const connection = {
  host: '127.0.0.1',
  port,
  user: 'postgres',
  database: 'chequebook_test',
  connectionTimeoutMillis: 10000,
};

const BATCH = `0x${'c3'.repeat(32)}`;
const OTHER_BATCH = `0x${'d4'.repeat(32)}`;
const CHEQUEBOOK = '0x3333333333333333333333333333333333333333';
const OTHER_CHEQUEBOOK = '0x1111111111111111111111111111111111111111';
const ADDED_AT = new Date('2026-12-10T10:00:00.000Z');
const LATER = new Date('2026-12-10T10:05:00.000Z');

function row(id: string, over: Partial<FundingAddedRow> = {}): FundingAddedRow {
  return { id, label: 'Chat', comment: null, addedAt: ADDED_AT, addedBy: 'alice', ...over };
}

describe(
  'the added batches and chequebooks tables, in isolated PostgreSQL',
  {
    skip: !Number.isInteger(port) || port < 1 || port > 65535,
  },
  () => {
    let admin: Pool;
    let pool: Pool;
    let schema: string;
    let store: PostgresFundingAddedStore;

    async function migrate(target: Pool): Promise<void> {
      const directory = new URL('../../src/migrations/', import.meta.url);
      const names = (await readdir(directory)).filter((name) => name.endsWith('.sql')).sort();
      for (const name of names) {
        await target.query(await readFile(new URL(name, directory), 'utf8'));
      }
    }

    beforeEach(async () => {
      schema = `added_${randomBytes(8).toString('hex')}`;
      admin = new pg.Pool(connection);
      await admin.query(`CREATE SCHEMA ${schema}`);
      pool = new pg.Pool({ ...connection, max: 4, options: `-c search_path=${schema}` });
      store = new PostgresFundingAddedStore(pool);
      await migrate(pool);
    });

    afterEach(async () => {
      await pool?.end();
      if (admin) {
        await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
        await admin.end();
      }
    });

    it('lists the batches as written, comments included, in the order they were added, each once', async () => {
      assert.equal(await store.insertBatch(row(OTHER_BATCH, { addedAt: LATER, comment: 'Gateway batch' })), true);
      assert.equal(await store.insertBatch(row(BATCH)), true);
      assert.equal(await store.insertBatch(row(BATCH, { label: 'Again' })), false);
      assert.deepEqual(await store.batches(), [
        row(BATCH),
        row(OTHER_BATCH, { addedAt: LATER, comment: 'Gateway batch' }),
      ]);
    });

    it('sets and clears the comment of a listed batch alone, and answers null for one not listed', async () => {
      await store.insertBatch(row(BATCH));
      await store.insertBatch(row(OTHER_BATCH, { comment: 'Untouched' }));
      assert.deepEqual(await store.setBatchComment(BATCH, 'Paid by the events team'), {
        ...row(BATCH),
        comment: 'Paid by the events team',
      });
      assert.deepEqual(
        (await store.batches()).map((each) => [each.id, each.label, each.comment]),
        [
          [BATCH, 'Chat', 'Paid by the events team'],
          [OTHER_BATCH, 'Chat', 'Untouched'],
        ],
      );
      assert.equal((await store.setBatchComment(BATCH, null))?.comment, null);
      assert.equal(await store.setBatchComment(`0x${'e5'.repeat(32)}`, 'x'), null);
      assert.equal(await store.deleteBatch(BATCH), true);
      assert.equal(await store.setBatchComment(BATCH, 'x'), null);
    });

    it('lists, comments on and removes a chequebook the same way', async () => {
      assert.equal(await store.insertChequebook(row(CHEQUEBOOK, { label: 'Viewer', comment: 'First' })), true);
      assert.equal(await store.insertChequebook(row(CHEQUEBOOK)), false);
      await store.insertChequebook(row(OTHER_CHEQUEBOOK, { addedAt: LATER }));
      assert.deepEqual(await store.setChequebookComment(CHEQUEBOOK, 'Second viewer'), {
        ...row(CHEQUEBOOK, { label: 'Viewer' }),
        comment: 'Second viewer',
      });
      assert.equal((await store.setChequebookComment(CHEQUEBOOK, null))?.comment, null);
      assert.equal((await store.chequebooks())[1]?.comment, null);
      assert.equal(await store.setChequebookComment('0x2222222222222222222222222222222222222222', 'x'), null);
      assert.equal(await store.deleteChequebook(CHEQUEBOOK), true);
      assert.deepEqual(
        (await store.chequebooks()).map((each) => each.id),
        [OTHER_CHEQUEBOOK],
      );
    });

    it('refuses a comment the service would never write, on either table, even from a write that skipped it', async () => {
      await store.insertBatch(row(BATCH));
      await store.insertChequebook(row(CHEQUEBOOK));
      await assert.rejects(store.setBatchComment(BATCH, ''), /check/i);
      await assert.rejects(store.setBatchComment(BATCH, 'x'.repeat(121)), /check/i);
      await assert.rejects(store.setChequebookComment(CHEQUEBOOK, ''), /check/i);
      await assert.rejects(store.setChequebookComment(CHEQUEBOOK, 'x'.repeat(121)), /check/i);
      await assert.rejects(store.insertBatch(row(OTHER_BATCH, { comment: '' })), /check/i);
      await assert.rejects(store.insertChequebook(row(OTHER_CHEQUEBOOK, { comment: 'x'.repeat(121) })), /check/i);
      assert.equal((await store.setBatchComment(BATCH, 'x'.repeat(120)))?.comment?.length, 120);
      assert.equal((await store.batches()).map((each) => each.id).join(), BATCH, 'a refused insert writes no row');
    });
  },
);
