/**
 * The agent-question app (extensions/agent-question/agent-question.mjs).
 *
 * The shared contract file test/vectors/agent-question-vectors.json (byte-identical in mercury-python) pins the pure
 * half: the event the intake accepts or refuses, the request the automated click sends, the pages the replay and the
 * history read, the row id and the cursor a request names - digits the record holds, or the 400 - what GET /questions
 * asks for, a page size, rows past the whole numbers a double holds told by the numbers they have, a number, a
 * duration and a switch read by the one rule of both packs, a time read by their one reader and the white space
 * around a text. The tests after
 * the vector runs drive the app in-process as the reader of the question record the main
 * flow keeps: the intake waking the feed, the replay and the history pages and the stream over the host, the
 * transcripts browsed, a decision forwarded to a fake reply endpoint under the app's bearer and the row re-read as the
 * recorder left it, the two auth modes with the UI's configuration, the PostgreSQL reader's statements on a recording
 * fake of the pool, the boot's refusals by name, the platform hooks, and - gated on AGENT_QUESTION_TEST_URL - the
 * schemas and the rows on a live PostgreSQL.
 */
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import {
  AppException, appConfig, AsyncHttpRequest, defaultRegistry, EventApiServer, FunctionRegistry, isoUtc, Platform, PostOffice
} from 'mercury-composable';
import * as aq from '../extensions/agent-question/agent-question.mjs';

const VECTORS_FILE = new URL('./vectors/agent-question-vectors.json', import.meta.url);
// the Python twin runs the same file: change it in both packs or in neither
const VECTORS_SHA256 = '75b8b12bbb1c454fff4e4bdffad7df20563a6223062a1c0e995250033535b3e8';
const VECTORS = JSON.parse(readFileSync(VECTORS_FILE, 'utf8'));
const RECORD_SCHEMA = new URL('../extensions/ask-person/schema/postgres.sql', import.meta.url);
const PUBLIC = fileURLToPath(new URL('../extensions/agent-question/resources/public', import.meta.url));
// the browser side is rest.yaml entries: the host reads the extension's file (RFC-0018)
const REST_YAML = fileURLToPath(new URL('../extensions/agent-question/resources/rest.yaml', import.meta.url));
const TRANSCRIPT_SCHEMA = new URL('../extensions/llm-helper/schema/postgres.sql', import.meta.url);

const ISSUER = 'https://issuer.example.test';
const AUDIENCE = 'agent-question';
const CALLS = [{ id: 'toolu_01A', name: 'issue_refund', route: 'demo.refund.issue', wait: true,
  input: { order_id: 'ORD-1002', amount: 174.0, reason: 'Shipment lost in transit' } }];
const BASE = { [aq.STORE]: 'memory', [aq.AUTH]: 'none', [aq.REPLY_TOKEN]: '', 'event.stream.keep.alive': '1s' };
const CONVERSATION_A = 'a'.repeat(32);
const CONVERSATION_B = 'b'.repeat(32);
const CONVERSATION_C = 'c'.repeat(32);

const waitEvent = ({ ticket = 't-answer', base = 'https://ask.example.test', ...overrides } = {}) => ({
  kind: 'approval', graph_id: 'order-assistant', description: 'Customer-support assistant: a refund waits for a supervisor',
  correlation_id: 'order-1002-case', turn: 2, node: 'assist', summary: "A refund waits for the supervisor's decision", calls: CALLS,
  ttl: '2d', requested_at: isoUtc(), expires_at: isoUtc(new Date(Date.now() + 2 * 86_400_000)), ticket, link: `${base}/ask/${ticket}`,
  ...overrides
});
const adviceEvent = (overrides = {}) => ({
  kind: 'advice', graph_id: 'order-assistant', description: 'Customer-support assistant', correlation_id: 'order-1002-case', turn: 2,
  node: 'decide', summary: "The supervisor's decision was received; the assistant continues",
  details: 'The assistant runs the decided call and answers the customer', ...overrides
});

/** A row as the main flow's recorder writes it, for the reader under test. */
function makeRow(event, id, seq, overrides = {}) {
  const wait = aq.WAIT_KINDS.includes(event.kind);
  const now = isoUtc();
  return {
    id, seq, kind: event.kind, graph_id: event.graph_id, correlation_id: event.correlation_id, turn: event.turn ?? null,
    ticket: wait ? (event.ticket ?? null) : null, link: wait ? (event.link ?? null) : null, description: event.description,
    summary: event.summary, details: event.details ?? null, message: { ...event }, state: wait ? 'open' : null,
    requested_at: event.requested_at || now, expires_at: wait ? (event.expires_at ?? null) : null, updated_at: now,
    answered_at: null, answered_by: null, decisions: null, outcome: null, ...overrides
  };
}
const put = (event, id, seq, overrides = {}) => aq.reader().put(makeRow(event, id, seq, overrides));

const conversation = (key, startedAt, { correlationId = 'order-1002-case', graphId = 'order-assistant', status = 'done' } = {}) => ({
  conversation: key, correlation_id: correlationId, graph_id: graphId, node: 'assist', model: 'claude-haiku-4-5', status, turns: 2,
  started_at: startedAt, updated_at: startedAt, ended_at: status === 'done' ? startedAt : null, expires_at: '2027-11-19T09:00:00.000Z',
  input_tokens: 120, output_tokens: 40, cache_creation_input_tokens: 0, cache_read_input_tokens: 0,
  system: 'You are a careful assistant.', tools: [{ name: 'issue_refund' }]
});
const turn = (number, status = 'done') => ({
  turn: number, trace_id: `trace-${number}`, trace_path: 'POST /api/graph/order-assistant', correlation_id: 'order-1002-case',
  started_at: '2026-11-19T09:00:00.000Z', ended_at: '2026-11-19T09:00:01.000Z', stop_reason: status === 'done' ? 'end_turn' : 'tool_use',
  status, request_id: `req-${number}`, input_tokens: 60, output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 0,
  request: [{ role: 'user', content: 'refund?' }], response: [{ type: 'text', text: 'Done.' }],
  calls: status === 'done' ? null : [{ id: 'toolu_01A', name: 'issue_refund', input: {} }]
});

/** Set keys on the shared configuration, reload the settings, give the module a fresh reader, wake-ups and feed. */
function configure(values) {
  for (const [key, value] of Object.entries(values)) appConfig().set(key, value);
  aq.reset();
  const settings = aq.configure();
  return Object.assign(() => {
    for (const key of Object.keys(values)) appConfig().set(key, undefined);
    aq.reset();
  }, { settings });
}

const listen = (server) => new Promise((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen(`http://127.0.0.1:${server.address().port}`)));
const close = (server) => new Promise((resolveClose) => server.close(() => resolveClose()));
const postJson = (url, body, headers = {}) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const getJson = async (url, headers = {}) => { const response = await fetch(url, { headers }); return [response.status, await response.json()]; };

// --- the shared vectors -------------------------------------------------------------------------

test('the vector file is the one the Python twin runs', () => {
  assert.equal(createHash('sha256').update(readFileSync(VECTORS_FILE)).digest('hex'), VECTORS_SHA256);
  assert.equal(VECTORS.contract, 'agent-question');
  assert.equal(VECTORS.version, 6);
  for (const section of ['intake_cases', 'click_cases', 'feed_cases', 'row_id_cases', 'cursor_cases', 'number_cases', 'switch_cases',
    'list_cases', 'page_size_cases', 'exact_cases', 'time_cases', 'text_cases']) {
    assert.ok(VECTORS[section].length > 0, section);
  }
});

for (const c of VECTORS.intake_cases) {
  test(`intake: ${c.name}`, () => {
    if (c.accepted) {
      const event = aq.validateEvent(c.event);
      assert.deepEqual({ accepted: true, kind: event.kind, graph_id: event.graph_id, turn: event.turn ?? null }, c.accepted);
    } else {
      assert.throws(() => aq.validateEvent(c.event), (e) => e instanceof AppException && e.status === c.status && e.message === c.error);
    }
  });
}

for (const c of VECTORS.click_cases) {
  test(`click: ${c.name}`, () => {
    if (c.url) {
      assert.deepEqual(aq.replyRequest(c.link, c.ticket, c.decisions, c.who), [c.url, c.body]);
    } else {
      assert.throws(() => aq.replyRequest(c.link, c.ticket, c.decisions, c.who), (e) => e instanceof aq.ReplyError && e.status === c.status && e.message === c.error);
    }
  });
}

const feedRows = (specs) => specs.map((s) => ({
  id: s.id, seq: s.seq, kind: s.kind, graph_id: 'g', correlation_id: `c-${s.id}`, turn: s.kind === 'advice' ? null : 2,
  ticket: s.kind === 'advice' ? null : `t-${s.id}`, link: null, description: 'd', summary: 's', details: null, message: {}, state: s.state,
  requested_at: '2026-11-20T00:00:00.000Z', expires_at: null, updated_at: '2026-11-20T00:00:00.000Z',
  answered_at: null, answered_by: null, decisions: null, outcome: null
}));

