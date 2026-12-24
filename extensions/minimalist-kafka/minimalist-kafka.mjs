/**
 * Minimalist Kafka - the pack's opt-in Kafka extension: an application on this pack subscribes to topics and
 * publishes to them as an engine application does (RFC-0022 in mercury-composable, the protocol's section 11; the
 * Java engine's system/minimalist-kafka and the Rust engine's mercury-minimalist-kafka are the references, and the
 * Python twin is mercury-python's extensions/minimalist-kafka).
 *
 * Three building blocks, each a function of this application:
 *
 * - Inbound - the Kafka flow adapter. yaml.kafka.flow.adapter names a kafka-flow-adapter.yaml in the engines'
 *   grammar. A pack runs no flows, so a binding names its function through the routing rules:
 *
 *       consumer:
 *         - topic: 'ask-person'
 *           group: 'inbox-dashboard'
 *           serializer: 'json'
 *           dlq-topic: 'ask-person-dlq'
 *           flows:
 *             - 'input.header.type(question) -> task://inbox.intake'
 *             - 'default -> task://inbox.other'
 *
 *   The function receives the dataset an engine's flow receives - body, header and metadata - as its body. The
 *   offset is committed after the function returns, so delivery is at least once; a failure is retried and then
 *   written to the binding's dlq-topic.
 * - Outbound - simple.kafka.notification. An event with a topic header is published to that topic: the other
 *   headers travel as Kafka headers, the body is bytes as they are or a map or a list as JSON. A caller that gives
 *   a reply address is answered when the broker has acknowledged the record.
 * - Health - kafka.health. One Metadata request, for mandatory.health.dependencies.
 *
 * Adopt it:  npm install @platformatic/kafka
 *            copy this file next to the application file, and import it there
 *
 * The client is @platformatic/kafka, which is written in JavaScript: an application that adopts the extension
 * downloads no native library and builds none. The client templates (kafka-consumer.properties,
 * kafka-producer.properties) keep Kafka's property names, as the engines' and the Python twin's do. This client has
 * options of its own, so the extension gives it the keys that its guide lists, each as the client's option, and a
 * key that it does not serve stops the start by its name.
 *
 * Declared out of version 1, each refused by name when the application starts: a flow binding and a flow:// target
 * (flows run in the engines), the Schema Registry and field-level encryption, a topic-pattern, partition pinning,
 * auto-commit, and the header-name overrides.
 *
 * What the shared vector file holds (test/vectors/minimalist-kafka-vectors.json, the same bytes in the Python
 * twin): the adapter file's grammar with every refusal, the routing rules, the dataset of a record, the record of a
 * publish, the client configuration and the outcome of a delivery.
 */
import { randomInt, randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  AppException, appConfig, defaultRegistry, EventEnvelope, getLogger, getTrace, loadConfig, parseYaml, parseYamlAsText,
  platform, PostOffice, runWithTrace
} from 'mercury-composable';

export const MISSING_CLIENT = 'Minimalist Kafka needs the Kafka client - npm install @platformatic/kafka';

/** The client, this extension's one dependency: without it the application does not start, and the text says why. */
async function loadClient() {
  try {
    return await import('@platformatic/kafka');
  } catch (error) {
    throw new Error(MISSING_CLIENT, { cause: error });
  }
}

const Kafka = await loadClient();
const log = getLogger('minimalist-kafka');
const HERE = dirname(fileURLToPath(import.meta.url));

// --- the contract's names, defaults and limits ------------------------------------------------

export const NOTIFICATION_ROUTE = 'simple.kafka.notification';
export const HEALTH_ROUTE = 'kafka.health';
export const ADAPTER_ROUTE = 'kafka.flow.adapter';
export const NOTIFICATION_INSTANCES = 5;
export const HEALTH_INSTANCES = 5;

// application settings
export const YAML_ADAPTER = 'yaml.kafka.flow.adapter';
export const PRODUCER_ENABLED = 'kafka.producer.enabled';
export const CONSUMER_ENABLED = 'kafka.consumer.enabled';
export const PRODUCER_TEMPLATE = 'kafka.producer.properties';
export const CONSUMER_TEMPLATE = 'kafka.consumer.properties';
export const DLQ_TIMEOUT = 'kafka.dlq.timeout.ms';
export const MAX_RETRIES = 'kafka.flow.max.retries';
export const RETRY_BACKOFF = 'kafka.flow.retry.backoff.ms';
export const HEALTH_TIMEOUT = 'kafka.health.timeout';
export const HEALTH_GRACE = 'kafka.health.startup.grace';
export const DEFAULT_DLQ_TIMEOUT_MS = 10000;
export const DEFAULT_MAX_RETRIES = 3;
export const DEFAULT_RETRY_BACKOFF_MS = 500;
export const DEFAULT_HEALTH_TIMEOUT = '5s';
export const DEFAULT_HEALTH_GRACE = '30s';
// the engines read these three; version 1 of the packs' extension keeps the standard names
export const SETTINGS_NOT_SERVED = ['kafka.correlation.id.header', 'kafka.trace.id.header', 'kafka.traceparent.header'];

// the adapter file
const CONSUMER = 'consumer';
const TOPIC = 'topic';
const FLOWS = 'flows';
const GROUP = 'group';
const SERIALIZER = 'serializer';
const TTL = 'ttl';
const DLQ_TOPIC = 'dlq-topic';
const FLOW = 'flow';
const TOPIC_PATTERN = 'topic-pattern';
const PARTITION = 'partition';
const AUTO_COMMIT = 'auto-commit';
const MAX_POLL_RECORDS = 'max-poll-records';
const SCHEMA_ENABLED = 'schema.enabled';
// the engines' three keys for a header's name of a binding's own: version 1 keeps the standard names
const HEADER_OVERRIDES = ['correlation.id.header', 'trace.id.header', 'traceparent.header'];
const DEFAULT_GROUP_PREFIX = 'kafka-flow-adapter';
export const DEFAULT_TASK_TTL_MS = 30000;
const SERIALIZER_JSON = 'json';
const NOT_SERVED = 'is not served by version 1 of this extension';

// routing rules
const HEADER_SELECTOR = 'input.header.';
const BODY_PREFIX = 'input.body';
const DEFAULT_RULE = 'default';
const ARROW = '->';
const REGEX_PREFIX = 'regex:';
const FLOW_PROTOCOL = 'flow://';
const TASK_PROTOCOL = 'task://';
const ROUTING_RULE = "routing rule '";

// record headers
const TOPIC_HEADER = 'topic';
const PARTITION_HEADER = 'partition';
const SUBJECT_HEADER = 'subject';
const VERSION_HEADER = 'version';
export const CID_HEADER = 'cid';
export const TRACEPARENT = 'traceparent';
const OBSERVER_TAG_PREFIX = 'x-mercury-tag-';
const MY_ROUTE = 'my_route';
const MY_TRACE_ID = 'my_trace_id';
const MY_TRACE_PATH = 'my_trace_path';
const MY_CORRELATION_ID = 'my_correlation_id';
export const DLQ_ERROR_HEADER = 'dlq.error';
export const DLQ_ORIGIN_TOPIC_HEADER = 'dlq.origin.topic';
const MAX_PARTITION = 2147483647;
// the event headers that do not travel as Kafka headers as they are
const HELD_BACK = new Set([TOPIC_HEADER, PARTITION_HEADER, SUBJECT_HEADER, VERSION_HEADER, TRACEPARENT, CID_HEADER,
  MY_ROUTE, MY_TRACE_ID, MY_TRACE_PATH, MY_CORRELATION_ID]);
// a trace id and a span in W3C form, as the pack's client writes a traceparent for them
const TRACE_ID = /^[0-9a-f]{32}$/;
const SPAN_ID = /^[0-9a-f]{16}$/;
// a well-formed W3C traceparent, read as the pack's REST automation reads one
const TRACEPARENT_FORM = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;
// a position of a list in a body selector: ASCII digits, and few enough to be a whole number that both packs hold
// exactly
const INDEX = /^\d{1,15}$/;
// a whole number of a JSON text beyond the ones a double holds: kept with every digit
const JSON_INTEGER = /^-?\d+$/;

// the client templates
export const GROUP_PROTOCOL = 'group.protocol';
export const BOOTSTRAP_SERVERS = 'bootstrap.servers';
export const MAX_POLL_INTERVAL_MS = 'max.poll.interval.ms';
// the one security setting whose name begins with none of the security prefixes
const CERTIFICATE_VERIFICATION = 'enable.ssl.certificate.verification';
const KAFKA_DEFAULT_MAX_POLL_INTERVAL_MS = 300000;
// the property's upper bound in a librdkafka client (24 h), kept so that the two packs plan alike: an absurd
// envelope stops here
const CLIENT_MAX_POLL_INTERVAL_MS = 86400000;
const POLL_INTERVAL_HEADROOM_MS = 10000;
// client-side tuning that cannot be combined with group.protocol=consumer
const CONSUMER_PROTOCOL_CONFLICTS = ['session.timeout.ms', 'heartbeat.interval.ms', 'partition.assignment.strategy'];
// keys of a Java client's template that this client has no setting for: dropped with a line each, so a template
// written for an engine is read here with a glance at the log
const JVM_ONLY_KEYS = new Set(['key.serializer', 'value.serializer', 'key.deserializer', 'value.deserializer',
  'partitioner.class', 'sasl.jaas.config', 'sasl.login.callback.handler.class', 'sasl.client.callback.handler.class']);
const DEFAULT_PARTITIONER = 'murmur2_random';
// the codes a client error is read by. 35 is the broker's own code for a request in a version that it does not
// know, and it is what this pack's client reports; -165 and -150 are a librdkafka client's codes for a feature the
// broker lacks and for a fatal error, which the shared contract names and the Python twin meets
const ERR_UNSUPPORTED_FEATURE = -165;
const ERR_UNSUPPORTED_VERSION = 35;
const ERR_FATAL = -150;
// the broker's code for a topic that it does not have
const ERR_UNKNOWN_TOPIC_OR_PART = 3;
export const EMBEDDED_CONSUMER_TEMPLATE = [
  'bootstrap.servers=${KAFKA_BOOTSTRAP_SERVERS:127.0.0.1:9092}',
  'auto.offset.reset=${KAFKA_AUTO_OFFSET_RESET:earliest}',
  'group.protocol=${KAFKA_GROUP_PROTOCOL:auto}',
  ''
].join('\n');
export const EMBEDDED_PRODUCER_TEMPLATE = [
  'bootstrap.servers=${KAFKA_BOOTSTRAP_SERVERS:127.0.0.1:9092}',
  'acks=all',
  'enable.idempotence=${KAFKA_ENABLE_IDEMPOTENCE:true}',
  'linger.ms=${KAFKA_LINGER_MS:0}',
  ''
].join('\n');

// the runtime. The numbers that set a pace are held in one table, so that a test can shorten a wait
export const timing = {
  initialFailureBackoffMs: 1000,
  shutdownGraceMs: 10000,
  // how often a binding asks for a topic that the cluster did not have when it subscribed
  topicLookupMs: 1000,
  // a line about a cluster that cannot be reached repeats with every attempt: one line of a kind is written in this
  // many milliseconds, and the next one says how many it stands for
  repeatWindowMs: 30000
};
const MAX_FAILURE_BACKOFF_MS = 30000;
const REPEAT_KINDS = 256;
const PAUSE_STEP_MS = 100;
const DIGITS = /\d+/g;
// how many times the producer asks again for a topic's partitions, a second apart, before a publish is refused
const METADATA_RETRIES = 3;
// how much of a client's reason a line holds
const MAX_REASON = 300;

// health
const SERVICE_NAME = 'kafka';
export const PLACEHOLDER = 'Kafka client is starting up';
export const REACHABLE = 'Kafka cluster is reachable';

/** A setting, the adapter file or a client template that cannot be used: the application does not start, and the text names what is wrong. */
export class KafkaConfigError extends Error {}

/** The broker did not acknowledge a record; the text is the client's reason. */
export class DeliveryFailed extends Error {}

// --- how a text and a number are read: the same in both packs --------------------------------

