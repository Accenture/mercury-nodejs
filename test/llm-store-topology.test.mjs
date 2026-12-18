/**
 * The transcript store on a regular Redis and on a Redis Cluster, and across a failover.
 *
 * The maintainer's rule for the family: every Redis client supports a regular Redis with replicas
 * for failover and a Redis Cluster for sharding. The store takes the engines' three cluster keys
 * under its own prefix: `cluster.detect: auto`, the default, asks the server which one it is at
 * the first command; any other value leaves the choice to `cluster.mode`; `cluster.nodes` names
 * the seeds. Every operation is one command or one script on one key, so on a cluster each goes
 * to the node of its key.
 *
 * A regular Redis with replicas fails over by promoting a replica. Where the old primary stays up
 * and a connection to it stays open, every write is refused with READONLY and nothing drops: the
 * store then closes its connection and sends the write once more.
 *
 * These tests run without a server; the twin of the Python pack's tests/test_llm_store_topology.py.
 * The store was driven on a Redis Cluster and on a primary with a replica, across four forms of
 * failover, when the change was made; the helper's README says how to point the live loop test
 * at either.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AppException } from 'mercury-composable';
import {
  READ_ONLY_HOLD_MS, RedisStore, redisStore, refusedReadOnly, transcript
} from '../extensions/llm-helper/llm-helper.mjs';
import { settings, silent } from './fixtures/llm-helper-fakes.mjs';

const R = 'llm.transcript.redis.';
const READ_ONLY = "READONLY You can't write against a read only replica.";
// what a server older than Redis 7 answers to a script that a read-only replica refuses
const WRAPPED = 'ERR Error running script (call to f_acd64d991c5c6d2d9805354ca281c9ed2e60db6f): '
  + "@user_script:11: @user_script: 11: -READONLY You can't write against a read only replica.";

class ErrorReply extends Error {}

const record = (turn) => transcript({
  model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'x' }], turn, pending: [], closed: false
});

/** A log that keeps its lines. */
function recorder() {
  const lines = [];
  return { lines, info: (line) => lines.push(['info', line]), warn: (line) => lines.push(['warn', line]),
    error: (line) => lines.push(['error', line]), debug() {} };
}

/** The redis package in the store's place: both constructors recorded, and a client for one
 * server that answers INFO cluster, or fails to. */
function fakeRedis(answer) {
  const made = { clients: [], clusters: [] };
  const base = (kind, options) => ({
    kind, options, isOpen: true, asked: 0, pings: 0, destroyed: 0, listeners: {},
    on(event, listener) { this.listeners[event] = listener; return this; },
    async ping() { this.pings += 1; return 'PONG'; },
    destroy() { this.destroyed += 1; this.isOpen = false; }
  });
  const redis = {
    ErrorReply,
    createClient: (options) => {
      const client = base('client', options);
      client.info = async (section) => {
        assert.equal(section, 'cluster');
        client.asked += 1;
        const reply = typeof answer === 'function' ? answer() : answer;
        if (reply instanceof Error) throw reply;
        return reply;
      };
      made.clients.push(client);
      return client;
    },
    createCluster: (options) => {
      const cluster = base('cluster', options);
      cluster.nodeClient = async () => { throw new Error('not asked in these tests'); };
      made.clusters.push(cluster);
      return cluster;
    }
  };
  return { redis, made };
}

const build = (config, redis, log = silent) => redisStore(settings({ 'llm.transcript.store': 'redis', ...config }),
  { importer: async () => redis, log });

// --- which topology ----------------------------------------------------------------------------