for (const c of VECTORS.feed_cases) {
  test(`feed: ${c.name}`, async () => {
    const rows = feedRows(c.rows);
    const reader = new aq.MemoryReader();
    for (const row of rows) reader.put(row);
    for (const query of c.queries) {
      const page = 'before' in query ? aq.pageBefore(rows, query.before, query.limit) : aq.pageSince(rows, query.since, query.limit);
      const read = 'before' in query ? await reader.before(query.before, query.limit) : await reader.since(query.since, query.limit);
      assert.deepEqual({ ids: page.rows.map((r) => r.id), seqs: page.rows.map((r) => r.seq), next: page.next, more: page.more },
        { ids: query.ids, seqs: query.seqs, next: query.next, more: query.more }, JSON.stringify(query));
      assert.deepEqual(read.map((r) => r.id), query.ids, JSON.stringify(query));
    }
    assert.equal(await reader.latest(), Math.max(...c.rows.map((s) => s.seq)));
  });
}

for (const c of VECTORS.row_id_cases) {
  test(`row id: ${c.name}`, () => {
    if ('row' in c) {
      assert.equal(String(aq.rowIdOf(c.id)), c.row);
    } else {
      assert.throws(() => aq.rowIdOf(c.id), (e) => e instanceof AppException && e.status === c.status && e.message === c.error);
    }
  });
}

for (const c of VECTORS.cursor_cases) {
  test(`cursor: ${c.name}`, () => {
    if ('cursor' in c) {
      assert.equal(String(aq.streamCursor(c.last_event_id, c.since)), c.cursor);
    } else {
      assert.throws(() => aq.streamCursor(c.last_event_id, c.since), (e) => e instanceof AppException && e.status === c.status && e.message === c.error);
    }
  });
}

// a value read as a whole number and as a duration: the one rule of both packs and of every extension
for (const c of VECTORS.number_cases) {
  test(`number: ${c.name}`, () => {
    assert.equal(aq.wholeNumber(c.value), c.whole);
    assert.equal(aq.durationMs(c.value), c.duration_ms);
  });
}

// a switch: true or false, the default for no value and an empty one, and null - refused - for any other
for (const c of VECTORS.switch_cases) {
  test(`switch: ${c.name}`, () => {
    const [on, off] = c.switch === 'default' ? [true, false] : [c.switch, c.switch];
    assert.equal(aq.switchValue(c.value, true), on);
    assert.equal(aq.switchValue(c.value, false), off);
    if (c.value === null) assert.equal(aq.switchValue(undefined, true), true, 'a key that is not set is no value');
  });
}

// what GET /questions asks for, from its parameters as the request wrote them
for (const c of VECTORS.list_cases) {
  test(`list: ${c.name}`, () => {
    if ('paging' in c) {
      const [paging, cursor, limit] = aq.listQuery(c.query);
      assert.deepEqual({ paging, cursor: cursor === null ? null : String(cursor), limit }, { paging: c.paging, cursor: c.cursor, limit: c.limit });
    } else {
      assert.throws(() => aq.listQuery(c.query), (e) => e instanceof AppException && e.status === c.status && e.message === c.error);
    }
  });
}

for (const c of VECTORS.page_size_cases) {
  test(`page size: ${c.name}`, () => assert.equal(aq.pageSize(c.limit, c.default, c.most), c.size));
}

/** A reader that keeps the instant the transcripts were asked for, and holds no conversation. */
class RecordingReader extends aq.MemoryReader {
  asked = [];

  async conversations(before) {
    this.asked.push(before);
    return [];
  }
}

// a time a caller supplies, by the one reader of both packs: the instant to the millisecond and the text written back
// for it - which is what the transcripts' before hands the store - or no time at all, the 400
for (const c of VECTORS.time_cases) {
  test(`time: ${c.name}`, async () => {
    const moment = aq.parseIso(c.text);
    const stamped = aq.rowFromRecord(record({ requested_at: c.text })).requested_at;
    const reader = new RecordingReader();
    aq.reset(reader);
    const request = new AsyncHttpRequest().setQueryParameter('before', c.text).toMap();
    try {
      if (c.ms === null) {
        assert.equal(moment, null);
        assert.equal(stamped, c.text, 'a stamp the store gave as text is kept as it came');
      } else {
        assert.equal(moment.getTime(), c.ms);
        assert.equal(isoUtc(moment), c.stamp);
        assert.equal(stamped, c.stamp);
      }
      if (c.ms === null && c.text) {
        await assert.rejects(aq.transcriptList({}, request), (e) => e instanceof AppException && e.status === 400 && e.message === 'before must be an ISO-8601 time');
        assert.deepEqual(reader.asked, []);
      } else {
        // the store is asked by the text written for the instant; an empty before is no cursor
        const reply = await aq.transcriptList({}, request);
        assert.equal(reply.getStatus(), 200);
        assert.deepEqual(reader.asked, [c.stamp]);
      }
    } finally {
      aq.reset();
    }
  });
}

// the white space around a text - the 24 characters of the number rule and no other - and what it decides: a setting's
// text loses it, and a required text of nothing else is missing, in both packs alike
for (const c of VECTORS.text_cases) {
  test(`text: ${c.name}`, () => {
    const clear = configure({ ...BASE, [aq.PAGE_TITLE]: c.text });
    try {
      assert.equal(clear.settings.pageTitle, c.trimmed);
    } finally {
      clear();
    }
    const event = waitEvent({ summary: c.text });
    if (c.blank) {
      assert.throws(() => aq.validateEvent(event), (e) => e instanceof AppException && e.status === 400 && e.message === 'summary is required');
    } else {
      assert.equal(aq.validateEvent(event).summary, c.text);
    }
  });
}

test('the white space of a number and of a text is the same 24 characters', () => {
  // the white space around a number and the white space a blank text is made of are one set: no character of the basic
  // plane is the one and a character of a name, or the reverse
  const event = waitEvent();
  const blank = (text) => {
    try {
      aq.validateEvent({ ...event, summary: text });
      return false;
    } catch (error) {
      if (!(error instanceof AppException)) throw error;
      return true;
    }
  };
  const units = Array.from({ length: 0x10000 }, (_unused, code) => String.fromCharCode(code));
  const aroundANumber = units.filter((ch) => aq.wholeNumber(`${ch}5${ch}`) === 5);
  assert.deepEqual(units.filter(blank), aroundANumber);
  assert.equal(aroundANumber.length, 24);
});

/** The rows of an exact case as the database gives them - pg reads a BIGINT column as text. */
const exactRows = (c) => c.rows.map((s) => aq.rowFromRecord({
  id: s.id, seq: s.seq, ticket: s.kind === 'advice' ? null : `t-${s.id}`, graph_id: 'order-assistant', correlation_id: `case-${s.id}`,
  turn: 2, kind: s.kind, description: 'Customer-support assistant', summary: 'A refund waits', details: null, message: { kind: s.kind, calls: CALLS },
  link: null, state: s.state, requested_at: new Date('2026-11-19T09:12:05.123Z'), expires_at: null, updated_at: new Date('2026-11-19T09:12:05.123Z'),
  answered_at: null, answered_by: null, decisions: null, outcome: null
}));

/** A page as a query of an exact case names it: every number as text. */
const shownAs = (page) => ({ ids: page.rows.map((r) => String(r.id)), seqs: page.rows.map((r) => String(r.seq)),
  next: page.next === null ? null : String(page.next), more: page.more });
const asked = (query) => ({ ids: query.ids, seqs: query.seqs, next: query.next, more: query.more });

for (const c of VECTORS.exact_cases) {
  test(`exact: ${c.name}`, async () => {
    const rows = exactRows(c);
    const reader = new aq.MemoryReader();
    for (const row of rows) reader.put(row);
    for (const query of c.queries) {
      // a cursor as a request names it: the digits read exactly, as a stream's are
      const paging = 'before' in query;
      const text = paging ? query.before : query.since;
      const cursor = text === null ? null : aq.streamCursor(null, text);
      const page = paging ? aq.pageBefore(rows, cursor, query.limit) : aq.pageSince(rows, cursor, query.limit);
      const read = paging ? await reader.before(cursor, query.limit) : await reader.since(cursor, query.limit);
      assert.deepEqual(shownAs(page), asked(query), JSON.stringify(query));
      assert.deepEqual(read.map((r) => String(r.id)), query.ids, JSON.stringify(query));
    }
    assert.equal(String(await reader.latest()), c.latest);
  });
}

// --- configuration ------------------------------------------------------------------------------