/** What Java's String.trim() removes: every character up to the space. */
function trimmed(text) {
  let start = 0;
  let end = text.length;
  while (start < end && text.codePointAt(start) <= 0x20) start += 1;
  while (end > start && text.codePointAt(end - 1) <= 0x20) end -= 1;
  return text.slice(start, end);
}

/** A map of a loaded file or of a decoded body: an object that is no list and no bytes. */
const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Uint8Array);

/** A key of a map, by its own name only: a key named constructor is a key like any other, and one that is not there is undefined. */
const own = (table, key) => (isMap(table) && Object.hasOwn(table, key) ? table[key] : undefined);

/** A scalar as the text a setting reads. */
const scalarText = (value) => (typeof value === 'string' ? value : String(value));

// the white space ignored around a number and a duration: the characters JavaScript's trim() and Python's
// str.strip() both take for white space, so neither pack accepts a character the other refuses
const SPACE = String.raw`[\t-\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]`;
const WHOLE = new RegExp(String.raw`^${SPACE}*(\d+)${SPACE}*$`);
const DURATION = new RegExp(String.raw`^${SPACE}*(\d+)(ms|s|m|h|d)?${SPACE}*$`);
const UNIT_MS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
// the longest delay a timer holds here, in milliseconds (2**31 - 1): a setting that sets a timer is refused above it
export const MAX_TIMER_MS = 2147483647;

/** What a number is read from: a string as written, or the digits of a number with a whole value. */
function numberText(value) {
  if (typeof value === 'string') return value;
  return typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : undefined;
}

/** The whole number a run of ASCII digits spells, or undefined above the largest one both packs hold exactly. */
function digitsOf(run) {
  const number = run === undefined ? Number.NaN : Number(run);
  return Number.isSafeInteger(number) ? number : undefined;
}

/** The whole number a value spells - a number with a whole value, or ASCII digits with white space around them at most. */
export function wholeNumber(value) {
  return digitsOf(WHOLE.exec(numberText(value) ?? '')?.[1]);
}

/** Milliseconds from a whole number of seconds, or from such a number and, right after it, one of ms, s, m, h, d. */
export function durationMs(value) {
  const match = DURATION.exec(numberText(value) ?? '');
  const count = digitsOf(match?.[1]);
  if (count === undefined) return undefined;
  const ms = count * UNIT_MS[match[2] ?? 's'];
  return Number.isSafeInteger(ms) ? ms : undefined;
}

/** What a switch is set to: the boolean, or the text true or false in any letter case; no value and an empty one are the default. */
export function switchValue(value, defaultValue) {
  if (value === undefined || value === null || value === '') return defaultValue;
  if (typeof value === 'boolean') return value;
  const lowered = typeof value === 'string' ? value.toLowerCase() : '';
  return lowered === 'true' || lowered === 'false' ? lowered === 'true' : undefined;
}

// --- the pure half: the routing rules (shared vectors) ----------------------------------------

/** Where a record goes: a function of this application, by its route. */
export class Target {
  constructor(route) {
    this.route = route;
  }

  get label() {
    return `task '${this.route}'`;
  }
}

/**
 * A wildcard matcher over the whole value: parts are the literal runs between the stars, and each star stands for
 * any run of characters. Matched in one pass from the left, so the time is bounded by the value's length - a
 * record's header is someone else's text.
 */
function wildcardMatch(parts, value) {
  const first = parts[0];
  const last = parts.at(-1);
  const end = value.length - last.length;
  if (!value.startsWith(first) || end < first.length || !value.endsWith(last)) return false;
  let at = first.length;
  for (const middle of parts.slice(1, -1)) {
    const found = value.indexOf(middle, at);
    if (found < 0 || found + middle.length > end) return false;
    at = found + middle.length;
  }
  return true;
}

/** One name of a body selector's path, which starts after the period at `at`: [the name, where it ends], or undefined for an empty one. */
function nameStep(relative, at) {
  let stop = at + 1;
  while (stop < relative.length && relative[stop] !== '.' && relative[stop] !== '[') stop += 1;
  return stop === at + 1 ? undefined : [relative.slice(at + 1, stop), stop];
}

/** One position of a body selector's path, which starts after the bracket at `at`: [the position, where it ends], or undefined. */
function indexStep(relative, at) {
  const close = relative.indexOf(']', at);
  if (close < 0 || !INDEX.test(relative.slice(at + 1, close))) return undefined;
  return [Number(relative.slice(at + 1, close)), close + 1];
}

/**
 * The steps of a body selector's path after input.body - .name for a key of a map (a name holds no period and no
 * opening bracket) and [n] for a position of a list, in any nesting; undefined when the text is not in that form.
 */
function bodySteps(relative) {
  const steps = [];
  let at = 0;
  while (at < relative.length) {
    let step;
    if (relative[at] === '.') step = nameStep(relative, at);
    else if (relative[at] === '[') step = indexStep(relative, at);
    if (step === undefined) return undefined;
    steps.push(step[0]);
    at = step[1];
  }
  return steps;
}

/**
 * One compiled rule. header is the header's name for a header selector, and steps the path for a body selector;
 * exact is the value of an exact matcher, parts the literal runs of a wildcard and pattern the compiled expression
 * of a regex: matcher.
 */
class Rule {
  constructor(target, header, steps, matcher) {
    this.target = target;
    this.header = header;
    this.steps = steps;
    this.exact = matcher.exact;
    this.parts = matcher.parts;
    this.pattern = matcher.pattern;
  }

  matches(value) {
    if (this.exact !== undefined) return value === this.exact;
    if (this.pattern !== undefined) return this.pattern.test(value);
    return wildcardMatch(this.parts, value);
  }
}

/** A rule's task://<route> target. flow:// is the engines' other target: flows run in the engines, so it is refused here by name. */
function parseTarget(target, raw) {
  if (target.startsWith(TASK_PROTOCOL) && target.length > TASK_PROTOCOL.length) {
    return new Target(target.slice(TASK_PROTOCOL.length));
  }
  if (target.startsWith(FLOW_PROTOCOL)) {
    throw new KafkaConfigError(`${ROUTING_RULE}${raw}' names a flow, which is not available in a language pack - ` +
      "flows run in the engines; name a function with 'task://<route>'");
  }
  throw new KafkaConfigError(`${ROUTING_RULE}${raw}' target must be 'task://<route>'`);
}

/** The matcher's mode: an explicit regex: prefix, else a wildcard when the value holds a star, else the exact value. */
function matcherOf(matcher, raw) {
  if (matcher.startsWith(REGEX_PREFIX)) {
    const expression = trimmed(matcher.slice(REGEX_PREFIX.length));
    if (!expression) throw new KafkaConfigError(`${ROUTING_RULE}${raw}' has an empty regex expression`);
    try {
      // the whole value is matched, and a character beyond the basic plane is one character; the classes for a
      // digit and a word character are those of ASCII, as the Java engine reads them. In every other respect the
      // dialect is this runtime's
      return { pattern: new RegExp(`^(?:${expression})$`, 'u') };
    } catch (error) {
      throw new KafkaConfigError(`${ROUTING_RULE}${raw}' regex is invalid: ${error.message}`);
    }
  }
  return matcher.includes('*') ? { parts: matcher.split('*') } : { exact: matcher };
}

/** The selector of one rule: the header's name, or the path into the body. */
function selectorOf(selector, raw) {
  if (selector.startsWith(HEADER_SELECTOR)) {
    const header = selector.slice(HEADER_SELECTOR.length);
    if (!header) throw new KafkaConfigError(`${ROUTING_RULE}${raw}' is missing a header name`);
    return { header, steps: [] };
  }
  if (selector.startsWith(`${BODY_PREFIX}.`) || selector.startsWith(`${BODY_PREFIX}[`)) {
    const relative = selector.slice(BODY_PREFIX.length);
    // counted in characters, as the Python twin counts them
    if ([...relative].length < 2) throw new KafkaConfigError(`${ROUTING_RULE}${raw}' is missing a body key`);
    const steps = bodySteps(relative);
    if (steps === undefined) {
      throw new KafkaConfigError(`${ROUTING_RULE}${raw}' body key must use the dot-bracket form, ` +
        "such as 'input.body.order.type' or 'input.body[0].type'");
    }
    return { header: undefined, steps };
  }
  throw new KafkaConfigError(`${ROUTING_RULE}${raw}' selector must be 'input.header.<name>', ` +
    "'input.body.<key>' or 'input.body[<index>]...'");
}

/** The <selector>(<matcher>) side of one rule. */
function parseRule(lhs, target, raw) {
  const opening = lhs.indexOf('(');
  if (opening < 1 || !lhs.endsWith(')')) {
    throw new KafkaConfigError(`${ROUTING_RULE}${raw}' must use the syntax '<selector>(<matcher>) -> <target>'`);
  }
  const { header, steps } = selectorOf(trimmed(lhs.slice(0, opening)), raw);
  const matcher = trimmed(lhs.slice(opening + 1, -1));
  if (!matcher) throw new KafkaConfigError(`${ROUTING_RULE}${raw}' is missing a matcher value`);
  return new Rule(target, header, steps, matcherOf(matcher, raw));
}

/** A header by its name in any letter case: Kafka keeps the case the producer wrote. */
function headerValue(headers, name) {
  const lowered = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lowered) return value;
  }
  return undefined;
}

/** The value at a path of a decoded body; undefined when the path leads nowhere. */
function bodyValue(body, steps) {
  let current = body;
  for (const step of steps) {
    if (typeof step === 'number') {
      if (!Array.isArray(current) || step >= current.length) return undefined;
      current = current[step];
    } else {
      if (!isMap(current) || !Object.hasOwn(current, step)) return undefined;
      current = current[step];
    }
  }
  return current;
}

/**
 * The compiled rules of one binding: the first rule that matches decides, in the order they were written, and
 * default decides when none does.
 */
export class RoutingRuleSet {
  constructor(rules, defaultTarget) {
    this.rules = rules;
    this.default = defaultTarget;
  }

  /** Compile a binding's flows list; a rule that cannot be read, a missing or a second default, or an invalid expression stops the start. */
  static compile(ruleStrings) {
    if (!Array.isArray(ruleStrings) || ruleStrings.length === 0) {
      throw new KafkaConfigError("'flows' must be a non-empty list of routing rules");
    }
    const rules = [];
    let defaultTarget;
    for (const raw of ruleStrings) {
      const rule = trimmed(raw);
      const arrow = rule.indexOf(ARROW);
      if (arrow < 0) {
        throw new KafkaConfigError(`${ROUTING_RULE}${raw}' must use the syntax ` +
          "'<selector>(<matcher>) -> <target>' or 'default -> <target>'");
      }
      const target = parseTarget(trimmed(rule.slice(arrow + ARROW.length)), raw);
      const lhs = trimmed(rule.slice(0, arrow));
      if (lhs === DEFAULT_RULE) {
        if (defaultTarget !== undefined) throw new KafkaConfigError("only one 'default' routing rule is allowed");
        defaultTarget = target;
      } else {
        rules.push(parseRule(lhs, target, raw));
      }
    }
    if (defaultTarget === undefined) {
      throw new KafkaConfigError("'flows' must contain a 'default -> <target>' routing rule");
    }
    return new RoutingRuleSet(rules, defaultTarget);
  }

  /**
   * The target for one record. A header or a key that is not there, a body that is no map and no list, and a value
   * that is no text are no match, never an error.
   */
  select(headers, body) {
    for (const rule of this.rules) {
      const value = rule.header === undefined ? bodyValue(body, rule.steps) : headerValue(headers, rule.header);
      if (typeof value === 'string' && rule.matches(value)) return rule.target;
    }
    return this.default;
  }

  /** Every target of the rules, the default last - what the start checks. */
  targets() {
    return [...this.rules.map((rule) => rule.target), this.default];
  }
}

// --- the pure half: the adapter file (shared vectors) ----------------------------------------

/** One validated entry of the adapter file's consumer list. */
export class Binding {
  constructor({ index = 0, topic, group, rules, jsonSerializer = false, ttlMs = DEFAULT_TASK_TTL_MS, dlqTopic = null }) {
    this.index = index;
    this.topic = topic;
    this.group = group;
    this.rules = rules;
    this.jsonSerializer = jsonSerializer;
    this.ttlMs = ttlMs;
    this.dlqTopic = dlqTopic;
  }

