/**
 * Minimalist Kafka (extensions/minimalist-kafka/minimalist-kafka.mjs).
 *
 * The shared contract file test/vectors/minimalist-kafka-vectors.json (byte-identical in mercury-python) pins the
 * pure half: the adapter file's grammar with every refusal, the routing rules, the dataset of a record, a
 * traceparent read and written, the record of a publish, a client template, a binding's consumer settings, the
 * producer's and the probe's, the error that says a broker has no consumer protocol, the pause after a failure, and
 * the outcome of one delivery with its retries and its dead letter.
 * The tests after the vector runs read a template's keys as the client's options, with every refusal, and drive the
 * runtime with stand-ins for the client - the publisher and its acknowledgements, the notification's answers, a
 * binding's memberships with the commit, the retries and the fallback to the classic protocol, the start and what
 * stops it, the health function, the limiter of the lines about a client - and then with the client itself against a
 * port that refuses a connection. A round trip on a broker runs when KAFKA_TEST_SERVERS names one. What a stand-in
 * does was read from the client on a broker first; the comments say where.
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as Client from '@platformatic/kafka';
import {
  AppConfig, AppException, appConfig, defaultRegistry, getTrace, PostOffice, runWithTrace, setLogWriter
} from 'mercury-composable';
import * as kafka from '../extensions/minimalist-kafka/minimalist-kafka.mjs';

const VECTORS_FILE = new URL('./vectors/minimalist-kafka-vectors.json', import.meta.url);
// the Python twin pins the same digest: change the file in both packs or in neither
const VECTORS_SHA256 = 'ce6eb3747d2f68c355e7b1de5bf7a09ecb51d1be8250c2ebb01e4f072d0412a4';
const SAMPLE = fileURLToPath(new URL('../extensions/minimalist-kafka/sample/', import.meta.url));
const TRACE = '0af7651916cd43dd8448eb211c80319c';
const SPAN = 'b7ad6b7169203331';

/** A whole number of the file that a double does not hold is read with every digit, as the extension reads a record's. */
const exact = (_key, value, context) => (typeof value === 'number' && !Number.isSafeInteger(value) &&
  /^-?\d+$/.test(context?.source ?? '') ? BigInt(context.source) : value);
const VECTORS = JSON.parse(readFileSync(VECTORS_FILE, 'utf8'), exact);

/** Bytes as the vector file holds them: {text} when they are UTF-8, {base64} when not. */
function bytes(held) {
  if (held === null || held === undefined) return null;
  return Object.hasOwn(held, 'text') ? Buffer.from(held.text, 'utf8') : Buffer.from(held.base64, 'base64');
}

/** A case's body: {json} is the decoded value, {text} and {base64} are bytes, null is none. */
function body(held) {
  if (held === null || held === undefined) return null;
  return Object.hasOwn(held, 'json') ? held.json : bytes(held);
}

function held(value) {
  if (value === null || value === undefined) return null;
  const text = new TextDecoder('utf-8', { fatal: true });
  try {
    return { text: text.decode(value) };
  } catch {
    return { base64: Buffer.from(value).toString('base64') };
  }
}

const record = (item) => kafka.newRecord({
  topic: item.topic, partition: item.partition, offset: item.offset, timestamp: item.timestamp, key: bytes(item.key),
  headers: (item.headers ?? []).map(([name, value]) => [name, bytes(value)]), value: bytes(item.value)
});

const binding = ({ topic = 'ask-person', group = 'inbox', ttlMs = 30000, flows, json = false, dlqTopic = null } = {}) =>
  new kafka.Binding({ index: 0, topic, group, rules: kafka.RoutingRuleSet.compile(flows ?? ['default -> task://inbox.intake']),
    jsonSerializer: json, ttlMs, dlqTopic });

const policy = (item) => kafka.retryPolicy({ maxRetries: item.max_retries, backoffMs: item.backoff_ms, dlqTimeoutMs: item.dlq_timeout_ms });

/** The message of what a call throws, and its type. */
function refusal(type, call) {
  try {
    call();
  } catch (error) {
    assert.ok(error instanceof type, `a ${type.name} is expected, and this is a ${error?.constructor?.name}: ${error?.message}`);
    return error;
  }
  return assert.fail(`a ${type.name} is expected`);
}

// --- the shared vectors -----------------------------------------------------------------------

test('the vector file is the one the Python twin runs', () => {
  assert.equal(createHash('sha256').update(readFileSync(VECTORS_FILE)).digest('hex'), VECTORS_SHA256,
    "update both packs' pins when the shared file changes");
  assert.equal(VECTORS.contract, 'minimalist-kafka');
  assert.equal(VECTORS.version, 1);
  const counts = Object.fromEntries(Object.entries(VECTORS).filter(([, list]) => Array.isArray(list)).map(([name, list]) => [name, list.length]));
  assert.deepStrictEqual(counts, { load_cases: 67, rule_cases: 17, dataset_cases: 20, trace_cases: 11, format_cases: 5,
    publish_cases: 25, template_cases: 11, plan_cases: 14, producer_cases: 2, probe_cases: 3, protocol_cases: 8,
    pause_cases: 8, delivery_cases: 16 });
});

for (const item of VECTORS.load_cases) {
  test(`adapter file contract: ${item.name}`, () => {
    const load = () => kafka.loadBindings(kafka.readAdapter(item.yaml), item.routes, item.producer_enabled);
    const expect = item.expect;
    if (!Object.hasOwn(expect, 'bindings')) {
      const text = refusal(kafka.KafkaConfigError, load).message;
      if (Object.hasOwn(expect, 'error')) assert.equal(text, expect.error);
      else assert.ok(text.startsWith(expect.error_starts), text);
      return;
    }
    assert.deepStrictEqual(load().map((b) => ({ topic: b.topic, group: b.group, json: b.jsonSerializer, ttl_ms: b.ttlMs,
      dlq_topic: b.dlqTopic, rules: b.rules.rules.length, targets: b.rules.targets().map((target) => target.route) })),
    expect.bindings);
  });
}

for (const item of VECTORS.rule_cases) {
  test(`routing rule contract: ${item.name}`, () => {
    const rules = kafka.RoutingRuleSet.compile(item.flows);
    for (const one of item.records) {
      assert.equal(rules.select(one.headers, body(one.body)).route, one.route, JSON.stringify(one.headers));
    }
  });
}

for (const item of VECTORS.dataset_cases) {
  test(`dataset contract: ${item.name}`, () => {
    const dataset = kafka.toDataset(record(item.record), item.json);
    assert.deepStrictEqual(dataset.header, item.expect.header);
    assert.deepStrictEqual(dataset.metadata, item.expect.metadata);
    assert.deepStrictEqual(dataset.body, body(item.expect.body));
    // a decoded body is a map or a list, and anything else is bytes: never text
    assert.ok(dataset.body === null || typeof dataset.body === 'object');
    assert.deepStrictEqual(Object.keys(dataset), ['header', 'metadata', 'body']);
  });
}

for (const item of VECTORS.trace_cases) {
  test(`traceparent read contract: ${item.name}`, () => {
    const parsed = kafka.parseTraceparent(item.traceparent);
    assert.deepStrictEqual(parsed, item.expect === null ? undefined : [item.expect.trace_id, item.expect.span_id]);
  });
}

for (const item of VECTORS.format_cases) {
  test(`traceparent write contract: ${item.name}`, () => {
    assert.equal(kafka.formatTraceparent(item.trace_id, item.span_id) ?? null, item.expect);
  });
}

for (const item of VECTORS.publish_cases) {
  test(`publish contract: ${item.name}`, () => {
    const trace = item.trace === null ? undefined
      : { route: kafka.NOTIFICATION_ROUTE, traceId: item.trace.trace_id, tracePath: 'POST /api/x', spanId: item.trace.span_id };
    const build = () => kafka.outboundRecord(item.headers, body(item.body), trace);
    const expect = item.expect;
    if (Object.hasOwn(expect, 'error')) {
      const refused = refusal(AppException, build);
      assert.deepStrictEqual([refused.status, refused.message], [expect.status, expect.error]);
      return;
    }
    const out = build();
    assert.equal(out.topic, expect.topic);
    assert.equal(out.partition, expect.partition);
    assert.equal(out.key, null);
    assert.deepStrictEqual(held(out.value), expect.value);
    assert.deepStrictEqual(Object.fromEntries([...out.headers].map(([name, raw]) => [name, held(raw)])), expect.headers);
  });
}

for (const item of VECTORS.template_cases) {
  test(`client template contract: ${item.name}`, () => {
    const config = new AppConfig(undefined, [], mkdtempSync(join(tmpdir(), 'kafka-template-')));
    for (const [key, value] of Object.entries(item.settings)) config.set(key, value);
    const ignored = [];
    const parse = () => kafka.parseTemplate(item.text, item.yaml, (value) => config.resolveProperty(value), (key) => ignored.push(key));
    if (Object.hasOwn(item.expect, 'error')) {
      assert.equal(refusal(kafka.KafkaConfigError, parse).message, item.expect.error);
      return;
    }
    assert.deepStrictEqual(parse(), item.expect.config);
    assert.deepStrictEqual(ignored, item.expect.ignored);
  });
}

for (const item of VECTORS.plan_cases) {
  test(`consumer settings contract: ${item.name}`, () => {
    const before = JSON.stringify(item.template);
    const plan = kafka.consumerPlan(item.template,
      binding({ topic: item.binding.topic, group: item.binding.group, ttlMs: item.binding.ttl_ms }), policy(item.policy));
    assert.deepStrictEqual(plan.config, item.expect.config);
    assert.equal(plan.optimistic, item.expect.optimistic);
    assert.deepStrictEqual(plan.conflicts, item.expect.conflicts);
    assert.equal(plan.shortIntervalMs, item.expect.short_interval_ms);
    // the template itself is left as it was
    assert.equal(JSON.stringify(item.template), before);
  });
}

for (const item of VECTORS.producer_cases) {
  test(`producer settings contract: ${item.name}`, () => assert.deepStrictEqual(kafka.producerConfig(item.template), item.expect));
}

for (const item of VECTORS.probe_cases) {
  test(`probe settings contract: ${item.name}`, () => assert.deepStrictEqual(kafka.probeConfig(item.template), item.expect));
}

for (const item of VECTORS.protocol_cases) {
  test(`consumer protocol refusal contract: ${item.name}`,
    () => assert.equal(kafka.consumerProtocolRejected(item.code, item.reason), item.expect));
}

for (const item of VECTORS.pause_cases) {
  test(`failure pause contract: after failure ${item.failures}`, () => assert.equal(kafka.failurePauseMs(item.failures), item.expect));
}

for (const item of VECTORS.delivery_cases) {
  test(`delivery contract: ${item.name}`, async () => {
    const one = record(item.record);
    const bound = binding({ topic: one.topic, ttlMs: item.ttl_ms, flows: item.flows, json: item.json, dlqTopic: item.dlq_topic });
    const attempts = [];
    const untouched = [];
    const pauses = [];
    const written = [];
    const invoke = async (target, dataset, _record, ttlMs) => {
      const reply = item.answers[Math.min(attempts.length, item.answers.length - 1)];
      attempts.push({ route: target.route, ttl_ms: ttlMs });
      // every attempt gets a dataset of its own: what one attempt changed, the next does not see
      untouched.push(!Object.hasOwn(dataset.header, 'changed-by-the-function'));
      dataset.header['changed-by-the-function'] = 'yes';
      if (reply === 'error') throw new Error('the call failed');
      return reply;
    };
    const write = async (letter, timeoutMs) => {
      written.push({ topic: letter.topic, timeout_ms: timeoutMs, key: held(letter.key), value: held(letter.value),
        headers: Object.fromEntries([...letter.headers].map(([name, raw]) => [name, held(raw)])) });
      if (item.dead_letter === 'failed') throw new Error('the write failed');
    };
    const pause = async (ms) => {
      pauses.push(ms);
      return item.stopping_at_pause !== pauses.length;
    };
    const commit = await kafka.deliver(one, bound, policy(item.policy), invoke, item.dead_letter ? write : undefined, pause);
    assert.equal(commit, item.expect.commit);
    assert.deepStrictEqual(attempts, item.expect.attempts);
    assert.deepStrictEqual(pauses, item.expect.pauses);
    assert.deepStrictEqual(written[0] ?? null, item.expect.dead_letter);
    assert.ok(untouched.every(Boolean));
  });
}

test('a regex that does not compile names its rule', () => {
  const start = "routing rule 'input.header.type(regex: a(b) -> task://a' regex is invalid: ";
  const text = refusal(kafka.KafkaConfigError,
    () => kafka.RoutingRuleSet.compile(['input.header.type(regex: a(b) -> task://a', 'default -> task://b'])).message;
  assert.ok(text.startsWith(start) && text.length > start.length, text);
});

test('a wildcard is matched in one pass', () => {
  // a record's header is someone else's text: a matcher of many stars against a long value that almost matches takes
  // the time of the value's length, where a backtracking match would not end
  const rules = kafka.RoutingRuleSet.compile([`input.header.type(${'a*'.repeat(40)}b) -> task://x`, 'default -> task://y']);
  const started = performance.now();
  assert.equal(rules.select({ type: 'a'.repeat(20000) }, null).route, 'y');
  assert.equal(rules.select({ type: `${'a'.repeat(20000)}b` }, null).route, 'x');
  assert.ok(performance.now() - started < 1000);
});

test('a whole number past the ones a double holds keeps every digit, in and out', () => {
  // the shared file holds no such number: in the Python pack a whole number of any size is one type, and here it
  // is a BigInt, read from a record and written to one
  const text = '{"id":12345678901234567890,"small":7,"fraction":1.5,"negative":-9007199254740993,"list":[9007199254740993,1e21]}';
  const dataset = kafka.toDataset(kafka.newRecord({ topic: 't', partition: 0, offset: 1, timestamp: 1, value: Buffer.from(text) }), true);
  assert.deepStrictEqual(dataset.body, { id: 12345678901234567890n, small: 7, fraction: 1.5, negative: -9007199254740993n,
    list: [9007199254740993n, 1e21] });
  const out = kafka.outboundRecord({ topic: 't' }, dataset.body, undefined);
  assert.equal(out.value.toString(), '{"id":12345678901234567890,"small":7,"fraction":1.5,"negative":-9007199254740993,' +
    '"list":[9007199254740993,1e+21]}');
  // the largest whole number a double holds stays a number
  assert.deepStrictEqual(kafka.bestEffortJson(Buffer.from('[9007199254740991]')), [9007199254740991]);
});