for (const [values, names, given] of [
  [{ [aq.STORE]: 'redis' }, 'question.store must be memory or postgres'],
  [{ [aq.AUTH]: 'basic' }, 'question.auth must be one of none, oauth2'],
  [{ [aq.AUTH]: 'proxy' }, 'question.auth must be one of none, oauth2'],
  [{ [aq.AUTH]: 'oauth2' }, 'set question.auth.oauth2.issuer or question.auth.oauth2.jwks-url'],
  [{ [`${aq.POSTGRES_PREFIX}port`]: 'db' }, 'question.store.postgres.port must be a port number'],
  [{ [aq.POLL]: '0' }, 'question.poll must be a duration'],
  // a switch is true or false: any other value stops the boot instead of being read as on
  [{ [`${aq.POSTGRES_PREFIX}ssl`]: 'off' }, 'question.store.postgres.ssl must be true or false', 'off'],
  [{ [`${aq.POSTGRES_PREFIX}ssl`]: 'no' }, 'question.store.postgres.ssl must be true or false', 'no'],
  [{ [`${aq.POSTGRES_PREFIX}ssl`]: 0 }, 'question.store.postgres.ssl must be true or false', 'the number 0'],
  // a number is ASCII digits: the digits of another script, a sign and a number past 2**53 - 1 are refused
  [{ [`${aq.POSTGRES_PREFIX}port`]: '\u0665\u0664\u0663\u0662' }, 'question.store.postgres.port must be a port number', 'Arabic-Indic digits'],
  [{ [`${aq.POSTGRES_PREFIX}port`]: '+5432' }, 'question.store.postgres.port must be a port number', 'a plus sign'],
  [{ [`${aq.POSTGRES_PREFIX}timeout.ms`]: '\uff15\uff10\uff10' }, 'question.store.postgres.timeout.ms must be a whole number of milliseconds > 0', 'fullwidth digits'],
  [{ [`${aq.POSTGRES_PREFIX}timeout.ms`]: 9007199254740992 }, 'question.store.postgres.timeout.ms must be a whole number of milliseconds > 0', 'one past the largest whole number'],
  // a duration is such a number and, right after it, a unit
  [{ [aq.POLL]: '\u0663s' }, 'question.poll must be a duration', 'an Arabic-Indic digit'],
  [{ [aq.POLL]: '1 s' }, 'question.poll must be a duration', 'a space before the unit'],
  [{ [aq.REPLY_TIMEOUT]: '1.5m' }, 'question.reply.timeout must be a duration', 'a fraction'],
  [{ [aq.REPLY_TIMEOUT]: '9007199254741s' }, 'question.reply.timeout must be a duration', 'a second past the most milliseconds'],
  [{ [aq.POLL]: '9'.repeat(5000) }, 'question.poll must be a duration', 'five thousand digits'],
  // a setting that sets a timer takes no more than a timer holds in both packs: 2147483647 ms
  [{ [aq.POLL]: '2147483648ms' }, 'question.poll must be a duration', 'a millisecond past what a timer holds'],
  [{ [aq.POLL]: '25d' }, 'question.poll must be a duration', '25 days'],
  [{ [aq.REPLY_TIMEOUT]: 2147484 }, 'question.reply.timeout must be a duration', 'a second past what a timer holds'],
  [{ [`${aq.POSTGRES_PREFIX}timeout.ms`]: 2147483648 }, 'question.store.postgres.timeout.ms must be a whole number of milliseconds > 0', 'a millisecond past what a timer holds'],
  // the host's keep-alive interval is how often a quiet stream looks for its device: the key's own message
  [{ 'event.stream.keep.alive': '30d' }, 'event.stream.keep.alive must be a duration such as 30s, 2m or 500ms (seconds, ms, s, m, h, d), or 0 for none', '30 days'],
  [{ 'event.stream.keep.alive': '2147483648ms' }, 'event.stream.keep.alive must be a duration such as 30s, 2m or 500ms (seconds, ms, s, m, h, d), or 0 for none', 'a millisecond past what a timer holds'],
  // a port is 1 to 65535
  [{ [`${aq.POSTGRES_PREFIX}port`]: 65536 }, 'question.store.postgres.port must be a port number', 'one past the highest port'],
  [{ [`${aq.POSTGRES_PREFIX}port`]: '70000' }, 'question.store.postgres.port must be a port number', '70000'],
  [{ [`${aq.POSTGRES_PREFIX}port`]: 0 }, 'question.store.postgres.port must be a port number', 'port 0'],
  // a setting's text is trimmed by the white space of the number rule: any other character is part of it
  [{ [aq.STORE]: '\u0085memory' }, 'question.store must be memory or postgres', 'a next-line character before'],
  [{ [aq.STORE]: 'memory\ufeff' }, 'question.store must be memory or postgres', 'a byte order mark after'],
  [{ [aq.AUTH]: '\u001fnone' }, 'question.auth must be one of none, oauth2', 'a unit separator before']
]) {
  test(`the boot fails by name: ${names}${given ? ` - ${given}` : ''}`, () => {
    for (const [key, value] of Object.entries({ ...BASE, ...values })) appConfig().set(key, value);
    try {
      assert.throws(() => aq.configure(), (e) => e instanceof aq.QuestionError && e.message.includes(names));
    } finally {
      for (const key of Object.keys({ ...BASE, ...values })) appConfig().set(key, undefined);
    }
  });
}

test("the postgres settings follow the audit store's", () => {
  const clear = configure({ ...BASE, [aq.STORE]: 'postgres', [`${aq.POSTGRES_PREFIX}host`]: 'db.internal', [`${aq.POSTGRES_PREFIX}port`]: '6543',
    [`${aq.POSTGRES_PREFIX}database`]: 'agents', [`${aq.POSTGRES_PREFIX}username`]: 'reader', [`${aq.POSTGRES_PREFIX}password`]: 's3',
    [`${aq.POSTGRES_PREFIX}ssl`]: 'false', [`${aq.POSTGRES_PREFIX}timeout.ms`]: 2500, [aq.POLL]: '250ms' });
  try {
    assert.deepEqual(clear.settings.postgres, { host: 'db.internal', port: 6543, database: 'agents', user: 'reader', password: 's3', ssl: false,
      max: 4, connectionTimeoutMillis: 2500, query_timeout: 2500, statement_timeout: 2500 });
    assert.equal(clear.settings.pollMs, 250);
    assert.equal(clear.settings.replyTimeoutMs, 10_000);
    assert.equal(clear.settings.oauth2Scopes, 'openid profile email');
  } finally {
    clear();
  }
});

test('the settings read a number, a duration and a switch by the one rule', () => {
  // the text a ${NAME:default} reference resolves to and the value a YAML file holds are read alike: a switch in any
  // letter case, a whole number or a duration with white space around it
  const clear = configure({ ...BASE, [`${aq.POSTGRES_PREFIX}ssl`]: 'FALSE', [`${aq.POSTGRES_PREFIX}port`]: ' 6543\n',
    [`${aq.POSTGRES_PREFIX}timeout.ms`]: 2500.0, [aq.POLL]: ' 007s ', [aq.REPLY_TIMEOUT]: 3.0 });
  try {
    const s = clear.settings;
    assert.equal(s.postgres.ssl, false);
    assert.equal(s.postgres.port, 6543);
    assert.equal(s.postgres.statement_timeout, 2500);
    assert.equal(s.pollMs, 7000);
    assert.equal(s.replyTimeoutMs, 3000);
    appConfig().set(`${aq.POSTGRES_PREFIX}ssl`, 'True');
    assert.deepEqual(aq.configure().postgres.ssl, { rejectUnauthorized: false });
    appConfig().set(`${aq.POSTGRES_PREFIX}ssl`, '');
    assert.deepEqual(aq.configure().postgres.ssl, { rejectUnauthorized: false }, 'an empty value is the default');
  } finally {
    clear();
  }
});

test('a setting that sets a timer takes the longest wait a timer holds', () => {
  // 2147483647 ms is the longest delay a timer holds, so it is the most such a setting takes in both packs - in any
  // unit - the host's keep-alive among them; and a port is at most 65535
  const clear = configure({ ...BASE, [aq.POLL]: '2147483647ms', [aq.REPLY_TIMEOUT]: '24d', [`${aq.POSTGRES_PREFIX}timeout.ms`]: '2147483647',
    [`${aq.POSTGRES_PREFIX}port`]: 65535, 'event.stream.keep.alive': '2147483s' });
  try {
    const s = clear.settings;
    assert.equal(s.pollMs, 2_147_483_647);
    assert.equal(s.replyTimeoutMs, 2_073_600_000);
    assert.equal(s.postgres.statement_timeout, 2147483647);
    assert.equal(s.postgres.port, 65535);
    appConfig().set(`${aq.POSTGRES_PREFIX}port`, '1');
    assert.equal(aq.configure().postgres.port, 1);
    // a keep-alive that is no duration is the host's to refuse, by the same message, when it starts
    appConfig().set('event.stream.keep.alive', 'soon');
    assert.equal(aq.configure().pollMs, 2_147_483_647);
  } finally {
    clear();
  }
});

test('a quiet stream looks for its device at the keep-alive a timer holds', () => {
  // at the host's keep-alive interval; every 30 seconds when the host sends none, and when the interval is longer
  // than a timer holds - where the timer would fire at once, over and over
  const read = (value) => {
    appConfig().set('event.stream.keep.alive', value);
    return aq.keepAliveMs();
  };
  try {
    assert.deepEqual(['1s', '500ms', '2147483647ms'].map(read), [1000, 500, 2_147_483_647]);
    assert.deepEqual(['2147483648ms', '25d', '30d', '9007199254740s'].map(read), Array(4).fill(30_000));
  } finally {
    appConfig().set('event.stream.keep.alive', undefined);
  }
});

test("a setting's text is trimmed by the white space of the number rule", () => {
  // a setting's text loses the 24 characters around it and no other, so both packs read the same value from one file:
  // a byte order mark, a next-line character or a separator - white space to one runtime's own trim only - is part of it
  const clear = configure({ ...BASE, [aq.STORE]: '\u00a0memory\u3000', [aq.AUTH]: '\u2028none\t', [aq.PAGE_TITLE]: '\u2003Questions\u205f',
    [aq.REPLY_TOKEN]: '\ufefftoken\u0085', [aq.OAUTH2_AUDIENCE]: '\u001caudience\u001f' });
  try {
    const s = clear.settings;
    assert.equal(s.store, 'memory');
    assert.equal(s.auth, 'none');
    assert.equal(s.pageTitle, 'Questions');
    assert.equal(s.replyToken, '\ufefftoken\u0085');
    assert.equal(s.oauth2Audience, '\u001caudience\u001f');
  } finally {
    clear();
  }
});

