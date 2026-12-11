/**
 * Ask a person - the main flow (extensions/ask-person/ask-person.mjs).
 *
 * The shared contract file test/vectors/ask-person-vectors.json (byte-identical in mercury-python) pins the pure
 * half: the ticket issued, verified, tampered, expired and rotated, and the payloads a key holder signed that are not
 * the canonical one; the message validated in its fixed order and the event built; the re-advice and the resume
 * requests; the outcomes; the row a message becomes in the question record, the state an answer leaves and the
 * record's transitions on the reference store; a number, a duration and a switch read by the one rule of both packs;
 * a time read by their one reader, the white space around a text, and whole numbers past the ones a double holds
 * written to the record with every digit.
 * The tests after the vector
 * runs drive the function on the bus with channels that take, refuse and miss the event - the record written before
 * they are told - and the reply page and endpoint over the host against a fake engine: the page's shell and the wait
 * read without resuming, the decisions forwarded with who decided prefixed to each note and the answer recorded, an
 * expired ticket refused before the engine is called, the two auth modes (none, a signed access token against a JWKS
 * the fake serves) with the page's sign-in configuration and a channel app's bearer, the PostgreSQL store's statements
 * on a recording fake of the pool, the host hook that mounts the routes before the catch-all, the boot that fails by
 * name, the health route and the inspect command.
 */
import assert from 'node:assert/strict';
import { createHash, createHmac, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  AppException, appConfig, AsyncHttpRequest, defaultRegistry, EventApiServer, FunctionRegistry, isoUtc, Platform, PostOffice
} from 'mercury-composable';
import * as ask from '../extensions/ask-person/ask-person.mjs';

const VECTORS_FILE = new URL('./vectors/ask-person-vectors.json', import.meta.url);
// the reply page and endpoint are rest.yaml entries: the host reads the extension's file (RFC-0018)
const REST_YAML = fileURLToPath(new URL('../extensions/ask-person/resources/rest.yaml', import.meta.url));
// the Python twin runs the same file: change it in both packs or in neither
const VECTORS_SHA256 = '78ac0589713e1d1f114a5623b2fec41e201c0513efdda4c7ac8b14e1e29c34a7';
const VECTORS = JSON.parse(readFileSync(VECTORS_FILE, 'utf8'));

const KEY = 'test-key-current';
const PREVIOUS = 'test-key-previous';
const REPLY_URL = 'https://ask.example.test';
const APP_TOKEN = 'channel-app-bearer';
const ISSUER = 'https://issuer.example.test';
const AUDIENCE = 'ask-person';
const CALLS = [
  { id: 'toolu_01A', name: 'issue_refund', route: 'demo.refund.issue', wait: true,
    input: { order_id: 'ORD-1002', amount: 174.0, reason: 'Shipment lost in transit' } },
  { id: 'toolu_02B', name: 'ask_owner', ask: true, wait: true,
    input: { question: 'Refund in full or offer a replacement?', options: ['refund', 'replacement'] } },
  { id: 'toolu_03C', name: 'order_lookup', route: 'demo.order.lookup', wait: false, input: { order_id: 'ORD-1002' } }
];
const BASE = { [ask.TICKET_KEY]: KEY, [ask.PREVIOUS_KEY]: PREVIOUS, [ask.REPLY_URL]: REPLY_URL, [ask.CHANNELS]: [],
  [ask.CHANNEL_ENDPOINTS]: [], [ask.GRAPHS]: [], [ask.REPLY_AUTH]: 'none', [ask.APP_TOKEN]: '', [ask.AUDIT]: 'memory' };

/** The recorder on the default registry with a fresh memory store, as the boot registers it; the store is returned. */
function recorder() {
  ask.resetStore();
  if (!defaultRegistry.exists(ask.AUDIT_ROUTE)) {
    defaultRegistry.register(ask.AUDIT_ROUTE, ask.questionAudit, { instances: 2, isPrivate: true });
  }
  return ask.questionStore();
}

const approvalMessage = (overrides = {}) => ({
  kind: 'approval', graph_id: 'order-assistant', description: 'Customer-support assistant: a refund waits for a supervisor',
  correlation_id: 'order-1002-case', turn: 2, node: 'assist', summary: 'issue_refund for ORD-1002, 174.00 USD',
  calls: CALLS, ttl: '2d', ...overrides
});

/** Set keys on the shared configuration, reload the settings, and give back a function that clears them. */
function configure(values) {
  for (const [key, value] of Object.entries(values)) appConfig().set(key, value);
  const settings = ask.configure();
  return Object.assign(() => {
    for (const key of Object.keys(values)) appConfig().set(key, undefined);
  }, { settings });
}

const ticketFor = ({ graph = 'order-assistant', cid = 'order-1002-case', turn = 2, kind = 'approval', expiresIn = 3600, key = KEY } = {}) =>
  ask.issueTicket({ g: graph, c: cid, t: turn, k: kind, e: Math.floor(Date.now() / 1000) + expiresIn }, Buffer.from(key));

const listen = (server) => new Promise((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen(`http://127.0.0.1:${server.address().port}`)));
const close = (server) => new Promise((resolveClose) => server.close(() => resolveClose()));
const readText = (req) => new Promise((resolveBody) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => resolveBody(Buffer.concat(chunks).toString()));
});

/** What stands at a place of a value: the keys and the indexes that lead to it. */
const at = (value, place) => place.reduce((inner, step) => inner[step], value);

/**
 * A copy of an exact case's value with each whole number at the place the case names - a BigInt, as the wire codec
 * hands a number past Number.MAX_SAFE_INTEGER to a function; the vector file gives the digits as text, since a JSON
 * number that large is not exact in every reader.
 */
function placed(value, numbers) {
  const copy = structuredClone(value);
  for (const number of numbers) at(copy, number.place.slice(0, -1))[number.place.at(-1)] = BigInt(number.digits);
  return copy;
}

// --- the shared vectors -------------------------------------------------------------------------

test('the vector file is the one the Python twin runs', () => {
  assert.equal(createHash('sha256').update(readFileSync(VECTORS_FILE)).digest('hex'), VECTORS_SHA256);
  assert.equal(VECTORS.contract, 'ask-person');
  assert.equal(VECTORS.version, 6);
  for (const section of ['ticket_cases', 'verify_cases', 'message_cases', 'readvice_cases', 'reply_cases', 'outcome_cases',
    'record_cases', 'answer_cases', 'transition_cases', 'number_cases', 'switch_cases', 'time_cases', 'text_cases', 'exact_cases']) {
    assert.ok(VECTORS[section].length > 0, section);
  }
});

for (const c of VECTORS.ticket_cases) {
  test(`ticket: ${c.name}`, () => assert.equal(ask.issueTicket(c.payload, Buffer.from(c.key)), c.ticket));
}

for (const c of VECTORS.verify_cases) {
  test(`verify: ${c.name}`, () => {
    const keys = c.keys.map((k) => Buffer.from(k));
    if (c.payload) {
      assert.deepEqual(ask.verifyTicket(c.ticket, keys, c.now), c.payload);
    } else {
      assert.throws(() => ask.verifyTicket(c.ticket, keys, c.now), (e) => e instanceof ask.TicketError && e.status === c.status && e.message === c.message);
    }
  });
}

for (const c of VECTORS.message_cases) {
  test(`message: ${c.name}`, () => {
    if (c.event) {
      assert.deepEqual(ask.buildEvent(ask.validateMessage(c.message), Buffer.from(c.key), c.reply_url), c.event);
    } else {
      assert.throws(() => ask.validateMessage(c.message), (e) => e instanceof AppException && e.status === c.status && e.message === c.error);
    }
  });
}

for (const c of VECTORS.readvice_cases) {
  test(`re-advice: ${c.name}`, () => {
    if (c.request) {
      assert.deepEqual(ask.readviceRequest(c.payload, c.graphs, c.headers), c.request);
    } else {
      assert.throws(() => ask.readviceRequest(c.payload, c.graphs, c.headers), (e) => e instanceof ask.ReplyError && e.status === c.status && e.message === c.error);
    }
  });
}

for (const c of VECTORS.reply_cases) {
  test(`reply: ${c.name}`, () => {
    if (c.request) {
      assert.deepEqual(ask.buildResume(c.payload, c.decisions, c.who, c.at, c.graphs, c.headers), c.request);
    } else {
      assert.throws(() => ask.buildResume(c.payload, c.decisions, c.who, c.at, c.graphs, c.headers), (e) => e instanceof ask.ReplyError && e.status === c.status && e.message === c.error);
    }
  });
}

for (const c of VECTORS.outcome_cases) {
  test(`outcome: ${c.name}`, () => assert.deepEqual(ask.mapOutcome(c.engine.status, c.engine.body, c.engine.error), [c.status, c.body]));
}

for (const c of VECTORS.record_cases) {
  test(`record: ${c.name}`, () => {
    assert.deepEqual(ask.waitKey(c.event), c.key);
    assert.deepEqual(ask.rowFields(c.event, c.now), c.row);
  });
}

for (const c of VECTORS.answer_cases) {
  test(`answer: ${c.name}`, () => assert.equal(ask.answerState(c.status, c.body), c.state));
}

const pick = (row, names) => Object.fromEntries(names.map((name) => [name, row[name]]));

for (const c of VECTORS.transition_cases) {
  test(`transitions: ${c.name}`, async () => {
    const store = new ask.MemoryQuestionStore();
    const results = [];
    for (const step of c.steps) {
      if (step.op === 'record') {
        results.push(pick(await store.record(step.event, step.now), ['id', 'seq', 'state', 'ticket']));
      } else if (step.op === 'answer') {
        const state = ask.answerState(step.status, step.body);
        const row = await store.answer(step.key, step.decisions, step.who, state, { status: step.status, body: step.body }, step.now);
        results.push(row === null ? null : pick(row, ['id', 'seq', 'state', 'answered_by']));
      } else if (step.op === 'expire') {
        results.push({ expired: (await store.expire(step.now)).map((r) => pick(r, ['id', 'seq'])) });
      } else if (step.op === 'since') {
        const rows = await store.since(step.seq, step.limit);
        results.push({ ids: rows.map((r) => r.id), seqs: rows.map((r) => r.seq) });
      }
    }
    assert.deepEqual(results, c.results);
    const final = (await store.since(0, 100)).sort((a, b) => a.id - b.id)
      .map((r) => pick(r, ['id', 'seq', 'kind', 'state', 'ticket', 'turn', 'requested_at', 'expires_at', 'updated_at', 'answered_by', 'outcome']));
    assert.deepEqual(final, c.final);
    const expected = {};
    for (const r of c.final) expected[r.state ?? r.kind] = (expected[r.state ?? r.kind] ?? 0) + 1;
    assert.deepEqual(await store.counts(), expected);
  });
}

// a value read as a whole number and as a duration: the one rule of both packs and of every extension
for (const c of VECTORS.number_cases) {
  test(`number: ${c.name}`, () => {
    assert.equal(ask.wholeNumber(c.value), c.whole);
    assert.equal(ask.durationMs(c.value), c.duration_ms);
  });
}