test('a body that holds what is no JSON is refused, and a key without a value is left out', () => {
  const written = (body) => kafka.outboundRecord({ topic: 't' }, body, undefined).value.toString();
  assert.equal(written({ a: undefined, b: null, c: [undefined, 1], d: 'x' }), '{"b":null,"c":[null,1],"d":"x"}');
  // a key named as a property of every object is a key like any other
  assert.equal(written(JSON.parse('{"__proto__":1,"constructor":"c"}')), '{"__proto__":1,"constructor":"c"}');
  const notFinite = 'body cannot be written as JSON - a number that is not finite is no JSON';
  const noJson = (type) => `body cannot be written as JSON - a value of type ${type} is no JSON`;
  const cases = new Map([[{ a: Number.NaN }, notFinite], [{ a: [Infinity] }, notFinite], [{ a: Buffer.from('x') }, noJson('Buffer')],
    [{ a: new Date(0) }, noJson('Date')], [{ a: () => 1 }, noJson('Function')]]);
  for (const [given, message] of cases) {
    const refused = refusal(AppException, () => kafka.outboundRecord({ topic: 't' }, given, undefined));
    assert.deepStrictEqual([refused.status, refused.message], [400, message]);
  }
  // a body that is an object of a class is no map
  const refused = refusal(AppException, () => kafka.outboundRecord({ topic: 't' }, new Date(0), undefined));
  assert.deepStrictEqual([refused.status, refused.message], [400, 'body must be bytes, a map or a list']);
  // a map that is nested without an end is refused and does not exhaust the stack
  const deep = {};
  let at = deep;
  for (let level = 0; level < 100000; level += 1) {
    at.next = {};
    at = at.next;
  }
  const nested = refusal(AppException, () => kafka.outboundRecord({ topic: 't' }, deep, undefined));
  assert.deepStrictEqual([nested.status, nested.message], [400, 'body cannot be written as JSON - the body is nested too deep']);
});

// --- a scripted stand-in for the Kafka client -------------------------------------------------

const tick = () => new Promise((done) => { setImmediate(done); });

/** An error as the client reports one: what it says, its kind, the broker's code when the broker refused, and what it wraps. */
function clientError(message, { code = 'PLT_KFK_NETWORK', apiCode, errors, cause } = {}) {
  const error = cause === undefined ? new Error(message) : new Error(message, { cause });
  error.code = code;
  if (apiCode !== undefined) error.apiCode = apiCode;
  if (errors !== undefined) error.errors = errors;
  return error;
}

/** A refusal of the broker, as the client wraps it: the request that was refused, and inside it the broker's code and text. */
const refusedByBroker = (api, apiCode, text) => clientError(`Received response with error while executing API ${api}`,
  { code: 'PLT_KFK_RESPONSE', errors: [clientError(text, { code: 'PLT_KFK_PROTOCOL', apiCode })] });

/** A cluster that does not answer, as the client says it after its attempts - read with no broker. */
const unreachable = () => clientError('metadata failed 1 times.', { code: 'PLT_KFK_MULTIPLE', errors: [
  clientError('Cannot connect to any broker.', { code: 'PLT_KFK_MULTIPLE', errors: [clientError('Connection to b:9092 failed.')] })] });
const UNREACHABLE = 'metadata failed 1 times. - Cannot connect to any broker. - Connection to b:9092 failed.';

/** A topic that the cluster does not have, as the client says it - read on a broker. */
const unknownTopic = (topic) => clientError(`Unknown topic ${topic}.`, { code: 'PLT_KFK_USER',
  cause: clientError('This server does not host this topic-partition.', { code: 'PLT_KFK_PROTOCOL', apiCode: 3 }) });

/** What the three kinds of client share: an emitter, the metadata of a topic, a close. */
class FakeClient {
  constructor(options) {
    this.options = options;
    this.listeners = new Map();
    this.closed = false;
    this.forced = undefined;
    this.asked = [];
    this.metadataFailure = undefined;
    this.unknown = new Set();   // the topics the cluster does not have
    this.partitions = 3;        // every other topic has this many
  }

  on(name, listener) {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]);
    return this;
  }

  emit(name, ...values) {
    for (const listener of this.listeners.get(name) ?? []) listener(...values);
  }

  async metadata(options) {
    this.asked.push(options);
    await tick();
    if (this.closed) throw clientError('Client is closed.');
    if (this.metadataFailure) throw this.metadataFailure;
    const topics = new Map();
    for (const topic of options.topics) {
      if (this.unknown.has(topic)) throw unknownTopic(topic);
      topics.set(topic, { partitionsCount: this.partitions });
    }
    return { brokers: new Map([[1, { host: 'b', port: 9092 }]]), topics };
  }

  async close(force) {
    this.closed = true;
    this.forced = force;
  }
}

/** The client's producer: a send is answered when the broker has acknowledged the record. */
class FakeProducer extends FakeClient {
  constructor(options) {
    super(options);
    this.produced = [];
    this.failure = undefined;   // the error every send fails with
    this.hold = false;          // true: the acknowledgements are kept back
    this.waiting = [];
  }

  send(options) {
    if (this.closed) return Promise.reject(clientError('Client is closed.'));
    assert.equal(options.messages.length, 1);
    const [message] = options.messages;
    this.produced.push({ topic: message.topic, partition: message.partition ?? null, value: message.value ?? null,
      key: message.key ?? null, headers: Object.fromEntries([...message.headers].map(([name, raw]) => [String(name), raw])),
      sendTimeout: options.sendTimeout });
    return new Promise((done, fail) => {
      const settle = () => (this.failure ? fail(this.failure) : done({ offsets: [{ topic: message.topic, partition: 0, offset: 1n }] }));
      if (this.hold) this.waiting.push({ settle, fail });
      else setImmediate(settle);
    });
  }

  /** The broker acknowledges what was kept back. */
  release() {
    this.hold = false;
    for (const { settle } of this.waiting.splice(0)) settle();
  }

  // read on a broker: this client's close does not wait for a send in flight - 200 of 200 ended as failures
  async close(force) {
    await super.close(force);
    for (const { fail } of this.waiting.splice(0)) fail(clientError('Client is closed.'));
  }
}

/** What a consumer reads from: it hands out what the test scripted, then waits as the client waits for a fetch. */
class FakeStream {
  constructor(consumer) {
    this.consumer = consumer;
    this.closed = false;
    this.wake = undefined;
  }

  async close() {
    this.closed = true;
    this.wake?.();
  }

  async* [Symbol.asyncIterator]() {
    while (!this.closed && !this.consumer.closed) {
      let item = this.consumer.script.shift();
      if (typeof item === 'function') item = item(this.consumer);
      if (item instanceof Error) throw item;
      if (item === undefined || item === null) {
        await new Promise((done) => {
          this.wake = done;
          setTimeout(done, 2);
        });
      } else {
        yield this.consumer.messageOf(item);
      }
    }
  }
}

/** A script entry for a join that fails, where an error by itself is one that ends the reading. */
const atJoin = (error) => ({ join: error });

/** The client's consumer: consume joins the group and gives a stream of messages, each with its own commit. */
class FakeConsumer extends FakeClient {
  constructor(options, script) {
    super(options);
    this.script = script;
    this.consumed = [];
    this.committed = [];
    this.commitFailure = undefined;
    this.streams = [];
  }

  async consume(options) {
    this.consumed.push(options);
    await tick();
    if (this.closed) throw clientError('Client is closed.');
    if (this.script[0]?.join) throw this.script.shift().join;
    this.streams.push(new FakeStream(this));
    return this.streams.at(-1);
  }

  /** A message as the client hands one over: an offset and a time stamp that are a BigInt, no key and no value as undefined. */
  messageOf(item) {
    const entries = item.headers.map(([name, raw]) => [Buffer.from(name), raw]);
    return {
      topic: item.topic, partition: item.partition, offset: BigInt(item.offset), timestamp: BigInt(item.timestamp),
      key: item.key ?? undefined, value: item.value ?? undefined, headers: new Map(entries), headerEntries: entries,
      commit: async () => {
        await tick();
        if (this.commitFailure) throw this.commitFailure;
        this.committed.push({ topic: item.topic, partition: item.partition, offset: item.offset + 1 });
      }
    };
  }
}

/** The client's admin, which the health probe is: one request for the cluster's topics. */
class FakeProbe extends FakeClient {
  constructor(options) {
    super(options);
    this.listed = [];
    this.failure = undefined;
    this.silent = false;   // true: the cluster does not answer
  }

  async listTopics(options) {
    this.listed.push(options);
    await tick();
    if (this.silent) return new Promise(() => {});
    if (this.failure) throw this.failure;
    return ['t0', 't1', '__consumer_offsets'];
  }
}

/** What the three seams built during a test. */
const built = { producers: [], consumers: [], probes: [], scripts: [], probeFailure: undefined, buildFailure: undefined };

const standIns = {
  producer: (options) => {
    built.producers.push(new FakeProducer({ ...options }));
    return built.producers.at(-1);
  },
  consumer: (options) => {
    if (built.buildFailure) throw built.buildFailure;
    built.consumers.push(new FakeConsumer({ ...options }, built.scripts.shift() ?? []));
    return built.consumers.at(-1);
  },
  probe: (options) => {
    if (built.buildFailure) throw built.buildFailure;
    const probe = new FakeProbe({ ...options });
    probe.failure = built.probeFailure;
    built.probes.push(probe);
    return probe;
  }
};

const real = { producer: kafka.clients.producer, consumer: kafka.clients.consumer, probe: kafka.clients.probe };
const paces = { ...kafka.timing };
const settingsOfTest = [];
const environment = new Map();
let lines = [];
let pastWriter;

/** Stand-ins for the client, a limiter and a runtime of their own, and the pauses of a real client shortened to a test's time. */
function standIn() {
  Object.assign(built, { producers: [], consumers: [], probes: [], scripts: [], probeFailure: undefined, buildFailure: undefined });
  Object.assign(kafka.clients, standIns, { repeats: new kafka.Repeats() });
  Object.assign(kafka.timing, { initialFailureBackoffMs: 1, shutdownGraceMs: 2000, topicLookupMs: 5 });
  return kafka.setRuntime(new kafka.Runtime());
}

/** The client itself, with a limiter and a runtime of their own. */
function realClient() {
  Object.assign(kafka.clients, real, { repeats: new kafka.Repeats() });
  Object.assign(kafka.timing, { shutdownGraceMs: 2000 });
  return kafka.setRuntime(new kafka.Runtime());
}

/** Application settings for the length of a test, on the shared configuration. */
function settings(values) {
  for (const [key, value] of Object.entries(values)) {
    appConfig().set(key, value);
    settingsOfTest.push(key);
  }
}

