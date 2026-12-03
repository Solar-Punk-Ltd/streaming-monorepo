/**
 * The funding API's archive batch route over HTTP: what a removal for the web2 admin answers, what each refusal is
 * answered with, and what a request that does not fit the contract is answered with, behind the same gate as the rest
 * of the funding API.
 *
 * Unit test, no database, no chain and no Bee node: the real routers with a fake remover. `pnpm test` in manager/.
 * `archiveBatchRoutes.test.ts` holds the removal's own rules, over the real service.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it, type TestContext } from 'node:test';

import express from 'express';

import { ARCHIVE_REMOVE_LIVE_REFUSAL, ARCHIVE_UNKNOWN_REFUSAL } from '@streaming-infra-manager/common';
import {
  ADMIN_FUNDING_PATH,
  FUNDING_ARCHIVE_BATCHES_PATH,
  fundingArchiveBatchPath,
} from '@streaming-monorepo/contracts';

import { errorHandler } from '../../src/api/middleware/errorHandler.js';
import { createAdminFundingRouter } from '../../src/api/routes/adminFunding.js';
import {
  ARCHIVE_REMOVE_BUSY_REFUSAL,
  createFundingArchiveBatchRouter,
} from '../../src/api/routes/fundingArchiveBatches.js';
import {
  ArchiveBatchNotFoundError,
  ArchiveBatchRefusedError,
  ManagerSettingsChangedError,
} from '../../src/domain/errors/index.js';

const TOKEN = 't'.repeat(40);
const BATCH = `0x${'ab'.repeat(32)}`;

async function testApi(t: TestContext, outcome: () => Promise<void> = async () => {}) {
  const asked: Array<[string, string]> = [];
  const remover = {
    removeArchiveBatch: async (batchId: string, requestedBy: string) => {
      asked.push([batchId, requestedBy]);
      await outcome();
    },
  };
  const app = express();
  app.use(ADMIN_FUNDING_PATH, createAdminFundingRouter(TOKEN, [createFundingArchiveBatchRouter(remover)]));
  app.use(errorHandler);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  async function remove(path: string, body?: unknown, token: string | null = TOKEN) {
    const response = await fetch(`${base}${path}`, {
      method: 'DELETE',
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      cache: response.headers.get('cache-control'),
      body: text ? (JSON.parse(text) as Record<string, unknown>) : undefined,
    };
  }
  return { remove, asked };
}

describe('the funding API’s archive batch route', () => {
  it('removes an archive batch for the admin user named, and answers its id in lower case, not cached', async (t) => {
    const api = await testApi(t);
    const upper = BATCH.toUpperCase().replace('0X', '0x');
    const answer = await api.remove(`${FUNDING_ARCHIVE_BATCHES_PATH}/${upper}`, { requestedBy: 'alice', extra: 1 });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.deepEqual(answer.body, { batchId: BATCH });
    assert.equal(answer.cache, 'no-store');
    assert.deepEqual(api.asked, [[upper, 'alice']]);
  });

  it('answers each refusal of the removal as 422 stamp_refused, with the sentence why', async (t) => {
    const cases: Array<[Error, string]> = [
      [new ArchiveBatchRefusedError(ARCHIVE_REMOVE_LIVE_REFUSAL), ARCHIVE_REMOVE_LIVE_REFUSAL],
      [new ArchiveBatchNotFoundError(BATCH), ARCHIVE_UNKNOWN_REFUSAL],
      [new ManagerSettingsChangedError(), ARCHIVE_REMOVE_BUSY_REFUSAL],
    ];
    for (const [error, sentence] of cases) {
      const api = await testApi(t, async () => {
        throw error;
      });
      const answer = await api.remove(fundingArchiveBatchPath(BATCH), { requestedBy: 'alice' });
      assert.equal(answer.status, 422, error.name);
      assert.deepEqual(answer.body, { error: 'stamp_refused', message: sentence }, error.name);
    }
  });

  it('leaves any other failure to the manager’s own error handler', async (t) => {
    const api = await testApi(t, async () => {
      throw new Error('the store is down');
    });
    const answer = await api.remove(fundingArchiveBatchPath(BATCH), { requestedBy: 'alice' });
    assert.equal(answer.status, 500);
    assert.notEqual(answer.body?.error, 'stamp_refused');
  });

  it('refuses a body that does not fit the contract before anything is asked, naming the field', async (t) => {
    const api = await testApi(t);
    for (const body of [undefined, {}, { requestedBy: '' }, { requestedBy: 'two words' }, { requestedBy: 7 }]) {
      const answer = await api.remove(fundingArchiveBatchPath(BATCH), body);
      assert.equal(answer.status, 422, JSON.stringify(body));
      assert.equal(answer.body?.error, 'stamp_refused');
      assert.match(String(answer.body?.message), /^The request does not fit the contract: /);
    }
    const missing = await api.remove(fundingArchiveBatchPath(BATCH), {});
    assert.match(String(missing.body?.message), /requestedBy/);
    assert.deepEqual(api.asked, []);
  });

  it('answers a path that names no batch id as the manager’s own 404', async (t) => {
    const api = await testApi(t);
    for (const id of ['ab'.repeat(32), '0x12', 'self']) {
      const answer = await api.remove(`${FUNDING_ARCHIVE_BATCHES_PATH}/${id}`, { requestedBy: 'alice' });
      assert.equal(answer.status, 404, id);
      assert.notEqual(answer.body?.error, 'stamp_refused');
    }
    assert.deepEqual(api.asked, []);
  });

  it('refuses a caller without the bearer token, as every route of the funding API does', async (t) => {
    const api = await testApi(t);
    const answer = await api.remove(fundingArchiveBatchPath(BATCH), { requestedBy: 'alice' }, null);
    assert.equal(answer.status, 401);
    assert.equal(answer.body?.error, 'unauthorized');
    assert.deepEqual(api.asked, []);
  });
});