// a switch: true or false, the default for no value and an empty one, and null - refused - for any other
for (const c of VECTORS.switch_cases) {
  test(`switch: ${c.name}`, () => {
    const [on, off] = c.switch === 'default' ? [true, false] : [c.switch, c.switch];
    assert.equal(ask.switchValue(c.value, true), on);
    assert.equal(ask.switchValue(c.value, false), off);
    if (c.value === null) assert.equal(ask.switchValue(undefined, true), true, 'a key that is not set is no value');
  });
}

// a time a caller supplies, by the one reader of both packs: the instant to the millisecond and the text written back
// for it - or no time at all, and a stamp the store gave as text is then kept as it came
for (const c of VECTORS.time_cases) {
  test(`time: ${c.name}`, () => {
    const moment = ask.parseIso(c.text);
    const stamped = ask.rowFromRecord(record({ requested_at: c.text })).requested_at;
    if (c.ms === null) {
      assert.equal(moment, null);
      assert.equal(stamped, c.text);
    } else {
      assert.equal(moment.getTime(), c.ms);
      assert.equal(isoUtc(moment), c.stamp);
      assert.equal(stamped, c.stamp);
    }
  });
}

// the white space around a text - the 24 characters of the number rule and no other - and what it decides: a setting's
// text loses it, and a required text of nothing else is missing, in both packs alike
for (const c of VECTORS.text_cases) {
  test(`text: ${c.name}`, () => {
    const clear = configure({ ...BASE, [ask.OAUTH2_AUDIENCE]: c.text });
    try {
      assert.equal(clear.settings.oauth2Audience, c.trimmed);
    } finally {
      clear();
    }
    const message = approvalMessage({ summary: c.text, requested_at: '2026-11-19T09:12:04.118Z' });
    if (c.blank) {
      assert.throws(() => ask.validateMessage(message), (e) => e instanceof AppException && e.status === 400 && e.message === 'summary is required');
    } else {
      assert.equal(ask.validateMessage(message).summary, c.text);
    }
  });
}

test('the white space of a number and of a text is the same 24 characters', () => {
  // the white space around a number and the white space a blank text is made of are one set: no character of the basic
  // plane is the one and a character of a name, or the reverse
  const message = approvalMessage({ requested_at: '2026-11-19T09:12:04.118Z' });
  const blank = (text) => {
    try {
      ask.validateMessage({ ...message, summary: text });
      return false;
    } catch (error) {
      if (!(error instanceof AppException)) throw error;
      return true;
    }
  };
  const units = Array.from({ length: 0x10000 }, (_unused, code) => String.fromCharCode(code));
  const aroundANumber = units.filter((ch) => ask.wholeNumber(`${ch}5${ch}`) === 5);
  assert.deepEqual(units.filter(blank), aroundANumber);
  assert.equal(aroundANumber.length, 24);
});

test('a wait ends before the year 10000 whenever it was requested', () => {
  // requested_at is now when the message names none: a ttl that carries now past the year 9999 is the 400 a
  // requested_at of that year gets - where the expiry was a time no pack writes - and a message that was never
  // validated is refused the same way when its event is built
  const tooLate = (e) => e instanceof AppException && e.status === 400 && e.message === 'ttl must end before the year 10000';
  assert.throws(() => ask.validateMessage(approvalMessage({ ttl: '2913000d' })), tooLate);
  const message = ask.validateMessage(approvalMessage({ ttl: '2800000d' }));
  const event = ask.buildEvent(message, Buffer.from(KEY), REPLY_URL);
  assert.equal(ask.parseIso(event.expires_at).getTime() - ask.parseIso(event.requested_at).getTime(), 2_800_000 * 86_400_000);
  assert.throws(() => ask.buildEvent({ ...message, ttl_ms: Number.MAX_SAFE_INTEGER }, Buffer.from(KEY), REPLY_URL), tooLate);
});

test('an expiry before 1970 is its whole seconds below', () => {
  // the expiry a ticket carries is the floor of its seconds: a quarter of a second before 1970 is -1 in both packs,
  // where cutting the fraction off gives 0 and the two would issue different tickets
  const message = ask.validateMessage(approvalMessage({ requested_at: '1969-12-31T23:59:58.250Z', ttl: 1 }));
  const event = ask.buildEvent(message, Buffer.from(KEY), REPLY_URL);
  assert.equal(event.expires_at, '1969-12-31T23:59:59.250Z');
  assert.equal(ask.verifyTicket(event.ticket, [Buffer.from(KEY)], -10).e, -1);
});

test('the duration grammar and the default requested_at', () => {
  assert.equal(ask.durationMs('500ms'), 500);
  assert.equal(ask.durationMs('30m'), 1_800_000);
  assert.equal(ask.durationMs(90), 90_000);
  assert.equal(ask.durationMs(true), null);
  assert.equal(ask.durationMs('soon'), null);
  const before = Date.now();
  const event = ask.buildEvent(ask.validateMessage(approvalMessage({ ttl: '1h' })), Buffer.from(KEY), REPLY_URL);
  const requested = Date.parse(event.requested_at);
  assert.ok(before - 1000 <= requested && requested <= Date.now() + 1000);
  assert.equal(Date.parse(event.expires_at) - requested, 3_600_000);
  const payload = ask.verifyTicket(event.ticket, [Buffer.from(KEY)], Date.now() / 1000);
  assert.deepEqual(payload, { g: 'order-assistant', c: 'order-1002-case', t: 2, k: 'approval', e: Math.floor(Date.parse(event.expires_at) / 1000) });
  assert.equal(event.link, `${REPLY_URL}/ask/${event.ticket}`);
});

const BASE64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function verifies(ticket, now) {
  try {
    ask.verifyTicket(ticket, [Buffer.from(KEY)], now);
    return true;
  } catch (error) {
    if (!(error instanceof ask.TicketError)) throw error;
    return false;
  }
}

/**
 * The texts one character away from a ticket part at its end: a character more, a character fewer, and the last
 * character replaced - among them every spelling a lenient decoder reads as the part itself.
 */
const respelled = (part) => [
  ...[...BASE64URL, '=', '\n'].map((extra) => part + extra),
  part.slice(0, -1),
  ...[...BASE64URL].filter((last) => last !== part.at(-1)).map((last) => part.slice(0, -1) + last)
];

test('a ticket has one spelling', () => {
  // for a payload part of every length base64url without padding can have, the ticket as issued verifies and no
  // other spelling of its payload or its signature does
  const now = 1795089600;
  const lengths = new Set();
  for (let size = 1; size <= 12; size += 1) {
    const payload = { g: 'order-assistant', c: 'c'.repeat(size), t: 2, k: 'approval', e: now + 3600 };
    const ticket = ask.issueTicket(payload, Buffer.from(KEY));
    const [version, encoded, signature] = ticket.split('.');
    lengths.add(encoded.length % 4);
    assert.deepEqual(ask.verifyTicket(ticket, [Buffer.from(KEY)], now), payload);
    const others = [...respelled(encoded).map((part) => `${version}.${part}.${signature}`),
      ...respelled(signature).map((part) => `${version}.${encoded}.${part}`)];
    assert.deepEqual(others.filter((other) => verifies(other, now)), [], `a correlation id of ${size} characters`);
  }
  assert.deepEqual([...lengths].sort((a, b) => a - b), [0, 2, 3]);
});

/** A ticket whose payload part is these bytes, signed with the current key: what a key holder can make. */
function signed(payload) {
  const part = (data) => data.toString('base64url');
  return `v1.${part(payload)}.${part(createHmac('sha256', Buffer.from(KEY)).update(payload).digest())}`;
}

test('a signed payload has one spelling', () => {
  // the payload under a valid signature is the canonical JSON of a wait's five fields: the issuer's own bytes verify,
  // and the same wait spelled another way - or nested deeper than the decoder reads - is malformed
  const now = 1795089600;
  const payload = { g: 'order-assistant', c: 'order-1002-case', t: 2, k: 'approval', e: now + 3600 };
  const canonical = ask.canonicalJson(payload);
  const bytes = (text) => Buffer.from(text, 'utf8');
  assert.deepEqual(ask.verifyTicket(signed(bytes(canonical)), [Buffer.from(KEY)], now), payload);
  const others = [
    bytes(canonical.replace('"t":2', '"t":2.0')),
    bytes(canonical.replace('"t":2', '"t":-0')),
    bytes(canonical.replace('"t":2', '"t":9007199254740992')),
    bytes(canonical.replace('order-1002', String.raw`order-\u0031002`)),
    bytes(canonical.replace('order-1002', String.raw`order-\ud800`)),
    Buffer.concat([bytes(canonical.slice(0, 6)), Buffer.from([0xff]), bytes(canonical.slice(6))]),
    bytes(canonical.replace('"t":2', '"t":2,"t":2')),
    bytes(canonical.replaceAll(',', ', ')),
    bytes(JSON.stringify(payload)),
    bytes(`${canonical}\n`),
    bytes(canonical.replace('"t":2', `"t":${'9'.repeat(5000)}`)),
    bytes('['.repeat(100_000) + ']'.repeat(100_000))
  ];
  for (const other of others) {
    assert.throws(() => ask.verifyTicket(signed(other), [Buffer.from(KEY)], now),
      (e) => e instanceof ask.TicketError && e.status === 400 && e.message === 'Ticket is malformed', other.subarray(0, 80).toString('latin1'));
  }
});

// --- configuration --------------------------------------------------------------------------------

test('the settings read lists and pairs in both forms', () => {
  const clear = configure({ ...BASE, [ask.CHANNELS]: ['agent.question.inbox', 'chat.post'],
    [ask.CHANNEL_ENDPOINTS]: [{ route: 'agent.question.inbox', url: 'http://127.0.0.1:8092/api/event' }],
    [ask.GRAPHS]: [{ id: 'order-assistant', entry: 'http://127.0.0.1:8085/api/graph/order-assistant' }], [ask.CHANNEL_TIMEOUT]: '2s' });
  try {
    const s = clear.settings;
    assert.deepEqual(s.channels, ['agent.question.inbox', 'chat.post']);
    assert.deepEqual(s.channelEndpoints, { 'agent.question.inbox': 'http://127.0.0.1:8092/api/event' });
    assert.deepEqual(s.graphs, { 'order-assistant': 'http://127.0.0.1:8085/api/graph/order-assistant' });
    assert.equal(s.channelTimeoutMs, 2000);
    assert.equal(s.engineTimeoutMs, 60_000);
    assert.deepEqual(s.keys.map(String), [KEY, PREVIOUS]);
    const text = configure({ [ask.CHANNELS]: 'a.route, b.route', [ask.CHANNEL_ENDPOINTS]: 'b.route=http://peer:8085/api/event', [ask.GRAPHS]: 'g1=http://e/1, g2=http://e/2' });
    assert.deepEqual(text.settings.channels, ['a.route', 'b.route']);
    assert.deepEqual(text.settings.channelEndpoints, { 'b.route': 'http://peer:8085/api/event' });
    assert.deepEqual(text.settings.graphs, { g1: 'http://e/1', g2: 'http://e/2' });
    text();
  } finally {
    clear();
  }
});