test("a stream reads the host's keep-alive by the duration rule", () => {
  // the keep-alive is the host's setting, and the host reads it by the rule: a stream looks for its device at the
  // same interval, whatever unit the setting names, and at the default when the value is one the host refuses
  const read = (value) => {
    appConfig().set('event.stream.keep.alive', value);
    return aq.keepAliveMs();
  };
  try {
    assert.deepEqual(['1s', '500ms', ' 2m ', '1h', '1d', 45, '007', '0', 0, '0d'].map(read),
      [1000, 500, 120_000, 3_600_000, 86_400_000, 45_000, 7000, 0, 0, 0]);
    assert.equal(read(undefined), 30_000, 'no value is the default');
    assert.deepEqual(['soon', '\u0663s', '2 m', '30S', '1.5m', '9007199254741s', true].map(read), Array(7).fill(30_000));
  } finally {
    appConfig().set('event.stream.keep.alive', undefined);
  }
});

// --- the intake and the feed ----------------------------------------------------------------------

test('the intake accepts the event and wakes the feed', async () => {
  const clear = configure(BASE);
  const registry = new FunctionRegistry();
  registry.register(aq.INTAKE_ROUTE, aq.intake, { instances: 1 });
  const office = new PostOffice(undefined, {}, registry);
  const queue = aq.wakeups.subscribe();
  aq.feed.start(60_000); // a poll a minute away: only the wake-up can make the feed look
  try {
    put(waitEvent(), 1, 1); // the recorder wrote the row before the channel was told
    const reply = await office.request(aq.INTAKE_ROUTE, waitEvent(), { timeoutMs: 5000 });
    assert.equal(reply.getStatus(), 200, String(reply.body));
    assert.deepEqual(reply.body, { accepted: true, kind: 'approval', graph_id: 'order-assistant', turn: 2 });
    const woken = await aq.Wakeups.next(queue, 2000);
    assert.equal(woken?.id, 1, "the intake's wake-up made the feed look at once");
    assert.equal(aq.feed.cursor, 1);
    const bad = await office.request(aq.INTAKE_ROUTE, { kind: 'notice' }, { timeoutMs: 5000 });
    assert.equal(bad.getStatus(), 400);
    assert.ok(String(bad.body).includes('kind must be one of'));
    const advice = await office.request(aq.INTAKE_ROUTE, adviceEvent(), { timeoutMs: 5000 });
    assert.deepEqual(advice.body, { accepted: true, kind: 'advice', graph_id: 'order-assistant', turn: 2 });
    put(adviceEvent(), 2, 2);
    assert.deepEqual((await aq.feed.pollOnce()).map((r) => r.id), [2]);
    assert.equal((await aq.Wakeups.next(queue, 2000))?.kind, 'advice');
  } finally {
    await aq.feed.stop();
    aq.wakeups.unsubscribe(queue);
    await registry.bus.close();
    clear();
  }
});

// --- the person's side over the host -------------------------------------------------------------

/**
 * The main flow's reply endpoint as the app sees it: scripted by ticket, recording every click, letting a test play
 * the recorder behind it (onPost) before the outcome goes back; and the issuer's JWKS document.
 */
class FakeReply {
  constructor() {
    this.posts = [];
    this.texts = []; // each click as it arrived: a number past a double shows every digit only here
    this.onPost = null;
    this.jwks = { keys: [] };
    this.server = http.createServer((req, res) => {
      const send = (status, payload) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(payload)); };
      if (req.method === 'GET' && req.url === '/jwks') return send(200, this.jwks);
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        const text = Buffer.concat(chunks).toString();
        const body = JSON.parse(text || '{}');
        this.posts.push({ body, authorization: req.headers.authorization ?? null });
        this.texts.push(text);
        if (this.onPost) await this.onPost(body);
        if (body.ticket === 't-expired') return send(410, { type: 'nothing-waiting', run: 'fresh' });
        if (body.ticket === 't-refused') return send(200, { type: 'approval', turn: 2, error: 'not a call waiting for approval', calls: CALLS });
        return send(200, { type: 'answer', turn: 3, run: 'resume', message: 'Your refund has been issued.' });
      });
    });
  }
}

let reply;
let replyUrl;
let hostApi;
let hostServer;
let host;

before(async () => {
  reply = new FakeReply();
  replyUrl = await listen(reply.server);
  // the host serves the extension's rest.yaml entries with the functions the module registered
  appConfig().set('rest.automation', true);
  appConfig().set('yaml.rest.automation', `file:${REST_YAML}`);
  hostApi = new EventApiServer(defaultRegistry);
  hostServer = hostApi.createServer();
  host = await listen(hostServer);
});

after(async () => {
  await close(hostServer);
  await close(reply.server);
});

function sevenRows() {
  const specs = [[1, 3, 'approval', 'answered'], [2, 2, 'advice', null], [3, 5, 'question', 'open'], [4, 4, 'approval', 'expired'],
    [5, 7, 'approval', 'open'], [6, 6, 'advice', null], [7, 1, 'approval', 'answered']];
  for (const [id, seq, kind, state] of specs) {
    const event = kind === 'advice' ? adviceEvent({ correlation_id: `case-${id}` }) : waitEvent({ ticket: `t-${id}`, correlation_id: `case-${id}`, kind });
    put(event, id, seq, { state });
  }
}

test('the replay and the history page the record', async () => {
  const clear = configure(BASE);
  try {
    sevenRows();
    let [status, page] = await getJson(`${host}/questions?since=0`);
    assert.equal(status, 200);
    assert.deepEqual(page.rows.map((r) => r.id), [7, 2, 1, 4, 3, 6, 5]);
    assert.equal(page.next, 7);
    assert.equal(page.more, false);
    assert.deepEqual(page.rows[2].calls, CALLS);
    assert.equal(page.rows[2].ticket, 't-1');
    assert.equal(page.rows[1].state, null);
    [status, page] = await getJson(`${host}/questions?since=5&limit=1`);
    assert.deepEqual(page.rows.map((r) => r.id), [6]);
    assert.equal(page.next, 6);
    assert.equal(page.more, true);
    [status, page] = await getJson(`${host}/questions?before=&limit=3`);
    assert.equal(status, 200);
    assert.deepEqual(page.rows.map((r) => r.id), [5, 6, 3]);
    assert.equal(page.next, 5);
    assert.equal(page.more, true);
    assert.equal(page.before, null);
    [status, page] = await getJson(`${host}/questions?before=5&limit=3`);
    assert.deepEqual(page.rows.map((r) => r.id), [4, 1, 2]);
    assert.equal(page.next, 2);
    assert.equal(page.more, true);
    [status, page] = await getJson(`${host}/questions?before=2&limit=3`);
    assert.deepEqual(page.rows.map((r) => r.id), [7]);
    assert.equal(page.next, 1);
    assert.equal(page.more, false);
    assert.equal((await getJson(`${host}/questions?since=x`))[0], 400);
    assert.equal((await getJson(`${host}/questions?before=x`))[0], 400);
  } finally {
    clear();
  }
});

test('the list reads its numbers by the rule', async () => {
  // since and before are numbers of the record, limit is a whole number: ASCII digits, or the 400 - the same request
  // gets the same answer from both packs
  const clear = configure(BASE);
  try {
    sevenRows();
    const refusal = 'since, before and limit must be whole numbers';
    // another script's three, a sign, a fraction, a space, one past the largest number the record holds
    for (const query of ['since=%D9%A3', 'before=%D9%A3', 'since=%2B3', 'since=3.0', 'since=%203', 'before=3%20', `since=${2n ** 63n}`,
      `before=${2n ** 63n}`, 'limit=%D9%A3', 'limit=%2B3', 'limit=3.0', 'limit=1%200', `limit=${2n ** 53n}`, 'before=&limit=x']) {
      const [status, body] = await getJson(`${host}/questions?${query}`);
      assert.equal(status, 400, query);
      assert.equal(body.message, refusal, query);
    }
    let [status, page] = await getJson(`${host}/questions?since=003&limit=%202%20`);
    assert.equal(status, 200);
    assert.deepEqual(page.rows.map((r) => r.id), [4, 3], 'leading zeros are digits; white space around a limit is ignored');
    assert.equal(page.since, 3);
    [status, page] = await getJson(`${host}/questions?before=${2n ** 63n - 1n}&limit=${2n ** 53n - 1n}`);
    assert.equal(status, 200);
    assert.equal(page.rows.length, 7, 'the largest cursor and the largest limit: every row, a page of the most it takes');
    const reader = aq.reader();
    reader.putConversation(conversation(CONVERSATION_A, '2026-11-19T09:00:00.000Z'), [turn(1)]);
    reader.putConversation(conversation(CONVERSATION_B, '2026-11-19T10:00:00.000Z'), [turn(1)]);
    for (const query of ['limit=%D9%A1', 'limit=%2B1', 'limit=1.0', `limit=${2n ** 53n}`]) {
      const [refused, body] = await getJson(`${host}/transcripts?${query}`);
      assert.equal(refused, 400, query);
      assert.equal(body.message, 'limit must be a whole number', query);
    }
    const [listed, transcripts] = await getJson(`${host}/transcripts?limit=%2001%20`);
    assert.equal(listed, 200);
    assert.deepEqual(transcripts.conversations.map((c) => c.conversation), [CONVERSATION_B]);
  } finally {
    clear();
  }
});

/** JSON as a client that keeps every digit reads it: a whole number a double does not hold exactly is a BigInt. */
const exactJson = (text) => JSON.parse(text, (_key, value, context) => (
  typeof value === 'number' && !Number.isSafeInteger(value) && /^-?\d+$/.test(context.source) ? BigInt(context.source) : value));