test('the first command asks the server, and a cluster gets the cluster client', async () => {
  const { redis, made } = fakeRedis('# Cluster\r\ncluster_enabled:1\r\n');
  const log = recorder();
  const store = await build({
    [`${R}host`]: 'redis.internal', [`${R}port`]: '6380', [`${R}username`]: 'llm-helper',
    [`${R}password`]: 'test-only-password', [`${R}ssl`]: 'true', [`${R}database`]: '2', [`${R}timeout.ms`]: '1500'
  }, redis, log);
  assert.equal(made.clusters.length, 0, 'nothing is asked and nothing is built before the first command');
  const [regular] = made.clients;
  await store.ping();
  await store.ping();
  assert.equal(regular.asked, 1, 'asked once');
  assert.equal(regular.destroyed, 1, 'the client for one server is closed when the server is a cluster');
  assert.equal(regular.pings, 0);
  assert.equal(made.clusters.length, 1);
  const [cluster] = made.clusters;
  assert.equal(store.client, cluster);
  assert.equal(cluster.pings, 2);
  // the same connection settings; a cluster is database 0, so the database key is not passed
  const { rootNodes, defaults, ...rest } = cluster.options;
  assert.deepEqual(rootNodes, [{ socket: { host: 'redis.internal', port: 6380, tls: true, connectTimeout: 1500 } }]);
  const { socket, ...shared } = defaults;
  assert.deepEqual({ tls: socket.tls, connectTimeout: socket.connectTimeout }, { tls: true, connectTimeout: 1500 });
  assert.equal(typeof socket.reconnectStrategy, 'function');
  assert.deepEqual(shared, { username: 'llm-helper', password: 'test-only-password',
    commandOptions: { timeout: 1500 }, disableOfflineQueue: true });
  assert.deepEqual(rest, { topologyRefreshOnReconnectionAttemptStrategy: 1000 },
    'while a node cannot be reached the topology is read again');
  assert.equal(typeof cluster.listeners.error, 'function', 'a lost connection must not stop the process');
  assert.deepEqual(log.lines, [['info', 'transcript store is a Redis Cluster']]);
});

test('a node of a cluster that cannot be reached keeps being tried', async () => {
  // the cluster client reads the topology again while a node is reconnecting, and ends the
  // client of a node that has left it; a client that gave up would never be replaced
  const { redis, made } = fakeRedis('cluster_enabled:1');
  await build({ [`${R}cluster.detect`]: 'off', [`${R}cluster.mode`]: 'true' }, redis);
  const retry = made.clusters[0].options.defaults.socket.reconnectStrategy;
  assert.deepEqual([0, 1, 5, 9, 50, 5000].map((retries) => retry(retries, new Error('ECONNREFUSED'))),
    [100, 200, 600, 1000, 1000, 1000]);
  // the client for one server gives up after three tries, and the next turn connects afresh
  await build({ [`${R}cluster.detect`]: 'off' }, redis);
  const cause = new Error('ECONNREFUSED');
  const gaveUp = made.clients.at(-1).options.socket.reconnectStrategy;
  assert.deepEqual([0, 2].map((retries) => gaveUp(retries, cause)), [100, 300]);
  assert.equal(gaveUp(3, cause), cause);
});

test('a regular Redis keeps the client it was asked through', async () => {
  const { redis, made } = fakeRedis('# Cluster\r\ncluster_enabled:0\r\n');
  const store = await build({}, redis);
  const [regular] = made.clients;
  await store.ping();
  await store.ping();
  assert.deepEqual([regular.asked, regular.pings, regular.destroyed], [1, 2, 0]);
  assert.equal(store.client, regular);
  assert.equal(made.clusters.length, 0);
});

for (const [mode, expectCluster] of [['false', false], ['true', true]]) {
  test(`a server that does not say leaves the choice to cluster.mode: ${mode}`, async () => {
    // INFO is not permitted to the store's user: the server answered and did not say
    const refused = "NOPERM this user has no permissions to run the 'info' command";
    const { redis, made } = fakeRedis(new ErrorReply(refused));
    const log = recorder();
    const store = await build({ [`${R}cluster.mode`]: mode }, redis, log);
    await store.ping();
    assert.equal(made.clusters.length === 1, expectCluster);
    assert.equal(made.clients[0].destroyed === 1, expectCluster);
    const warnings = log.lines.filter(([level]) => level === 'warn').map(([, line]) => line);
    assert.deepEqual(warnings, [
      'transcript store did not say whether it is a Redis Cluster - ErrorReply; '
      + `llm.transcript.redis.cluster.mode decides: ${mode}`
    ], "named by its type: a server's message may quote what was sent");
    assert.ok(!log.lines.some(([, line]) => line.includes(refused)));
  });
}

