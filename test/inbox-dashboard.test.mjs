/**
 * The Inbox dashboard (extensions/inbox-dashboard/inbox-dashboard.mjs).
 *
 * The shared vectors first (test/vectors/inbox-dashboard-vectors.json, byte for byte the file of the Python pack,
 * whose script writes it): the row the intake writes for a message or the 400 that refuses it, a question's states
 * over an order of messages, the request an answer sends, the bodies of the answer and the comment calls, what
 * GET /api/inbox/messages asks for and the page it returns, the replay, a cursor, a page size, a time, the white
 * space around a text, a message id, the search pattern, an expiry and the settings. What a consumer does with a
 * message is the engines' rule, held by the consume cases of their own file
 * (test/vectors/ask-person-protocol-vectors.json). Then the application in process: the intake behind the Kafka flow
 * adapter's dataset, the API over the host - the list, one message, the stream, the answer sent to a stand-in for an
 * engine, a comment, the transcripts - the resume link kept out of every answer and of the log, who is at the page on
 * both paths, the PostgreSQL store's statements on a recording fake of the pool, the boot, and - gated on
 * INBOX_TEST_URL - the schema and the states on a live PostgreSQL.
 */
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import {
  AppConfig, AppException, appConfig, AsyncHttpRequest, defaultRegistry, EventApiServer, EventEnvelope, FunctionRegistry, isoUtc,
  parseYaml, PostOffice, setLogWriter
} from 'mercury-composable';
import * as ib from '../extensions/inbox-dashboard/inbox-dashboard.mjs';

const FOLDER = new URL('../extensions/inbox-dashboard/', import.meta.url);
const REST_YAML = fileURLToPath(new URL('resources/rest.yaml', FOLDER));
const APPLICATION_YML = fileURLToPath(new URL('resources/application.yml', FOLDER));
const ADAPTER_YAML = fileURLToPath(new URL('resources/kafka-flow-adapter.yaml', FOLDER));
const SCHEMA = new URL('schema/postgres.sql', FOLDER);
const TRANSCRIPT_SCHEMA = new URL('../extensions/llm-helper/schema/postgres.sql', import.meta.url);
const VECTORS_FILE = new URL('./vectors/inbox-dashboard-vectors.json', import.meta.url);
const PROTOCOL_FILE = new URL('./vectors/ask-person-protocol-vectors.json', import.meta.url);
// the file both packs hold - change it in both or in neither - and the engines' file as the Java repository holds it
const VECTORS_SHA256 = '210421eed93e0dd6105c33293e162aacdee3e36c0cc9349bbf19677072f1e940';
const PROTOCOL_SHA256 = 'a82e68dd9408d0a1b50a9ba7d3c02133f479d58091501f94a7bc0a7088331087';
const VECTORS = JSON.parse(readFileSync(VECTORS_FILE, 'utf8'));
const PROTOCOL = JSON.parse(readFileSync(PROTOCOL_FILE, 'utf8'));
const LOGGER = 'inbox-dashboard';

const ISSUER = 'https://issuer.example.test';
const AUDIENCE = 'inbox';
const TOKEN = 'v1.token-placeholder';
const DEAD = 'http://127.0.0.1:9';
const ONE = '1'.repeat(32);
const TWO = '2'.repeat(32);
const THREE = '3'.repeat(32);
const FOUR = '4'.repeat(32);
const FIVE = '5'.repeat(32);
const SIX = '6'.repeat(32);
const SEVEN = '7'.repeat(32);
const EIGHT = '8'.repeat(32);
const NINE = '9'.repeat(32);
const CONVERSATION_A = 'a'.repeat(32);
const CONVERSATION_B = 'b'.repeat(32);
const BASE = { [ib.STORE]: 'memory', [ib.AUTH]: 'none', 'event.stream.keep.alive': '1s', [ib.REPLY_TIMEOUT]: '2s' };

const caseOf = (section, name) => VECTORS[section].find((c) => c.name === name);
const messageOf = (name) => ({ ...caseOf('intake_cases', name).message });
const refusedWith = (status, message) => (e) => e instanceof AppException && e.status === status && e.message === message;
const stampAt = (offsetMs) => isoUtc(new Date(Date.now() + offsetMs));
const pause = (ms) => new Promise((done) => { setTimeout(done, ms); });

/** A question as an engine publishes it now, whose resume link is the stand-in engine's. */
function question(base, id = ONE, fields = {}) {
  return {
    ...messageOf('a question'), id, time: isoUtc(), expires_at: stampAt(2 * 86_400_000),
    resume: { method: 'POST', url: `${base}/api/graph/contract-review`, headers: { 'X-Correlation-Id': 'contract101', 'X-Resume-Token': TOKEN } },
    ...fields
  };
}

const answer = (questionId = ONE, id = TWO, fields = {}) => ({ ...messageOf('an answer'), id, question_id: questionId, time: isoUtc(), ...fields });
const notification = (questionId = ONE, id = THREE) => ({
  ...messageOf('a notification that follows a question'), id, question_id: questionId, time: isoUtc()
});

/** What the Kafka flow adapter hands a function for a record with serializer 'json'. */
const dataset = (message, topic = 'ask-person') => ({
  header: { type: 'question' }, body: message, metadata: { topic, partition: 0, offset: 7, timestamp: 1 }
});
const take = (message, topic = 'ask-person') => ib.intake({}, dataset(message, topic));
/** A comment as a gateway publishes one: the agent's hand-over of the shared file, on a question of a test. */
const commentOn = (questionId = ONE, id = SEVEN, fields = {}) => ({
  ...messageOf('a comment of another gateway'), id, question_id: questionId, ...fields
});
const hexId = (number) => number.toString(16).padStart(32, '0');

/** Keep a comment as this dashboard keeps one that a person wrote in it. */
async function note(questionId, who, written, referTo = null, at = isoUtc(), id = SEVEN) {
  const message = commentOn(questionId, id, { text: written, time: at, by: { kind: 'human', id: who, via: 'inbox-dashboard' } });
  if (referTo === null) delete message.refer_to;
  else message.refer_to = referTo;
  return ib.store().comment(ib.commentFields(message, at), at);
}

/** Set keys on the shared configuration, reload the settings, give the module a fresh store, wake-ups and feed. */
function configure(values) {
  for (const [key, value] of Object.entries(values)) appConfig().set(key, value);
  ib.reset();
  const settings = ib.configure();
  return Object.assign(() => {
    for (const key of Object.keys(values)) appConfig().set(key, undefined);
    ib.reset();
  }, { settings });
}

/** The lines the application's logger writes while the work runs, as text. */
async function logged(work) {
  const lines = [];
  const previous = setLogWriter((line) => {
    if (line.source === LOGGER) lines.push(typeof line.message === 'string' ? line.message : JSON.stringify(line.message));
  });
  try {
    await work();
  } finally {
    setLogWriter(previous);
  }
  return lines;
}

const listen = (server) => new Promise((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen(`http://127.0.0.1:${server.address().port}`)));
const close = (server) => new Promise((resolveClose) => { server.closeAllConnections(); server.close(() => resolveClose()); });
const getJson = async (url, headers = {}) => { const response = await fetch(url, { headers }); return [response.status, await response.json()]; };
const postJson = async (url, body, headers = {}) => {
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return [response.status, await response.json()];
};

// --- the shared vectors -------------------------------------------------------------------------

test('the vector file is the one the Python twin runs', () => {
  assert.equal(createHash('sha256').update(readFileSync(VECTORS_FILE)).digest('hex'), VECTORS_SHA256, "update both packs' pins when the shared file changes");
  assert.equal(VECTORS.contract, 'inbox-dashboard');
  assert.equal(VECTORS.version, 2);
  for (const section of ['intake_cases', 'state_cases', 'reply_cases', 'comment_message_cases', 'answers_cases', 'comment_cases', 'query_cases', 'page_cases',
    'replay_cases', 'cursor_cases', 'page_size_cases', 'time_cases', 'text_cases', 'id_cases', 'like_cases', 'expired_cases', 'settings_cases']) {
    assert.ok(VECTORS[section].length > 0, section);
  }
});

test("the protocol file is the engines'", () => {
  // byte for byte the file of the Java repository (extensions/ask-person, the contract of ADR-0043)
  assert.equal(createHash('sha256').update(readFileSync(PROTOCOL_FILE)).digest('hex'), PROTOCOL_SHA256);
  assert.equal(PROTOCOL.spec, ib.SPEC);
});

for (const c of PROTOCOL.consume.cases) {
  test(`a consumer accepts, ignores or refuses by the engines' cases: ${c.name}`, () => {
    assert.deepEqual(ib.checkMessage(c.message), [c.expect, c.reason ?? null]);
  });
}

for (const c of VECTORS.intake_cases) {
  test(`intake: ${c.name}`, () => {
    const [verdict, reason] = ib.checkMessage(c.message);
    if (c.ignored) {
      assert.equal(verdict, 'ignore');
    } else if ('comment' in c) {
      assert.equal(verdict, 'accept');
      assert.deepEqual(ib.commentFields(c.message, c.now), c.comment);
    } else if ('row' in c) {
      assert.equal(verdict, 'accept');
      const { message, ...fields } = ib.rowFields(c.message, c.topic, c.now);
      assert.deepEqual(message, c.message, 'the message is kept as it came');
      assert.deepEqual(fields, c.row);
    } else if (verdict === 'refuse') {
      assert.equal(reason, c.error);
      assert.equal(c.status, 400);
    } else {
      const kept = c.message.type === ib.COMMENT ? () => ib.commentFields(c.message, c.now) : () => ib.rowFields(c.message, c.topic, c.now);
      assert.throws(kept, refusedWith(c.status, c.error));
    }
  });
}

/** One step of a state case on a store, and what it changed as the case tells it: the kind, the id and the state. */
async function step(store, s) {
  const told = (rows) => rows.map((row) => ['message', row.id, row.state]);
  if ('intake' in s) return told(await store.intake(ib.rowFields(s.intake, s.topic, s.now), s.now));
  if ('sweep' in s) return told(await store.sweep(s.sweep, s.pending_before));
  if ('pending' in s || 'reopen' in s) {
    const row = 'pending' in s ? await store.pending(s.pending, s.who, s.now) : await store.reopen(s.reopen, s.now);
    return row === null ? null : told([row]);
  }
  const kept = await store.comment(ib.commentFields(s.comment, s.now), s.now);
  return kept.changes.map((change) => ('type' in change ? ['message', change.id, change.state] : ['comment', change.id, null]));
}

const standing = (row) => ({
  id: row.id, seq: row.seq, type: row.type, state: row.state, resume: 'resume' in row.message, answered_by: row.answered_by,
  answered_at: row.answered_at, assigned_to: row.assigned_to, pending_by: row.pending_by, pending_at: row.pending_at,
  updated_at: row.updated_at
});
const byId = (a, b) => (a.id < b.id ? -1 : 1);

async function shownOf(store, id) {
  const found = await store.detail(id);
  return {
    answer: found.answer === null ? null : found.answer.id, comments: found.comments.map((comment) => comment.id),
    notifications: found.notifications.map((row) => row.id), resume_shown: 'resume' in ib.publicDetail(found).message.message
  };
}

/** A state case on a store: what each step returns, the rows as they stand, the comments and what one message shows. */
async function runStateCase(store, c) {
  for (const s of c.steps) assert.deepEqual(await step(store, s), s.changes, `${c.name}: ${JSON.stringify(s).slice(0, 120)}`);
  const [rows, comments] = await store.since(0, 1000);
  assert.deepEqual([...rows].sort(byId).map(standing), c.rows, c.name);
  assert.deepEqual(comments.map(ib.publicComment), c.comments, c.name);
  assert.equal(await store.latest(), Math.max(0, ...rows.map((row) => row.seq), ...comments.map((comment) => comment.seq)), c.name);
  for (const [id, shown] of Object.entries(c.detail ?? {})) assert.deepEqual(await shownOf(store, id), shown, c.name);
}

for (const c of VECTORS.state_cases) {
  test(`state: ${c.name}`, () => runStateCase(new ib.MemoryInboxStore(), c));
}

for (const c of VECTORS.reply_cases) {
  test(`reply: ${c.name}`, () => {
    if ('request' in c) {
      assert.deepEqual(ib.replyRequest(c.message, c.answers, c.who), c.request);
    } else {
      assert.throws(() => ib.replyRequest(c.message, c.answers, c.who), (e) => e instanceof ib.ReplyError && e.status === c.status && e.message === c.error);
    }
  });
}

for (const c of VECTORS.answers_cases) {
  test(`answers: ${c.name}`, () => {
    if ('answers' in c) assert.deepEqual(ib.answersOf(c.body), c.answers);
    else assert.throws(() => ib.answersOf(c.body), refusedWith(c.status, c.error));
  });
}

// the comment that a person's text is published as, and what the inbox keeps it as
for (const c of VECTORS.comment_message_cases) {
  test(`comment message: ${c.name}`, () => {
    const asked = { ...ib.rowFields(c.question, 'ask-person', c.now), seq: 1 };
    const message = ib.commentMessage(asked, c.text, c.refer_to, c.who, c.id, c.now);
    assert.deepEqual(message, c.message);
    assert.deepEqual(ib.checkMessage(message), ['accept', null], 'a consumer of the protocol accepts it');
    assert.deepEqual(ib.commentFields(message, c.now), c.kept);
  });
}

for (const c of VECTORS.comment_cases) {
  test(`comment: ${c.name}`, () => {
    if ('text' in c) assert.deepEqual(ib.commentOf(c.body), [c.text, c.refer_to]);
    else assert.throws(() => ib.commentOf(c.body), refusedWith(c.status, c.error));
  });
}

