/**
 * How the LLM helper's two stores sign in: with a password, as before, or with a short-lived token
 * from a token source in place of it (RFC-0020 in mercury-composable) - the twin of the Python
 * pack's tests/test_llm_store_auth.py.
 *
 * The shared file test/vectors/llm-store-auth-vectors.json holds what both packs say: what a
 * store is given when it is built from its settings, each refusal that stops the start, and the
 * tokens of the source aws, which are boto3's own - each by its SHA-256. The tests after it hold
 * what a vector cannot
 * express and what is this runtime's own: the token's cache, the retry of a sign-in that a store
 * refused - over the Redis client and the PostgreSQL driver themselves, against scripted servers
 * on the loopback interface - and the AWS credential chain.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import { test } from 'node:test';
import { AppException } from 'mercury-composable';
import {
  AWS_TOKEN_S, createLlmHelper, defaultAudit, defaultStore, elasticacheSigner, MemoryStore, PostgresAuditStore,
  postgresAuditStore, rdsSigner, redisStore, SIGN_IN_RETRY_MS, signInRetry, storeToken, StoreToken, TOKEN_RENEW_S,
  TOKEN_SOURCES
} from '../extensions/llm-helper/llm-helper.mjs';
import { fakeBackend, settings, silent } from './fixtures/llm-helper-fakes.mjs';

const VECTORS_FILE = new URL('./vectors/llm-store-auth-vectors.json', import.meta.url);
// the contract both packs repeat: the same file, byte for byte, in mercury-python
const VECTORS_SHA256 = '89b4a06b5eb7df92890ce35e9668d812e9282af8a2707756e8b209831fc9bdda';
const SHARED = JSON.parse(readFileSync(VECTORS_FILE, 'utf8'));
const NOW = () => new Date(SHARED.now);
const R = 'llm.transcript.redis.';
const P = 'llm.transcript.audit.postgres.';

/** The file's placeholder credentials as the AWS SDK for JavaScript names them. */
const credentialsOf = ({ access_key: accessKeyId, secret_key: secretAccessKey, session_token: sessionToken }) => (
  sessionToken === undefined ? { accessKeyId, secretAccessKey } : { accessKeyId, secretAccessKey, sessionToken });

/** A token as the shared file holds it: its SHA-256. The file writes no token out, since a presigned
 * request has the form of a credential, whatever signed it. */
const digestOf = (token) => createHash('sha256').update(token).digest('hex');

/** The helper's own lines, each a level and a text. */
function lines() {
  const seen = [];
  return {
    seen,
    info: (text) => seen.push(['INFO', text]),
    warn: (text) => seen.push(['WARNING', text]),
    error: (text) => seen.push(['ERROR', text])
  };
}

/** Stand-ins for the two drivers that connect to nothing and keep the options a store's client
 * was built with; every other package is the installed one. */
function drivers() {
  const built = {};
  class Pool {
    constructor(options) { built.pool = options; }

    on() {}
  }
  class ErrorReply extends Error {}
  const redis = { createClient: (options) => { built.redis = options; return { on() {} }; }, ErrorReply };
  const importer = async (name) => ({ redis, pg: { Pool } }[name] ?? import(name));
  return { built, importer, ErrorReply };
}

/** A token source that needs no cloud: the tokens it signed, in order. */
function countingSource() {
  const signed = [];
  const source = async () => new StoreToken(async () => {
    signed.push(`token-${signed.length + 1}`);
    return signed.at(-1);
  }, AWS_TOKEN_S);
  return { signed, sources: { test: source } };
}

// --- the shared vectors ---------------------------------------------------------------------------

test('the shared vector file is the one both packs ship', () => {
  const digest = createHash('sha256').update(readFileSync(VECTORS_FILE)).digest('hex');
  assert.equal(digest, VECTORS_SHA256, 'the shared vector file changed - update both packs');
});

/** How the client of the store a case builds signs in: what the Python pack reports for the same
 * settings. The chain's credentials and the clock are the file's, so a token is one fixed text. */