/** An environment variable for the length of a test. */
function environmentOf(values) {
  for (const [name, value] of Object.entries(values)) {
    if (!environment.has(name)) environment.set(name, process.env[name]);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

/** The extension's lines from here on, as [level, text]. */
function listen() {
  lines = [];
  pastWriter ??= setLogWriter((line) => {
    const text = typeof line.message === 'string' ? line.message : JSON.stringify(line.message);
    if (line.source === 'minimalist-kafka') lines.push([line.level, text]);
  });
  return lines;
}

const texts = (level) => lines.filter(([lineLevel]) => level === undefined || lineLevel === level).map(([, text]) => text);

afterEach(async () => {
  await kafka.currentRuntime().shutdown();
  for (const key of settingsOfTest.splice(0)) appConfig().set(key, undefined);
  for (const [name, value] of environment) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  environment.clear();
  if (pastWriter) setLogWriter(pastWriter);
  pastWriter = undefined;
  Object.assign(kafka.timing, paces);
  Object.assign(kafka.clients, real);
});

after(() => defaultRegistry.bus.close());

async function until(condition, ms = 3000) {
  const deadline = performance.now() + ms;
  while (!condition()) {
    assert.ok(performance.now() < deadline, 'the condition did not come true in time');
    await new Promise((done) => { setTimeout(done, 5); });
  }
}

function adapter(text) {
  const path = join(mkdtempSync(join(tmpdir(), 'kafka-adapter-')), 'kafka-flow-adapter.yaml');
  writeFileSync(path, text);
  return `file:${path}`;
}

function fileOf(name, text) {
  const path = join(mkdtempSync(join(tmpdir(), 'kafka-file-')), name);
  writeFileSync(path, text);
  return path;
}

const marker = () => randomUUID().replaceAll('-', '');

// the functions a binding of these tests names; each test reads what its own records left
const SEEN = [];
const ANSWERS = new Map();

defaultRegistry.register('kafka.test.intake', async (headers, dataset) => {
  SEEN.push({ headers, body: dataset, trace: getTrace() });
  const queue = ANSWERS.get(dataset.header.test ?? '');
  const status = queue?.length ? queue.shift() : 200;
  if (status >= 400) throw new AppException(status, 'the function refuses');
  return { ok: true };
}, { instances: 5 });

defaultRegistry.register('kafka.test.other', async (headers, dataset) => {
  SEEN.push({ headers, body: dataset, trace: getTrace(), other: true });
  return null;
}, { instances: 5 });

defaultRegistry.register('kafka.test.slow', async () => {
  await new Promise((done) => { setTimeout(done, 600); });
}, { instances: 2 });

const seen = (mark) => SEEN.filter((item) => item.body.header.test === mark);

const traced = (cid, call) => runWithTrace(
  { route: 'kafka.test.caller', traceId: TRACE, tracePath: 'POST /api/ask', myCorrelationId: cid, spanId: SPAN, annotations: {} }, call);

const outbound = (fields) => ({ topic: 't', value: Buffer.from('v'), headers: new Map(), partition: null, key: null, ...fields });

// --- a template's keys as the client's options ----------------------------------------------

/** The options without the partitioner, which is a function, and whether there is one. */
const withoutPartitioner = ({ partitioner, ...options }) => [options, typeof partitioner];

test("a consumer template's keys are the client's options", () => {
  const { client, stream } = kafka.consumerOptions({
    'bootstrap.servers': ' b1:9092 , b2:9093 ', 'client.id': 'inbox', 'group.id': 'g', 'enable.auto.commit': 'false',
    'group.protocol': 'CLASSIC', 'session.timeout.ms': '45000', 'heartbeat.interval.ms': '3000',
    'partition.assignment.strategy': 'roundrobin', 'max.poll.interval.ms': '300000', 'allow.auto.create.topics': 'true',
    'auto.offset.reset': 'none', 'isolation.level': 'read_uncommitted', 'fetch.min.bytes': '2', 'fetch.max.bytes': '1000000',
    'max.partition.fetch.bytes': '500000', 'fetch.max.wait.ms': '250', 'request.timeout.ms': '20000',
    'socket.connection.setup.timeout.ms': '7000', 'retry.backoff.ms': '200', 'metadata.max.age.ms': '60000',
    'connections.max.idle.ms': '540000' });
  assert.deepStrictEqual(client, { clientId: 'inbox', bootstrapBrokers: ['b1:9092', 'b2:9093'], requestTimeout: 20000,
    connectTimeout: 7000, retryDelay: 200, metadataMaxAge: 60000, connectionsMaxIdle: 540000, groupId: 'g',
    groupProtocol: 'classic', sessionTimeout: 45000, heartbeatInterval: 3000, rebalanceTimeout: 300000, autocreateTopics: true });
  assert.deepStrictEqual(stream, { autocommit: false, mode: 'committed', fallbackMode: 'fail',
    isolationLevel: Client.FetchIsolationLevels.READ_UNCOMMITTED, minBytes: 2, maxBytes: 1000000, maxBytesPerPartition: 500000,
    maxWaitTime: 250 });
  // what a template leaves out is left to the client, but for where a group without an offset begins: Kafka's latest
  const least = kafka.consumerOptions({ 'bootstrap.servers': 'b:9092', 'group.id': 'g' });
  assert.deepStrictEqual(least, { client: { clientId: 'mercury-minimalist-kafka', bootstrapBrokers: ['b:9092'], groupId: 'g',
    groupProtocol: 'classic', autocreateTopics: false }, stream: { autocommit: false, mode: 'committed', fallbackMode: 'latest' } });
});

test("a producer template's keys are the client's options", () => {
  const [options, partitioner] = withoutPartitioner(kafka.producerOptions(kafka.producerConfig({
    'bootstrap.servers': 'b:9092', acks: 'ALL', 'enable.idempotence': 'true', 'compression.type': 'ZSTD', 'linger.ms': '5',
    'batch.size': '32768', retries: '5', 'delivery.timeout.ms': '30000' })));
  assert.deepStrictEqual(options, { clientId: 'mercury-minimalist-kafka', bootstrapBrokers: ['b:9092'], idempotent: true,
    acks: Client.ProduceAcks.ALL, compression: 'zstd', linger: 5, batchMaxBytes: 32768, retries: 5, sendTimeout: 30000,
    autocreateTopics: true });
  assert.equal(partitioner, 'function');
  // idempotence is Kafka's default and needs every replica's acknowledgement: asking for less, without naming it,
  // gives a producer without it, as a Java client decides
  const weaker = (acks) => withoutPartitioner(kafka.producerOptions({ 'bootstrap.servers': 'b:9092', acks }))[0];
  assert.deepStrictEqual([weaker('1').idempotent, weaker('1').acks], [false, Client.ProduceAcks.LEADER]);
  assert.deepStrictEqual([weaker('0').idempotent, weaker('0').acks], [false, Client.ProduceAcks.NO_RESPONSE]);
  assert.deepStrictEqual([weaker('-1').idempotent, weaker('-1').acks], [true, Client.ProduceAcks.ALL]);
  // every send has a deadline, Kafka's two minutes when the template names none
  assert.equal(weaker('all').sendTimeout, 120000);
  assert.equal(Object.hasOwn(kafka.producerOptions({ 'bootstrap.servers': 'b:9092', 'compression.type': 'none' }), 'compression'), false);
});

test("the security settings are the client's TLS and login options", () => {
  const [ca, certificate, key] = [fileOf('ca.pem', 'the authority'), fileOf('client.pem', 'the certificate'), fileOf('client.key', 'the key')];
  const secured = kafka.probeOptions({ 'bootstrap.servers': 'b:9093', 'security.protocol': 'sasl_ssl', 'sasl.mechanism': 'scram-sha-512',
    'sasl.username': 'app', 'sasl.password': 'a-placeholder', 'ssl.ca.location': ca, 'ssl.certificate.location': certificate,
    'ssl.key.location': key, 'ssl.key.password': 'another-placeholder' }, 2000);
  assert.deepStrictEqual(secured, { clientId: 'mercury-minimalist-kafka', bootstrapBrokers: ['b:9093'],
    tls: { ca: Buffer.from('the authority'), cert: Buffer.from('the certificate'), key: Buffer.from('the key'), passphrase: 'another-placeholder' },
    sasl: { mechanism: 'SCRAM-SHA-512', username: 'app', password: 'a-placeholder' }, retries: 0, connectTimeout: 2000, requestTimeout: 2000 });
  // TLS with the trust store of the runtime, and the two switches of what is verified
  assert.deepStrictEqual(kafka.probeOptions({ 'bootstrap.servers': 'b:9093', 'security.protocol': 'SSL' }, 1).tls, {});
  const loose = kafka.probeOptions({ 'bootstrap.servers': 'b:9093', 'security.protocol': 'SSL',
    'enable.ssl.certificate.verification': 'false', 'ssl.endpoint.identification.algorithm': 'none' }, 1).tls;
  assert.equal(loose.rejectUnauthorized, false);
  assert.equal(loose.checkServerIdentity('any-host', {}), undefined);
  // a login without TLS, and TLS settings that a plain protocol does not use
  const plain = kafka.probeOptions({ 'bootstrap.servers': 'b:9092', 'security.protocol': 'SASL_PLAINTEXT', 'sasl.mechanism': 'PLAIN',
    'sasl.username': 'app', 'sasl.password': 'a-placeholder', 'ssl.ca.location': ca }, 1);
  assert.deepStrictEqual([Object.hasOwn(plain, 'tls'), plain.sasl.mechanism], [false, 'PLAIN']);
  assert.equal(Object.hasOwn(kafka.probeOptions({ 'bootstrap.servers': 'b:9092', 'sasl.mechanism': 'PLAIN' }, 1), 'sasl'), false);
});

const KEY = "Kafka client template key '";
const WHOLE_FROM_1 = `must be a whole number from 1 to ${kafka.MAX_TIMER_MS}`;
const consumerKeys = (extra) => () => kafka.consumerOptions({ 'bootstrap.servers': 'b:9092', 'group.id': 'g', ...extra });
const producerKeys = (extra) => () => kafka.producerOptions({ 'bootstrap.servers': 'b:9092', ...extra });
const probeKeys = (extra) => () => kafka.probeOptions({ 'bootstrap.servers': 'b:9092', ...extra }, 1);

// a key that this client is not given, or a value that it cannot be given, stops the start by the key's name - and
// never by the value, which may be a credential
const REFUSED_KEYS = [
  ['a key the client has no option for', consumerKeys({ 'request.timeout.millis': '30000' }),
    `${KEY}request.timeout.millis' is not served by this pack's Kafka client for a consumer`],
  ['a Java trust store', consumerKeys({ 'ssl.truststore.location': '/etc/trust.jks' }),
    `${KEY}ssl.truststore.location' is not served by this pack's Kafka client for a consumer`],
  ['a key of the other kind of client', producerKeys({ 'auto.offset.reset': 'earliest' }),
    `${KEY}auto.offset.reset' is not served by this pack's Kafka client for a producer`],
  ['a setting of librdkafka', producerKeys({ 'queue.buffering.max.ms': '5' }),
    `${KEY}queue.buffering.max.ms' is not served by this pack's Kafka client for a producer`],
  ['no server', () => kafka.consumerOptions({ 'group.id': 'g' }), `${KEY}bootstrap.servers' must name at least one server as host:port`],
  ['a server with a user id and a password', consumerKeys({ 'bootstrap.servers': 'app:a-placeholder@b:9092' }),
    `${KEY}bootstrap.servers' must be a list of host:port, separated by commas`],
  ['a server with a path', consumerKeys({ 'bootstrap.servers': 'b:9092/cluster' }),
    `${KEY}bootstrap.servers' must be a list of host:port, separated by commas`],
  ['a security protocol that is none', probeKeys({ 'security.protocol': 'TLS' }),
    `${KEY}security.protocol' must be one of PLAINTEXT, SSL, SASL_PLAINTEXT, SASL_SSL`],
  ['a login mechanism that needs a token', probeKeys({ 'security.protocol': 'SASL_SSL', 'sasl.mechanism': 'OAUTHBEARER' }),
    `${KEY}sasl.mechanism' must be one of PLAIN, SCRAM-SHA-256, SCRAM-SHA-512`],
  ['a login without a mechanism', probeKeys({ 'security.protocol': 'SASL_SSL', 'sasl.username': 'app', 'sasl.password': 'a-placeholder' }),
    `${KEY}sasl.mechanism' must be one of PLAIN, SCRAM-SHA-256, SCRAM-SHA-512`],
  ['a login without a user id', probeKeys({ 'security.protocol': 'SASL_SSL', 'sasl.mechanism': 'PLAIN', 'sasl.password': 'a-placeholder' }),
    `${KEY}sasl.username' is required with a SASL security protocol`],
  ['a login without a password', probeKeys({ 'security.protocol': 'SASL_SSL', 'sasl.mechanism': 'PLAIN', 'sasl.username': 'app' }),
    `${KEY}sasl.password' is required with a SASL security protocol`],
  ['a file that is not there', probeKeys({ 'security.protocol': 'SSL', 'ssl.ca.location': '/no/such/ca.pem' }),
    `${KEY}ssl.ca.location' names a file that cannot be read`],
  ['a switch that is neither', probeKeys({ 'enable.ssl.certificate.verification': 'maybe' }),
    `${KEY}enable.ssl.certificate.verification' must be true or false`],
  ['a check of the server name that is none', probeKeys({ 'ssl.endpoint.identification.algorithm': 'sometimes' }),
    `${KEY}ssl.endpoint.identification.algorithm' must be one of https, none`],
  ['a wait that is no number', consumerKeys({ 'request.timeout.ms': 'soon' }), `${KEY}request.timeout.ms' ${WHOLE_FROM_1}`],
  ['a wait of nothing', consumerKeys({ 'request.timeout.ms': '0' }), `${KEY}request.timeout.ms' ${WHOLE_FROM_1}`],
  ['a consumer without a group', () => kafka.consumerOptions({ 'bootstrap.servers': 'b:9092' }), `${KEY}group.id' is required`],
  ['a commit by the client', consumerKeys({ 'enable.auto.commit': 'true' }),
    `${KEY}enable.auto.commit' must be false - a binding commits an offset after its function has returned`],
  ['a group protocol that is none', consumerKeys({ 'group.protocol': 'auto' }), `${KEY}group.protocol' must be one of classic, consumer`],
  ['the consumer protocol with a session timeout of the client', consumerKeys({ 'group.protocol': 'consumer', 'session.timeout.ms': '45000' }),
    `${KEY}session.timeout.ms' cannot be used with group.protocol=consumer`],
  ['an assignor this client has not', consumerKeys({ 'partition.assignment.strategy': 'range' }),
    `${KEY}partition.assignment.strategy' must be one of roundrobin`],
  ['a reset that is none', consumerKeys({ 'auto.offset.reset': 'smallest' }), `${KEY}auto.offset.reset' must be one of earliest, latest, none`],
  ['an isolation level that is none', consumerKeys({ 'isolation.level': 'serializable' }),
    `${KEY}isolation.level' must be one of read_committed, read_uncommitted`],
  ['acknowledgements that are none', producerKeys({ acks: '2' }), `${KEY}acks' must be one of all, -1, 0, 1`],
  ['idempotence with fewer acknowledgements', producerKeys({ acks: '1', 'enable.idempotence': 'true' }),
    `${KEY}acks' must be all when enable.idempotence is true`],
  ['a codec that is none', producerKeys({ 'compression.type': 'brotli' }), `${KEY}compression.type' must be one of none, gzip, snappy, lz4, zstd`],
  ['a partitioner of librdkafka', producerKeys({ partitioner: 'consistent_random' }), `${KEY}partitioner' must be one of murmur2_random`],
  ['a deadline of nothing', producerKeys({ 'delivery.timeout.ms': '0' }), `${KEY}delivery.timeout.ms' ${WHOLE_FROM_1}`]
];

for (const [name, read, text] of REFUSED_KEYS) {
  test(`a template key that cannot be used is refused by its name: ${name}`, () => {
    const said = refusal(kafka.KafkaConfigError, read).message;
    assert.equal(said, text);
    assert.ok(!said.includes('a-placeholder'), 'the refusal names the key and not its value');
  });
}

test('a key goes to the partition a Java client sends it to, and a record without one to any', () => {
  // the Java client's partitions for these twelve keys on a topic of three - its murmur2 of the key, made
  // positive, modulo three - which a client with that hash chose on a broker, and which this client chose there
  const java = [1, 0, 2, 2, 0, 2, 2, 1, 1, 0, 2, 1];
  const { partitioner } = kafka.producerOptions({ 'bootstrap.servers': 'b:9092' });
  // the client takes the partitioner's number modulo the topic's partitions
  assert.deepStrictEqual(java.map((_p, n) => partitioner({ topic: 't' }, Buffer.from(`key-${n}`)) % 3), java);
  const chosen = new Set(Array.from({ length: 200 }, () => partitioner({ topic: 't' }, undefined) % 3));
  assert.deepStrictEqual([...chosen].sort((a, b) => a - b), [0, 1, 2]);
  assert.ok(Array.from({ length: 200 }, () => partitioner({ topic: 't' }, undefined)).every((n) => Number.isSafeInteger(n) && n >= 0));
});

test('what a client error says is read through what it wraps', () => {
  // an error of one text is its text, and one without a text is its type
  assert.equal(kafka.reasonOf(new Error('the write failed')), 'the write failed');
  assert.equal(kafka.reasonOf(new TypeError('')), 'TypeError');
  assert.equal(kafka.reasonOf('a text that was thrown'), 'string');
  assert.equal(kafka.codeOf(new Error('no code')), undefined);
  // a refusal of the broker: the request, the broker's text, and the broker's code
  const refused = refusedByBroker('ConsumerGroupHeartbeat(v1)', 35, 'The version of API is not supported.');
  assert.equal(kafka.reasonOf(refused), 'Received response with error while executing API ConsumerGroupHeartbeat(v1) - ' +
    'The version of API is not supported.');
  assert.equal(kafka.codeOf(refused), 35);
  // four attempts that failed alike are said once, and of a long chain the first text and the last two
  const attempt = () => clientError('Cannot connect to any broker.', { code: 'PLT_KFK_MULTIPLE', errors: [
    clientError('Connection to b:9092 failed.', { cause: clientError('connect ECONNREFUSED b:9092', { code: 'ECONNREFUSED' }) })] });
  const tried = clientError('Listing topics failed.', { code: 'PLT_KFK_MULTIPLE', errors: [
    clientError('metadata failed 4 times.', { code: 'PLT_KFK_MULTIPLE', errors: [attempt(), attempt(), attempt(), attempt()] })] });
  assert.equal(kafka.reasonOf(tried), 'Listing topics failed. - Connection to b:9092 failed. - connect ECONNREFUSED b:9092');
  assert.equal(kafka.codeOf(tried), undefined);
  assert.equal(kafka.codeOf(unknownTopic('t')), 3);
  // an error that holds itself ends, and a reason is no longer than a line may be
  const circular = clientError('around');
  circular.errors = [circular];
  circular.cause = circular;
  assert.equal(kafka.reasonOf(circular), 'around');
  assert.equal(kafka.reasonOf(new Error('x'.repeat(1000))).length, 300);
});

test("the clients are the client's own, built from the options and nothing else", async () => {
  realClient();
  const options = { clientId: 'kinds', bootstrapBrokers: ['127.0.0.1:9'] };
  const made = [real.producer(options), real.consumer({ ...options, groupId: 'g' }), real.probe(options)];
  try {
    assert.ok(made[0] instanceof Client.Producer);
    assert.ok(made[1] instanceof Client.Consumer);
    assert.ok(made[2] instanceof Client.Admin);
  } finally {
    // a client that never reached a cluster closes at once
    await Promise.all([made[0].close(), made[1].close(true), made[2].close()]);
  }
});

// --- the publisher ----------------------------------------------------------------------------

test('the publisher hands a record over and reports its delivery', async () => {
  standIn();
  const publisher = new kafka.Publisher({ 'bootstrap.servers': 'b:9092' });
  const producer = built.producers[0];
  try {
    const reported = [];
    await publisher.publish(outbound({ headers: new Map([['type', Buffer.from('question')]]), partition: 2, key: Buffer.from('k') }),
      (failure) => reported.push(failure));
    await until(() => reported.length === 1);
    assert.deepStrictEqual(reported, [undefined]);
    assert.deepStrictEqual(producer.produced, [{ topic: 't', partition: 2, value: Buffer.from('v'), key: Buffer.from('k'),
      headers: { type: Buffer.from('question') }, sendTimeout: undefined }]);
    // a record without a partition leaves the choice to the partitioner, and one without a value has none
    await publisher.publish(outbound({ value: null }));
    assert.equal(producer.produced[1].partition, null);
    assert.equal(producer.produced[1].value, null);
    // before each record the topic's partitions are asked for, and a topic that is not there may be created
    const asked = { topics: ['t'], autocreateTopics: true, retries: 3 };
    assert.deepStrictEqual(producer.asked, [asked, asked]);
    await until(() => publisher.inFlight.size === 0);
  } finally {
    await publisher.close();
  }
  const [options, partitioner] = withoutPartitioner(producer.options);
  assert.deepStrictEqual(options, { clientId: 'mercury-minimalist-kafka', bootstrapBrokers: ['b:9092'], idempotent: true,
    acks: Client.ProduceAcks.ALL, sendTimeout: 120000, autocreateTopics: true });
  assert.equal(partitioner, 'function');
  assert.equal(producer.closed, true);
});

test('a delivery that fails is logged once and reported', async () => {
  standIn();
  const publisher = new kafka.Publisher({ 'bootstrap.servers': 'b:9092' });
  try {
    built.producers[0].failure = clientError('Producing messages timed out after 120000 ms.');
    const reported = [];
    listen();
    await publisher.publish(outbound({ topic: 'orders' }), (failure) => reported.push(failure));
    await until(() => reported.length === 1);
    // a caller that gave no callback: the line is still written
    await publisher.publish(outbound({ topic: 'orders' }));
    await until(() => texts('WARN').filter((text) => text.includes('delivery to orders failed')).length === 2);
    assert.deepStrictEqual(reported, ['Producing messages timed out after 120000 ms.']);
    await assert.rejects(publisher.publishConfirmed(outbound({ topic: 'orders' }), 2000),
      (error) => error instanceof kafka.DeliveryFailed && error.message === 'Producing messages timed out after 120000 ms.');
    assert.equal(publisher.inFlight.size, 0);
  } finally {
    await publisher.close();
  }
});

test('a record for a partition that the topic does not have is refused', async () => {
  // read on a broker: this client takes a partition modulo the topic's partitions, so partition 9 of 3 was written
  // to partition 0
  standIn();
  const publisher = new kafka.Publisher({ 'bootstrap.servers': 'b:9092' });
  try {
    await assert.rejects(publisher.publish(outbound({ partition: 3 })), (error) => error instanceof AppException &&
      error.status === 500 && error.message === 'Kafka delivery failed - partition 3 is not one of the 3 of topic t');
    assert.deepStrictEqual(built.producers[0].produced, []);
    assert.equal(publisher.inFlight.size, 0, 'a record that was not handed over waits for no acknowledgement');
    await publisher.publish(outbound({ partition: 2 }));
    assert.equal(built.producers[0].produced[0].partition, 2);
  } finally {
    await publisher.close();
  }
});

test('a topic that the broker has not and does not create, and a cluster that does not answer, are told apart', async () => {
  standIn();
  const publisher = new kafka.Publisher({ 'bootstrap.servers': 'b:9092' });
  const producer = built.producers[0];
  try {
    listen();
    // the broker answered and refused: a delivery that failed
    producer.unknown.add('none');
    await assert.rejects(publisher.publish(outbound({ topic: 'none' })), (error) => error instanceof AppException &&
      error.status === 500 && error.message === 'Kafka delivery failed - Unknown topic none. - This server does not host this topic-partition.');
    // the cluster did not answer: the caller may try again
    producer.metadataFailure = unreachable();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await assert.rejects(publisher.publish(outbound()), (error) => error instanceof AppException && error.status === 503 &&
        error.message === `Kafka producer cannot reach the cluster - ${UNREACHABLE}`);
    }
    assert.deepStrictEqual(producer.produced, [], 'nothing is handed to a client that cannot reach its cluster');
    // one line for each kind of failure, however many records it meets
    assert.deepStrictEqual(lines, [
      ['WARN', 'Kafka delivery to none failed - Unknown topic none. - This server does not host this topic-partition.'],
      ['WARN', `Kafka delivery to t failed - ${UNREACHABLE}`]]);
    // the cluster is back: the same client publishes
    producer.metadataFailure = undefined;
    await publisher.publishConfirmed(outbound(), 2000);
    assert.equal(producer.produced.length, 1);
    assert.equal(built.producers.length, 1);
  } finally {
    await publisher.close();
  }
});

test('a confirmed publish waits for the acknowledgement and no longer', async () => {
  standIn();
  const publisher = new kafka.Publisher({ 'bootstrap.servers': 'b:9092' });
  const producer = built.producers[0];
  try {
    producer.hold = true;
    await assert.rejects(publisher.publishConfirmed(outbound(), 50),
      (error) => error instanceof kafka.DeliveryFailed && error.message === 'no acknowledgement in 50 ms');
    // the record's deadline is the client's too, so that the client stops trying when the caller has given up
    assert.equal(producer.produced[0].sendTimeout, 50);
    producer.release();
    await publisher.publishConfirmed(outbound(), 2000);
    // a publish that is refused before the record is handed over fails the confirmed publish with its reason
    producer.unknown.add('none');
    await assert.rejects(publisher.publishConfirmed(outbound({ topic: 'none' }), 2000),
      (error) => error instanceof AppException && error.status === 500);
  } finally {
    await publisher.close();
  }
});

test('closing the publisher waits for what is on its way', async () => {
  // read on a broker: the client's own close ends a send in flight as a failure, so the publisher waits first
  standIn();
  const publisher = new kafka.Publisher({ 'bootstrap.servers': 'b:9092' });
  const producer = built.producers[0];
  producer.hold = true;
  const reported = [];
  await publisher.publish(outbound(), (failure) => reported.push(failure));
  listen();
  const closing = publisher.close();
  await new Promise((done) => { setTimeout(done, 40); });
  assert.equal(producer.closed, false, 'the client was closed while a record was on its way');
  producer.release();
  await closing;
  await publisher.close();   // a second close does nothing
  assert.deepStrictEqual(reported, [undefined]);
  assert.equal(producer.closed, true);
  assert.deepStrictEqual(texts(), ['Kafka producer closed - buffered records delivered']);
  await assert.rejects(publisher.publish(outbound()),
    (error) => error instanceof AppException && error.status === 503 && error.message === 'Kafka producer is closed');
});

test('a record that is not acknowledged within the grace is counted', async () => {
  standIn();
  kafka.timing.shutdownGraceMs = 1000;
  const publisher = new kafka.Publisher({ 'bootstrap.servers': 'b:9092' });
  built.producers[0].hold = true;
  const reported = [];
  await publisher.publish(outbound({ topic: 'orders' }), (failure) => reported.push(failure));
  listen();
  await publisher.close();
  await until(() => reported.length === 1);
  assert.deepStrictEqual(reported, ['Client is closed.']);
  assert.deepStrictEqual(lines.filter(([, text]) => text.startsWith('Kafka producer closed')),
    [['WARN', 'Kafka producer closed after 1 s grace - 1 message(s) undelivered']]);
});

// --- simple.kafka.notification ----------------------------------------------------------------

test('the notification answers when the broker has acknowledged', async () => {
  const runtime = standIn();
  await runtime.start();
  const producer = built.producers[0];
  producer.hold = true;
  let answered = false;
  const call = traced('txn-9', () => new PostOffice().request(kafka.NOTIFICATION_ROUTE, { type: 'question', id: 7 },
    { headers: { topic: 'ask-person', type: 'question' }, timeoutMs: 5000 }));
  call.then(() => { answered = true; });
  await until(() => producer.produced.length === 1);
  await new Promise((done) => { setTimeout(done, 50); });
  assert.equal(answered, false, 'answered before the broker acknowledged');
  producer.release();
  const reply = await call;
  assert.equal(reply.getStatus(), 200);
  assert.equal(reply.body ?? null, null);
  const sent = producer.produced[0];
  assert.equal(sent.topic, 'ask-person');
  assert.equal(sent.value.toString(), '{"type":"question","id":7}');
  assert.equal(sent.headers.type.toString(), 'question');
  assert.equal(sent.headers.cid.toString(), 'txn-9');
  // the traceparent is this function's own span on the caller's trace, never the caller's span
  const [traceId, spanId] = kafka.parseTraceparent(sent.headers.traceparent.toString());
  assert.equal(traceId, TRACE);
  assert.notEqual(spanId, SPAN);
  assert.deepStrictEqual(new Set(Object.keys(sent.headers)), new Set(['type', 'cid', 'traceparent']));
  // the answer is the function's own: its route, its span and the time until the delivery was known
  assert.equal(reply.sender, kafka.NOTIFICATION_ROUTE);
  assert.equal(reply.spanId, spanId);
  assert.ok(reply.execTime >= 40, `the answer's time is the time until the acknowledgement, and this is ${reply.execTime} ms`);
});

test('the notification answers a failed delivery as an error', async () => {
  const runtime = standIn();
  await runtime.start();
  built.producers[0].failure = refusedByBroker('Produce(v11)', 29, 'Topic authorization failed.');
  const reply = await new PostOffice().request(kafka.NOTIFICATION_ROUTE, Buffer.from('bytes'),
    { headers: { topic: 'orders' }, timeoutMs: 5000 });
  assert.equal(reply.getStatus(), 500);
  assert.equal(reply.body, 'Kafka delivery failed - Received response with error while executing API Produce(v11) - ' +
    'Topic authorization failed.');
  assert.equal(built.producers[0].produced[0].value.toString(), 'bytes');
});

test('the notification says that the cluster does not answer', async () => {
  const runtime = standIn();
  await runtime.start();
  built.producers[0].metadataFailure = unreachable();
  const reply = await new PostOffice().request(kafka.NOTIFICATION_ROUTE, { a: 1 }, { headers: { topic: 'orders' }, timeoutMs: 5000 });
  assert.deepStrictEqual([reply.getStatus(), reply.body], [503, `Kafka producer cannot reach the cluster - ${UNREACHABLE}`]);
  assert.deepStrictEqual(built.producers[0].produced, []);
});

test('the notification refuses what the caller got wrong', async () => {
  const runtime = standIn();
  await runtime.start();
  const po = new PostOffice();
  let reply = await po.request(kafka.NOTIFICATION_ROUTE, { a: 1 }, { headers: { type: 'question' } });
  assert.deepStrictEqual([reply.getStatus(), reply.body], [400, "Missing 'topic' header"]);
  reply = await po.request(kafka.NOTIFICATION_ROUTE, 'text', { headers: { topic: 't' } });
  assert.deepStrictEqual([reply.getStatus(), reply.body], [400, 'body must be bytes, a map or a list']);
  assert.deepStrictEqual(built.producers[0].produced, []);
  assert.deepStrictEqual(built.producers[0].asked, [], 'the cluster is not asked about a record that is refused');
});

test('the notification says that the producer is disabled', async () => {
  const runtime = standIn();
  settings({ 'kafka.producer.enabled': 'false' });
  await runtime.start();
  assert.deepStrictEqual(built.producers, []);
  const po = new PostOffice();
  let reply = await po.request(kafka.NOTIFICATION_ROUTE, { a: 1 }, { headers: { topic: 't' } });
  assert.deepStrictEqual([reply.getStatus(), reply.body],
    [500, 'Kafka producer is disabled (kafka.producer.enabled=false); cannot publish']);
  // what the caller got wrong is said first
  reply = await po.request(kafka.NOTIFICATION_ROUTE, { a: 1 }, { headers: {} });
  assert.deepStrictEqual([reply.getStatus(), reply.body], [400, "Missing 'topic' header"]);
});

test('the notification before the start says so', async () => {
  standIn();
  const reply = await new PostOffice().request(kafka.NOTIFICATION_ROUTE, { a: 1 }, { headers: { topic: 't' } });
  assert.deepStrictEqual([reply.getStatus(), reply.body], [503, 'Kafka producer is not started']);
});

test('a notification without a reply address is published and not answered', async () => {
  const runtime = standIn();
  await runtime.start();
  const reply = await new PostOffice().send(kafka.NOTIFICATION_ROUTE, [1, 2], { headers: { topic: 'notify-person' } });
  assert.equal(reply.getStatus(), 202);
  await until(() => built.producers[0].produced.length === 1);
  assert.equal(built.producers[0].produced[0].value.toString(), '[1,2]');
  assert.deepStrictEqual(built.producers[0].produced[0].headers, {});
});

test('the functions are registered as the engines register them', () => {
  const notification = defaultRegistry.get(kafka.NOTIFICATION_ROUTE);
  const health = defaultRegistry.get(kafka.HEALTH_ROUTE);
  assert.deepStrictEqual([notification.instances, notification.interceptor, notification.isPrivate], [5, true, false]);
  assert.deepStrictEqual([health.instances, health.interceptor, health.isPrivate], [5, false, true]);
});

// --- a binding's consumer ---------------------------------------------------------------------

// what the client says when the broker does not offer the consumer protocol: the heartbeat of that protocol refused
// with the broker's code for a version that it does not know - read on a broker with the protocol switched off
const NO_CONSUMER_PROTOCOL = 'Received response with error while executing API ConsumerGroupHeartbeat(v1) - ' +
  'The version of API is not supported.';
const noConsumerProtocol = () => refusedByBroker('ConsumerGroupHeartbeat(v1)', 35, 'The version of API is not supported.');

const ADAPTER = `
consumer:
  - topic: 'ask-person'
    group: 'inbox-dashboard'
    serializer: 'json'
    ttl: '2s'
    dlq-topic: 'ask-person-dlq'
    flows:
      - 'input.header.type(question) -> task://kafka.test.intake'
      - 'default -> task://kafka.test.other'
`;
const ONE_TOPIC = "consumer:\n  - topic: 'a'\n    flows: ['default -> task://kafka.test.other']\n";

/** A message as a test scripts one: the stand-in hands it over in the client's form. */
const message = (topic, value, headers = [], fields = {}) => ({
  topic, partition: 0, offset: 0, timestamp: 1766534400000, key: null, value: value === null ? null : Buffer.from(value),
  headers: headers.map(([name, raw]) => [name, Buffer.from(raw)]), ...fields
});

function question(mark, offset = 7, traceparent = true) {
  const headers = [['type', 'question'], ['test', mark]];
  if (traceparent) headers.push(['traceparent', `00-${TRACE}-${SPAN}-01`], ['cid', 'c-1']);
  return message('ask-person', '{"type":"question","id":7}', headers, { key: Buffer.from('k-1'), offset });
}

/** The position a commit names after a message: the offset of the record that comes next. */
const after1 = (one) => ({ topic: one.topic, partition: one.partition, offset: one.offset + 1 });

/** The consumers the next ones of a test are: each is given to `prepare` with its number before the binding has it. */
function eachConsumer(prepare) {
  const first = kafka.clients.consumer;
  kafka.clients.consumer = (options) => {
    const consumer = first(options);
    prepare(consumer, built.consumers.length);
    return consumer;
  };
}

test('a record reaches its function and is committed after it', async () => {
  const runtime = standIn();
  const mark = marker();
  const one = question(mark);
  built.scripts.push([one]);
  settings({ 'yaml.kafka.flow.adapter': adapter(ADAPTER) });
  listen();
  await runtime.start();
  const consumer = built.consumers[0];
  await until(() => consumer.committed.length === 1);
  assert.deepStrictEqual(consumer.committed, [after1(one)]);
  const reached = seen(mark);
  assert.equal(reached.length, 1);
  // the client's offset and time stamp are a BigInt, and the dataset's are the numbers the engines give
  assert.deepStrictEqual(reached[0].body, {
    header: { type: 'question', test: mark, traceparent: `00-${TRACE}-${SPAN}-01`, cid: 'c-1' },
    metadata: { topic: 'ask-person', partition: 0, offset: 7, timestamp: 1766534400000, key: 'k-1' },
    body: { type: 'question', id: 7 } });
  // the call continues the publisher's trace as a child of its span, under the record's correlation id
  const trace = reached[0].trace;
  assert.equal(trace.traceId, TRACE);
  assert.equal(trace.tracePath, 'KAFKA /ask-person');
  assert.equal(trace.parentSpanId, SPAN);
  assert.equal(reached[0].headers.my_correlation_id, 'c-1');
  // the binding asks for its topic once, without another try, then joins and reads from the group's offset
  assert.deepStrictEqual(consumer.asked, [{ topics: ['ask-person'], autocreateTopics: false, retries: 0, forceUpdate: true }]);
  assert.deepStrictEqual(consumer.consumed, [{ autocommit: false, mode: 'committed', fallbackMode: 'earliest', topics: ['ask-person'] }]);
  assert.equal(consumer.options.groupId, 'inbox-dashboard');
  assert.equal(consumer.options.groupProtocol, 'consumer');
  assert.equal(consumer.options.rebalanceTimeout, 300000);
  assert.equal(consumer.options.autocreateTopics, false);
  assert.ok(texts('INFO').includes("Kafka flow adapter binding: topic 'ask-person' -> second-level routing (1 rules + default) " +
    "(consumer group 'inbox-dashboard', serializer 'json', task ttl 2s, dlq-topic 'ask-person-dlq')"), texts().join('\n'));
});

test('a record without a traceparent starts a trace', async () => {
  const runtime = standIn();
  const mark = marker();
  built.scripts.push([question(mark, 1, false), question(mark, 2, false)]);
  settings({ 'yaml.kafka.flow.adapter': adapter(ADAPTER) });
  await runtime.start();
  await until(() => built.consumers[0].committed.length === 2);
  const traces = seen(mark).map((item) => item.trace);
  assert.ok(traces.every((trace) => trace.traceId.length === 32 && trace.parentSpanId === undefined));
  assert.notEqual(traces[0].traceId, traces[1].traceId);
  const cids = seen(mark).map((item) => item.headers.my_correlation_id);
  assert.ok(cids.every((cid) => cid.length === 32));
  assert.notEqual(cids[0], cids[1]);
});

test('the default rule takes what no rule matches', async () => {
  const runtime = standIn();
  const mark = marker();
  built.scripts.push([message('ask-person', 'not json', [['type', 'answer'], ['test', mark]])]);
  settings({ 'yaml.kafka.flow.adapter': adapter(ADAPTER) });
  await runtime.start();
  await until(() => built.consumers[0].committed.length === 1);
  const reached = seen(mark);
  assert.deepStrictEqual(reached.map((item) => item.other), [true]);
  assert.deepStrictEqual(reached[0].body.body, Buffer.from('not json'));
  assert.equal(Object.hasOwn(reached[0].body.metadata, 'key'), false);
});

test('a record as the client hands it over: a header written twice, an empty one, no key and no value', () => {
  // read on a broker: the entries keep a header that was written twice, an empty value is an empty buffer, and a
  // record without a key or a value has undefined there
  const pair = (name, text) => [Buffer.from(name), Buffer.from(text)];
  const entries = [pair('a', '1'), pair('a', '2'), pair('empty', '')];
  const record = kafka.recordOf({ topic: 't', partition: 1, offset: 9007199254740993n, timestamp: 1766534400000n, key: undefined,
    value: undefined, headers: new Map(entries), headerEntries: entries });
  assert.deepStrictEqual(record, kafka.newRecord({ topic: 't', partition: 1, offset: Number(9007199254740993n), timestamp: 1766534400000,
    key: null, headers: [['a', Buffer.from('1')], ['a', Buffer.from('2')], ['empty', Buffer.alloc(0)]], value: null }));
  assert.equal(typeof record.offset, 'number');
});

test('a failure is retried and then dead-lettered before the commit', async () => {
  const runtime = standIn();
  const mark = marker();
  ANSWERS.set(mark, [500, 503, 422]);
  const one = question(mark);
  built.scripts.push([one]);
  settings({ 'yaml.kafka.flow.adapter': adapter(ADAPTER), 'kafka.flow.max.retries': 2, 'kafka.flow.retry.backoff.ms': 1,
    'kafka.dlq.timeout.ms': 1500 });
  listen();
  await runtime.start();
  await until(() => built.consumers[0].committed.length === 1);
  assert.equal(seen(mark).length, 3);
  const letters = built.producers[0].produced;
  assert.equal(letters.length, 1);
  assert.equal(letters[0].topic, 'ask-person-dlq');
  assert.equal(letters[0].partition, null);
  assert.equal(letters[0].key.toString(), 'k-1');
  assert.equal(letters[0].value.toString(), '{"type":"question","id":7}');
  // the dead letter's deadline is the client's too
  assert.equal(letters[0].sendTimeout, 1500);
  assert.deepStrictEqual(Object.fromEntries(Object.entries(letters[0].headers).map(([name, raw]) => [name, raw.toString()])), {
    type: 'question', test: mark, traceparent: `00-${TRACE}-${SPAN}-01`, cid: 'c-1', 'dlq.origin.topic': 'ask-person',
    'dlq.error': "task 'kafka.test.intake' returned status 422" });
  const written = texts();
  assert.ok(written.includes("task 'kafka.test.intake' failed for a 'ask-person' message (attempt 1/2); retrying - " +
    "task 'kafka.test.intake' returned status 500"));
  assert.ok(written.includes("'ask-person' offset 7 is on the dead-letter topic ask-person-dlq"));
  // a function's own refusal text is in no line of the adapter and in no header of the dead letter
  assert.ok(!written.some((text) => text.includes('the function refuses')));
});

test('a function that does not answer in time is a failure', async () => {
  const runtime = standIn();
  built.scripts.push([message('slow-topic', 'x')]);
  settings({ 'yaml.kafka.flow.adapter': adapter("consumer:\n  - topic: 'slow-topic'\n    ttl: '100ms'\n    dlq-topic: 'slow-dlq'\n" +
    "    flows: ['default -> task://kafka.test.slow']\n"), 'kafka.flow.max.retries': 0 });
  await runtime.start();
  await until(() => built.consumers[0].committed.length === 1);
  assert.equal(built.producers[0].produced[0].headers['dlq.error'].toString(), "task 'kafka.test.slow' returned status 408");
});

test('a failure without a dead-letter topic is dropped loudly', async () => {
  const runtime = standIn();
  const mark = marker();
  ANSWERS.set(mark, [500]);
  built.scripts.push([question(mark, 11)]);
  settings({ 'yaml.kafka.flow.adapter': adapter("consumer:\n  - topic: 'ask-person'\n    flows: ['default -> task://kafka.test.intake']\n"),
    'kafka.flow.max.retries': 0 });
  listen();
  await runtime.start();
  await until(() => built.consumers[0].committed.length === 1);
  assert.deepStrictEqual(built.producers[0].produced, []);
  assert.deepStrictEqual(texts('ERROR'), ["DATA LOSS: no dlq-topic configured; dropping 'ask-person' offset 11 after a failure " +
    "(set dlq-topic to retain failed messages) - task 'kafka.test.intake' returned status 500"]);
});

test('a commit that fails is a line and the binding goes on', async () => {
  const runtime = standIn();
  const mark = marker();
  const [first, second] = [question(mark, 1), question(mark, 2)];
  built.scripts.push([
    (consumer) => {
      consumer.commitFailure = refusedByBroker('OffsetCommit(v9)', 27, 'The group is rebalancing, so a rejoin is needed.');
      return first;
    },
    (consumer) => {
      consumer.commitFailure = undefined;
      return second;
    }]);
  settings({ 'yaml.kafka.flow.adapter': adapter(ADAPTER) });
  listen();
  await runtime.start();
  await until(() => built.consumers[0].committed.length === 1);
  assert.deepStrictEqual(built.consumers[0].committed, [after1(second)]);
  assert.equal(seen(mark).length, 2);
  assert.equal(built.consumers.length, 1, 'the binding keeps its consumer');
  assert.ok(texts('WARN').includes('Offset commit for ask-person failed; records will redeliver - Received response with error ' +
    'while executing API OffsetCommit(v9) - The group is rebalancing, so a rejoin is needed.'), texts().join('\n'));
});

test('auto falls back to the classic protocol once', async () => {
  const runtime = standIn();
  const mark = marker();
  built.scripts.push([atJoin(noConsumerProtocol())], [atJoin(noConsumerProtocol())], [question(mark)]);
  settings({ 'yaml.kafka.flow.adapter': adapter(ADAPTER) });
  listen();
  await runtime.start();
  await until(() => built.consumers.length === 3 && built.consumers[2].committed.length === 1);
  const [first, second, third] = built.consumers;
  assert.deepStrictEqual([first.options.groupProtocol, first.closed, first.forced], ['consumer', true, true]);
  assert.deepStrictEqual([second.options.groupProtocol, second.consumed.map((asked) => asked.topics)], ['classic', [['ask-person']]]);
  // the same refusal a second time is a fault like any other: a pause and a new consumer, still classic
  assert.deepStrictEqual([second.closed, third.options.groupProtocol], [true, 'classic']);
  const written = texts();
  assert.deepStrictEqual(written.filter((text) => text.includes("group.protocol=auto resolved to classic for topic 'ask-person'")), [
    "group.protocol=auto resolved to classic for topic 'ask-person' - the broker does not support the consumer rebalance " +
    `protocol (${NO_CONSUMER_PROTOCOL}); rejoining with the classic protocol`]);
  assert.deepStrictEqual(texts('ERROR'), ['Kafka flow consumer for ask-person caught an error (failure #1); pausing 1 ms before ' +
    `it continues - ${NO_CONSUMER_PROTOCOL}`]);
});

test('the refusal of the consumer protocol is found inside the error of a call that was tried again', async () => {
  const runtime = standIn();
  const mark = marker();
  const tried = clientError('consumerGroupHeartbeat failed 4 times.', { code: 'PLT_KFK_MULTIPLE',
    errors: [noConsumerProtocol(), noConsumerProtocol(), noConsumerProtocol(), noConsumerProtocol()] });
  built.scripts.push([atJoin(tried)], [question(mark)]);
  settings({ 'yaml.kafka.flow.adapter': adapter(ADAPTER) });
  listen();
  await runtime.start();
  await until(() => built.consumers.length === 2 && built.consumers[1].committed.length === 1);
  await new Promise((done) => { setTimeout(done, 80); });
  assert.equal(built.consumers.length, 2, 'one fallback, and no consumer after it');
  assert.deepStrictEqual(built.consumers.map((consumer) => consumer.options.groupProtocol), ['consumer', 'classic']);
  assert.equal(texts().filter((text) => text.includes('resolved to classic')).length, 1);
  assert.deepStrictEqual(texts().filter((text) => text.includes('caught an error')), []);
});

test('a protocol the template names is not changed', async () => {
  const runtime = standIn();
  const template = fileOf('consumer.properties', 'bootstrap.servers=b:9092\ngroup.protocol=consumer\nkey.deserializer=x.Y\n');
  built.scripts.push([atJoin(noConsumerProtocol())]);
  settings({ 'yaml.kafka.flow.adapter': adapter(ADAPTER), 'kafka.consumer.properties': `file:${template}` });
  await runtime.start();
  await until(() => built.consumers.length === 2);
  assert.deepStrictEqual(built.consumers.map((consumer) => consumer.options.groupProtocol), ['consumer', 'consumer']);
  assert.deepStrictEqual(built.consumers[0].options.bootstrapBrokers, ['b:9092']);
  // a key that only a Java client has is left out before the client's options are read
  assert.deepStrictEqual(Object.keys(built.consumers[0].options).sort((a, b) => a.localeCompare(b)),
    ['autocreateTopics', 'bootstrapBrokers', 'clientId', 'groupId', 'groupProtocol', 'rebalanceTimeout']);
});

test('what ends a membership is told apart, and each gives the binding a new consumer', async () => {
  const runtime = standIn();
  const mark = marker();
  // the cluster does not answer the first consumer; the second joins and is refused while it reads; the third
  // meets an error of another kind; the fourth reads the record
  eachConsumer((consumer, number) => {
    if (number === 1) consumer.metadataFailure = unreachable();
  });
  built.scripts.push([], [refusedByBroker('Fetch(v17)', 29, 'Topic authorization failed.')],
    [new Error('an error of another kind')], [question(mark)]);
  settings({ 'yaml.kafka.flow.adapter': adapter(ADAPTER) });
  listen();
  await runtime.start();
  await until(() => built.consumers.length === 4 && built.consumers[3].committed.length === 1);
  assert.deepStrictEqual(built.consumers.map((consumer) => [consumer.closed, consumer.consumed.length]),
    [[true, 0], [true, 1], [true, 1], [false, 1]]);
  const written = lines.map(([level, text]) => `${level} ${text}`).filter((text) => text.includes('Kafka flow consumer'));
  // a membership that fails soon after it joined does not end the run of failures: the pauses grow
  assert.deepStrictEqual(written, [
    `WARN Kafka flow consumer for ask-person cannot reach the cluster (failure #1); trying again in 1 ms - ${UNREACHABLE}`,
    'INFO Kafka flow consumer for ask-person reached the cluster',
    'ERROR Kafka flow consumer for ask-person caught an error (failure #2); pausing 2 ms before it continues - ' +
      'Received response with error while executing API Fetch(v17) - Topic authorization failed.',
    'INFO Kafka flow consumer for ask-person reached the cluster',
    'ERROR Kafka flow consumer for ask-person caught an error (failure #3); pausing 4 ms before it continues - an error of another kind',
    'INFO Kafka flow consumer for ask-person reached the cluster']);
});

test('a membership that outlasted the longest pause ends a run of failures', async () => {
  const runtime = standIn();
  eachConsumer((consumer, number) => {
    if (number <= 2) consumer.metadataFailure = unreachable();
  });
  built.scripts.push([], [], [(consumer) => {
    // the binding has read for longer than the longest pause
    runtime.consumers[0].joinedAt -= 60000;
    return consumer.closed ? undefined : new Error('the stream broke');
  }], []);
  settings({ 'yaml.kafka.flow.adapter': adapter(ADAPTER) });
  listen();
  await runtime.start();
  await until(() => built.consumers.length === 4 && built.consumers[3].consumed.length === 1);
  assert.deepStrictEqual(texts('ERROR'),
    ['Kafka flow consumer for ask-person caught an error (failure #1); pausing 1 ms before it continues - the stream broke']);
});

test('a consumer that cannot reach the cluster is tried again', async () => {
  const runtime = standIn();
  const mark = marker();
  // the cluster answers the third consumer
  eachConsumer((consumer, number) => {
    if (number < 3) consumer.metadataFailure = unreachable();
  });
  built.scripts.push([], [], [question(mark)]);
  settings({ 'yaml.kafka.flow.adapter': adapter(ADAPTER) });
  listen();
  await runtime.start();
  await until(() => built.consumers.length === 3 && built.consumers[2].committed.length === 1);
  assert.deepStrictEqual(built.consumers.map((consumer) => consumer.consumed.length), [0, 0, 1]);
  assert.deepStrictEqual(built.consumers.map((consumer) => consumer.closed), [true, true, false]);
  const written = lines.map(([level, text]) => `${level} ${text}`).filter((text) => text.includes('the cluster'));
  // the two failures are one kind of line, so the limiter writes one; then the line that says it is over
  assert.deepStrictEqual(written, [
    `WARN Kafka flow consumer for ask-person cannot reach the cluster (failure #1); trying again in 1 ms - ${UNREACHABLE}`,
    'INFO Kafka flow consumer for ask-person reached the cluster']);
});

test('a topic that the cluster does not have yet is asked for until it is there', async () => {
  // read on a broker: the client refuses a topic that is not there after three more tries, under either group
  // protocol, so the binding asks for the topic itself, once a second, and joins when it is there
  const runtime = standIn();
  const mark = marker();
  // the topic is created before the fourth consumer asks
  eachConsumer((consumer, number) => {
    if (number < 4) consumer.unknown.add('ask-person');
  });
  built.scripts.push([], [], [], [question(mark)]);
  settings({ 'yaml.kafka.flow.adapter': adapter(ADAPTER) });
  listen();
  await runtime.start();
  await until(() => built.consumers.length === 4 && built.consumers[3].committed.length === 1);
  assert.deepStrictEqual(built.consumers.map((consumer) => consumer.consumed.length), [0, 0, 0, 1], 'no join before the topic is there');
  assert.ok(built.consumers.every((consumer) => consumer.asked.length === 1 && consumer.asked[0].topics[0] === 'ask-person' &&
    consumer.asked[0].autocreateTopics === false), 'each consumer asks for its topic once, and creates none');
  const written = lines.map(([level, text]) => `${level} ${text}`).filter((text) => text.includes('Kafka flow consumer'));
  assert.deepStrictEqual(written, [
    'WARN Kafka flow consumer for ask-person does not find its topic; it asks for it every 5 ms - Unknown topic ask-person. - ' +
      'This server does not host this topic-partition.',
    'INFO Kafka flow consumer for ask-person found its topic']);
});

test('a heartbeat that fails while the binding reads is a line, and the client goes on', async () => {
  const runtime = standIn();
  settings({ 'yaml.kafka.flow.adapter': adapter(ADAPTER) });
  await runtime.start();
  await until(() => built.consumers[0]?.consumed.length === 1);
  listen();
  const failed = { error: refusedByBroker('ConsumerGroupHeartbeat(v1)', 15, 'The coordinator is not available.') };
  built.consumers[0].emit('consumer:heartbeat:error', failed);
  built.consumers[0].emit('consumer:heartbeat:error', failed);
  assert.deepStrictEqual(lines, [['WARN', 'Kafka client error on ask-person; the client retries - Received response with error ' +
    'while executing API ConsumerGroupHeartbeat(v1) - The coordinator is not available.']]);
  assert.equal(built.consumers.length, 1);
  // read on a broker without the consumer protocol: the heartbeat's refusal comes first, and "the client retries"
  // would be wrong for it - the binding says what it does when it resolves auto to classic
  built.consumers[0].emit('consumer:heartbeat:error', { error: noConsumerProtocol() });
  assert.equal(lines.length, 1);
  // a consumer that the binding has given up is not heard
  await runtime.shutdown();
  listen();
  built.consumers[0].emit('consumer:heartbeat:error', failed);
  assert.deepStrictEqual(lines, []);
});

test('a heartbeat error of a consumer that the binding has left is not heard', async () => {
  const runtime = standIn();
  const mark = marker();
  built.scripts.push([new Error('an error of another kind')], [question(mark)]);
  settings({ 'yaml.kafka.flow.adapter': adapter(ADAPTER) });
  await runtime.start();
  await until(() => built.consumers.length === 2 && built.consumers[1].committed.length === 1);
  listen();
  const failed = { error: refusedByBroker('Heartbeat(v4)', 15, 'The coordinator is not available.') };
  // the first consumer is closed and the binding reads with the second: what the first still reports is nobody's
  built.consumers[0].emit('consumer:heartbeat:error', failed);
  assert.deepStrictEqual(lines, []);
  built.consumers[1].emit('consumer:heartbeat:error', failed);
  assert.deepStrictEqual(texts('WARN'), ['Kafka client error on ask-person; the client retries - Received response with error ' +
    'while executing API Heartbeat(v4) - The coordinator is not available.']);
});

test('the shutdown closes the consumers and then the producer', async () => {
  const runtime = standIn();
  settings({ 'yaml.kafka.flow.adapter': adapter("consumer:\n  - topic: 'a'\n    flows: ['default -> task://kafka.test.other']\n" +
    "  - topic: 'b'\n    group: 'g'\n    flows: ['default -> task://kafka.test.other']\n") });
  await runtime.start();
  await until(() => built.consumers.every((consumer) => consumer.consumed.length === 1));
  assert.deepStrictEqual(built.consumers.map((consumer) => consumer.consumed[0].topics), [['a'], ['b']]);
  listen();
  const started = performance.now();
  await runtime.shutdown();
  await runtime.shutdown();   // a second shutdown finds nothing to close
  // a binding that waits for a record is woken and does not use the grace
  assert.ok(performance.now() - started < 1000, `the shutdown took ${Math.round(performance.now() - started)} ms`);
  assert.ok(built.consumers.every((consumer) => consumer.closed && consumer.streams[0].closed));
  assert.equal(built.producers[0].closed, true);
  assert.deepStrictEqual(texts(), ['Kafka flow consumer for a closed - left group kafka-flow-adapter.a',
    'Kafka flow consumer for b closed - left group g', 'Kafka producer closed - buffered records delivered']);
});

test('a record in work at the shutdown is not committed', async () => {
  const runtime = standIn();
  const mark = marker();
  ANSWERS.set(mark, new Array(50).fill(500));
  built.scripts.push([question(mark)]);
  settings({ 'yaml.kafka.flow.adapter': adapter(ADAPTER), 'kafka.flow.retry.backoff.ms': 60000 });
  await runtime.start();
  await until(() => seen(mark).length === 1);
  await runtime.shutdown();
  assert.deepStrictEqual(built.consumers[0].committed, []);
  assert.equal(built.consumers[0].closed, true);
  assert.deepStrictEqual(built.producers[0].produced, []);
});

test('a binding that has not joined yet stops at once', async () => {
  const runtime = standIn();
  eachConsumer((consumer) => {
    consumer.metadataFailure = unreachable();
  });
  kafka.timing.initialFailureBackoffMs = 60000;
  settings({ 'yaml.kafka.flow.adapter': adapter(ONE_TOPIC) });
  await runtime.start();
  await until(() => built.consumers[0].asked.length === 1);
  listen();
  const started = performance.now();
  await runtime.shutdown();
  assert.ok(performance.now() - started < 1000, `the shutdown took ${Math.round(performance.now() - started)} ms`);
  assert.deepStrictEqual(texts().filter((text) => text.includes('Kafka flow consumer')),
    ['Kafka flow consumer for a closed - it had not reached the cluster']);
});

test('a binding whose topic is not there says so when it stops', async () => {
  // the cluster answered, so "it had not reached the cluster" would send an operator to the wrong place
  const runtime = standIn();
  eachConsumer((consumer) => {
    consumer.unknown.add('a');
  });
  kafka.timing.topicLookupMs = 60000;
  settings({ 'yaml.kafka.flow.adapter': adapter(ONE_TOPIC) });
  listen();
  await runtime.start();
  await until(() => texts('WARN').some((text) => text.includes('does not find its topic')));
  listen();
  const started = performance.now();
  await runtime.shutdown();
  assert.ok(performance.now() - started < 1000, `the shutdown took ${Math.round(performance.now() - started)} ms`);
  assert.deepStrictEqual(texts().filter((text) => text.includes('Kafka flow consumer')),
    ['Kafka flow consumer for a closed - it had not found its topic']);
});

// --- the start --------------------------------------------------------------------------------

const WHOLE_FROM_0 = ' must be a whole number from 0 to 2147483647';
const STANDARD_HEADERS = " is not served by version 1 of this extension - the headers are 'cid' and 'traceparent'";

const UNUSABLE_SETTINGS = [
  ['kafka.producer.enabled', 'maybe', 'kafka.producer.enabled must be true or false'],
  ['kafka.consumer.enabled', '0', 'kafka.consumer.enabled must be true or false'],
  ['kafka.flow.max.retries', '-1', `kafka.flow.max.retries${WHOLE_FROM_0}`],
  ['kafka.flow.retry.backoff.ms', 'soon', `kafka.flow.retry.backoff.ms${WHOLE_FROM_0}`],
  ['kafka.dlq.timeout.ms', 0, 'kafka.dlq.timeout.ms must be a whole number from 1 to 2147483647'],
  ['kafka.trace.id.header', 'x-trace-id', `kafka.trace.id.header${STANDARD_HEADERS}`],
  ['kafka.correlation.id.header', 'x-cid', `kafka.correlation.id.header${STANDARD_HEADERS}`],
  ['kafka.traceparent.header', 'x-tp', `kafka.traceparent.header${STANDARD_HEADERS}`],
  ['yaml.kafka.flow.adapter', 'file:/no/such/kafka-flow-adapter.yaml',
    'Kafka flow adapter configuration not found - file:/no/such/kafka-flow-adapter.yaml'],
  ['kafka.producer.properties', 'file:/no/such/producer.properties',
    'No Kafka client config found at any of: file:/no/such/producer.properties']
];

for (const [key, value, text] of UNUSABLE_SETTINGS) {
  test(`a setting that cannot be used stops the start by its name: ${key}`, async () => {
    const runtime = standIn();
    settings({ [key]: value });
    await assert.rejects(runtime.start(), (error) => error instanceof kafka.KafkaConfigError && error.message === text);
    assert.deepStrictEqual(built.consumers, []);
  });
}

// a template key that this client is not given stops the start, for the consumer's template and for the producer's
const UNSERVED_TEMPLATE_KEYS = [
  ['kafka.consumer.properties', 'request.timeout.millis', '30000', 'consumer'],
  ['kafka.consumer.properties', 'ssl.truststore.location', '/etc/trust.jks', 'consumer'],
  ['kafka.producer.properties', 'queue.buffering.max.ms', '5', 'producer']
];

for (const [setting, key, value, kind] of UNSERVED_TEMPLATE_KEYS) {
  test(`a template key that this client is not given stops the start by its name: ${key}`, async () => {
    const runtime = standIn();
    const template = fileOf('client.properties', `bootstrap.servers=b:9092\n${key}=${value}\n`);
    settings({ [setting]: `file:${template}`, 'yaml.kafka.flow.adapter': adapter(ONE_TOPIC) });
    listen();
    await assert.rejects(kafka.boot(), (error) => error instanceof kafka.KafkaConfigError);
    assert.deepStrictEqual(texts('ERROR'),
      [`Minimalist Kafka cannot start - Kafka client template key '${key}' is not served by this pack's Kafka client for a ${kind}`]);
    assert.ok(!texts().some((text) => text.includes(value)), 'the line names the key and not its value');
    assert.equal(runtime.publisher, undefined, 'a producer that was started is closed again');
    assert.deepStrictEqual(built.consumers, [], 'no consumer is built from a template that cannot be used');
  });
}

test('an adapter file that cannot be used opens no client', async () => {
  const runtime = standIn();
  settings({ 'yaml.kafka.flow.adapter': adapter("consumer:\n  - topic: 'a'\n    flows: ['default -> task://kafka.test.other']\n" +
    "  - topic: 'b'\n    flows: ['default -> task://kafka.test.not.registered']\n") });
  await assert.rejects(runtime.start(), (error) => error instanceof kafka.KafkaConfigError &&
    error.message === "consumer[1] (topic 'b') references unknown task route 'kafka.test.not.registered'");
  assert.deepStrictEqual([built.producers, built.consumers], [[], []]);
});

test("the adapter file's references are resolved", async () => {
  const runtime = standIn();
  settings({ 'kafka.test.topic': 'from-a-setting', 'yaml.kafka.flow.adapter': adapter(
    "consumer:\n  - topic: '${kafka.test.topic}'\n    group: '${kafka.test.group:fallback-group}'\n" +
    "    flows: ['default -> task://kafka.test.other']\n") });
  await runtime.start();
  await until(() => built.consumers[0].consumed.length === 1);
  assert.deepStrictEqual(built.consumers[0].consumed[0].topics, ['from-a-setting']);
  assert.equal(built.consumers[0].options.groupId, 'fallback-group');
});

test('the switches', async () => {
  const runtime = standIn();
  settings({ 'yaml.kafka.flow.adapter': adapter(ONE_TOPIC), 'kafka.consumer.enabled': 'FALSE' });
  await runtime.start();
  assert.deepStrictEqual([built.producers.length, built.consumers.length], [1, 0]);
  await runtime.shutdown();
  // a consumer without a producer: a binding that needs no dead-letter topic starts
  settings({ 'kafka.consumer.enabled': 'true', 'kafka.producer.enabled': 'false' });
  await runtime.start();
  assert.deepStrictEqual([built.producers.length, built.consumers.length], [1, 1]);
  await runtime.shutdown();
  // both off: nothing is read and nothing is opened
  settings({ 'kafka.consumer.enabled': 'false', 'yaml.kafka.flow.adapter': 'file:/no/such/file.yaml' });
  listen();
  await runtime.start();
  assert.deepStrictEqual([built.producers.length, built.consumers.length], [1, 1]);
  assert.deepStrictEqual(lines, [['WARN', 'kafka.producer.enabled and kafka.consumer.enabled are both false - Minimalist Kafka is inert']]);
});

test('a dead-letter topic needs the producer', async () => {
  const runtime = standIn();
  settings({ 'yaml.kafka.flow.adapter': adapter(ADAPTER), 'kafka.producer.enabled': 'false' });
  await assert.rejects(runtime.start(), (error) => error instanceof kafka.KafkaConfigError &&
    error.message === "consumer[0] declares 'dlq-topic' but the Kafka producer is disabled (kafka.producer.enabled=false) - " +
    "dead letters are published through that producer; enable it or remove 'dlq-topic'");
});

test('a start that fails stops the application', async () => {
  standIn();
  settings({ 'kafka.flow.max.retries': 'many' });
  listen();
  // a callback of the platform's start that throws fails the start
  await assert.rejects(kafka.boot(), (error) => error instanceof kafka.KafkaConfigError);
  assert.deepStrictEqual(lines,
    [['ERROR', 'Minimalist Kafka cannot start - kafka.flow.max.retries must be a whole number from 0 to 2147483647']]);
});

test('a client that cannot be built stops the start, and what was started is closed again', async () => {
  const runtime = standIn();
  built.buildFailure = new Error('the client refuses its options');
  settings({ 'yaml.kafka.flow.adapter': adapter(ONE_TOPIC) });
  listen();
  await assert.rejects(kafka.boot(), /the client refuses its options/);
  assert.deepStrictEqual(texts('ERROR'), ['Minimalist Kafka cannot start - the client refuses its options']);
  assert.equal(runtime.publisher, undefined, 'the producer that was started is closed again');
  assert.equal(built.producers[0].closed, true);
  assert.deepStrictEqual(runtime.consumers, []);
});

test('the templates this module carries', async () => {
  const runtime = standIn();
  environmentOf({ KAFKA_BOOTSTRAP_SERVERS: 'broker-1:9092,broker-2:9092', KAFKA_AUTO_OFFSET_RESET: undefined,
    KAFKA_GROUP_PROTOCOL: undefined, KAFKA_ENABLE_IDEMPOTENCE: undefined, KAFKA_LINGER_MS: undefined });
  settings({ 'yaml.kafka.flow.adapter': adapter(ONE_TOPIC) });
  await runtime.start();
  await until(() => built.consumers[0].consumed.length === 1);
  const [producer, partitioner] = withoutPartitioner(built.producers[0].options);
  assert.deepStrictEqual(producer, { clientId: 'mercury-minimalist-kafka', bootstrapBrokers: ['broker-1:9092', 'broker-2:9092'],
    idempotent: true, acks: Client.ProduceAcks.ALL, linger: 0, sendTimeout: 120000, autocreateTopics: true });
  assert.equal(partitioner, 'function');
  assert.deepStrictEqual(built.consumers[0].options, { clientId: 'mercury-minimalist-kafka',
    bootstrapBrokers: ['broker-1:9092', 'broker-2:9092'], groupId: 'kafka-flow-adapter.a', groupProtocol: 'consumer',
    rebalanceTimeout: 300000, autocreateTopics: false });
  assert.deepStrictEqual(built.consumers[0].consumed, [{ autocommit: false, mode: 'committed', fallbackMode: 'earliest', topics: ['a'] }]);
});

test('a template in the resources folder and a chain of locations', () => {
  const folder = mkdtempSync(join(tmpdir(), 'kafka-app-'));
  mkdirSync(join(folder, 'resources'));
  writeFileSync(join(folder, 'resources', 'kafka-consumer.yml'), "bootstrap:\n  servers: 'yaml-broker:9092'\n");
  const config = new AppConfig(undefined, [], folder);
  const load = () => kafka.loadTemplate(config, kafka.CONSUMER_TEMPLATE, 'kafka-consumer', kafka.EMBEDDED_CONSUMER_TEMPLATE);
  assert.deepStrictEqual(load(), { 'bootstrap.servers': 'yaml-broker:9092' });
  // a properties file of the same name comes first
  writeFileSync(join(folder, 'resources', 'kafka-consumer.properties'), 'bootstrap.servers=props-broker:9092\n');
  assert.deepStrictEqual(load(), { 'bootstrap.servers': 'props-broker:9092' });
  // locations the application names are a chain: the first that leads to a file
  config.set(kafka.CONSUMER_TEMPLATE, 'file:/no/such/a.properties, classpath:/kafka-consumer.yml');
  assert.deepStrictEqual(load(), { 'bootstrap.servers': 'yaml-broker:9092' });
});

test('the samples are what the extension uses', () => {
  // the two sample templates are the templates the module carries, and the sample adapter file loads
  const config = new AppConfig(undefined, [], mkdtempSync(join(tmpdir(), 'kafka-app-')));
  const resolve = (value) => config.resolveProperty(value);
  for (const [name, embedded] of [['kafka-consumer.properties', kafka.EMBEDDED_CONSUMER_TEMPLATE],
    ['kafka-producer.properties', kafka.EMBEDDED_PRODUCER_TEMPLATE]]) {
    const text = readFileSync(join(SAMPLE, name), 'utf8');
    assert.deepStrictEqual(kafka.parseTemplate(text, false, resolve), kafka.parseTemplate(embedded, false, resolve));
    assert.deepStrictEqual(text.split('\n').filter((line) => line && !line.startsWith('#')), embedded.split('\n').filter(Boolean));
  }
  const bindings = kafka.loadBindings(kafka.readAdapter(readFileSync(join(SAMPLE, 'kafka-flow-adapter.yaml'), 'utf8')),
    ['inbox.intake', 'inbox.other']);
  assert.deepStrictEqual(bindings.map((b) => [b.topic, b.group, b.jsonSerializer, b.ttlMs, b.dlqTopic]),
    [['ask-person', 'inbox-dashboard', true, 30000, 'ask-person-dlq']]);
});

// --- the health function ----------------------------------------------------------------------

const health = (kind) => new PostOffice().request(kafka.HEALTH_ROUTE, undefined, { headers: kind === undefined ? {} : { type: kind } });

/** The probes the next ones of a test are: each is given to `prepare` before the health function has it. */
function eachProbe(prepare) {
  const first = kafka.clients.probe;
  kafka.clients.probe = (options) => {
    const probe = first(options);
    prepare(probe);
    return probe;
  };
}

test("the health function speaks the engines' contract", async () => {
  standIn();
  const template = fileOf('consumer.properties',
    'bootstrap.servers=b1:9092,b2:9092\ngroup.protocol=auto\nsecurity.protocol=SSL\n' +
    'enable.ssl.certificate.verification=false\nauto.offset.reset=earliest\n');
  settings({ 'kafka.consumer.properties': `file:${template}`, 'kafka.health.startup.grace': '0s', 'kafka.health.timeout': '2s' });
  let reply = await health('info');
  assert.deepStrictEqual([reply.getStatus(), reply.body], [200, { service: 'kafka', href: 'b1:9092,b2:9092' }]);
  reply = await health('health');
  assert.deepStrictEqual([reply.getStatus(), reply.body],
    [200, { status: 'Kafka cluster is reachable', topics: 3, href: 'b1:9092,b2:9092' }]);
  // the probe is told how the cluster is reached and nothing else, so it joins no group; its one request is not tried
  // again, and the time it may take is the health function's. A template that switches the verification of the
  // server's certificate off gets a probe that does not verify either
  assert.deepStrictEqual(built.probes[0].options, { clientId: 'mercury-minimalist-kafka', bootstrapBrokers: ['b1:9092', 'b2:9092'],
    tls: { rejectUnauthorized: false }, retries: 0, connectTimeout: 2000, requestTimeout: 2000 });
  // the topics the principal may see, the cluster's own among them
  assert.deepStrictEqual(built.probes[0].listed, [{ includeInternals: true }]);
  reply = await health('status');
  assert.deepStrictEqual([reply.getStatus(), reply.body], [400, 'type must be info or health']);
  reply = await health(undefined);
  assert.equal(reply.getStatus(), 400);
  // one client for the probes that follow, each one request
  await health('health');
  assert.equal(built.probes.length, 1);
  assert.equal(built.probes[0].listed.length, 2);
  // the shutdown closes the probe
  await kafka.currentRuntime().shutdown();
  assert.equal(built.probes[0].closed, true);
});

test('a cluster that does not answer is down', async () => {
  standIn();
  settings({ 'kafka.health.startup.grace': '0s' });
  built.probeFailure = unreachable();
  let reply = await health('health');
  assert.equal(reply.getStatus(), 503);
  assert.deepStrictEqual(reply.body, { text: `Kafka cluster is not reachable - ${UNREACHABLE}`, code: 503 });
  assert.equal(built.probes[0].closed, true);
  // the next probe builds its client again, so settings that changed are read
  built.probeFailure = undefined;
  reply = await health('health');
  assert.equal(reply.getStatus(), 200);
  assert.equal(built.probes.length, 2);
  // a cluster that stops answering a client that had an answer is down too, and the client is given up
  built.probes[1].failure = refusedByBroker('Metadata(v12)', 7, 'The request timed out.');
  reply = await health('health');
  assert.deepStrictEqual([reply.getStatus(), reply.body.text], [503, 'Kafka cluster is not reachable - Received response with ' +
    'error while executing API Metadata(v12) - The request timed out.']);
  assert.equal(built.probes[1].closed, true);
  // a client that was given up is not asked again: the probe after it has one of its own
  reply = await health('health');
  assert.equal(reply.getStatus(), 200);
  assert.equal(built.probes.length, 3);
});

test('a cluster that is silent is down when the time of the health function is over', async () => {
  standIn();
  settings({ 'kafka.health.startup.grace': '0s', 'kafka.health.timeout': '60ms' });
  eachProbe((probe) => {
    probe.silent = true;
  });
  const started = performance.now();
  const reply = await health('health');
  assert.deepStrictEqual([reply.getStatus(), reply.body], [503, { text: 'Kafka cluster is not reachable - no answer in 60 ms', code: 503 }]);
  assert.ok(performance.now() - started < 1000);
  assert.equal(built.probes[0].closed, true);
});

test('a configuration no client can be built from is down', async () => {
  standIn();
  settings({ 'kafka.health.startup.grace': '0s' });
  built.buildFailure = new Error('the client refuses its options');
  let reply = await health('health');
  assert.equal(reply.getStatus(), 503);
  assert.deepStrictEqual(reply.body, { text: 'Kafka client configuration is unusable - the client refuses its options', code: 503 });
  // and so is a template with a key that this client is not given
  built.buildFailure = undefined;
  const template = fileOf('consumer.properties', 'bootstrap.servers=b:9092\nsecurity.protocol=SASL_SSL\nsasl.mechanism=GSSAPI\n');
  settings({ 'kafka.consumer.properties': `file:${template}` });
  reply = await health('health');
  assert.deepStrictEqual(reply.body, { text: "Kafka client configuration is unusable - Kafka client template key 'sasl.mechanism' " +
    'must be one of PLAIN, SCRAM-SHA-256, SCRAM-SHA-512', code: 503 });
  assert.deepStrictEqual(built.probes, []);
});

test('the health function answers at once while the application starts', async () => {
  const runtime = standIn();
  settings({ 'kafka.health.startup.grace': '30s' });
  let reply = await health('health');
  assert.deepStrictEqual([reply.getStatus(), reply.body], [200, { status: 'Kafka client is starting up' }]);
  // the probe ran aside: the next call reports what the cluster says
  await until(() => runtime.health.ready);
  reply = await health('health');
  assert.equal(reply.body.status, 'Kafka cluster is reachable');
  assert.equal(built.probes.length, 1);
});

test("the probe of an application that only produces reads the producer's template", async () => {
  standIn();
  const producer = fileOf('producer.properties', 'bootstrap.servers=produce-only:9092\nacks=all\nsasl.mechanism=PLAIN\n');
  settings({ 'kafka.consumer.enabled': 'false', 'kafka.producer.properties': `file:${producer}`,
    'kafka.consumer.properties': 'file:/no/such/consumer.properties', 'kafka.health.startup.grace': '0s', 'kafka.health.timeout': '3s' });
  const reply = await health('health');
  assert.equal(reply.getStatus(), 200);
  // how the cluster is reached, and nothing of what the producer does
  assert.deepStrictEqual(built.probes[0].options, { clientId: 'mercury-minimalist-kafka', bootstrapBrokers: ['produce-only:9092'],
    retries: 0, connectTimeout: 3000, requestTimeout: 3000 });
});

// --- the lines about a client -----------------------------------------------------------------

test('a line that repeats is written once in a window', () => {
  let now = 1_000_000;
  const limiter = new kafka.Repeats(() => now);
  const refused = (failure) => `Kafka flow consumer for a cannot reach the cluster (failure #${failure}); trying again in ` +
    `${failure * 1000} ms - Connection to b:9092 failed.`;
  listen();
  limiter.log('warn', refused(1));
  for (let attempt = 2; attempt < 41; attempt += 1) {
    now += 50;
    limiter.log('warn', refused(attempt));   // the same kind: only its numbers differ
  }
  limiter.log('error', 'a line of another kind');     // another kind is written at once
  now += kafka.timing.repeatWindowMs;
  limiter.log('warn', refused(41));
  limiter.log('warn', refused(42));
  assert.deepStrictEqual(lines, [['WARN', refused(1)], ['ERROR', 'a line of another kind'],
    ['WARN', `${refused(41)} (39 more of this kind in the last 30 s)`]]);
  // the kinds it remembers are bounded
  for (let kind = 0; kind < 600; kind += 1) assert.equal(limiter.admit(`kind ${'x'.repeat(kind)}`), 0);
  assert.ok(limiter.kinds.size <= 256);
});

// --- the real client, with no broker ----------------------------------------------------------

/** A local port that refuses a connection. */
const closedPort = () => new Promise((done) => {
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => done(port));
  });
});

