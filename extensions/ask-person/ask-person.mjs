/**
 * Ask a person - the main flow of RFC-0014 (the engines' draft-design-specs/ask-a-person-channel.md), the Node.js
 * twin of mercury-python's extensions/ask-person. A graph's agent loop can wait for a person - a tool call marked
 * write: true under the default mode, or the ask row of the loop spec's section 7.3 - and the graph suspends durably
 * on its state store. This extension carries the wait to a person and brings the decision back; it knows no channel,
 * and it keeps no store: the engine's at-most-once resume is the authority.
 *
 * - person.ask is a composable function the graph's hold path calls before it suspends. The message names the graph
 *   (graph_id, description, node), the transaction (correlation_id, turn), the waiting calls exactly as the loop
 *   returned them, and the suspension's ttl. The function issues a signed, stateless ticket, builds the resume link and
 *   sends the whole message as one event to every route in ask.channels - the agent-question app, a chat poster, a mail
 *   sender, a topic publisher - knowing nothing of what a route does with it; a channel that fails is logged by type and
 *   never fails the hold. A third kind, advice, is a notification with no decision: no ticket, no link.
 * - The resume link opens the wait on this process's reply page, GET /ask/{ticket}: the page reads the current wait
 *   from the engine by the reference graph's re-advice (GET /ask/{ticket}/wait) and only a submit resumes.
 *   POST /ask/reply with {ticket, decisions} - a person's browser, or a channel app on the person's behalf under its
 *   own bearer with decided_by - verifies the ticket, maps the graph id to the engine's entry through the ask.graphs
 *   allowlist, prefixes who decided and when to each note, sends the resume and returns the engine's outcome. An
 *   entry that needs an access token names it in its headers; a user id or a password inside ask.reply.url or an
 *   entry stops the boot.
 * - The question record (round 4 of the paper, section 21): the main flow records and the channels deliver. Every wait
 *   and advice person.ask sends, whatever channel delivers it, and every answer the reply endpoint brings back - who
 *   decided, when, the engine's outcome - is written to the question record, part of the transcript audit log, by
 *   question.audit: a private composable function of this process behind local events, off the request path, whose
 *   writes are order-independent (a wait upserts on its key unless an older message arrives late, an advice appends,
 *   the first accepted answer stands), so it may run several instances. The store is PostgreSQL (ask.audit: postgres,
 *   schema/postgres.sql) or memory for the tests; the contract is published so a field implements another database.
 *   A failure is logged by type and never fails a hold or a reply.
 *
 * Run:  node dist/src/cli.js extensions/ask-person/ask-person.mjs -Dask.ticket.key='${ASK_TICKET_KEY}'
 *
 * The pure half - the ticket, the message and the event, the resume and the outcome, the row a message becomes, the
 * state an answer leaves and the record's transitions - is pinned by test/vectors/ask-person-vectors.json,
 * byte-identical with the Python pack.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  AppException, appConfig, AsyncHttpRequest, defaultRegistry, EventEnvelope, getLogger, isoUtc, loadConfig, maskUrl, platform, PostOffice,
  preload
} from 'mercury-composable';

const log = getLogger('ask-person');
const HERE = dirname(fileURLToPath(import.meta.url));

// --- the contract -----------------------------------------------------------------------------

export const ROUTE = 'person.ask';
export const HEALTH_ROUTE = 'ask.health';
export const AUDIT_ROUTE = 'question.audit';
export const INSTANCES = 10;
export const KINDS = ['approval', 'question', 'advice'];
export const WAIT_KINDS = ['approval', 'question'];
// a wait's states; an advice has none (null): whether a person read it is the device's business
export const STATES = ['open', 'answered', 'expired'];
export const TICKET_VERSION = 'v1';
export const SHOW_PREFIX = '/ask/';
export const WAIT_SUFFIX = '/wait';
export const REPLY_PATH = '/ask/reply';
export const CONFIG_PATH = '/ask/config';
// the reply page and endpoint: the URLs of resources/rest.yaml (RFC-0018) and the private functions behind them -
// never routes another application can call over Event-over-HTTP
export const PAGE_ROUTE = 'ask.page';
export const WAIT_ROUTE = 'ask.wait';
export const REPLY_ROUTE = 'ask.reply';
export const CONFIG_ROUTE = 'ask.config';
// the entries' authentication functions and the session keys they leave on the request
export const IDENTITY_ROUTE = 'ask.identity';
export const REPLY_IDENTITY_ROUTE = 'ask.reply.identity';
export const SESSION_WHO = 'who';
export const SESSION_VIA = 'via';
export const AUTH_MODES = ['none', 'oauth2'];
export const JWT_ALGORITHMS = ['RS256', 'RS384', 'RS512', 'ES256', 'ES384', 'ES512', 'PS256', 'PS384', 'PS512'];
export const GRAPH_ID_HEADER = 'x-graph-id';
export const CORRELATION_HEADER = 'x-correlation-id';
export const AUDITS = ['memory', 'postgres'];

// configuration keys
export const ENABLED = 'ask.enabled';
export const CHANNELS = 'ask.channels';
export const CHANNEL_TIMEOUT = 'ask.channel.timeout';
export const CHANNEL_ENDPOINTS = 'ask.channel.endpoints';
export const TICKET_KEY = 'ask.ticket.key';
export const PREVIOUS_KEY = 'ask.ticket.previous-key';
export const REPLY_URL = 'ask.reply.url';
export const REPLY_AUTH = 'ask.reply.auth';
export const OAUTH2_ISSUER = 'ask.reply.auth.oauth2.issuer';
export const OAUTH2_AUDIENCE = 'ask.reply.auth.oauth2.audience';
export const OAUTH2_JWKS_URL = 'ask.reply.auth.oauth2.jwks-url';
export const OAUTH2_CLIENT_ID = 'ask.reply.auth.oauth2.client-id';
export const OAUTH2_SCOPES = 'ask.reply.auth.oauth2.scopes';
export const APP_TOKEN = 'ask.reply.auth.token';
export const GRAPHS = 'ask.graphs';
export const ENGINE_TIMEOUT = 'ask.engine.timeout';
export const AUDIT = 'ask.audit';
export const AUDIT_POSTGRES_PREFIX = 'ask.audit.postgres.';
export const AUDIT_SWEEP = 'ask.audit.sweep';
export const AUDIT_INSTANCES = 'ask.audit.instances';
export const AUDIT_TIMEOUT = 'ask.audit.timeout';

export const MISSING_POSTGRES = 'ask.audit is postgres but the pg driver is not installed - npm install pg';
// how a number is read, the same in both packs and in every extension. The white space ignored around a number and a
// duration: the characters JavaScript's trim() and Python's str.strip() both take for white space, so neither pack
// accepts a character the other refuses
const SPACE = String.raw`[\t-\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]`;
// the same 24 characters where they stand around a text, to take off: a required text is blank and a setting's text is
// trimmed by these and no other. Each runtime's own trim takes a few more - this one's U+FEFF, the Python twin's
// U+001C to U+001F and U+0085 - which here are characters of a name. The lookbehind starts a match only at a run's
// first character, so the scan stays linear
const AROUND = new RegExp(`^${SPACE}+|(?<!${SPACE})${SPACE}+$`, 'g');
// the digits 0 to 9 and no other: \d here, where the Python twin asks for them by flag. A number is at most
// Number.MAX_SAFE_INTEGER (2**53 - 1), the largest whole number both packs hold exactly: above it this pack's numbers
// round, and the twins would read two different numbers from one message
const WHOLE = new RegExp(String.raw`^${SPACE}*(\d+)${SPACE}*$`);
const DURATION = new RegExp(String.raw`^${SPACE}*(\d+)(ms|s|m|h|d)?${SPACE}*$`);
const UNIT_MS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
// the longest delay a timer holds, in milliseconds (2**31 - 1, about 24.8 days): on a longer one setInterval fires
// every millisecond and AbortSignal.timeout aborts at once, so a setting that sets a timer takes no more - in both packs
const MAX_TIMER_MS = 2147483647;
// the highest port a connection can name
const MAX_PORT = 65535;
// the largest turn the question record holds: its turn column is a 32-bit INTEGER (schema/postgres.sql)
const MAX_TURN = 2147483647;
// a time as both packs read one: a date, an upper-case T, a time to the minute or to the second - the second with a
// fraction of one to nine digits at most - and Z or an offset in hours and minutes
const ISO_TIME = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d)(?:\.(\d{1,9}))?)?(?:Z|([+-])(\d\d):(\d\d))$/;
// the instants both packs can write, in milliseconds: 0001-01-01T00:00:00.000Z and 9999-12-31T23:59:59.999Z
const MIN_TIME_MS = -62_135_596_800_000;
const MAX_TIME_MS = 253_402_300_799_999;
const DURATION_RULE = 'a duration such as 30m, 12h or 2d (seconds, s, m, h, d)';
// the base64url alphabet without padding - a ticket part outside it is malformed, never decoded leniently
const BASE64URL = /^[A-Za-z0-9_-]+$/;
// the slashes a base URL ends with; the lookbehind starts a match only at a run's first slash, so the scan stays linear
const TRAILING_SLASHES = /(?<!\/)\/+$/;

/** A configuration the extension cannot start with - the boot fails by name. */
export class AskError extends Error {}

/** A ticket that cannot be accepted: its status and the message the invoker sees. */
export class TicketError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** A reply that cannot be forwarded: its status and the message the invoker sees. */
export class ReplyError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const isMap = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value) => typeof value === 'string';
/** The entry of a name in a table - its own keys only, never a member every object inherits (constructor, toString). */
const own = (table, name) => (Object.hasOwn(table, name) ? table[name] : undefined);