// what GET /api/inbox/messages asks for, from its parameters as the request wrote them; a cursor is told in its digits
for (const c of VECTORS.query_cases) {
  test(`query: ${c.name}`, () => {
    if ('asked' in c) {
      const query = ib.messagesQuery(c.query);
      assert.deepEqual({ ...query, since: query.since === null ? null : String(query.since) }, c.asked);
    } else {
      assert.throws(() => ib.messagesQuery(c.query), refusedWith(c.status, c.error));
    }
  });
}

/** The change sequence a row of a page case stands at: the number its id spells, as the Python twin's rows have it. */
function seqOf(id) {
  const big = BigInt(`0x${id}`);
  return big > Number.MAX_SAFE_INTEGER ? big : Number(big);
}

const pageRow = (held) => ({
  id: held.id, seq: seqOf(held.id), type: held.type, question_id: held.type === 'question' ? held.id : null, graph_id: held.graph_id,
  correlation_id: held.correlation_id, node: null, turn: null, topic: 'ask-person', summary: held.summary ?? null,
  message: 'description' in held ? { description: held.description } : {}, sent_at: held.sent_at, received_at: held.sent_at,
  state: held.state, screening: null, expires_at: null, updated_at: held.sent_at, assigned_to: held.assigned_to ?? null,
  pending_by: null, pending_at: null, answered_by: null, answered_at: null
});
const shownPage = (page) => ({ ids: page.messages.map((row) => row.id), next: page.next, more: page.more });
const askedPage = (query) => ({ ids: query.ids, next: query.next, more: query.more });

test('the page cases filter, order and page the messages', async () => {
  // the page by the pure function and by the memory store, which answer alike
  for (const c of VECTORS.page_cases) {
    const rows = c.rows.map(pageRow);
    const store = new ib.MemoryInboxStore();
    for (const row of rows) store.rows.set(row.id, row);
    for (const query of c.queries) {
      const asked = ib.messagesQuery(query.query);
      assert.deepEqual(shownPage(ib.pageOf(ib.pageRows(rows, asked), asked.limit)), askedPage(query), JSON.stringify(query.query));
      assert.deepEqual((await store.page(asked)).map((row) => row.id), query.ids, JSON.stringify(query.query));
    }
  }
});

test('the replay cases tell the changes after a cursor', () => {
  const at = '2026-12-22T07:00:00.000Z';
  for (const c of VECTORS.replay_cases) {
    const rows = c.rows.map((seq) => pageRow({ id: seq.toString(16).padStart(32, '0'), sent_at: at, type: 'question', state: 'open', graph_id: 'g', correlation_id: 'c' }));
    const comments = c.comments.map((seq) => ({ id: seq, seq, question_id: ONE, author: 'a', text: 't', refer_to: null, created_at: at }));
    for (const query of c.queries) {
      const { since, limit } = query;
      const bySeq = (a, b) => a.seq - b.seq;
      const after = rows.filter((row) => row.seq > since).sort(bySeq).slice(0, limit);
      const saying = comments.filter((comment) => comment.seq > since).sort(bySeq).slice(0, limit);
      const page = ib.replayOf(after, saying, since, limit);
      assert.deepEqual({ messages: page.messages.map((row) => row.seq), comments: page.comments.map((comment) => comment.seq), next: page.next, more: page.more },
        { messages: query.messages, comments: query.comments, next: query.next, more: query.more }, `${c.name}: ${JSON.stringify(query)}`);
    }
  }
});

for (const c of VECTORS.cursor_cases) {
  test(`cursor: ${c.name}`, () => {
    if ('cursor' in c) {
      const cursor = ib.streamCursor(c.last_event_id, c.since);
      assert.equal(cursor === null ? null : String(cursor), c.cursor);
    } else {
      assert.throws(() => ib.streamCursor(c.last_event_id, c.since), refusedWith(c.status, c.error));
    }
  });
}

for (const c of VECTORS.page_size_cases) {
  test(`page size: ${c.name}`, () => assert.equal(ib.pageSize(c.limit, c.default, c.most), c.size));
}

// a time by the one reader of both packs: the text written back for its instant, or no time at all
for (const c of VECTORS.time_cases) {
  test(`time: ${c.name}`, () => {
    assert.equal(ib.stampOf(c.text), c.stamp);
    if (c.stamp !== null) assert.equal(ib.stampOf(c.stamp), c.stamp, 'a stamp reads as itself');
  });
}

// the white space around a text - the 24 characters of both packs' rule and no other
for (const c of VECTORS.text_cases) {
  test(`text: ${c.name}`, () => {
    assert.equal(ib.trimmed(c.text), c.trimmed);
    assert.equal(ib.said(c.text), c.said);
  });
}

for (const c of VECTORS.id_cases) {
  test(`id: ${c.name}`, () => {
    if ('message' in c) assert.equal(ib.messageIdOf(c.id), c.message);
    else assert.throws(() => ib.messageIdOf(c.id), refusedWith(c.status, c.error));
  });
}

test('the like and the expired cases', () => {
  for (const c of VECTORS.like_cases) assert.equal(ib.likePattern(c.search), c.pattern, c.name);
  for (const c of VECTORS.expired_cases) assert.equal(ib.expired(c.expires_at, c.now), c.expired, c.name);
});

// a folder that holds no configuration file: a configuration of its own for each case
const EMPTY_FOLDER = mkdtempSync(join(tmpdir(), 'inbox-dashboard-'));
// a setting of the shared cases, by the name this pack's settings give it
const camel = (name) => name.replace(/_([a-z0-9])/g, (_match, letter) => letter.toUpperCase());

function configOf(values) {
  const config = new AppConfig(undefined, [], EMPTY_FOLDER);
  for (const [key, value] of Object.entries({ 'inbox.store': 'memory', 'inbox.auth': 'none', ...values })) config.set(key, value);
  return config;
}

// configuration values give the settings, or the exact error that stops the start
for (const c of VECTORS.settings_cases) {
  test(`settings: ${c.name}`, () => {
    const config = configOf(c.values);
    if ('error' in c) {
      assert.throws(() => ib.loadSettings(config), (e) => e instanceof ib.InboxError && e.message === c.error);
    } else {
      const settings = ib.loadSettings(config);
      assert.deepEqual(Object.fromEntries(Object.keys(c.settings).map((key) => [key, settings[camel(key)]])), c.settings);
    }
  });
}

test('the driver takes the connection of the settings', () => {
  // the shared cases show the connection by the configuration's names; this pack's driver takes it in its own, with
  // the password that no shown setting holds
  const word = 'sample-word';
  const config = configOf({ 'inbox.postgres.host': 'db.internal', 'inbox.postgres.port': '6543', 'inbox.postgres.database': 'agents',
    'inbox.postgres.username': 'inbox', 'inbox.postgres.password': word, 'inbox.postgres.ssl': 'false', 'inbox.postgres.timeout.ms': 2500 });
  const settings = ib.loadSettings(config);
  assert.deepEqual(settings.postgres, { host: 'db.internal', port: 6543, database: 'agents', user: 'inbox', password: word, ssl: false,
    max: 4, connectionTimeoutMillis: 2500, query_timeout: 2500, statement_timeout: 2500 });
  assert.ok(!JSON.stringify(settings.connection).includes(word));
  for (const key of ['username', 'password', 'ssl']) config.set(`inbox.postgres.${key}`, undefined);
  const bare = ib.loadSettings(config);
  assert.equal(bare.postgres.user, undefined);
  assert.equal(bare.postgres.password, undefined);
  assert.deepEqual([bare.postgres.ssl, bare.connection.username, bare.connection.ssl], [{ rejectUnauthorized: false }, null, true]);
});

// --- the files that ship with the application ------------------------------------------------------

test('the shipped configuration is read from its file', () => {
  // the keys as resources/application.yml sets them, read from the file: each holds a value, none lies under another
  // that holds one, and the settings load
  const config = new AppConfig(APPLICATION_YML, []);
  const settings = ib.loadSettings(config);
  assert.deepEqual([settings.store, settings.auth, settings.title], ['memory', 'none', 'Inbox']);
  assert.deepEqual([settings.pollMs, settings.sweepMs, settings.pendingTimeoutMs], [1000, 15_000, 300_000]);
  assert.equal(settings.commentTopic, 'notify-person', 'the notify topic that the adapter file binds');
  assert.deepEqual(settings.postgres.ssl, { rejectUnauthorized: false });
  assert.deepEqual(settings.connection, { host: '127.0.0.1', port: 5432, database: 'mercury', username: 'mercury', ssl: true, timeout_ms: 5000 });
  assert.equal(config.get(ib.ADAPTER), 'classpath:/kafka-flow-adapter.yaml');
  const keys = readFileSync(APPLICATION_YML, 'utf8').split('\n').filter((line) => line && !line.startsWith('#') && !line.startsWith(' '))
    .map((line) => line.split(':')[0]);
  assert.ok(keys.length > 20);
  for (const key of keys) assert.ok(!keys.some((other) => other.startsWith(`${key}.`)), `${key} holds a value and has keys under it`);
});

test('every entry of the API is a function behind the identity function', () => {
  const routes = new Map(parseYaml(readFileSync(REST_YAML, 'utf8')).rest.map((entry) => [entry.service, entry]));
  assert.deepEqual(new Set(routes.keys()), new Set([ib.CONFIG_ROUTE, ib.MESSAGES_ROUTE, ib.MESSAGE_ROUTE, ib.EVENTS_ROUTE, ib.ANSWER_ROUTE,
    ib.COMMENT_ROUTE, ib.TRANSCRIPTS_ROUTE, ib.TRANSCRIPT_ROUTE]));
  for (const [route, entry] of routes) {
    const service = defaultRegistry.get(route);
    assert.equal(service?.isPrivate, false, `${route}: an engine relays a call of the UI to the function`);
    assert.ok(entry.url.startsWith('/api/inbox/'), route);
    assert.equal(entry.authentication, route === ib.CONFIG_ROUTE ? undefined : ib.IDENTITY_ROUTE, route);
  }
  for (const route of [ib.INTAKE_ROUTE, ib.IDENTITY_ROUTE, ib.HEALTH_ROUTE]) {
    assert.equal(defaultRegistry.get(route)?.isPrivate, true, `${route} is reached from this process alone`);
  }
  assert.equal(routes.get(ib.EVENTS_ROUTE).stream, true);
  assert.equal(routes.get(ib.EVENTS_ROUTE).url, ib.EVENTS_PATH);
  assert.equal(defaultRegistry.get(ib.EVENTS_ROUTE).interceptor, true);
});

test('the adapter file binds both topics to the intake', () => {
  const bindings = parseYaml(readFileSync(ADAPTER_YAML, 'utf8')).consumer;
  assert.deepEqual(bindings.map((binding) => binding.topic), ['ask-person', 'notify-person']);
  for (const binding of bindings) {
    assert.equal(binding.group, 'inbox-dashboard');
    assert.equal(binding.serializer, 'json');
    assert.deepEqual(binding.flows, [`default -> task://${ib.INTAKE_ROUTE}`]);
    assert.equal(binding['dlq-topic'], 'inbox-dashboard-dlq');
  }
});

test('the schema names what the statements use', () => {
  const schema = readFileSync(SCHEMA, 'utf8');
  for (const column of [...ib.COLUMNS.split(', '), ...ib.COMMENT_COLUMNS.split(', ')]) assert.ok(schema.includes(`  ${column} `), column);
  assert.ok(schema.includes(`pg_advisory_xact_lock(${ib.WRITE_LOCK})`));
  assert.ok(schema.includes('CREATE SEQUENCE IF NOT EXISTS inbox_seq;'));
  assert.ok(schema.includes(`INSERT INTO inbox_schema (version) VALUES (${ib.SCHEMA_VERSION}) ON CONFLICT DO NOTHING;`));
  assert.ok(!schema.includes(`VALUES (${ib.SCHEMA_VERSION + 1})`), 'the statements are written for the newest version');
  for (const column of ['message_id', 'kind', 'via', 'received_at']) {
    assert.ok(schema.includes(`ALTER TABLE inbox_comment ADD COLUMN IF NOT EXISTS ${column} `), 'version 1 is brought up');
  }
  assert.ok(schema.includes('CREATE UNIQUE INDEX IF NOT EXISTS inbox_comment_message ON inbox_comment (message_id);'));
  // the dashboard reads the version when it starts, so the writer's role may
  assert.ok(schema.includes('GRANT SELECT ON inbox_schema TO inbox_writer;'));
  // a comment may name a question that the inbox does not hold: the purge reaches it
  const purge = readFileSync(new URL('schema/purge.sql', FOLDER), 'utf8');
  assert.ok(purge.includes("NOT EXISTS (SELECT 1 FROM inbox q WHERE q.id = c.question_id AND q.type = 'question')"));
  assert.equal(purge.split('DELETE FROM ').length - 1, 3);
});

// --- configuration ----------------------------------------------------------------------------------

test('a URL setting with a user id is refused by its key', () => {
  // the text names the key and never the URL (the pack's rule for a URL setting)
  for (const { values, key } of [
    { values: { [ib.OAUTH2_ISSUER]: 'https://sample-user:sample-word@issuer.example.test' }, key: 'inbox.oauth2.issuer' },
    { values: { [ib.OAUTH2_ISSUER]: ISSUER, [ib.OAUTH2_JWKS_URL]: 'https://sample-user@issuer.example.test/jwks' }, key: 'inbox.oauth2.jwks-url' }
  ]) {
    const config = configOf({ ...BASE, [ib.AUTH]: 'oauth2', ...values });
    assert.throws(() => ib.loadSettings(config), (e) => e instanceof ib.InboxError && e.message === `${key} must not contain a user id or a password`);
  }
});