async function signInOf(c) {
  const { built, importer } = drivers();
  const prop = settings(c.config);
  const options = {
    importer, log: silent, env: c.environment ?? {}, now: NOW, major: () => 6,
    credentials: async () => credentialsOf(SHARED.credentials)
  };
  if (c.store === 'redis') {
    await defaultStore(prop, options)();
    if (built.redis === undefined) {
      return { sign_in: 'none' };
    }
    const provider = built.redis.credentialsProvider;
    if (provider === undefined) {
      return { sign_in: 'password', username: built.redis.username, password: built.redis.password };
    }
    assert.equal(built.redis.password, undefined);
    assert.equal(provider.type, 'async-credentials-provider');
    const given = await provider.credentials();
    return { sign_in: 'token', username: given.username, token_sha256: digestOf(given.password) };
  }
  await defaultAudit(prop, options)();
  const { user, password } = built.pool;
  return typeof password === 'function'
    ? { sign_in: 'token', username: user, token_sha256: digestOf(await password()) }
    : { sign_in: 'password', username: user, password };
}

for (const c of SHARED.start) {
  test(`start: ${c.name}`, async () => {
    if (c.expect.error) {
      await assert.rejects(signInOf(c), (error) => {
        assert.ok(error instanceof AppException, String(error));
        assert.deepEqual({ status: error.status, message: error.message }, c.expect.error);
        return true;
      });
      return;
    }
    assert.deepEqual(await signInOf(c), c.expect);
  });
}

for (const c of SHARED.tokens) {
  test(`token: ${c.name}`, async () => {
    const { SignatureV4 } = await import('@smithy/signature-v4');
    const credentials = async () => credentialsOf(c.credentials ?? SHARED.credentials);
    const sign = c.service === 'elasticache'
      ? elasticacheSigner(c.cache, c.user, c.region, credentials, { SignatureV4, now: NOW })
      : rdsSigner(c.host, c.port, c.user, c.region, credentials, { SignatureV4, now: NOW });
    const token = await sign();
    assert.equal(digestOf(token), c.token_sha256, token);
  });
}

// --- the token: cached, renewed before it expires, signed once for a burst ------------------------

test('a token is signed once and renewed a minute before it expires', async () => {
  let at = 0;
  let signed = 0;
  const token = new StoreToken(async () => `token-${signed += 1}`, AWS_TOKEN_S, () => at);
  assert.equal(await token.get(), 'token-1');
  at = (AWS_TOKEN_S - TOKEN_RENEW_S) * 1000 - 1;
  assert.equal(await token.get(), 'token-1'); // still more than a minute to live
  at += 1;
  assert.equal(await token.get(), 'token-2'); // a minute left: a new one
  assert.equal(signed, 2);
});

test('a burst of new connections signs one token', async () => {
  let signed = 0;
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const token = new StoreToken(async () => {
    signed += 1;
    await held;
    return 'token-1';
  }, AWS_TOKEN_S);
  const burst = [token.get(), token.get(), token.get()];
  release();
  assert.deepEqual(await Promise.all(burst), ['token-1', 'token-1', 'token-1']);
  assert.equal(signed, 1);
});

test('renew() drops the token, and a signing that failed is not kept', async () => {
  const answers = [new AppException(503, 'no credential yet'), 'token-1', 'token-2'];
  const token = new StoreToken(async () => {
    const answer = answers.shift();
    if (answer instanceof Error) throw answer;
    return answer;
  }, AWS_TOKEN_S);
  await assert.rejects(token.get(), /no credential yet/);
  assert.equal(await token.get(), 'token-1');
  assert.equal(await token.get(), 'token-1');
  token.renew();
  assert.equal(await token.get(), 'token-2');
});

// --- the seam: a source is a function, and the stores know nothing of it --------------------------