for (const [values, names, given] of [
  [{ [ask.TICKET_KEY]: '' }, 'ask.ticket.key is not set'],
  [{ [ask.REPLY_URL]: 'ask.example.test' }, 'ask.reply.url must be the public base'],
  [{ [ask.REPLY_AUTH]: 'basic' }, 'ask.reply.auth must be one of none, oauth2'],
  [{ [ask.REPLY_AUTH]: 'proxy' }, 'ask.reply.auth must be one of none, oauth2'],
  [{ [ask.REPLY_AUTH]: 'oauth2' }, 'set ask.reply.auth.oauth2.issuer or ask.reply.auth.oauth2.jwks-url'],
  [{ [ask.AUDIT]: 'mongo' }, 'ask.audit must be one of memory, postgres'],
  [{ [ask.AUDIT_INSTANCES]: '0' }, 'ask.audit.instances must be a whole number >= 1'],
  [{ [ask.AUDIT_SWEEP]: 'never' }, 'ask.audit.sweep must be a duration'],
  [{ [ask.GRAPHS]: [{ id: 'g', entry: 'ftp://x' }] }, 'the entry of g must be an http or https URL'],
  [{ [ask.GRAPHS]: [{ id: 'g' }] }, 'ask.graphs entries need id and entry'],
  // a user id or a password in a URL stops the boot: an access token travels in a request header
  [{ [ask.REPLY_URL]: 'https://sample-user:sample-word@ask.example.test' }, 'ask.reply.url must not contain a user id or a password - a person signs in through ask.reply.auth', 'a user id and a password'],
  [{ [ask.REPLY_URL]: 'https://sample-user@ask.example.test' }, 'ask.reply.url must not contain a user id or a password', 'a user id alone'],
  [{ [ask.GRAPHS]: [{ id: 'g', entry: 'https://sample-user:sample-word@engine.example.test/api/graph/g' }] },
    "ask.graphs: the entry of g must not contain a user id or a password - send an access token in the entry's headers", 'the list form'],
  [{ [ask.GRAPHS]: 'g=https://sample-user:sample-word@engine.example.test/api/graph/g' },
    'ask.graphs: the entry of g must not contain a user id or a password', 'the text form'],
  // the headers of an entry: a map of header names to text values, each with a value
  [{ [ask.GRAPHS]: [{ id: 'g', entry: 'http://e/g', headers: 'authorization=x' }] }, 'ask.graphs: the headers of g must be a map of names to values'],
  [{ [ask.GRAPHS]: [{ id: 'g', entry: 'http://e/g', headers: ['authorization'] }] }, 'ask.graphs: the headers of g must be a map of names to values', 'a list'],
  [{ [ask.GRAPHS]: [{ id: 'g', entry: 'http://e/g', headers: { 'x bad': 'v' } }] }, 'ask.graphs: the headers of g hold a name that is no header name'],
  [{ [ask.GRAPHS]: [{ id: 'g', entry: 'http://e/g', headers: { 'X-Correlation-Id': 'v' } }] }, 'ask.graphs: the headers of g may not set x-correlation-id - the reply sets it'],
  [{ [ask.GRAPHS]: [{ id: 'g', entry: 'http://e/g', headers: { 'Content-Type': 'text/plain' } }] }, 'ask.graphs: the headers of g may not set content-type - the reply sets it'],
  [{ [ask.GRAPHS]: [{ id: 'g', entry: 'http://e/g', headers: { authorization: '  ' } }] }, 'ask.graphs: the header authorization of g has no value - set the variable it names', 'spaces'],
  [{ [ask.GRAPHS]: [{ id: 'g', entry: 'http://e/g', headers: { authorization: 'Bearer ${ASK_TEST_VARIABLE_NOT_SET:}' } }] },
    'ask.graphs: the header authorization of g has no value - set the variable it names', 'a variable that is not set'],
  [{ [ask.GRAPHS]: [{ id: 'g', entry: 'http://e/g', headers: { authorization: 5 } }] }, 'ask.graphs: the header authorization of g must be a text'],
  [{ [ask.GRAPHS]: [{ id: 'g', entry: 'http://e/g', headers: { authorization: 'Bearer a\nb' } }] }, 'ask.graphs: the header authorization of g must be printable ASCII', 'a line break'],
  [{ [ask.GRAPHS]: [{ id: 'g', entry: 'http://e/g', headers: { authorization: 'Bearer a\tb' } }] }, 'ask.graphs: the header authorization of g must be printable ASCII', 'a tab'],
  // the two HTTP libraries send a character past ASCII as different bytes, and one of them refuses some
  [{ [ask.GRAPHS]: [{ id: 'g', entry: 'http://e/g', headers: { authorization: 'Bearer Zo\u00eb' } }] }, 'ask.graphs: the header authorization of g must be printable ASCII', 'a letter past ASCII'],
  // a name is checked as it is written: the Kelvin sign is no letter of a header name, though its lower case is k
  [{ [ask.GRAPHS]: [{ id: 'g', entry: 'http://e/g', headers: { '\u212a': 'v' } }] }, 'ask.graphs: the headers of g hold a name that is no header name', 'the Kelvin sign'],
  [{ [ask.GRAPHS]: [{ id: 'g', entry: 'http://e/g', headers: { Authorization: 'a', authorization: 'b' } }] }, 'ask.graphs: the headers of g name authorization twice'],
  [{ [ask.CHANNEL_ENDPOINTS]: 'nonsense' }, 'ask.channel.endpoints takes route=url pairs'],
  [{ [ask.CHANNEL_TIMEOUT]: '0' }, 'ask.channel.timeout must be a duration'],
  // a switch is true or false: any other value stops the boot instead of leaving the switch off
  [{ [ask.ENABLED]: 'maybe' }, 'ask.enabled must be true or false', 'maybe'],
  [{ [ask.ENABLED]: 'yes' }, 'ask.enabled must be true or false', 'yes'],
  [{ [ask.ENABLED]: 1 }, 'ask.enabled must be true or false', 'the number 1'],
  [{ [`${ask.AUDIT_POSTGRES_PREFIX}ssl`]: 'off' }, 'ask.audit.postgres.ssl must be true or false', 'off'],
  [{ [`${ask.AUDIT_POSTGRES_PREFIX}ssl`]: ' false' }, 'ask.audit.postgres.ssl must be true or false', 'a space before false'],
  // a number is ASCII digits: the digits of another script, a sign and a number past 2**53 - 1 are refused
  [{ [ask.AUDIT_INSTANCES]: '\u0663' }, 'ask.audit.instances must be a whole number >= 1', 'an Arabic-Indic digit'],
  [{ [ask.AUDIT_INSTANCES]: '+3' }, 'ask.audit.instances must be a whole number >= 1', 'a plus sign'],
  [{ [ask.AUDIT_INSTANCES]: 9007199254740992 }, 'ask.audit.instances must be a whole number >= 1', 'one past the largest whole number'],
  [{ [`${ask.AUDIT_POSTGRES_PREFIX}timeout.ms`]: '\uff15\uff10\uff10' }, 'ask.audit.postgres.timeout.ms must be a whole number >= 1', 'fullwidth digits'],
  [{ [`${ask.AUDIT_POSTGRES_PREFIX}port`]: '\u0665\u0664\u0663\u0662' }, 'ask.audit.postgres.port must be a port number', 'Arabic-Indic digits'],
  [{ [`${ask.AUDIT_POSTGRES_PREFIX}port`]: 5432.5 }, 'ask.audit.postgres.port must be a port number', 'a fraction'],
  // a duration is such a number and, right after it, a unit
  [{ [ask.CHANNEL_TIMEOUT]: '\u0663s' }, 'ask.channel.timeout must be a duration', 'an Arabic-Indic digit'],
  [{ [ask.CHANNEL_TIMEOUT]: '2 s' }, 'ask.channel.timeout must be a duration', 'a space before the unit'],
  [{ [ask.ENGINE_TIMEOUT]: '1.5m' }, 'ask.engine.timeout must be a duration', 'a fraction'],
  [{ [ask.AUDIT_SWEEP]: '9007199254741s' }, 'ask.audit.sweep must be a duration', 'a second past the most milliseconds'],
  [{ [ask.AUDIT_TIMEOUT]: '9'.repeat(5000) }, 'ask.audit.timeout must be a duration', 'five thousand digits'],
  // a setting that sets a timer takes no more than a timer holds in both packs: 2147483647 ms
  [{ [ask.CHANNEL_TIMEOUT]: '2147483648ms' }, 'ask.channel.timeout must be a duration', 'a millisecond past what a timer holds'],
  [{ [ask.ENGINE_TIMEOUT]: '25d' }, 'ask.engine.timeout must be a duration', '25 days'],
  [{ [ask.AUDIT_SWEEP]: '30d' }, 'ask.audit.sweep must be a duration', '30 days'],
  [{ [ask.AUDIT_TIMEOUT]: 2147484 }, 'ask.audit.timeout must be a duration', 'a second past what a timer holds'],
  [{ [`${ask.AUDIT_POSTGRES_PREFIX}timeout.ms`]: 2147483648 }, 'ask.audit.postgres.timeout.ms must be a whole number >= 1', 'a millisecond past what a timer holds'],
  [{ [`${ask.AUDIT_POSTGRES_PREFIX}timeout.ms`]: '9007199254740991' }, 'ask.audit.postgres.timeout.ms must be a whole number >= 1', 'the largest whole number'],
  // a port is 1 to 65535
  [{ [`${ask.AUDIT_POSTGRES_PREFIX}port`]: 65536 }, 'ask.audit.postgres.port must be a port number', 'one past the highest port'],
  [{ [`${ask.AUDIT_POSTGRES_PREFIX}port`]: '70000' }, 'ask.audit.postgres.port must be a port number', '70000'],
  [{ [`${ask.AUDIT_POSTGRES_PREFIX}port`]: 0 }, 'ask.audit.postgres.port must be a port number', 'port 0'],
  // a setting's text is trimmed by the white space of the number rule: any other character is part of it
  [{ [ask.REPLY_AUTH]: '\u0085none' }, 'ask.reply.auth must be one of none, oauth2', 'a next-line character before'],
  [{ [ask.REPLY_AUTH]: 'none\ufeff' }, 'ask.reply.auth must be one of none, oauth2', 'a byte order mark after'],
  [{ [ask.AUDIT]: '\u001fmemory' }, 'ask.audit must be one of memory, postgres', 'a unit separator before'],
  [{ [ask.REPLY_URL]: '\ufeffhttps://ask.example.test' }, 'ask.reply.url must be the public base', 'a byte order mark before']
]) {
  test(`the boot fails by name: ${names}${given ? ` - ${given}` : ''}`, () => {
    for (const [key, value] of Object.entries({ ...BASE, ...values })) appConfig().set(key, value);
    try {
      assert.throws(() => ask.configure(), (e) => e instanceof ask.AskError && e.message.includes(names));
    } finally {
      for (const key of Object.keys({ ...BASE, ...values })) appConfig().set(key, undefined);
    }
  });
}