  get label() {
    return `topic '${this.topic}'`;
  }
}

/**
 * An adapter file as it is read: `texts` holds every scalar as the text a setting reads - a number with its point,
 * as the Python twin writes one - and `typed` holds it as YAML read it, for a duration that is a number.
 */
export function readAdapter(yamlText) {
  return { texts: parseYamlAsText(yamlText), typed: parseYaml(yamlText) };
}

/** Whether a key of an entry holds a value: anything but nothing and blank text. */
const isSet = (value) => value !== undefined && value !== null && !(typeof value === 'string' && trimmed(value) === '');

/**
 * A value of an entry as text without the white space around it, null for no value. A map or a list where a text
 * belongs is refused by the key's name.
 */
function textOf(entry, key, where) {
  const value = own(entry, key);
  if (isMap(value) || Array.isArray(value)) throw new KafkaConfigError(`${where} '${key}' must be a text value`);
  return isSet(value) ? trimmed(scalarText(value)) : null;
}

/** A dotted key of the engines' grammar: the nested maps a YAML author writes (schema: {enabled: true}) first, then the key as one name. */
function nested(entry, key) {
  let current = entry;
  for (const part of key.split('.')) current = own(current, part);
  return current === undefined || current === null ? own(entry, key) : current;
}

/**
 * A switch of the engines' grammar that version 1 does not serve: false is what the pack does anyway, true is
 * refused by name, and any other value is no switch.
 */
function refuseSwitch(entry, key, where, what) {
  const value = nested(entry, key);
  const flag = switchValue(typeof value === 'string' ? trimmed(value) : value, false);
  if (flag === undefined) throw new KafkaConfigError(`${where} '${key}' must be true or false`);
  if (flag) throw new KafkaConfigError(`${where} '${key}' ${NOT_SERVED} - ${what}`);
}

/** A key of the engines' grammar that version 1 does not serve: refused by name when it holds a value. */
function refuseValue(entry, key, where, what) {
  if (isSet(nested(entry, key))) throw new KafkaConfigError(`${where} '${key}' ${NOT_SERVED} - ${what}`);
}

/**
 * A binding's rules. A flow binding is the engines' direct routing into a flow, which a pack does not run: it is
 * refused by name, as REST automation refuses one.
 */
function routingOf(where, entry) {
  const flow = textOf(entry, FLOW, where);
  if (flow !== null) {
    throw new KafkaConfigError(`${where} flow binding is not available in a language pack - flows run in the ` +
      `engines (flow '${flow}'); name a function with 'flows' and 'task://<route>'`);
  }
  const flows = own(entry, FLOWS);
  if (flows === undefined || flows === null) throw new KafkaConfigError(`${where} is missing 'flows'`);
  if (!Array.isArray(flows) || flows.length === 0 || flows.some((item) => isMap(item) || Array.isArray(item))) {
    throw new KafkaConfigError(`${where} 'flows' must be a non-empty list of routing rules`);
  }
  const ruleStrings = [];
  for (const item of flows) {
    if (!isSet(item)) throw new KafkaConfigError(`${where} 'flows' contains an empty routing rule`);
    ruleStrings.push(trimmed(scalarText(item)));
  }
  try {
    return RoutingRuleSet.compile(ruleStrings);
  } catch (error) {
    if (!(error instanceof KafkaConfigError)) throw error;
    throw new KafkaConfigError(`${where} ${error.message}`);
  }
}

/**
 * The deadline of a function call: a duration such as 30s or 5m, 30 seconds without one - read by the pack's one
 * rule for a duration. `typed` is the value as YAML read it, and `shown` its text for the refusal.
 */
function ttlMsOf(typed, shown) {
  if (!isSet(typed)) return DEFAULT_TASK_TTL_MS;
  if (isMap(typed) || Array.isArray(typed)) throw new KafkaConfigError("consumer 'ttl' must be a text value");
  const ms = durationMs(typed);
  const text = trimmed(scalarText(isSet(shown) ? shown : typed));
  if (ms === undefined || ms <= 0) {
    throw new KafkaConfigError(`consumer 'ttl' must be a positive duration (e.g. '30s'), got '${text}'`);
  }
  if (ms > MAX_TIMER_MS) throw new KafkaConfigError(`consumer 'ttl' must be 24 days at most, got '${text}'`);
  return ms;
}

/** The keys of an entry that version 1 does not serve, each refused by name, after the keys before them in the engines' order. */
function refuseTheRest(entry, where) {
  refuseSwitch(entry, AUTO_COMMIT, where, 'an offset is committed after the function returns');
  refuseValue(entry, MAX_POLL_RECORDS, where, 'a binding takes one record at a time');
  for (const override of HEADER_OVERRIDES) {
    refuseValue(entry, override, where, `the headers are '${CID_HEADER}' and '${TRACEPARENT}'`);
  }
}

/**
 * Validate one entry. The checks run in the engines' order - the entry's own shape first, what it refers to last -
 * so an entry with two faults is refused for the same one in both packs.
 */
function bindingOf(index, entry, typedEntry, routes) {
  if (!isMap(entry)) throw new KafkaConfigError(`consumer[${index}] must be a map with 'topic' and 'flows'`);
  if (isSet(own(entry, TOPIC_PATTERN))) {
    throw new KafkaConfigError(`consumer[${index}] '${TOPIC_PATTERN}' ${NOT_SERVED} - name a literal 'topic'`);
  }
  const topic = textOf(entry, TOPIC, `consumer[${index}]`);
  if (topic === null) throw new KafkaConfigError(`consumer[${index}] is missing a 'topic'`);
  const where = `consumer[${index}] (topic '${topic}')`;
  const rules = routingOf(where, entry);
  refuseSwitch(entry, SCHEMA_ENABLED, where, "a value is bytes, or JSON by serializer 'json'");
  const serializer = textOf(entry, SERIALIZER, where);
  if (serializer !== null && serializer.toLowerCase() !== SERIALIZER_JSON) {
    throw new KafkaConfigError(`${where} unsupported 'serializer' '${serializer}' - only 'json' is supported`);
  }
  const ttlMs = ttlMsOf(own(typedEntry, TTL), own(entry, TTL));
  refuseValue(entry, PARTITION, where, 'a binding reads the partitions its group assigns');
  const group = textOf(entry, GROUP, where) ?? `${DEFAULT_GROUP_PREFIX}.${topic}`;
  const dlqTopic = textOf(entry, DLQ_TOPIC, where);
  if (dlqTopic !== null && dlqTopic === topic) {
    throw new KafkaConfigError(`${where} '${DLQ_TOPIC}' must not equal the source 'topic'`);
  }
  refuseTheRest(entry, where);
  for (const target of rules.targets()) {
    if (!routes.has(target.route)) {
      throw new KafkaConfigError(`${where} references unknown task route '${target.route}'`);
    }
  }
  return new Binding({ index, topic, group, rules, jsonSerializer: serializer !== null, ttlMs, dlqTopic });
}

/**
 * The bindings of an adapter file, as `readAdapter` read it. The whole file is validated before a consumer is
 * opened, so an entry that cannot be used stops the start and none is skipped. `routes` are the routes this
 * application has registered; a rule's target must be one of them. A key of an entry that the grammar does not
 * know is ignored, as the engines ignore it.
 */
export function loadBindings(document, routes, producerEnabled = true) {
  const entries = own(document.texts, CONSUMER);
  const typed = own(document.typed, CONSUMER);
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new KafkaConfigError("kafka-flow-adapter config must contain a non-empty 'consumer' list");
  }
  if (!producerEnabled) {
    // asked first, as the engines ask it: a dead letter is published through the producer
    entries.forEach((entry, index) => {
      if (isSet(own(entry, DLQ_TOPIC))) {
        throw new KafkaConfigError(`consumer[${index}] declares '${DLQ_TOPIC}' but the Kafka producer is ` +
          `disabled (${PRODUCER_ENABLED}=false) - dead letters are published through ` +
          `that producer; enable it or remove '${DLQ_TOPIC}'`);
      }
    });
  }
  const known = new Set(routes);
  return entries.map((entry, index) => bindingOf(index, entry, Array.isArray(typed) ? typed[index] : undefined, known));
}

// --- the pure half: a record in, a record out (shared vectors) --------------------------------

/**
 * One Kafka record as this extension reads it, apart from the client that delivered it: topic, partition, offset,
 * timestamp, key (bytes or null), headers (a list of [name, bytes or null]) and value (bytes or null).
 */
export function newRecord({ topic, partition, offset, timestamp, key = null, headers = [], value = null }) {
  return { topic, partition, offset, timestamp, key, headers, value };
}

/** Bytes as text, with the replacement character where they are no UTF-8. */
const textOfBytes = (bytes) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8');

/** A whole number of a JSON text that a double does not hold is kept with every digit. */
function exactNumber(_key, value, context) {
  if (typeof value === 'number' && !Number.isSafeInteger(value) && JSON_INTEGER.test(context?.source ?? '')) {
    return BigInt(context.source);
  }
  return value;
}

/**
 * What serializer: 'json' makes of a record's value: a JSON object is a map and a JSON array a list; anything else -
 * a scalar, text that is no JSON, no value - stays as it is and passes to the function, which fails into the retry
 * path when it cannot use it.
 */
export function bestEffortJson(value) {
  if (value === null || value === undefined) return null;
  const text = trimmed(textOfBytes(value));
  const map = text.startsWith('{') && text.endsWith('}');
  if (!map && !(text.startsWith('[') && text.endsWith(']'))) return value;
  let decoded;
  try {
    decoded = JSON.parse(text, exactNumber);
  } catch {
    return value;
  }
  const asAnnounced = map ? isMap(decoded) : Array.isArray(decoded);
  return asAnnounced ? decoded : value;
}

/**
 * The dataset a function receives, the one an engine's flow receives: header (the record's headers as text),
 * metadata (the record's own topic, partition, offset, timestamp and, when it has one, key) and body (the value as
 * bytes, or decoded by serializer: 'json'). A header that carries an observer's tag for an engine is left out.
 */
export function toDataset(record, jsonSerializer = false) {
  const header = {};
  for (const [name, raw] of record.headers) {
    if (!name.startsWith(OBSERVER_TAG_PREFIX)) {
      // defined, not assigned: a header named __proto__ is a header like any other
      Object.defineProperty(header, name, {
        value: raw === null || raw === undefined ? '' : textOfBytes(raw), writable: true, enumerable: true, configurable: true
      });
    }
  }
  const metadata = { topic: record.topic, partition: record.partition, offset: record.offset, timestamp: record.timestamp };
  if (record.key !== null && record.key !== undefined) metadata.key = textOfBytes(record.key);
  return { header, metadata, body: jsonSerializer ? bestEffortJson(record.value) : record.value };
}

/** The traceparent of a span; undefined when the trace id or the span is not in W3C form. */
export function formatTraceparent(traceId, spanId) {
  return typeof traceId === 'string' && typeof spanId === 'string' && TRACE_ID.test(traceId) && SPAN_ID.test(spanId)
    ? `00-${traceId}-${spanId}-01`
    : undefined;
}

/** A well-formed W3C traceparent as [trace id, parent span], read as the pack's REST automation reads one. */
export function parseTraceparent(value) {
  const match = TRACEPARENT_FORM.exec((value ?? '').trim().toLowerCase());
  return match ? [match[1], match[2]] : undefined;
}

/**
 * Whether an event header travels as a Kafka header as it is. Not the routing headers, not the caller's traceparent
 * (this hop stamps its own), not the correlation id (stamped from the resolved value), not a read-only header of
 * the framework, not a stale observer tag.
 */
const propagates = (key) => !HELD_BACK.has(key) && !key.startsWith(OBSERVER_TAG_PREFIX);

const MAX_JSON_DEPTH = 512;

/** A map's entries as JSON; a key without a value is left out, as the runtime's own writer leaves it out. */
function jsonMembers(value, depth) {
  const members = [];
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) members.push(`${JSON.stringify(key)}:${jsonText(item, depth + 1)}`);
  }
  return `{${members.join(',')}}`;
}