test('a quiet stream looks for its device at the keep-alive a timer holds', () => {
  assert.deepEqual([1000, 2_147_483_647, 0, 2_147_483_648].map(ib.lookMs), [1000, 2_147_483_647, 30_000, 30_000]);
  const read = (value) => {
    appConfig().set('event.stream.keep.alive', value);
    return ib.keepAliveMs();
  };
  try {
    assert.deepEqual(['1s', '500ms', ' 2m ', 45, '0', undefined, 'soon', '25d'].map(read), [1000, 500, 120_000, 45_000, 0, 30_000, 30_000, 30_000]);
  } finally {
    appConfig().set('event.stream.keep.alive', undefined);
  }
});

// --- the intake -------------------------------------------------------------------------------------

test('the intake writes a message and wakes the feed', async () => {
  const clear = configure(BASE);
  const queue = ib.wakeups.subscribe();
  ib.feed.start(60_000); // a poll a minute away: only the wake-up can make the feed look
  const office = new PostOffice();
  try {
    const asked = question(DEAD);
    const reply = await office.request(ib.INTAKE_ROUTE, dataset(asked), { timeoutMs: 5000 });
    assert.equal(reply.getStatus(), 200, JSON.stringify(reply.body));
    assert.deepEqual(reply.body, { accepted: true, type: 'question', id: ONE, changed: 1 });
    const woken = await ib.Wakeups.next(queue, 2000);
    assert.deepEqual([woken.id, woken.state, woken.topic], [ONE, 'open', 'ask-person']);
    const again = await office.request(ib.INTAKE_ROUTE, dataset(asked), { timeoutMs: 5000 });
    assert.deepEqual(again.body, { accepted: true, type: 'question', id: ONE, changed: 0 });
    assert.equal(queue.items.length, 0, 'a redelivery changes nothing, and tells no device');
    const ignored = await office.request(ib.INTAKE_ROUTE, dataset({ ...asked, type: 'reminder' }), { timeoutMs: 5000 });
    assert.deepEqual([ignored.getStatus(), ignored.body], [200, { accepted: false }]);
    const refused = await office.request(ib.INTAKE_ROUTE, dataset({ ...asked, spec: 'ask-person/2' }), { timeoutMs: 5000 });
    assert.deepEqual([refused.getStatus(), refused.body], [400, 'ask-person/2 is not a version this consumer reads']);
    for (const body of [null, 'text', { body: Buffer.from('not json') }, { body: [asked] }, { metadata: { topic: 'ask-person' } }]) {
      const none = await office.request(ib.INTAKE_ROUTE, body, { timeoutMs: 5000 });
      assert.deepEqual([none.getStatus(), none.body], [400, 'the message is not a JSON object']);
    }
    const told = await office.request(ib.INTAKE_ROUTE, dataset(answer(), 'notify-person'), { timeoutMs: 5000 });
    assert.deepEqual(told.body, { accepted: true, type: 'answer', id: TWO, changed: 2 });
    const changes = [await ib.Wakeups.next(queue, 2000), await ib.Wakeups.next(queue, 2000)];
    assert.deepEqual(changes.map((change) => [change.type, change.state]), [['answer', null], ['question', 'answered']]);
    assert.ok(!('resume' in changes[1].message), 'the token leaves the row with the wait');
    // a comment of another gateway: kept with its question, which it assigns, and told to every device
    const handed = await office.request(ib.INTAKE_ROUTE, dataset(commentOn(), 'notify-person'), { timeoutMs: 5000 });
    assert.deepEqual(handed.body, { accepted: true, type: 'comment', id: SEVEN, changed: 2 });
    const [kept, assigned] = [await ib.Wakeups.next(queue, 2000), await ib.Wakeups.next(queue, 2000)];
    assert.deepEqual([kept.author, kept.kind, kept.via, kept.refer_to], ['autopilot', 'ai', 'simple-inbox', 'human']);
    assert.deepEqual([assigned.id, assigned.state, assigned.assigned_to], [ONE, 'answered', 'human']);
    const twice = await office.request(ib.INTAKE_ROUTE, dataset(commentOn(), 'notify-person'), { timeoutMs: 5000 });
    assert.deepEqual(twice.body, { accepted: true, type: 'comment', id: SEVEN, changed: 0 });
    assert.equal(queue.items.length, 0, 'a comment that the inbox holds changes nothing');
    const blank = await office.request(ib.INTAKE_ROUTE, dataset(commentOn(ONE, SEVEN, { text: ' ' }), 'notify-person'), { timeoutMs: 5000 });
    assert.deepEqual([blank.getStatus(), blank.body], [400, 'text must be a text that is not blank']);
  } finally {
    await ib.feed.stop();
    ib.wakeups.unsubscribe(queue);
    clear();
  }
});

test('the intake answers 503 when the store cannot be written', async () => {
  const clear = configure(BASE);
  try {
    ib.store().intake = async () => { throw new RangeError(`the row of ${TOKEN}`); };
    const lines = await logged(() => assert.rejects(take(question(DEAD)), refusedWith(503, 'the inbox is not available')));
    assert.deepEqual(lines, ['Intake could not write the inbox - RangeError'], 'a failure is logged by its type, never by its message');
  } finally {
    clear();
  }
});

// --- the API over the host --------------------------------------------------------------------------

/**
 * An engine's graph endpoint as the dashboard sees it: it records every reply, answers as the test scripts it, and
 * lets a test play the engine's own publication (onReply) before the answer goes back; and the issuer's JWKS.
 */
class FakeEngine {
  constructor() {
    this.replies = [];
    this.moved = [];
    this.status = 200;
    this.body = { type: 'done', result: 'sent back to the supplier' };
    this.onReply = null;
    this.jwks = { keys: [] };
    this.server = http.createServer((req, res) => {
      const send = (status, payload, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(payload)); };
      const path = req.url.split('?')[0];
      if (req.method === 'GET' && path === '/jwks') return send(200, this.jwks);
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', async () => {
        if (path === '/redirect') return send(307, {}, { location: '/moved' });
        if (path === '/moved') {
          this.moved.push(req.headers['x-resume-token'] ?? '');
          return send(200, { type: 'done' });
        }
        const body = JSON.parse(Buffer.concat(chunks).toString() || 'null');
        this.replies.push({ method: req.method, path, body, headers: req.headers });
        if (this.onReply) await this.onReply(body);
        return send(this.status, this.body);
      });
    });
  }

  fresh() {
    this.replies.length = 0;
    this.moved.length = 0;
    this.status = 200;
    this.body = { type: 'done', result: 'sent back to the supplier' };
    this.onReply = null;
  }
}

let engine;
let engineUrl;
let hostServer;
let host;

before(async () => {
  engine = new FakeEngine();
  engineUrl = await listen(engine.server);
  // the host serves the application's rest.yaml entries in front of the functions the module registered
  appConfig().set('rest.automation', true);
  appConfig().set('yaml.rest.automation', `file:${REST_YAML}`);
  hostServer = new EventApiServer(defaultRegistry).createServer();
  host = await listen(hostServer);
});

after(async () => {
  await close(hostServer);
  await close(engine.server);
  defaultRegistry.bus.close();
});

/** Three questions, an answer, two notifications and a comment, in the order they arrive. */
async function sevenMessages(base) {
  const start = Date.UTC(2026, 11, 22, 7, 0);
  const stamp = Array.from({ length: 7 }, (_unused, minute) => isoUtc(new Date(start + minute * 60_000)));
  await take(question(base, ONE, { time: stamp[0] }));
  await take(question(base, FOUR, { time: stamp[1], correlation_id: 'contract102', graph_id: 'order-assistant', summary: 'A refund waits',
    description: 'Customer support: a REFUND of 174.00' }));
  await take(question(base, FIVE, { time: stamp[1], correlation_id: 'contract103', screening: 'ai' }));
  await take(answer(ONE, TWO, { time: stamp[2] }), 'notify-person');
  await take({ ...notification(ONE, THREE), time: stamp[3] }, 'notify-person');
  await take({ ...notification(null, SIX), time: stamp[4] }, 'notify-person');
  await note(FOUR, 'jane.doe', 'Sam, can you take this?', 'sam.lee', stamp[5]);
}

const firstOfId = (page) => page.messages.map((row) => row.id[0]);

test('the list filters, searches and pages the inbox', async () => {
  const clear = configure(BASE);
  try {
    await sevenMessages(DEAD);
    let [status, page] = await getJson(`${host}/api/inbox/messages`);
    assert.equal(status, 200);
    assert.deepEqual(firstOfId(page), ['6', '3', '2', '5', '4', '1'], 'newest first, then by id');
    assert.equal(page.more, false);
    assert.equal(page.next, `2026-12-22T07:00:00.000Z,${ONE}`);
    const [, first] = await getJson(`${host}/api/inbox/messages?limit=4`);
    assert.deepEqual(firstOfId(first), ['6', '3', '2', '5']);
    assert.equal(first.more, true);
    const [, older] = await getJson(`${host}/api/inbox/messages?limit=4&before=${encodeURIComponent(first.next)}`);
    assert.deepEqual(firstOfId(older), ['4', '1'], 'two messages of one millisecond are told apart');
    for (const [query, expected] of [['state=open', ['5', '4']], ['type=notification', ['6', '3']], ['assigned_to=sam.lee', ['4']],
      ['q=refund', ['4']], ['q=CONTRACT103', ['5']]]) {
      assert.deepEqual(firstOfId((await getJson(`${host}/api/inbox/messages?${query}`))[1]), expected, query);
    }
    [status, page] = await getJson(`${host}/api/inbox/messages?state=closed`);
    assert.deepEqual([status, page.message], [400, 'state must be one of open, pending, answered, expired']);
    [status, page] = await getJson(`${host}/api/inbox/messages?since=1&before=`);
    assert.deepEqual([status, page.message], [400, 'give since or before, not both']);
  } finally {
    clear();
  }
});

test('the replay tells every change after a cursor', async () => {
  const clear = configure(BASE);
  try {
    await sevenMessages(DEAD);
    const [status, replayed] = await getJson(`${host}/api/inbox/messages?since=0`);
    assert.equal(status, 200);
    assert.deepEqual(replayed.messages.map((row) => row.seq), [3, 4, 5, 6, 7, 9], 'a row is told once, as it stands');
    assert.deepEqual(replayed.comments.map((comment) => comment.seq), [8]);
    assert.deepEqual([replayed.next, replayed.more], [9, false]);
    assert.equal(replayed.messages[2].state, 'answered', "the question's row, changed by its answer");
    assert.equal(replayed.messages[5].assigned_to, 'sam.lee', "the question's row, changed by the comment");
    const [, tail] = await getJson(`${host}/api/inbox/messages?since=6&limit=2`);
    assert.deepEqual([tail.messages.map((row) => row.seq), tail.comments.map((comment) => comment.seq)], [[7], [8]]);
    assert.deepEqual([tail.next, tail.more], [8, true]);
  } finally {
    clear();
  }
});

test('one message shows its answer, its comments and its notifications', async () => {
  const clear = configure(BASE);
  try {
    await sevenMessages(DEAD);
    await note(ONE, 'sam.lee', 'Noted.', null, isoUtc(), EIGHT);
    let [status, shown] = await getJson(`${host}/api/inbox/messages/${ONE}`);
    assert.equal(status, 200);
    assert.equal(shown.message.state, 'answered');
    assert.deepEqual(shown.message.answered_by, { kind: 'human', id: 'jane.doe', via: 'inbox-dashboard' });
    assert.equal(shown.answer.id, TWO);
    assert.deepEqual(shown.answer.message.answers, [{ id: 'a1', value: '2', note: 'Agreed with legal' }]);
    assert.deepEqual(shown.comments.map((comment) => comment.text), ['Noted.']);
    assert.deepEqual(shown.notifications.map((row) => row.id), [THREE]);
    assert.equal(shown.message.message.items[0].kind, 'choice', 'what a page renders the question from');
    [status, shown] = await getJson(`${host}/api/inbox/messages/${SIX}`);
    assert.deepEqual([shown.answer, shown.comments, shown.notifications], [null, [], []]);
    assert.ok('state' in shown.message && shown.message.state === null, 'a null stays on the wire');
    [status, shown] = await getJson(`${host}/api/inbox/messages/${NINE}`);
    assert.deepEqual([status, shown.message], [404, `message ${NINE} is not in the inbox`]);
    [status, shown] = await getJson(`${host}/api/inbox/messages/7`);
    assert.deepEqual([status, shown.message], [400, 'a message id is 32 hexadecimal characters']);
  } finally {
    clear();
  }
});

function holdsTheLink(value) {
  const written = JSON.stringify(value);
  return written.includes(TOKEN) || written.includes('"resume"') || written.includes('X-Resume-Token');
}

