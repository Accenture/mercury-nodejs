/**
 * The health checks of the LLM helper's two stores - llm.transcript.health for the transcript
 * store and llm.audit.health for the transcript audit store - the twin of the Python pack's
 * tests/test_llm_store_health.py.
 *
 * The maintainer's rule: a health check for a data store uses the lightest means to test that the
 * database is available, and signs in with the credentials the store is given. So each check is
 * one round trip through the store's own client - PING, SELECT 1 - within a deadline of its own,
 * and the reply names a failure by its type, never by the driver's message. The shared file
 * test/vectors/llm-health-vectors.json holds what both packs say; the tests after it hold what a
 * vector cannot express, and what is this runtime's own: an error's `code`.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { AppException, defaultRegistry, FunctionRegistry, parseYaml } from 'mercury-composable';
import {
  createLlmHelper, failureType, MemoryAuditStore, MemoryStore, PostgresAuditStore, RedisStore, redisStore
} from '../extensions/llm-helper/llm-helper.mjs';
import { fakeBackend, settings } from './fixtures/llm-helper-fakes.mjs';

const VECTORS_FILE = new URL('./vectors/llm-health-vectors.json', import.meta.url);
// the contract both packs repeat: the same file, byte for byte, in mercury-python
const VECTORS_SHA256 = 'b37c690d424178e15dcb69256fe5c16f055e9010d588b4e86ba881b4744ad206';
const SHARED = JSON.parse(readFileSync(VECTORS_FILE, 'utf8'));
const SHIPPED = new URL('../extensions/llm-helper/resources/application.yml', import.meta.url);
const INFO = { type: 'info' };
const HEALTH = { type: 'health' };
const TIMEOUT_KEY = 'llm.transcript.health.timeout.ms';

/** The helper's own lines, each a level and a text, as the shared file writes them. */
function lines() {
  const seen = [];
  return {
    seen,
    info: (text) => seen.push(['INFO', text]),
    warn: (text) => seen.push(['WARNING', text]),
    error: (text) => seen.push(['ERROR', text])
  };
}

/** An error of a type's name; with a SQLSTATE it is a database error as pg reports one. */
function errorOf({ type, message, sqlstate }) {
  const Kind = { [type]: class extends Error {} }[type];
  const error = new Kind(message);
  return sqlstate ? Object.assign(error, { code: sqlstate, severity: 'FATAL' }) : error;
}

/** The store behind a case: each round trip does what the step's probe says. It stands for the
 * Redis client (`ping`) and for the PostgreSQL pool (`query`). */
class Scripted {
  probe = {};

  roundTrips = 0;

  isOpen = true; // the Redis client's flag: the store connects first when it is false

  async roundTrip() {
    const { probe } = this; // a probe in flight keeps its own script when the next step sets another
    this.roundTrips += 1;
    if (probe.hangs) {
      await new Promise(() => {});
    }
    if (probe.after_ms !== undefined) {
      await sleep(probe.after_ms);
    }
    if (probe.fails) {
      throw errorOf(probe.fails);
    }
  }

  async ping() {
    await this.roundTrip();
    return 'PONG';
  }

  async query(text) {
    assert.equal(text, 'SELECT 1');
    await this.roundTrip();
    return { rows: [{ '?column?': 1 }] };
  }
}

function healthHelper({ config = {}, store, audit, log = lines() } = {}) {
  const helper = createLlmHelper({
    prop: settings(config), backend: () => fakeBackend({}).backend, store: async () => store,
    audit: async () => audit, registry: new FunctionRegistry(), log, trace: () => {}
  });
  return { helper, log };
}

/** A check's outcome as the shared file writes it: the status and the text. */
async function outcomeOf(check) {
  try {
    return { status: 200, message: await check(HEALTH) };
  } catch (error) {
    assert.ok(error instanceof AppException, String(error?.stack ?? error));
    return { status: error.status, message: error.message };
  }
}

// --- the shared contract: test/vectors/llm-health-vectors.json ----------------------------------

test('the health vector file is the one the python twin runs', () => {
  const digest = createHash('sha256').update(readFileSync(VECTORS_FILE)).digest('hex');
  assert.equal(digest, VECTORS_SHA256, 'the shared vector file changed - update both packs');
  assert.equal(SHARED.key, TIMEOUT_KEY);
});