test('a source that is not aws signs in to both stores, with a new token for a connection after renew', async () => {
  const { signed, sources } = countingSource();
  const { built, importer } = drivers();
  const seen = [];
  const source = async (endpoint, prop) => {
    seen.push({ ...endpoint, reads: typeof prop });
    return sources.test();
  };
  const options = { importer, log: silent, major: () => 6, sources: { ...TOKEN_SOURCES, test: source } };
  await redisStore(settings({ [`${R}ssl`]: 'true', [`${R}username`]: 'llm-helper', [`${R}auth`]: 'test' }), options);
  await postgresAuditStore(settings({ [`${P}username`]: 'llm_helper', [`${P}auth`]: 'test' }), options);
  assert.deepEqual(seen, [
    { kind: 'redis', prefix: R, host: '127.0.0.1', port: 6379, user: 'llm-helper', reads: 'function' },
    { kind: 'postgres', prefix: P, host: '127.0.0.1', port: 5432, user: 'llm_helper', reads: 'function' }
  ]);
  assert.deepEqual(await built.redis.credentialsProvider.credentials(), { username: 'llm-helper', password: 'token-1' });
  assert.equal(built.pool.user, 'llm_helper');
  assert.equal(await built.pool.password(), 'token-2'); // each store has a token of its own
  assert.equal(await built.pool.password(), 'token-2'); // and a second connection takes the cached one
  assert.deepEqual(signed, ['token-1', 'token-2']);
});

for (const auth of ['constructor', '__proto__', 'toString']) {
  test(`a refusal lists the sources that are known, and ${auth} of Object.prototype is not one`, async () => {
    const { importer } = drivers();
    const { sources } = countingSource();
    await assert.rejects(
      redisStore(settings({ [`${R}ssl`]: 'true', [`${R}username`]: 'u', [`${R}auth`]: auth }), { importer, sources }),
      (error) => error instanceof AppException && error.status === 500
        && error.message === `${R}auth must be one of: password, test`);
  });
}

test('storeToken() is undefined for a password sign-in and reads no other key', async () => {
  const read = [];
  const prop = (key, fallback) => {
    read.push(key);
    return fallback;
  };
  assert.equal(await storeToken(prop, { kind: 'redis', prefix: R, host: 'h', port: 1, ssl: false }), undefined);
  assert.deepEqual(read, [`${R}auth`]);
});

// --- what the installation must bring -------------------------------------------------------------

test('the source aws without the AWS packages is a 503 that names them', async () => {
  const { importer } = drivers();
  const missing = Object.assign(new Error("Cannot find package '@smithy/signature-v4'"), { code: 'ERR_MODULE_NOT_FOUND' });
  const without = async (name) => {
    if (name === '@smithy/signature-v4') throw missing;
    return importer(name);
  };
  const config = { [`${R}ssl`]: 'true', [`${R}username`]: 'u', [`${R}auth`]: 'aws', [`${R}aws.cache`]: 'c', 'llm.aws.region': 'us-east-1' };
  await assert.rejects(redisStore(settings(config), { importer: without, env: {} }), (error) => {
    assert.ok(error instanceof AppException);
    assert.equal(error.status, 503);
    assert.match(error.message, /npm install @aws-sdk\/credential-providers @smithy\/signature-v4$/);
    return true;
  });
});

test('a token on a Redis client older than version 5 is a 503 that says so; a password is not', async () => {
  const { built, importer } = drivers();
  const { sources } = countingSource();
  const config = { [`${R}ssl`]: 'true', [`${R}username`]: 'u', [`${R}auth`]: 'test' };
  await assert.rejects(redisStore(settings(config), { importer, sources, major: () => 4 }), (error) => (
    error instanceof AppException && error.status === 503
    && error.message === `${R}auth with a token needs redis 5 or later`));
  await redisStore(settings({ [`${R}username`]: 'u', [`${R}password`]: 'test-only-password' }), { importer, major: () => 4 });
  assert.equal(built.redis.password, 'test-only-password');
  await redisStore(settings(config), { importer, sources, major: () => undefined }); // a version that cannot be read
});

test('a wrong sign-in setting stops the start by name, for each store', async () => {
  const { importer } = drivers();
  const redisConfig = { 'llm.transcript.store': 'redis', [`${R}auth`]: 'aws', [`${R}username`]: 'u', [`${R}ssl`]: 'false' };
  const log = lines();
  const first = createLlmHelper({
    prop: settings(redisConfig), backend: async () => fakeBackend({ kind: 'ok' }),
    store: defaultStore(settings(redisConfig), { importer }), log
  });
  await assert.rejects(first.settingsBoot(), (error) => error instanceof AppException && error.status === 500);
  assert.deepEqual(log.seen, [['ERROR',
    `llm.helper cannot start - ${R}auth aws needs ${R}ssl true - the token must travel over TLS`]]);

  const auditConfig = { 'llm.transcript.audit': 'postgres', [`${P}auth`]: 'aws', [`${P}username`]: 'u', [`${P}password`]: 'test-only-password' };
  const auditLog = lines();
  const second = createLlmHelper({
    prop: settings(auditConfig), backend: async () => fakeBackend({ kind: 'ok' }), store: async () => new MemoryStore(),
    audit: defaultAudit(settings(auditConfig), { importer }), log: auditLog
  });
  await assert.rejects(second.auditBoot(), (error) => error instanceof AppException && error.status === 500);
  assert.deepEqual(auditLog.seen, [['ERROR',
    `transcript audit store cannot start - ${P}auth aws signs in with a token - remove ${P}password`]]);
});