for (const [given, values] of [
  ['the reply URL', { [ask.REPLY_URL]: 'https://sample-user:sample-word@ask.example.test' }],
  ['an entry', { [ask.GRAPHS]: [{ id: 'g', entry: 'https://sample-user:sample-word@engine.example.test/api/graph/g' }] }],
  ['a header value', { [ask.GRAPHS]: [{ id: 'g', entry: 'http://e/g', headers: { authorization: 'Bearer sample-token\nsecond' } }] }],
  ['a header name', { [ask.GRAPHS]: [{ id: 'g', entry: 'http://e/g', headers: { 'sample key': 'sample-token' } }] }]
]) {
  test(`a refusal at the boot repeats no URL and no header: ${given}`, () => {
    // the text names the key and the fault, never the value (RFC-0019)
    for (const [key, value] of Object.entries({ ...BASE, ...values })) appConfig().set(key, value);
    try {
      assert.throws(() => ask.configure(), (e) => e instanceof ask.AskError
        && ['sample-user', 'sample-word', 'sample-token', 'sample key', 'example.test'].every((word) => !e.message.includes(word)));
    } finally {
      for (const key of Object.keys({ ...BASE, ...values })) appConfig().set(key, undefined);
    }
  });
}

test("a graph's entry takes headers and its texts resolve references", () => {
  // an access token for the engine travels in a request header, from an environment variable
  process.env.ASK_TEST_ENGINE_TOKEN = 'sample-token';
  process.env.ASK_TEST_ENGINE_HOST = 'engine.example.test';
  const clear = configure({ ...BASE, [ask.GRAPHS]: [
    { id: 'order-assistant', entry: 'https://${ASK_TEST_ENGINE_HOST}/api/graph/order-assistant',
      headers: { Authorization: 'Bearer ${ASK_TEST_ENGINE_TOKEN}', 'x-tenant': ' t1 ' } },
    { id: 'plan-assistant', entry: 'http://127.0.0.1:8085/api/graph/plan-assistant', headers: null },
    { id: 'third', entry: 'http://127.0.0.1:8085/api/graph/third' }
  ] });
  try {
    assert.deepEqual(clear.settings.graphs, {
      'order-assistant': 'https://engine.example.test/api/graph/order-assistant',
      'plan-assistant': 'http://127.0.0.1:8085/api/graph/plan-assistant',
      third: 'http://127.0.0.1:8085/api/graph/third'
    });
    assert.deepEqual(clear.settings.graphHeaders, { 'order-assistant': { authorization: 'Bearer sample-token', 'x-tenant': 't1' } });
    // the text form names entries alone: it has no place for a header
    const text = configure({ [ask.GRAPHS]: 'g1=http://e/1' });
    assert.deepEqual(text.settings.graphHeaders, {});
    text();
  } finally {
    clear();
    delete process.env.ASK_TEST_ENGINE_TOKEN;
    delete process.env.ASK_TEST_ENGINE_HOST;
  }
});

test("a request to an entry carries its headers and the reply's correlation id", () => {
  const graphs = { g: 'http://e/g', other: 'http://e/o' };
  const headers = { g: { authorization: 'Bearer sample-token' } };
  const payload = { g: 'g', c: 'case-1', t: 2, k: 'approval', e: 1795252324 };
  const expected = { authorization: 'Bearer sample-token', 'x-correlation-id': 'case-1' };
  assert.deepEqual(ask.readviceRequest(payload, graphs, headers).headers, expected);
  const resume = ask.buildResume(payload, [{ id: 'a', approved: true }], 'w', '2026-11-19T10:00:00.000Z', graphs, headers);
  assert.deepEqual(resume.headers, expected);
  // an entry without headers, and a caller that passes none
  assert.deepEqual(ask.readviceRequest({ ...payload, g: 'other' }, graphs, headers).headers, { 'x-correlation-id': 'case-1' });
  assert.deepEqual(ask.readviceRequest(payload, graphs).headers, { 'x-correlation-id': 'case-1' });
  // a graph named as a member every object has finds no headers there
  assert.deepEqual(ask.readviceRequest({ ...payload, g: 'constructor' }, { constructor: 'http://e/c' }, headers).headers, { 'x-correlation-id': 'case-1' });
  // the entry's map is not changed by a request
  assert.deepEqual(headers, { g: { authorization: 'Bearer sample-token' } });
});

test('a disabled extension loads without a key', () => {
  const clear = configure({ ...BASE, [ask.ENABLED]: false, [ask.TICKET_KEY]: '', [ask.PREVIOUS_KEY]: '' });
  try {
    assert.equal(clear.settings.enabled, false);
    assert.deepEqual(clear.settings.keys, []);
  } finally {
    clear();
  }
});

test('the settings read a number, a duration and a switch by the one rule', () => {
  // the text a ${NAME:default} reference resolves to and the value a YAML file holds are read alike: a switch in any
  // letter case, a whole number or a duration with white space around it
  const clear = configure({ ...BASE, [ask.ENABLED]: 'TRUE', [ask.CHANNEL_TIMEOUT]: ' 1500ms ', [ask.ENGINE_TIMEOUT]: 90.0,
    [ask.AUDIT_SWEEP]: '007s', [ask.AUDIT_TIMEOUT]: '2', [ask.AUDIT_INSTANCES]: ' 3\n', [`${ask.AUDIT_POSTGRES_PREFIX}ssl`]: 'False',
    [`${ask.AUDIT_POSTGRES_PREFIX}port`]: ' 6543 ', [`${ask.AUDIT_POSTGRES_PREFIX}timeout.ms`]: 2500.0 });
  try {
    const s = clear.settings;
    assert.equal(s.enabled, true);
    assert.equal(s.channelTimeoutMs, 1500);
    assert.equal(s.engineTimeoutMs, 90_000);
    assert.equal(s.auditSweepMs, 7000);
    assert.equal(s.auditTimeoutMs, 2000);
    assert.equal(s.auditInstances, 3);
    assert.equal(s.auditPostgres.ssl, false);
    assert.equal(s.auditPostgres.port, 6543);
    assert.equal(s.auditPostgres.statement_timeout, 2500);
    const off = configure({ [ask.ENABLED]: 'false', [`${ask.AUDIT_POSTGRES_PREFIX}ssl`]: '' });
    assert.equal(off.settings.enabled, false);
    assert.notEqual(off.settings.auditPostgres.ssl, false, 'an empty value is the default');
  } finally {
    clear();
  }
});

test('a setting that sets a timer takes the longest wait a timer holds', () => {
  // 2147483647 ms is the longest delay a timer holds, so it is the most such a setting takes in both packs - in any
  // unit - and a port is at most 65535
  const clear = configure({ ...BASE, [ask.CHANNEL_TIMEOUT]: '2147483647ms', [ask.ENGINE_TIMEOUT]: '2147483s', [ask.AUDIT_SWEEP]: '24d',
    [ask.AUDIT_TIMEOUT]: 2147483, [`${ask.AUDIT_POSTGRES_PREFIX}timeout.ms`]: '2147483647', [`${ask.AUDIT_POSTGRES_PREFIX}port`]: 65535 });
  try {
    const s = clear.settings;
    assert.equal(s.channelTimeoutMs, 2_147_483_647);
    assert.equal(s.engineTimeoutMs, 2_147_483_000);
    assert.equal(s.auditSweepMs, 2_073_600_000);
    assert.equal(s.auditTimeoutMs, 2_147_483_000);
    assert.equal(s.auditPostgres.statement_timeout, 2147483647);
    assert.equal(s.auditPostgres.port, 65535);
    appConfig().set(`${ask.AUDIT_POSTGRES_PREFIX}port`, '1');
    assert.equal(ask.configure().auditPostgres.port, 1);
  } finally {
    clear();
  }
});

test("a setting's text is trimmed by the white space of the number rule", () => {
  // a setting's text loses the 24 characters around it and no other, so both packs read one key, one list of names
  // and one mode from the same file: a byte order mark, a next-line character or a separator - white space to one
  // runtime's own trim only - is part of the value
  const clear = configure({ ...BASE, [ask.TICKET_KEY]: '\u00a0key\u3000', [ask.PREVIOUS_KEY]: '\ufeffold\u0085', [ask.REPLY_AUTH]: '\u2028none\t',
    [ask.CHANNELS]: 'a.route\u0085,\u2003b.route\u00a0, \ufeff ,\u001f', [ask.OAUTH2_AUDIENCE]: '\u001caudience\ufeff',
    [ask.GRAPHS]: '\u205fg1\u1680=\u2000http://e/1\u200a, g\u0085=http://e/2\ufeff',
    [ask.CHANNEL_ENDPOINTS]: [{ route: '\tb.route\u2029', url: '\u202fhttp://peer/api/event\n' }] });
  try {
    const s = clear.settings;
    assert.deepEqual(s.keys.map(String), ['key', '\ufeffold\u0085']);
    assert.equal(s.auth, 'none');
    assert.deepEqual(s.channels, ['a.route\u0085', 'b.route', '\ufeff', '\u001f']);
    assert.equal(s.oauth2Audience, '\u001caudience\ufeff');
    assert.deepEqual(s.graphs, { g1: 'http://e/1', 'g\u0085': 'http://e/2\ufeff' });
    assert.deepEqual(s.channelEndpoints, { 'b.route': 'http://peer/api/event' });
  } finally {
    clear();
  }
});

test('a graph and a route may carry the name of a member every object has', () => {
  // the allowlist and the endpoints are tables of the names the configuration gives, whatever they are: kept as the
  // table's own keys, where a plain assignment loses __proto__ and a plain lookup finds constructor
  const clear = configure({ ...BASE, [ask.GRAPHS]: [{ id: '__proto__', entry: 'http://e/p', headers: { ['__proto__']: 'v1', constructor: 'v2' } },
    { id: 'constructor', entry: 'http://e/c' }],
    [ask.CHANNEL_ENDPOINTS]: '__proto__=http://peer/api/event, toString=http://other/api/event' });
  try {
    const s = clear.settings;
    assert.deepEqual(Object.entries(s.graphs), [['__proto__', 'http://e/p'], ['constructor', 'http://e/c']]);
    assert.deepEqual(Object.entries(s.channelEndpoints), [['__proto__', 'http://peer/api/event'], ['toString', 'http://other/api/event']]);
    const payload = { g: '__proto__', c: 'order-1002-case', t: 2, k: 'approval', e: 1795252324 };
    assert.equal(ask.readviceRequest(payload, s.graphs).url, 'http://e/p');
    // and so do the headers of an entry and the names in them
    assert.deepEqual(Object.keys(s.graphHeaders), ['__proto__']);
    assert.deepEqual(Object.entries(Object.getOwnPropertyDescriptor(s.graphHeaders, '__proto__').value), [['__proto__', 'v1'], ['constructor', 'v2']]);
    assert.deepEqual(Object.entries(ask.readviceRequest(payload, s.graphs, s.graphHeaders).headers),
      [['__proto__', 'v1'], ['constructor', 'v2'], ['x-correlation-id', 'order-1002-case']]);
    assert.throws(() => ask.readviceRequest({ ...payload, g: 'toString' }, s.graphs),
      (e) => e instanceof ask.ReplyError && e.status === 404 && e.message === 'graph toString is not configured for replies');
  } finally {
    clear();
  }
});