test('no call of the API returns the resume link', async () => {
  const clear = configure(BASE);
  try {
    engine.fresh();
    await take(question(engineUrl));
    assert.ok('resume' in (await ib.store().get(ONE)).message, 'the row holds the link while the question waits');
    for (const path of ['/api/inbox/messages', '/api/inbox/messages?since=0', `/api/inbox/messages/${ONE}`]) {
      const [status, body] = await getJson(`${host}${path}`);
      assert.equal(status, 200, path);
      assert.ok(!holdsTheLink(body), path);
    }
    const [commentStatus, commented] = await postJson(`${host}/api/inbox/messages/${ONE}/comments`, { text: 'ok' });
    assert.equal(commentStatus, 201);
    assert.ok(!holdsTheLink(commented));
    const [answerStatus, answered] = await postJson(`${host}/api/inbox/messages/${ONE}/answer`, { answers: [{ id: 'a1', value: '2' }] });
    assert.equal(answerStatus, 200);
    assert.ok(!holdsTheLink(answered));
    assert.equal(engine.replies[0].headers['x-resume-token'], TOKEN, 'the engine is the one place the token goes');
  } finally {
    clear();
  }
});

// --- the answer -------------------------------------------------------------------------------------

test('an answer goes to the resume link and is pending until its message arrives', async () => {
  const clear = configure(BASE);
  try {
    engine.fresh();
    await take(question(engineUrl));
    const answers = [{ id: 'a1', value: '2', note: 'Agreed with legal' }];
    const by = { kind: 'human', id: 'jane.doe', via: 'inbox-dashboard' };
    let [status, sent] = await postJson(`${host}/api/inbox/messages/${ONE}/answer`, { answers }, { 'x-inbox-user': 'jane.doe' });
    assert.equal(status, 200);
    assert.deepEqual(sent.outcome, { status: 200, body: { type: 'done', result: 'sent back to the supplier' } });
    assert.deepEqual([sent.message.state, sent.message.pending_by], ['pending', 'jane.doe']);
    const reply = engine.replies[0];
    assert.deepEqual([reply.method, reply.path], ['POST', '/api/graph/contract-review']);
    assert.equal(reply.headers['x-correlation-id'], 'contract101');
    assert.equal(reply.headers['content-type'], 'application/json');
    assert.deepEqual(reply.body, { answers, answered_by: by });
    [status, sent] = await postJson(`${host}/api/inbox/messages/${ONE}/answer`, { answers });
    assert.deepEqual([status, sent.message], [409, 'an answer to the question is pending']);
    assert.equal(engine.replies.length, 1, 'a second submit sends nothing');
    // the engine's answer message, whichever gateway collected the answer, is what marks the question answered
    await take(answer(ONE, TWO, { answered_by: by }), 'notify-person');
    const [, shown] = await getJson(`${host}/api/inbox/messages/${ONE}`);
    assert.deepEqual([shown.message.state, shown.message.answered_by.id], ['answered', 'jane.doe']);
    [status, sent] = await postJson(`${host}/api/inbox/messages/${ONE}/answer`, { answers });
    assert.deepEqual([status, sent.message], [409, 'the question is answered']);
  } finally {
    clear();
  }
});

test('a reply that the engine refuses returns the question to open with the reason', async () => {
  const clear = configure(BASE);
  try {
    engine.fresh();
    await take(question(engineUrl));
    engine.status = 400;
    engine.body = { type: 'error', status: 400, message: "item 'a1' takes the value of one of its options" };
    let [status, sent] = await postJson(`${host}/api/inbox/messages/${ONE}/answer`, { answers: [{ id: 'a1', value: 'Keep the template' }] });
    assert.equal(status, 200);
    assert.deepEqual(sent.outcome, { status: 400, body: engine.body });
    assert.deepEqual([sent.message.state, sent.message.pending_by], ['open', null]);
    engine.status = 409;
    engine.body = { type: 'error', status: 409, message: 'already-answered' };
    [status, sent] = await postJson(`${host}/api/inbox/messages/${ONE}/answer`, { answers: [{ id: 'a1', value: '2' }] });
    assert.deepEqual([status, sent.outcome.status, sent.message.state], [200, 409, 'open']);
    assert.ok('resume' in (await ib.store().get(ONE)).message, 'the question can be answered again');
    const [rows] = await ib.store().since(0, 100);
    assert.deepEqual(rows.map((row) => row.state), ['open']);
    assert.equal(rows[0].seq, 5, 'open, pending, open, pending, open: every change moves the sequence');
  } finally {
    clear();
  }
});

/** The address of a port on which nothing listens: one that a server had and gave back. */
async function closedPort() {
  const server = http.createServer();
  const address = await listen(server);
  await close(server);
  return address;
}

test('an engine that does not answer and a redirect leave the question open', async () => {
  const clear = configure({ ...BASE, [ib.REPLY_TIMEOUT]: '1s' });
  const silent = http.createServer(() => { /* takes the reply and says nothing */ });
  try {
    engine.fresh();
    const body = { answers: [{ id: 'a1', value: '2' }] };
    await take(question(await closedPort(), ONE));
    let [status, sent] = await postJson(`${host}/api/inbox/messages/${ONE}/answer`, body);
    assert.equal(status, 200);
    assert.deepEqual(sent.outcome, { status: 502, body: { type: 'error', status: 502, message: 'the resume link did not answer - ECONNREFUSED' } });
    assert.equal(sent.message.state, 'open');
    await take(question(await listen(silent), FIVE));
    [status, sent] = await postJson(`${host}/api/inbox/messages/${FIVE}/answer`, body);
    assert.deepEqual([status, sent.outcome.status, sent.outcome.body.message, sent.message.state],
      [200, 502, 'the resume link did not answer - TimeoutError', 'open'], 'a link that takes longer than inbox.reply.timeout');
    await take(question(engineUrl, SIX, { resume: { method: 'POST', url: 'https://[', headers: {} } }));
    [status, sent] = await postJson(`${host}/api/inbox/messages/${SIX}/answer`, body);
    assert.deepEqual([status, sent.outcome.status, sent.outcome.body.message], [200, 502, 'the resume link did not answer - ERR_INVALID_URL']);
    const redirected = question(engineUrl, FOUR);
    redirected.resume.url = `${engineUrl}/redirect`;
    await take(redirected);
    [status, sent] = await postJson(`${host}/api/inbox/messages/${FOUR}/answer`, body);
    assert.deepEqual([status, sent.outcome.status, sent.message.state], [200, 307, 'open']);
    assert.deepEqual(engine.moved, [], 'the token goes to the URL the question names and nowhere else');
  } finally {
    await close(silent);
    clear();
  }
});

test('a reply reaches an engine on a port that fetch refuses', async (t) => {
  // the Fetch standard blocks a list of ports for a browser's sake, and this runtime's fetch follows it: an engine
  // that listens on one of them is answered by the runtime's own HTTP client
  const clear = configure(BASE);
  const other = new FakeEngine();
  try {
    let address = null;
    for (const port of [10080, 6000, 6566, 6665, 6697]) {
      address ??= await new Promise((done) => {
        other.server.once('error', () => done(null));
        other.server.listen(port, '127.0.0.1', () => done(`http://127.0.0.1:${port}`));
      });
    }
    if (address === null) return t.skip('no port of the blocked list is free on this machine');
    await assert.rejects(fetch(`${address}/api/graph/contract-review`, { method: 'POST', body: '{}' }), (e) => e.cause?.message === 'bad port');
    await take(question(address));
    const [status, sent] = await postJson(`${host}/api/inbox/messages/${ONE}/answer`, { answers: [{ id: 'a1', value: '2' }] });
    assert.deepEqual([status, sent.outcome.status, sent.message.state], [200, 200, 'pending']);
    assert.equal(other.replies[0].headers['x-resume-token'], TOKEN);
    return undefined;
  } finally {
    if (other.server.listening) await close(other.server);
    clear();
  }
});

test('what cannot be answered is refused before anything is sent', async () => {
  const clear = configure(BASE);
  try {
    engine.fresh();
    const past = stampAt(-5000);
    await take(question(engineUrl, ONE, { expires_at: past }));
    await take(question(engineUrl, FOUR));
    await take(notification(null), 'notify-person');
    const body = { answers: [{ id: 'a1', value: '2' }] };
    for (const [path, expected] of [
      [`/api/inbox/messages/${ONE}/answer`, [410, 'the question has expired']],
      [`/api/inbox/messages/${THREE}/answer`, [409, `message ${THREE} is no question - nothing to answer`]],
      [`/api/inbox/messages/${NINE}/answer`, [404, `message ${NINE} is not in the inbox`]],
      ['/api/inbox/messages/nine/answer', [400, 'a message id is 32 hexadecimal characters']]
    ]) {
      const [status, refused] = await postJson(`${host}${path}`, body);
      assert.deepEqual([status, refused.message], expected, path);
    }
    for (const wrong of [{}, { answers: [] }, { answers: '2' }, [body]]) {
      const [status, refused] = await postJson(`${host}/api/inbox/messages/${FOUR}/answer`, wrong);
      assert.deepEqual([status, refused.message], [400, 'answers must be a list with one entry for each item'], JSON.stringify(wrong));
    }
    assert.deepEqual(engine.replies, []);
    // an open question that passed its expiry since the last sweep is refused by its time, not by its state
    assert.equal((await ib.store().get(ONE)).state, 'expired', 'it arrived past its expiry');
    const row = await ib.store().get(FOUR);
    ib.store().rows.set(row.id, { ...row, expires_at: past });
    const [status, refused] = await postJson(`${host}/api/inbox/messages/${FOUR}/answer`, body);
    assert.deepEqual([status, refused.message], [410, 'the question has expired']);
    assert.deepEqual(engine.replies, []);
  } finally {
    clear();
  }
});

test('the sweep expires what has passed and reopens what is stale', async () => {
  const clear = configure({ ...BASE, [ib.PENDING_TIMEOUT]: '1s' });
  try {
    await take(question(DEAD, ONE, { expires_at: stampAt(150) }));
    await take(question(DEAD, FOUR));
    assert.equal((await ib.store().pending(FOUR, 'jane.doe', stampAt(-5000))).state, 'pending');
    await pause(300);
    const changed = await ib.sweepOnce(clear.settings);
    assert.deepEqual(changed.map((row) => [row.id[0], row.state]).sort(), [['1', 'expired'], ['4', 'open']]);
    assert.ok(!('resume' in (await ib.store().get(ONE)).message));
    assert.deepEqual(await ib.sweepOnce(clear.settings), []);
  } finally {
    clear();
  }
});

// --- comments ---------------------------------------------------------------------------------------

test('a comment is kept with its question and may ask a person to follow up', async () => {
  const clear = configure(BASE);
  try {
    await take(question(DEAD));
    await take(notification(null), 'notify-person');
    const jane = { 'x-inbox-user': 'jane.doe' };
    let [status, written] = await postJson(`${host}/api/inbox/messages/${ONE}/comments`, { text: 'Legal reviews it on Monday.' }, jane);
    assert.equal(status, 201);
    assert.deepEqual([written.comment.author, written.comment.refer_to, written.message.assigned_to], ['jane.doe', null, null]);
    assert.deepEqual([written.comment.kind, written.comment.via], ['human', 'inbox-dashboard']);
    assert.match(written.comment.message_id, /^[0-9a-f]{32}$/, 'the id of the message it is published as');
    assert.equal(written.comment.received_at, written.comment.created_at);
    [status, written] = await postJson(`${host}/api/inbox/messages/${ONE}/comments`, { text: 'Sam, can you take this?', refer_to: ' sam.lee ' }, jane);
    assert.deepEqual([written.comment.refer_to, written.message.assigned_to], ['sam.lee', 'sam.lee']);
    assert.equal(written.message.state, 'open', 'whoever may answer it may still answer it');
    const [, shown] = await getJson(`${host}/api/inbox/messages/${ONE}`);
    assert.deepEqual(shown.comments.map((comment) => comment.text), ['Legal reviews it on Monday.', 'Sam, can you take this?']);
    const [, mine] = await getJson(`${host}/api/inbox/messages?assigned_to=sam.lee&state=open`);
    assert.deepEqual(mine.messages.map((row) => row.id), [ONE]);
    for (const { path, body, expected } of [
      { path: `/api/inbox/messages/${THREE}/comments`, body: { text: 'ok' }, expected: [404, `question ${THREE} is not in the inbox`] },
      { path: `/api/inbox/messages/${NINE}/comments`, body: { text: 'ok' }, expected: [404, `question ${NINE} is not in the inbox`] },
      { path: `/api/inbox/messages/${ONE}/comments`, body: { text: ' ' }, expected: [400, 'text is required'] },
      { path: `/api/inbox/messages/${ONE}/comments`, body: { text: 'ok', refer_to: '' }, expected: [400, 'refer_to must name a person'] },
      { path: `/api/inbox/messages/${ONE}/comments`, body: { text: 'c'.repeat(10_001) }, expected: [400, 'text must be at most 10000 characters'] }
    ]) {
      const [refusedStatus, refused] = await postJson(`${host}${path}`, body);
      assert.deepEqual([refusedStatus, refused.message], expected, `${path} ${JSON.stringify(body).slice(0, 60)}`);
    }
    // a character beyond the basic plane is one character, as the Python twin counts it
    [status] = await postJson(`${host}/api/inbox/messages/${ONE}/comments`, { text: '\u{1D7DF}'.repeat(10_000) }, jane);
    assert.equal(status, 201);
  } finally {
    clear();
  }
});