test('a server that cannot be reached is asked again by the next command', async () => {
  let reachable = false;
  const down = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6379'), { code: 'ECONNREFUSED' });
  const { redis, made } = fakeRedis(() => (reachable ? 'cluster_enabled:0' : down));
  const store = await build({}, redis);
  const [regular] = made.clients;
  await assert.rejects(store.ping(), down);
  await assert.rejects(store.ping(), down);
  assert.deepEqual([regular.asked, regular.pings], [2, 0], 'no answer is no choice: each command asks');
  assert.equal(made.clusters.length, 0);
  reachable = true;
  await store.ping();
  await store.ping();
  assert.deepEqual([regular.asked, regular.pings], [3, 2]);
});

test('two commands at once ask the server once', async () => {
  const { redis, made } = fakeRedis('cluster_enabled:1');
  const store = await build({}, redis);
  await Promise.all([store.ping(), store.ping(), store.ping()]);
  assert.equal(made.clients[0].asked, 1);
  assert.equal(made.clusters.length, 1);
  assert.equal(made.clusters[0].pings, 3);
});

for (const detect of ['off', 'false', 'manual']) {
  test(`cluster.detect ${detect} asks nothing and cluster.mode decides`, async () => {
    // as in the engines: auto asks, anything else leaves it to the boolean
    const { redis, made } = fakeRedis('cluster_enabled:1');
    const regular = await build({ [`${R}cluster.detect`]: detect }, redis);
    assert.equal(made.clusters.length, 0);
    await regular.ping();
    assert.deepEqual([made.clients[0].asked, made.clients[0].pings], [0, 1]);

    const cluster = await build({ [`${R}cluster.detect`]: detect, [`${R}cluster.mode`]: 'true' }, redis);
    assert.equal(made.clusters.length, 1, 'the cluster client is built at the start');
    assert.equal(cluster.client, made.clusters[0]);
    assert.deepEqual(made.clusters[0].options.rootNodes.map(({ socket }) => [socket.host, socket.port]),
      [['127.0.0.1', 6379]]);
    assert.equal(made.clients.length, 1, 'and no client for one server beside it');
  });
}

test('cluster.detect is auto by default and in any letter case', async () => {
  for (const config of [{}, { [`${R}cluster.detect`]: ' AUTO ' }]) {
    const { redis, made } = fakeRedis('cluster_enabled:0');
    const store = await build(config, redis);
    await store.ping();
    assert.equal(made.clients[0].asked, 1);
  }
});

test("the seeds of a cluster are the nodes it starts from", async () => {
  const { redis, made } = fakeRedis('cluster_enabled:1');
  await build({
    [`${R}cluster.detect`]: 'off', [`${R}cluster.mode`]: 'true', [`${R}port`]: '6400',
    [`${R}cluster.nodes`]: ' shard-a.internal:6379 , shard-b.internal,'
  }, redis);
  assert.deepEqual(made.clusters[0].options.rootNodes.map(({ socket }) => [socket.host, socket.port]),
    [['shard-a.internal', 6379], ['shard-b.internal', 6400]],
    "the seeds and not the store's own host; a seed without a port takes the store's port");
});

for (const seeds of ['shard-a.internal:', ':6379', 'a:b', 'a:0', 'a:65536', 'a:-1']) {
  test(`seeds that are not host and port stop the start by name: ${seeds}`, async () => {
    const { redis } = fakeRedis('cluster_enabled:0');
    await assert.rejects(build({ [`${R}cluster.nodes`]: seeds }, redis), (error) => {
      assert.ok(error instanceof AppException);
      assert.equal(error.status, 500);
      assert.equal(error.message, 'llm.transcript.redis.cluster.nodes must be host:port,host:port');
      return true;
    });
  });
}

test('cluster.mode is a switch', async () => {
  const { redis } = fakeRedis('cluster_enabled:0');
  await assert.rejects(build({ [`${R}cluster.mode`]: 'yes' }, redis), (error) => {
    assert.ok(error instanceof AppException);
    assert.equal(error.status, 500);
    assert.ok(error.message.includes('llm.transcript.redis.cluster.mode'), error.message);
    return true;
  });
});