test('a channel named as a member every object has is a route nobody serves', async () => {
  // a channel has an endpoint only when the configuration gives it one: a route named constructor or __proto__ with
  // none is looked for in this process and, as nobody serves it, reported as any missing route
  const clear = configure({ ...BASE, [ask.CHANNELS]: ['constructor', '__proto__', 'ask.test.nobody'] });
  const registry = new FunctionRegistry();
  ask.resetPostOffice(new PostOffice(undefined, {}, registry));
  const event = ask.buildEvent(ask.validateMessage(approvalMessage()), Buffer.from(KEY), REPLY_URL);
  try {
    assert.deepEqual(await ask.deliver(event, clear.settings), clear.settings.channels.map((route) => ({ route, ok: false, status: 404 })));
  } finally {
    ask.resetPostOffice(undefined);
    await registry.bus.close();
    clear();
  }
});

// --- the function on the bus ---------------------------------------------------------------------

test('the fan-out records the event, then takes, refuses and misses channels on the default registry', async () => {
  const taken = [];
  const rowsAtDelivery = []; // how many rows the record held when the channel was told
  defaultRegistry.register('ask.test.channel', async (_h, body) => {
    taken.push(body);
    rowsAtDelivery.push((await ask.questionStore().since(0, 100)).length);
    return { stored: true };
  }, { instances: 1 });
  defaultRegistry.register('ask.test.refusing', async () => { throw new AppException(500, 'the channel is down'); }, { instances: 1 });
  const store = recorder();
  const clear = configure({ ...BASE, [ask.CHANNELS]: ['ask.test.channel', 'ask.test.refusing', 'ask.test.missing'] });
  try {
    const result = await ask.personAsk({}, approvalMessage());
    assert.deepEqual(result.delivered, [
      { route: 'ask.test.channel', ok: true, status: 200 }, { route: 'ask.test.refusing', ok: false, status: 500 },
      { route: 'ask.test.missing', ok: false, status: 404 }
    ]);
    assert.equal(result.recorded, true);
    assert.equal(taken.length, 1);
    assert.equal(taken[0].ticket, result.ticket);
    assert.equal(taken[0].link, result.link);
    assert.deepEqual(taken[0].calls, CALLS);
    // the record: the row was there before the channel was told, and holds the event as the channel got it
    assert.deepEqual(rowsAtDelivery, [1]);
    const rows = await store.since(0, 10);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].state, 'open');
    assert.equal(rows[0].ticket, result.ticket);
    assert.equal(rows[0].expires_at, result.expires_at);
    assert.deepEqual(rows[0].message, taken[0]);
    assert.deepEqual(ask.publicRow(rows[0]).calls, CALLS);
    const advice = await ask.personAsk({}, { kind: 'advice', graph_id: 'order-assistant', description: 'd', correlation_id: 'c', turn: 3, summary: 's', details: 'x' });
    assert.deepEqual(advice, { delivered: [{ route: 'ask.test.channel', ok: true, status: 200 }, { route: 'ask.test.refusing', ok: false, status: 500 }, { route: 'ask.test.missing', ok: false, status: 404 }], recorded: true });
    assert.equal(taken[1].ticket, undefined);
    const all = await store.since(0, 10);
    assert.equal(all.length, 2);
    assert.equal(all[1].kind, 'advice');
    assert.equal(all[1].state, null);
    assert.equal(all[1].details, 'x');
    await assert.rejects(ask.personAsk({ 'x-graph-id': 'other' }, approvalMessage()), (e) => e.status === 400 && e.message.includes('does not match the x-graph-id header'));
    await assert.rejects(ask.personAsk({}, approvalMessage({ ttl: 'soon' })), (e) => e.status === 400 && e.message.includes('ttl must be a duration'));
    configure({ [ask.ENABLED]: false });
    await assert.rejects(ask.personAsk({}, approvalMessage()), (e) => e.status === 503 && e.message.includes('ask.enabled is false'));
    appConfig().set(ask.ENABLED, undefined);
  } finally {
    clear();
    await defaultRegistry.bus.close();
    await ask.shutdown();
  }
});

test('a write the recorder does not take is logged and never fails the caller', async () => {
  const clear = configure({ ...BASE, [ask.AUDIT_TIMEOUT]: '1s' });
  const event = ask.buildEvent(ask.validateMessage(approvalMessage()), Buffer.from(KEY), REPLY_URL);
  try {
    // no recorder anywhere: the write is refused by the bus
    ask.resetPostOffice(new PostOffice(undefined, {}, new FunctionRegistry()));
    assert.equal(await ask.record({ record: event }, clear.settings), false);
    // a recorder that reports a failure of its store
    const registry = new FunctionRegistry();
    registry.register(ask.AUDIT_ROUTE, async () => ({ recorded: false, error: 'DatabaseError sqlstate=08006' }), { instances: 1, isPrivate: true });
    ask.resetPostOffice(new PostOffice(undefined, {}, registry));
    assert.equal(await ask.record({ answer: {} }, clear.settings), false);
    await registry.bus.close();
    // the recorder itself: a store that fails is reported by type, never thrown; an unknown event is a 400
    class Broken {
      name = 'broken';

      async record() { throw new RangeError('the row would be quoted here'); }
    }
    ask.resetStore(new Broken());
    assert.deepEqual(await ask.questionAudit({}, { record: event }), { recorded: false, error: 'RangeError' });
    await assert.rejects(ask.questionAudit({}, { nothing: true }), (e) => e instanceof AppException && e.status === 400);
  } finally {
    ask.resetPostOffice(undefined);
    ask.resetStore();
    clear();
  }
});

test('health reports the setup', async () => {
  ask.resetStore();
  const clear = configure({ ...BASE, [ask.CHANNELS]: ['a.route'], [ask.GRAPHS]: 'g1=http://e/1' });
  try {
    assert.deepEqual(await ask.askHealth({ type: 'info' }), { service: 'person.ask', href: 'http://127.0.0.1', enabled: true, channels: ['a.route'], graphs: ['g1'], reply_url: REPLY_URL, auth: 'none', audit: 'memory', rows: {} });
    assert.equal(await ask.askHealth({}), 'person.ask is running fine');
  } finally {
    clear();
  }
});

// --- the reply page and endpoint against a fake engine ---------------------------------------------

/** A graph entry as the Playground serves it, and the issuer's JWKS document. */
class FakeEngine {
  constructor() {
    this.requests = [];
    this.authorizations = []; // the authorization header of each graph request, undefined where it had none
    this.texts = []; // each graph request as it arrived: a number past a double shows every digit only here
    this.jwks = { keys: [] };
    this.server = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/jwks') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(this.jwks));
      }
      const graph = /^\/api\/graph\/([^/]+)$/.exec(url.pathname);
      if (req.method === 'POST' && graph) {
        const text = await readText(req);
        const body = text ? JSON.parse(text) : {};
        const cid = req.headers['x-correlation-id'];
        this.requests.push({ graph: graph[1], cid, body });
        this.authorizations.push(req.headers.authorization);
        this.texts.push(text);
        const send = (status, payload) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(payload)); };
        if (cid === 'slow-case') await new Promise((resolveWait) => setTimeout(resolveWait, 100)); // an engine that takes its time
        if (cid === 'expired-case') return send(410, { type: 'nothing-waiting', cid });
        if ('decisions' in body) return send(200, { type: 'answer', turn: body.turn + 1, run: 'resume', message: 'Your refund has been issued.' });
        return send(200, { type: 'approval', turn: body.turn, run: 'resume', calls: CALLS, message: "A tool call waits for a supervisor's decision.", cid });
      }
      res.writeHead(404);
      res.end();
    });
  }
}

let engine;
let engineUrl;
let hostApi;
let hostServer;
let host;

before(async () => {
  engine = new FakeEngine();
  engineUrl = await listen(engine.server);
  // the host serves the extension's rest.yaml entries with the functions the module preloaded
  appConfig().set('rest.automation', true);
  appConfig().set('yaml.rest.automation', `file:${REST_YAML}`);
  hostApi = new EventApiServer(defaultRegistry);
  hostServer = hostApi.createServer();
  host = await listen(hostServer);
});

after(async () => {
  await close(hostServer);
  await close(engine.server);
});

const graphs = () => `order-assistant=${engineUrl}/api/graph/order-assistant`;

test('the page is a shell and the wait is read without resuming', async () => {
  const clear = configure({ ...BASE, [ask.GRAPHS]: graphs() });
  try {
    engine.requests.length = 0;
    const ticket = ticketFor();
    let response = await fetch(`${host}/ask/${ticket}`);
    const page = await response.text();
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/html/);
    assert.deepEqual(engine.requests, [], 'the page itself never calls the engine - its script reads the wait');
    for (const expected of [`const TICKET = ${JSON.stringify(ticket)};`, `const WAIT = "/ask/${ticket}/wait";`, 'const REPLY = "/ask/reply";',
      'const CONFIG = "/ask/config";', '<title>Approval - order-assistant</title>', 'waits for a decision', 'a question', 'runs on resume',
      "code_challenge_method: 'S256'", 'authorization_endpoint']) {
      assert.ok(page.includes(expected), expected);
    }
    response = await fetch(`${host}/ask/config`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { auth: 'none' });
    response = await fetch(`${host}/ask/${ticket}/wait`);
    assert.equal(response.status, 200);
    const shown = await response.json();
    assert.deepEqual(engine.requests, [{ graph: 'order-assistant', cid: 'order-1002-case', body: { turn: 2 } }]);
    assert.deepEqual(shown.payload, { g: 'order-assistant', c: 'order-1002-case', t: 2, k: 'approval' });
    assert.equal(shown.advice.type, 'approval');
    assert.deepEqual(shown.advice.calls, CALLS);
  } finally {
    clear();
  }
});

