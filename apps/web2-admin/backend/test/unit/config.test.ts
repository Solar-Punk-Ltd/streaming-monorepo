/**
 * The env keys the catalogue stamp replaced, `CATALOGUE_MOVE_ENABLED`, the funding keys and the build the deploy
 * builds in. Unit test: the config module loaded afresh in this process for each environment a test sets.
 * `pnpm test`.
 *
 * `BEE_URL` and `POSTAGE_BATCH_ID` named the catalogue's node and batch until the manager's catalogue stamp did. The
 * config reads only the keys it names, so a host whose env file still sets them starts as one whose file does not,
 * and neither value reaches the config.
 *
 * `BRAND_WALLET_SECRET`, `MANAGER_API_URL` and `MANAGER_API_TOKEN` (docs/architecture/funding.md) stop the
 * start when they are set wrong, with a sentence that names the key and never the value.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, describe, it } from 'node:test';

import { versionFrom } from '../../src/utils/buildVersion.js';

/** Everything the config requires, with values that stand for nothing. */
const REQUIRED = {
  DATABASE_URL: 'postgres://web2admin:web2admin@127.0.0.1:5433/web2admin',
  FEED_GATEWAY: 'bee',
  // Hardhat's first test account: public, and it signs nothing that matters.
  FEED_PRIVATE_KEY: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  INTERNAL_API_TOKEN: 'config-test-token-of-more-than-thirty-two-characters',
  INGEST_HOST: 'ingest.example.org',
};

/** A fresh copy of the module each time: the query string makes it a module of its own. */
async function loadConfig(tag: string): Promise<Record<string, unknown>> {
  const module = (await import(`../../src/utils/config.js?${tag}`)) as { config: Record<string, unknown> };
  return module.config;
}

describe('the config', () => {
  it('starts with BEE_URL and POSTAGE_BATCH_ID still set, and reads neither', async () => {
    Object.assign(process.env, REQUIRED, {
      BEE_URL: 'http://192.0.2.20:1633',
      POSTAGE_BATCH_ID: '0'.repeat(64),
    });

    const config = await loadConfig('stale-keys');

    const text = JSON.stringify(config);
    assert.equal(text.includes('192.0.2.20'), false);
    assert.equal(text.includes('0'.repeat(64)), false);
    assert.equal('beeUrl' in config, false);
    assert.equal('postageBatchId' in config, false);
  });

  it('starts without them', async () => {
    Object.assign(process.env, REQUIRED);
    delete process.env.BEE_URL;
    delete process.env.POSTAGE_BATCH_ID;

    const config = await loadConfig('without-keys');

    assert.equal(config.feedGateway, 'bee');
  });
});

describe('CATALOGUE_MOVE_ENABLED', () => {
  it('is on when unset or empty: false or 0 turns the move off', async () => {
    Object.assign(process.env, REQUIRED);
    delete process.env.CATALOGUE_MOVE_ENABLED;

    const config = await loadConfig('move-unset');

    assert.equal(config.catalogueMoveEnabled, true);
    for (const [tag, value] of [
      ['empty', ''],
      ['blank', '   '],
    ]) {
      Object.assign(process.env, REQUIRED, { CATALOGUE_MOVE_ENABLED: value });
      assert.equal((await loadConfig(`move-${tag}`)).catalogueMoveEnabled, true, tag);
    }
    delete process.env.CATALOGUE_MOVE_ENABLED;
  });

  it('is on for true or 1, and off for false or 0', async () => {
    const answers: Record<string, boolean> = { true: true, '1': true, TRUE: true, false: false, '0': false };
    for (const [value, expected] of Object.entries(answers)) {
      Object.assign(process.env, REQUIRED, { CATALOGUE_MOVE_ENABLED: value });
      const config = await loadConfig(`move-${value}`);
      assert.equal(config.catalogueMoveEnabled, expected, value);
    }
    delete process.env.CATALOGUE_MOVE_ENABLED;
  });

  it('refuses any other value rather than guess', async () => {
    Object.assign(process.env, REQUIRED, { CATALOGUE_MOVE_ENABLED: 'yes please' });
    await assert.rejects(loadConfig('move-bad'), /CATALOGUE_MOVE_ENABLED must be true or false/);
    delete process.env.CATALOGUE_MOVE_ENABLED;
  });
});