test('a comment is published to the notify topic before it is kept', async () => {
  // the comment that every gateway reads is the one the dashboard keeps: published first, kept under the message's
  // id, and unchanged when it comes back from the topic. One that the broker does not take is not kept
  const clear = configure({ ...BASE, [ib.COMMENT_TOPIC]: ' contracts.notify ' });
  try {
    await take(question(DEAD));
    const sent = [];
    const publish = async (message, topic) => {
      const [, comments] = await ib.store().since(0, 100);
      assert.deepEqual(comments, [], 'published before it is kept');
      sent.push([{ ...message }, topic]);
    };
    ib.publishWith(publish);
    const jane = { 'x-inbox-user': 'jane.doe' };
    const url = `${host}/api/inbox/messages/${ONE}/comments`;
    let [status, written] = await postJson(url, { text: 'Sam, can you take this?', refer_to: 'sam.lee' }, jane);
    assert.equal(status, 201);
    assert.equal(sent.length, 1);
    const [message, topic] = sent[0];
    assert.equal(topic, 'contracts.notify');
    assert.deepEqual(message, {
      spec: 'ask-person/1', type: 'comment', id: written.comment.message_id, time: written.comment.created_at,
      graph_id: 'contract-review', correlation_id: 'contract101', question_id: ONE, text: 'Sam, can you take this?',
      by: { kind: 'human', id: 'jane.doe', via: 'inbox-dashboard' }, refer_to: 'sam.lee'
    });
    assert.deepEqual(ib.checkMessage(message), ['accept', null]);
    // the comment comes back from the topic, as every message of the topic does
    assert.deepEqual(await take(message, 'contracts.notify'), { accepted: true, type: 'comment', id: message.id, changed: 0 });
    ib.publishWith(async () => { throw new AppException(503, 'the comment could not be published'); });
    let lost;
    [status, lost] = await postJson(url, { text: 'not taken' }, jane);
    assert.deepEqual([status, lost.message], [503, 'the comment could not be published']);
    const [, shown] = await getJson(`${host}/api/inbox/messages/${ONE}`);
    assert.deepEqual(shown.comments.map((held) => held.text), ['Sam, can you take this?'], 'nothing more is kept');
    // a question that is not there is told before anything is published
    sent.length = 0;
    ib.publishWith(publish);
    [status] = await postJson(`${host}/api/inbox/messages/${NINE}/comments`, { text: 'ok' }, jane);
    assert.deepEqual([status, sent], [404, []]);
  } finally {
    clear();
  }
});

test('a comment goes to the Kafka extension with the record headers of the protocol', async () => {
  const clear = configure(BASE);
  const original = defaultRegistry.get(ib.PUBLISH_ROUTE);
  const message = commentOn(ONE, SEVEN, { text: 'a private note' });
  const seen = [];
  try {
    defaultRegistry.register(ib.PUBLISH_ROUTE, async (headers, body) => { seen.push([{ ...headers }, body]); return null; }, { isPrivate: true });
    await ib.publishComment(message, 'notify-person');
    assert.equal(seen.length, 1);
    const [headers, body] = seen[0];
    assert.deepEqual(body, message);
    assert.deepEqual([headers.topic, headers.type, headers.spec, headers.graph_id], ['notify-person', 'comment', 'ask-person/1', 'contract-review']);
    // the registry takes a route away from nobody: the stand-in that refuses stays, and nothing calls it unless a
    // test names a publisher
    defaultRegistry.register(ib.PUBLISH_ROUTE, async () => { throw new AppException(500, 'Kafka delivery failed - a private note'); }, { isPrivate: true });
    const lines = await logged(async () => {
      await assert.rejects(ib.publishComment(message, 'notify-person'), refusedWith(503, 'the comment could not be published'));
    });
    assert.deepEqual(lines, ['A comment could not be published - the publisher answered 500']);
  } finally {
    if (original !== undefined) defaultRegistry.register(ib.PUBLISH_ROUTE, original.handler, { instances: original.instances, isPrivate: true, interceptor: original.interceptor });
    clear();
  }
});

// --- the stream -------------------------------------------------------------------------------------

/** Read SSE frames from a fetch body: each frame is the lines before a blank line. */
function frames(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return async () => {
    for (;;) {
      const at = buffer.indexOf('\n\n');
      if (at >= 0) {
        const frame = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        return frame.split('\n');
      }
      const { value, done } = await reader.read();
      if (done) return null;
      buffer += decoder.decode(value, { stream: true });
    }
  };
}

const dataOf = (frame) => JSON.parse(frame[1].slice('data: '.length));

test('the stream starts at the present and follows the feed', async () => {
  const clear = configure(BASE);
  const controller = new AbortController();
  const open = (path, headers = {}) => fetch(`${host}${path}`, { headers, signal: controller.signal });
  try {
    await take(question(DEAD));
    const response = await open(ib.EVENTS_PATH, { accept: 'text/event-stream' });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/event-stream/);
    assert.equal(response.headers.get('x-accel-buffering'), 'no', "the entry's response header: a reverse proxy must not buffer");
    let next = frames(response);
    assert.deepEqual(await next(), ['event: ready', 'data: {"seq":1}'], 'the cursor a device comes back with');
    assert.deepEqual(await next(), [': ping'], 'what the inbox held is not replayed: the list reads it');
    await note(ONE, 'jane.doe', 'Sam?', 'sam.lee');
    await take(notification(), 'notify-person');
    await ib.feed.pollOnce();
    const live = [await next(), await next(), await next()];
    assert.deepEqual(live.map((frame) => frame[0]), ['event: comment', 'event: message', 'event: message']);
    assert.deepEqual(live.map((frame) => dataOf(frame).seq), [2, 3, 4], 'the comment, the question it assigned, the notification');
    next = frames(await open(ib.EVENTS_PATH, { 'last-event-id': '3' }));
    assert.deepEqual(await next(), ['event: ready', 'data: {"seq":3}']);
    const resumed = await next();
    assert.deepEqual([resumed[0], dataOf(resumed).seq], ['event: message', 4], 'the reconnect resumes after the cursor the device kept');
    next = frames(await open(`${ib.EVENTS_PATH}?since=0`));
    assert.deepEqual(await next(), ['event: ready', 'data: {"seq":0}'], 'a device may ask for the whole record');
    const said = await next();
    assert.deepEqual([said[0], dataOf(said).seq], ['event: comment', 2]);
    const assigned = await next();
    const row = dataOf(assigned);
    assert.deepEqual([assigned[0], row.seq, row.id, row.assigned_to], ['event: message', 3, ONE, 'sam.lee']);
    assert.ok(!holdsTheLink(row));
    const refused = await open(`${ib.EVENTS_PATH}?since=x`);
    assert.equal(refused.status, 400);
    assert.ok((await refused.json()).message.includes('whole number'));
  } finally {
    controller.abort();
    clear();
  }
});

test('the feed and a replay continue past a full page', async () => {
  // a page of one kind may be full while the other is not: the run stops at the page's size, so a reader that
  // continues from its last change misses none
  const clear = configure(BASE);
  try {
    ib.feed.page = 2;
    await take(question(DEAD));
    for (let number = 0; number < 4; number += 1) await note(ONE, 'jane.doe', `comment ${number}`, null, isoUtc(), hexId(number + 1000));
    await take(notification(), 'notify-person');
    const queue = ib.wakeups.subscribe();
    const told = await ib.feed.pollOnce();
    assert.deepEqual(told.map((change) => change.seq), [1, 2, 3, 4, 5, 6]);
    assert.equal(ib.feed.cursor, 6);
    assert.deepEqual(queue.items.map((change) => change.seq), [1, 2, 3, 4, 5, 6]);
    const written = [];
    const out = { connected: true, writeNamed: (name, data) => written.push([name, JSON.parse(data).seq]) };
    assert.equal(await ib.replay(out, 1, 2), 6);
    assert.deepEqual(written, [['comment', 2], ['comment', 3], ['comment', 4], ['comment', 5], ['message', 6]]);
  } finally {
    clear();
  }
});

test('a stopping application ends its streams', async () => {
  // a device's stream otherwise keeps the server from closing: the shutdown hook ends every stream, a stream opened
  // while stopping ends at once, and the device reconnects
  const clear = configure(BASE);
  const controller = new AbortController();
  try {
    const response = await fetch(`${host}${ib.EVENTS_PATH}`, { signal: controller.signal });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    await pause(100);
    assert.equal(ib.wakeups.connected, 1);
    await ib.closeStreams();
    let done = false;
    const deadline = setTimeout(() => controller.abort(), 5000);
    while (!done) ({ done } = await reader.read());
    clearTimeout(deadline);
    assert.ok(!controller.signal.aborted, 'the stream ended on its own');
    const late = await (await fetch(`${host}${ib.EVENTS_PATH}`)).text(); // ends at once
    assert.ok(late.includes('event: ready') && !late.includes('event: message'));
    await pause(50);
    assert.equal(ib.wakeups.connected, 0);
  } finally {
    controller.abort();
    clear();
  }
});

// --- who is at the page -----------------------------------------------------------------------------

/**
 * A request as an engine's relay hands it to a function: REST automation's map, which did not pass this
 * application's rest.yaml.
 */
function requestMap(path, headers = {}, session = {}) {
  const request = new AsyncHttpRequest().setMethod('GET').setUrl(path);
  for (const [name, value] of Object.entries(headers)) request.setHeader(name, value);
  for (const [name, value] of Object.entries(session)) request.setSessionInfo(name, value);
  return request.toMap();
}

test('the oauth2 mode guards every call on both paths', async () => {
  const jose = await import('jose');
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  engine.fresh();
  engine.jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' }] };
  const clear = configure({ ...BASE, [ib.AUTH]: 'oauth2', [ib.OAUTH2_ISSUER]: ISSUER, [ib.OAUTH2_AUDIENCE]: AUDIENCE,
    [ib.OAUTH2_JWKS_URL]: `${engineUrl}/jwks`, [ib.OAUTH2_CLIENT_ID]: 'inbox-ui' });
  const controller = new AbortController();
  try {
    const now = Math.floor(Date.now() / 1000);
    const sign = (expiresAt) => new jose.SignJWT({ sub: 'u-17', preferred_username: 'operator-17' })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer(ISSUER).setAudience(AUDIENCE).setIssuedAt(now).setExpirationTime(expiresAt).sign(privateKey);
    const token = await sign(now + 300);
    const lapsed = await sign(now - 300);
    await take(question(engineUrl));
    const answers = { answers: [{ id: 'a1', value: '2' }] };
    for (const path of ['/api/inbox/messages', `/api/inbox/messages/${ONE}`, ib.EVENTS_PATH, '/api/inbox/transcripts',
      `/api/inbox/transcripts/${CONVERSATION_A}`]) {
      assert.equal((await fetch(`${host}${path}`)).status, 401, path);
      assert.equal((await fetch(`${host}${path}`, { headers: { authorization: `Bearer ${lapsed}` } })).status, 401, path);
    }
    for (const { path, body } of [{ path: `/api/inbox/messages/${ONE}/answer`, body: answers },
      { path: `/api/inbox/messages/${ONE}/comments`, body: { text: 'ok' } }]) {
      assert.equal((await postJson(`${host}${path}`, body, { 'x-inbox-user': 'spoof' }))[0], 401, path);
    }
    assert.deepEqual(await getJson(`${host}/api/inbox/config`), [200, {
      auth: 'oauth2', title: 'Inbox', oauth2: { issuer: ISSUER, client_id: 'inbox-ui', scopes: 'openid profile email', audience: AUDIENCE }
    }]);
    const bearer = { authorization: `Bearer ${token}`, 'x-inbox-user': 'spoof' };
    assert.equal((await getJson(`${host}/api/inbox/messages`, bearer))[0], 200);
    // the token loses the white space of the pack's rule around it and no other: a next-line character is part of it
    assert.equal((await getJson(`${host}/api/inbox/messages`, { authorization: `Bearer ${token}\u00a0` }))[0], 200);
    assert.equal((await getJson(`${host}/api/inbox/messages`, { authorization: `Bearer ${token}\u0085` }))[0], 401);
    const stream = await fetch(`${host}${ib.EVENTS_PATH}`, { headers: bearer, signal: controller.signal });
    assert.equal(stream.status, 200);
    const [, commented] = await postJson(`${host}/api/inbox/messages/${ONE}/comments`, { text: 'ok' }, bearer);
    assert.equal(commented.comment.author, 'operator-17', "the token's name, never a header's");
    assert.equal((await postJson(`${host}/api/inbox/messages/${ONE}/answer`, answers, bearer))[0], 200);
    assert.deepEqual(engine.replies[0].body.answered_by, { kind: 'human', id: 'operator-17', via: 'inbox-dashboard' });
    // the relayed path: the function is called with the request as an engine built it, and decides for itself
    const office = new PostOffice();
    for (const [route, path] of [[ib.MESSAGES_ROUTE, '/api/inbox/messages'], [ib.TRANSCRIPTS_ROUTE, '/api/inbox/transcripts']]) {
      const nobody = await office.request(route, requestMap(path), { timeoutMs: 5000 });
      assert.equal(nobody.getStatus(), 401, route);
      const forged = await office.request(route, requestMap(path, {}, { who: 'admin', via: 'oauth2' }), { timeoutMs: 5000 });
      assert.equal(forged.getStatus(), 401, 'a session map that the caller wrote names nobody');
      const signed = await office.request(route, requestMap(path, { authorization: `Bearer ${token}` }), { timeoutMs: 5000 });
      assert.equal(signed.getStatus(), 200, route);
    }
  } finally {
    controller.abort();
    clear();
  }
});

test('in development a page names its user in a header', async () => {
  const clear = configure(BASE);
  try {
    await take(question(DEAD));
    assert.deepEqual(await getJson(`${host}/api/inbox/config`), [200, { auth: 'none', title: 'Inbox' }]);
    for (const [headers, author, why] of [
      [{}, 'anonymous', 'no header'], [{ 'x-inbox-user': '  jane.doe ' }, 'jane.doe', 'a name'],
      [{ 'x-inbox-user': 'n'.repeat(300) }, 'n'.repeat(200), 'a name is cut to the length of a name']
    ]) {
      const [status, written] = await postJson(`${host}/api/inbox/messages/${ONE}/comments`, { text: 'one' }, headers);
      assert.deepEqual([status, written.comment.author], [201, author], why);
    }
  } finally {
    clear();
  }
});