test('the page refuses bad tickets and reports an expired wait', async () => {
  const clear = configure({ ...BASE, [ask.GRAPHS]: graphs() });
  try {
    engine.requests.length = 0;
    let response = await fetch(`${host}/ask/${ticketFor({ expiresIn: -5 })}`);
    assert.equal(response.status, 410);
    assert.ok((await response.text()).includes('Ticket expired'));
    response = await fetch(`${host}/ask/${ticketFor({ key: 'another' })}`);
    assert.equal(response.status, 403);
    response = await fetch(`${host}/ask/v1.nonsense`);
    assert.equal(response.status, 400);
    response = await fetch(`${host}/ask/${ticketFor({ graph: 'other-graph' })}`);
    assert.equal(response.status, 404);
    assert.ok((await response.text()).includes('not configured'));
    response = await fetch(`${host}/ask/${ticketFor({ expiresIn: -5 })}/wait`);
    assert.equal(response.status, 410);
    assert.deepEqual(await response.json(), { type: 'expired', message: 'Ticket expired' });
    response = await fetch(`${host}/ask/${ticketFor({ graph: 'other-graph' })}/wait`);
    assert.equal(response.status, 404);
    assert.ok((await response.json()).message.includes('not configured'));
    assert.equal(engine.requests.length, 0, 'no ticket above reached the engine');
    response = await fetch(`${host}/ask/${ticketFor({ cid: 'expired-case' })}/wait`);
    assert.equal(response.status, 410);
    assert.equal((await response.json()).type, 'nothing-waiting');
    assert.equal(engine.requests.length, 1);
  } finally {
    clear();
  }
});

test('a graph named as a member every object has is not configured', async () => {
  // a graph id from a ticket matches the names the allowlist gives and no other: constructor, toString and __proto__
  // are members every object has, and none of them is a graph
  const clear = configure({ ...BASE, [ask.GRAPHS]: graphs() });
  try {
    engine.requests.length = 0;
    const decisions = [{ id: 'toolu_01A', approved: true }];
    for (const graph of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
      const ticket = ticketFor({ graph });
      const refusal = `graph ${graph} is not configured for replies`;
      let response = await fetch(`${host}/ask/${ticket}`);
      assert.equal(response.status, 404, graph);
      assert.ok((await response.text()).includes(refusal), graph);
      response = await fetch(`${host}/ask/${ticket}/wait`);
      assert.equal(response.status, 404, graph);
      assert.equal((await response.json()).message, refusal, graph);
      response = await fetch(`${host}/ask/reply`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket, decisions }) });
      assert.equal(response.status, 404, graph);
      assert.equal((await response.json()).message, refusal, graph);
    }
    assert.equal(engine.requests.length, 0, 'no ticket above reached the engine');
  } finally {
    clear();
  }
});

test('a reply resumes the graph with who decided on each note', async () => {
  const clear = configure({ ...BASE, [ask.GRAPHS]: graphs() });
  try {
    engine.requests.length = 0;
    const decisions = [{ id: 'toolu_01A', approved: true, note: 'Carrier confirmed the loss' }, { id: 'toolu_02B', answer: 'refund' }];
    const response = await fetch(`${host}/ask/reply`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket: ticketFor(), decisions }) });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { type: 'answer', turn: 3, run: 'resume', message: 'Your refund has been issued.' });
    const sent = engine.requests[0];
    assert.equal(sent.cid, 'order-1002-case');
    assert.equal(sent.body.turn, 2);
    assert.match(sent.body.decisions[0].note, /^\[anonymous at 20.*Z\] Carrier confirmed the loss$/);
    assert.deepEqual(sent.body.decisions[1], { id: 'toolu_02B', answer: 'refund' });
  } finally {
    clear();
  }
});

test('a reply is refused before the engine when the ticket or the decisions are wrong', async () => {
  const clear = configure({ ...BASE, [ask.GRAPHS]: graphs() });
  try {
    engine.requests.length = 0;
    const good = [{ id: 'toolu_01A', approved: true }];
    const post = (body, raw = false) => fetch(`${host}/ask/reply`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw ? body : JSON.stringify(body) });
    let response = await post('not json', true);
    assert.equal(response.status, 400);
    response = await post({ decisions: good });
    assert.equal((await response.json()).message, 'ticket is required');
    response = await post({ ticket: ticketFor({ expiresIn: -5 }), decisions: good });
    assert.equal(response.status, 410);
    assert.deepEqual(await response.json(), { type: 'expired', message: 'Ticket expired' });
    response = await post({ ticket: ticketFor(), decisions: [] });
    assert.equal(response.status, 400);
    response = await post({ ticket: ticketFor({ graph: 'x' }), decisions: good });
    assert.equal(response.status, 404);
    response = await post({ ticket: ticketFor(), decisions: good, decided_by: 5 });
    assert.equal(response.status, 400);
    assert.equal(engine.requests.length, 0);
    response = await post({ ticket: ticketFor({ cid: 'expired-case' }), decisions: good });
    assert.equal(response.status, 410);
    assert.equal((await response.json()).type, 'nothing-waiting');
    assert.equal(engine.requests.length, 1);
  } finally {
    clear();
  }
});

test("the engine's outcome is passed through and a silent engine is a 502", async () => {
  const clear = configure({ ...BASE, [ask.GRAPHS]: 'order-assistant=http://127.0.0.1:9/api/graph/order-assistant', [ask.ENGINE_TIMEOUT]: '2s' });
  try {
    const response = await fetch(`${host}/ask/reply`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket: ticketFor(), decisions: [{ id: 'toolu_01A', approved: true }] }) });
    assert.equal(response.status, 502);
    const outcome = await response.json();
    assert.equal(outcome.type, 'error');
    assert.ok(outcome.message.startsWith('the graph did not answer - '), outcome.message);
  } finally {
    clear();
  }
});

test("the line for a silent engine writes its entry by the URL rule", async () => {
  // a URL in a line is written without a user id, a password or a query string (RFC-0019)
  const entry = 'http://127.0.0.1:9/api/graph/order-assistant?key=sample-key';
  const clear = configure({ ...BASE, [ask.GRAPHS]: `order-assistant=${entry}`, [ask.ENGINE_TIMEOUT]: '2s' });
  const chunks = [];
  const original = process.stdout.write;
  process.stdout.write = (chunk) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    const response = await fetch(`${host}/ask/reply`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket: ticketFor(), decisions: [{ id: 'toolu_01A', approved: true }] }) });
    assert.equal(response.status, 502);
  } finally {
    process.stdout.write = original;
    clear();
  }
  const text = chunks.join('');
  assert.ok(text.includes('The graph at http://127.0.0.1:9/api/graph/order-assistant did not answer - '), text);
  assert.ok(!text.includes('sample-key'), text);
});

test("a reply and a wait send the entry's headers to the engine", async () => {
  // the engine's entry is reached with the access token of its headers, and no line and no health answer writes it
  process.env.ASK_TEST_ENGINE_TOKEN = 'sample-token';
  const clear = configure({ ...BASE, [ask.GRAPHS]: [{ id: 'order-assistant', entry: `${engineUrl}/api/graph/order-assistant`,
    headers: { authorization: 'Bearer ${ASK_TEST_ENGINE_TOKEN}' } }] });
  const chunks = [];
  const original = process.stdout.write;
  process.stdout.write = (chunk) => {
    chunks.push(String(chunk));
    return true;
  };
  let health;
  try {
    engine.authorizations.length = 0;
    const ticket = ticketFor();
    let response = await fetch(`${host}/ask/${ticket}/wait`);
    assert.equal(response.status, 200);
    response = await fetch(`${host}/ask/reply`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket, decisions: [{ id: 'toolu_01A', approved: true }] }) });
    assert.equal(response.status, 200);
    health = JSON.stringify(await ask.askHealth({ type: 'info' }));
  } finally {
    process.stdout.write = original;
    clear();
    delete process.env.ASK_TEST_ENGINE_TOKEN;
  }
  assert.deepEqual(engine.authorizations, ['Bearer sample-token', 'Bearer sample-token']);
  assert.ok(!chunks.join('').includes('sample-token'));
  assert.ok(!health.includes('sample-token'), health);
});