// --- the AWS credential chain ---------------------------------------------------------------------

for (const [store, config] of [
  ['redis', { 'llm.transcript.store': 'redis', [`${R}ssl`]: 'true', [`${R}username`]: 'llm-helper', [`${R}auth`]: 'aws', [`${R}aws.cache`]: 'transcripts', 'llm.aws.region': 'us-east-1' }],
  ['postgres', { 'llm.transcript.audit': 'postgres', [`${P}username`]: 'llm_helper', [`${P}auth`]: 'aws', 'llm.aws.region': 'us-east-1' }]
]) {
  test(`a ${store} store built before the chain has credentials signs once it has them`, async (t) => {
    // The stores are built when the helper starts, and the chain may have nothing yet - an instance's
    // metadata service that answers late. The chain is asked for each token, so a later one is signed.
    // Over the SDK's own chain: no key in the environment, then one.
    const saved = { ...process.env };
    t.after(() => {
      for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
      Object.assign(process.env, saved);
    });
    for (const name of Object.keys(process.env)) if (name.startsWith('AWS_')) delete process.env[name];
    process.env.AWS_EC2_METADATA_DISABLED = 'true'; // no call to an instance's metadata
    process.env.AWS_CONFIG_FILE = '/nonexistent/config';
    process.env.AWS_SHARED_CREDENTIALS_FILE = '/nonexistent/credentials';
    const { built, importer } = drivers();
    const options = { importer, log: silent, major: () => 6 };
    let token;
    if (store === 'redis') {
      await redisStore(settings(config), options);
      token = async () => (await built.redis.credentialsProvider.credentials()).password;
    } else {
      await postgresAuditStore(settings(config), options);
      token = built.pool.password;
    }
    await assert.rejects(token(), (error) => {
      assert.ok(error instanceof AppException, String(error));
      assert.equal(error.status, 503);
      assert.match(error.message, /^AWS credential missing - configure the AWS credential chain/);
      return true;
    });
    process.env.AWS_ACCESS_KEY_ID = SHARED.credentials.access_key;
    process.env.AWS_SECRET_ACCESS_KEY = SHARED.credentials.secret_key;
    assert.match(await token(), /&X-Amz-Signature=[0-9a-f]{64}$/);
  });
}

// --- the one retry of a refused sign-in: the Redis client's reconnect strategy --------------------

class Refusal extends Error {}
const DROPPED = (retries, cause) => (retries >= 3 ? cause : 100 * (retries + 1));

/** The strategy over a token that counts its renewals. */
function retrying() {
  const log = lines();
  const renewed = [];
  const token = { renew: () => renewed.push(1) };
  const retry = signInRetry(DROPPED, token, (cause) => cause instanceof Refusal, log);
  return { ...retry, log, renewed };
}

test('a refused sign-in is tried once more, a second later, with a new token', () => {
  const { strategy, log, renewed } = retrying();
  const refusal = new Refusal('ERR IAM Authentication service is not available.');
  assert.equal(strategy(0, refusal), SIGN_IN_RETRY_MS);
  assert.equal(renewed.length, 1);
  assert.deepEqual(log.seen, [['WARNING', 'transcript store refused the sign-in - Refusal: ERR IAM Authentication '
    + 'service is not available.; signing in again in 1s with a new token']]);
});

test('a second refusal is the store\'s answer, and the sign-in after it is a first one again', () => {
  const { strategy, renewed } = retrying();
  const refusal = new Refusal('WRONGPASS invalid username-password pair or user is disabled.');
  assert.equal(strategy(0, refusal), SIGN_IN_RETRY_MS);
  assert.equal(strategy(1, refusal), refusal); // the client stops, and the turn gets the refusal
  assert.equal(strategy(0, refusal), SIGN_IN_RETRY_MS); // the next turn connects afresh
  assert.equal(renewed.length, 2);
});