/** The order sort() takes by default, written out: by UTF-16 code unit, never by locale - a ticket's payload is signed in it. */
function byCodeUnit(a, b) {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

/**
 * JSON as the record, the engine and a client read it, with a BigInt written as the number it is - every digit, where
 * JSON.stringify alone refuses one. A whole number past Number.MAX_SAFE_INTEGER reaches this pack as a BigInt - in a
 * waiting call's input, from an engine - and the Python twin writes such a number with every digit too.
 */
const toJson = (value) => JSON.stringify(value, (_key, item) => (typeof item === 'bigint' ? JSON.rawJSON(String(item)) : item));

// --- durations and times ----------------------------------------------------------------------

/**
 * What a number is read from: a string as written, or the digits of a JSON number with a whole value - an integer,
 * which is all this pack sees of a float such as 16000.0. Null for anything else: a boolean, a fraction, a number
 * beyond Number.MAX_SAFE_INTEGER.
 */
function numberText(value) {
  if (isText(value)) return value;
  return typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : null;
}

/** The whole number a run of ASCII digits spells, or null above Number.MAX_SAFE_INTEGER. */
function digits(run) {
  const number = Number(run);
  return Number.isSafeInteger(number) ? number : null;
}

/**
 * The whole number a value spells - a JSON number with a whole value, or ASCII digits with white space around them at
 * most - up to Number.MAX_SAFE_INTEGER; null when it spells none: a sign, an underscore, a point or an exponent in
 * text, a digit of another script.
 */
export function wholeNumber(value) {
  const match = WHOLE.exec(numberText(value) ?? '');
  return match ? digits(match[1]) : null;
}

/**
 * Milliseconds from a whole number of seconds or a duration such as 500ms, 30m, 12h or 2d - such a number and, right
 * after it, one of ms, s, m, h, d - up to Number.MAX_SAFE_INTEGER milliseconds; null when the value is neither.
 */
export function durationMs(value) {
  const match = DURATION.exec(numberText(value) ?? '');
  const count = match ? digits(match[1]) : null;
  if (count === null) return null;
  const ms = count * UNIT_MS[match[2] ?? 's'];
  return Number.isSafeInteger(ms) ? ms : null;
}

/**
 * What a switch is set to: the boolean, or the text true or false in any letter case; no value and an empty one are
 * the default. Null for any other value - it is never read as off.
 */
export function switchValue(value, defaultValue) {
  if (value === undefined || value === null || value === '') return defaultValue;
  if (typeof value === 'boolean') return value;
  const lowered = isText(value) ? value.toLowerCase() : '';
  if (lowered !== 'true' && lowered !== 'false') return null;
  return lowered === 'true';
}

/**
 * A text without the white space around it - the 24 characters of the number rule, the same in both packs, where
 * trim() alone takes a few more. A blank text leaves nothing.
 */
const trimmed = (value) => value.replace(AROUND, '');

/**
 * An ISO-8601 time with an offset or Z, as a Date; null when it is not one. One reader in both packs: a date
 * YYYY-MM-DD, an upper-case T, a time HH:MM or HH:MM:SS - the second with a fraction of one to nine digits at most -
 * then Z or +HH:MM / -HH:MM, and nothing before or after it; a date the calendar has, in the years 0001 to 9999 as
 * written and in UTC. The instant is read to the millisecond: a longer fraction is cut, never rounded.
 */
export function parseIso(text) {
  const match = ISO_TIME.exec(text);
  if (match === null) return null;
  const [year, month, day, hour, minute, second, offsetHours, offsetMinutes] = [1, 2, 3, 4, 5, 6, 9, 10].map((at) => Number(match[at] ?? 0));
  if (year < 1 || hour > 23 || minute > 59 || second > 59 || offsetHours > 23 || offsetMinutes > 59) return null;
  // the date as written, at midnight UTC: setUTCFullYear takes a year before 100 as it is, and a date the calendar
  // does not have comes back as another
  const written = new Date(0);
  written.setUTCFullYear(year, month - 1, day);
  if (written.getUTCFullYear() !== year || written.getUTCMonth() !== month - 1 || written.getUTCDate() !== day) return null;
  const millisecond = Number((match[7] ?? '').padEnd(3, '0').slice(0, 3));
  const offset = (match[8] === '-' ? -1 : 1) * (offsetHours * 60 + offsetMinutes);
  const ms = written.getTime() + ((hour * 60 + minute - offset) * 60 + second) * 1000 + millisecond;
  return ms < MIN_TIME_MS || ms > MAX_TIME_MS ? null : new Date(ms);
}

/**
 * True when a time is before another: by their instants, as the reference store compares two stamps - so a time
 * written at an offset or to the minute is in its place - and by their texts when one of them is no time.
 */
function earlier(left, right) {
  const first = parseIso(left);
  const second = parseIso(right);
  return first === null || second === null ? left < right : first.getTime() < second.getTime();
}

/**
 * When a wait expires - requested_at plus its ttl - or null when that is not before the year 10000: a time neither
 * pack can write.
 */
function expiryOf(requestedAt, ttlMs) {
  const ms = (parseIso(requestedAt) ?? new Date()).getTime() + ttlMs;
  return ms > MAX_TIME_MS ? null : new Date(ms);
}

// --- configuration ----------------------------------------------------------------------------

function text(config, key, defaultValue = '') {
  const value = config.get(key);
  return value === undefined || value === null ? defaultValue : trimmed(String(value));
}

/**
 * A switch of the configuration, or an AskError naming the key: a value that is neither true nor false stops the boot
 * instead of leaving the switch off.
 */
function flag(config, key, defaultValue) {
  const value = switchValue(config.get(key), defaultValue);
  if (value === null) throw new AskError(`${key} must be true or false`);
  return value;
}

/** A list of names from a YAML list or a comma-separated text (a -D override). */
function names(value) {
  if (value === undefined || value === null) return [];
  const items = Array.isArray(value) ? value : String(value).split(',');
  return items.map((item) => trimmed(String(item))).filter(Boolean);
}

/** Set a name of the configuration as a table's own key - __proto__ included, which a plain assignment would lose. */
function setOwn(table, name, value) {
  Object.defineProperty(table, name, { value, enumerable: true, writable: true, configurable: true });
}

/** The mapping a YAML list of {keyName, valueName} maps gives. */
function pairsOfList(items, keyName, valueName, setting) {
  const result = {};
  for (const item of items) {
    if (!isMap(item) || !item[keyName] || !item[valueName]) {
      throw new AskError(`${setting} entries need ${keyName} and ${valueName}`);
    }
    setOwn(result, trimmed(String(item[keyName])), trimmed(String(item[valueName])));
  }
  return result;
}

/** The mapping a comma-separated key=value text gives (a -D override). */
function pairsOfText(given, keyName, valueName, setting) {
  const result = {};
  for (const part of given.split(',')) {
    if (!trimmed(part)) continue;
    const at = part.indexOf('=');
    const key = at < 0 ? '' : trimmed(part.slice(0, at));
    const target = at < 0 ? '' : trimmed(part.slice(at + 1));
    if (!key || !target) throw new AskError(`${setting} takes ${keyName}=${valueName} pairs`);
    setOwn(result, key, target);
  }
  return result;
}

/** A mapping from a YAML list of {keyName, valueName} maps or a comma-separated key=value text. */
function pairs(value, keyName, valueName, setting) {
  if (value === undefined || value === null) return {};
  if (Array.isArray(value)) return pairsOfList(value, keyName, valueName, setting);
  return pairsOfText(String(value), keyName, valueName, setting);
}

// the name of a request header (RFC 9110, a token), and the headers a request to an entry sets itself
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const OWN_HEADERS = [CORRELATION_HEADER, 'content-type', 'accept'];
const REFERENCES = /\$\{[^}]*\}/g;
const PRINTABLE_ASCII = /^[\u0020-\u007e]*$/;

/**
 * True when the authority of a URL holds a user id or a password. maskUrl writes *** for that part and for nothing
 * else, so the masked authority begins with ***@ exactly then - the pack's one rule for a URL, read through its
 * public function.
 */
function holdsUserInformation(url) {
  const masked = maskUrl(url);
  const at = masked.indexOf('://');
  return at >= 0 && masked.startsWith('***@', at + 3);
}

/**
 * A text of a list entry with its ${NAME:default} references resolved, as a key's own value is; a text whose
 * references resolve to nothing is an empty one.
 */
function resolved(config, value) {
  const result = config.resolveProperty(value);
  return result === undefined || result === null ? '' : trimmed(result);
}

/** One header of an entry: its name in lower case and its value, or an AskError that names both and never the value. */
function entryHeader(config, graphId, headers, name, item) {
  const written = trimmed(name);
  if (!HEADER_NAME.test(written)) throw new AskError(`${GRAPHS}: the headers of ${graphId} hold a name that is no header name`);
  const header = written.toLowerCase();
  if (OWN_HEADERS.includes(header)) throw new AskError(`${GRAPHS}: the headers of ${graphId} may not set ${header} - the reply sets it`);
  if (Object.hasOwn(headers, header)) throw new AskError(`${GRAPHS}: the headers of ${graphId} name ${header} twice`);
  if (!isText(item)) throw new AskError(`${GRAPHS}: the header ${header} of ${graphId} must be a text`);
  const value = resolved(config, item);
  const literal = item.replace(REFERENCES, '');
  // a value whose references all resolve to nothing is no value: 'Bearer ${NAME}' without the variable would reach
  // the engine as a token of no characters, after a person has decided
  if (!value || (literal !== item && value === trimmed(literal))) {
    throw new AskError(`${GRAPHS}: the header ${header} of ${graphId} has no value - set the variable it names`);
  }
  if (!PRINTABLE_ASCII.test(value)) throw new AskError(`${GRAPHS}: the header ${header} of ${graphId} must be printable ASCII`);
  return [header, value];
}

/**
 * The request headers of a graph's entry, where an access token for the engine travels: a map of header names to
 * text values, the names in lower case and the values printable ASCII - the characters both packs' HTTP libraries
 * send as the same bytes. A value takes ${NAME} references, so a token stays out of the file.
 */
function entryHeaders(config, graphId, value) {
  if (value === undefined || value === null) return {};
  if (!isMap(value)) throw new AskError(`${GRAPHS}: the headers of ${graphId} must be a map of names to values`);
  const headers = {};
  for (const [name, item] of Object.entries(value)) {
    const [header, content] = entryHeader(config, graphId, headers, name, item);
    setOwn(headers, header, content);
  }
  return headers;
}

/**
 * The allowlist: each graph's entry and, where the entry has any, its request headers. A YAML list of
 * {id, entry, headers} maps, whose texts resolve references, or the id=entry text of a -D override, which has no
 * place for a header.
 */
function graphsOf(config, value) {
  if (!Array.isArray(value)) return { entries: pairs(value, 'id', 'entry', GRAPHS), headers: {} };
  const entries = {};
  const headers = {};
  for (const item of value) {
    if (!isMap(item) || !item.id || !item.entry) throw new AskError(`${GRAPHS} entries need id and entry`);
    const graphId = trimmed(String(item.id));
    setOwn(entries, graphId, resolved(config, String(item.entry)));
    const ownHeaders = entryHeaders(config, graphId, item.headers);
    if (Object.keys(ownHeaders).length > 0) setOwn(headers, graphId, ownHeaders);
  }
  return { entries, headers };
}

/** A setting that sets a timer: a duration of more than nothing and of no more than a timer holds. */
function timeout(config, key, defaultValue) {
  const value = config.get(key);
  const ms = durationMs(value === undefined || value === null ? defaultValue : value);
  if (ms === null || ms <= 0 || ms > MAX_TIMER_MS) throw new AskError(`${key} must be ${DURATION_RULE} > 0`);
  return ms;
}

/**
 * A whole number >= minimum (a count of instances, a number of milliseconds) and, for a key that sets a timer, of no
 * more than a timer holds.
 */
function whole(config, key, defaultValue, minimum, maximum = Number.MAX_SAFE_INTEGER) {
  const value = config.get(key);
  const number = wholeNumber(value === undefined || value === null ? defaultValue : value);
  if (number === null || number < minimum || number > maximum) throw new AskError(`${key} must be a whole number >= ${minimum}`);
  return number;
}