test('a row past the whole numbers a double holds is sent with every digit', async () => {
  // the record's id and seq are BIGINT columns: a page, a stream's event and a refusal tell a row by the numbers it
  // has - a double would round them, lose a row whose id rounds to another's and put the page in another order
  const clear = configure(BASE);
  const controller = new AbortController();
  try {
    const c = VECTORS.exact_cases[0];
    for (const row of exactRows(c)) aq.reader().put(row);
    for (const query of c.queries) {
      const named = 'before' in query ? `before=${query.before ?? ''}` : `since=${query.since}`;
      const response = await fetch(`${host}/questions?${named}&limit=${query.limit}`);
      assert.equal(response.status, 200, named);
      assert.deepEqual(shownAs(exactJson(await response.text())), asked(query), named);
    }
    const stream = await fetch(`${host}/questions/events`, { headers: { 'last-event-id': '9223372036854775806' }, signal: controller.signal });
    const first = await frames(stream)();
    assert.equal(first[0], 'event: question');
    const sent = exactJson(first[1].slice('data: '.length));
    assert.deepEqual([String(sent.id), String(sent.seq)], ['9007199254740994', '9223372036854775807']);
    const body = { decisions: [{ id: 'toolu_01A', approved: true }] };
    let response = await postJson(`${host}/questions/9007199254740992/decide`, body);
    assert.equal(response.status, 409);
    assert.equal((await response.json()).message, 'row 9007199254740992 is an advice - nothing to decide');
    response = await postJson(`${host}/questions/9007199254740995/decide`, body);
    assert.equal(response.status, 404);
    assert.equal((await response.json()).message, 'row 9007199254740995 is not in the record');
  } finally {
    controller.abort();
    clear();
  }
});

test('health tells a cursor past the whole numbers a double holds in its digits', async () => {
  // the health reply is rendered by the host, which renders no number past 2**53 - 1: the feed's cursor is a number
  // up to there and its digits, as text, beyond - the same reply from both packs
  const clear = configure(BASE);
  try {
    put(adviceEvent(), 1, 2 ** 53 - 1);
    await aq.feed.pollOnce();
    let info = await aq.questionHealth({ type: 'info' });
    assert.equal(info.feed, 9007199254740991);
    for (const row of exactRows(VECTORS.exact_cases[0])) aq.reader().put(row);
    await aq.feed.pollOnce();
    info = await aq.questionHealth({ type: 'info' });
    assert.equal(info.feed, '9223372036854775807');
    assert.deepEqual(info.rows, { advice: 2, open: 2, answered: 1, expired: 1 });
    assert.equal(JSON.parse(JSON.stringify(info)).feed, '9223372036854775807', "the host's renderer takes the map");
  } finally {
    clear();
  }
});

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

test('the stream replays, then follows the feed with keep-alives', async () => {
  const clear = configure(BASE);
  const controller = new AbortController();
  try {
    put(waitEvent(), 1, 1);
    const response = await fetch(`${host}/questions/events`, { headers: { accept: 'text/event-stream' }, signal: controller.signal });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/event-stream/);
    assert.equal(response.headers.get('cache-control'), 'no-cache');
    assert.equal(response.headers.get('x-accel-buffering'), 'no', "the entry's response header: a reverse proxy must not buffer");
    const next = frames(response);
    // the edge renders the frames: the event name and the row, whose seq is the cursor the UI keeps
    const replayed = await next();
    assert.equal(replayed[0], 'event: question');
    const replayedRow = JSON.parse(replayed[1].slice('data: '.length));
    assert.equal(replayedRow.seq, 1);
    assert.equal(replayedRow.ticket, 't-answer');
    const ping = await next();
    assert.deepEqual(ping, [': ping'], "a keep-alive while nothing changes - the edge's");
    put(adviceEvent(), 2, 2);
    await aq.feed.pollOnce();
    const live = await next();
    assert.equal(live[0], 'event: question');
    const liveRow = JSON.parse(live[1].slice('data: '.length));
    assert.equal(liveRow.seq, 2);
    assert.equal(liveRow.kind, 'advice');
    assert.ok('state' in liveRow && liveRow.state === null, 'a null stays on the wire - the UI reads it');
    controller.abort();
    const resumed = await fetch(`${host}/questions/events`, { headers: { 'last-event-id': '1' }, signal: AbortSignal.timeout(3000) });
    const first = await frames(resumed)();
    assert.equal(JSON.parse(first[1].slice('data: '.length)).seq, 2, 'the reconnect resumes after the cursor the browser kept');
    const bad = await fetch(`${host}/questions/events`, { headers: { 'last-event-id': 'x' } });
    assert.equal(bad.status, 400);
    assert.ok((await bad.json()).message.includes('whole number'));
  } finally {
    controller.abort();
    clear();
  }
});

test('a decision names its row in ASCII digits the record holds', async () => {
  const clear = configure(BASE);
  try {
    put(adviceEvent(), 7, 1);
    put(adviceEvent({ correlation_id: 'case-10' }), 10, 2);
    const body = { decisions: [{ id: 'toolu_01A', approved: true }] };
    const largest = 2n ** 63n - 1n;
    let response = await postJson(`${host}/questions/007/decide`, body);
    assert.equal(response.status, 409, 'leading zeros are digits: row 7, which is an advice');
    assert.equal((await response.json()).message, 'row 7 is an advice - nothing to decide');
    // a sign, an underscore, a space, a newline, a fraction, a radix prefix, another script's seven, one past the
    // largest number the column holds
    for (const rowId of ['%2B7', '-7', '1_0', '%207', '7%0A', '7.0', '0x7', '%D9%A7', String(largest + 1n)]) {
      response = await postJson(`${host}/questions/${rowId}/decide`, body);
      assert.equal(response.status, 400, rowId);
      assert.equal((await response.json()).message, 'the row id must be a whole number', rowId);
    }
    response = await postJson(`${host}/questions/${largest}/decide`, body);
    assert.equal(response.status, 404);
    assert.equal((await response.json()).message, `row ${largest} is not in the record`);
  } finally {
    clear();
  }
});

test('a stream starts at a cursor in ASCII digits the record holds', async () => {
  const clear = configure(BASE);
  const controller = new AbortController();
  try {
    const largest = 2n ** 63n - 1n;
    for (const cursor of ['%2B1', '-1', '1_0', '%201', '1.0', '1e3', '0x10', '%D9%A1', String(largest + 1n)]) {
      const response = await fetch(`${host}/questions/events?since=${cursor}`, { signal: controller.signal });
      assert.equal(response.status, 400, cursor);
      assert.equal((await response.json()).message, 'Last-Event-ID must be a whole number', cursor);
    }
    for (const cursor of ['+1', '-1', '1_0', '1.0', '1e3', '0x10', String(largest + 1n)]) {
      const response = await fetch(`${host}/questions/events`, { headers: { 'last-event-id': cursor }, signal: controller.signal });
      assert.equal(response.status, 400, cursor);
      assert.equal((await response.json()).message, 'Last-Event-ID must be a whole number', cursor);
    }
    const response = await fetch(`${host}/questions/events`, { headers: { 'last-event-id': String(largest) }, signal: controller.signal });
    assert.equal(response.status, 200, 'the largest cursor the record holds opens a stream with nothing to replay');
    assert.match(response.headers.get('content-type'), /text\/event-stream/);
  } finally {
    controller.abort();
    clear();
  }
});

test('the UI configuration names the sign-in', async () => {
  const clear = configure(BASE);
  try {
    assert.deepEqual(await getJson(`${host}/questions/config`), [200, { auth: 'none', title: 'Agent questions' }]);
    for (const [key, value] of Object.entries({ [aq.AUTH]: 'oauth2', [aq.OAUTH2_ISSUER]: ISSUER, [aq.OAUTH2_AUDIENCE]: AUDIENCE,
      [aq.OAUTH2_CLIENT_ID]: 'agent-question-ui', [aq.PAGE_TITLE]: 'Decisions' })) appConfig().set(key, value);
    aq.configure();
    assert.deepEqual(await getJson(`${host}/questions/config`), [200, {
      auth: 'oauth2', title: 'Decisions', oauth2: { issuer: ISSUER, client_id: 'agent-question-ui', scopes: 'openid profile email', audience: AUDIENCE }
    }]);
    for (const key of [aq.OAUTH2_ISSUER, aq.OAUTH2_AUDIENCE, aq.OAUTH2_CLIENT_ID, aq.PAGE_TITLE]) appConfig().set(key, undefined);
  } finally {
    clear();
  }
});