test('a sign-in that was accepted makes the next refusal a first one', () => {
  const { strategy, signedIn, renewed } = retrying();
  const refusal = new Refusal('ERR IAM Authentication service is not available.');
  assert.equal(strategy(0, refusal), SIGN_IN_RETRY_MS);
  signedIn(); // the client is ready
  assert.equal(strategy(1, refusal), SIGN_IN_RETRY_MS);
  assert.equal(renewed.length, 2);
});

test('a dropped connection keeps the policy it had, with the same token', () => {
  const { strategy, log, renewed } = retrying();
  const dropped = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
  assert.deepEqual([0, 1, 2, 3].map((retries) => strategy(retries, dropped)), [100, 200, 300, dropped]);
  assert.equal(renewed.length, 0);
  assert.deepEqual(log.seen, []);
});

test('a refusal of the token source itself is not tried again', () => {
  const { strategy, renewed } = retrying();
  const missing = new AppException(503, 'AWS credential missing');
  assert.equal(strategy(0, missing), missing);
  assert.equal(renewed.length, 0);
});

test('a refusal is known by its class\'s name where the client does not export the class', async () => {
  // version 5.0 of the redis package raises an ErrorReply and exports none
  let given;
  const redis = { createClient: (options) => { given = options; return { on() {} }; } };
  const { sources } = countingSource();
  const config = { [`${R}ssl`]: 'true', [`${R}username`]: 'u', [`${R}auth`]: 'test' };
  await redisStore(settings(config), { importer: async () => redis, log: silent, sources, major: () => 5 });
  class ErrorReply extends Error {}
  class SimpleError extends ErrorReply {}
  const strategy = given.socket.reconnectStrategy;
  assert.equal(strategy(0, new SimpleError('ERR IAM Authentication service is not available.')), SIGN_IN_RETRY_MS);
  assert.equal(strategy(0, new Error('read ECONNRESET')), 100); // not a reply: a dropped connection
  assert.equal(strategy(0, undefined), 100);
});

// --- the retry over the Redis client itself, against a scripted server ----------------------------

const IAM_NOT_AVAILABLE = 'ERR IAM Authentication service is not available.';

/** A server on the loopback interface that answers each sign-in from a script - an error's text, or
 * null to accept it - and every other command with OK: what the client's handshake meets, over a
 * socket. It keeps the token of every sign-in and can drop its connections. */
async function redisServer(answers) {
  const tokens = [];
  const sockets = new Set();
  const answer = (words) => {
    const command = words[0].toUpperCase();
    const at = words.findIndex((word) => word.toUpperCase() === 'AUTH');
    if (command !== 'AUTH' && !(command === 'HELLO' && at > 0)) {
      return command === 'PING' ? '+PONG\r\n' : '+OK\r\n';
    }
    tokens.push(words[at + 2]);
    const scripted = answers.shift();
    if (scripted) {
      return `-${scripted}\r\n`;
    }
    return command === 'HELLO' ? `%1\r\n$5\r\nproto\r\n:${words[1]}\r\n` : '+OK\r\n';
  };
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let pending = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      for (;;) {
        const parsed = commandIn(pending);
        if (parsed === undefined) break;
        pending = pending.subarray(parsed.length);
        socket.write(answer(parsed.words));
      }
    });
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return {
    tokens,
    port: server.address().port,
    drop: () => sockets.forEach((socket) => socket.destroy()),
    close: () => new Promise((resolve) => {
      sockets.forEach((socket) => socket.destroy());
      server.close(resolve);
    })
  };
}

/** One command at the head of a buffer - an array of bulk strings - or undefined until it is whole. */
function commandIn(buffer) {
  let at = buffer.indexOf('\r\n');
  if (at < 0 || buffer[0] !== 0x2a) return undefined;
  const count = Number(buffer.subarray(1, at));
  const words = [];
  at += 2;
  for (let index = 0; index < count; index += 1) {
    const end = buffer.indexOf('\r\n', at);
    if (end < 0) return undefined;
    const size = Number(buffer.subarray(at + 1, end));
    if (buffer.length < end + 2 + size + 2) return undefined;
    words.push(buffer.subarray(end + 2, end + 2 + size).toString());
    at = end + 2 + size + 2;
  }
  return { words, length: at };
}