test('a field replaces the identity function', async () => {
  // whatever is registered under inbox.identity decides, at the edge and in every function
  const clear = configure(BASE);
  const original = defaultRegistry.get(ib.IDENTITY_ROUTE);
  try {
    await take(question(DEAD));
    const singleSignOn = async (_headers, body) => {
      if (new AsyncHttpRequest(body).header('x-sso-ticket') !== 'valid') throw new AppException(403, 'no session with the identity provider');
      return new EventEnvelope().setBody(true).setHeader('who', 'employee-204');
    };
    defaultRegistry.register(ib.IDENTITY_ROUTE, singleSignOn, { isPrivate: true });
    const [status, refused] = await getJson(`${host}/api/inbox/messages`);
    assert.deepEqual([status, refused.message], [403, 'no session with the identity provider']);
    const [writtenStatus, written] = await postJson(`${host}/api/inbox/messages/${ONE}/comments`, { text: 'ok' },
      { 'x-sso-ticket': 'valid', 'x-inbox-user': 'spoof' });
    assert.deepEqual([writtenStatus, written.comment.author], [201, 'employee-204']);
    const relayed = await new PostOffice().request(ib.MESSAGES_ROUTE, requestMap('/api/inbox/messages'), { timeoutMs: 5000 });
    assert.equal(relayed.getStatus(), 403);
    // a function that the installation registered before the application was loaded stays
    ib.registerFunctions(defaultRegistry);
    assert.equal(defaultRegistry.get(ib.IDENTITY_ROUTE).handler, singleSignOn);
  } finally {
    defaultRegistry.register(ib.IDENTITY_ROUTE, original.handler, { instances: original.instances, isPrivate: true });
    clear();
  }
});

// --- the transcripts and the health -----------------------------------------------------------------

const conversation = (key, startedAt, correlationId = 'contract101') => ({
  conversation: key, correlation_id: correlationId, graph_id: 'contract-review', node: 'review', model: 'claude-haiku-4-5', status: 'done',
  turns: 1, started_at: startedAt, updated_at: startedAt, ended_at: startedAt, expires_at: '2027-12-22T09:00:00.000Z', input_tokens: 120,
  output_tokens: 40, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, system: 'You review contracts.', tools: [{ name: 'ask_owner' }]
});

test('the transcripts of a case are browsed', async () => {
  const clear = configure(BASE);
  try {
    const turn = { turn: 1, status: 'done', request: [{ role: 'user', content: 'review' }], response: [] };
    ib.store().putConversation(conversation(CONVERSATION_A, '2026-12-22T09:00:00.000Z'), [turn]);
    ib.store().putConversation(conversation(CONVERSATION_B, '2026-12-22T10:00:00.000Z', 'contract102'), [turn]);
    const keys = (page) => page.conversations.map((held) => held.conversation);
    const [status, listed] = await getJson(`${host}/api/inbox/transcripts`);
    assert.equal(status, 200);
    assert.deepEqual(keys(listed), [CONVERSATION_B, CONVERSATION_A]);
    assert.ok(!('system' in listed.conversations[0]), 'the list carries no prompt');
    assert.deepEqual([listed.next, listed.more], ['2026-12-22T09:00:00.000Z', false]);
    assert.deepEqual(keys((await getJson(`${host}/api/inbox/transcripts?correlation_id=contract101`))[1]), [CONVERSATION_A]);
    assert.deepEqual(keys((await getJson(`${host}/api/inbox/transcripts?before=2026-12-22T11:00:00%2B01:00&limit=1`))[1]), [CONVERSATION_A]);
    const [, shown] = await getJson(`${host}/api/inbox/transcripts/${CONVERSATION_A}`);
    assert.deepEqual([shown.conversation.system, shown.turns], ['You review contracts.', [turn]]);
    for (const [path, expected] of [
      [`/api/inbox/transcripts/${'c'.repeat(32)}`, [404, `conversation ${'c'.repeat(32)} is not in the audit store`]],
      ['/api/inbox/transcripts/first', [400, 'a conversation is 32 hexadecimal characters']],
      ['/api/inbox/transcripts?before=yesterday', [400, 'before must be an ISO-8601 time']],
      ['/api/inbox/transcripts?limit=many', [400, 'limit must be a whole number']]
    ]) {
      const [refusedStatus, refused] = await getJson(`${host}${path}`);
      assert.deepEqual([refusedStatus, refused.message], expected, path);
    }
  } finally {
    clear();
  }
});

test('a store that cannot be read is a 503 by type', async () => {
  const clear = configure(BASE);
  try {
    await take(question(DEAD));
    const down = async () => { throw new RangeError(`row ${TOKEN}`); };
    for (const name of ['page', 'since', 'detail', 'get', 'comment', 'conversations', 'conversation']) ib.store()[name] = down;
    const lines = await logged(async () => {
      for (const path of ['/api/inbox/messages', '/api/inbox/messages?since=0', `/api/inbox/messages/${ONE}`]) {
        const [status, refused] = await getJson(`${host}${path}`);
        assert.deepEqual([status, refused.message], [503, 'the inbox is not available'], path);
      }
      for (const path of ['/api/inbox/transcripts', `/api/inbox/transcripts/${CONVERSATION_A}`]) {
        const [status, refused] = await getJson(`${host}${path}`);
        assert.deepEqual([status, refused.message], [503, 'the transcript audit store is not available'], path);
      }
      for (const { path, body } of [{ path: `/api/inbox/messages/${ONE}/answer`, body: { answers: [{ id: 'a1', value: '2' }] } },
        { path: `/api/inbox/messages/${ONE}/comments`, body: { text: 'ok' } }]) {
        const [status, refused] = await postJson(`${host}${path}`, body);
        assert.deepEqual([status, refused.message], [503, 'the inbox is not available'], path);
      }
    });
    assert.equal(lines.length, 7);
    assert.ok(lines.every((line) => line.endsWith(' - RangeError')), lines.join('\n'));
    assert.ok(!lines.join('\n').includes(TOKEN));
  } finally {
    clear();
  }
});

test('the health function reports the inbox', async () => {
  const clear = configure(BASE);
  try {
    await sevenMessages(DEAD);
    assert.equal(await ib.inboxHealth({}), 'inbox.intake is running fine');
    const info = await ib.inboxHealth({ type: 'info' });
    assert.deepEqual(info, { service: 'inbox.intake', href: 'http://127.0.0.1', store: 'memory',
      rows: { answered: 1, open: 2, answer: 1, notification: 2 }, feed: 0, connected: 0, auth: 'none' });
    // the host renders this map and renders no number past 2**53 - 1: such a cursor is told in its digits, in both packs
    ib.feed.cursor = 2n ** 63n - 1n;
    assert.equal((await ib.inboxHealth({ type: 'info' })).feed, '9223372036854775807');
  } finally {
    clear();
  }
});

test('the health function fails when the store cannot be read', async () => {
  const clear = configure(BASE);
  try {
    const down = async () => { throw new RangeError(`row ${TOKEN}`); };
    for (const name of ['latest', 'counts']) ib.store()[name] = down;
    await assert.rejects(ib.inboxHealth({ type: 'health' }), refusedWith(503, 'the inbox cannot be read - RangeError'));
    assert.deepEqual((await ib.inboxHealth({ type: 'info' })).rows, { error: 'RangeError' });
  } finally {
    clear();
  }
});

test('the log holds no token, no link and no name', async () => {
  const clear = configure(BASE);
  try {
    engine.fresh();
    const lines = await logged(async () => {
      await take(question(engineUrl, ONE, { graph_id: 'contract\nreview' }));
      await assert.rejects(take({ ...question(engineUrl), spec: 'ask-person/2\nINFO forged line' }), AppException);
      await assert.rejects(take({ ...question(engineUrl, FOUR), time: 'soon' }), AppException);
      await take({ ...question(engineUrl), type: 'reminder' });
      await take(commentOn(ONE, SEVEN, { text: "the agent's private note", graph_id: 'contract\nreview' }), 'notify-person');
      await assert.rejects(take(commentOn(ONE, EIGHT, { refer_to: ' ' }), 'notify-person'), AppException);
      await postJson(`${host}/api/inbox/messages/${ONE}/comments`, { text: 'a private note' }, { 'x-inbox-user': 'jane.doe' });
      await postJson(`${host}/api/inbox/messages/${ONE}/answer`, { answers: [{ id: 'a1', value: '2' }] }, { 'x-inbox-user': 'jane.doe' });
    });
    assert.deepEqual(lines, [
      String.raw`Intake took question ${ONE} of graph "contract\nreview"`,
      String.raw`Intake refused a message - "ask-person/2\nINFO forged line is not a version this consumer reads"`,
      'Intake refused a question - "time must be an ISO-8601 time"',
      'Intake ignored a message of a type that this version does not read',
      String.raw`Intake took comment ${SEVEN} of graph "contract\nreview"`,
      'Intake refused a comment - "refer_to must be a text that is not blank"',
      `Question ${ONE} gained a comment`,
      `Question ${ONE} answer sent - the resume link answered 200, the question is pending`
    ]);
    const written = lines.join('\n');
    for (const hidden of [TOKEN, engineUrl, 'jane.doe', 'a private note', "the agent's private note", 'autopilot', 'Clause 14']) {
      assert.ok(!written.includes(hidden), hidden);
    }
    assert.ok(lines.every((line) => !line.includes('\n')), 'a text that a message supplied stays in its line');
  } finally {
    clear();
  }
});

// --- the PostgreSQL store on a recording fake of the pool -------------------------------------------

const QUIET = new Set([ib.SQL_BEGIN, ib.SQL_COMMIT, ib.SQL_ROLLBACK, ib.SQL_LOCK, ib.SQL_SNAPSHOT]);

/**
 * A pool that records every statement of every connection, and answers the statements that read or return rows
 * from a queue, in order. A statement named in `failing` fails.
 */
class FakePool {
  constructor() {
    this.log = [];
    this.modes = [];
    this.queue = [];
    this.connections = 0;
    this.released = [];
    this.ended = false;
    this.failing = new Set();
  }

  answer(statement, values) {
    const [sql, params, mode] = typeof statement === 'string' ? [statement, values ?? [], null] : [statement.text, statement.values ?? [], statement.rowMode];
    this.log.push([sql, params]);
    this.modes.push(mode);
    if (this.failing.has(sql)) throw new RangeError(`row ${TOKEN}`);
    if (QUIET.has(sql)) return { rows: [] };
    return { rows: this.queue.length > 0 ? this.queue.shift() : [] };
  }

  async connect() {
    this.connections += 1;
    return { query: async (statement, values) => this.answer(statement, values), release: (error) => this.released.push(error) };
  }

  async query(statement, values) {
    return this.answer(statement, values);
  }

  async end() {
    this.ended = true;
  }

  statements() {
    return this.log.map(([sql]) => sql);
  }

  clear() {
    this.log.length = 0;
    this.modes.length = 0;
    this.released.length = 0;
    this.connections = 0;
  }
}

const SENT = Date.UTC(2026, 11, 22, 7, 30, 20, 1);
const at = (offsetMs = 0) => new Date(SENT + offsetMs);
const names = ib.COLUMNS.split(', ');

/** A record of COLUMNS as pg returns it by position: an int8 as text, a timestamptz as a Date, jsonb parsed. */
function record(overrides = {}) {
  const values = {
    id: ONE, seq: '12', type: 'question', question_id: ONE, graph_id: 'contract-review', correlation_id: 'contract101', node: 'ask', turn: 2,
    topic: 'ask-person', summary: 'Clause 14 differs from the template',
    message: { type: 'question', resume: { method: 'POST', url: 'https://e/api/graph/g', headers: {} } },
    sent_at: at(), received_at: at(1000), state: 'open', screening: 'both', expires_at: at(2 * 86_400_000), updated_at: at(1000),
    assigned_to: null, pending_by: null, pending_at: null, answered_by: null, answered_at: null, ...overrides
  };
  return names.map((name) => values[name]);
}

const commentRecord = (seq = '13') => ['5', seq, ONE, 'jane.doe', 'Sam?', 'sam.lee', at(60_000), SEVEN, 'human', 'inbox-dashboard', at(120_000)];
const WRITE = (...statements) => [ib.SQL_BEGIN, ib.SQL_LOCK, ...statements, ib.SQL_COMMIT];

test('the postgres store takes and returns a connection when it opens, and checks the schema', async () => {
  const pool = new FakePool();
  const store = new ib.PostgresInboxStore(pool);
  pool.queue = [[[ib.SCHEMA_VERSION]]];
  await store.open();
  assert.deepEqual([pool.connections, pool.released.length, pool.statements()], [1, 1, [ib.SQL_SCHEMA]]);
  await store.close();
  assert.ok(pool.ended);
  assert.equal(store.name, 'postgres');
  // a later version of the schema is one the statements run on; an earlier one stops the boot by name, and the
  // connection goes back to the pool either way
  pool.queue = [[[ib.SCHEMA_VERSION + 1]]];
  await store.open();
  for (const applied of [[[1]], [[0]], []]) {
    pool.clear();
    pool.queue = [applied];
    const version = applied.length > 0 ? applied[0][0] : 0;
    await assert.rejects(store.open(), (e) => e instanceof ib.InboxError
      && e.message === `the inbox's schema is version ${version} and this dashboard needs version 2 - apply schema/postgres.sql, which is safe to repeat`);
    assert.equal(pool.released.length, 1);
  }
});