test('a decision is forwarded and the row is re-read as the recorder left it', async () => {
  const clear = configure({ ...BASE, [aq.REPLY_TOKEN]: 'channel-app-bearer' });
  try {
    reply.posts.length = 0;
    const row = put(waitEvent({ ticket: 't-answer', base: replyUrl }), 1, 1);
    const queue = aq.wakeups.subscribe();
    const decisions = [{ id: 'toolu_01A', approved: true, note: 'Carrier confirmed the loss' }];
    // the recorder behind the reply endpoint writes the answer before the outcome goes back
    reply.onPost = async (body) => {
      put(waitEvent({ ticket: body.ticket, base: replyUrl }), 1, 2, { state: 'answered', answered_by: body.decided_by, answered_at: isoUtc(),
        decisions: body.decisions, outcome: { status: 200, body: { type: 'answer' } } });
    };
    let response = await postJson(`${host}/questions/${row.id}/decide`, { decisions, decided_by: 'operator-17' });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    assert.equal(result.row.state, 'answered');
    assert.equal(result.row.answered_by, 'operator-17');
    assert.equal(result.outcome.status, 200);
    assert.equal(result.outcome.body.type, 'answer');
    assert.deepEqual(reply.posts[0].body, { ticket: 't-answer', decisions, decided_by: 'operator-17' });
    assert.equal(reply.posts[0].authorization, 'Bearer channel-app-bearer');
    // the feed was told to look: the change reaches every device
    assert.deepEqual((await aq.feed.pollOnce()).map((r) => r.id), [1]);
    assert.equal(queue.items[0].id, row.id);
    assert.equal(queue.items[0].state, 'answered');
    response = await postJson(`${host}/questions/${row.id}/decide`, { decisions });
    assert.equal(response.status, 409);
    assert.ok((await response.json()).message.includes('operator-17'));
    // a recorder that did not write (or a wait decided elsewhere): the row is reported as it stands
    reply.onPost = null;
    const expired = put(waitEvent({ ticket: 't-expired', base: replyUrl, correlation_id: 'case-2' }), 2, 3);
    response = await postJson(`${host}/questions/${expired.id}/decide`, { decisions });
    let body = await response.json();
    assert.equal(body.row.state, 'open');
    assert.equal(body.outcome.status, 410);
    const refused = put(waitEvent({ ticket: 't-refused', base: replyUrl, correlation_id: 'case-3' }), 3, 4);
    response = await postJson(`${host}/questions/${refused.id}/decide`, { decisions });
    body = await response.json();
    assert.equal(body.row.state, 'open');
    assert.ok(body.outcome.body.error.startsWith('not a call'));
    const silent = put(waitEvent({ ticket: 't-silent', base: 'http://127.0.0.1:9', correlation_id: 'case-4' }), 4, 5);
    appConfig().set(aq.REPLY_TIMEOUT, '2s');
    aq.configure();
    response = await postJson(`${host}/questions/${silent.id}/decide`, { decisions });
    body = await response.json();
    assert.equal(body.row.state, 'open');
    assert.equal(body.outcome.status, 502);
    appConfig().set(aq.REPLY_TIMEOUT, undefined);
    response = await fetch(`${host}/questions/${row.id}/decide`, { method: 'POST', body: 'nope' });
    assert.equal(response.status, 400);
    response = await postJson(`${host}/questions/${row.id}/decide`, { decisions: [] });
    assert.equal(response.status, 400);
    response = await postJson(`${host}/questions/999/decide`, { decisions });
    assert.equal(response.status, 404);
    const advice = put(adviceEvent(), 5, 6);
    response = await postJson(`${host}/questions/${advice.id}/decide`, { decisions });
    assert.equal(response.status, 409);
    response = await fetch(`${host}/questions/${advice.id}/seen`, { method: 'POST' });
    assert.equal(response.status, 404, 'the seen endpoint is gone with the state');
    aq.wakeups.unsubscribe(queue);
  } finally {
    reply.onPost = null;
    clear();
  }
});

test('a whole number past a double in a decision and in a row is sent with every digit', async () => {
  // the click forwards the decisions and answers with the row: a whole number past Number.MAX_SAFE_INTEGER - a BigInt in
  // this pack - goes to the reply endpoint and to the invoker with every digit, where JSON.stringify alone refuses one
  const clear = configure({ ...BASE, [aq.REPLY_TOKEN]: 'channel-app-bearer' });
  try {
    const calls = [{ id: 'toolu_01A', name: 'transfer_units', route: 'demo.units.transfer', wait: true, input: { units: 2n ** 60n + 1n } }];
    const row = put(waitEvent({ ticket: 't-answer', base: replyUrl, calls }), 1, 1);
    const request = new AsyncHttpRequest().setMethod('POST').setUrl(`/questions/${row.id}/decide`).setPathParameter('id', String(row.id))
      .setBody({ decisions: [{ id: 'toolu_01A', answer: 9007199254740993n }] });
    const answered = await aq.questionDecide({}, request.toMap());
    assert.equal(answered.getStatus(), 200);
    assert.ok(reply.texts.at(-1).includes('"answer":9007199254740993'), reply.texts.at(-1));
    assert.ok(answered.body.includes('"units":1152921504606846977'), answered.body);
  } finally {
    clear();
  }
});

test('the transcripts are browsed from the audit store', async () => {
  const clear = configure(BASE);
  try {
    const reader = aq.reader();
    reader.putConversation(conversation(CONVERSATION_A, '2026-11-19T09:00:00.000Z'), [turn(1, 'tool_use'), turn(2)]);
    reader.putConversation(conversation(CONVERSATION_B, '2026-11-19T10:00:00.000Z', { correlationId: 'release-42', graphId: 'plan-assistant', status: 'open' }), [turn(1, 'tool_use')]);
    reader.putConversation(conversation(CONVERSATION_C, '2026-11-19T11:00:00.000Z'), [turn(1)]);
    let [status, page] = await getJson(`${host}/transcripts`);
    assert.equal(status, 200);
    assert.deepEqual(page.conversations.map((c) => c.conversation), [CONVERSATION_C, CONVERSATION_B, CONVERSATION_A]);
    assert.equal(page.next, '2026-11-19T09:00:00.000Z');
    assert.equal(page.more, false);
    assert.ok(!('system' in page.conversations[0]) && !('tools' in page.conversations[0]), 'the list is light');
    [status, page] = await getJson(`${host}/transcripts?before=2026-11-19T11:00:00Z&limit=1`);
    assert.deepEqual(page.conversations.map((c) => c.conversation), [CONVERSATION_B]);
    assert.equal(page.next, '2026-11-19T10:00:00.000Z');
    assert.equal(page.more, true);
    [status, page] = await getJson(`${host}/transcripts?correlation_id=order-1002-case`);
    assert.deepEqual(page.conversations.map((c) => c.conversation), [CONVERSATION_C, CONVERSATION_A]);
    [status, page] = await getJson(`${host}/transcripts?graph_id=plan-assistant`);
    assert.deepEqual(page.conversations.map((c) => c.conversation), [CONVERSATION_B]);
    const [one, found] = await getJson(`${host}/transcripts/${CONVERSATION_A}`);
    assert.equal(one, 200);
    assert.equal(found.conversation.system, 'You are a careful assistant.');
    assert.deepEqual(found.turns.map((t) => t.turn), [1, 2]);
    assert.equal(found.turns[0].calls[0].name, 'issue_refund');
    assert.equal((await getJson(`${host}/transcripts/${'f'.repeat(32)}`))[0], 404);
    assert.equal((await getJson(`${host}/transcripts/not-a-conversation`))[0], 400);
    assert.equal((await getJson(`${host}/transcripts?before=yesterday`))[0], 400);
    // before is a time by the one reader of both packs: at an offset it is the same instant - the plus sign of an
    // offset is %2B in a URL, where a bare + is a space - and a time without an offset is none
    const [atAnOffsetStatus, atAnOffset] = await getJson(`${host}/transcripts?before=2026-11-19T12:00:00%2B01:00&limit=1`);
    assert.equal(atAnOffsetStatus, 200);
    assert.deepEqual(atAnOffset.conversations.map((c) => c.conversation), [CONVERSATION_B]);
    for (const text of ['2026-11-19T12:00:00+01:00', '2026-11-19T11:00:00', '2026-11-19T11:00:00z', '2026-11-19%2011:00:00Z',
      '2026-11-19T11Z', '20261119T110000Z']) {
      const [refusedStatus, refused] = await getJson(`${host}/transcripts?before=${text}`);
      assert.equal(refusedStatus, 400, text);
      assert.equal(refused.message, 'before must be an ISO-8601 time', text);
    }
    assert.equal((await getJson(`${host}/transcripts?limit=x`))[0], 400);
  } finally {
    clear();
  }
});

test('the oauth2 mode guards every read and the click', async () => {
  const jose = await import('jose');
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  reply.jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' }] };
  const clear = configure({ ...BASE, [aq.AUTH]: 'oauth2', [aq.OAUTH2_ISSUER]: ISSUER, [aq.OAUTH2_AUDIENCE]: AUDIENCE,
    [aq.OAUTH2_JWKS_URL]: `${replyUrl}/jwks`, [aq.OAUTH2_CLIENT_ID]: 'agent-question-ui' });
  try {
    reply.posts.length = 0;
    const token = await new jose.SignJWT({ sub: 'u-17', preferred_username: 'operator-17' })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer(ISSUER).setAudience(AUDIENCE).setIssuedAt().setExpirationTime('5m').sign(privateKey);
    const row = put(waitEvent({ base: replyUrl }), 1, 1);
    const decisions = [{ id: 'toolu_01A', approved: false }];
    for (const path of ['/questions?since=0', '/questions/events', '/transcripts', `/transcripts/${CONVERSATION_A}`]) {
      const response = await fetch(`${host}${path}`);
      assert.equal(response.status, 401, path);
    }
    let [status, config] = await getJson(`${host}/questions/config`);
    assert.equal(status, 200);
    assert.equal(config.oauth2.client_id, 'agent-question-ui');
    let response = await postJson(`${host}/questions/${row.id}/decide`, { decisions });
    assert.equal(response.status, 401);
    const bearer = { authorization: `Bearer ${token}` };
    [status, config] = await getJson(`${host}/questions?since=0`, bearer);
    assert.equal(status, 200);
    assert.deepEqual(config.rows.map((r) => r.id), [1]);
    // the token loses the white space of the number rule around it and no other: a next-line character is part of it
    // in both packs, where the other runtime's own trim took it off and let the token pass
    assert.equal((await getJson(`${host}/questions?since=0`, { authorization: `Bearer ${token}\u00a0` }))[0], 200);
    assert.equal((await getJson(`${host}/questions?since=0`, { authorization: `Bearer ${token}\u0085` }))[0], 401);
    assert.equal((await getJson(`${host}/transcripts`, bearer))[0], 200);
    response = await postJson(`${host}/questions/${row.id}/decide`, { decisions, decided_by: 'spoof' }, bearer);
    assert.equal(response.status, 200);
    assert.equal(reply.posts[0].body.decided_by, 'operator-17', "the token's name, never the body's");
  } finally {
    clear();
  }
});