describe('FEED_PRIVATE_KEY', () => {
  /**
   * The env sample ships it empty, because a key printed in a public file signs a catalogue anyone can write. So the
   * API does not start on a copy of the sample until the operator names a key of their own.
   */
  it('refuses to start without one', async () => {
    for (const [tag, value] of [
      ['empty', ''],
      ['blank', '   '],
    ]) {
      Object.assign(process.env, REQUIRED, { FEED_PRIVATE_KEY: value });
      await assert.rejects(loadConfig(`feed-key-${tag}`), /FEED_PRIVATE_KEY/, tag);
    }
    Object.assign(process.env, REQUIRED);
  });

  it('is shipped empty in the env sample', () => {
    const sample = readFileSync(new URL('../../.env.sample', import.meta.url), 'utf8');
    assert.match(sample, /^FEED_PRIVATE_KEY=$/m);
  });
});

const FUNDING_KEYS = [
  'BRAND_WALLET_SECRET',
  'MANAGER_API_URL',
  'MANAGER_FUNDING_URL',
  'MANAGER_API_TOKEN',
  'MANAGER_FUNDING_TOKEN',
] as const;

/**
 * None of the funding keys set, as an install without funding. Each funding suite ends with it, because every suite
 * after them loads the config with the required keys alone, and a funding address left set refuses that load.
 */
function clearFunding(): void {
  for (const key of FUNDING_KEYS) delete process.env[key];
}

/** The required keys, and of the funding keys exactly `keys`, the others unset. */
function withFunding(keys: Partial<Record<(typeof FUNDING_KEYS)[number], string>>): void {
  Object.assign(process.env, REQUIRED);
  clearFunding();
  Object.assign(process.env, keys);
}

/** A config load that must stop the start: the sentence names `key` and holds none of `values`. */
async function refusedNaming(tag: string, key: string, values: string[]): Promise<void> {
  const error = await loadConfig(tag).then(
    () => assert.fail(`${tag}: the config took it`),
    (refusal: unknown) => refusal,
  );
  assert.ok(error instanceof Error, tag);
  assert.match(error.message, new RegExp(key), tag);
  for (const value of values)
    assert.equal(error.message.includes(value), false, `${tag}: the sentence holds the value`);
}

const SECRET = randomBytes(32).toString('hex');
const TOKEN = 'config-test-funding-token-of-more-than-thirty-two-characters';