test('every write is one transaction that begins with the lock', async () => {
  const pool = new FakePool();
  const store = new ib.PostgresInboxStore(pool);
  const now = '2026-12-22T07:31:00.000Z';
  const fields = ib.rowFields(messageOf('a question'), 'ask-person', now);
  // a question: its answer and the comment that asks for a follow-up are looked for, then it is written
  pool.queue = [[], [], [record()]];
  let changed = await store.intake(fields, now);
  assert.deepEqual(pool.statements(), WRITE(ib.SQL_ANSWER_OF, ib.SQL_REFERRED, ib.SQL_INSERT));
  assert.deepEqual(pool.log[1][1], [ib.WRITE_LOCK]);
  assert.deepEqual(pool.log[4][1], ib.insertParameters({ ...fields, assigned_to: null }));
  assert.equal(pool.log[4][1][9], JSON.stringify(fields.message));
  assert.equal(pool.log[4][1].length, 19, 'a value for every placeholder');
  assert.ok(ib.SQL_INSERT.includes('$19') && !ib.SQL_INSERT.includes('$20'));
  assert.deepEqual([changed[0].id, changed[0].seq, changed[0].state], [ONE, 12, 'open']);
  assert.equal(changed[0].sent_at, '2026-12-22T07:30:20.001Z', "a stamp from the driver's Date");
  assert.deepEqual([pool.connections, pool.released], [1, [undefined]], 'one connection, so one transaction, and it goes back to the pool');
  assert.deepEqual(pool.modes.slice(1, 5), ['array', 'array', 'array', 'array'], 'a record is its values in the order of its columns');
  // a question whose answer is there already is written answered, without its link
  pool.clear();
  const by = { kind: 'human', id: 'jane.doe', via: 'inbox-dashboard' };
  pool.queue = [[[by, at(30 * 60_000)]], [['sam.lee']], [record({ state: 'answered' })]];
  await store.intake(fields, now);
  let written = pool.log[4][1];
  assert.equal(written[12], 'answered');
  assert.ok(!('resume' in JSON.parse(written[9])));
  assert.deepEqual([JSON.parse(written[16]), written[17]], [by, '2026-12-22T08:00:20.001Z']);
  assert.equal(written[18], 'sam.lee', 'whoever the comment that came before it asks to follow up');
  // a redelivery: the insert returns nothing, and nothing else runs
  pool.clear();
  pool.queue = [[], [], []];
  assert.deepEqual(await store.intake(fields, now), []);
  assert.deepEqual(pool.statements(), WRITE(ib.SQL_ANSWER_OF, ib.SQL_REFERRED, ib.SQL_INSERT));
  // an answer: written, then its question is marked by the earliest answer that names it
  pool.clear();
  const answered = ib.rowFields(messageOf('an answer'), 'notify-person', now);
  const answerRow = record({ id: TWO, type: 'answer', state: null, summary: null, screening: null, expires_at: null,
    question_id: answered.question_id, message: messageOf('an answer'), seq: '13' });
  pool.queue = [[answerRow], [[by, at(30 * 60_000)]], [record({ state: 'answered', seq: '14' })]];
  changed = await store.intake(answered, now);
  assert.deepEqual(pool.statements(), WRITE(ib.SQL_INSERT, ib.SQL_ANSWER_OF, ib.SQL_MARK_ANSWERED));
  const who = JSON.stringify(by);
  assert.deepEqual(pool.log[4][1], [who, '2026-12-22T08:00:20.001Z', now, answered.question_id, '2026-12-22T08:00:20.001Z', who]);
  assert.deepEqual(changed.map((row) => [row.type, row.seq]), [['answer', 13], ['question', 14]]);
  // pending, reopen, the sweep and a comment
  for (const [call, statement, parameters] of [
    [() => store.pending(ONE, 'jane.doe', now), ib.SQL_PENDING, ['jane.doe', now, now, ONE, now]],
    [() => store.reopen(ONE, now), ib.SQL_REOPEN, [now, ONE]]
  ]) {
    pool.clear();
    pool.queue = [[record()]];
    assert.equal((await call()).id, ONE);
    assert.deepEqual(pool.statements(), WRITE(statement));
    assert.deepEqual(pool.log[2][1], parameters);
    pool.queue = [[]];
    assert.equal(await call(), null, 'the guard of the statement kept the row');
  }
  pool.clear();
  pool.queue = [[record({ seq: '20' })], [record({ seq: '21', state: 'expired' })]];
  const swept = await store.sweep(now, '2026-12-22T07:26:00.000Z');
  assert.deepEqual(pool.statements(), WRITE(ib.SQL_SWEEP_PENDING, ib.SQL_SWEEP_EXPIRED));
  assert.deepEqual([pool.log[2][1], pool.log[3][1]], [[now, '2026-12-22T07:26:00.000Z'], [now, now]]);
  assert.deepEqual(swept.map((row) => row.seq), [20, 21]);
  // a comment: its question and the comment itself are looked for, it is written, and the question is assigned to
  // whoever the latest comment that asks for a follow-up names
  const noted = ib.commentFields(commentOn(ONE, SEVEN, { text: 'Sam?', refer_to: 'sam.lee' }), now);
  pool.clear();
  pool.queue = [[record()], [], [commentRecord()], [['sam.lee']], [record({ assigned_to: 'sam.lee', seq: '14' })]];
  let taken = await store.comment(noted, now);
  assert.deepEqual(pool.statements(), WRITE(ib.SQL_QUESTION, ib.SQL_COMMENT_HELD, ib.SQL_COMMENT, ib.SQL_REFERRED, ib.SQL_ASSIGN));
  assert.deepEqual(pool.log[3][1], [SEVEN]);
  assert.deepEqual(pool.log[4][1], [ONE, 'autopilot', 'Sam?', 'sam.lee', '2026-12-22T07:41:00.000Z', SEVEN, 'ai', 'simple-inbox', now]);
  assert.ok(ib.SQL_COMMENT.includes('$9') && !ib.SQL_COMMENT.includes('$10'), 'a value for every placeholder');
  assert.deepEqual(pool.log[6][1], ['sam.lee', now, ONE]);
  assert.deepEqual([ib.publicComment(taken.comment), taken.question.assigned_to], [
    { id: 5, seq: 13, question_id: ONE, author: 'jane.doe', text: 'Sam?', refer_to: 'sam.lee', created_at: '2026-12-22T07:31:20.001Z',
      message_id: SEVEN, kind: 'human', via: 'inbox-dashboard', received_at: '2026-12-22T07:32:20.001Z' }, 'sam.lee']);
  assert.deepEqual(taken.changes.map((change) => 'type' in change), [false, true]);
  // the latest such comment names whom the question is assigned to already: the row stays
  pool.clear();
  pool.queue = [[record({ assigned_to: 'sam.lee' })], [], [commentRecord()], [['sam.lee']]];
  taken = await store.comment(noted, now);
  assert.deepEqual(pool.statements(), WRITE(ib.SQL_QUESTION, ib.SQL_COMMENT_HELD, ib.SQL_COMMENT, ib.SQL_REFERRED));
  assert.equal(taken.changes.length, 1);
  // no comment asks for a follow-up: the row stays
  pool.clear();
  pool.queue = [[record()], [], [commentRecord()], []];
  taken = await store.comment(noted, now);
  assert.deepEqual([pool.statements().at(-2), taken.question.assigned_to], [ib.SQL_REFERRED, null]);
  // a comment that the inbox holds: nothing is written
  pool.clear();
  pool.queue = [[record()], [commentRecord()]];
  taken = await store.comment(noted, now);
  assert.deepEqual(pool.statements(), WRITE(ib.SQL_QUESTION, ib.SQL_COMMENT_HELD));
  assert.deepEqual([taken.comment.id, taken.question.id, taken.changes], [5, ONE, []]);
  // a comment whose question has not arrived is kept, and nobody is looked for
  pool.clear();
  pool.queue = [[], [], [commentRecord()]];
  taken = await store.comment(noted, now);
  assert.deepEqual(pool.statements(), WRITE(ib.SQL_QUESTION, ib.SQL_COMMENT_HELD, ib.SQL_COMMENT));
  assert.deepEqual([taken.question, taken.changes.length], [null, 1]);
  written = pool.statements().filter((sql) => sql.includes('$'));
  assert.ok(written.every((sql) => !sql.includes('%s')));
});

test('a write that fails is rolled back, and a connection that cannot roll back is not used again', async () => {
  const pool = new FakePool();
  const store = new ib.PostgresInboxStore(pool);
  const now = '2026-12-22T07:31:00.000Z';
  pool.failing.add(ib.SQL_PENDING);
  await assert.rejects(store.pending(ONE, 'jane.doe', now), RangeError);
  assert.deepEqual(pool.statements(), [ib.SQL_BEGIN, ib.SQL_LOCK, ib.SQL_PENDING, ib.SQL_ROLLBACK]);
  assert.deepEqual(pool.released, [undefined], 'the connection goes back to the pool');
  pool.clear();
  pool.failing.add(ib.SQL_ROLLBACK);
  await assert.rejects(store.pending(ONE, 'jane.doe', now), RangeError);
  assert.equal(pool.released.length, 1);
  assert.ok(pool.released[0] instanceof RangeError, 'the pool is told to close it');
});

test('the postgres store reads without the lock, and the changes after a cursor on one snapshot', async () => {
  const pool = new FakePool();
  const store = new ib.PostgresInboxStore(pool);
  pool.queue = [[record()]];
  assert.deepEqual(ib.publicRow(await store.get(ONE)).message, { type: 'question' });
  const by = { kind: 'human', id: 'jane.doe', via: 'inbox-dashboard' };
  pool.queue = [[record({ state: 'answered', answered_by: JSON.stringify(by) })], [record({ id: TWO, type: 'answer', state: null })],
    [commentRecord()], [record({ id: THREE, type: 'notification' })]];
  const detail = await store.detail(ONE);
  assert.deepEqual([detail.answer.id, detail.comments.map((held) => held.id), detail.notifications.map((held) => held.id)], [TWO, [5], [THREE]]);
  assert.deepEqual(detail.message.answered_by, by, 'a jsonb value that came as text is read');
  pool.queue = [[record({ type: 'notification' })]];
  assert.equal((await store.detail(ONE)).answer, null);
  pool.queue = [[]];
  assert.equal(await store.detail(NINE), null);
  const stamp = '2026-12-22T07:30:20.001Z';
  const query = ib.messagesQuery({ state: 'open', type: 'question', assigned_to: 'sam.lee', q: '50%_', before: `${stamp},${ONE}`, limit: '25' });
  pool.clear();
  pool.queue = [[record()]];
  assert.deepEqual((await store.page(query)).map((held) => held.id), [ONE]);
  const pattern = String.raw`%50\%\_%`;
  assert.deepEqual(pool.log, [[ib.SQL_PAGE, ['open', 'open', 'question', 'question', 'sam.lee', 'sam.lee', pattern, pattern, pattern, pattern, pattern,
    stamp, stamp, ONE, stamp, ONE, 25]]]);
  assert.deepEqual(ib.pageParameters(ib.messagesQuery({})), [...new Array(16).fill(null), 100]);
  // the rows and the comments after a cursor are read as of one instant: one transaction that begins with the snapshot
  pool.clear();
  pool.queue = [[record({ seq: '3' })], [commentRecord('4')]];
  const [rows, comments] = await store.since(2, 50);
  assert.deepEqual(pool.log, [[ib.SQL_BEGIN, []], [ib.SQL_SNAPSHOT, []], [ib.SQL_SINCE, [2, 50]], [ib.SQL_COMMENTS_SINCE, [2, 50]], [ib.SQL_COMMIT, []]]);
  assert.deepEqual([pool.connections, pool.released], [1, [undefined]]);
  assert.deepEqual([rows.map((held) => held.seq), comments.map((held) => held.seq)], [[3], [4]]);
  pool.queue = [[['41']]];
  assert.equal(await store.latest(), 41);
  pool.queue = [[['9223372036854775807']]];
  assert.equal(await store.latest(), 9223372036854775807n, 'a sequence past the numbers a double holds is read with every digit');
  pool.queue = [[['open', '2'], ['answer', '1']]];
  assert.deepEqual(await store.counts(), { open: 2, answer: 1 });
  assert.ok(!pool.statements().includes(ib.SQL_LOCK));
});

test('the postgres store reads the transcripts', async () => {
  const pool = new FakePool();
  const store = new ib.PostgresInboxStore(pool);
  const started = new Date(Date.UTC(2026, 11, 22, 9, 0));
  const light = [CONVERSATION_A, 'contract101', 'contract-review', 'review', 'claude-haiku-4-5', 'done', 2, started, started, started,
    new Date(started.getTime() + 365 * 86_400_000), '120', '40', '0', '0'];
  pool.queue = [[light]];
  const listed = await store.conversations('2026-12-23T00:00:00.000Z', 10, 'contract101', null);
  assert.deepEqual(pool.log[0], [ib.SQL_CONVERSATIONS, ['2026-12-23T00:00:00.000Z', '2026-12-23T00:00:00.000Z', 'contract101', 'contract101', null, null, 10]]);
  assert.deepEqual([listed[0].started_at, listed[0].turns, listed[0].input_tokens], ['2026-12-22T09:00:00.000Z', 2, 120]);
  const turn = [1, 'trace-1', 'POST /api/graph/contract-review', 'contract101', started, started, 'end_turn', 'done', 'req-1', 60, 20, 0, 0,
    [{ role: 'user', content: 'review' }], '[{"type":"text","text":"ok"}]', null];
  pool.queue = [[[...light, 'You review contracts.', [{ name: 'ask_owner' }]]], [turn]];
  const shown = await store.conversation(CONVERSATION_A);
  assert.deepEqual([shown.conversation.system, shown.conversation.tools], ['You review contracts.', [{ name: 'ask_owner' }]]);
  assert.deepEqual([shown.turns[0].turn, shown.turns[0].calls, shown.turns[0].response], [1, null, [{ type: 'text', text: 'ok' }]]);
  pool.queue = [[]];
  assert.equal(await store.conversation(CONVERSATION_B), null);
});