/**
 * A map or a list as JSON without a space, every character beyond ASCII as it is, a whole number past the ones a
 * double holds with every digit - what the Python twin writes for the same body. What is no JSON is refused: a
 * number that is not finite, bytes inside the body, an object that is no map.
 */
function jsonText(value, depth = 0) {
  if (depth > MAX_JSON_DEPTH) throw new RangeError('the body is nested too deep');
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RangeError('a number that is not finite is no JSON');
    return String(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => jsonText(item, depth + 1)).join(',')}]`;
  const prototype = typeof value === 'object' ? Object.getPrototypeOf(value) : undefined;
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(`a value of type ${value?.constructor?.name ?? typeof value} is no JSON`);
  }
  return jsonMembers(value, depth);
}

/**
 * An event's body as a record's value: bytes as they are, a map or a list as JSON - the other side of serializer:
 * 'json' - and no body as no value. Any other body is refused.
 */
export function bodyBytes(body) {
  if (body === null || body === undefined) return null;
  if (body instanceof Uint8Array) return Buffer.from(body);
  const plain = Array.isArray(body) || (typeof body === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(body)));
  if (!plain) throw new AppException(400, 'body must be bytes, a map or a list');
  try {
    return Buffer.from(jsonText(body), 'utf8');
  } catch (error) {
    throw new AppException(400, `body cannot be written as JSON - ${error.message}`);
  }
}

/** The partition a publish names, or null for the client's partitioner. */
function partitionOf(headers) {
  const given = own(headers, PARTITION_HEADER);
  if (given === undefined || given === null) return null;
  const partition = wholeNumber(given);
  if (partition === undefined || partition > MAX_PARTITION) {
    throw new AppException(400, `'${PARTITION_HEADER}' header must be a whole number`);
  }
  return partition;
}

/**
 * The record of one publish: the topic header names the topic, an optional partition header the partition, every
 * other header travels as a Kafka header, the correlation id is stamped under cid (the caller's own value first,
 * else the business correlation id of its transaction) and a fresh traceparent is stamped from this function's own
 * span, so the consuming side continues the trace. What it gives: topic, value (bytes, or null for a tombstone),
 * headers (a map of bytes by name), partition (or null) and key (null).
 */
export function outboundRecord(headers, body, trace) {
  const topic = trimmed(own(headers, TOPIC_HEADER) || '');
  if (!topic) throw new AppException(400, `Missing '${TOPIC_HEADER}' header`);
  const partition = partitionOf(headers);
  if (trimmed(own(headers, SUBJECT_HEADER) || '')) {
    throw new AppException(400, `'${SUBJECT_HEADER}' header set but the Schema Registry ${NOT_SERVED}`);
  }
  const out = new Map();
  for (const [key, value] of Object.entries(headers)) {
    if (propagates(key)) out.set(key, Buffer.from(String(value), 'utf8'));
  }
  const cid = Object.hasOwn(headers, CID_HEADER) ? headers[CID_HEADER] : own(headers, MY_CORRELATION_ID);
  if (cid !== undefined && cid !== null) out.set(CID_HEADER, Buffer.from(String(cid), 'utf8'));
  const traceparent = trace ? formatTraceparent(trace.traceId, trace.spanId) : undefined;
  if (traceparent !== undefined) out.set(TRACEPARENT, Buffer.from(traceparent, 'utf8'));
  return { topic, value: bodyBytes(body), headers: out, partition, key: null };
}

/**
 * The copy of a record for the dead-letter topic: its key, its value and its headers as they came, with the topic
 * it came from and why it failed.
 */
export function deadLetter(record, dlqTopic, cause) {
  const headers = new Map();
  for (const [name, raw] of record.headers) headers.set(name, raw === null || raw === undefined ? Buffer.alloc(0) : raw);
  headers.set(DLQ_ORIGIN_TOPIC_HEADER, Buffer.from(record.topic, 'utf8'));
  headers.set(DLQ_ERROR_HEADER, Buffer.from(cause, 'utf8'));
  return { topic: dlqTopic, value: record.value, headers, partition: null, key: record.key };
}

// --- the pure half: the client configuration (shared vectors) --------------------------------

/** How a failed call is retried and how long a dead-letter write may take. */
export function retryPolicy({ maxRetries = DEFAULT_MAX_RETRIES, backoffMs = DEFAULT_RETRY_BACKOFF_MS,
  dlqTimeoutMs = DEFAULT_DLQ_TIMEOUT_MS } = {}) {
  return { maxRetries, backoffMs, dlqTimeoutMs };
}

/** The leaves of a YAML template under their dotted keys; a list is refused by its key's name. */
function flattenTemplate(prefix, node, out) {
  if (isMap(node)) {
    for (const [key, value] of Object.entries(node)) flattenTemplate(prefix ? `${prefix}.${key}` : key, value, out);
  } else if (Array.isArray(node)) {
    throw new KafkaConfigError(`Kafka client template key '${prefix}' must be a text value`);
  } else if (prefix && node !== null && node !== undefined) {
    out.set(prefix, scalarText(node));
  }
}

/** The key=value lines of a properties template; # and ! open a comment line. */
function propertyLines(text, out) {
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const line = trimmed(raw);
    const separator = line.indexOf('=');
    if (line && !line.startsWith('#') && !line.startsWith('!') && separator >= 0) {
      out.set(trimmed(line.slice(0, separator)), trimmed(line.slice(separator + 1)));
    }
  }
}

/**
 * A client template as the client's settings: key=value lines (# and ! open a comment line), or a YAML map whose
 * nested keys are joined by periods. Every value goes through the configuration's ${ENV_VAR:default} substitution;
 * a value that resolves to nothing leaves its key out. A key that only a Java client has is left out, and `note`
 * is told its name.
 */
export function parseTemplate(text, yamlForm, resolveValue, note) {
  const pairs = new Map();
  if (yamlForm) flattenTemplate('', parseYamlAsText(text), pairs);
  else propertyLines(text, pairs);
  const config = {};
  for (const [key, value] of pairs) {
    if (JVM_ONLY_KEYS.has(key)) {
      note?.(key);
      continue;
    }
    const resolved = resolveValue(value);
    if (key && resolved !== undefined && resolved !== null && resolved !== '') {
      Object.defineProperty(config, key, { value: resolved, writable: true, enumerable: true, configurable: true });
    }
  }
  return config;
}

/**
 * Resolve a template's group.protocol=auto in place; classic and consumer stay as written. This client has no
 * probe for the cluster's features, so auto starts with the consumer protocol of KIP-848 and the binding falls
 * back to classic once, at its first join, when the broker refuses it - the Rust engine's resolution. True when
 * the configuration now holds that first try. A template that also sets client-side tuning the consumer protocol
 * does not allow resolves to classic, and `conflicting` is told the keys.
 */
export function resolveGroupProtocol(config, conflicting) {
  if (trimmed(own(config, GROUP_PROTOCOL) ?? '').toLowerCase() !== 'auto') return false;
  const conflicts = CONSUMER_PROTOCOL_CONFLICTS.filter((key) => Object.hasOwn(config, key));
  if (conflicts.length > 0) {
    config[GROUP_PROTOCOL] = 'classic';
    conflicting?.(conflicts);
    return false;
  }
  config[GROUP_PROTOCOL] = 'consumer';
  return true;
}

/**
 * The longest a binding may take between two polls: every attempt at its deadline, the pauses between them, and a
 * margin - up to the 24 hours the client allows.
 */
export function pollIntervalEnvelopeMs(binding, policy) {
  const envelope = (policy.maxRetries + 1) * binding.ttlMs + policy.maxRetries * policy.backoffMs + POLL_INTERVAL_HEADROOM_MS;
  return Math.min(envelope, CLIENT_MAX_POLL_INTERVAL_MS);
}

/**
 * A binding's consumer settings over the template: its group, a manual commit, the group protocol resolved, and
 * max.poll.interval.ms raised to cover the binding's longest processing, never lowered below the client's own five
 * minutes. A value the template sets itself is the operator's and stays, with a warning when the processing can
 * take longer. What it gives: config; optimistic - the template's auto chose the consumer protocol as a first
 * try; conflicts - the template's keys that made auto resolve to classic; shortIntervalMs - the binding's longest
 * processing when the template's own max.poll.interval.ms is below it, else null.
 */
export function consumerPlan(template, binding, policy) {
  const config = { ...template };
  config['group.id'] = binding.group;
  config['enable.auto.commit'] = 'false';
  const conflicts = [];
  const optimistic = resolveGroupProtocol(config, (keys) => conflicts.push(...keys));
  const envelope = pollIntervalEnvelopeMs(binding, policy);
  let shortIntervalMs = null;
  if (Object.hasOwn(config, MAX_POLL_INTERVAL_MS)) {
    const explicit = wholeNumber(config[MAX_POLL_INTERVAL_MS]);
    if (explicit !== undefined && envelope > explicit) shortIntervalMs = envelope;
  } else {
    config[MAX_POLL_INTERVAL_MS] = String(Math.max(KAFKA_DEFAULT_MAX_POLL_INTERVAL_MS, envelope));
  }
  return { config, optimistic, conflicts, shortIntervalMs };
}

/**
 * The producer's settings over the template: the partitioner defaults to the one that spreads a record without a
 * key at random and hashes a key as the Java client does.
 */
export function producerConfig(template) {
  const config = { ...template };
  if (!Object.hasOwn(config, 'partitioner')) config.partitioner = DEFAULT_PARTITIONER;
  return config;
}

/**
 * The settings of the health probe: how the cluster is reached and nothing else, so the probe joins no group and is
 * the same whichever template it is taken from. The switch for the verification of the server's certificate is one
 * of them, though its name begins like no other security setting: without it the probe of a template that switches
 * the verification off would verify, and report a cluster as down that the consumers reach.
 */
export function probeConfig(template) {
  const config = {};
  for (const [key, value] of Object.entries(template)) {
    if (key === BOOTSTRAP_SERVERS || key === 'client.id' || key === CERTIFICATE_VERIFICATION ||
        key.startsWith('security.') || key.startsWith('sasl.') || key.startsWith('ssl.')) {
      config[key] = value;
    }
  }
  return config;
}

/**
 * Whether a client error says that the broker does not offer the consumer protocol of KIP-848 - the group heartbeat
 * refused as a feature or as a version that is not supported - and not a fault that the classic protocol would meet
 * too. A librdkafka client reports the refusal as a fatal error, whose code says fatal and whose text says the
 * rest; a client that reports the broker's own code is read by that code.
 */
export function consumerProtocolRejected(code, reason) {
  if (!reason.includes('ConsumerGroupHeartbeat')) return false;
  if (code === ERR_UNSUPPORTED_FEATURE || code === ERR_UNSUPPORTED_VERSION) return true;
  return code === ERR_FATAL && reason.includes('not supported');
}

/**
 * How long a binding pauses after its nth failure in a row: one second, doubling, thirty seconds at most - a broker
 * that is down is not polled in a tight loop.
 */
export function failurePauseMs(failures) {
  return Math.min(MAX_FAILURE_BACKOFF_MS, 1000 * 2 ** Math.min(Math.max(failures, 1) - 1, 5));
}

// --- the pure half: one delivery (shared vectors) --------------------------------------------

/** What a failure is called in a line: its type, never its text - a call's failure may hold what the function was given. */
const typeOf = (error) => (error instanceof Error ? error.name : typeof error);

/**
 * The errors a client error holds, itself first. This client wraps what went wrong: a call that it tried four times
 * holds the error of each attempt, and an error of the broker holds the broker's code and text.
 */
function chainOf(error) {
  const chain = [];
  const visit = (item, depth) => {
    if (item === null || typeof item !== 'object' || depth > 8 || chain.length >= 32 || chain.includes(item)) return;
    chain.push(item);
    for (const inner of Array.isArray(item.errors) ? item.errors : []) visit(inner, depth + 1);
    visit(item.cause, depth + 1);
  };
  visit(error, 0);
  return chain;
}

/** What the errors of a chain say, each text once, in the chain's order. */
function saidBy(error) {
  const said = [];
  for (const item of chainOf(error)) {
    const text = typeof item.message === 'string' ? item.message : '';
    if (text && !said.includes(text)) said.push(text);
  }
  return said;
}

/**
 * Why a client call failed, as text: the client's own reason, else the failure's type. Of an error that wraps
 * others, what it says itself and the last two things said inside it, which are the nearest to the cause.
 */
export function reasonOf(error) {
  const said = saidBy(error);
  if (said.length === 0) return typeOf(error);
  const parts = said.length <= 3 ? said : [said[0], ...said.slice(-2)];
  return parts.join(' - ').slice(0, MAX_REASON);
}

/** The broker's code in a client error, when the broker answered and refused; undefined when it did not answer. */
export function codeOf(error) {
  for (const item of chainOf(error)) {
    if (typeof item.apiCode === 'number') return item.apiCode;
  }
  return undefined;
}

/** The dead-letter topic's turn: the record is written there, or dropped with an ERROR that says DATA LOSS. */
async function toDeadLetter(record, binding, policy, cause, writeDeadLetter) {
  if (binding.dlqTopic === null) {
    log.error(`DATA LOSS: no dlq-topic configured; dropping '${record.topic}' offset ${record.offset} after a failure ` +
      `(set dlq-topic to retain failed messages) - ${cause}`);
    return true;
  }
  if (!writeDeadLetter) {
    log.error(`DATA LOSS: no dead-letter publisher; dropping '${record.topic}' offset ${record.offset} after a failure ` +
      `- ${cause}`);
    return true;
  }
  try {
    await writeDeadLetter(deadLetter(record, binding.dlqTopic, cause), policy.dlqTimeoutMs);
    log.warn(`'${record.topic}' offset ${record.offset} is on the dead-letter topic ${binding.dlqTopic}`);
  } catch (error) {
    // the last line of defence failed: the record is dropped, loudly, and the partition lives
    log.error(`DATA LOSS: dead-letter write to ${binding.dlqTopic} failed; dropping '${record.topic}' offset ` +
      `${record.offset} to avoid a redelivery storm (ensure the DLQ topic exists) - ${reasonOf(error)}; ` +
      `the failure was: ${cause}`);
  }
  return true;
}

/** One attempt: the status of the function's answer, or why the call failed outside the function. */
async function attemptOnce(invoke, target, dataset, record, ttlMs) {
  try {
    const status = await invoke(target, dataset, record, ttlMs);
    return status < 400 ? undefined : `${target.label} returned status ${status}`;
  } catch (error) {
    // a call that fails outside the function joins the same retries
    log.warn(`${target.label} could not be called - ${typeOf(error)}`);
    return `${target.label} failed before it answered`;
  }
}

/**
 * Hand one record to its function, with the retries, and to the dead-letter topic when they are used up. True when
 * the offset may be committed: the function succeeded, the record is on the dead-letter topic, or it was dropped
 * with an ERROR because there is no dead-letter topic or the write to it failed - to hold the partition for it
 * would run the same failure again without an end. False only when the application is stopping, so the record
 * comes again.
 *
 * `invoke` calls the function and returns the status of its answer: below 400 is success, and a time-out is the 408
 * the call returns. `pause` waits between two attempts and says false when the application is stopping.
 */
export async function deliver(record, binding, policy, invoke, writeDeadLetter, pause) {
  let dataset = toDataset(record, binding.jsonSerializer);
  const target = binding.rules.select(dataset.header, dataset.body);
  for (let attempt = 0; ; attempt += 1) {
    // a function may have changed what it was given: every attempt gets its own
    if (attempt > 0) dataset = toDataset(record, binding.jsonSerializer);
    const cause = await attemptOnce(invoke, target, dataset, record, binding.ttlMs);
    if (cause === undefined) return true;
    if (attempt >= policy.maxRetries) {
      log.warn(`${target.label} failed for a '${record.topic}' message after ${attempt + 1} attempt(s) - ${cause}`);
      return toDeadLetter(record, binding, policy, cause, writeDeadLetter);
    }
    log.warn(`${target.label} failed for a '${record.topic}' message (attempt ${attempt + 1}/${policy.maxRetries}); ` +
      `retrying - ${cause}`);
    if (!await pause(policy.backoffMs)) return false;
  }
}

// --- the settings -----------------------------------------------------------------------------

function switchOf(config, key) {
  const flag = switchValue(config.get(key), true);
  if (flag === undefined) throw new KafkaConfigError(`${key} must be true or false`);
  return flag;
}

function wholeOf(config, key, defaultValue, minimum) {
  const value = config.get(key);
  const number = value === undefined || value === null ? defaultValue : wholeNumber(value);
  if (number === undefined || number < minimum || number > MAX_TIMER_MS) {
    throw new KafkaConfigError(`${key} must be a whole number from ${minimum} to ${MAX_TIMER_MS}`);
  }
  return number;
}

function durationOf(config, key, defaultValue) {
  const value = config.get(key);
  const ms = durationMs(value === undefined || value === null ? defaultValue : value);
  if (ms === undefined || ms > MAX_TIMER_MS) throw new KafkaConfigError(`${key} must be a duration such as 5s or 2m`);
  return ms;
}

/** The extension's settings, read once when the application starts; a value that cannot be read stops the start by its key's name. */
export function loadSettings(config) {
  for (const key of SETTINGS_NOT_SERVED) {
    if (config.getProperty(key)) {
      throw new KafkaConfigError(`${key} ${NOT_SERVED} - the headers are '${CID_HEADER}' and '${TRACEPARENT}'`);
    }
  }
  const adapter = (config.getProperty(YAML_ADAPTER) ?? '').trim() || null;
  const policy = retryPolicy({
    maxRetries: wholeOf(config, MAX_RETRIES, DEFAULT_MAX_RETRIES, 0),
    backoffMs: wholeOf(config, RETRY_BACKOFF, DEFAULT_RETRY_BACKOFF_MS, 0),
    dlqTimeoutMs: wholeOf(config, DLQ_TIMEOUT, DEFAULT_DLQ_TIMEOUT_MS, 1)
  });
  return { producerEnabled: switchOf(config, PRODUCER_ENABLED), consumerEnabled: switchOf(config, CONSUMER_ENABLED), adapter, policy };
}

/**
 * The file a location names: classpath: is the resources folder next to the application file, file: an absolute
 * path, a relative path is under the application file's folder; undefined when the application file is unknown.
 */
function resolveLocation(config, location) {
  let value = location.trim();
  if (value.startsWith('classpath:')) {
    return config.resourcesDir === undefined ? undefined : join(config.resourcesDir, value.slice('classpath:'.length).replace(/^\/+/, ''));
  }
  if (value.startsWith('file:')) value = value.slice('file:'.length);
  if (isAbsolute(value)) return value;
  return config.appDir === undefined ? undefined : join(config.appDir, value);
}

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

const noteJvmOnly = (key) => log.info(`Ignoring JVM-only Kafka template key '${key}' (this pack's client has no such setting)`);

/**
 * A client template. A location the application names (one, or several separated by commas as a chain to fall back
 * along) must lead to a file; without one, the file of that name in the application's resources folder is read,
 * and the template this module carries when there is none.
 */
export function loadTemplate(config, key, name, embedded) {
  const configured = (config.getProperty(key) ?? '').trim();
  const locations = configured
    ? configured.split(',').map((part) => part.trim()).filter(Boolean)
    : [`classpath:/${name}.properties`, `classpath:/${name}.yml`, `classpath:/${name}.yaml`];
  const resolveValue = (value) => config.resolveProperty(value);
  for (const location of locations) {
    const path = resolveLocation(config, location);
    if (path !== undefined && isFile(path)) {
      return parseTemplate(readFileSync(path, 'utf8'), path.endsWith('.yml') || path.endsWith('.yaml'), resolveValue, noteJvmOnly);
    }
  }
  if (configured) throw new KafkaConfigError(`No Kafka client config found at any of: ${configured}`);
  return parseTemplate(embedded, false, resolveValue, noteJvmOnly);
}

/** Every text of a loaded YAML document through the configuration's ${ENV_VAR:default} substitution. */
function substituteValues(data, resolveValue) {
  if (typeof data === 'string') return resolveValue(data) ?? data;
  if (Array.isArray(data)) return data.map((item) => substituteValues(item, resolveValue));
  if (isMap(data)) {
    const out = {};
    for (const [key, value] of Object.entries(data)) {
      Object.defineProperty(out, key, { value: substituteValues(value, resolveValue), writable: true, enumerable: true, configurable: true });
    }
    return out;
  }
  return data;
}

/** The adapter file yaml.kafka.flow.adapter names, with ${ENV_VAR:default} resolved in every value. */
export function loadAdapter(config, location) {
  let first = location;
  if (location.includes(',')) {
    log.warn(`${YAML_ADAPTER} names several locations - this pack reads the first`);
    first = location.split(',', 1)[0];
  }
  const path = resolveLocation(config, first);
  if (path === undefined || !isFile(path)) {
    throw new KafkaConfigError(`Kafka flow adapter configuration not found - ${first}`);
  }
  const document = readAdapter(readFileSync(path, 'utf8'));
  const resolveValue = (value) => config.resolveProperty(value);
  return { texts: substituteValues(document.texts, resolveValue), typed: substituteValues(document.typed, resolveValue) };
}

// --- the client's options: a template's keys as this client takes them -----------------------

const TEMPLATE_KEY = "Kafka client template key '";
const DEFAULT_CLIENT_ID = 'mercury-minimalist-kafka';
// Kafka's default for delivery.timeout.ms: a record that the cluster has not acknowledged by then has failed
const DEFAULT_DELIVERY_TIMEOUT_MS = 120000;
const SECURITY_PROTOCOLS = ['PLAINTEXT', 'SSL', 'SASL_PLAINTEXT', 'SASL_SSL'];
const SASL_MECHANISMS = ['PLAIN', 'SCRAM-SHA-256', 'SCRAM-SHA-512'];
const COMPRESSIONS = ['none', 'gzip', 'snappy', 'lz4', 'zstd'];
const GROUP_PROTOCOLS = ['classic', 'consumer'];
// auto.offset.reset as the client's word for where a group without a committed offset begins
const OFFSET_RESETS = new Map([['earliest', 'earliest'], ['latest', 'latest'], ['none', 'fail']]);
const ISOLATION_LEVELS = ['read_committed', 'read_uncommitted'];
const ACKS = ['all', '-1', '0', '1'];
const upper = (text) => text.toUpperCase();
const lower = (text) => text.toLowerCase();

/** Set an option that the template gave a value for. */
const given = (options, name, value) => {
  if (value !== undefined) options[name] = value;
};

/**
 * A template's keys, each read once and by its kind. A value that cannot be read is refused by its key's name and
 * never by its text, which may be a credential; `done` refuses the first key that nothing read, since this client
 * would not be given it.
 */
class TemplateReader {
  constructor(config, kind) {
    this.config = config;
    this.kind = kind;
    this.read = new Set();
  }

  refusal(key, what) {
    return new KafkaConfigError(`${TEMPLATE_KEY}${key}' ${what}`);
  }

  text(key) {
    this.read.add(key);
    const value = own(this.config, key);
    return value === undefined || value === null ? undefined : trimmed(scalarText(value));
  }

  oneOf(key, allowed, fold) {
    const value = this.text(key);
    if (value === undefined) return undefined;
    const folded = fold(value);
    if (!allowed.includes(folded)) throw this.refusal(key, `must be one of ${allowed.join(', ')}`);
    return folded;
  }

  whole(key, minimum = 0) {
    const value = this.text(key);
    if (value === undefined) return undefined;
    const number = wholeNumber(value);
    if (number === undefined || number < minimum || number > MAX_TIMER_MS) {
      throw this.refusal(key, `must be a whole number from ${minimum} to ${MAX_TIMER_MS}`);
    }
    return number;
  }

  flag(key) {
    const value = this.text(key);
    if (value === undefined) return undefined;
    const flag = switchValue(value, undefined);
    if (flag === undefined) throw this.refusal(key, 'must be true or false');
    return flag;
  }

  file(key) {
    const path = this.text(key);
    if (path === undefined) return undefined;
    try {
      return readFileSync(path);
    } catch {
      throw this.refusal(key, 'names a file that cannot be read');
    }
  }

  done() {
    for (const key of Object.keys(this.config)) {
      if (!this.read.has(key)) throw this.refusal(key, `is not served by this pack's Kafka client for a ${this.kind}`);
    }
  }
}

/** The TLS settings, read whatever the security protocol is and used when it has TLS: the files as their content. */
function tlsOptions(reader) {
  const tls = {};
  given(tls, 'ca', reader.file('ssl.ca.location'));
  given(tls, 'cert', reader.file('ssl.certificate.location'));
  given(tls, 'key', reader.file('ssl.key.location'));
  given(tls, 'passphrase', reader.text('ssl.key.password'));
  if (reader.flag(CERTIFICATE_VERIFICATION) === false) tls.rejectUnauthorized = false;
  // none: the certificate is verified and the name in it is not compared with the server's
  if (reader.oneOf('ssl.endpoint.identification.algorithm', ['https', 'none'], lower) === 'none') {
    tls.checkServerIdentity = () => undefined;
  }
  return tls;
}

/** The login of a SASL security protocol: a mechanism with a user id and a password. */
function saslOptions(reader, protocol) {
  const mechanism = reader.oneOf('sasl.mechanism', SASL_MECHANISMS, upper);
  const username = reader.text('sasl.username');
  const password = reader.text('sasl.password');
  if (!protocol.startsWith('SASL_')) return undefined;
  if (mechanism === undefined) throw reader.refusal('sasl.mechanism', `must be one of ${SASL_MECHANISMS.join(', ')}`);
  if (!username) throw reader.refusal('sasl.username', 'is required with a SASL security protocol');
  if (!password) throw reader.refusal('sasl.password', 'is required with a SASL security protocol');
  return { mechanism, username, password };
}

/** How the cluster is reached, the same for every kind of client: the servers, the client's name, TLS, the login and the waits. */
function connectionOptions(reader) {
  const servers = (reader.text(BOOTSTRAP_SERVERS) ?? '').split(',').map((entry) => trimmed(entry)).filter(Boolean);
  if (servers.length === 0) throw reader.refusal(BOOTSTRAP_SERVERS, 'must name at least one server as host:port');
  // a server is a host and a port: a user id, a password and a path have no place in it
  if (servers.some((entry) => /[@/\s]/.test(entry))) {
    throw reader.refusal(BOOTSTRAP_SERVERS, 'must be a list of host:port, separated by commas');
  }
  const options = { clientId: reader.text('client.id') || DEFAULT_CLIENT_ID, bootstrapBrokers: servers };
  const protocol = reader.oneOf('security.protocol', SECURITY_PROTOCOLS, upper) ?? 'PLAINTEXT';
  const tls = tlsOptions(reader);
  if (protocol.endsWith('SSL')) options.tls = tls;
  given(options, 'sasl', saslOptions(reader, protocol));
  given(options, 'requestTimeout', reader.whole('request.timeout.ms', 1));
  given(options, 'connectTimeout', reader.whole('socket.connection.setup.timeout.ms', 1));
  given(options, 'retryDelay', reader.whole('retry.backoff.ms'));
  given(options, 'metadataMaxAge', reader.whole('metadata.max.age.ms', 1));
  given(options, 'connectionsMaxIdle', reader.whole('connections.max.idle.ms'));
  return options;
}

/**
 * A binding's consumer settings as this client takes them: `client` for the consumer, `stream` for what it reads.
 * The offset is committed by the binding, a group without a committed offset begins where auto.offset.reset says,
 * and max.poll.interval.ms is the group's rebalance timeout, which is what a Java client sends it as.
 */
export function consumerOptions(config) {
  const reader = new TemplateReader(config, 'consumer');
  const client = connectionOptions(reader);
  client.groupId = reader.text('group.id');
  if (!client.groupId) throw reader.refusal('group.id', 'is required');
  if (reader.flag('enable.auto.commit') === true) {
    throw reader.refusal('enable.auto.commit', 'must be false - a binding commits an offset after its function has returned');
  }
  client.groupProtocol = reader.oneOf(GROUP_PROTOCOL, GROUP_PROTOCOLS, lower) ?? 'classic';
  const session = reader.whole('session.timeout.ms', 1);
  const heartbeat = reader.whole('heartbeat.interval.ms', 1);
  // the classic protocol's assignor of this client is round robin
  reader.oneOf('partition.assignment.strategy', ['roundrobin'], lower);
  if (client.groupProtocol === 'consumer') {
    const conflict = CONSUMER_PROTOCOL_CONFLICTS.find((key) => Object.hasOwn(config, key));
    if (conflict !== undefined) throw reader.refusal(conflict, `cannot be used with ${GROUP_PROTOCOL}=consumer`);
  } else {
    given(client, 'sessionTimeout', session);
    given(client, 'heartbeatInterval', heartbeat);
  }
  given(client, 'rebalanceTimeout', reader.whole(MAX_POLL_INTERVAL_MS, 1));
  client.autocreateTopics = reader.flag('allow.auto.create.topics') ?? false;
  const reset = reader.oneOf('auto.offset.reset', [...OFFSET_RESETS.keys()], lower) ?? 'latest';
  const stream = { autocommit: false, mode: 'committed', fallbackMode: OFFSET_RESETS.get(reset) };
  const isolation = reader.oneOf('isolation.level', ISOLATION_LEVELS, lower);
  if (isolation !== undefined) {
    stream.isolationLevel = isolation === 'read_committed' ? Kafka.FetchIsolationLevels.READ_COMMITTED
      : Kafka.FetchIsolationLevels.READ_UNCOMMITTED;
  }
  given(stream, 'minBytes', reader.whole('fetch.min.bytes', 1));
  given(stream, 'maxBytes', reader.whole('fetch.max.bytes', 1));
  given(stream, 'maxBytesPerPartition', reader.whole('max.partition.fetch.bytes', 1));
  given(stream, 'maxWaitTime', reader.whole('fetch.max.wait.ms'));
  reader.done();
  return { client, stream };
}

/**
 * The partition of a record that names none: a key is hashed as the Java client hashes it, and a record without a
 * key goes to any partition. The client takes the number modulo the topic's partitions.
 */
const javaPartitioner = (message, key) => (key ? Kafka.compatibilityPartitioner(message, key) : randomInt(0x7fffffff));

/**
 * The producer's settings as this client takes them. Idempotence is Kafka's default and needs acks=all: a template
 * that asks for less without naming idempotence gets a producer without it, and one that names both is refused, as
 * a Java client decides. Every send has a deadline, delivery.timeout.ms: this client would otherwise wait without
 * an end for a cluster that does not answer.
 */
export function producerOptions(config) {
  const reader = new TemplateReader(config, 'producer');
  const options = connectionOptions(reader);
  const idempotence = reader.flag('enable.idempotence');
  const acks = reader.oneOf('acks', ACKS, lower) ?? 'all';
  const strong = acks === 'all' || acks === '-1';
  if (idempotence === true && !strong) throw reader.refusal('acks', 'must be all when enable.idempotence is true');
  options.idempotent = idempotence ?? strong;
  if (strong) options.acks = Kafka.ProduceAcks.ALL;
  else options.acks = acks === '0' ? Kafka.ProduceAcks.NO_RESPONSE : Kafka.ProduceAcks.LEADER;
  const compression = reader.oneOf('compression.type', COMPRESSIONS, lower);
  if (compression !== undefined && compression !== 'none') options.compression = compression;
  given(options, 'linger', reader.whole('linger.ms'));
  given(options, 'batchMaxBytes', reader.whole('batch.size', 1));
  given(options, 'retries', reader.whole('retries'));
  options.sendTimeout = reader.whole('delivery.timeout.ms', 1) ?? DEFAULT_DELIVERY_TIMEOUT_MS;
  // the one partitioner: the Java client's hash for a key, any partition without one
  reader.oneOf('partitioner', [DEFAULT_PARTITIONER], lower);
  options.partitioner = javaPartitioner;
  // a producer may create a topic when the broker allows it, as a Java producer may
  options.autocreateTopics = true;
  reader.done();
  return options;
}

/** The health probe's settings as this client takes them: one request that is not tried again, answered in time or not at all. */
export function probeOptions(config, timeoutMs) {
  const reader = new TemplateReader(config, 'health probe');
  const options = connectionOptions(reader);
  reader.done();
  return { ...options, retries: 0, connectTimeout: timeoutMs, requestTimeout: timeoutMs };
}

// --- the clients: the seams a test replaces --------------------------------------------------

/**
 * What keeps the lines about a client to a number an operator can read. A cluster that cannot be reached is found
 * out with every attempt: a line is written when its kind is new or was last written a window ago, and the lines of
 * that kind in between are counted. The kind of a line is its text without its numbers, which change from one
 * attempt to the next.
 */
export class Repeats {
  constructor(clock = () => performance.now()) {
    this.clock = clock;
    this.kinds = new Map();
  }

  /** Undefined for a line that is not written; else how many lines of its kind were held back since the last one that was. */
  admit(text) {
    const kind = text.replace(DIGITS, '#');
    const now = this.clock();
    const last = this.kinds.get(kind);
    if (last !== undefined && now - last.written < timing.repeatWindowMs) {
      last.held += 1;
      return undefined;
    }
    if (this.kinds.size >= REPEAT_KINDS) this.kinds.clear();
    this.kinds.set(kind, { written: now, held: 0 });
    return last?.held ?? 0;
  }

  /** Write a line about a client, unless it repeats one inside the window. */
  log(level, text) {
    const held = this.admit(text);
    if (held === undefined) return;
    const seconds = Math.round(timing.repeatWindowMs / 1000);
    log[level](held > 0 ? `${text} (${held} more of this kind in the last ${seconds} s)` : text);
  }
}

/** The clients and what limits their lines: a test replaces a member, and the code below asks this table every time. */
export const clients = {
  repeats: new Repeats(),
  /** The application's producer. */
  producer: (options) => new Kafka.Producer(options),
  /** A binding's consumer: a new one every time the binding joins its group. */
  consumer: (options) => new Kafka.Consumer(options),
  /** The health probe: a client that joins no group and produces nothing. */
  probe: (options) => new Kafka.Admin(options)
};

const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });

const asBytes = (value) => {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value);
};

/** Close a client or a stream, and wait for it for the grace at most; a close that fails has ended it all the same. */
async function closeQuietly(close) {
  let timer;
  const late = new Promise((done) => { timer = setTimeout(done, timing.shutdownGraceMs); });
  try {
    await Promise.race([Promise.resolve().then(close), late]);
  } catch {
    // what was to be closed is gone either way
  } finally {
    clearTimeout(timer);
  }
}

/** A client's message as a record: a header written twice is there twice, and an offset is a number. */
export function recordOf(message) {
  const headers = [];
  for (const [name, raw] of message.headerEntries ?? message.headers ?? []) headers.push([String(name), asBytes(raw)]);
  return newRecord({
    topic: message.topic, partition: message.partition, offset: Number(message.offset), timestamp: Number(message.timestamp ?? 0),
    key: asBytes(message.key), headers, value: asBytes(message.value)
  });
}

// --- the publisher: one producer for the application ------------------------------------------

/**
 * The application's one producer. The client is built when the publisher is, so that a key it is not given stops
 * the start; it reaches the cluster by itself, when the first record is published.
 *
 * A publish first asks for the topic's partitions - the client holds them for a few seconds, so this is seldom a
 * request - which settles at once what a send would wait for: a cluster that does not answer is a 503 with the
 * reason, and a topic that the broker does not have and does not create is a failed delivery. The record is then
 * handed to the client without a wait, and the client's answer tells the caller when the broker has acknowledged it.
 */