// --- the PostgreSQL reader on a recording fake of the pool -------------------------------------------

const record = (overrides = {}) => {
  const now = new Date('2026-11-19T09:12:05.123Z');
  return {
    id: '7', seq: '12', ticket: 't-answer', graph_id: 'order-assistant', correlation_id: 'order-1002-case', turn: 2, kind: 'approval',
    description: 'Customer-support assistant', summary: 'A refund waits', details: null, message: { kind: 'approval', calls: CALLS },
    link: 'https://ask.example.test/ask/t-answer', state: 'open', requested_at: now, expires_at: new Date(now.getTime() + 2 * 86_400_000),
    updated_at: now, answered_at: null, answered_by: null, decisions: null, outcome: null, ...overrides
  };
};

const conversationRecord = (light = true) => {
  const started = new Date('2026-11-19T09:00:00.000Z');
  const values = { conversation: CONVERSATION_A, correlation_id: 'order-1002-case', graph_id: 'order-assistant', node: 'assist',
    model: 'claude-haiku-4-5', status: 'done', turns: 2, started_at: started, updated_at: started, ended_at: started,
    expires_at: new Date(started.getTime() + 365 * 86_400_000), input_tokens: '120', output_tokens: '40', cache_creation_input_tokens: '0',
    cache_read_input_tokens: '0' };
  return light ? values : { ...values, system: 'You are a careful assistant.', tools: [{ name: 'issue_refund' }] };
};

const turnRecord = () => ({
  turn: 1, trace_id: 'trace-1', trace_path: 'POST /api/graph/order-assistant', correlation_id: 'order-1002-case',
  started_at: new Date('2026-11-19T09:00:00.000Z'), ended_at: new Date('2026-11-19T09:00:01.000Z'), stop_reason: 'tool_use', status: 'tool_use',
  request_id: 'req-1', input_tokens: 60, output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 0,
  request: [{ role: 'user', content: 'refund?' }], response: [{ type: 'tool_use', id: 'toolu_01A', name: 'issue_refund', input: {} }],
  calls: '[{"id":"toolu_01A","name":"issue_refund","input":{}}]'
});

class FakePool {
  constructor(rows = []) {
    this.rows = rows;
    this.queue = []; // answers for the next queries, when a test scripts them
    this.log = [];
    this.connected = false;
    this.ended = false;
  }

  async connect() {
    this.connected = true;
    return { release: () => {} };
  }

  async query(sql, params) {
    this.log.push([sql, params]);
    return { rows: this.queue.length > 0 ? this.queue.shift() : this.rows };
  }

  async end() {
    this.ended = true;
  }
}

test('the postgres reader runs the statements and maps the records', async () => {
  const pool = new FakePool([record()]);
  const reader = new aq.PostgresReader(pool);
  await reader.open();
  assert.ok(pool.connected);
  const row = await reader.get(7);
  assert.deepEqual(pool.log.at(-1), [aq.SQL_GET, [7]]);
  assert.equal(row.id, 7);
  assert.equal(row.seq, 12);
  assert.equal(row.requested_at, '2026-11-19T09:12:05.123Z');
  assert.equal(row.expires_at, '2026-11-21T09:12:05.123Z');
  assert.deepEqual(aq.publicRow(row).calls, CALLS);
  await reader.since(3, 50);
  assert.deepEqual(pool.log.at(-1), [aq.SQL_SINCE, [3, 50]]);
  await reader.before(null, 20);
  assert.deepEqual(pool.log.at(-1), [aq.SQL_BEFORE, [null, 20]]);
  await reader.before(9, 20);
  assert.deepEqual(pool.log.at(-1), [aq.SQL_BEFORE, [9, 20]]);
  pool.queue = [[{ latest: '42' }]];
  assert.equal(await reader.latest(), 42);
  assert.deepEqual(pool.log.at(-1), [aq.SQL_LATEST, []]);
  pool.queue = [[]];
  assert.equal(await reader.latest(), 0);
  pool.queue = [[{ label: 'open', count: '3' }, { label: 'advice', count: '1' }]];
  assert.deepEqual(await reader.counts(), { open: 3, advice: 1 });
  pool.queue = [[conversationRecord()]];
  const shown = await reader.conversations('2026-11-19T12:00:00.000Z', 20, 'order-1002-case', null);
  assert.deepEqual(pool.log.at(-1), [aq.SQL_CONVERSATIONS, ['2026-11-19T12:00:00.000Z', 'order-1002-case', null, 20]]);
  assert.equal(shown[0].conversation, CONVERSATION_A);
  assert.equal(shown[0].started_at, '2026-11-19T09:00:00.000Z');
  assert.equal(shown[0].turns, 2);
  assert.equal(shown[0].input_tokens, 120);
  assert.ok(!('system' in shown[0]));
  pool.queue = [[conversationRecord(false)], [turnRecord()]];
  const one = await reader.conversation(CONVERSATION_A);
  assert.deepEqual(pool.log.slice(-2).map((entry) => entry[0]), [aq.SQL_CONVERSATION, aq.SQL_TURNS]);
  assert.equal(one.conversation.system, 'You are a careful assistant.');
  assert.deepEqual(one.conversation.tools, [{ name: 'issue_refund' }]);
  assert.equal(one.turns[0].turn, 1);
  assert.equal(one.turns[0].status, 'tool_use');
  assert.deepEqual(one.turns[0].calls, [{ id: 'toolu_01A', name: 'issue_refund', input: {} }], 'json text is parsed');
  assert.equal(one.turns[0].ended_at, '2026-11-19T09:00:01.000Z');
  pool.queue = [[]];
  assert.equal(await reader.conversation(CONVERSATION_B), null);
  await reader.close();
  assert.ok(pool.ended);
});

test("a record's JSON may arrive as text and an advice has no state", () => {
  const row = aq.rowFromRecord(record({ message: '{"kind":"advice"}', decisions: '[]', outcome: '{"status":410}', kind: 'advice', ticket: null, link: null, turn: null, expires_at: null, state: null }));
  assert.deepEqual(row.message, { kind: 'advice' });
  assert.deepEqual(row.decisions, []);
  assert.deepEqual(row.outcome, { status: 410 });
  assert.equal(row.turn, null);
  assert.equal(row.expires_at, null);
  assert.equal(row.state, null);
  assert.equal(row.id, 7);
  assert.equal(aq.failure(new RangeError('quotes a row')), 'RangeError');
});

test('a configured driver that is not installed stops the boot by name', async () => {
  const clear = configure({ ...BASE, [aq.STORE]: 'postgres' });
  try {
    await assert.rejects(aq.postgresReader(clear.settings, async () => { throw Object.assign(new Error('nope'), { code: 'ERR_MODULE_NOT_FOUND' }); }),
      (e) => e instanceof aq.QuestionError && e.message === aq.MISSING_POSTGRES);
    const built = [];
    const fakePg = { Pool: class { constructor(options) { built.push(options); } on() {} } };
    const reader = await aq.postgresReader(clear.settings, async () => fakePg);
    assert.equal(reader.name, 'postgres');
    assert.equal(built[0].database, 'mercury');
  } finally {
    clear();
  }
});

test('a stopping application ends its streams', async () => {
  // a device's stream otherwise keeps the server from closing past SIGTERM (found by the UI drive of 2026-11-20): the
  // shutdown hook ends every stream, a stream opened while stopping ends at once, and the device reconnects
  const clear = configure(BASE);
  try {
    const controller = new AbortController();
    const response = await fetch(`${host}/questions/events`, { signal: controller.signal });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(aq.wakeups.connected, 1);
    await aq.closeStreams();
    let done = false;
    const deadline = setTimeout(() => controller.abort(), 5000);
    while (!done) ({ done } = await reader.read());
    clearTimeout(deadline);
    assert.ok(!controller.signal.aborted, 'the stream ended on its own');
    const late = await fetch(`${host}/questions/events`);
    const text = await late.text(); // ends at once
    assert.ok(!text.includes('event: question'));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(aq.wakeups.connected, 0);
  } finally {
    clear();
  }
});

// --- the platform hooks and the boot -------------------------------------------------------------------