test('a token signs in on every node of a cluster, with the one retry', async () => {
  // the token source and the retry of a refused sign-in, on the cluster client: its nodes are
  // made from the defaults, which carry the credentials provider and the retrying strategy
  const { redis, made } = fakeRedis('cluster_enabled:1');
  const token = { renewed: 0, get: async () => 'test-token', renew() { this.renewed += 1; } };
  const log = recorder();
  await redisStore(settings({
    'llm.transcript.store': 'redis', [`${R}ssl`]: 'true', [`${R}username`]: 'llm-helper', [`${R}auth`]: 'test',
    [`${R}cluster.detect`]: 'off', [`${R}cluster.mode`]: 'true'
  }), { importer: async () => redis, log, sources: { test: async () => token }, major: () => 6, retryMs: 20 });
  const { defaults } = made.clusters[0].options;
  assert.equal(defaults.password, undefined);
  assert.deepEqual(await defaults.credentialsProvider.credentials(), { username: 'llm-helper', password: 'test-token' });
  const retry = defaults.socket.reconnectStrategy;
  const refusal = new ErrorReply('WRONGPASS invalid username-password pair or user is disabled.');
  assert.equal(retry(0, refusal), 20, 'a refused sign-in is tried once more');
  assert.equal(token.renewed, 1, 'with a new token');
  assert.equal(retry(1, refusal), refusal, 'a second refusal is the store\'s answer');
  made.clusters[0].listeners['node-ready']();
  assert.equal(retry(0, refusal), 20, 'after a node was ready the next refusal is a first one again');
  assert.equal(retry(7, new Error('ECONNREFUSED')), 800, 'a dropped connection keeps being tried');
});

// --- a failover of a regular Redis ---------------------------------------------------------------

/** A client for one server whose writes are refused a number of times, as by a server that became
 * a read-only replica, and then accepted. */
function refusing(refusals, { cluster = false } = {}) {
  const client = {
    sent: [], destroyed: 0, connects: 0, isOpen: true,
    answer(command, value) {
      this.sent.push(command);
      if (refusals.length > 0) throw refusals.shift();
      return value;
    },
    async eval() { return this.answer('EVAL', 1); },
    async del() { return this.answer('DEL', 1); },
    async expire() { return this.answer('EXPIRE', true); },
    async set() { return this.answer('SET', 'OK'); },
    async hGet() { return this.answer('HGET', null); },
    async connect() { this.connects += 1; this.isOpen = true; }
  };
  if (cluster) {
    client.nodeClient = async () => { throw new Error('not asked'); };
  } else {
    client.destroy = () => { client.destroyed += 1; client.isOpen = false; };
  }
  return client;
}

test('a refusal of a read-only replica is read in the forms a server gives it', () => {
  assert.equal(refusedReadOnly(new ErrorReply(READ_ONLY)), true);
  assert.equal(refusedReadOnly(new ErrorReply(`${READ_ONLY} script: acd64d99, on @user_script:11.`)), true);
  assert.equal(refusedReadOnly(new ErrorReply(WRAPPED)), true, 'a server older than Redis 7');
  assert.equal(refusedReadOnly(new ErrorReply('WRONGTYPE Operation against a key holding the wrong kind of value')), false);
  assert.equal(refusedReadOnly(new Error('The client is closed')), false);
  assert.equal(refusedReadOnly(undefined), false);
});

for (const [name, text] of [['READONLY', READ_ONLY], ["wrapped in a script's error by a server older than Redis 7", WRAPPED]]) {
  test(`a write that a read-only replica refuses is sent once more on a new connection: ${name}`, async () => {
    const client = refusing([new ErrorReply(text)]);
    const log = recorder();
    const store = new RedisStore(client, { log });
    assert.equal(await store.save('a'.repeat(32), 0, record(1), 60), true);
    assert.deepEqual(client.sent, ['EVAL', 'EVAL'], 'refused, then sent once more');
    assert.deepEqual([client.destroyed, client.connects], [1, 1], 'the connection is closed and opened in between');
    assert.deepEqual(log.lines, [['warn',
      'transcript store refused a write as a read-only replica - its primary has moved; connecting again']]);
  });
}