export class Publisher {
  constructor(config) {
    this.options = producerOptions(config);
    this.client = clients.producer(this.options);
    this.inFlight = new Set();
    this.closed = false;
  }

  /** How many partitions a topic has; a topic that is not there is created when the broker allows it. */
  async partitionsOf(topic) {
    try {
      const metadata = await this.client.metadata({ topics: [topic], autocreateTopics: true, retries: METADATA_RETRIES });
      return metadata.topics.get(topic)?.partitionsCount ?? 0;
    } catch (error) {
      const reason = reasonOf(error);
      clients.repeats.log('warn', `Kafka delivery to ${topic} failed - ${reason}`);
      // the broker answered and refused: a topic it does not have and does not create, a grant that is missing
      if (codeOf(error) !== undefined) throw new AppException(500, `Kafka delivery failed - ${reason}`);
      throw new AppException(503, `Kafka producer cannot reach the cluster - ${reason}`);
    }
  }

  /** One send, which never fails as a promise: a delivery that failed is a line, and what `delivered` is told. */
  async send(options, topic, delivered) {
    let failure;
    try {
      await this.client.send(options);
    } catch (error) {
      failure = reasonOf(error);
      // once for each record, whoever the caller is
      log.warn(`Kafka delivery to ${topic} failed - ${failure}`);
    }
    delivered?.(failure);
  }