test('attach registers the boot, the stream closer on shutdown and the cleanup, and the platform runs them in that order', async () => {
  const calls = [];
  const target = {
    onStartup: (cb) => calls.push(['startup', cb]), onShutdown: (cb) => calls.push(['shutdown', cb]),
    onCleanup: (cb) => calls.push(['cleanup', cb]), registry: new FunctionRegistry()
  };
  aq.attach(target);
  assert.deepEqual(calls.map(([phase]) => phase), ['startup', 'shutdown', 'cleanup']);
  // the person's side's functions and their authentication function are registered on the platform's registry,
  // where the rest.yaml entries find them
  for (const [route, , options] of aq.REST_FUNCTIONS) {
    const service = target.registry.get(route);
    assert.ok(service?.isPrivate, route);
    assert.equal(service.interceptor, Boolean(options.interceptor), route);
  }
  const rest = hostApi.rest;
  assert.ok(rest);
  const expected = {
    'GET /questions/config': 'question.config', 'GET /questions': 'question.list', 'GET /questions/events': 'question.events',
    'POST /questions/7/decide': 'question.decide', 'GET /transcripts': 'transcript.list', [`GET /transcripts/${CONVERSATION_A}`]: 'transcript.show'
  };
  for (const [key, service] of Object.entries(expected)) {
    const [method, path] = key.split(' ');
    const assigned = rest.table.find(method, path);
    assert.equal(assigned?.info.service, service, key);
    assert.equal(assigned?.info.authentication === 'question.identity', service !== 'question.config', key);
  }
  const events = rest.table.find('GET', '/questions/events');
  assert.ok(events?.info.stream && events.info.headers, 'a streaming entry with its response header block');
  assert.deepEqual(rest.table.find('POST', '/questions/7/decide')?.pathParams, { id: '7' });
  assert.equal(rest.table.find('POST', '/questions/7/seen'), undefined, 'the seen endpoint is gone with the state');
  assert.equal(calls[1][1], aq.closeStreams);
  // the platform's shutdown: the shutdown callbacks first (the streams end), then the cleanup, last registered first
  const order = [];
  const fresh = new Platform(new FunctionRegistry());
  fresh.onCleanup(async () => { order.push('cleanup-1'); });
  fresh.onShutdown(async () => { order.push('shutdown'); });
  fresh.onCleanup(async () => { order.push('cleanup-2'); });
  await fresh.shutdown();
  assert.deepEqual(order, ['shutdown', 'cleanup-2', 'cleanup-1']);
});

test('the platform hooks register the entries\' functions and run the boot, and the host serves the committed UI bundle at the root', async () => {
  // the React UI is built in extensions/agent-question-ui and its bundle committed in resources/public next to the
  // application file; the host's static content service serves it at the root - the app generates no page
  const clear = configure({ ...BASE, 'static.html.folder': `file:${PUBLIC}` });
  const fresh = new Platform(new FunctionRegistry());
  aq.attach(fresh);
  let server;
  try {
    server = await fresh.run({ port: 0 });
    assert.equal(aq.reader().name, 'memory');
    assert.ok(aq.feedRunning(), 'the boot started the feed');
    assert.equal(aq.feed.cursor, 0);
    const base = `http://127.0.0.1:${server.address().port}`;
    for (const [path, expected] of [['/', 200], ['/favicon.svg', 200], ['/questions/config', 200], ['/questions?since=0', 200], ['/transcripts', 200],
      [`/transcripts/${CONVERSATION_A}`, 404], ['/transcripts/nope', 400], ['/questions/app', 404], ['/nothing', 404]]) {
      const response = await fetch(`${base}${path}`);
      assert.equal(response.status, expected, path);
    }
    // the engines' actuator endpoints stay at their paths beside the bundle - Kubernetes probes and operations depend on them
    for (const path of ['/info', '/info/routes', '/health', '/env']) {
      const response = await fetch(`${base}${path}`);
      assert.equal(response.status, 200, path);
      assert.ok(response.headers.get('content-type').startsWith('application/json'), path);
      await response.json();
    }
    const probe = await fetch(`${base}/livenessprobe`);
    assert.equal(probe.status, 200);
    assert.equal(await probe.text(), 'OK');
    const home = await fetch(`${base}/`);
    assert.ok(home.headers.get('content-type').startsWith('text/html'), home.headers.get('content-type'));
    const index = await home.text();
    assert.ok(index.includes('<div id="root">') && index.includes('href="/favicon.svg"'), 'the bundle\'s index.html');
    const scripts = [...index.matchAll(/src="(\/assets\/[^"]+\.js)"/g)].map((m) => m[1]);
    const styles = [...index.matchAll(/href="(\/assets\/[^"]+\.css)"/g)].map((m) => m[1]);
    assert.equal(scripts.length, 1); assert.equal(styles.length, 1);
    assert.ok((await fetch(`${base}${scripts[0]}`)).headers.get('content-type').startsWith('text/javascript'));
    assert.ok((await fetch(`${base}${styles[0]}`)).headers.get('content-type').startsWith('text/css'));
    const info = await aq.questionHealth({ type: 'info' });
    assert.equal(info.service, 'agent.question.inbox');
    assert.equal(info.store, 'memory');
    assert.equal(info.feed, 0);
    assert.deepEqual(info.rows, {});
    assert.equal(await aq.questionHealth({}), 'agent.question.inbox is running fine');
  } finally {
    if (server) await close(server);
    await fresh.shutdown();
    assert.equal(aq.feedRunning(), false, 'the cleanup stops the feed');
    clear();
  }
});

test('the UI bundle carries the license notices of the packages compiled into it', () => {
  // the UI's build writes them beside the chunk (build.license in extensions/agent-question-ui/vite.config.ts); the
  // bundle has no source map, so it is held to every package the UI declares as a dependency
  const notices = readFileSync(`${PUBLIC}/assets/THIRD-PARTY-LICENSES.md`, 'utf8');
  const entries = notices.split('\n').filter((line) => line.startsWith('## '));
  const ui = JSON.parse(readFileSync(new URL('../extensions/agent-question-ui/package.json', import.meta.url), 'utf8'));
  const packages = Object.keys(ui.dependencies);
  assert.ok(packages.includes('react'), 'the UI declares its dependencies');
  for (const name of packages) {
    assert.ok(entries.some((entry) => entry.startsWith(`## ${name} - `)),
      `no notice for ${name} among ${entries.length} entries - npm run release in extensions/agent-question-ui`);
  }
});

// --- a live PostgreSQL -----------------------------------------------------------------------------------

const LIVE = process.env.AGENT_QUESTION_TEST_URL;
test('the reader finds the rows on a live postgres', { skip: !LIVE && 'set AGENT_QUESTION_TEST_URL, e.g. postgres://mercury:${POSTGRES_PASSWORD}@127.0.0.1:5432/mercury?sslmode=disable' }, async () => {
  const pg = await import('pg');
  const Pool = pg.Pool ?? pg.default?.Pool;
  const pool = new Pool({ connectionString: LIVE, max: 2 });
  const reader = new aq.PostgresReader(pool);
  await reader.open();
  try {
    await pool.query(readFileSync(RECORD_SCHEMA, 'utf8'));
    await pool.query(readFileSync(TRANSCRIPT_SCHEMA, 'utf8'));
    const cid = `live-${Date.now()}`;
    const event = waitEvent({ ticket: `${cid}-1`, correlation_id: cid });
    const inserted = await pool.query(
      "INSERT INTO question (seq, ticket, graph_id, correlation_id, turn, kind, description, summary, message, link, state, requested_at, expires_at, updated_at) "
      + "VALUES (nextval('question_seq'), $1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, 'open', $10::timestamptz, $11::timestamptz, $12::timestamptz) RETURNING id, seq",
      [event.ticket, event.graph_id, cid, 2, 'approval', event.description, event.summary, JSON.stringify(event), event.link, event.requested_at, event.expires_at, isoUtc()]);
    const conv = Date.now().toString(16).padStart(32, '0').slice(-32);
    await pool.query(
      'INSERT INTO transcript (conversation, correlation_id, graph_id, node, model, status, turns, started_at, updated_at, ended_at, expires_at, system, tools) '
      + "VALUES ($1, $2, $3, $4, $5, 'done', 1, $6::timestamptz, $6::timestamptz, $6::timestamptz, $6::timestamptz, $7, $8::jsonb) ON CONFLICT DO NOTHING",
      [conv, cid, 'order-assistant', 'assist', 'claude-haiku-4-5', isoUtc(), 'sys', '[]']);
    await pool.query(
      'INSERT INTO transcript_turn (conversation, turn, trace_id, trace_path, correlation_id, started_at, ended_at, stop_reason, status, request_id, '
      + "input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens, request, response, calls) VALUES ($1, 1, $2, $3, $4, $5::timestamptz, "
      + "$5::timestamptz, 'end_turn', 'done', $6, 1, 1, 0, 0, $7::jsonb, $8::jsonb, NULL) ON CONFLICT DO NOTHING",
      [conv, 'trace-live', 'POST /api/graph/order-assistant', cid, isoUtc(), 'req-live', '[{"role":"user","content":"hi"}]', '[{"type":"text","text":"hello"}]']);
    const rowId = Number(inserted.rows[0].id);
    const seq = Number(inserted.rows[0].seq);
    const found = await reader.get(rowId);
    assert.equal(found.ticket, `${cid}-1`);
    assert.equal(found.state, 'open');
    assert.ok((await reader.since(seq - 1, 10)).some((r) => r.id === rowId));
    assert.ok((await reader.before(null, 5))[0].seq >= seq);
    assert.ok(await reader.latest() >= seq);
    assert.ok(((await reader.counts()).open ?? 0) >= 1);
    assert.deepEqual((await reader.conversations(null, 10, cid, null)).map((c) => c.conversation), [conv]);
    const one = await reader.conversation(conv);
    assert.equal(one.conversation.system, 'sys');
    assert.equal(one.turns[0].turn, 1);
  } finally {
    await reader.close();
  }
});