/** The helper's transcript store over the installed Redis client, signing in with a counting
 * source to a scripted server. The helper builds the client; only the address and TLS are the
 * test's, since the server on the loopback interface speaks no TLS. */
async function storeOver(answers, t, { auth = 'test', retryMs = 20 } = {}) {
  const server = await redisServer(answers);
  const real = await import('redis');
  const { signed, sources } = countingSource();
  const log = lines();
  let client;
  const redis = {
    ...real,
    createClient: (options) => {
      client = real.createClient({ ...options, socket: { ...options.socket, host: '127.0.0.1', port: server.port, tls: false } });
      return client;
    }
  };
  const config = auth === 'test'
    ? { [`${R}ssl`]: 'true', [`${R}username`]: 'llm-helper', [`${R}auth`]: 'test', [`${R}timeout.ms`]: '2000' }
    : { [`${R}username`]: 'llm-helper', [`${R}password`]: 'test-only-password', [`${R}timeout.ms`]: '2000' };
  const store = await redisStore(settings(config), { importer: async () => redis, log, sources, retryMs });
  t.after(async () => {
    if (client.isOpen) client.destroy(); // a client that stopped by itself is closed already
    await server.close();
  });
  return { store, server, signed, log, client };
}

const refusedLines = (log) => log.seen.filter(([, text]) => text.includes('refused the sign-in'));

test('over the Redis client: a first sign-in that is refused once is accepted with a new token', async (t) => {
  const { store, server, signed, log } = await storeOver([IAM_NOT_AVAILABLE, null], t);
  await store.ping();
  assert.deepEqual(server.tokens, ['token-1', 'token-2']);
  assert.deepEqual(signed, ['token-1', 'token-2']);
  assert.deepEqual(refusedLines(log), [['WARNING', `transcript store refused the sign-in - SimpleError: ${IAM_NOT_AVAILABLE}; `
    + 'signing in again in 0.02s with a new token']]);
});

test('over the Redis client: a sign-in refused twice is the store\'s answer, and the next turn starts over', async (t) => {
  const { store, server } = await storeOver([IAM_NOT_AVAILABLE, IAM_NOT_AVAILABLE, null], t);
  await assert.rejects(store.ping(), (error) => error.message === IAM_NOT_AVAILABLE);
  assert.deepEqual(server.tokens, ['token-1', 'token-2']);
  await store.ping(); // the client had stopped; this turn connects afresh and is accepted
  assert.deepEqual(server.tokens, ['token-1', 'token-2', 'token-2']);
});

test('over the Redis client: a connection the client opens again signs in with the retry too', async (t) => {
  // The client reconnects by itself when its connection drops, and signs in again: the reconnect
  // is another path through the client than the first connect, and it carries the retry as well.
  const { store, server, client } = await storeOver([null, IAM_NOT_AVAILABLE, null], t);
  await store.ping();
  const ready = new Promise((resolve) => { client.once('ready', resolve); });
  server.drop();
  await ready;
  await store.ping();
  assert.deepEqual(server.tokens, ['token-1', 'token-1', 'token-2']); // the reconnect, refused, then a new token
});

test('over the Redis client: a turn that arrives while the client signs in again is answered at once', async (t) => {
  // As during any reconnect: the client queues nothing while it is offline, so the turn is not
  // held for the pause. It is the store's 503 for that turn, and the next one finds the store.
  const { store, server, client } = await storeOver([null, IAM_NOT_AVAILABLE, null], t, { retryMs: 300 });
  await store.ping();
  const refused = new Promise((resolve) => {
    client.on('error', (error) => { if (error.message === IAM_NOT_AVAILABLE) resolve(); });
  });
  const ready = new Promise((resolve) => { client.once('ready', resolve); });
  server.drop();
  await refused; // the reconnect's sign-in was refused, and the client waits to sign in again
  await assert.rejects(store.ping(), (error) => error.constructor.name === 'ClientOfflineError');
  await ready;
  await store.ping();
  assert.deepEqual(server.tokens, ['token-1', 'token-1', 'token-2']);
});