test('a binding without a broker keeps trying and writes few lines', async () => {
  // the client itself, pointed at a port that refuses: every attempt of the binding fails, and one line of that
  // kind is written
  const runtime = realClient();
  kafka.timing.initialFailureBackoffMs = 100;
  environmentOf({ KAFKA_BOOTSTRAP_SERVERS: `127.0.0.1:${await closedPort()}` });
  settings({ 'yaml.kafka.flow.adapter': adapter("consumer:\n  - topic: 'no-broker'\n    flows: ['default -> task://kafka.test.other']\n") });
  listen();
  await runtime.start();
  await new Promise((done) => { setTimeout(done, 2500); });
  const consumer = runtime.consumers[0];
  assert.equal(consumer.running, true, 'the binding is alive');
  assert.ok(consumer.failures >= 3, `the binding was expected to try again, and it failed ${consumer.failures} times`);
  const started = performance.now();
  await runtime.shutdown();
  assert.ok(performance.now() - started < 1500, `the shutdown took ${Math.round(performance.now() - started)} ms`);
  const written = texts();
  assert.ok(written.includes('Kafka flow consumer for no-broker closed - it had not reached the cluster'), written.join('\n'));
  const reach = written.filter((text) => text.includes('cannot reach the cluster'));
  const held = [...kafka.clients.repeats.kinds.values()].reduce((sum, kind) => sum + kind.held, 0);
  assert.equal(reach.length, 1, written.join('\n'));
  assert.ok(reach[0].startsWith('Kafka flow consumer for no-broker cannot reach the cluster (failure #1); trying again in 100 ms - '), reach[0]);
  assert.ok(reach[0].includes('ECONNREFUSED'), 'the line was expected to end with the cause of the failure');
  assert.ok(written.length <= 6, `few lines are expected, and these are ${written.length}:\n${written.join('\n')}`);
  assert.ok(held >= 2, 'the binding was expected to repeat itself');
});