for (const c of SHARED.cases) {
  test(`store health contract: ${c.name}`, async () => {
    const scripted = new Scripted();
    const { helper, log } = healthHelper({
      config: c.config,
      store: c.config['llm.transcript.store'] === 'redis' ? new RedisStore(scripted) : new MemoryStore(),
      audit: new PostgresAuditStore(scripted)
    });
    const check = { 'llm.transcript.health': helper.transcriptHealth, 'llm.audit.health': helper.auditHealth }[c.route];
    assert.deepEqual(await check(INFO), c.info);
    let number = 0;
    for (const step of c.steps) {
      number += 1;
      scripted.probe = step.probe ?? {};
      let told = log.seen.length;
      const outcomes = await Promise.all( // NOSONAR - sequential: one step at a time, its checks at once
        Array.from({ length: step.together ?? 1 }, () => outcomeOf(check)));
      for (const outcome of outcomes) {
        assert.deepEqual(outcome, step.expect, `step ${number}`);
      }
      assert.deepEqual(log.seen.slice(told), step.log, `step ${number}`);
      if (step.settle_ms !== undefined) {
        told = log.seen.length;
        await sleep(step.settle_ms); // NOSONAR - sequential: the probe that was left to end, before the next step
        assert.deepEqual(log.seen.slice(told), step.then_log, `step ${number}, settled`);
      }
    }
    if (c.round_trips !== undefined) {
      assert.equal(scripted.roundTrips, c.round_trips);
    }
  });
}

for (const entry of SHARED.start) {
  test(`the deadline at start: ${JSON.stringify(entry.value)}`, async () => {
    const { helper, log } = healthHelper({ config: { [SHARED.key]: entry.value } });
    if (entry.error === null) {
      await helper.settingsBoot();
      assert.deepEqual(log.seen, []);
      return;
    }
    await assert.rejects(helper.settingsBoot(), (error) => error instanceof AppException && error.message === entry.error);
    assert.deepEqual(log.seen, [['ERROR', `llm.helper cannot start - ${entry.error}`]]);
  });
}

// --- what a vector cannot express, and what is this runtime's own --------------------------------

test('the two checks are private functions of the helper', () => {
  for (const route of ['llm.transcript.health', 'llm.audit.health']) {
    const service = defaultRegistry.get(route);
    assert.ok(service !== undefined, route);
    assert.equal(service.isPrivate, true, route);
    assert.equal(service.instances, 5, route);
  }
});

test('the shipped configuration reports the stores and lets the model check decide', () => {
  // Listed as optional, a store that does not answer is reported and /health stays UP. Mandatory is
  // the installation's choice: /livenessprobe follows /health, so a mandatory store that is down has
  // every copy restarted, plain llm.chat calls included.
  const shipped = parseYaml(readFileSync(SHIPPED, 'utf8'));
  assert.equal(shipped['mandatory.health.dependencies'], 'llm.health');
  assert.equal(shipped['optional.health.dependencies'], 'llm.transcript.health, llm.audit.health');
});

test('a failure is told by its type, its SQLSTATE or its system code, and nothing of its message', () => {
  // /health is read without a sign-in, and a driver's message names the host, the port and the user
  const refused = Object.assign(new Error('connect ECONNREFUSED 10.0.0.7:6379'), { code: 'ECONNREFUSED' });
  assert.equal(failureType(refused), 'Error code=ECONNREFUSED');
  assert.equal(failureType(new AggregateError([refused], 'all attempts failed')), 'AggregateError');
  assert.equal(failureType(Object.assign(new AggregateError([refused]), { code: 'ECONNREFUSED' })),
    'AggregateError code=ECONNREFUSED');
  assert.equal(failureType(errorOf({ type: 'DatabaseError', message: 'x', sqlstate: '57P01' })), 'DatabaseError sqlstate=57P01');
  assert.equal(failureType(new TypeError('x')), 'TypeError');
  // a code is told only when it is a system code: letters, digits and underscores, upper case
  assert.equal(failureType(Object.assign(new Error('x'), { code: 'user mercury at 10.0.0.7' })), 'Error');
  assert.equal(failureType(Object.assign(new Error('x'), { code: 42 })), 'Error');
  assert.equal(failureType({ name: 'ReplyError', message: 'WRONGPASS' }), 'ReplyError');
  assert.equal(failureType(undefined), 'Error');
});

test('the reply of a store that refuses a connection names no host and no port', async () => {
  const refused = Object.assign(new Error('connect ECONNREFUSED 10.0.0.7:6379'), { code: 'ECONNREFUSED' });
  const client = { isOpen: true, ping: async () => { throw refused; } };
  const { helper, log } = healthHelper({ config: { 'llm.transcript.store': 'redis' }, store: new RedisStore(client) });
  await assert.rejects(helper.transcriptHealth(HEALTH), (error) => error instanceof AppException && error.status === 503
    && error.message === 'transcript store redis not answering - Error code=ECONNREFUSED');
  assert.deepEqual(log.seen, [['WARNING',
    'transcript store redis not answering - Error code=ECONNREFUSED: connect ECONNREFUSED 10.0.0.7:6379']]);
});