test('every write of the store follows the primary', async () => {
  const conversation = 'b'.repeat(32);
  for (const [send, command] of [
    [(store) => store.markAudited(conversation, 1), 'EVAL'],
    [(store) => store.release(conversation, 0), 'DEL'],
    [(store) => store.release(conversation, 60), 'EXPIRE'],
    [(store) => store.sweepLock(1000), 'SET']
  ]) {
    const client = refusing([new ErrorReply(READ_ONLY)]);
    await send(new RedisStore(client, { log: silent }));
    assert.deepEqual(client.sent, [command, command], command);
    assert.equal(client.destroyed, 1, command);
  }
});

test('a server that stays read-only is refused and costs one reconnect in the hold', async () => {
  // the address has not moved yet: the new connection reaches the same server. The caller sees
  // the refusal, and a connection just opened is kept
  const conversation = 'c'.repeat(32);
  let now = 100_000;
  const refusals = Array.from({ length: 5 }, () => new ErrorReply(READ_ONLY));
  const client = refusing(refusals);
  const store = new RedisStore(client, { log: silent, now: () => now });
  await assert.rejects(store.save(conversation, 0, record(1), 60), ErrorReply);
  assert.deepEqual(client.sent, ['EVAL', 'EVAL']);
  assert.equal(client.destroyed, 1);
  now += READ_ONLY_HOLD_MS / 2;
  await assert.rejects(store.save(conversation, 0, record(1), 60), ErrorReply);
  assert.deepEqual(client.sent, ['EVAL', 'EVAL', 'EVAL'], 'not sent again inside the hold');
  assert.equal(client.destroyed, 1);
  // past the hold the next refusal connects again, and the address now leads to the primary
  now += READ_ONLY_HOLD_MS;
  refusals.splice(0, refusals.length, new ErrorReply(READ_ONLY));
  assert.equal(await store.save(conversation, 0, record(1), 60), true);
  assert.equal(client.destroyed, 2);
});

test('another answer of the server is no failover', async () => {
  const wrong = new ErrorReply('WRONGTYPE Operation against a key holding the wrong kind of value');
  const client = refusing([wrong]);
  await assert.rejects(new RedisStore(client, { log: silent }).save('d'.repeat(32), 0, record(1), 60), wrong);
  assert.deepEqual(client.sent, ['EVAL']);
  assert.equal(client.destroyed, 0);
});

test('a read is not sent again', async () => {
  // a replica serves a read; a read that fails is the caller's to see
  const refusal = new ErrorReply(READ_ONLY);
  const client = refusing([refusal]);
  await assert.rejects(new RedisStore(client, { log: silent }).load('e'.repeat(32)), refusal);
  assert.deepEqual(client.sent, ['HGET']);
  assert.equal(client.destroyed, 0);
});

test('a cluster client is left to follow its own failover', async () => {
  // the cluster client follows the failover of a shard by the cluster's redirects; it has no one
  // connection for the store to close
  const refusal = new ErrorReply(READ_ONLY);
  const client = refusing([refusal], { cluster: true });
  await assert.rejects(new RedisStore(client, { log: silent }).save('f'.repeat(32), 0, record(1), 60), refusal);
  assert.deepEqual(client.sent, ['EVAL']);
});

test('the audit sweep scans every primary of a cluster', async () => {
  const pages = { a: [`transcript:${'1'.repeat(32)}`, 'transcript:audit:sweep'], b: [`transcript:${'2'.repeat(32)}`] };
  const fields = { [`transcript:${'1'.repeat(32)}`]: ['2', '1'], [`transcript:${'2'.repeat(32)}`]: ['3', '3'] };
  const scanned = [];
  const cluster = {
    isOpen: true,
    masters: [{ id: 'a' }, { id: 'b' }],
    async nodeClient(master) {
      return { async* scanIterator(options) { scanned.push([master.id, options]); yield pages[master.id]; } };
    },
    async hmGet(key) { return fields[key]; }
  };
  assert.deepEqual(await new RedisStore(cluster, { log: silent }).unaudited(), ['1'.repeat(32)]);
  assert.deepEqual(scanned, [['a', { MATCH: 'transcript:*', COUNT: 100 }], ['b', { MATCH: 'transcript:*', COUNT: 100 }]]);
});