test("a failure is logged by its type, the database state, the code of the system or the driver's own text", () => {
  class DatabaseError extends Error {}
  assert.equal(ib.failure(Object.assign(new DatabaseError('relation inbox does not exist'), { code: '42P01', severity: 'ERROR' })), 'DatabaseError sqlstate=42P01');
  assert.equal(ib.failure(new RangeError('quotes a row')), 'RangeError');
  assert.equal(ib.failure(Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' })), 'Error ECONNREFUSED');
  assert.equal(ib.failure(Object.assign(new Error('odd'), { code: `row ${TOKEN}` })), 'Error', 'a code that is no code of the system is not written');
  // the driver's own fixed texts tell a wait that ran out from a connection that ended; any other text is not written
  assert.equal(ib.failure(new Error('Query read timeout')), 'Error: Query read timeout');
  assert.equal(ib.failure(new Error('timeout exceeded when trying to connect')), 'Error: timeout exceeded when trying to connect');
  assert.equal(ib.failure(new Error(`Query read timeout of the row ${TOKEN}`)), 'Error');
  assert.equal(ib.failure(null), 'Error');
});

test('a configured driver that is not installed stops the boot by name', async () => {
  const clear = configure({ ...BASE, [ib.STORE]: 'postgres' });
  try {
    const absent = async () => { throw Object.assign(new Error('nope'), { code: 'ERR_MODULE_NOT_FOUND' }); };
    await assert.rejects(ib.postgresStore(clear.settings, absent), (e) => e instanceof ib.InboxError && e.message === ib.MISSING_POSTGRES);
    await assert.rejects(ib.requireJose(absent), (e) => e instanceof ib.InboxError && e.message === ib.MISSING_JOSE);
    await ib.requireJose();
    const built = [];
    const fakePg = { Pool: class { constructor(options) { built.push(options); } on() { /* this pool reports no error */ } } };
    const store = await ib.postgresStore(clear.settings, async () => fakePg);
    assert.equal(store.name, 'postgres');
    assert.deepEqual([built[0].database, built[0].max], ['mercury', 4]);
  } finally {
    clear();
  }
});

// --- the boot ---------------------------------------------------------------------------------------

test('the boot opens the store and starts the feed and the sweep', async () => {
  const clear = configure(BASE);
  try {
    const lines = await logged(() => ib.boot());
    assert.equal(ib.store().name, 'memory');
    assert.ok(ib.feedRunning() && ib.sweepRunning());
    assert.ok(lines[0].startsWith('The inbox is in memory'), lines[0]);
    assert.equal(lines[1], 'yaml.kafka.flow.adapter names no adapter file - nothing reaches inbox.intake, and a comment that is written here '
      + 'is not published');
    assert.equal(lines[2], 'inbox-dashboard ready - store memory (feed from 0), stream /api/inbox/events, poll 1000 ms, sweep 15000 ms, auth none, '
      + 'comments kept here');
  } finally {
    await ib.closeStreams();
    await ib.shutdown();
    assert.ok(!ib.feedRunning() && !ib.sweepRunning());
    clear();
  }
});

test('the boot fails by name when the store cannot open', async () => {
  const clear = configure({ ...BASE, [ib.STORE]: 'postgres' });
  class ConnectionError extends Error {}
  const down = { name: 'postgres', open: async () => { throw new ConnectionError(`no route to ${TOKEN}`); }, close: async () => {} };
  try {
    await assert.rejects(ib.boot({ storeOf: async () => down }),
      (e) => e instanceof ib.InboxError && e.message === 'the postgres store could not open - ConnectionError');
    assert.ok(!ib.feedRunning() && !ib.sweepRunning());
    // the oauth2 mode without its package stops the boot before a store is opened
    appConfig().set(ib.AUTH, 'oauth2');
    appConfig().set(ib.OAUTH2_ISSUER, ISSUER);
    const opened = [];
    await assert.rejects(ib.boot({ storeOf: async () => { opened.push(1); return down; }, joseOf: () => ib.requireJose(async () => {
      throw Object.assign(new Error('nope'), { code: 'ERR_MODULE_NOT_FOUND' });
    }) }), (e) => e instanceof ib.InboxError && e.message === ib.MISSING_JOSE);
    assert.deepEqual(opened, []);
  } finally {
    for (const key of [ib.AUTH, ib.OAUTH2_ISSUER]) appConfig().set(key, undefined);
    await ib.shutdown();
    clear();
  }
});

test('the Kafka extension is adopted when an adapter file is named', async () => {
  // without the key nothing is imported; with it the extension is imported from next to the application file, or
  // from its own folder beside this one
  const config = configOf({});
  const imported = [];
  const importer = async (location) => { imported.push(location); };
  assert.equal(await ib.adoptKafka(config, importer), false);
  assert.deepEqual(imported, []);
  config.set(ib.ADAPTER, 'classpath:/kafka-flow-adapter.yaml');
  assert.equal(await ib.adoptKafka(config, importer), true);
  const sibling = pathToFileURL(fileURLToPath(new URL('../extensions/minimalist-kafka/minimalist-kafka.mjs', import.meta.url))).href;
  assert.deepEqual(imported, [sibling], "the extension's own folder, in this repository");
  const beside = pathToFileURL(fileURLToPath(new URL('minimalist-kafka.mjs', FOLDER))).href;
  assert.equal(await ib.adoptKafka(config, importer, () => true), true);
  assert.equal(imported[1], beside, 'next to the application file first');
  await assert.rejects(ib.adoptKafka(config, importer, () => false), (e) => e instanceof ib.InboxError && e.message === ib.MISSING_KAFKA);
});

test('the store opens before the Kafka extension starts its consumers', async () => {
  // the platform runs its start-up callbacks in the order they were registered, and the Kafka extension registers
  // its own when it is imported. A consumer that started first could hand a record to the intake before the store of
  // the configuration was open
  const hooks = [];
  const stopping = [];
  const cleaning = [];
  const target = { registry: new FunctionRegistry(), onStartup: (hook) => hooks.push(hook), onShutdown: (hook) => stopping.push(hook),
    onCleanup: (hook) => cleaning.push(hook) };
  const kafkaBoot = async () => {}; // stands for the hook that the extension's import registers
  const config = configOf({ [ib.ADAPTER]: 'classpath:/kafka-flow-adapter.yaml' });
  try {
    assert.equal(await ib.start(target, config, async () => { hooks.push(kafkaBoot); }), true);
    assert.deepEqual(hooks, [ib.boot, kafkaBoot]);
    assert.deepEqual([stopping, cleaning], [[ib.closeStreams], [ib.shutdown]]);
    for (const [route, , options] of ib.FUNCTIONS) {
      const service = target.registry.get(route);
      assert.deepEqual([service.isPrivate, service.interceptor], [Boolean(options.isPrivate), Boolean(options.interceptor)], route);
    }
  } finally {
    // the functions of this file's other tests are the default registry's
    ib.attach({ registry: defaultRegistry, onStartup() {}, onShutdown() {}, onCleanup() {} });
  }
});

// --- a live PostgreSQL ------------------------------------------------------------------------------

const LIVE = process.env.INBOX_TEST_URL;
test('the states and the pages hold on a live postgres', { skip: !LIVE && 'set INBOX_TEST_URL, e.g. postgres://mercury:${POSTGRES_PASSWORD}@127.0.0.1:5432/mercury?sslmode=disable' }, async () => {
  // the reference store against the same cases as the memory store: every state case, step by step, and the page
  // case - the statements, the lock, the snapshot and the schema as a database runs them
  const pg = await import('pg');
  const Pool = pg.Pool ?? pg.default?.Pool;
  const pool = new Pool({ connectionString: LIVE, max: 8 });
  const store = new ib.PostgresInboxStore(pool);
  // the schema first: the store does not open on a database that holds an earlier version, or none
  await pool.query(readFileSync(SCHEMA, 'utf8'));
  await pool.query(readFileSync(TRANSCRIPT_SCHEMA, 'utf8'));
  await store.open();
  const empty = async () => {
    await pool.query('TRUNCATE inbox, inbox_comment RESTART IDENTITY');
    await pool.query('ALTER SEQUENCE inbox_seq RESTART');
  };
  try {
    // applied again, the schema changes nothing
    await pool.query(readFileSync(SCHEMA, 'utf8'));
    const { rows: versions } = await pool.query('SELECT version FROM inbox_schema ORDER BY version');
    assert.deepEqual(versions.map((held) => held.version), [1, 2]);
    for (const c of VECTORS.state_cases) {
      await empty();
      await runStateCase(store, c);
    }
    for (const c of VECTORS.page_cases) {
      await empty();
      for (const held of c.rows) {
        const row = pageRow(held);
        await pool.query(ib.SQL_INSERT, ib.insertParameters(row));
      }
      for (const query of c.queries) {
        const asked = ib.messagesQuery(query.query);
        assert.deepEqual(shownPage(ib.pageOf(await store.page(asked), asked.limit)), askedPage(query), JSON.stringify(query.query));
      }
      assert.deepEqual(await store.counts(), { open: 2, answer: 1, notification: 1, answered: 1, expired: 1, pending: 1 });
    }
    // several instances write at once: an answer and its question that arrive together leave the question answered,
    // whichever commits first - without the lock neither transaction sees the other's row
    await empty();
    const now = '2026-12-22T07:31:00.000Z';
    const hex = (number) => number.toString(16).padStart(32, '0');
    const writes = [];
    for (let pair = 1; pair < 25; pair += 1) {
      const asked = { ...messageOf('a question'), id: hex(pair) };
      const told = { ...messageOf('an answer'), id: hex(pair + 1000), question_id: asked.id };
      writes.push(store.intake(ib.rowFields(told, 'notify-person', now), now), store.intake(ib.rowFields(asked, 'ask-person', now), now));
    }
    await Promise.all(writes);
    const [rows] = await store.since(0, 1000);
    const questions = rows.filter((row) => row.type === 'question');
    assert.equal(questions.length, 24);
    assert.deepEqual(questions.filter((row) => row.state !== 'answered' || 'resume' in row.message).map((row) => row.id), [],
      'every question is answered and holds no link');
    assert.deepEqual(rows.map((row) => row.seq), [...rows.map((row) => row.seq)].sort((a, b) => a - b), 'the oldest change first');
    assert.deepEqual(await store.conversations(null, 1, 'no-such-case', null), []);
    // a comment that two instances write at once - the one that published it and the one that read it back from the
    // topic - is kept once; and a comment and its question that arrive together leave the question assigned,
    // whichever commits first
    await empty();
    const pairs = [];
    for (let pair = 1; pair < 25; pair += 1) {
      const asked = { ...messageOf('a question'), id: hex(pair) };
      const said = ib.commentFields(commentOn(asked.id, hex(pair + 2000)), now);
      pairs.push(store.comment(said, now), store.intake(ib.rowFields(asked, 'ask-person', now), now), store.comment(said, now));
    }
    await Promise.all(pairs);
    const [assignedRows, keptComments] = await store.since(0, 1000);
    assert.equal(keptComments.length, 24, 'each comment once');
    assert.deepEqual(keptComments.map((held) => held.message_id).sort(), Array.from({ length: 24 }, (_unused, index) => hex(index + 2001)));
    assert.deepEqual(assignedRows.filter((row) => row.assigned_to !== 'human').map((row) => row.id), [], 'every question is assigned');
    // the rows and the comments after a cursor are read on one snapshot. Between the two statements another instance
    // writes a notification and then a comment: read each on its own, the comment would be told without the row
    // before it, and a reader that continues from the comment's sequence would never be told the row
    await empty();
    await store.intake(ib.rowFields({ ...messageOf('a question'), id: hex(1) }, 'ask-person', now), now);
    const cursor = await store.latest();
    const between = async () => {
      await store.intake(ib.rowFields({ ...messageOf('a notification that follows a question'), id: hex(2), question_id: hex(1) }, 'notify-person', now), now);
      await store.comment(ib.commentFields(commentOn(hex(1), SEVEN, { text: 'Noted.', refer_to: null }), now), now);
    };
    const interleaved = {
      connect: async () => {
        const client = await pool.connect();
        return {
          release: (error) => client.release(error),
          query: async (statement, values) => {
            if (statement?.text === ib.SQL_COMMENTS_SINCE) await between();
            return client.query(statement, values);
          }
        };
      }
    };
    const [seenRows, seenComments] = await new ib.PostgresInboxStore(interleaved).since(cursor, 1000);
    assert.deepEqual([seenRows.map((row) => row.seq), seenComments.map((comment) => comment.seq)], [[], []],
      'neither change is on the snapshot that the read began with');
    const [laterRows, laterComments] = await store.since(cursor, 1000);
    assert.deepEqual([laterRows.map((row) => row.seq), laterComments.map((comment) => comment.seq)], [[2], [3]], 'the next read tells both, in order');
  } finally {
    await empty();
    await store.close();
  }
});