test('a publish without a broker is refused with the reason, and the producer closes', async () => {
  realClient();
  kafka.timing.shutdownGraceMs = 1000;
  const publisher = new kafka.Publisher(kafka.producerConfig({ 'bootstrap.servers': `127.0.0.1:${await closedPort()}`, 'retry.backoff.ms': '100' }));
  const record = outbound({ topic: 'no-broker', headers: new Map([['type', Buffer.from('question')]]) });
  try {
    // a confirmed publish has a deadline of its own, which ends before the client has given up
    await assert.rejects(publisher.publishConfirmed(record, 50),
      (error) => error instanceof kafka.DeliveryFailed && error.message === 'no acknowledgement in 50 ms');
    // a publish is refused when the client has tried three more times, with what the client said - also for an
    // idempotent producer, whose own tries have no end
    const started = performance.now();
    await assert.rejects(publisher.publish(record), (error) => error instanceof AppException && error.status === 503 &&
      error.message.startsWith('Kafka producer cannot reach the cluster - metadata failed 4 times. - ') && error.message.includes('ECONNREFUSED'));
    assert.ok(performance.now() - started < 3000, `the refusal took ${Math.round(performance.now() - started)} ms`);
    await until(() => publisher.inFlight.size === 0);
  } finally {
    listen();
    await publisher.close();
  }
  assert.ok(texts().includes('Kafka producer closed - buffered records delivered'), texts().join('\n'));
});