test('the redis check goes through the store\'s own client, which connects when it is not open', async () => {
  const calls = [];
  const client = {
    isOpen: false,
    connect: async () => { calls.push('connect'); client.isOpen = true; },
    ping: async () => { calls.push('ping'); return 'PONG'; }
  };
  const store = new RedisStore(client);
  const { helper } = healthHelper({ config: { 'llm.transcript.store': 'redis' }, store });
  assert.equal(await helper.transcriptHealth(HEALTH), 'transcript store redis is running fine');
  assert.equal(await helper.transcriptHealth(HEALTH), 'transcript store redis is running fine');
  assert.deepEqual(calls, ['connect', 'ping', 'ping'], 'signed in once, as a turn is; a probe is one round trip');
});

test('the audit check is one SELECT 1 through the store\'s own pool', async () => {
  const statements = [];
  const pool = { query: async (text, params) => { statements.push([text, params ?? null]); return { rows: [] }; } };
  const { helper } = healthHelper({
    config: { 'llm.transcript.store': 'memory', 'llm.transcript.audit': 'postgres' }, audit: new PostgresAuditStore(pool)
  });
  assert.equal(await helper.auditHealth(HEALTH), 'transcript audit store postgres is running fine');
  assert.deepEqual(statements, [['SELECT 1', null]]);
});

test('the memory stores answer without a round trip', async () => {
  const { helper, log } = healthHelper({
    config: { 'llm.transcript.store': 'memory', 'llm.transcript.audit': 'postgres' },
    store: new MemoryStore(), audit: new MemoryAuditStore()
  });
  assert.equal(await helper.transcriptHealth(HEALTH), 'transcript store memory is running fine');
  assert.equal(await helper.auditHealth(HEALTH), 'transcript audit store memory is running fine');
  assert.deepEqual(log.seen, []);
});

test('a store that hangs is reported at the check\'s deadline, not at the store\'s timeout', async () => {
  const scripted = new Scripted();
  scripted.probe = { hangs: true };
  const { helper } = healthHelper({
    config: { 'llm.transcript.store': 'redis', [TIMEOUT_KEY]: '50' }, store: new RedisStore(scripted, { timeoutMs: 5000 })
  });
  const started = performance.now();
  await assert.rejects(helper.transcriptHealth(HEALTH), /TimeoutError$/);
  assert.ok(performance.now() - started < 1000, 'within a second, where the store\'s own timeout is five');
});

test('the redis client tells the log a kind of error once, until it is ready again', async () => {
  // an offline client reports every attempt to connect - four for one command - and a container
  // manager asks every few seconds: the log has what is wrong once, and again after a recovery
  const listeners = {};
  const redis = { createClient: () => ({ on: (event, listener) => { listeners[event] = listener; } }) };
  const log = lines();
  await redisStore(settings({}), { importer: async () => redis, log });
  const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6379'), { code: 'ECONNREFUSED' });
  for (let attempt = 0; attempt < 8; attempt += 1) listeners.error(refused);
  listeners.error(new Error('Socket closed unexpectedly'));
  listeners.error(refused);
  assert.deepEqual(log.seen, [
    ['WARNING', 'transcript store - Error: connect ECONNREFUSED 127.0.0.1:6379'],
    ['WARNING', 'transcript store - Error: Socket closed unexpectedly']
  ]);
  listeners.ready();
  listeners.error(refused);
  assert.deepEqual(log.seen[2], ['WARNING', 'transcript store - Error: connect ECONNREFUSED 127.0.0.1:6379']);
  assert.equal(log.seen.length, 3);
});

test('the redis client\'s log keeps a bounded count of the kinds it has told', async () => {
  const listeners = {};
  const redis = { createClient: () => ({ on: (event, listener) => { listeners[event] = listener; } }) };
  const log = lines();
  await redisStore(settings({}), { importer: async () => redis, log });
  for (let number = 0; number < 100; number += 1) listeners.error(new Error(`attempt ${number}`));
  assert.equal(log.seen.length, 100, 'a message that changes every time is told every time');
  for (let number = 68; number < 100; number += 1) listeners.error(new Error(`attempt ${number}`));
  assert.equal(log.seen.length, 100, 'and the last 32 kinds are remembered');
  listeners.error(new Error('attempt 0'));
  assert.equal(log.seen.length, 101, 'an older one is told again');
});