  /**
   * Hand a record to the client; `delivered` is called when the delivery is known, with undefined or with the
   * reason it failed. A record for a partition that the topic does not have is refused: this client would write
   * it to another one. `timeoutMs` is the record's own deadline, for a caller that has one.
   */
  async publish(record, delivered, timeoutMs) {
    if (this.closed) throw new AppException(503, 'Kafka producer is closed');
    const partitions = await this.partitionsOf(record.topic);
    if (this.closed) throw new AppException(503, 'Kafka producer is closed');
    if (record.partition !== null && record.partition >= partitions) {
      throw new AppException(500, `Kafka delivery failed - partition ${record.partition} is not one of the ${partitions} ` +
        `of topic ${record.topic}`);
    }
    const message = { topic: record.topic, headers: new Map() };
    for (const [name, raw] of record.headers) message.headers.set(Buffer.from(name, 'utf8'), asBytes(raw) ?? Buffer.alloc(0));
    given(message, 'key', asBytes(record.key) ?? undefined);
    given(message, 'value', asBytes(record.value) ?? undefined);
    given(message, 'partition', record.partition ?? undefined);
    const options = { messages: [message] };
    given(options, 'sendTimeout', timeoutMs);
    const sent = this.send(options, record.topic, delivered);
    this.inFlight.add(sent);
    const settled = () => this.inFlight.delete(sent);
    sent.then(settled, settled);
  }

  /** Publish and wait for the broker's acknowledgement, the dead-letter write. */
  async publishConfirmed(record, timeoutMs) {
    let timer;
    const failure = await new Promise((done, fail) => {
      timer = setTimeout(() => fail(new DeliveryFailed(`no acknowledgement in ${timeoutMs} ms`)), timeoutMs);
      this.publish(record, done, timeoutMs).catch(fail);
    }).finally(() => clearTimeout(timer));
    if (failure !== undefined) throw new DeliveryFailed(failure);
  }

  /**
   * Wait for the records that are on their way, for the grace at most, then close the client. The wait is the
   * publisher's: this client's own close ends a send that is in flight as a failure.
   */
  async close() {
    if (this.closed) return;
    this.closed = true;
    let timer;
    const late = new Promise((done) => { timer = setTimeout(done, timing.shutdownGraceMs); });
    await Promise.race([Promise.all(this.inFlight), late]);
    clearTimeout(timer);
    const left = this.inFlight.size;
    await closeQuietly(() => this.client.close());
    const seconds = Math.round(timing.shutdownGraceMs / 1000);
    if (left > 0) log.warn(`Kafka producer closed after ${seconds} s grace - ${left} message(s) undelivered`);
    else log.info('Kafka producer closed - buffered records delivered');
  }
}

// --- a binding's consumer ---------------------------------------------------------------------

/**
 * Call a binding's function with the dataset as its body and return the status of its answer. The call continues
 * the trace of the record's traceparent as a child of the publisher's span - a record without one starts a trace -
 * and carries the business correlation id of the record's cid header, a new one when it has none.
 */
export async function invokeFunction(target, dataset, record, ttlMs) {
  const trace = parseTraceparent(own(dataset.header, TRACEPARENT));
  const info = {
    route: ADAPTER_ROUTE,
    traceId: trace ? trace[0] : randomUUID().replaceAll('-', ''),
    tracePath: `KAFKA /${record.topic}`,
    myCorrelationId: own(dataset.header, CID_HEADER) || randomUUID().replaceAll('-', ''),
    spanId: trace ? trace[1] : undefined,
    annotations: {}
  };
  const reply = await runWithTrace(info, () => new PostOffice().request(target.route, dataset, { timeoutMs: ttlMs, fromRoute: ADAPTER_ROUTE }));
  return reply.getStatus();
}

/**
 * One binding at work. Each time it joins its group it has a consumer of its own and reads a record, hands it to
 * its function and commits its offset, one record at a time. When the client gives up - a cluster that went away,
 * a group that the broker no longer knows - the consumer is closed and, after a pause, a new one joins: one second,
 * doubling up to thirty. So an application starts before its cluster does, and outlives a broker that comes back
 * without what it knew.
 *
 * The client heartbeats beside the function, so a function that takes long does not cost the binding its
 * partitions. The plan's max.poll.interval.ms is the group's rebalance timeout here, and the warning that a
 * librdkafka client needs for a short one has no ground.
 */
export class BindingConsumer {
  constructor(binding, template, policy, publisher) {
    this.binding = binding;
    this.policy = policy;
    this.publisher = publisher;
    const plan = consumerPlan(template, binding, policy);
    this.config = plan.config;
    this.optimistic = plan.optimistic;
    if (plan.conflicts.length > 0) {
      log.warn(`${GROUP_PROTOCOL}=auto resolved to classic for ${binding.label} - ${plan.conflicts.join(', ')} cannot be ` +
        'used with the consumer rebalance protocol; remove the setting(s) to let auto try it');
    }
    // read here, so that a key this client is not given stops the start by its name
    consumerOptions(this.config);
    this.next = undefined;
    this.client = undefined;
    this.stream = undefined;
    this.joined = false;
    this.running = false;
    this.working = false;
    // the cluster did not have the topic when the binding asked for it
    this.missing = false;
    this.failures = 0;
    this.joinedAt = 0;
    this.loop = undefined;
  }

  /** Build the first consumer, so that a setting the client refuses stops the start, and begin to read. */
  start() {
    this.next = clients.consumer(consumerOptions(this.config).client);
    this.running = true;
    // a loop of its own, outside the trace of whoever started the application
    this.loop = runWithTrace(undefined, () => this.run());
  }

  async run() {
    while (this.running) {
      let failure;
      try {
        await this.session(); // NOSONAR - sequential: one membership of the group after the other
      } catch (error) {
        // stay alive: a binding that has died is silent until the application restarts
        failure = error;
      }
      // the consumer is closed, and has left its group, before the binding pauses
      await this.release(); // NOSONAR - sequential: closed before the next consumer joins
      if (failure !== undefined) await this.failed(failure); // NOSONAR - sequential: the pause of a failure
    }
  }

  /** One membership of the group: join, then read until the application stops or the client gives up. */
  async session() {
    const options = consumerOptions(this.config);
    const client = this.next ?? clients.consumer(options.client);
    this.next = undefined;
    this.client = client;
    this.joined = false;
    client.on('consumer:heartbeat:error', (payload) => this.heartbeatFailed(client, payload?.error));
    const topic = this.binding.topic;
    // one request that is not tried again: a cluster that does not answer and a topic that is not there are known at
    // once, where the join would try for a quarter of a minute
    await client.metadata({ topics: [topic], autocreateTopics: options.client.autocreateTopics, retries: 0, forceUpdate: true });
    if (!this.running) return;
    const stream = await client.consume({ ...options.stream, topics: [topic] });
    this.stream = stream;
    this.joined = true;
    this.joinedAt = performance.now();
    if (this.missing) log.info(`Kafka flow consumer for ${topic} found its topic`);
    else if (this.failures > 0) log.info(`Kafka flow consumer for ${topic} reached the cluster`);
    this.missing = false;
    const write = this.publisher ? (record, timeoutMs) => this.publisher.publishConfirmed(record, timeoutMs) : undefined;
    for await (const message of stream) { // NOSONAR - the client's stream is a Readable, which is async iterable
      this.working = true;
      try {
        if (await deliver(recordOf(message), this.binding, this.policy, invokeFunction, write, (ms) => this.pause(ms))) {
          await this.commit(message);
        }
      } finally {
        this.working = false;
      }
      if (!this.running) return;
    }
    // the client ended the stream by itself: the binding joins again, after the pause of a failure
    if (this.running) throw new Error('the client ended the stream');
  }

  async commit(message) {
    try {
      await message.commit();
    } catch (error) {
      // routine after a rebalance: the record comes again to whoever owns the partition now
      log.warn(`Offset commit for ${this.binding.topic} failed; records will redeliver - ${reasonOf(error)}`);
    }
  }

  /** A heartbeat that failed while the binding reads: the client tries again by itself, and says so here. */
  heartbeatFailed(client, error) {
    if (!this.running || this.client !== client) return;
    // a broker without the consumer protocol: the binding says so itself, when it resolves auto to classic
    if (this.optimistic && consumerProtocolRejected(codeOf(error), saidBy(error).join(' '))) return;
    clients.repeats.log('warn', `Kafka client error on ${this.binding.topic}; the client retries - ${reasonOf(error)}`);
  }

  /** Wait between two attempts; false when the application is stopping. */
  async pause(ms) {
    for (let waited = 0; waited < ms && this.running; waited += PAUSE_STEP_MS) {
      await sleep(Math.min(PAUSE_STEP_MS, ms - waited)); // NOSONAR - sequential: a wait in steps, so that a stop ends it
    }
    return this.running;
  }

  /**
   * What ended a membership. The error that says the broker has no consumer protocol resolves auto to classic,
   * once and without a pause. A topic that the cluster does not have is said once, and the binding asks for it
   * again every second until it is there; it creates no topic. Anything else pauses the binding - one second,
   * doubling up to thirty - before a new consumer joins, and the pauses begin again at one second once a
   * membership has lasted longer than the longest of them.
   */
  async failed(error) {
    if (!this.running) return;
    const topic = this.binding.topic;
    const reason = reasonOf(error);
    const code = codeOf(error);
    if (this.optimistic && consumerProtocolRejected(code, saidBy(error).join(' '))) {
      this.optimistic = false;
      this.config[GROUP_PROTOCOL] = 'classic';
      log.warn(`${GROUP_PROTOCOL}=auto resolved to classic for ${this.binding.label} - the broker does not support the ` +
        `consumer rebalance protocol (${reason}); rejoining with the classic protocol`);
      return;
    }
    if (code === ERR_UNKNOWN_TOPIC_OR_PART) {
      if (!this.missing) {
        log.warn(`Kafka flow consumer for ${topic} does not find its topic; it asks for it every ${timing.topicLookupMs} ms ` +
          `- ${reason}`);
      }
      this.missing = true;
      await this.pause(timing.topicLookupMs);
      return;
    }
    // a membership that outlasted the longest pause ends a run of failures; one that fails soon after it joined
    // does not, so a binding that can join and cannot read does not try every second
    if (this.joined && performance.now() - this.joinedAt >= MAX_FAILURE_BACKOFF_MS) this.failures = 0;
    this.failures += 1;
    const pause = failurePauseMs(this.failures) * timing.initialFailureBackoffMs / 1000;
    if (code === undefined && !this.joined) {
      // the cluster did not answer: one kind of line, however long it takes
      clients.repeats.log('warn', `Kafka flow consumer for ${topic} cannot reach the cluster (failure #${this.failures}); ` +
        `trying again in ${pause} ms - ${reason}`);
    } else {
      log.error(`Kafka flow consumer for ${topic} caught an error (failure #${this.failures}); pausing ${pause} ms ` +
        `before it continues - ${reason}`);
    }
    await this.pause(pause);
  }

  /** Close what a membership held: the stream, then the consumer, which leaves its group at once. */
  async release() {
    const [stream, client] = [this.stream, this.client];
    this.stream = undefined;
    this.client = undefined;
    if (stream !== undefined) await closeQuietly(() => stream.close());
    if (client !== undefined) await closeQuietly(() => client.close(true));
  }