test('the health function without a broker says that the cluster is down', async () => {
  realClient();
  const port = await closedPort();
  environmentOf({ KAFKA_BOOTSTRAP_SERVERS: `127.0.0.1:${port}` });
  settings({ 'kafka.health.startup.grace': '0s', 'kafka.health.timeout': '1s' });
  const started = performance.now();
  let reply = await health('health');
  assert.equal(reply.getStatus(), 503);
  assert.equal(reply.body.code, 503);
  assert.ok(reply.body.text.startsWith('Kafka cluster is not reachable - Listing topics failed. - '), reply.body.text);
  assert.ok(reply.body.text.includes('ECONNREFUSED'), reply.body.text);
  // one request that is not tried again
  assert.ok(performance.now() - started < 900, `the answer took ${Math.round(performance.now() - started)} ms`);
  reply = await health('info');
  assert.deepStrictEqual(reply.body, { service: 'kafka', href: `127.0.0.1:${port}` });
});

// --- a live broker ----------------------------------------------------------------------------

test('a round trip on a live broker', { skip: process.env.KAFKA_TEST_SERVERS ? false
  : 'a live broker: set KAFKA_TEST_SERVERS, e.g. 127.0.0.1:9092 for the kafka-standalone helper' }, async () => {
  // a record published through simple.kafka.notification comes back through a binding to its function with its
  // headers, its correlation id and its trace; one that its function refuses is on the dead-letter topic, which a
  // second binding reads; and the health function sees the cluster. The topics are this run's own, and neither is
  // there when the bindings start: the first publish creates them
  const runtime = realClient();
  environmentOf({ KAFKA_BOOTSTRAP_SERVERS: process.env.KAFKA_TEST_SERVERS });
  const run = marker().slice(0, 12);
  const [topic, dlq] = [`mk-test-${run}`, `mk-test-${run}-dlq`];
  const [ok, refused] = [`ok-${run}`, `refused-${run}`];
  ANSWERS.set(refused, new Array(10).fill(500));
  settings({ 'yaml.kafka.flow.adapter': adapter(
    `consumer:\n  - topic: '${topic}'\n    group: 'mk-test-${run}'\n    serializer: 'json'\n    ttl: '5s'\n    dlq-topic: '${dlq}'\n` +
    "    flows:\n      - 'input.body.kind(question) -> task://kafka.test.intake'\n      - 'default -> task://kafka.test.other'\n" +
    `  - topic: '${dlq}'\n    group: 'mk-test-${run}-dlq'\n    flows: ['default -> task://kafka.test.other']\n`),
  'kafka.flow.max.retries': 1, 'kafka.flow.retry.backoff.ms': 50, 'kafka.health.startup.grace': '0s' });
  listen();
  await runtime.start();
  const po = new PostOffice();
  for (const mark of [ok, refused]) {
    const reply = await traced(`cid-${run}`, () => po.request(kafka.NOTIFICATION_ROUTE, { kind: 'question', run, large: 12345678901234567890n },
      { headers: { topic, type: 'question', test: mark }, timeoutMs: 20000 }));
    assert.equal(reply.getStatus(), 200, String(reply.body));
  }
  await until(() => seen(ok).length === 1 && seen(refused).length === 3, 60000);
  const reached = seen(ok)[0];
  // a whole number past the ones a double holds arrives with every digit
  assert.deepStrictEqual(reached.body.body, { kind: 'question', run, large: 12345678901234567890n });
  assert.equal(reached.body.header.type, 'question');
  assert.equal(reached.body.header.cid, `cid-${run}`);
  assert.equal(reached.body.metadata.topic, topic);
  assert.equal(typeof reached.body.metadata.offset, 'number');
  assert.equal(reached.headers.my_correlation_id, `cid-${run}`);
  assert.equal(reached.trace.traceId, TRACE);
  assert.equal(reached.trace.tracePath, `KAFKA /${topic}`);
  assert.ok(reached.trace.parentSpanId !== undefined && reached.trace.parentSpanId !== SPAN);
  // the refused record: two attempts at its function, then the copy on the dead-letter topic
  const attempts = seen(refused).filter((item) => !item.other);
  const letters = seen(refused).filter((item) => item.other);
  assert.deepStrictEqual([attempts.length, letters.length], [2, 1]);
  assert.equal(letters[0].body.metadata.topic, dlq);
  assert.equal(letters[0].body.header['dlq.origin.topic'], topic);
  assert.equal(letters[0].body.header['dlq.error'], "task 'kafka.test.intake' returned status 500");
  assert.equal(letters[0].body.body.toString(), `{"kind":"question","run":"${run}","large":12345678901234567890}`);
  // each binding said once that its topic was not there, and then that it had found it
  for (const name of [topic, dlq]) {
    assert.equal(texts().filter((text) => text.startsWith(`Kafka flow consumer for ${name} does not find its topic`)).length, 1);
    assert.ok(texts().includes(`Kafka flow consumer for ${name} found its topic`), texts().join('\n'));
  }
  const reply = await po.request(kafka.HEALTH_ROUTE, undefined, { headers: { type: 'health' }, timeoutMs: 20000 });
  assert.equal(reply.getStatus(), 200, JSON.stringify(reply.body));
  assert.equal(reply.body.status, 'Kafka cluster is reachable');
  assert.ok(reply.body.topics >= 2);
});