/**
 * The connection keys of the question record's PostgreSQL store - the transcript audit store's keys under the
 * ask.audit.postgres. prefix; the password a reference, never logged.
 */
function auditPostgres(config, timeoutMs) {
  const port = wholeNumber(config.get(`${AUDIT_POSTGRES_PREFIX}port`) ?? 5432);
  if (port === null || port < 1 || port > MAX_PORT) throw new AskError(`${AUDIT_POSTGRES_PREFIX}port must be a port number`);
  const ssl = flag(config, `${AUDIT_POSTGRES_PREFIX}ssl`, true);
  return {
    host: text(config, `${AUDIT_POSTGRES_PREFIX}host`, '127.0.0.1'),
    port,
    database: text(config, `${AUDIT_POSTGRES_PREFIX}database`, 'mercury'),
    user: text(config, `${AUDIT_POSTGRES_PREFIX}username`) || undefined,
    password: text(config, `${AUDIT_POSTGRES_PREFIX}password`) || undefined,
    // the twin of libpq's sslmode=require (the audit store's rule); sslmode=disable when false
    ssl: ssl ? { rejectUnauthorized: false } : false,
    max: 4,
    connectionTimeoutMillis: timeoutMs,
    query_timeout: timeoutMs,
    // the server-side bound on a statement, as the transcript audit store sets it
    statement_timeout: timeoutMs
  };
}