test('a reply records the answer with who decided and the outcome', async () => {
  const store = recorder();
  const clear = configure({ ...BASE, [ask.GRAPHS]: graphs(), [ask.APP_TOKEN]: APP_TOKEN });
  try {
    engine.requests.length = 0;
    // the wait as person.ask records it; the reply's ticket is another one for the same turn
    const event = ask.buildEvent(ask.validateMessage(approvalMessage()), Buffer.from(KEY), REPLY_URL);
    const recorded = await store.record(event, isoUtc());
    assert.equal(recorded.state, 'open');
    const body = { ticket: ticketFor(), decisions: [{ id: 'toolu_01A', approved: true, note: 'Carrier confirmed' }], decided_by: 'operator-9' };
    let response = await fetch(`${host}/ask/reply`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${APP_TOKEN}` }, body: JSON.stringify(body) });
    assert.equal(response.status, 200);
    const rows = await store.since(0, 10);
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.id, recorded.id);
    assert.equal(row.state, 'answered');
    assert.equal(row.answered_by, 'operator-9');
    assert.ok(row.answered_at.endsWith('Z'));
    assert.ok(row.decisions[0].note.startsWith('[operator-9 at '));
    assert.ok(row.decisions[0].note.endsWith('] Carrier confirmed'));
    assert.deepEqual(row.outcome, { status: 200, body: { type: 'answer', turn: 3, run: 'resume', message: 'Your refund has been issued.' } });
    // a wait decided elsewhere: the engine says nothing waits; a wait nobody recorded is not written
    response = await fetch(`${host}/ask/reply`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket: ticketFor({ cid: 'expired-case' }), decisions: [{ id: 'toolu_01A', approved: false }] }) });
    assert.equal(response.status, 410);
    const after = await store.since(0, 10);
    assert.equal(after.length, 1);
    assert.equal(after[0].answered_by, 'operator-9');
  } finally {
    clear();
    await defaultRegistry.bus.close();
    await ask.shutdown();
  }
});

test('the oauth2 mode validates an access token and the page learns how to sign in', async () => {
  const jose = await import('jose');
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
  engine.jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' }] };
  const clear = configure({ ...BASE, [ask.GRAPHS]: graphs(), [ask.REPLY_AUTH]: 'oauth2', [ask.OAUTH2_ISSUER]: ISSUER, [ask.OAUTH2_AUDIENCE]: AUDIENCE,
    [ask.OAUTH2_JWKS_URL]: `${engineUrl}/jwks`, [ask.OAUTH2_CLIENT_ID]: 'ask-page', [ask.APP_TOKEN]: APP_TOKEN, [ask.AUDIT_TIMEOUT]: '1s' });
  try {
    const sign = (key, audience = AUDIENCE) => new jose.SignJWT({ sub: 'u-17', preferred_username: 'operator-17' })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer(ISSUER).setAudience(audience).setIssuedAt().setExpirationTime('5m').sign(key);
    const token = await sign(privateKey);
    const forged = await sign(other.privateKey);
    const wrongAudience = await sign(privateKey, 'someone-else');
    const body = { ticket: ticketFor(), decisions: [{ id: 'toolu_01A', approved: true }] };
    const post = (headers = {}, payload = body) => fetch(`${host}/ask/reply`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(payload) });
    let response = await fetch(`${host}/ask/config`);
    assert.deepEqual(await response.json(), { auth: 'oauth2', oauth2: { issuer: ISSUER, client_id: 'ask-page', scopes: 'openid profile email', audience: AUDIENCE } });
    response = await fetch(`${host}/ask/${ticketFor()}`);
    assert.equal(response.status, 200, 'the shell is open: the script signs the person in');
    response = await fetch(`${host}/ask/${ticketFor()}/wait`);
    assert.equal(response.status, 401);
    assert.ok((await response.json()).message.includes('bearer access token'));
    response = await post();
    assert.equal(response.status, 401);
    assert.ok((await response.json()).message.includes('bearer access token'));
    response = await post({ authorization: `Bearer ${forged}` });
    assert.equal(response.status, 401);
    assert.ok((await response.json()).message.includes('ERR_JWS_SIGNATURE_VERIFICATION_FAILED'));
    response = await post({ authorization: `Bearer ${wrongAudience}` });
    assert.equal(response.status, 401);
    assert.ok((await response.json()).message.includes('ERR_JWT_CLAIM_VALIDATION_FAILED'));
    engine.requests.length = 0;
    response = await post({ authorization: `Bearer ${token}` });
    assert.equal(response.status, 200);
    assert.ok(engine.requests.at(-1).body.decisions[0].note.startsWith('[operator-17 at '));
    response = await fetch(`${host}/ask/${ticketFor()}/wait`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).advice.type, 'approval');
    // a channel app's bearer names the person it acts for, in this mode too
    response = await post({ authorization: `Bearer ${APP_TOKEN}` }, { ...body, decided_by: 'operator-9' });
    assert.equal(response.status, 200);
    assert.ok(engine.requests.at(-1).body.decisions[0].note.startsWith('[operator-9 at '));
  } finally {
    clear();
    await ask.shutdown();
  }
});

test('a bearer is trimmed by the white space of the number rule', async () => {
  // the token after Bearer loses the 24 characters around it and no other, and is compared as its bytes: a next-line
  // character, a separator or a byte order mark is part of the token in both packs - one runtime's own trim took it
  // off and let the token pass
  const clear = configure({ ...BASE, [ask.APP_TOKEN]: APP_TOKEN });
  const via = async (header) => (await ask.identify(new AsyncHttpRequest().setHeader('authorization', header), clear.settings, 'operator-9', true)).via;
  try {
    assert.equal(await via(`Bearer ${APP_TOKEN}`), 'app');
    assert.equal(await via(`Bearer \u00a0${APP_TOKEN}\u3000`), 'app');
    assert.equal(await via(`Bearer ${APP_TOKEN}\u0085`), 'none');
    assert.equal(await via(`Bearer ${APP_TOKEN}\u001f`), 'none');
    assert.equal(await via(`Bearer ${APP_TOKEN}\ufeff`), 'none');
    assert.equal(await via('Bearer caf\u00e9'), 'none');
    assert.equal(await via('Bearer \u2003'), 'none');
  } finally {
    clear();
  }
});

test('the engine has its time at the longest wait a timer holds', async () => {
  // ask.engine.timeout at the most a timer holds: the request to the engine is given that long and no longer - a
  // second more would carry the timer past what it holds, which aborts the request at once, before a graph that
  // takes a tenth of a second has answered
  const clear = configure({ ...BASE, [ask.GRAPHS]: graphs(), [ask.ENGINE_TIMEOUT]: '2147483647ms' });
  try {
    const body = { ticket: ticketFor({ cid: 'slow-case' }), decisions: [{ id: 'toolu_01A', approved: true }] };
    const response = await fetch(`${host}/ask/reply`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).type, 'answer');
  } finally {
    clear();
  }
});

// --- the PostgreSQL store on a recording fake of the pool -------------------------------------------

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

function record(overrides = {}) {
  const now = new Date('2026-11-19T09:12:05.123Z');
  return {
    id: '7', seq: '12', ticket: 't-answer', graph_id: 'order-assistant', correlation_id: 'order-1002-case', turn: 2, kind: 'approval',
    description: 'Customer-support assistant', summary: 'A refund waits', details: null, message: { kind: 'approval', calls: CALLS },
    link: 'https://ask.example.test/ask/t-answer', state: 'open', requested_at: now, expires_at: new Date(now.getTime() + 2 * 86_400_000),
    updated_at: now, answered_at: null, answered_by: null, decisions: null, outcome: null, ...overrides
  };
}

test('the postgres store runs the statements and maps the records', async () => {
  const pool = new FakePool([record()]);
  const store = new ask.PostgresQuestionStore(pool);
  await store.open();
  assert.ok(pool.connected);
  const now = '2026-11-19T09:12:05.123Z';
  const event = ask.buildEvent(ask.validateMessage(approvalMessage({ requested_at: '2026-11-19T09:12:04.118Z' })), Buffer.from(KEY), REPLY_URL);
  const row = await store.record(event, now);
  let [sql, params] = pool.log.at(-1);
  assert.equal(sql, ask.SQL_RECORD_WAIT);
  assert.equal(params[0], event.ticket);
  assert.deepEqual(params.slice(1, 5), ['order-assistant', 'order-1002-case', 2, 'approval']);
  assert.deepEqual(JSON.parse(params[7]), event, 'the message travels as text for the jsonb column');
  assert.equal(params[9], '2026-11-19T09:12:04.118Z');
  assert.equal(params[11], now);
  assert.equal(row.id, 7);
  assert.equal(row.seq, 12);
  assert.equal(row.requested_at, '2026-11-19T09:12:05.123Z');
  assert.equal(row.expires_at, '2026-11-21T09:12:05.123Z');
  assert.deepEqual(row.message.calls, CALLS);
  const advice = ask.buildEvent(ask.validateMessage({ kind: 'advice', graph_id: 'order-assistant', description: 'Customer-support assistant', correlation_id: 'order-1002-case', summary: 'The queue is empty' }), Buffer.from(KEY), REPLY_URL);
  await store.record(advice, now);
  [sql, params] = pool.log.at(-1);
  assert.equal(sql, ask.SQL_RECORD_ADVICE);
  assert.deepEqual(params.slice(0, 2), ['order-assistant', 'order-1002-case']);
  // the guard kept a newer row (no row returned): the standing row is read
  pool.queue = [[], [record({ seq: '13' })]];
  const stale = await store.record(event, now);
  assert.deepEqual(pool.log.slice(-2).map((entry) => entry[0]), [ask.SQL_RECORD_WAIT, ask.SQL_WAIT]);
  assert.equal(stale.seq, 13);
  const answered = await store.answer(['order-assistant', 'order-1002-case', 2], [{ id: 'toolu_01A', approved: true }], 'operator-17', 'answered', { status: 200, body: { type: 'answer' } }, now);
  [sql, params] = pool.log.at(-1);
  assert.equal(sql, ask.SQL_ANSWER);
  assert.ok(answered);
  assert.equal(params[0], 'answered');
  assert.equal(params[3], 'operator-17');
  assert.deepEqual(params.slice(6, 9), ['order-assistant', 'order-1002-case', 2]);
  assert.equal(params[9], 'answered');
  assert.deepEqual(JSON.parse(params[1]), [{ id: 'toolu_01A', approved: true }]);
  // the guard kept the first decision (no row returned): the row as stored comes back
  pool.queue = [[], [record({ state: 'answered', answered_by: 'operator-3' })]];
  const kept = await store.answer(['order-assistant', 'order-1002-case', 2], [], 'operator-9', 'expired', { status: 410, body: { type: 'nothing-waiting' } }, now);
  assert.equal(kept.answered_by, 'operator-3');
  await store.expire(now);
  assert.deepEqual(pool.log.at(-1), [ask.SQL_EXPIRE, [now, now]]);
  await store.since(3, 50);
  assert.deepEqual(pool.log.at(-1), [ask.SQL_SINCE, [3, 50]]);
  pool.queue = [[{ label: 'open', count: '2' }, { label: 'advice', count: '1' }]];
  assert.deepEqual(await store.counts(), { open: 2, advice: 1 });
  await store.close();
  assert.ok(pool.ended);
  const mapped = ask.rowFromRecord(record({ kind: 'advice', state: null, ticket: null, link: null, decisions: '[{"id":"x","approved":true}]' }));
  assert.equal(mapped.state, null);
  assert.deepEqual(mapped.decisions, [{ id: 'x', approved: true }]);
  assert.equal(mapped.outcome, null);
  assert.equal(ask.failure(new RangeError('quotes a row')), 'RangeError');
  assert.equal(ask.failure(Object.assign(new Error('x'), { severity: 'ERROR', code: '23505' })), 'Error sqlstate=23505');
});

test('a row past the whole numbers a double holds is told by the number it has', async () => {
  // the record's id and seq are BIGINT columns, which pg gives as text: a row is told by the numbers it has - in the
  // row, in the recorder's answer as it crosses the bus and in its log line - never by the nearest number a double holds
  const big = record({ id: '9223372036854775807', seq: '9007199254740993' });
  const row = ask.rowFromRecord(big);
  assert.deepEqual([String(row.id), String(row.seq)], ['9223372036854775807', '9007199254740993']);
  assert.deepEqual([ask.rowFromRecord(record()).id, ask.rowFromRecord(record()).seq], [7, 12], 'a number a double holds stays a number');
  const clear = configure({ ...BASE, [ask.AUDIT_TIMEOUT]: '2s' });
  const registry = new FunctionRegistry();
  registry.register(ask.AUDIT_ROUTE, ask.questionAudit, { instances: 1, isPrivate: true });
  const event = ask.buildEvent(ask.validateMessage(approvalMessage()), Buffer.from(KEY), REPLY_URL);
  try {
    ask.resetStore(new ask.PostgresQuestionStore(new FakePool([big])));
    const answer = await ask.questionAudit({}, { record: event });
    assert.deepEqual(Object.fromEntries(Object.entries(answer).map(([name, value]) => [name, String(value)])),
      { recorded: 'true', id: '9223372036854775807', seq: '9007199254740993', state: 'open' });
    ask.resetPostOffice(new PostOffice(undefined, {}, registry));
    assert.equal(await ask.record({ record: event }, clear.settings), true, 'the answer crosses the bus with its numbers');
  } finally {
    ask.resetPostOffice(undefined);
    ask.resetStore();
    await registry.bus.close();
    clear();
  }
});

// a whole number past 9007199254740991 in a waiting call's input, and in a decision: the record's message and decisions
// columns are given the text both packs write, every digit in it - JSON.stringify alone refuses such a number, and the
// question was not recorded
for (const c of VECTORS.exact_cases) {
  test(`exact: ${c.name}`, async () => {
    const event = ask.buildEvent(ask.validateMessage(placed(c.message, c.numbers)), Buffer.from(c.key), c.reply_url);
    assert.equal(event.ticket, c.ticket);
    const pool = new FakePool([record()]);
    ask.resetStore(new ask.PostgresQuestionStore(pool));
    try {
      assert.equal((await ask.questionAudit({}, { record: event })).recorded, true);
      assert.equal(pool.log.at(-1)[1][7], c.record);
      const answer = { graph_id: event.graph_id, correlation_id: event.correlation_id, turn: event.turn,
        decisions: placed(c.decisions, c.decision_numbers), who: 'operator-9', status: 200, body: { type: 'answer' } };
      assert.equal((await ask.questionAudit({}, { answer })).recorded, true);
      assert.equal(pool.log.at(-1)[1][1], c.decisions_record);
    } finally {
      ask.resetStore();
    }
  });
}

test('a whole number past a double crosses the bus to the channels and the record', async () => {
  // the same message through the function: the channel is handed every number as it was sent, and the row the
  // recorder keeps - in memory, and through the statements of the PostgreSQL store - is the event the channel got
  const c = VECTORS.exact_cases[0];
  const taken = [];
  defaultRegistry.register('ask.test.exact', async (_h, body) => {
    taken.push(body);
    return { stored: true };
  }, { instances: 1 });
  const store = recorder();
  const clear = configure({ ...BASE, [ask.CHANNELS]: ['ask.test.exact'] });
  try {
    const result = await ask.personAsk({}, placed(c.message, c.numbers));
    assert.deepEqual(result, { delivered: [{ route: 'ask.test.exact', ok: true, status: 200 }], recorded: true, ticket: c.ticket,
      link: `${REPLY_URL}/ask/${c.ticket}`, expires_at: c.expires_at });
    for (const number of c.numbers) assert.equal(String(at(taken[0], number.place)), number.digits, number.place.join('.'));
    const rows = await store.since(0, 10);
    for (const number of c.numbers) assert.equal(String(at(rows[0].message, number.place)), number.digits, number.place.join('.'));
    const pool = new FakePool([record()]);
    ask.resetStore(new ask.PostgresQuestionStore(pool));
    assert.equal((await ask.personAsk({}, placed(c.message, c.numbers))).recorded, true, 'the PostgreSQL store behind the bus');
    assert.equal(pool.log.at(-1)[1][7], c.record);
  } finally {
    ask.resetStore();
    clear();
    await defaultRegistry.bus.close();
    await ask.shutdown();
  }
});

test('a whole number past a double in a decision reaches the engine and the record', async () => {
  // a decision that carries such a number: the resume the engine receives and the answer on the row hold every digit
  const c = VECTORS.exact_cases[0];
  const store = recorder();
  const clear = configure({ ...BASE, [ask.GRAPHS]: `ledger-assistant=${engineUrl}/api/graph/ledger-assistant` });
  try {
    const event = ask.buildEvent(ask.validateMessage(placed(c.message, c.numbers)), Buffer.from(KEY), REPLY_URL);
    await store.record(event, isoUtc());
    const ticket = ticketFor({ graph: event.graph_id, cid: event.correlation_id, turn: event.turn });
    const request = new AsyncHttpRequest().setMethod('POST').setUrl('/ask/reply').setBody({ ticket, decisions: placed(c.decisions, c.decision_numbers) });
    const reply = await ask.askReply({}, request.toMap());
    assert.equal(reply.getStatus(), 200, String(reply.body));
    for (const number of c.decision_numbers) assert.ok(engine.texts.at(-1).includes(`:${number.digits}`), engine.texts.at(-1));
    const rows = await store.since(0, 10);
    assert.equal(rows[0].state, 'answered');
    for (const number of c.decision_numbers) assert.equal(String(at(rows[0].decisions, number.place)), number.digits);
  } finally {
    clear();
    await defaultRegistry.bus.close();
    await ask.shutdown();
  }
});

test('a configured driver that is not installed stops the boot by name', async () => {
  const clear = configure({ ...BASE, [ask.AUDIT]: 'postgres' });
  try {
    await assert.rejects(ask.postgresStore(clear.settings, async () => { throw Object.assign(new Error('nope'), { code: 'ERR_MODULE_NOT_FOUND' }); }),
      (e) => e instanceof ask.AskError && e.message === ask.MISSING_POSTGRES);
    // a fake driver: the pool is built from the connection keys and nothing connects until open()
    const built = [];
    const fakePg = { Pool: class { constructor(options) { built.push(options); } on() {} } };
    const store = await ask.postgresStore(clear.settings, async () => fakePg);
    assert.equal(store.name, 'postgres');
    assert.equal(built[0].database, 'mercury');
    assert.equal(built[0].statement_timeout, 5000);
  } finally {
    clear();
  }
});

// --- the host hook, the boot and the inspect command -------------------------------------------------

test("the rest.yaml entries serve the reply page and endpoint, and the host keeps its own paths", async () => {
  const clear = configure(BASE);
  try {
    let response = await fetch(`${host}/nothing/here`);
    assert.equal(response.status, 404);
    assert.equal((await response.json()).status, 404, "an unclaimed path is the engines' shape");
    response = await fetch(`${host}/health`);
    assert.equal(response.status, 200, "the actuator stays the host's, a default entry");
    response = await fetch(`${host}/ask/reply`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    const refused = await response.json();
    assert.equal(response.status, 400, 'the entry serves the endpoint');
    assert.deepEqual([refused.status, refused.type], [400, 'error'], "the engines' error shape");
    assert.equal(response.headers.get('content-type'), 'application/json');
    response = await fetch(`${host}/ask/config`);
    assert.equal(response.status, 200, 'the configuration is never read as a ticket');
    response = await fetch(`${host}/ask/config`, { method: 'PUT' });
    assert.equal(response.status, 405, 'a known path under another method');
    // the table: each entry's function and authentication function, and the ticket as a path parameter
    const rest = hostApi.rest;
    assert.ok(rest);
    const expected = {
      'GET /ask/config': ['ask.config', undefined], 'POST /ask/reply': ['ask.reply', 'ask.reply.identity'],
      'GET /ask/v1.payload.mac/wait': ['ask.wait', 'ask.identity'], 'GET /ask/v1.payload.mac': ['ask.page', undefined]
    };
    for (const [key, [service, authentication]] of Object.entries(expected)) {
      const [method, path] = key.split(' ');
      const assigned = rest.table.find(method, path);
      assert.equal(assigned?.info.service, service, key);
      assert.equal(assigned?.info.authentication, authentication, key);
    }
    assert.deepEqual(rest.table.find('GET', '/ask/v1.payload.mac/wait')?.pathParams, { ticket: 'v1.payload.mac' });
    // the functions behind the entries are private: never reachable from another application over Event-over-HTTP
    for (const route of ['ask.config', 'ask.reply', 'ask.wait', 'ask.page', 'ask.identity', 'ask.reply.identity']) {
      assert.equal(defaultRegistry.get(route)?.isPrivate, true, route);
    }
  } finally {
    clear();
  }
});

test('the platform hooks run the boot and fail by name', async () => {
  const clear = configure(BASE);
  const fresh = new Platform(new FunctionRegistry());
  ask.attach(fresh);
  try {
    const server = await fresh.run({ port: 0 });
    assert.ok(defaultRegistry.exists(ask.AUDIT_ROUTE), 'the boot registered the recorder');
    assert.equal(ask.questionStore().name, 'memory');
    assert.ok(ask.sweeperRunning());
    await close(server);
    await fresh.shutdown();
    assert.equal(ask.sweeperRunning(), false, 'the shutdown stopped the sweeper');
    appConfig().set(ask.TICKET_KEY, '');
    const failing = new Platform(new FunctionRegistry());
    ask.attach(failing);
    await assert.rejects(failing.run({ port: 0 }), (e) => e instanceof ask.AskError && e.message.includes('ask.ticket.key is not set'));
  } finally {
    clear();
  }
});

test('inspect reads a ticket or says why not', () => {
  const clear = configure(BASE);
  const lines = [];
  const original = console.log;
  console.log = (text) => lines.push(String(text));
  try {
    assert.equal(ask.inspect([ticketFor()]), 0);
    const shown = JSON.parse(lines[0]);
    assert.equal(shown.g, 'order-assistant');
    assert.ok(shown.expires_at.endsWith('Z'));
    assert.equal(ask.inspect([ticketFor({ expiresIn: -1 })]), 1);
    assert.equal(lines[1], '410 Ticket expired');
  } finally {
    console.log = original;
    clear();
  }
});

// --- a live PostgreSQL ---------------------------------------------------------------------------------

const LIVE = process.env.ASK_AUDIT_TEST_URL;
test('the record lands on a live postgres', { skip: !LIVE && 'set ASK_AUDIT_TEST_URL, e.g. postgres://mercury:${POSTGRES_PASSWORD}@127.0.0.1:5432/mercury?sslmode=disable' }, async () => {
  const pg = await import('pg');
  const Pool = pg.Pool ?? pg.default?.Pool;
  const pool = new Pool({ connectionString: LIVE, max: 2 });
  const store = new ask.PostgresQuestionStore(pool);
  await store.open();
  try {
    await pool.query(readFileSync(new URL('../extensions/ask-person/schema/postgres.sql', import.meta.url), 'utf8'));
    const cid = `live-${Date.now()}`;
    const key = Buffer.from(KEY);
    const event = (overrides) => ask.buildEvent(ask.validateMessage(approvalMessage(overrides)), key, REPLY_URL);
    const first = await store.record(event({ correlation_id: cid, requested_at: '2026-11-19T09:00:00.000Z' }), isoUtc());
    const again = await store.record(event({ correlation_id: cid, requested_at: '2026-11-19T09:05:00.000Z' }), isoUtc());
    assert.equal(again.id, first.id, 'the same turn upserts');
    assert.ok(again.seq > first.seq && again.ticket !== first.ticket);
    const stale = await store.record(event({ correlation_id: cid, requested_at: '2026-11-19T08:00:00.000Z' }), isoUtc());
    assert.equal(stale.seq, again.seq, 'an older message never overwrites a newer row');
    assert.equal(stale.ticket, again.ticket);
    const advice = await store.record(ask.buildEvent(ask.validateMessage({ kind: 'advice', graph_id: 'order-assistant', description: 'd', correlation_id: cid, summary: 's' }), key, REPLY_URL), isoUtc());
    assert.equal(advice.kind, 'advice');
    assert.equal(advice.state, null);
    const answered = await store.answer(['order-assistant', cid, 2], [{ id: 'toolu_01A', approved: true }], 'operator-17', 'answered', { status: 200, body: { type: 'answer' } }, isoUtc());
    assert.equal(answered.state, 'answered');
    const kept = await store.answer(['order-assistant', cid, 2], [{ id: 'toolu_01A', approved: false }], 'operator-9', 'expired', { status: 410, body: { type: 'nothing-waiting' } }, isoUtc());
    assert.equal(kept.answered_by, 'operator-17', 'the first accepted decision stands');
    assert.equal(await store.answer(['order-assistant', `${cid}-none`, 1], [], 'x', 'answered', {}, isoUtc()), null);
    const past = await store.record({ ...event({ correlation_id: `${cid}-b` }), expires_at: isoUtc(new Date(Date.now() - 1000)) }, isoUtc());
    const expired = await store.expire(isoUtc());
    assert.ok(expired.some((r) => r.id === past.id && r.state === 'expired'));
    const rows = await store.since(first.seq, 100);
    assert.ok([first.id, advice.id, past.id].every((id) => rows.some((r) => r.id === id)));
    assert.ok(((await store.counts()).answered ?? 0) >= 1);
  } finally {
    await store.close();
  }
});