  /** End the wait of a binding that has no record in work: its stream, or the consumer that has not joined yet. */
  async wake() {
    const [stream, client] = [this.stream, this.client];
    if (stream !== undefined) await closeQuietly(() => stream.close());
    else if (client !== undefined) await closeQuietly(() => client.close(true));
  }

  /**
   * Stop reading - the record in work gets the grace to finish - and close the consumer, which leaves its group at
   * once, so its partitions move to the members that stay.
   */
  async stop() {
    this.running = false;
    if (!this.working) await this.wake();
    if (this.loop !== undefined) {
      let timer;
      const late = new Promise((done) => { timer = setTimeout(() => done(true), timing.shutdownGraceMs); });
      if (await Promise.race([this.loop.then(() => false), late])) {
        log.warn(`Kafka flow consumer for ${this.binding.topic} did not stop within ` +
          `${Math.round(timing.shutdownGraceMs / 1000)} s - forcing`);
      }
      clearTimeout(timer);
    }
    const joined = this.joined;
    this.joined = false;
    await this.release();
    const unused = this.next;
    this.next = undefined;
    if (unused !== undefined) await closeQuietly(() => unused.close(true));
    let state = 'it had not reached the cluster';
    if (joined) state = `left group ${this.binding.group}`;
    else if (this.missing) state = 'it had not found its topic';
    log.info(`Kafka flow consumer for ${this.binding.topic} closed - ${state}`);
  }
}

// --- the health probe -------------------------------------------------------------------------

/** A dependency that is down: the status the health aggregation reads, and the reason with its code for the reader. */
const down = (text) => new EventEnvelope().setStatus(503).setBody({ text, code: 503 });

/**
 * kafka.health: one Metadata request. It joins no group, commits nothing and needs no grant: a broker answers it
 * with the topics the principal may see, which may be none.
 */
export class HealthCheck {
  constructor() {
    this.born = performance.now();
    this.client = undefined;
    this.address = undefined;
    this.ready = false;
    this.warming = false;
    this.turn = Promise.resolve();
  }

  /**
   * The probe's settings, read when a client is built and again after a failure, so a credential that lands after
   * the start is picked up. The consumer's template, or the producer's on an application that only produces.
   */
  template() {
    const config = appConfig();
    const settings = loadSettings(config);
    return probeConfig(settings.consumerEnabled || !settings.producerEnabled
      ? loadTemplate(config, CONSUMER_TEMPLATE, 'kafka-consumer', EMBEDDED_CONSUMER_TEMPLATE)
      : loadTemplate(config, PRODUCER_TEMPLATE, 'kafka-producer', EMBEDDED_PRODUCER_TEMPLATE));
  }

  href() {
    if (this.address === undefined) {
      try {
        this.address = own(this.template(), BOOTSTRAP_SERVERS) ?? SERVICE_NAME;
      } catch {
        return SERVICE_NAME;
      }
    }
    return this.address;
  }

  async check(kind) {
    if (kind === 'info') return { service: SERVICE_NAME, href: this.href() };
    if (kind !== 'health') throw new AppException(400, 'type must be info or health');
    const graceMs = durationOf(appConfig(), HEALTH_GRACE, DEFAULT_HEALTH_GRACE);
    if (!this.ready && performance.now() - this.born < graceMs) {
      // the client and the application start first: probe aside, answer in the meantime
      if (!this.warming) {
        this.warming = true;
        runWithTrace(undefined, () => this.probe())
          .then(() => { if (this.ready) log.info(`${SERVICE_NAME} health check is ready`); })
          .catch(() => {})
          .finally(() => { this.warming = false; });
      }
      return { status: PLACEHOLDER };
    }
    return this.probe();
  }

  /**
   * Ask the cluster for its topics, one probe at a time. A cluster that answers is up; a configuration no client
   * can be built from, and a cluster that does not answer, are a 503 that says which.
   */
  probe() {
    const result = this.turn.then(() => this.probeOnce());
    this.turn = result.catch(() => {});
    return result;
  }

  /** The cluster's topics, by one request, or the failure of a cluster that did not answer in time. */
  async topics(client, timeoutMs) {
    let timer;
    const late = new Promise((_done, fail) => {
      timer = setTimeout(() => fail(new Error(`no answer in ${timeoutMs} ms`)), timeoutMs);
    });
    const asked = client.listTopics({ includeInternals: true });
    // an answer that comes after the probe has given up is nobody's
    asked.catch(() => {});
    try {
      return await Promise.race([asked, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  async probeOnce() {
    const timeoutMs = durationOf(appConfig(), HEALTH_TIMEOUT, DEFAULT_HEALTH_TIMEOUT);
    let client = this.client;
    if (client === undefined) {
      try {
        const template = this.template();
        this.address = own(template, BOOTSTRAP_SERVERS) ?? SERVICE_NAME;
        client = clients.probe(probeOptions(template, timeoutMs));
      } catch (error) {
        return down(`Kafka client configuration is unusable - ${reasonOf(error)}`);
      }
    }
    let topics;
    try {
      topics = await this.topics(client, timeoutMs);
    } catch (error) {
      this.client = undefined;
      await closeQuietly(() => client.close());
      return down(`Kafka cluster is not reachable - ${reasonOf(error)}`);
    }
    this.client = client;
    this.ready = true;
    return { status: REACHABLE, topics: topics.length, href: this.href() };
  }

  async close() {
    await this.turn;
    const client = this.client;
    this.client = undefined;
    if (client !== undefined) await closeQuietly(() => client.close());
  }
}

// --- the runtime ------------------------------------------------------------------------------

/** The line that says what a binding does, as the engines write it. */
function bindingLine(binding) {
  const serializer = binding.jsonSerializer ? ", serializer 'json'" : '';
  const deadLetters = binding.dlqTopic ? `, dlq-topic '${binding.dlqTopic}'` : '';
  return `Kafka flow adapter binding: ${binding.label} -> second-level routing (${binding.rules.rules.length} rules + ` +
    `default) (consumer group '${binding.group}'${serializer}, task ttl ${Math.floor(binding.ttlMs / 1000)}s${deadLetters})`;
}

/** What this extension runs in an application: the publisher and the bindings' consumers. */
export class Runtime {
  constructor() {
    this.settings = { producerEnabled: true, consumerEnabled: true, adapter: null, policy: retryPolicy() };
    this.publisher = undefined;
    this.consumers = [];
    this.health = new HealthCheck();
    this.started = false;
  }

  /**
   * Start the clients: the producer, then one consumer for each binding of the adapter file. Everything is
   * validated before a client is opened.
   */
  async start(config = appConfig(), registry = defaultRegistry) {
    const settings = loadSettings(config);
    this.settings = settings;
    this.started = true;
    if (!settings.producerEnabled && !settings.consumerEnabled) {
      log.warn(`${PRODUCER_ENABLED} and ${CONSUMER_ENABLED} are both false - Minimalist Kafka is inert`);
      return;
    }
    let bindings = [];
    let template = {};
    if (settings.adapter !== null && settings.consumerEnabled) {
      bindings = loadBindings(loadAdapter(config, settings.adapter), registry.routes().map((service) => service.route),
        settings.producerEnabled);
      template = loadTemplate(config, CONSUMER_TEMPLATE, 'kafka-consumer', EMBEDDED_CONSUMER_TEMPLATE);
    } else if (settings.adapter !== null) {
      log.info(`${CONSUMER_ENABLED} is false - no Kafka flow adapter consumer starts`);
    }
    if (settings.producerEnabled) {
      const template = loadTemplate(config, PRODUCER_TEMPLATE, 'kafka-producer', EMBEDDED_PRODUCER_TEMPLATE);
      this.publisher = new Publisher(producerConfig(template));
    }
    for (const binding of bindings) {
      const consumer = new BindingConsumer(binding, template, settings.policy, this.publisher);
      consumer.start();
      this.consumers.push(consumer);
      log.info(bindingLine(binding));
    }
  }

  /** Close every consumer, then the producer and the health probe; safe when nothing was started. */
  async shutdown() {
    const consumers = this.consumers;
    this.consumers = [];
    for (const consumer of consumers) {
      await consumer.stop(); // NOSONAR - sequential: one consumer after the other, in the order they started
    }
    const publisher = this.publisher;
    this.publisher = undefined;
    if (publisher !== undefined) await publisher.close();
    await this.health.close();
  }

  /** The publisher, or the reason there is none - by the setting that says so, never a route that is not found. */
  requirePublisher() {
    if (this.publisher !== undefined) return this.publisher;
    if (!this.settings.producerEnabled) {
      throw new AppException(500, `Kafka producer is disabled (${PRODUCER_ENABLED}=false); cannot publish`);
    }
    throw new AppException(503, 'Kafka producer is not started');
  }
}

/** The runtime of this process; a test sets one of its own. */
const state = { runtime: new Runtime() };
export const currentRuntime = () => state.runtime;
export function setRuntime(next) {
  state.runtime = next;
  return next;
}

/**
 * Start inside the serving loop, before the first request; a start that fails stops the application, by the name
 * of what is wrong.
 */
export async function boot() {
  try {
    await state.runtime.start();
  } catch (error) {
    log.error(`Minimalist Kafka cannot start - ${reasonOf(error)}`);
    await state.runtime.shutdown();
    throw error;
  }
}

// --- the functions ----------------------------------------------------------------------------

/**
 * Answer a caller when the delivery of its record is known: with an empty body, or with the failure as an error. It
 * runs in the execution's context, so the answer carries the execution's span, its annotations and the time until
 * the delivery was known.
 */
async function answer(delivery, request) {
  const failure = await delivery;
  const reply = new EventEnvelope(request.replyTo);
  if (failure !== undefined) reply.setStatus(500).setBody(`Kafka delivery failed - ${failure}`);
  if (request.cid) reply.setCorrelationId(request.cid);
  if (!defaultRegistry.sendEvent(reply)) log.debug(`The caller of ${NOTIFICATION_ROUTE} is gone - its answer is dropped`);
}

/**
 * Publish an event to the topic its topic header names. The function asks for the topic's partitions, hands the
 * record to the client, and its worker takes the next event; a caller that gave a reply address is answered when
 * the broker has acknowledged the record, and one that gave none is not answered - a delivery that fails is in the
 * log either way.
 */
export async function simpleKafkaNotification(headers, event) {
  const record = outboundRecord(headers, event.body, getTrace());
  // checked last: what the caller got wrong comes before what the installation switched off
  const publisher = state.runtime.requirePublisher();
  if (!event.replyTo) {
    await publisher.publish(record);
    return;
  }
  let settle;
  const delivery = new Promise((done) => { settle = done; });
  await publisher.publish(record, settle);
  // not awaited: the worker is free for the next event, and the answer leaves when the acknowledgement arrives
  answer(delivery, event).catch((error) => log.warn(`The answer of ${NOTIFICATION_ROUTE} could not be sent - ${typeOf(error)}`));
}

/**
 * Health check speaking the engines' interface contract (type=info / type=health): the cluster's address, and
 * whether it answers a Metadata request.
 */
export async function kafkaHealth(headers) {
  return state.runtime.health.check(own(headers, 'type'));
}

/** Register the two functions on a registry that lacks them. */
export function registerFunctions(registry = defaultRegistry) {
  if (!registry.exists(NOTIFICATION_ROUTE)) {
    registry.register(NOTIFICATION_ROUTE, simpleKafkaNotification, { instances: NOTIFICATION_INSTANCES, interceptor: true });
  }
  if (!registry.exists(HEALTH_ROUTE)) {
    registry.register(HEALTH_ROUTE, kafkaHealth, { instances: HEALTH_INSTANCES, isPrivate: true });
  }
}

export function attach(target = platform) {
  registerFunctions(target.registry ?? defaultRegistry);
  // the clients start inside the serving loop and stop when the application starts to stop
  target.onStartup(boot);
  target.onShutdown(() => state.runtime.shutdown());
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  loadConfig(undefined, HERE);
  attach();
  await platform.run();
} else {
  // imported by an application file, or loaded by mercury-serve
  attach();
}