/** The extension's settings from the application configuration, or an AskError naming the key that stops the boot. */
export function loadSettings(config) {
  const enabled = flag(config, ENABLED, true);
  const currentKey = text(config, TICKET_KEY);
  // the current key signs; the previous one only verifies, so it never stands in for the current
  const keys = [currentKey, text(config, PREVIOUS_KEY)].filter(Boolean).map((k) => Buffer.from(k, 'utf8'));
  const replyUrl = text(config, REPLY_URL).replace(TRAILING_SLASHES, '');
  const auth = text(config, REPLY_AUTH, 'none').toLowerCase();
  const audit = text(config, AUDIT, 'memory').toLowerCase();
  const allowlist = graphsOf(config, config.get(GRAPHS));
  const postgresTimeoutMs = whole(config, `${AUDIT_POSTGRES_PREFIX}timeout.ms`, 5000, 1, MAX_TIMER_MS);
  const settings = {
    enabled,
    channels: names(config.get(CHANNELS)),
    channelTimeoutMs: timeout(config, CHANNEL_TIMEOUT, '5s'),
    channelEndpoints: pairs(config.get(CHANNEL_ENDPOINTS), 'route', 'url', CHANNEL_ENDPOINTS),
    keys,
    replyUrl,
    auth,
    oauth2Issuer: text(config, OAUTH2_ISSUER).replace(TRAILING_SLASHES, ''),
    oauth2Audience: text(config, OAUTH2_AUDIENCE),
    oauth2JwksUrl: text(config, OAUTH2_JWKS_URL),
    oauth2ClientId: text(config, OAUTH2_CLIENT_ID),
    oauth2Scopes: text(config, OAUTH2_SCOPES, 'openid profile email'),
    appToken: text(config, APP_TOKEN),
    graphs: allowlist.entries,
    graphHeaders: allowlist.headers,
    engineTimeoutMs: timeout(config, ENGINE_TIMEOUT, '60s'),
    audit,
    auditPostgres: auditPostgres(config, postgresTimeoutMs),
    auditPostgresTimeoutMs: postgresTimeoutMs,
    auditSweepMs: timeout(config, AUDIT_SWEEP, '30s'),
    auditInstances: whole(config, AUDIT_INSTANCES, 1, 1),
    auditTimeoutMs: timeout(config, AUDIT_TIMEOUT, '5s')
  };
  if (!enabled) return settings;
  if (!currentKey) throw new AskError(`${TICKET_KEY} is not set - the ticket's HMAC key, a \${ASK_TICKET_KEY} reference`);
  if (!/^https?:\/\//.test(replyUrl)) throw new AskError(`${REPLY_URL} must be the public base of the resume link (http or https)`);
  if (holdsUserInformation(replyUrl)) {
    // the link goes to every channel, into the question record and into the graph's result
    throw new AskError(`${REPLY_URL} must not contain a user id or a password - a person signs in through ${REPLY_AUTH}`);
  }
  if (!AUTH_MODES.includes(auth)) throw new AskError(`${REPLY_AUTH} must be one of ${AUTH_MODES.join(', ')}`);
  if (auth === 'oauth2') {
    if (!settings.oauth2Issuer && !settings.oauth2JwksUrl) {
      throw new AskError(`${REPLY_AUTH} is oauth2 - set ${OAUTH2_ISSUER} or ${OAUTH2_JWKS_URL}`);
    }
    if (!settings.oauth2Issuer || !settings.oauth2ClientId) {
      log.warn(`${REPLY_AUTH} is oauth2 without ${OAUTH2_ISSUER} and ${OAUTH2_CLIENT_ID} - the reply page cannot sign a person in; `
        + "a channel app's bearer and a token obtained elsewhere still work");
    }
  }
  if (!AUDITS.includes(audit)) throw new AskError(`${AUDIT} must be one of ${AUDITS.join(', ')}`);
  for (const [graphId, entry] of Object.entries(settings.graphs)) {
    if (!/^https?:\/\//.test(entry)) throw new AskError(`${GRAPHS}: the entry of ${graphId} must be an http or https URL`);
    if (holdsUserInformation(entry)) {
      // as an Event-over-HTTP target: a text that names the fault and never the entry
      throw new AskError(`${GRAPHS}: the entry of ${graphId} must not contain a user id or a password - send an access token in the entry's headers`);
    }
  }
  return settings;
}

let settings;

/** Load (or reload) the settings; the boot and the tests call it, the handlers read it. */
export function configure(config) {
  settings = loadSettings(config ?? appConfig());
  return settings;
}

export function currentSettings() {
  return settings ?? configure();
}

// --- the ticket -------------------------------------------------------------------------------

const b64u = (buffer) => Buffer.from(buffer).toString('base64url');

/**
 * The bytes of a ticket's payload or signature part, or null when the part is not canonical base64url without
 * padding: the alphabet from start to end, and the one spelling the encoder gives its bytes - a part that ends in a
 * newline, carries a character too many or leaves bits over in its last character is refused, never read as the
 * ticket it resembles.
 */
function partBytes(text) {
  if (!BASE64URL.test(text)) return null;
  const bytes = Buffer.from(text, 'base64url');
  return b64u(bytes) === text ? bytes : null;
}

/** The canonical JSON a ticket's payload is signed as: keys sorted, no spaces, Unicode kept - the binding's digest rule. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isMap(value)) {
    const members = Object.keys(value).sort(byCodeUnit).map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`);
    return `{${members.join(',')}}`;
  }
  return JSON.stringify(value);
}

const mac = (payload, key) => createHmac('sha256', key).update(payload).digest();

// an HMAC-SHA256 is 32 bytes: a signature part of another length is malformed, never compared
const MAC_BYTES = 32;

/** v1.<payload>.<mac>: the canonical payload and its HMAC-SHA256, both base64url without padding. */
export function issueTicket(payload, key) {
  const encoded = Buffer.from(canonicalJson(payload), 'utf8');
  return `${TICKET_VERSION}.${b64u(encoded)}.${b64u(mac(encoded, key))}`;
}

/**
 * True for text a ticket's payload can carry: not empty, and every character one UTF-8 can write - a lone surrogate is
 * half of a character, and the canonical form keeps Unicode as it is.
 */
const carried = (text) => isText(text) && text.length > 0 && text.isWellFormed();

/**
 * A wait's payload: the five fields and no other - a graph id and a correlation id a ticket can carry, a turn from 0, a
 * wait's kind and an expiry, the numbers integers both packs hold.
 */
function payloadIsValid(payload) {
  if (!isMap(payload)) return false;
  const keys = Object.keys(payload).sort(byCodeUnit).join(',');
  if (keys !== 'c,e,g,k,t') return false;
  return carried(payload.g) && carried(payload.c) && Number.isSafeInteger(payload.t) && payload.t >= 0
    && WAIT_KINDS.includes(payload.k) && Number.isSafeInteger(payload.e);
}

/**
 * The payload a signed part spells, or null when it spells none: the bytes are the canonical JSON of a wait's payload
 * and nothing else - a payload has one spelling, as the ticket's parts have, so a float for a whole number, a key
 * twice, a space, an escape the canonical form does not write or bytes that are not UTF-8 are refused whoever signed
 * them.
 */
function payloadOf(payloadBytes) {
  let payload;
  try {
    payload = JSON.parse(payloadBytes.toString('utf8'));
  } catch {
    return null;
  }
  if (!payloadIsValid(payload)) return null;
  return Buffer.from(canonicalJson(payload), 'utf8').equals(payloadBytes) ? payload : null;
}

/**
 * The payload of a ticket this process issued, or a TicketError: 400 when the ticket is malformed or of another
 * version, 403 when no key signs it, 410 when it has expired. A ticket is well-formed when it has the three parts, its
 * payload and its signature are canonical base64url without padding and the signature is as long as the MAC; one that
 * is not is malformed whatever it resembles, so a 403 is a well-formed ticket that no key signs. The payload under a
 * valid signature is the canonical JSON of a wait's five fields or it is malformed too.
 */
export function verifyTicket(ticket, keys, nowSeconds) {
  const parts = String(ticket).split('.');
  if (parts.length !== 3 || parts.some((p) => !p)) throw new TicketError(400, 'Ticket is malformed');
  const [version, encoded, signature] = parts;
  if (version !== TICKET_VERSION) throw new TicketError(400, `Ticket version ${version} is not supported`);
  const payloadBytes = partBytes(encoded);
  const given = partBytes(signature);
  if (payloadBytes === null || given === null || given.length !== MAC_BYTES) throw new TicketError(400, 'Ticket is malformed');
  const signed = keys.some((key) => {
    const expected = mac(payloadBytes, key);
    return expected.length === given.length && timingSafeEqual(expected, given);
  });
  if (!signed) throw new TicketError(403, 'Ticket signature is invalid');
  const payload = payloadOf(payloadBytes);
  if (payload === null) throw new TicketError(400, 'Ticket is malformed');
  if (payload.e < nowSeconds) throw new TicketError(410, 'Ticket expired');
  return payload;
}

// --- the message and the event ----------------------------------------------------------------

/**
 * A text the message must carry: blank - nothing but the white space of the number rule - is as good as missing, by
 * the same characters in both packs.
 */
function requiredText(body, name) {
  const value = body[name];
  if (value === undefined || value === null) throw new AppException(400, `${name} is required`);
  if (!isText(value)) throw new AppException(400, `${name} must be text`);
  if (!trimmed(value)) throw new AppException(400, `${name} is required`);
  return value;
}

function optionalText(body, name) {
  const value = body[name];
  if (value === undefined || value === null) return null;
  if (!isText(value)) throw new AppException(400, `${name} must be text`);
  return value;
}

/**
 * A required text that names the wait in its ticket - the graph id, the correlation id - or an AppException(400): a
 * lone surrogate is half of a character, which no ticket can carry.
 */
function ticketText(body, name) {
  const value = requiredText(body, name);
  if (!carried(value)) throw new AppException(400, `${name} must be text without a lone surrogate`);
  return value;
}

function turnOf(value, required) {
  if (value === undefined || value === null) {
    if (required) throw new AppException(400, 'turn is required for an approval or a question');
    return null;
  }
  const turn = wholeNumber(value);
  // a turn the record's column cannot hold is no turn
  if (turn === null || turn > MAX_TURN) throw new AppException(400, 'turn must be a whole number >= 0');
  return turn;
}

// a wait whose expiry - requested_at plus ttl - is a time neither pack can write
const TTL_ENDS_TOO_LATE = 'ttl must end before the year 10000';

/**
 * A wait's ttl in milliseconds - a duration of more than nothing, which ends before the year 10000 - or an
 * AppException(400) naming the rule.
 */
function ttlMsOf(body, requestedAt) {
  if (!('ttl' in body)) throw new AppException(400, 'ttl is required for an approval or a question');
  const ttlMs = durationMs(body.ttl);
  if (ttlMs === null || ttlMs <= 0) throw new AppException(400, `ttl must be ${DURATION_RULE} > 0`);
  if (expiryOf(requestedAt, ttlMs) === null) throw new AppException(400, TTL_ENDS_TOO_LATE);
  return ttlMs;
}

/** The message a hold node sends, checked in a fixed order - the same in the Python twin - or an AppException(400). */
export function validateMessage(body) {
  if (!isMap(body)) throw new AppException(400, 'person.ask takes a map');
  const kind = body.kind;
  if (!KINDS.includes(kind)) throw new AppException(400, 'kind must be one of approval, question, advice');
  const graphId = ticketText(body, 'graph_id');
  const description = requiredText(body, 'description');
  const correlationId = ticketText(body, 'correlation_id');
  const summary = requiredText(body, 'summary');
  const node = optionalText(body, 'node');
  const requestedAtText = optionalText(body, 'requested_at');
  if (requestedAtText !== null && parseIso(requestedAtText) === null) {
    throw new AppException(400, 'requested_at must be an ISO-8601 time');
  }
  const requestedAt = requestedAtText || isoUtc();
  if (kind === 'advice') {
    if ('calls' in body || 'ttl' in body) throw new AppException(400, 'an advice carries no calls and no ttl');
    return {
      kind, graph_id: graphId, description, correlation_id: correlationId, summary, requested_at: requestedAt, node,
      turn: turnOf(body.turn, false), calls: null, ttl: null, ttl_ms: null, details: optionalText(body, 'details')
    };
  }
  const turn = turnOf(body.turn, true);
  const calls = body.calls;
  if (!Array.isArray(calls) || calls.length === 0
      || !calls.every((call) => isMap(call) && isText(call.id) && call.id.length > 0)) {
    throw new AppException(400, 'calls must be a non-empty list of the waiting calls, each with an id');
  }
  const ttlMs = ttlMsOf(body, requestedAt);
  return {
    kind, graph_id: graphId, description, correlation_id: correlationId, summary, requested_at: requestedAt, node, turn,
    calls: calls.map((call) => ({ ...call })), ttl: body.ttl, ttl_ms: ttlMs, details: null
  };
}

export function ticketPayload(message, expiresAt) {
  // the expiry in whole seconds, the floor - before 1970 too
  return { g: message.graph_id, c: message.correlation_id, t: message.turn, k: message.kind, e: Math.floor(expiresAt.getTime() / 1000) };
}

/** The message event the channels receive: the message, and for a wait the ticket, the resume link and the expiry. */
export function buildEvent(message, key, replyUrl) {
  const event = { kind: message.kind, graph_id: message.graph_id, description: message.description, correlation_id: message.correlation_id };
  if (message.turn !== null) event.turn = message.turn;
  if (message.node !== null) event.node = message.node;
  event.summary = message.summary;
  if (message.details !== null) event.details = message.details;
  if (message.calls !== null) event.calls = message.calls;
  if (message.ttl !== null) event.ttl = message.ttl;
  event.requested_at = message.requested_at;
  if (WAIT_KINDS.includes(message.kind) && message.ttl_ms !== null) {
    const expiresAt = expiryOf(message.requested_at, message.ttl_ms);
    if (expiresAt === null) throw new AppException(400, TTL_ENDS_TOO_LATE); // a message validateMessage did not see
    const ticket = issueTicket(ticketPayload(message, expiresAt), key);
    event.expires_at = isoUtc(expiresAt);
    event.ticket = ticket;
    event.link = `${replyUrl.replace(TRAILING_SLASHES, '')}/ask/${ticket}`;
  }
  return event;
}

// --- the resume and the outcome ---------------------------------------------------------------

function entryOf(payload, graphs) {
  const entry = own(graphs, String(payload.g));
  if (!entry) throw new ReplyError(404, `graph ${payload.g} is not configured for replies`);
  return entry;
}

/**
 * The headers of a request to a graph's entry: the entry's own, and the correlation id, which is the reply's whatever
 * the entry's headers say. Each is set as the table's own key, a header named __proto__ included.
 */
function requestHeaders(payload, headers) {
  const result = {};
  const ownHeaders = isMap(headers) ? own(headers, String(payload.g)) : undefined;
  if (isMap(ownHeaders)) {
    for (const [name, value] of Object.entries(ownHeaders)) setOwn(result, name, value);
  }
  setOwn(result, CORRELATION_HEADER, String(payload.c));
  return result;
}

/** The reference graph's re-advice: the same entry with its headers and correlation id, the turn and no decisions. */
export function readviceRequest(payload, graphs, headers) {
  return { url: entryOf(payload, graphs), headers: requestHeaders(payload, headers), body: { turn: payload.t } };
}

/** One decision - {id, approved, note?} or {id, answer} - checked in a fixed order and copied, or a ReplyError(400). */
function validateDecision(decision) {
  if (!isMap(decision) || !isText(decision.id) || !decision.id) throw new ReplyError(400, 'each decision needs the id of its call');
  const hasApproved = 'approved' in decision;
  const hasAnswer = 'answer' in decision;
  if (hasApproved && hasAnswer) throw new ReplyError(400, 'each decision carries approved (with an optional note) or answer, not both');
  if (!hasApproved && !hasAnswer) throw new ReplyError(400, 'each decision carries approved (with an optional note) or answer');
  if (hasApproved && typeof decision.approved !== 'boolean') throw new ReplyError(400, 'approved must be true or false');
  if ('note' in decision && decision.note !== null && !isText(decision.note)) throw new ReplyError(400, 'note must be text');
  if (hasAnswer && 'note' in decision) throw new ReplyError(400, "a question's decision carries an answer and no note");
  return { ...decision };
}

/** The person's decisions, one per waiting call - {id, approved, note?} or {id, answer} - or a ReplyError(400). */
export function validateDecisions(decisions) {
  if (!Array.isArray(decisions) || decisions.length === 0) {
    throw new ReplyError(400, 'decisions must be a non-empty list, one per waiting call');
  }
  const result = [];
  for (const decision of decisions) result.push(validateDecision(decision));
  return result;
}

/** Who decided and when, prefixed to each tool call's note; a question's answer travels unchanged. */
export function stampDecisions(decisions, who, at) {
  return decisions.map((decision) => {
    const copy = { ...decision };
    if ('approved' in copy) {
      const prefix = `[${who} at ${at}]`;
      copy.note = copy.note ? `${prefix} ${copy.note}` : prefix;
    }
    return copy;
  });
}

/**
 * The resume the reply endpoint sends: the entry from the allowlist with its headers, the correlation id, the turn and
 * the stamped decisions.
 */
export function buildResume(payload, decisions, who, at, graphs, headers) {
  const checked = validateDecisions(decisions);
  return {
    url: entryOf(payload, graphs),
    headers: requestHeaders(payload, headers),
    body: { turn: payload.t, decisions: stampDecisions(checked, who, at) }
  };
}

/** What the invoker gets back: the engine's status and body as they are, or a 502 when it did not answer or answered outside the contract. */
export function mapOutcome(status, textBody, error) {
  if (error) return [502, { type: 'error', message: `the graph did not answer - ${error}` }];
  let body = null;
  try {
    body = textBody ? JSON.parse(textBody) : null;
  } catch {
    body = null;
  }
  if (status === null || status === undefined || !isMap(body)) {
    return [502, { type: 'error', message: 'the graph answered outside the contract' }];
  }
  return [status, body];
}

// --- the question record (round 4) ------------------------------------------------------------
//
// The main flow records and the channels deliver: every wait and advice person.ask sends and every answer the reply
// endpoint brings back is written here, part of the transcript audit log, by the question.audit function behind local
// events. The row is what the agent-question app's feed carries to a device; the shape is pinned by the shared vectors.

/** The row as a feed carries it. */
export function publicRow(row) {
  return {
    id: row.id, seq: row.seq, kind: row.kind, graph_id: row.graph_id, correlation_id: row.correlation_id, turn: row.turn,
    ticket: row.ticket, link: row.link, description: row.description, summary: row.summary, details: row.details,
    calls: row.message.calls ?? null, state: row.state, requested_at: row.requested_at, expires_at: row.expires_at,
    updated_at: row.updated_at, answered_at: row.answered_at, answered_by: row.answered_by, decisions: row.decisions,
    outcome: row.outcome
  };
}

/** The key a wait upserts on; an advice has none and appends. */
export function waitKey(event) {
  if (!WAIT_KINDS.includes(event.kind)) return null;
  return [String(event.graph_id), String(event.correlation_id), Number(event.turn)];
}

/** What a row takes from a message event: a wait starts open with its ticket, link and expiry; an advice has none and no state. */
export function rowFields(event, now) {
  const wait = WAIT_KINDS.includes(event.kind);
  return {
    kind: event.kind, graph_id: event.graph_id, correlation_id: event.correlation_id, turn: event.turn ?? null,
    ticket: wait ? (event.ticket ?? null) : null, link: wait ? (event.link ?? null) : null,
    description: event.description, summary: event.summary, details: event.details ?? null, message: { ...event },
    state: wait ? 'open' : null, requested_at: event.requested_at || now, expires_at: wait ? (event.expires_at ?? null) : null,
    updated_at: now, answered_at: null, answered_by: null, decisions: null, outcome: null
  };
}

/** The state an answer's outcome leaves: the engine accepted it (answered), nothing was waiting (expired), or open. */
export function answerState(status, body) {
  const kind = isMap(body) ? body.type : null;
  if (status === 410 || kind === 'nothing-waiting') return 'expired';
  if (status !== null && status !== undefined && status >= 200 && status < 300 && !(isMap(body) && body.error)) return 'answered';
  return 'open';
}

const keyOf = (key) => key.join('\u0000');

/**
 * The question record's contract, in memory - published so a field implements it on another database: record (a wait
 * upserted on its key unless the row holds a newer message, an advice appended), answer (applied while the row is open
 * or when the engine accepted the decision; the row as it stands otherwise; null when no wait was recorded), expire,
 * since and counts. PostgreSQL is the reference; this store carries the same semantics for the tests.
 */
export class MemoryQuestionStore {
  name = 'memory';

  constructor() {
    this.rows = new Map();
    this.keys = new Map();
    this.nextId = 0;
    this.seq = 0;
  }

  async open() {
    // nothing to open: the rows are held in this process
  }

  async close() {
    // nothing to close: the rows go with the process
  }

  bump() {
    this.seq += 1;
    return this.seq;
  }

  async record(event, now) {
    const fields = rowFields(event, now);
    const key = waitKey(event);
    const existingId = key === null ? undefined : this.keys.get(keyOf(key));
    const existing = existingId === undefined ? undefined : this.rows.get(existingId);
    let row;
    if (existing) {
      if (earlier(fields.requested_at, existing.requested_at)) return existing; // an older message landing late never overwrites a newer row
      row = { ...existing, ...fields, seq: this.bump() };
    } else {
      this.nextId += 1;
      row = { id: this.nextId, seq: this.bump(), ...fields };
      if (key !== null) this.keys.set(keyOf(key), row.id);
    }
    this.rows.set(row.id, row);
    return row;
  }

  async answer(key, decisions, who, state, outcome, now) {
    const id = this.keys.get(keyOf(key));
    const row = id === undefined ? undefined : this.rows.get(id);
    if (!row) return null;
    if (row.state !== 'open' && state !== 'answered') return row; // decided first by another device: a later nothing-waiting never overwrites it
    const updated = { ...row, seq: this.bump(), state, decisions, outcome, answered_by: who, answered_at: now, updated_at: now };
    this.rows.set(updated.id, updated);
    return updated;
  }

  async expire(now) {
    const changed = [];
    for (const row of this.rows.values()) {
      if (row.state === 'open' && WAIT_KINDS.includes(row.kind) && row.expires_at && earlier(row.expires_at, now)) {
        const updated = { ...row, seq: this.bump(), state: 'expired', updated_at: now };
        this.rows.set(updated.id, updated);
        changed.push(updated);
      }
    }
    return changed;
  }

  async since(seq, limit) {
    return [...this.rows.values()].filter((r) => r.seq > seq).sort((a, b) => a.seq - b.seq).slice(0, limit);
  }

  async counts() {
    const result = {};
    for (const row of this.rows.values()) {
      const label = row.state ?? row.kind;
      result[label] = (result[label] ?? 0) + 1;
    }
    return result;
  }
}

// the statements the reference store runs, with pg's placeholders; JSON travels as compact text cast to jsonb and
// stamps as text cast to timestamptz, so the Python twin runs the same statements
export const COLUMNS = 'id, seq, ticket, graph_id, correlation_id, turn, kind, description, summary, details, message, link, '
  + 'state, requested_at, expires_at, updated_at, answered_at, answered_by, decisions, outcome';
export const SQL_RECORD_WAIT = 'INSERT INTO question (seq, ticket, graph_id, correlation_id, turn, kind, description, summary, '
  + "details, message, link, state, requested_at, expires_at, updated_at) VALUES (nextval('question_seq'), $1, $2, $3, $4, $5, "
  + "$6, $7, NULL, $8::jsonb, $9, 'open', $10::timestamptz, $11::timestamptz, $12::timestamptz) "
  + "ON CONFLICT (graph_id, correlation_id, turn) WHERE kind <> 'advice' DO UPDATE SET seq = nextval('question_seq'), "
  + 'ticket = EXCLUDED.ticket, description = EXCLUDED.description, summary = EXCLUDED.summary, details = NULL, '
  + "message = EXCLUDED.message, link = EXCLUDED.link, state = 'open', requested_at = EXCLUDED.requested_at, "
  + 'expires_at = EXCLUDED.expires_at, updated_at = EXCLUDED.updated_at, answered_at = NULL, answered_by = NULL, '
  + `decisions = NULL, outcome = NULL WHERE EXCLUDED.requested_at >= question.requested_at RETURNING ${COLUMNS}`;
export const SQL_RECORD_ADVICE = 'INSERT INTO question (seq, ticket, graph_id, correlation_id, turn, kind, description, summary, '
  + "details, message, link, state, requested_at, expires_at, updated_at) VALUES (nextval('question_seq'), NULL, $1, $2, $3, "
  + `'advice', $4, $5, $6, $7::jsonb, NULL, NULL, $8::timestamptz, NULL, $9::timestamptz) RETURNING ${COLUMNS}`;
export const SQL_WAIT = `SELECT ${COLUMNS} FROM question WHERE graph_id = $1 AND correlation_id = $2 AND turn = $3 AND kind <> 'advice'`;
export const SQL_ANSWER = "UPDATE question SET seq = nextval('question_seq'), state = $1, decisions = $2::jsonb, outcome = $3::jsonb, "
  + 'answered_by = $4, answered_at = $5::timestamptz, updated_at = $6::timestamptz '
  + "WHERE graph_id = $7 AND correlation_id = $8 AND turn = $9 AND kind <> 'advice' "
  + `AND (state = 'open' OR $10::text = 'answered') RETURNING ${COLUMNS}`;
export const SQL_EXPIRE = "UPDATE question SET seq = nextval('question_seq'), state = 'expired', updated_at = $1::timestamptz "
  + `WHERE state = 'open' AND kind <> 'advice' AND expires_at < $2::timestamptz RETURNING ${COLUMNS}`;
export const SQL_SINCE = `SELECT ${COLUMNS} FROM question WHERE seq > $1 ORDER BY seq LIMIT $2`;
export const SQL_COUNTS = 'SELECT COALESCE(state, kind) AS label, count(*) FROM question GROUP BY COALESCE(state, kind)';

function stamp(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return isoUtc(value);
  const parsed = parseIso(String(value));
  return parsed ? isoUtc(parsed) : String(value);
}

const json = (value) => (typeof value === 'string' ? JSON.parse(value) : (value ?? null));

/**
 * A number of the record as the database gives it - a BIGINT column arrives as text - held exactly: a number, or a
 * BigInt past the whole numbers a number holds exactly, so the row told of is the row stored.
 */
function exact(value) {
  const big = BigInt(value);
  return big > Number.MAX_SAFE_INTEGER || big < Number.MIN_SAFE_INTEGER ? big : Number(big);
}

/** A row from a record as pg returns it (jsonb parsed, timestamptz as Dates, int8 as text). */
export function rowFromRecord(record) {
  return {
    id: exact(record.id), seq: exact(record.seq), kind: String(record.kind), graph_id: String(record.graph_id),
    correlation_id: String(record.correlation_id), turn: record.turn === null || record.turn === undefined ? null : Number(record.turn),
    ticket: record.ticket ?? null, link: record.link ?? null, description: String(record.description), summary: String(record.summary),
    details: record.details ?? null, message: json(record.message) ?? {},
    state: record.state === null || record.state === undefined ? null : String(record.state),
    requested_at: stamp(record.requested_at) ?? '', expires_at: stamp(record.expires_at), updated_at: stamp(record.updated_at) ?? '',
    answered_at: stamp(record.answered_at), answered_by: record.answered_by ?? null, decisions: json(record.decisions),
    outcome: json(record.outcome)
  };
}

/** The reference store: the pg driver's pool. The function inserts and updates one table and nothing else; the agent-question app and people read. */
export class PostgresQuestionStore {
  name = 'postgres';

  constructor(pool) {
    this.pool = pool; // pg.Pool, or a recording fake in the tests
  }

  async open() {
    // a connection taken and returned: a database that does not answer is reported at the boot
    const client = await this.pool.connect();
    client.release();
  }

  async close() {
    await this.pool.end();
  }

  async one(sql, params) {
    const { rows } = await this.pool.query(sql, params);
    return rows.length > 0 ? rowFromRecord(rows[0]) : null;
  }

  async many(sql, params) {
    const { rows } = await this.pool.query(sql, params);
    return rows.map(rowFromRecord);
  }

  async record(event, now) {
    const f = rowFields(event, now);
    const key = waitKey(event);
    let row;
    if (key !== null) {
      row = await this.one(SQL_RECORD_WAIT, [f.ticket, f.graph_id, f.correlation_id, f.turn, f.kind, f.description, f.summary,
        toJson(f.message), f.link, f.requested_at, f.expires_at, now]);
      if (!row) row = await this.one(SQL_WAIT, key); // the guard kept a newer row: answer with it as it stands
    } else {
      row = await this.one(SQL_RECORD_ADVICE, [f.graph_id, f.correlation_id, f.turn, f.description, f.summary, f.details,
        toJson(f.message), f.requested_at, now]);
    }
    if (!row) throw new AppException(500, 'the question record returned no row');
    return row;
  }

  async answer(key, decisions, who, state, outcome, now) {
    const row = await this.one(SQL_ANSWER, [state, toJson(decisions), toJson(outcome), who, now, now, key[0], key[1], key[2], state]);
    // no row: the guard kept a row another device decided first (or no wait was recorded) - as stored
    return row ?? await this.one(SQL_WAIT, key);
  }

  async expire(now) {
    return this.many(SQL_EXPIRE, [now, now]);
  }

  async since(seq, limit) {
    return this.many(SQL_SINCE, [seq, limit]);
  }

  async counts() {
    const { rows } = await this.pool.query(SQL_COUNTS, []);
    const result = {};
    for (const row of rows) result[String(row.label)] = Number(row.count);
    return result;
  }
}

/** The pool from the ask.audit.postgres.* keys; nothing connects until open(). */
export async function postgresStore(config, importer = (name) => import(name)) {
  let pg;
  try {
    pg = await importer('pg');
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') throw new AskError(MISSING_POSTGRES);
    throw error;
  }
  const Pool = pg.Pool ?? pg.default?.Pool;
  const pool = new Pool({ ...config.auditPostgres });
  pool.on('error', (error) => log.warn(`question record - ${error.name}: ${error.message}`));
  return new PostgresQuestionStore(pool);
}

/** A failure as a log may carry it: the type and the database's SQLSTATE, never a message that could quote a row. */
export function failure(error) {
  const constructor = error?.constructor?.name;
  const name = constructor && constructor !== 'Object' ? constructor : (error?.name ?? 'Error');
  const database = error?.severity !== undefined || name === 'DatabaseError';
  return database && error?.code ? `${name} sqlstate=${error.code}` : name;
}

let theStore;
let sweeper = null;

export function questionStore() {
  theStore ??= new MemoryQuestionStore();
  return theStore;
}

/** A test hook: a fresh store. */
export function resetStore(fresh = new MemoryQuestionStore()) {
  theStore = fresh;
}

/**
 * The recorder (round 4): {record: <message event>} from person.ask - a wait upserted, an advice appended - and
 * {answer: {graph_id, correlation_id, turn, decisions, who, at, status, body}} from the reply endpoint. Registered at
 * boot with ask.audit.instances workers: the writes are order-independent. A failure is logged by type and reported,
 * never raised with a message that could quote a row.
 */
export async function questionAudit(_headers, body) {
  const event = isMap(body) ? body : {};
  const store = questionStore();
  const now = isoUtc();
  try {
    if (isMap(event.record)) {
      const row = await store.record(event.record, now);
      log.info(`${AUDIT_ROUTE} recorded ${row.kind} ${row.id} for ${row.graph_id} turn ${row.turn} (seq ${row.seq})`);
      return { recorded: true, id: row.id, seq: row.seq, state: row.state };
    }
    if (isMap(event.answer)) {
      const answer = event.answer;
      const key = [String(answer.graph_id), String(answer.correlation_id), Number(answer.turn)];
      const state = answerState(answer.status ?? null, answer.body);
      const row = await store.answer(key, Array.isArray(answer.decisions) ? answer.decisions : [], String(answer.who ?? ''),
        state, { status: answer.status ?? null, body: answer.body ?? null }, now);
      if (!row) {
        log.warn(`${AUDIT_ROUTE} has no wait for ${key.join(' ')} - the answer is not recorded`);
        return { recorded: false, error: 'no wait recorded' };
      }
      log.info(`${AUDIT_ROUTE} recorded the answer on ${row.id} by ${row.answered_by} - ${row.state}`);
      return { recorded: true, id: row.id, seq: row.seq, state: row.state };
    }
  } catch (error) {
    // off the request path: logged by type, reported to the caller
    log.warn(`${AUDIT_ROUTE} could not write - ${failure(error)}`);
    return { recorded: false, error: failure(error) };
  }
  throw new AppException(400, `${AUDIT_ROUTE} takes record or answer`);
}

// --- the function -----------------------------------------------------------------------------

let postOffice;
const po = () => (postOffice ??= new PostOffice());

/** A test hook: the PostOffice the function and the reply endpoint send through. */
export function resetPostOffice(fresh) {
  postOffice = fresh;
}

/**
 * Tell the recorder, as a local request so the row is written before anyone is told of the message: the record of a
 * message event, or an answer. A recorder that fails or does not answer is logged by type and never fails the caller.
 */
export async function record(event, config) {
  let reply;
  try {
    reply = await po().request(AUDIT_ROUTE, event, { timeoutMs: config.auditTimeoutMs });
  } catch (error) {
    log.warn(`${AUDIT_ROUTE} did not take the write - ${error?.constructor?.name ?? 'Error'}`);
    return false;
  }
  const result = isMap(reply.body) ? reply.body : {};
  if (reply.getStatus() >= 400 || !result.recorded) {
    log.warn(`${AUDIT_ROUTE} did not record - status ${reply.getStatus()}, ${result.error ?? 'no detail'}`);
    return false;
  }
  return true;
}

/** Send the event to every channel route, in parallel and best effort; a failure is logged by type, never by content. */
export async function deliver(event, config) {
  const one = async (route) => {
    const endpoint = own(config.channelEndpoints, route);
    try {
      const reply = await po().request(route, { ...event }, { timeoutMs: config.channelTimeoutMs, endpoint });
      const ok = reply.getStatus() < 400;
      if (!ok) log.warn(`Channel ${route} refused the message - status ${reply.getStatus()}`);
      return { route, ok, status: reply.getStatus() };
    } catch (error) {
      // a failure of any kind in a channel never fails the hold
      const name = error?.constructor?.name ?? 'Error';
      log.warn(`Channel ${route} failed - ${name}`);
      return { route, ok: false, error: name };
    }
  };
  if (config.channels.length === 0) return [];
  return Promise.all(config.channels.map(one));
}

/** Carry a wait, or an advice, to the configured channels; answer with the ticket, the link, the expiry and what was delivered. */
export async function personAsk(headers, body) {
  const config = currentSettings();
  if (!config.enabled) throw new AppException(503, 'person.ask is disabled - ask.enabled is false');
  const message = validateMessage(body);
  const graphHeader = headers[GRAPH_ID_HEADER];
  if (graphHeader && graphHeader !== message.graph_id) {
    throw new AppException(400, `graph_id ${message.graph_id} does not match the ${GRAPH_ID_HEADER} header ${graphHeader}`);
  }
  const event = buildEvent(message, config.keys[0], config.replyUrl);
  // the question record first, so a channel's device finds the row it is told of
  const recorded = await record({ record: event }, config);
  const delivered = await deliver(event, config);
  const result = { delivered, recorded };
  if (WAIT_KINDS.includes(message.kind)) {
    result.ticket = event.ticket;
    result.link = event.link;
    result.expires_at = event.expires_at;
  }
  log.info(`person.ask ${message.kind} for ${message.graph_id} turn ${message.turn} - recorded ${recorded}, ${delivered.filter((d) => d.ok).length} of ${delivered.length} channel(s) took it`);
  return result;
}

/** Health check speaking the engines' interface contract (type=info / type=health). */
export async function askHealth(headers) {
  const config = currentSettings();
  if (headers.type === 'info') {
    let rows;
    try {
      rows = await questionStore().counts();
    } catch (error) {
      rows = { error: failure(error) }; // health reports a store it cannot read by type
    }
    return {
      service: ROUTE, href: 'http://127.0.0.1', enabled: config.enabled, channels: [...config.channels],
      graphs: Object.keys(config.graphs).sort(byCodeUnit), reply_url: config.replyUrl, auth: config.auth,
      audit: questionStore().name, rows
    };
  }
  return 'person.ask is running fine';
}

preload(ROUTE, { instances: INSTANCES }, personAsk);
preload(HEALTH_ROUTE, { instances: 5, isPrivate: true }, askHealth);
// the reply page and endpoint and their authentication functions (resources/rest.yaml) are registered by attach(),
// below their definitions

// --- identity ---------------------------------------------------------------------------------

/** The bearer token of a request (the AsyncHttpRequest), or null. */
function bearerOf(request) {
  const value = request.header('authorization') ?? '';
  const at = value.indexOf(' ');
  if (at < 0) return null;
  const scheme = value.slice(0, at).toLowerCase();
  const token = trimmed(value.slice(at + 1));
  return scheme === 'bearer' && token ? token : null;
}

function sameSecret(a, b) {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * An OAuth 2.0 access token validated against the issuer's published keys (jose), fetched from the JWKS URL given or
 * discovered from the issuer, and cached by jose; the same verifier as the agent-question app's.
 */
export class OAuth2Verifier {
  constructor(issuer, audience, jwksUrl) {
    this.issuer = issuer;
    this.audience = audience;
    this.jwksUrl = jwksUrl;
    this.jwks = null;
  }

  async keys() {
    if (this.jwks) return this.jwks;
    const jose = await import('jose');
    let url = this.jwksUrl;
    if (!url) {
      const response = await fetch(`${this.issuer}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new ReplyError(503, `the issuer's keys are not reachable - ${response.status}`);
      const discovery = await response.json();
      url = isMap(discovery) && discovery.jwks_uri ? String(discovery.jwks_uri) : '';
      if (!url) throw new ReplyError(503, 'the issuer publishes no jwks_uri');
      this.jwksUrl = url;
    }
    this.jwks = jose.createRemoteJWKSet(new URL(url));
    return this.jwks;
  }

  async verify(token) {
    const jose = await import('jose');
    const keys = await this.keys();
    try {
      const { payload } = await jose.jwtVerify(token, keys, {
        issuer: this.issuer || undefined, audience: this.audience || undefined, algorithms: [...JWT_ALGORITHMS], requiredClaims: ['exp']
      });
      return payload;
    } catch (error) {
      if (error instanceof ReplyError) throw error;
      throw new ReplyError(401, `the access token was not accepted - ${error?.code ?? error?.name ?? 'error'}`);
    }
  }
}

let verifier;

function oauth2(config) {
  if (!verifier || verifier.issuer !== config.oauth2Issuer || verifier.audience !== config.oauth2Audience
      || (config.oauth2JwksUrl && verifier.jwksUrl !== config.oauth2JwksUrl)) {
    verifier = new OAuth2Verifier(config.oauth2Issuer, config.oauth2Audience, config.oauth2JwksUrl);
  }
  return verifier;
}

/**
 * Who is answering: a channel app under its bearer (decided_by is the person it acts for), or a person by the
 * configured mode - nobody in development, or a validated OAuth 2.0 access token (the page obtains one by
 * Authorization Code with PKCE, a channel app's device through its own UI).
 */
export async function identify(request, config, decidedBy, allowApp) {
  const bearer = bearerOf(request);
  if (allowApp && config.appToken && bearer && sameSecret(bearer, config.appToken)) {
    return { who: decidedBy || 'channel', via: 'app' };
  }
  if (config.auth === 'none') return { who: decidedBy || 'anonymous', via: 'none' };
  if (!bearer) throw new ReplyError(401, 'sign-in required - a bearer access token');
  const claims = await oauth2(config).verify(bearer);
  const who = claims.preferred_username || claims.email || claims.sub;
  if (!who) throw new ReplyError(401, 'the access token names nobody');
  return { who: String(who), via: 'oauth2' };
}

/**
 * `decided_by` from a JSON body when it is text - the person a channel app acts for, or the name offered in
 * development; anything else is left to the endpoint's own check.
 */
function claimed(request) {
  const body = request.body;
  const value = isMap(body) ? body.decided_by : undefined;
  return isText(value) && value ? value : null;
}

/**
 * The authentication function's reply: `true` with who decides in the headers, which the edge leaves on the request
 * as its session map; a refusal is the error the invoker sees.
 */
async function verdict(body, allowApp) {
  const request = new AsyncHttpRequest(body);
  let identity;
  try {
    identity = await identify(request, currentSettings(), allowApp ? claimed(request) : null, allowApp);
  } catch (error) {
    if (!(error instanceof ReplyError)) throw error;
    throw new AppException(error.status, error.message);
  }
  return new EventEnvelope().setBody(true).setHeader(SESSION_WHO, identity.who).setHeader(SESSION_VIA, identity.via);
}

/** The authentication function of GET /ask/{ticket}/wait (ask.identity): a person, by the configured mode. */
export async function askIdentity(_headers, body) {
  return verdict(body, false);
}

/**
 * The authentication function of POST /ask/reply (ask.reply.identity): a channel app under its bearer, naming the
 * person it acts for in `decided_by`, or a person by the configured mode.
 */
export async function askReplyIdentity(_headers, body) {
  return verdict(body, true);
}

/** Who the entry's authentication function found, from the request's session map. */
const identityOf = (request) => ({
  who: request.sessionInfo(SESSION_WHO) || 'anonymous', via: request.sessionInfo(SESSION_VIA) || 'none'
});

// --- the reply page and endpoint --------------------------------------------------------------

const STYLE = 'body{font-family:-apple-system,Helvetica,Arial,sans-serif;margin:2rem;color:#222;background:#fafafa}'
  + 'h1{font-size:1.3rem}.meta{color:#666;font-size:.85rem}fieldset{background:#fff;border:1px solid #ddd;'
  + 'border-radius:8px;padding:1rem;margin:1rem 0;max-width:800px}legend{font-weight:600}'
  + 'pre{background:#f3f3f3;border-radius:6px;padding:.6rem .8rem;overflow:auto;font-size:.85rem}'
  + 'textarea,input[type=text]{width:100%;box-sizing:border-box;margin:.3rem 0}'
  + 'button{font-size:1rem;padding:.5rem 1.2rem}#outcome{margin-top:1rem}';

// The reply page's script: the wait is read from this process (GET /ask/{ticket}/wait, which re-advises the engine and
// never resumes) and rendered here, so that under oauth2 the page can first sign the person in - Authorization Code
// with PKCE, a public client in the browser, the token kept for this tab and sent as a bearer on the wait and the
// reply (round 4, R12: no gateway header, no cookie session). Byte-identical with the Python twin's SCRIPT.
const SCRIPT = String.raw`
const esc = (t) => String(t ?? '').replace(/[&<>"]/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const wait = document.getElementById('wait'), out = document.getElementById('outcome');
let token = null;
const store = {
  get: (k) => { try { return sessionStorage.getItem(k); } catch (e) { return null; } },
  set: (k, v) => { try { sessionStorage.setItem(k, v); } catch (e) {} },
  del: (k) => { try { sessionStorage.removeItem(k); } catch (e) {} }
};
function b64url(bytes) { return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function random(n) { const a = new Uint8Array(n); crypto.getRandomValues(a); return b64url(a); }
async function sha256(text) { return b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))); }
async function discovery(issuer) {
  const key = 'ask.oidc.' + issuer, cached = store.get(key);
  if (cached) return JSON.parse(cached);
  const res = await fetch(issuer.replace(/\/$/, '') + '/.well-known/openid-configuration');
  if (!res.ok) throw new Error('the issuer is not reachable: ' + res.status);
  const doc = await res.json(); store.set(key, JSON.stringify(doc)); return doc;
}
async function signIn(oauth2) {
  const held = store.get('ask.token'), until = Number(store.get('ask.token.exp') || 0);
  if (held && until > Date.now() / 1000 + 30) return held;
  const doc = await discovery(oauth2.issuer), here = new URL(location.href);
  const redirect = location.origin + location.pathname;
  const code = here.searchParams.get('code'), state = here.searchParams.get('state');
  if (code && state && state === store.get('ask.state')) {
    const body = new URLSearchParams({grant_type: 'authorization_code', code, redirect_uri: redirect,
      client_id: oauth2.client_id, code_verifier: store.get('ask.verifier') || ''});
    const res = await fetch(doc.token_endpoint, {method: 'POST', headers: {'content-type': 'application/x-www-form-urlencoded'}, body});
    if (!res.ok) throw new Error('the sign-in was refused: ' + res.status);
    const grant = await res.json();
    store.set('ask.token', grant.access_token);
    store.set('ask.token.exp', String(Math.floor(Date.now() / 1000) + (grant.expires_in || 300)));
    store.del('ask.state'); store.del('ask.verifier');
    history.replaceState(null, '', location.pathname);
    return grant.access_token;
  }
  const verifier = random(32), nonce = random(16);
  store.set('ask.verifier', verifier); store.set('ask.state', nonce);
  const params = new URLSearchParams({response_type: 'code', client_id: oauth2.client_id, redirect_uri: redirect,
    scope: oauth2.scopes || 'openid', state: nonce, code_challenge: await sha256(verifier), code_challenge_method: 'S256'});
  if (oauth2.audience) params.set('audience', oauth2.audience);
  location.assign(doc.authorization_endpoint + '?' + params.toString());
  return new Promise(() => {});
}
function headers(extra) { const h = Object.assign({}, extra || {}); if (token) h['authorization'] = 'Bearer ' + token; return h; }
function callForm(call, i) {
  const id = esc(call.id), input = call.input ? '<pre>' + esc(JSON.stringify(call.input, null, 2)) + '</pre>' : '';
  if (call.ask) {
    const opts = Array.isArray(call.input && call.input.options) ? call.input.options : [];
    const radios = opts.map((o, k) => '<label><input type="radio" name="a-' + i + '" value="' + esc(o) + '"' + (k === 0 ? ' checked' : '') + '> ' + esc(o) + '</label><br>').join('')
      + (opts.length ? '<label><input type="radio" name="a-' + i + '" value="__other__"> another answer:</label>' : '');
    return '<fieldset data-id="' + id + '" data-kind="ask"><legend>' + esc(call.name) + ' - a question</legend>' + input + radios + '<textarea rows="3" placeholder="Your answer"></textarea></fieldset>';
  }
  if (call.wait === false) return '<fieldset><legend>' + esc(call.name) + ' - runs on resume</legend>' + input + '</fieldset>';
  return '<fieldset data-id="' + id + '" data-kind="write"><legend>' + esc(call.name) + ' - waits for a decision</legend><p class="meta">' + esc(call.route || '') + '</p>' + input
    + '<label><input type="radio" name="d-' + i + '" value="yes"> approve</label> <label><input type="radio" name="d-' + i + '" value="no"> refuse</label>'
    + '<input type="text" placeholder="A note for the model (optional)"></fieldset>';
}
function notice(title, text) { wait.innerHTML = '<h2>' + esc(title) + '</h2><p>' + esc(text) + '</p>'; }
function render(payload, advice) {
  const calls = Array.isArray(advice.calls) ? advice.calls : [];
  let html = '<p class="meta">graph ' + esc(payload.g) + ' &middot; correlation id ' + esc(payload.c) + ' &middot; turn ' + esc(payload.t) + '</p>';
  if (advice.message) html += '<p>' + esc(advice.message) + '</p>';
  html += '<form id="decisions">' + (calls.length ? calls.map(callForm).join('') : '<p>The graph reported no waiting call.</p>')
    + '<button type="submit">Send the decision</button></form>';
  wait.innerHTML = html;
  document.getElementById('decisions').addEventListener('submit', submit);
}
async function submit(ev) {
  ev.preventDefault();
  const form = ev.target, decisions = [];
  for (const set of form.querySelectorAll('fieldset[data-id]')) {
    const id = set.dataset.id;
    if (set.dataset.kind === 'ask') {
      const picked = set.querySelector('input[type=radio]:checked'), text = set.querySelector('textarea').value.trim();
      decisions.push({id, answer: picked && picked.value !== '__other__' ? picked.value : text});
    } else {
      const choice = set.querySelector('input[type=radio]:checked');
      if (!choice) { alert('Approve or refuse every waiting call'); return; }
      const note = set.querySelector('input[type=text]').value.trim();
      const decision = {id, approved: choice.value === 'yes'};
      if (note) decision.note = note;
      decisions.push(decision);
    }
  }
  out.textContent = 'Sending...';
  const response = await fetch(REPLY, {method: 'POST', credentials: 'same-origin',
    headers: headers({'content-type': 'application/json'}), body: JSON.stringify({ticket: TICKET, decisions})});
  const body = await response.text();
  out.innerHTML = '<p class="meta">status ' + response.status + '</p><pre></pre>';
  out.querySelector('pre').textContent = body;
  if (response.ok) form.querySelector('button').disabled = true;
}
async function load() {
  try {
    const config = await (await fetch(CONFIG, {credentials: 'same-origin'})).json();
    if (config.auth === 'oauth2') {
      if (!config.oauth2 || !config.oauth2.issuer || !config.oauth2.client_id) {
        notice('Sign-in required', 'This page cannot sign you in - the issuer or the client id is not configured.'); return;
      }
      token = await signIn(config.oauth2);
    }
    const res = await fetch(WAIT, {credentials: 'same-origin', headers: headers()});
    const body = await res.json().catch(() => ({}));
    if (res.status === 401) { store.del('ask.token'); notice('Sign-in required', body.message || 'a bearer access token'); return; }
    if (res.status === 410 || body.type === 'nothing-waiting') {
      notice('This wait has expired', 'Nothing is waiting for this decision any more - it was decided already, or the suspension expired.'); return;
    }
    if (!res.ok) { notice('The graph refused', JSON.stringify(body)); return; }
    if (!body.advice || body.advice.type !== 'approval') { notice('The graph has moved on', JSON.stringify(body.advice || body)); return; }
    render(body.payload, body.advice);
  } catch (e) { notice('Something went wrong', String((e && e.message) || e)); }
}
load();
`;

const escapeHtml = (value) => String(value).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function page(title, body, script = '') {
  return `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n`
    + `<meta name="viewport" content="width=device-width, initial-scale=1">\n`
    + `<title>${escapeHtml(title)}</title>\n<style>${STYLE}</style>\n</head>\n<body>\n<h1>${escapeHtml(title)}</h1>\n${body}\n`
    + (script ? `<script>${script}</script>\n` : '') + '</body>\n</html>\n';
}

/**
 * A reply the REST edge renders as it is: the status, the content type and the text - the page and the endpoint keep
 * the exact bytes they always sent (the JSON compact, its nulls kept), where a map body would be pretty-printed with
 * its nulls omitted, the engines' serializer default.
 */
const textReply = (status, contentType, text) => new EventEnvelope().setStatus(status).setHeader('content-type', contentType).setBody(text);
const htmlReply = (status, html) => textReply(status, 'text/html', html);
const jsonReply = (status, body) => textReply(status, 'application/json', toJson(body));
/** A ticket that cannot be used, as the page's script reads it: `expired` for 410, else `error`. */
const ticketRefusal = (error) => jsonReply(error.status, { type: error.status === 410 ? 'expired' : 'error', message: error.message });

const notice = (status, title, message) => htmlReply(status, page(title, `<p>${escapeHtml(message)}</p>`));

/**
 * The page for a wait: the kind and the graph from the ticket, and the script that signs the person in when the
 * installation asks for it, reads the wait from this process and renders the form. The ticket is verified before this
 * is rendered, so its characters are base64url and dots.
 */
export function shellPage(ticket, payload) {
  const waitPath = `${SHOW_PREFIX}${ticket}${WAIT_SUFFIX}`;
  const constants = `const TICKET = ${JSON.stringify(ticket)}; const WAIT = ${JSON.stringify(waitPath)}; `
    + `const REPLY = ${JSON.stringify(REPLY_PATH)}; const CONFIG = ${JSON.stringify(CONFIG_PATH)};`;
  const body = '<div id="wait"><p class="meta">Loading the wait...</p></div>\n<div id="outcome"></div>';
  const kind = String(payload.k);
  return page(`${kind.charAt(0).toUpperCase()}${kind.slice(1)} - ${payload.g}`, body, constants + SCRIPT);
}

/**
 * What the page needs to sign a person in: the auth mode and, under oauth2, the issuer, the public client id, the
 * scopes and the audience - no secret, since a public client has none.
 */
export function pageConfig(config) {
  const result = { auth: config.auth };
  if (config.auth === 'oauth2') {
    result.oauth2 = { issuer: config.oauth2Issuer, client_id: config.oauth2ClientId, scopes: config.oauth2Scopes, audience: config.oauth2Audience };
  }
  return result;
}

/** GET /ask/config (ask.config): the sign-in configuration the page reads first - open, it holds no secret. */
export async function askConfig() {
  return jsonReply(200, pageConfig(currentSettings()));
}

/** Send a request to the graph's entry and map what comes back. */
async function engine(request, timeoutMs) {
  try {
    const response = await fetch(request.url, {
      method: 'POST',
      headers: { ...request.headers, 'content-type': 'application/json', accept: 'application/json' },
      body: toJson(request.body),
      // a second more than the engine's own allowance, and never more than a timer holds
      signal: AbortSignal.timeout(Math.min(timeoutMs + 1000, MAX_TIMER_MS))
    });
    return mapOutcome(response.status, await response.text(), null);
  } catch (error) {
    const name = error?.cause?.code ?? error?.name ?? 'Error';
    log.warn(`The graph at ${maskUrl(request.url)} did not answer - ${name}`);
    return mapOutcome(null, null, name);
  }
}

/** The ticket a REST entry's {ticket} path parameter carries. */
const ticketOf = (request) => request.pathParameter('ticket') ?? '';

/**
 * GET /ask/{ticket} (ask.page): the page for the wait - a shell whose script signs the person in when the
 * installation asks for it and reads the wait from GET /ask/{ticket}/wait. A ticket that cannot be used is told so
 * here, before any sign-in; the graph is never resumed.
 */
export async function askPage(_headers, body) {
  const ticket = ticketOf(new AsyncHttpRequest(body));
  const config = currentSettings();
  let payload;
  try {
    payload = verifyTicket(ticket, config.keys, Date.now() / 1000);
  } catch (error) {
    if (!(error instanceof TicketError)) throw error;
    return notice(error.status, error.status === 410 ? 'This wait has expired' : 'This link cannot be used', error.message);
  }
  if (!own(config.graphs, String(payload.g))) {
    return notice(404, 'This graph is not configured', `graph ${payload.g} is not configured for replies`);
  }
  return htmlReply(200, shellPage(ticket, payload));
}

/**
 * GET /ask/{ticket}/wait (ask.wait): the current wait as the engine returns it on re-advice, for the page's script -
 * the signed-in person's request (ask.identity); never a resume. 410 nothing-waiting when the engine holds nothing;
 * the engine's own status and body when it refuses.
 */
export async function askWait(_headers, body) {
  const request = new AsyncHttpRequest(body);
  const ticket = ticketOf(request);
  const config = currentSettings();
  let payload;
  try {
    payload = verifyTicket(ticket, config.keys, Date.now() / 1000);
  } catch (error) {
    if (!(error instanceof TicketError)) throw error;
    return ticketRefusal(error);
  }
  let readvice;
  try {
    readvice = readviceRequest(payload, config.graphs, config.graphHeaders);
  } catch (error) {
    if (!(error instanceof ReplyError)) throw error;
    throw new AppException(error.status, error.message);
  }
  const [status, advice] = await engine(readvice, config.engineTimeoutMs);
  if (status === 410 || advice.type === 'nothing-waiting') {
    return jsonReply(410, {
      type: 'nothing-waiting',
      message: 'Nothing is waiting for this decision any more - it was decided already, or the suspension expired.'
    });
  }
  if (status >= 400) return jsonReply(status, advice);
  return jsonReply(200, { payload: { g: payload.g, c: payload.c, t: payload.t, k: payload.k }, advice });
}

/**
 * POST /ask/reply (ask.reply): verify the ticket, take who decides from the entry's authentication function
 * (ask.reply.identity), forward the resume and return the engine's outcome. The request body arrives parsed by its
 * content type (the AsyncHttpRequest map); anything but a JSON map is refused.
 */
export async function askReply(_headers, requestBody) {
  const request = new AsyncHttpRequest(requestBody);
  const config = currentSettings();
  const body = request.body;
  if (!isMap(body)) throw new AppException(400, 'the reply must be a JSON map with ticket and decisions');
  const ticket = body.ticket;
  if (!isText(ticket) || !ticket) throw new AppException(400, 'ticket is required');
  let payload;
  try {
    payload = verifyTicket(ticket, config.keys, Date.now() / 1000);
  } catch (error) {
    if (!(error instanceof TicketError)) throw error;
    return ticketRefusal(error);
  }
  const decidedBy = body.decided_by;
  if (decidedBy !== undefined && decidedBy !== null && !isText(decidedBy)) {
    throw new AppException(400, 'decided_by must be text');
  }
  const at = isoUtc();
  const identity = identityOf(request);
  let resume;
  try {
    resume = buildResume(payload, body.decisions, identity.who, at, config.graphs, config.graphHeaders);
  } catch (error) {
    if (!(error instanceof ReplyError)) throw error;
    throw new AppException(error.status, error.message);
  }
  const [status, outcome] = await engine(resume, config.engineTimeoutMs);
  log.info(`reply for ${payload.g} turn ${payload.t} by ${identity.who} via ${identity.via} - the graph answered ${status} ${outcome.type}`);
  // the answer on the question record: the stamped decisions, who decided, when, and the engine's outcome, written
  // before the invoker is answered so a device's feed finds the row changed
  await record({ answer: {
    graph_id: payload.g, correlation_id: payload.c, turn: payload.t, ticket, decisions: resume.body.decisions,
    who: identity.who, via: identity.via, at, status, body: outcome
  } }, config);
  return jsonReply(status, outcome);
}

/**
 * The reply page and endpoint as REST automation entries (resources/rest.yaml, served with rest.automation: true):
 * GET /ask/config, GET /ask/{ticket}, GET /ask/{ticket}/wait and POST /ask/reply, each a private function of this
 * process, and the entries' authentication functions - the engines' way, in place of routes mounted by hand on the
 * host.
 */
export const REST_FUNCTIONS = [
  [CONFIG_ROUTE, askConfig], [PAGE_ROUTE, askPage], [WAIT_ROUTE, askWait], [REPLY_ROUTE, askReply],
  [IDENTITY_ROUTE, askIdentity], [REPLY_IDENTITY_ROUTE, askReplyIdentity]
];

/** Register the reply page's functions on a registry that lacks them (a platform of its own, in a test). */
export function registerRestFunctions(registry = defaultRegistry) {
  for (const [route, handler] of REST_FUNCTIONS) {
    if (!registry.exists(route)) registry.register(route, handler, { instances: INSTANCES, isPrivate: true });
  }
}

// --- boot -------------------------------------------------------------------------------------

/** Expire the waits the engine stopped waiting for, so the record never says open past the expiry even when nobody asks. */
async function sweep() {
  try {
    const expired = await questionStore().expire(isoUtc());
    if (expired.length > 0) log.info(`${AUDIT_ROUTE} expired ${expired.length} wait(s)`);
  } catch (error) {
    log.warn(`${AUDIT_ROUTE} could not expire the waits - ${failure(error)}`); // the store may be down; the next interval retries
  }
}

/**
 * Load the settings before the host listens, open the question record and register its recorder; a configuration the
 * extension cannot start with stops the application by name, a record store that does not answer is logged and the
 * writes fail by type until it does.
 */
export async function boot() {
  const config = configure();
  if (!config.enabled) {
    log.info(`person.ask is disabled - ${ENABLED} is false`);
    return;
  }
  if (config.channels.length === 0) log.warn(`No channel configured (${CHANNELS}) - the link is returned to the graph only`);
  if (Object.keys(config.graphs).length === 0) log.warn(`No graph configured (${GRAPHS}) - a reply cannot be forwarded`);
  theStore = config.audit === 'postgres' ? await postgresStore(config) : new MemoryQuestionStore();
  if (config.audit !== 'postgres') {
    log.warn(`The question record is in memory - a restart forgets every row and no other process reads it; set ${AUDIT}=postgres for a deployment`);
  }
  if (!defaultRegistry.exists(AUDIT_ROUTE)) {
    defaultRegistry.register(AUDIT_ROUTE, questionAudit, { instances: config.auditInstances, isPrivate: true });
    log.info(`Loaded PRIVATE ${AUDIT_ROUTE}, instances=${config.auditInstances} - question record ${theStore.name}`);
  }
  try {
    await theStore.open();
  } catch (error) {
    // an outage, not a deployment error: the writes fail by type until it answers
    log.warn(`The question record (${theStore.name}) is not answering at start - ${failure(error)}`);
  }
  if (!sweeper) {
    sweeper = setInterval(() => { sweep().catch(() => {}); }, config.auditSweepMs);
    sweeper.unref();
  }
  log.info(`person.ask ready - ${config.channels.length} channel(s) ${JSON.stringify(config.channels)}, ${Object.keys(config.graphs).length} graph(s), reply page ${maskUrl(config.replyUrl)}/ask/{ticket}, auth ${config.auth}, record ${theStore.name}`);
}

export async function shutdown() {
  if (sweeper) {
    clearInterval(sweeper);
    sweeper = null;
  }
  if (theStore) {
    await theStore.close();
    theStore = undefined;
  }
  postOffice = undefined;
}

export const sweeperRunning = () => sweeper !== null;

/** inspect <ticket>: print a ticket's payload, or why it is refused, under the current configuration - a check, never a resume. */
export function inspect(words) {
  if (words.length !== 1) {
    console.error('usage: node ask-person.mjs inspect <ticket>');
    return 1;
  }
  let config;
  try {
    config = configure();
  } catch (error) {
    console.error(`configuration: ${error.message}`);
    return 1;
  }
  try {
    const payload = verifyTicket(words[0], config.keys, Date.now() / 1000);
    console.log(JSON.stringify({ ...payload, expires_at: isoUtc(new Date(payload.e * 1000)) }, null, 2));
    return 0;
  } catch (error) {
    if (!(error instanceof TicketError)) throw error;
    console.log(`${error.status} ${error.message}`);
    return 1;
  }
}

export function attach(target = platform) {
  target.onStartup(boot);
  target.onCleanup(shutdown);
  // the reply page and endpoint are rest.yaml entries served by this process's functions, not mounted routes
  registerRestFunctions(target.registry ?? defaultRegistry);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  // -Dkey=value arguments belong to the configuration, which reads them from process.argv itself
  const words = process.argv.slice(2).filter((a) => !a.startsWith('-D'));
  loadConfig(undefined, HERE);
  if (words[0] === 'inspect') {
    process.exitCode = inspect(words.slice(1));
  } else {
    attach();
    await platform.run();
  }
} else {
  // loaded by mercury-serve: the boot runs inside the serving loop, before the host listens
  attach();
}