test('over the Redis client: a password sign-in keeps the policy it had', async (t) => {
  const refused = 'WRONGPASS invalid username-password pair or user is disabled.';
  const { store, server, log } = await storeOver([refused, refused, refused, refused, null], t, { auth: 'password' });
  await assert.rejects(store.ping(), (error) => error.message === refused);
  assert.equal(server.tokens.length, 4); // the first try and three more, as before
  assert.deepEqual(new Set(server.tokens), new Set(['test-only-password']));
  assert.deepEqual(refusedLines(log), []);
});

// --- the audit store: a token for each connection, and the store's own retry ----------------------

/** A PostgreSQL server on the loopback interface that asks every connection for a clear-text
 * password and answers it from a script - a SQLSTATE to refuse it, or null to accept - then
 * answers SELECT 1. It keeps the password of every sign-in. */
async function postgresServer(answers) {
  const passwords = [];
  const sockets = new Set();
  const message = (type, body) => {
    const head = Buffer.alloc(5);
    head.write(type);
    head.writeInt32BE(body.length + 4, 1);
    return Buffer.concat([head, body]);
  };
  const int32 = (value) => {
    const buffer = Buffer.alloc(4);
    buffer.writeInt32BE(value);
    return buffer;
  };
  const text = (value) => Buffer.from(`${value}\0`);
  const READY = message('Z', Buffer.from('I'));
  const ONE_ROW = Buffer.concat([
    message('T', Buffer.concat([Buffer.from([0, 1]), text('?column?'), int32(0), Buffer.from([0, 0]), int32(23),
      Buffer.from([0, 4]), int32(-1), Buffer.from([0, 0])])),
    message('D', Buffer.concat([Buffer.from([0, 1]), int32(1), Buffer.from('1')])),
    message('C', text('SELECT 1')),
    READY
  ]);
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let pending = Buffer.alloc(0);
    let started = false;
    socket.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      for (;;) {
        if (!started) { // the startup message has no type byte
          if (pending.length < 4 || pending.length < pending.readInt32BE(0)) return;
          pending = pending.subarray(pending.readInt32BE(0));
          started = true;
          socket.write(message('R', int32(3))); // AuthenticationCleartextPassword
          continue; // the next message may be in the same chunk
        }
        if (pending.length < 5 || pending.length < 1 + pending.readInt32BE(1)) return;
        const type = String.fromCodePoint(pending[0]);
        const body = pending.subarray(5, 1 + pending.readInt32BE(1));
        pending = pending.subarray(1 + pending.readInt32BE(1));
        if (type === 'p') {
          passwords.push(body.subarray(0, -1).toString());
          const sqlstate = answers.shift();
          if (sqlstate) {
            socket.end(message('E', Buffer.concat([Buffer.from('S'), text('FATAL'), Buffer.from('V'), text('FATAL'),
              Buffer.from('C'), text(sqlstate), Buffer.from('M'), text('authentication failed'), Buffer.from([0])])));
            return;
          }
          socket.write(Buffer.concat([message('R', int32(0)), READY]));
        } else if (type === 'Q') {
          socket.write(ONE_ROW);
        }
      }
    });
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return {
    passwords,
    port: server.address().port,
    close: () => new Promise((resolve) => {
      sockets.forEach((socket) => socket.destroy());
      server.close(resolve);
    })
  };
}

/** The helper's audit store over the installed PostgreSQL driver, to a scripted server. The helper
 * builds the pool; only the address and TLS are the test's. */
async function auditOver(answers, t, { auth = 'test' } = {}) {
  const server = await postgresServer(answers);
  const real = await import('pg');
  const RealPool = real.Pool ?? real.default.Pool;
  const { signed, sources } = countingSource();
  const log = lines();
  const pauses = [];
  class Pool extends RealPool {
    constructor(options) {
      super({ ...options, host: '127.0.0.1', port: server.port, ssl: false });
    }
  }
  const config = auth === 'test'
    ? { [`${P}username`]: 'llm_helper', [`${P}auth`]: 'test', [`${P}timeout.ms`]: '2000' }
    : { [`${P}username`]: 'llm_helper', [`${P}password`]: 'test-only-password', [`${P}timeout.ms`]: '2000' };
  const store = await postgresAuditStore(settings(config), {
    importer: async () => ({ Pool }), log, sources, pause: async (ms) => { pauses.push(ms); }
  });
  t.after(async () => {
    await store.close();
    await server.close();
  });
  return { store, server, signed, log, pauses };
}