describe('BRAND_WALLET_SECRET', () => {
  after(clearFunding);

  it('is null when unset or empty: no brand wallet is created', async () => {
    for (const [tag, keys] of [
      ['secret-unset', {}],
      ['secret-empty', { BRAND_WALLET_SECRET: '  ' }],
    ] as const) {
      withFunding(keys);
      const config = await loadConfig(tag);
      assert.equal(config.brandWalletSecret, null, tag);
    }
  });

  it('takes 64 hex characters, in either case', async () => {
    for (const [tag, secret] of [
      ['secret-lower', SECRET],
      ['secret-upper', SECRET.toUpperCase()],
    ]) {
      withFunding({ BRAND_WALLET_SECRET: ` ${secret} ` });
      const config = await loadConfig(tag!);
      assert.equal(config.brandWalletSecret, secret, tag);
    }
  });

  it('stops the start on anything else, with a sentence that names the key and never the value', async () => {
    for (const [tag, secret] of [
      ['secret-short', SECRET.slice(1)],
      ['secret-long', `${SECRET}a`],
      ['secret-0x', `0x${SECRET}`],
      ['secret-not-hex', `${SECRET.slice(2)}zz`],
      ['secret-base64', randomBytes(32).toString('base64')],
    ]) {
      withFunding({ BRAND_WALLET_SECRET: secret! });
      await refusedNaming(tag!, 'BRAND_WALLET_SECRET', [secret!, secret!.replace(/^0x/, '')]);
    }
  });

  /**
   * Only an admin that funds nodes needs the secret. A copy of the sample deploys with funding off and creates no
   * wallet, and nobody holds a secret printed in a public file.
   */
  it('ships in the env sample commented out and empty, so a copy of it creates no wallet', () => {
    const sample = readFileSync(new URL('../../.env.sample', import.meta.url), 'utf8');
    assert.doesNotMatch(sample, /^\s*BRAND_WALLET_SECRET\s*=/m, 'the sample sets BRAND_WALLET_SECRET');
    assert.match(sample, /^# BRAND_WALLET_SECRET=$/m, 'the sample names the key, commented out, with no value');
  });
});

describe('MANAGER_API_URL and MANAGER_API_TOKEN', () => {
  after(clearFunding);

  it('leave funding not set up when neither is set', async () => {
    withFunding({ MANAGER_API_URL: '', MANAGER_API_TOKEN: ' ' });
    const config = await loadConfig('funding-unset');
    assert.equal(config.managerFunding, null);
  });

  it('take https to any host, as the address with no trailing slash', async () => {
    for (const [tag, url, kept] of [
      ['https-root', 'https://manager.example.org/', 'https://manager.example.org'],
      ['https-port', 'https://manager.example.org:8443', 'https://manager.example.org:8443'],
      ['https-path', 'https://example.org/manager/', 'https://example.org/manager'],
      ['https-ip', 'https://203.0.113.7', 'https://203.0.113.7'],
    ]) {
      withFunding({ MANAGER_API_URL: url!, MANAGER_API_TOKEN: TOKEN, BRAND_WALLET_SECRET: SECRET });
      const config = await loadConfig(tag!);
      assert.deepEqual(
        config.managerFunding,
        { url: kept, urlKey: 'MANAGER_API_URL', token: TOKEN, tokenKey: 'MANAGER_API_TOKEN' },
        tag,
      );
    }
  });

  it('take plain http to this host: a loopback address, host.docker.internal or a Docker service name', async () => {
    for (const url of [
      'http://127.0.0.1:9876',
      'http://127.1.2.3:9876',
      'http://localhost:9876',
      'http://LOCALHOST:9876/',
      'http://[::1]:9876',
      'http://host.docker.internal:9876',
      'http://manager:9876',
      'http://streaming-manager-api:9876',
    ]) {
      withFunding({ MANAGER_API_URL: url, MANAGER_API_TOKEN: TOKEN, BRAND_WALLET_SECRET: SECRET });
      const config = await loadConfig(`http-own-${url}`);
      assert.ok(config.managerFunding, url);
    }
  });

  it('refuse plain http to any other host, naming the key and never the address', async () => {
    for (const host of [
      'manager.example.org',
      '203.0.113.7',
      '192.0.2.10',
      '10.0.0.7',
      '[2001:db8::1]',
      '0.0.0.0',
      'manager.',
      'localhost.example.org',
    ]) {
      withFunding({
        MANAGER_API_URL: `http://${host}:9876`,
        MANAGER_API_TOKEN: TOKEN,
        BRAND_WALLET_SECRET: SECRET,
      });
      await refusedNaming(`http-other-${host}`, 'MANAGER_API_URL', [host]);
    }
  });

  it('refuse an address that is not http or https, or that carries a user, a query or a fragment', async () => {
    for (const url of [
      'funding.example.test',
      'ftp://funding.example.test',
      'https://',
      'https://operator:password-1234@funding.example.test',
      'https://funding.example.test/?via=edge',
      'https://funding.example.test/#top',
      'https://funding.example.test/#',
    ]) {
      withFunding({ MANAGER_API_URL: url, MANAGER_API_TOKEN: TOKEN, BRAND_WALLET_SECRET: SECRET });
      await refusedNaming(`url-shape-${url}`, 'MANAGER_API_URL', ['password-1234', 'funding.example.test']);
    }
  });

  it('refuse a token without the address, and the address without a token', async () => {
    withFunding({ MANAGER_API_TOKEN: TOKEN });
    await refusedNaming('token-alone', 'MANAGER_API_TOKEN', [TOKEN]);

    withFunding({ MANAGER_API_URL: 'https://manager.example.org' });
    await refusedNaming('url-alone', 'MANAGER_API_TOKEN', []);
  });

  it('refuse a token under 32 characters or with a space inside, naming the key and never the token', async () => {
    for (const [tag, token] of [
      ['token-short', 'short-funding-token-0123456789a'],
      ['token-space', 'funding token with a space inside, long enough'],
      ['token-not-ascii', 'funding-token-of-thirty-two-or-more-characters-é'],
    ]) {
      withFunding({
        MANAGER_API_URL: 'https://manager.example.org',
        MANAGER_API_TOKEN: token!,
        BRAND_WALLET_SECRET: SECRET,
      });
      await refusedNaming(tag!, 'MANAGER_API_TOKEN', [token!]);
    }
  });

  it('refuse the address without BRAND_WALLET_SECRET, since funding signs every transfer with the brand wallet', async () => {
    withFunding({ MANAGER_API_URL: 'https://manager.example.org', MANAGER_API_TOKEN: TOKEN });

    await refusedNaming('url-without-secret', 'BRAND_WALLET_SECRET is required with MANAGER_API_URL', [
      TOKEN,
      'manager.example.org',
    ]);
  });

  it('read the token under MANAGER_FUNDING_TOKEN, its former name, when MANAGER_API_TOKEN is unset or blank', async () => {
    for (const [tag, current] of [
      ['former-only', undefined],
      ['former-blank', '  '],
    ] as const) {
      withFunding({
        MANAGER_API_URL: 'https://manager.example.org',
        MANAGER_FUNDING_TOKEN: TOKEN,
        BRAND_WALLET_SECRET: SECRET,
        ...(current === undefined ? {} : { MANAGER_API_TOKEN: current }),
      });
      const config = await loadConfig(tag);
      assert.deepEqual(
        config.managerFunding,
        {
          url: 'https://manager.example.org',
          urlKey: 'MANAGER_API_URL',
          token: TOKEN,
          tokenKey: 'MANAGER_FUNDING_TOKEN',
        },
        tag,
      );
    }
  });

  it('read MANAGER_API_TOKEN over MANAGER_FUNDING_TOKEN when both are set', async () => {
    const former = 'config-test-former-funding-token-of-thirty-two-characters';
    withFunding({
      MANAGER_API_URL: 'https://manager.example.org',
      MANAGER_API_TOKEN: TOKEN,
      MANAGER_FUNDING_TOKEN: former,
      BRAND_WALLET_SECRET: SECRET,
    });
    const config = await loadConfig('both-names');
    assert.deepEqual(config.managerFunding, {
      url: 'https://manager.example.org',
      urlKey: 'MANAGER_API_URL',
      token: TOKEN,
      tokenKey: 'MANAGER_API_TOKEN',
    });
  });

  it('read the address under MANAGER_FUNDING_URL, its former name, when MANAGER_API_URL is unset or blank', async () => {
    for (const [tag, current] of [
      ['former-url-only', undefined],
      ['former-url-blank', '  '],
    ] as const) {
      withFunding({
        MANAGER_FUNDING_URL: ' https://manager.example.org/ ',
        MANAGER_API_TOKEN: TOKEN,
        BRAND_WALLET_SECRET: SECRET,
        ...(current === undefined ? {} : { MANAGER_API_URL: current }),
      });
      const config = await loadConfig(tag);
      assert.deepEqual(
        config.managerFunding,
        {
          url: 'https://manager.example.org',
          urlKey: 'MANAGER_FUNDING_URL',
          token: TOKEN,
          tokenKey: 'MANAGER_API_TOKEN',
        },
        tag,
      );
    }
  });

  it('read MANAGER_API_URL over MANAGER_FUNDING_URL when both are set', async () => {
    withFunding({
      MANAGER_API_URL: 'https://manager.example.org',
      MANAGER_FUNDING_URL: 'https://former.example.org',
      MANAGER_API_TOKEN: TOKEN,
      BRAND_WALLET_SECRET: SECRET,
    });
    const config = await loadConfig('both-url-names');
    assert.deepEqual(config.managerFunding, {
      url: 'https://manager.example.org',
      urlKey: 'MANAGER_API_URL',
      token: TOKEN,
      tokenKey: 'MANAGER_API_TOKEN',
    });

    // The new name wins even when the former one would be taken and the new one is refused.
    withFunding({
      MANAGER_API_URL: 'http://manager.example.org',
      MANAGER_FUNDING_URL: 'https://former.example.org',
      MANAGER_API_TOKEN: TOKEN,
      BRAND_WALLET_SECRET: SECRET,
    });
    await refusedNaming('both-url-names-new-refused', 'MANAGER_API_URL is plain http', ['manager.example.org']);
  });

  it('name MANAGER_FUNDING_URL in a refusal of an address read under it, and never the address', async () => {
    for (const [tag, keys, sentence] of [
      [
        'former-url-plain-http',
        { MANAGER_FUNDING_URL: 'http://manager.example.org', MANAGER_API_TOKEN: TOKEN, BRAND_WALLET_SECRET: SECRET },
        'MANAGER_FUNDING_URL is plain http',
      ],
      [
        'former-url-no-token',
        { MANAGER_FUNDING_URL: 'https://manager.example.org', BRAND_WALLET_SECRET: SECRET },
        'MANAGER_API_TOKEN is required with MANAGER_FUNDING_URL',
      ],
      [
        'former-url-no-secret',
        { MANAGER_FUNDING_URL: 'https://manager.example.org', MANAGER_API_TOKEN: TOKEN },
        'BRAND_WALLET_SECRET is required with MANAGER_FUNDING_URL',
      ],
    ] as const) {
      withFunding(keys);
      await refusedNaming(tag, sentence, ['manager.example.org', TOKEN]);
    }
  });

  it('name MANAGER_API_URL, the new name, in a refusal with no address read', async () => {
    withFunding({ MANAGER_API_TOKEN: TOKEN });
    await refusedNaming('token-alone-names-new-url', 'MANAGER_API_TOKEN is set without MANAGER_API_URL', [TOKEN]);
  });

  it('name MANAGER_FUNDING_TOKEN in a refusal of a token read under it, and never the token', async () => {
    withFunding({ MANAGER_FUNDING_TOKEN: TOKEN });
    await refusedNaming('former-alone', 'MANAGER_FUNDING_TOKEN is set without MANAGER_API_URL', [TOKEN]);

    const short = 'short-former-token-0123456789ab';
    withFunding({
      MANAGER_API_URL: 'https://manager.example.org',
      MANAGER_FUNDING_TOKEN: short,
      BRAND_WALLET_SECRET: SECRET,
    });
    await refusedNaming('former-short', 'MANAGER_FUNDING_TOKEN must be at least 32 characters', [short]);
  });

  it('ship in the env sample unset, with a token placeholder deploy.sh refuses', () => {
    const sample = readFileSync(new URL('../../.env.sample', import.meta.url), 'utf8');
    assert.match(sample, /^MANAGER_API_URL=$/m);
    const placeholder = /^# MANAGER_API_TOKEN=(\S+)$/m.exec(sample)?.[1];
    assert.ok(placeholder, 'the sample names no token placeholder');
    assert.ok(placeholder.length >= 32, 'a test install keeps it with --allow-sample-secrets, so the API must take it');
  });
});

/**
 * The build the deploy built into the image. Whatever a deploy could not have built in is null, so the console says
 * it runs a development build rather than name one nobody made.
 */
describe('WEB2_ADMIN_VERSION and WEB2_ADMIN_COMMIT', () => {
  const COMMIT = '0123456789abcdef0123456789abcdef01234567';

  it('are both null when neither is set, as outside a deploy', () => {
    assert.deepEqual(versionFrom({}), { label: null, commit: null });
  });

  it('keep every label tools/release/version.mjs names a build with', () => {
    for (const label of [
      'QA-build-2026-10-07',
      'QA-build-2026-10-07+3',
      'QA-build-2026-10-07+3-dirty',
      'release/2026.10_rc1',
      '0123456789',
      '012345678-dirty',
      `${'a'.repeat(80)}+12345-dirty`,
    ]) {
      assert.deepEqual(versionFrom({ WEB2_ADMIN_VERSION: label, WEB2_ADMIN_COMMIT: COMMIT }), {
        label,
        commit: COMMIT,
      });
    }
  });

  it('make a label null that holds anything else, or nothing, or more than 96 characters', () => {
    for (const label of [
      '',
      ' QA-build',
      'QA build',
      "QA'build",
      'QA"build',
      'QA$(id)',
      'QA;build',
      'QA\nbuild',
      'QA-büild',
      'QA<b>',
      'a'.repeat(97),
    ]) {
      assert.equal(versionFrom({ WEB2_ADMIN_VERSION: label, WEB2_ADMIN_COMMIT: COMMIT }).label, null, label);
    }
  });

  it('make a commit null that is not 40 lowercase hex characters', () => {
    for (const commit of [
      '',
      COMMIT.toUpperCase(),
      COMMIT.slice(0, 39),
      `${COMMIT}0`,
      COMMIT.slice(0, 9),
      `${COMMIT}-dirty`,
      ` ${COMMIT}`,
      'g'.repeat(40),
    ]) {
      assert.equal(versionFrom({ WEB2_ADMIN_VERSION: 'QA-build', WEB2_ADMIN_COMMIT: commit }).commit, null, commit);
    }
  });

  it('keep each value on its own: a bad commit leaves the label, and a bad label the commit', () => {
    assert.deepEqual(versionFrom({ WEB2_ADMIN_VERSION: 'QA-build', WEB2_ADMIN_COMMIT: 'unknown' }), {
      label: 'QA-build',
      commit: null,
    });
    assert.deepEqual(versionFrom({ WEB2_ADMIN_VERSION: 'QA build', WEB2_ADMIN_COMMIT: COMMIT }), {
      label: null,
      commit: COMMIT,
    });
  });

  it('are read once, when the config loads', async () => {
    Object.assign(process.env, REQUIRED, { WEB2_ADMIN_VERSION: 'QA-build+1', WEB2_ADMIN_COMMIT: COMMIT });

    const config = await loadConfig('version-set');
    process.env.WEB2_ADMIN_VERSION = 'QA-build+2';

    assert.deepEqual(config.version, { label: 'QA-build+1', commit: COMMIT });
    delete process.env.WEB2_ADMIN_VERSION;
    delete process.env.WEB2_ADMIN_COMMIT;
  });

  it('load as nulls when unset or malformed, rather than stop the API from starting', async () => {
    Object.assign(process.env, REQUIRED);
    delete process.env.WEB2_ADMIN_VERSION;
    delete process.env.WEB2_ADMIN_COMMIT;
    assert.deepEqual((await loadConfig('version-unset')).version, { label: null, commit: null });

    Object.assign(process.env, REQUIRED, { WEB2_ADMIN_VERSION: 'QA build', WEB2_ADMIN_COMMIT: 'unknown' });
    assert.deepEqual((await loadConfig('version-malformed')).version, { label: null, commit: null });
    delete process.env.WEB2_ADMIN_VERSION;
    delete process.env.WEB2_ADMIN_COMMIT;
  });
});

describe('IMPORT_FFMPEG_THREADS and IMPORT_MAX_BYTES', () => {
  after(() => {
    delete process.env.IMPORT_FFMPEG_THREADS;
    delete process.env.IMPORT_MAX_BYTES;
  });

  it('leave ffmpeg its own threads and the file to the free disk when unset', async () => {
    Object.assign(process.env, REQUIRED);
    delete process.env.IMPORT_FFMPEG_THREADS;
    delete process.env.IMPORT_MAX_BYTES;
    const config = await loadConfig('import-unset');
    assert.equal(config.importFfmpegThreads, 0);
    assert.equal(config.importMaxBytes, null);
  });

  it('take a whole number of threads up to 64, and of bytes from 1', async () => {
    Object.assign(process.env, REQUIRED, { IMPORT_FFMPEG_THREADS: '4', IMPORT_MAX_BYTES: '20000000000' });
    const config = await loadConfig('import-set');
    assert.equal(config.importFfmpegThreads, 4);
    assert.equal(config.importMaxBytes, 20_000_000_000);
  });

  it('stop the start, naming the key, for anything else', async () => {
    for (const [tag, value] of [
      ['threads-over', '65'],
      ['threads-negative', '-1'],
      ['threads-fraction', '1.5'],
    ]) {
      Object.assign(process.env, REQUIRED, { IMPORT_FFMPEG_THREADS: value });
      await assert.rejects(
        loadConfig(`import-${tag}`),
        /IMPORT_FFMPEG_THREADS must be a whole number from 0 to 64/,
        tag,
      );
    }
    delete process.env.IMPORT_FFMPEG_THREADS;
    for (const [tag, value] of [
      ['bytes-zero', '0'],
      ['bytes-unit', '20GB'],
    ]) {
      Object.assign(process.env, REQUIRED, { IMPORT_MAX_BYTES: value });
      await assert.rejects(loadConfig(`import-${tag}`), /IMPORT_MAX_BYTES must be a whole number of bytes/, tag);
    }
  });

  it('ship in the env sample commented out', () => {
    const sample = readFileSync(new URL('../../.env.sample', import.meta.url), 'utf8');
    assert.match(sample, /^# IMPORT_FFMPEG_THREADS=0$/m);
    assert.match(sample, /^# IMPORT_MAX_BYTES=\d+$/m);
  });
});