test('over the PostgreSQL driver: every new connection is given the current token as its password', async (t) => {
  const { store, server, signed, pauses } = await auditOver([null, null], t);
  await store.ping();
  const [first, second] = [await store.pool.connect(), await store.pool.connect()]; // a second connection opens
  first.release();
  second.release();
  assert.deepEqual(server.passwords, ['token-1', 'token-1']); // the driver asked for each; the token is cached
  assert.deepEqual(signed, ['token-1']);
  assert.deepEqual(pauses, []);
});

for (const [work, sqlstate] of [['ping', '28000'], ['open', '28P01']]) {
  test(`over the PostgreSQL driver: a sign-in refused once (${sqlstate}) is accepted with a new token - ${work}()`, async (t) => {
    // this driver's pool does not try a failed connection again, so the store does, once
    const { store, server, log, pauses } = await auditOver([sqlstate, null], t);
    await store[work]();
    assert.deepEqual(server.passwords, ['token-1', 'token-2']);
    assert.deepEqual(pauses, [SIGN_IN_RETRY_MS]);
    assert.deepEqual(log.seen, [['WARNING', `transcript audit store refused the sign-in - DatabaseError sqlstate=${sqlstate}; `
      + 'signing in again in 1s with a new token']]);
  });
}

test('over the PostgreSQL driver: a sign-in refused twice is the store\'s answer', async (t) => {
  const { store, server, pauses } = await auditOver(['28000', '28000', null], t);
  await assert.rejects(store.ping(), (error) => error.code === '28000');
  assert.deepEqual(server.passwords, ['token-1', 'token-2']);
  assert.deepEqual(pauses, [SIGN_IN_RETRY_MS]);
  await store.ping(); // the next statement signs in again, and is accepted
  assert.deepEqual(server.passwords, ['token-1', 'token-2', 'token-2']);
});

test('over the PostgreSQL driver: a password sign-in is not tried again', async (t) => {
  const { store, server, log, pauses } = await auditOver(['28P01', null], t, { auth: 'password' });
  await assert.rejects(store.ping(), (error) => error.code === '28P01');
  assert.deepEqual(server.passwords, ['test-only-password']);
  assert.deepEqual(pauses, []);
  assert.deepEqual(log.seen, []);
});

test('the audit store tries only a refused sign-in again, and for a write before any statement', async () => {
  const refusal = Object.assign(new Error('authentication failed'), { code: '28000', severity: 'FATAL' });
  const statements = [];
  const client = { query: async (sql) => { statements.push(String(sql).split(' ')[0]); return { rows: [] }; }, release() {} };
  const script = [];
  const pool = {
    connect: async () => {
      const next = script.shift();
      if (next) throw next;
      return client;
    },
    query: async () => {
      const next = script.shift();
      if (next) throw next;
      return { rows: [] };
    }
  };
  const renewed = [];
  const pauses = [];
  const store = new PostgresAuditStore(pool, {
    token: { renew: () => renewed.push(1) }, log: silent, pause: async (ms) => { pauses.push(ms); }
  });
  script.push(refusal, undefined);
  await store.write({ conversation: 'c' }, []);
  assert.deepEqual(statements, ['BEGIN', 'INSERT', 'UPDATE', 'COMMIT']); // one transaction, after the retry
  assert.equal(renewed.length, 1);
  // a row that is refused, a connection that the network refuses, and a code that is not the
  // database's answer (no severity): none is a refused sign-in
  const others = [
    Object.assign(new Error('duplicate key'), { code: '23505', severity: 'ERROR' }),
    Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
    Object.assign(new Error('28 days later'), { code: '28000' })
  ];
  script.push(...others);
  const outcomes = await Promise.allSettled(others.map(() => store.turns('c')));
  assert.deepEqual(outcomes.map((outcome) => outcome.reason), others);
  assert.equal(renewed.length, 1);
  assert.deepEqual(pauses, [SIGN_IN_RETRY_MS]);
});
