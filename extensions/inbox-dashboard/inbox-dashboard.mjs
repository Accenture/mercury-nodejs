/**
 * The Inbox dashboard - a gateway of the ask-a-person protocol (ADR-0043 in mercury-composable,
 * draft-design-specs/ask-a-person-protocol.md, sections 10 and 12) and the backend of the Inbox dashboard UI
 * (RFC-0024). It keeps the record of every question, answer and notification that an engine publishes, sends a
 * signed-in person's answer to a question's resume link, and keeps the comments on a question: the ones people write
 * here, which it publishes, and the ones of every other gateway. The Node.js twin of mercury-python's
 * extensions/inbox-dashboard.
 *
 * - Intake. The Kafka flow adapter of extensions/minimalist-kafka binds the question topic and the notify topic to
 *   inbox.intake, under this application's consumer group. The function checks a message by the protocol's rule for
 *   a consumer - accept it, ignore a type it does not know, refuse another version - writes it to the inbox and wakes
 *   the feed. Messages have no order and may repeat, so a message whose id is known changes nothing and an answer may
 *   arrive before its question.
 * - Comments. A comment is the protocol's fourth message type, which a gateway publishes to the notify topic. One
 *   that a person writes here is published to inbox.comment.topic first and kept then, under its message id; one
 *   that another gateway published arrives at the intake and is kept the same way, so a comment that comes back from
 *   the topic changes nothing. A comment that names whom it asks to follow up assigns its question: the latest such
 *   comment decides, by the comment's time, whichever arrives first.
 * - States. A question is open until a person submits an answer here (pending) or its answer message arrives
 *   (answered), whichever gateway collected the answer; it is expired once expires_at has passed while it was open. A
 *   reply that the engine does not accept returns the question to open.
 * - The token. A question's resume object - the request that answers it, with the token - stays in the row while the
 *   question is open or pending, because the dashboard needs it to answer. It leaves the row when the wait is over,
 *   and no call of the API returns it.
 * - The API is resources/rest.yaml under /api/inbox/: the configuration a page needs to sign in, a page of messages
 *   with filters and a text search, one message with its answer, its comments and its notifications, the stream of
 *   changes as Server-Sent Events, the answer, a comment with an optional request to another person to follow up, and
 *   the transcripts of a case.
 * - Who is at the page is resolved by one function, inbox.identity, on both paths: as the authentication function of
 *   the rest.yaml entries, and by every function of the API itself, since an engine that relays a call for the UI
 *   does not pass this file's rest.yaml. A field installation replaces the function to integrate its own identity
 *   provider. The sample is inbox.auth: none in development, oauth2 for an access token validated against the
 *   issuer's published keys.
 * - The store is PostgreSQL (inbox.store: postgres, schema/postgres.sql, the pg driver), in the database of the
 *   transcript audit tables, or memory for development and the tests.
 *
 * Run:  node dist/src/cli.js extensions/inbox-dashboard/inbox-dashboard.mjs -Dinbox.store=postgres
 *
 * The pure half - what the intake writes for a message, how a question's state moves, the request an answer sends,
 * the comment a person's text is published as, what the list is asked for and the page it returns - is held by
 * test/vectors/inbox-dashboard-vectors.json, byte for byte the file of the Python pack.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  AppException, appConfig, AsyncHttpRequest, defaultRegistry, EventEnvelope, EventStreamWriter, getLogger, isoUtc, loadConfig,
  maskUrl, platform, PostOffice
} from 'mercury-composable';

const log = getLogger('inbox-dashboard');
const HERE = dirname(fileURLToPath(import.meta.url));

// --- the contract -----------------------------------------------------------------------------

export const SPEC = 'ask-person/1';
export const QUESTION = 'question';
export const ANSWER = 'answer';
export const NOTIFICATION = 'notification';
// the fourth type: a gateway's, kept with its question and not as a row of the inbox
export const COMMENT = 'comment';
export const TYPES = [QUESTION, ANSWER, NOTIFICATION];
export const OPEN = 'open';
export const PENDING = 'pending';
export const ANSWERED = 'answered';
export const EXPIRED = 'expired';
export const STATES = [OPEN, PENDING, ANSWERED, EXPIRED];
// what this gateway states as answered_by.via, and the kind of everyone who answers through it
export const VIA = 'inbox-dashboard';
export const HUMAN = 'human';
// what a comment says of its writer when its by leaves a part out
export const UNKNOWN = 'unknown';
// the version of schema/postgres.sql that the statements below are written for
export const SCHEMA_VERSION = 2;

export const INTAKE_ROUTE = 'inbox.intake';
export const HEALTH_ROUTE = 'inbox.health';
export const IDENTITY_ROUTE = 'inbox.identity';
export const CONFIG_ROUTE = 'inbox.config';
export const MESSAGES_ROUTE = 'inbox.messages';
export const MESSAGE_ROUTE = 'inbox.message';
export const EVENTS_ROUTE = 'inbox.events';
export const ANSWER_ROUTE = 'inbox.answer';
export const COMMENT_ROUTE = 'inbox.comment';
export const TRANSCRIPTS_ROUTE = 'inbox.transcripts';
export const TRANSCRIPT_ROUTE = 'inbox.transcript';
export const EVENTS_PATH = '/api/inbox/events';
// the pack's Kafka extension publishes a comment, and answers when the broker has taken the record
export const PUBLISH_ROUTE = 'simple.kafka.notification';
export const PUBLISH_TIMEOUT_MS = 10_000;

// what the identity function answers with, and the header a page names its user by in development
export const SESSION_WHO = 'who';
export const SESSION_VIA = 'via';
export const USER_HEADER = 'x-inbox-user';
export const ANONYMOUS = 'anonymous';
export const INSTANCES = 10;
// a device's stream is quiet for as long as nothing changes: its idle allowance (the head's x-ttl) is a day, after
// which the device reconnects from its cursor
export const STREAM_IDLE_SECONDS = 86_400;
export const READY_EVENT = 'ready';
export const AUTH_MODES = ['none', 'oauth2'];
export const JWT_ALGORITHMS = ['RS256', 'RS384', 'RS512', 'ES256', 'ES384', 'ES512', 'PS256', 'PS384', 'PS512'];
export const LIST_LIMIT = 100;
export const LIST_LIMIT_MAX = 1000;
export const TRANSCRIPTS_LIMIT = 50;
export const TRANSCRIPTS_LIMIT_MAX = 200;
// what one question shows of its comments and of the notifications that follow it
export const DETAIL_LIMIT = 1000;
// a message's id, a question's id and a conversation: 32 hexadecimal characters
const MESSAGE_ID = /^[0-9a-f]{32}$/;
// a cursor of the change sequence is ASCII digits from start to end - Number() alone also takes a sign, spaces, a
// fraction, an exponent and a radix prefix - no more of them than the largest number the record's BIGINT columns hold
// has, and no larger than it
const RECORD_NUMBER = /^\d{1,19}$/;
const RECORD_MAX = 9223372036854775807n;
// the largest turn the inbox holds: its turn column is a 32-bit INTEGER (schema/postgres.sql)
const MAX_TURN = 2147483647;
// the highest port a connection can name
const MAX_PORT = 65535;
// the methods of a resume link that carry a body
export const RESUME_METHODS = ['POST', 'PUT', 'PATCH'];
// the longest comment, name and search text, in characters
export const COMMENT_MAX = 10_000;
export const NAME_MAX = 200;
// every write of the inbox takes this advisory lock for its transaction, so the change sequence is in the order of
// the commits: "inbox" in ASCII, the same number in both packs
export const WRITE_LOCK = 0x696E626F78;
const APPLICATION_JSON = 'application/json';

// configuration keys: each holds a value, and none lies under another that holds one
export const STORE = 'inbox.store';
export const POSTGRES_PREFIX = 'inbox.postgres.';
export const POLL = 'inbox.poll';
export const SWEEP = 'inbox.sweep';
export const PENDING_TIMEOUT = 'inbox.pending.timeout';
export const AUTH = 'inbox.auth';
export const OAUTH2_ISSUER = 'inbox.oauth2.issuer';
export const OAUTH2_AUDIENCE = 'inbox.oauth2.audience';
export const OAUTH2_JWKS_URL = 'inbox.oauth2.jwks-url';
export const OAUTH2_CLIENT_ID = 'inbox.oauth2.client-id';
export const OAUTH2_SCOPES = 'inbox.oauth2.scopes';
export const REPLY_TIMEOUT = 'inbox.reply.timeout';
export const COMMENT_TOPIC = 'inbox.comment.topic';
export const DEFAULT_COMMENT_TOPIC = 'notify-person';
export const TITLE = 'inbox.title';
export const ADAPTER = 'yaml.kafka.flow.adapter';
// the host's key of the keep-alive interval of a Server-Sent Events reply, which is also how often a quiet stream of
// this application looks for its device, and what the host says of a value it refuses
const KEEP_ALIVE = 'event.stream.keep.alive';
const KEEP_ALIVE_RULE = `${KEEP_ALIVE} must be a duration such as 30s, 2m or 500ms (seconds, ms, s, m, h, d), or 0 for none`;

export const MISSING_POSTGRES = 'inbox.store is postgres but the pg driver is not installed - npm install pg';
export const MISSING_JOSE = 'inbox.auth is oauth2 but jose is not installed - npm install jose';
export const MISSING_KAFKA = `${ADAPTER} names an adapter file but minimalist-kafka.mjs is neither next to this application `
  + 'nor in extensions/minimalist-kafka beside its folder';
// what a caller is told when the store cannot be read or written: a 503 by type, never the store's own message
const INBOX_UNAVAILABLE = 'the inbox is not available';
const NOT_PUBLISHED = 'the comment could not be published';
const TRANSCRIPTS_UNAVAILABLE = 'the transcript audit store is not available';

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
// round, and the twins would read two different numbers
const WHOLE = new RegExp(String.raw`^${SPACE}*(\d+)${SPACE}*$`);
const DURATION = new RegExp(String.raw`^${SPACE}*(\d+)(ms|s|m|h|d)?${SPACE}*$`);
const UNIT_MS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
// the longest delay a timer holds, in milliseconds (2**31 - 1, about 24.8 days): on a longer one a timer fires at once
// and AbortSignal.timeout aborts at once, so a setting that sets a timer takes no more - in both packs
const MAX_TIMER_MS = 2147483647;
// a time as both packs read one: a date, an upper-case T, a time to the minute or to the second - the second with a
// fraction of one to nine digits at most - and Z or an offset in hours and minutes
const ISO_TIME = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d)(?:\.(\d{1,9}))?)?(?:Z|([+-])(\d\d):(\d\d))$/;
// the instants both packs can write, in milliseconds: 0001-01-01T00:00:00.000Z and 9999-12-31T23:59:59.999Z
const MIN_TIME_MS = -62_135_596_800_000;
const MAX_TIME_MS = 253_402_300_799_999;
// the slashes a base URL ends with; the lookbehind starts a match only at a run's first slash, so the scan stays linear
const TRAILING_SLASHES = /(?<!\/)\/+$/;
// a whole number as a JSON text writes one
const JSON_INTEGER = /^-?\d+$/;
// the most of an engine's answer to a reply that is read: its outcome is a status and a short body
const REPLY_BODY_MAX = 1_048_576;

/** A configuration the application cannot start with - the boot fails by name. */
export class InboxError extends Error {}

/** A request that cannot be served: its status and message. */
export class ReplyError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** A JSON map: an object that is no list, no bytes and no instance of a class. */
function isMap(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

const isText = (value) => typeof value === 'string';
const missing = (value) => value === undefined || value === null;

/**
 * A value of a map under a name that came from outside - a header, a label: its own, never one that every object
 * inherits.
 */
const own = (map, name) => (isMap(map) && Object.hasOwn(map, name) ? map[name] : undefined);

/**
 * Put a value into a map under a name that comes from outside. Defined, never assigned: a name every object carries
 * (__proto__) is then a key like any other, as it is in the Python twin.
 */
function put(map, name, value) {
  Object.defineProperty(map, name, { value, writable: true, enumerable: true, configurable: true });
}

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
  if (missing(value) || value === '') return defaultValue;
  if (typeof value === 'boolean') return value;
  const lowered = isText(value) ? value.toLowerCase() : '';
  if (lowered !== 'true' && lowered !== 'false') return null;
  return lowered === 'true';
}

/**
 * A text without the white space around it - the 24 characters of the number rule, the same in both packs, where
 * trim() alone takes a few more. A blank text leaves nothing.
 */
export const trimmed = (value) => value.replace(AROUND, '');

/** True for a text that says something: a string with more than white space in it. */
export const said = (value) => isText(value) && trimmed(value) !== '';

/** How many characters a text has, as the Python twin counts them: a character beyond the basic plane is one. */
function characters(value) {
  let count = 0;
  for (const _character of value) count += 1; // NOSONAR - counting the iteration is the point: a string iterates by character
  return count;
}

/** The first characters of a text, as many as given, never half of one beyond the basic plane. */
function firstCharacters(value, most) {
  if (value.length <= most) return value;
  return Array.from(value).slice(0, most).join('');
}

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
 * The stamp of a time that a message or a request wrote - the text both packs write for an instant: UTC, to the
 * millisecond, the year in four digits - or null when it is no time. Two stamps compare as their instants do, which
 * is how the inbox orders and expires.
 */
export function stampOf(text) {
  const moment = isText(text) ? parseIso(text) : null;
  return moment === null ? null : isoUtc(moment);
}

// --- configuration ----------------------------------------------------------------------------

function text(config, key, defaultValue = '') {
  const value = config.get(key);
  return missing(value) ? defaultValue : trimmed(String(value));
}

/** A setting that sets a timer: a duration of more than nothing and of no more than a timer holds in both packs. */
function timeout(config, key, defaultValue) {
  const value = config.get(key);
  const ms = durationMs(missing(value) ? defaultValue : value);
  if (ms === null || ms <= 0 || ms > MAX_TIMER_MS) {
    throw new InboxError(`${key} must be a duration such as 10s or 2m (seconds, s, m, h, d) > 0`);
  }
  return ms;
}

/** A key named in milliseconds: a whole number > 0, and no more than a timer holds. */
function wholeMs(config, key, defaultValue) {
  const value = config.get(key);
  const number = wholeNumber(missing(value) ? defaultValue : value);
  if (number === null || number <= 0 || number > MAX_TIMER_MS) {
    throw new InboxError(`${key} must be a whole number of milliseconds > 0`);
  }
  return number;
}

/**
 * A switch, or an InboxError naming the key: a value that is neither true nor false stops the boot instead of
 * leaving the switch off.
 */
function switchOf(config, key, defaultValue) {
  const value = switchValue(config.get(key), defaultValue);
  if (value === null) throw new InboxError(`${key} must be true or false`);
  return value;
}

/**
 * The host's keep-alive interval sets a timer of this application too - a quiet stream looks for its device that
 * often: one longer than a timer holds stops the boot. A value that is no duration is the host's to refuse.
 */
function checkKeepAlive(config) {
  const ms = durationMs(config.get(KEEP_ALIVE) ?? '30s');
  if (ms !== null && ms > MAX_TIMER_MS) throw new InboxError(KEEP_ALIVE_RULE);
}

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
 * What the oauth2 mode needs before the boot goes on: the issuer or its JWKS URL, neither with a user id or a
 * password in it - an InboxError naming the key and never the URL. A page that cannot sign a person in is warned of,
 * not refused. That jose is installed is the boot's to check, since an import is asynchronous here.
 */
function checkOauth2(issuer, jwksUrl, clientId) {
  if (!issuer && !jwksUrl) throw new InboxError(`${AUTH} is oauth2 - set ${OAUTH2_ISSUER} or ${OAUTH2_JWKS_URL}`);
  for (const [key, url] of [[OAUTH2_ISSUER, issuer], [OAUTH2_JWKS_URL, jwksUrl]]) {
    if (url && !url.startsWith('http://') && !url.startsWith('https://')) throw new InboxError(`${key} must be an http or https URL`);
    if (url && holdsUserInformation(url)) throw new InboxError(`${key} must not contain a user id or a password`);
  }
  if (!issuer || !clientId) {
    log.warn(`${AUTH} is oauth2 without ${OAUTH2_ISSUER} and ${OAUTH2_CLIENT_ID} - a page cannot sign a person in; a token obtained elsewhere still works`);
  }
}

/**
 * The connection of the inbox.postgres.* keys, by the names of the configuration - without the password, which no
 * setting that is shown holds.
 */
function connectionOf(config, timeoutMs) {
  const port = wholeNumber(config.get(`${POSTGRES_PREFIX}port`) ?? 5432);
  if (port === null || port < 1 || port > MAX_PORT) throw new InboxError(`${POSTGRES_PREFIX}port must be a port number`);
  return {
    host: text(config, `${POSTGRES_PREFIX}host`, '127.0.0.1'),
    port,
    database: text(config, `${POSTGRES_PREFIX}database`, 'mercury'),
    username: text(config, `${POSTGRES_PREFIX}username`) || null,
    ssl: switchOf(config, `${POSTGRES_PREFIX}ssl`, true),
    timeout_ms: timeoutMs
  };
}

/** The connection as the pg driver's pool takes it. */
function postgresOf(connection, password) {
  return {
    host: connection.host,
    port: connection.port,
    database: connection.database,
    user: connection.username ?? undefined,
    password,
    // the twin of libpq's sslmode=require (the transcript audit store's rule); sslmode=disable when false
    ssl: connection.ssl ? { rejectUnauthorized: false } : false,
    max: 4,
    connectionTimeoutMillis: connection.timeout_ms,
    query_timeout: connection.timeout_ms,
    // the server-side bound on a statement, as the transcript audit store sets it
    statement_timeout: connection.timeout_ms
  };
}

export function loadSettings(config) {
  const store = text(config, STORE, 'memory').toLowerCase();
  if (!['memory', 'postgres'].includes(store)) throw new InboxError(`${STORE} must be memory or postgres`);
  const auth = text(config, AUTH, 'none').toLowerCase();
  if (!AUTH_MODES.includes(auth)) throw new InboxError(`${AUTH} must be one of ${AUTH_MODES.join(', ')}`);
  const issuer = text(config, OAUTH2_ISSUER).replace(TRAILING_SLASHES, '');
  const jwksUrl = text(config, OAUTH2_JWKS_URL);
  const clientId = text(config, OAUTH2_CLIENT_ID);
  if (auth === 'oauth2') checkOauth2(issuer, jwksUrl, clientId);
  const timeoutMs = wholeMs(config, `${POSTGRES_PREFIX}timeout.ms`, 5000);
  // the connection as the configuration names it - what both packs read the same, and the shared vectors show - and
  // as this pack's driver takes it
  const connection = connectionOf(config, timeoutMs);
  const postgres = postgresOf(connection, text(config, `${POSTGRES_PREFIX}password`) || undefined);
  checkKeepAlive(config);
  return {
    store,
    connection,
    postgres,
    pollMs: timeout(config, POLL, '1s'),
    sweepMs: timeout(config, SWEEP, '15s'),
    pendingTimeoutMs: timeout(config, PENDING_TIMEOUT, '5m'),
    auth,
    oauth2Issuer: issuer,
    oauth2Audience: text(config, OAUTH2_AUDIENCE),
    oauth2JwksUrl: jwksUrl,
    oauth2ClientId: clientId,
    oauth2Scopes: text(config, OAUTH2_SCOPES, 'openid profile email'),
    replyTimeoutMs: timeout(config, REPLY_TIMEOUT, '10s'),
    // the notify topic that a comment written here is published to
    commentTopic: text(config, COMMENT_TOPIC) || DEFAULT_COMMENT_TOPIC,
    title: text(config, TITLE, 'Inbox')
  };
}

let settings;

export function configure(config) {
  settings = loadSettings(config ?? appConfig());
  return settings;
}

export function currentSettings() {
  return settings ?? configure();
}

// --- the rows ---------------------------------------------------------------------------------
//
// A row of the inbox is a message as it was received and, for a question, its state; a comment is a note on a
// question, of this dashboard or of another gateway: who wrote it, of which kind and through which gateway, its time
// as that gateway wrote it, whoever it asks to follow up when it names one, and the id of the message it travelled
// as - a comment that schema version 1 wrote has none, since it was never published. Both are plain maps under the
// names of the schema's columns, and a row is told from a comment by its type.

const isRow = (change) => Object.hasOwn(change, 'type');

/** A row from the fields the intake writes and its change sequence; what a message does not set is null. */
function newRow(seq, fields) {
  return {
    id: fields.id, seq, type: fields.type, question_id: fields.question_id ?? null, graph_id: fields.graph_id,
    correlation_id: fields.correlation_id, node: fields.node ?? null, turn: fields.turn ?? null, topic: fields.topic,
    summary: fields.summary ?? null, message: fields.message, sent_at: fields.sent_at, received_at: fields.received_at,
    state: fields.state ?? null, screening: fields.screening ?? null, expires_at: fields.expires_at ?? null,
    updated_at: fields.updated_at, assigned_to: fields.assigned_to ?? null, pending_by: fields.pending_by ?? null,
    pending_at: fields.pending_at ?? null, answered_by: fields.answered_by ?? null, answered_at: fields.answered_at ?? null
  };
}

/** A message without its resume link: what a row keeps once the wait is over, and what every call of the API shows. */
export function withoutResume(message) {
  const rest = { ...message };
  delete rest.resume;
  return rest;
}

/** The row as the API, the replay and the stream carry it: never with the resume link. */
export function publicRow(row) {
  return {
    id: row.id, seq: row.seq, type: row.type, question_id: row.question_id, graph_id: row.graph_id,
    correlation_id: row.correlation_id, node: row.node, turn: row.turn, topic: row.topic, summary: row.summary,
    message: withoutResume(row.message), sent_at: row.sent_at, received_at: row.received_at, state: row.state,
    screening: row.screening, expires_at: row.expires_at, assigned_to: row.assigned_to, pending_by: row.pending_by,
    pending_at: row.pending_at, answered_by: row.answered_by, answered_at: row.answered_at, updated_at: row.updated_at
  };
}

export function publicComment(comment) {
  return {
    id: comment.id, seq: comment.seq, question_id: comment.question_id, author: comment.author, text: comment.text,
    refer_to: comment.refer_to, created_at: comment.created_at, message_id: comment.message_id ?? null,
    kind: comment.kind ?? null, via: comment.via ?? null, received_at: comment.received_at ?? null
  };
}

/** One message with what belongs to it: a question's answer, comments and notifications. */
export function publicDetail(detail) {
  return {
    message: publicRow(detail.message),
    answer: detail.answer === null ? null : publicRow(detail.answer),
    comments: detail.comments.map(publicComment),
    notifications: detail.notifications.map(publicRow)
  };
}

const publicChange = (change) => (isRow(change) ? publicRow(change) : publicComment(change));

// --- the pure half: a message, a question's state, a reply, a query ----------------------------

const COMMON = ['id', 'time', 'graph_id', 'correlation_id'];
const NEEDS = new Map([
  [QUESTION, ['description', 'summary', 'items', 'screening', 'expires_at', 'resume']],
  [ANSWER, ['question_id', 'answers', 'answered_by']],
  [NOTIFICATION, ['summary']],
  [COMMENT, ['question_id', 'text', 'by']]
]);

/**
 * What a consumer of the two topics does with a message (the protocol's section 9.1, the consume cases of the
 * engines' vector file): accept a message of a type it knows, ignore one whose type it does not know, refuse - with
 * the reason - another version and a message without a field that its type needs. The verdict and the reason.
 */
export function checkMessage(message) {
  if (!isMap(message)) return ['refuse', 'the message is not a JSON object'];
  const spec = message.spec;
  if (!said(spec)) return ['refuse', 'the message names no spec'];
  if (spec !== SPEC) return ['refuse', `${spec} is not a version this consumer reads`];
  const kind = message.type;
  if (!isText(kind) || !NEEDS.has(kind)) return ['ignore', null];
  const article = kind === ANSWER ? 'an' : 'a';
  for (const field of [...COMMON, ...NEEDS.get(kind)]) {
    if (missing(own(message, field))) return ['refuse', `${article} ${kind} needs ${field}`];
  }
  return ['accept', null];
}

const bad = (reason) => new AppException(400, reason);

function turnOf(message) {
  const given = message.turn;
  if (missing(given)) return null;
  const turn = wholeNumber(given);
  if (turn === null || turn > MAX_TURN) throw bad('turn must be a whole number >= 0');
  return turn;
}

const isHttpUrl = (value) => isText(value) && (value.startsWith('http://') || value.startsWith('https://'));

/**
 * A question's resume link as this gateway can send it: a method that carries a body, an http or https URL, and
 * headers that are text.
 */
function checkResume(resume) {
  if (!isMap(resume)) throw bad('resume must be a map with a method, a url and headers');
  const method = resume.method;
  if (!isText(method) || !RESUME_METHODS.includes(method.toUpperCase())) throw bad('resume.method must be POST, PUT or PATCH');
  if (!isHttpUrl(resume.url)) throw bad('resume.url must be an http or https URL');
  const headers = resume.headers;
  if (!isMap(headers) || !Object.values(headers).every(isText)) throw bad('resume.headers must be a map of text');
}

function checkQuestion(message) {
  for (const name of ['description', 'summary', 'screening']) {
    if (!said(message[name])) throw bad(`${name} must be a text that is not blank`);
  }
  const items = message.items;
  if (!Array.isArray(items) || items.length === 0) throw bad('items must be a list with at least one item');
  if (!items.every((item) => isMap(item) && said(item.id))) throw bad('each item needs an id');
  if (stampOf(message.expires_at) === null) throw bad('expires_at must be an ISO-8601 time');
  checkResume(message.resume);
}

const isMessageId = (value) => isText(value) && MESSAGE_ID.test(value);

function checkAnswer(message) {
  if (!isMessageId(message.question_id)) throw bad('question_id must be 32 hexadecimal characters');
  if (!Array.isArray(message.answers)) throw bad('answers must be a list');
  if (!isMap(message.answered_by)) throw bad('answered_by must be a map');
}

function checkNotification(message) {
  if (!said(message.summary)) throw bad('summary must be a text that is not blank');
  if (!missing(message.question_id) && !isMessageId(message.question_id)) throw bad('question_id must be 32 hexadecimal characters');
}

/** The question a message of a kind belongs to, after the kind's own check: a question's own id. */
function questionOf(message, kind) {
  if (kind === QUESTION) {
    checkQuestion(message);
    return message.id;
  }
  if (kind === ANSWER) {
    checkAnswer(message);
    return message.question_id;
  }
  checkNotification(message);
  return message.question_id ?? null;
}

/**
 * What every message the inbox keeps is known by: its id, and its time as a stamp, which is returned - or an
 * AppException(400). Its graph and its case are texts that say something.
 */
function identityOf(message) {
  if (!isMessageId(message.id)) throw bad('id must be 32 hexadecimal characters');
  const sentAt = stampOf(message.time);
  if (sentAt === null) throw bad('time must be an ISO-8601 time');
  for (const name of ['graph_id', 'correlation_id']) {
    if (!said(message[name])) throw bad(`${name} must be a text that is not blank`);
  }
  return sentAt;
}

/**
 * A part of a comment's by - who, of which kind, through which gateway - without the white space around it, or
 * unknown when the comment leaves it out.
 */
const partOf = (by, name) => (said(own(by, name)) ? trimmed(by[name]) : UNKNOWN);

/**
 * The comment an accepted comment message is written as - every field of a comment but its number and its change
 * sequence - or an AppException(400) naming what the inbox cannot keep. The text is kept as written; a name is kept
 * without the white space around it.
 */
export function commentFields(message, now) {
  const sentAt = identityOf(message);
  if (!isMessageId(message.question_id)) throw bad('question_id must be 32 hexadecimal characters');
  if (!said(message.text)) throw bad('text must be a text that is not blank');
  const by = message.by;
  if (!isMap(by)) throw bad('by must be a map');
  const referTo = message.refer_to;
  if (!missing(referTo) && !said(referTo)) throw bad('refer_to must be a text that is not blank');
  return {
    question_id: message.question_id, author: partOf(by, 'id'), text: message.text,
    refer_to: missing(referTo) ? null : trimmed(referTo), created_at: sentAt, message_id: message.id,
    kind: partOf(by, 'kind'), via: partOf(by, 'via'), received_at: now
  };
}

/**
 * The comment a person's text is published as: the protocol's comment message for the question, by that person
 * through this gateway, with whoever it asks to follow up when it names one.
 */
export function commentMessage(question, written, referTo, who, messageId, now) {
  const message = {
    spec: SPEC, type: COMMENT, id: messageId, time: now, graph_id: question.graph_id,
    correlation_id: question.correlation_id, question_id: question.id, text: written,
    by: { kind: HUMAN, id: who, via: VIA }
  };
  if (referTo !== null) message.refer_to = referTo;
  return message;
}

/**
 * The row an accepted message is written as - every field of a row but its change sequence - or an
 * AppException(400) naming what the inbox cannot keep. A question starts open; what its state is when it is written
 * is the store's to settle.
 */
export function rowFields(message, topic, now) {
  const sentAt = identityOf(message);
  const node = message.node ?? null;
  if (node !== null && !isText(node)) throw bad('node must be text');
  const turn = turnOf(message);
  const kind = String(message.type);
  const questionId = questionOf(message, kind);
  const asked = kind === QUESTION;
  return {
    id: message.id, type: kind, question_id: questionId, graph_id: message.graph_id, correlation_id: message.correlation_id,
    node, turn, topic, summary: kind === ANSWER ? null : String(message.summary), message: { ...message }, sent_at: sentAt,
    received_at: now, state: asked ? OPEN : null, screening: asked ? String(message.screening) : null,
    expires_at: asked ? stampOf(message.expires_at) : null, updated_at: now
  };
}

/**
 * True when a question's expiry has passed: the engine accepts a reply up to the instant of the expiry and refuses
 * one a millisecond later.
 */
export const expired = (expiresAt, now) => !missing(expiresAt) && expiresAt < now;

/**
 * A question's row as it is first written. Its answer - who answered and when, as the answer message says - may have
 * arrived before it, and then the question is answered at once; and it may arrive past its expiry. In both cases the
 * wait is over and the resume link is not kept. A comment may have arrived before it too: the question is assigned
 * to whoever the latest comment that asks for a follow-up names.
 */
export function settleQuestion(fields, answer, now, assignedTo = null) {
  if (answer !== null) {
    const [answeredBy, answeredAt] = answer;
    return {
      ...fields, state: ANSWERED, message: withoutResume(fields.message),
      answered_by: isMap(answeredBy) ? { ...answeredBy } : null, answered_at: answeredAt, assigned_to: assignedTo
    };
  }
  if (expired(fields.expires_at, now)) {
    return { ...fields, state: EXPIRED, message: withoutResume(fields.message), assigned_to: assignedTo };
  }
  return { ...fields, assigned_to: assignedTo };
}

/**
 * The request that answers a question: the method, the URL and the headers of its resume link as given, the JSON
 * content type in place of any the link names, and the answers with who answered through this gateway. A
 * ReplyError(409) when the row no longer holds the link.
 */
export function replyRequest(message, answers, who) {
  const resume = message.resume;
  if (!isMap(resume)) throw new ReplyError(409, 'the question holds no resume link');
  // the reply's content type is its own: a link that names one, in any letter case, loses it
  const headers = {};
  for (const [name, value] of Object.entries(resume.headers)) {
    if (name.toLowerCase() !== 'content-type') put(headers, name, String(value));
  }
  put(headers, 'content-type', APPLICATION_JSON);
  const body = { answers: answers.map((answer) => ({ ...answer })), answered_by: { kind: HUMAN, id: who, via: VIA } };
  return { method: String(resume.method).toUpperCase(), url: String(resume.url), headers, body };
}

/**
 * The answers of POST .../answer: a list with an entry for each item. Whether each entry fits its item is the
 * engine's to say, in its own words - the reply carries them there.
 */
export function answersOf(body) {
  const answers = isMap(body) ? body.answers : undefined;
  if (!Array.isArray(answers) || answers.length === 0 || !answers.every(isMap)) {
    throw bad('answers must be a list with one entry for each item');
  }
  return answers.map((answer) => ({ ...answer }));
}

/** The text of POST .../comments and the person it asks to follow up, if it names one. */
export function commentOf(body) {
  if (!isMap(body)) throw bad('a comment is a JSON map with a text');
  const written = body.text;
  if (!said(written)) throw bad('text is required');
  if (characters(written) > COMMENT_MAX) throw bad(`text must be at most ${COMMENT_MAX} characters`);
  const referTo = body.refer_to;
  if (missing(referTo)) return [written, null];
  if (!said(referTo)) throw bad('refer_to must name a person');
  const name = trimmed(referTo);
  if (characters(name) > NAME_MAX) throw bad(`refer_to must be at most ${NAME_MAX} characters`);
  return [written, name];
}

/**
 * A number of the record held exactly, from the digits a request or the database gives (a BIGINT column arrives as
 * text): a number, or a BigInt past the whole numbers a number holds exactly - so a change is found, ordered and shown
 * by the sequence it has, never by the nearest one a number can hold.
 */
function exact(value) {
  const big = BigInt(value);
  return big > Number.MAX_SAFE_INTEGER || big < Number.MIN_SAFE_INTEGER ? big : Number(big);
}

/** Changes by their sequence, oldest first - compared, never subtracted: a sequence may be a BigInt. */
function bySeq(a, b) {
  if (a.seq < b.seq) return -1;
  return a.seq > b.seq ? 1 : 0;
}

/** Messages by their time and then their id, oldest first. */
function bySent(a, b) {
  if (a.sent_at !== b.sent_at) return a.sent_at < b.sent_at ? -1 : 1;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

/**
 * Comments by their time, then their message id - a comment of schema version 1 has none and comes first - then
 * their number, oldest first.
 */
function byWritten(a, b) {
  if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
  const [left, right] = [a.message_id ?? '', b.message_id ?? ''];
  if (left !== right) return left < right ? -1 : 1;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

/** The newest sequence among changes, or the one given when none is newer - compared, as a sequence may be a BigInt. */
function newestSeq(changes, start) {
  let newest = start;
  for (const change of changes) {
    if (change.seq > newest) newest = change.seq;
  }
  return newest;
}

/**
 * JSON as a client reads it, with a BigInt written as the number it is - every digit, where JSON.stringify alone
 * refuses one.
 */
export const toJson = (value) => JSON.stringify(value, (_key, item) => (typeof item === 'bigint' ? JSON.rawJSON(String(item)) : item));

/** JSON as it was written: a whole number that a double does not hold is kept with every digit. */
const fromJson = (written) => JSON.parse(written, (_key, value, context) => (
  typeof value === 'number' && !Number.isSafeInteger(value) && JSON_INTEGER.test(context?.source ?? '') ? BigInt(context.source) : value));

/**
 * A cursor of the change sequence as a request names it: one to nineteen ASCII digits, and no more than the record's
 * BIGINT columns hold - or null. A number, or a BigInt past the whole numbers a number holds exactly, so the value
 * read is the value named.
 */
function recordNumber(written) {
  if (!isText(written) || !RECORD_NUMBER.test(written)) return null;
  const value = BigInt(written);
  return value > RECORD_MAX ? null : exact(value);
}

/**
 * Where a device's stream starts: the cursor its Last-Event-ID carries, else its since - or an AppException(400).
 * Null for a device that names neither: its stream starts at the present, since the inbox is a record that keeps
 * growing and the list is what reads it.
 */
export function streamCursor(lastEventId, since) {
  const written = lastEventId || since;
  if (!written) return null;
  const value = recordNumber(written);
  if (value === null) throw bad('Last-Event-ID must be a whole number');
  return value;
}

/**
 * The size of a page as a query names it: the default when it names none, else a whole number held between 1 and the
 * most a page takes - or null when the text spells none.
 */
export function pageSize(written, defaultValue, most) {
  if (missing(written) || written === '') return defaultValue;
  const number = wholeNumber(written);
  return number === null ? null : Math.min(most, Math.max(1, number));
}

/** The message a path names - or an AppException(400). */
export function messageIdOf(written) {
  if (!isMessageId(written)) throw bad('a message id is 32 hexadecimal characters');
  return written;
}

function oneOf(query, name, values) {
  const value = own(query, name);
  if (missing(value) || value === '') return null;
  if (!values.includes(value)) throw bad(`${name} must be one of ${values.join(', ')}`);
  return value;
}

function shortOf(query, name) {
  const value = trimmed(own(query, name) || '');
  if (characters(value) > NAME_MAX) throw bad(`${name} must be at most ${NAME_MAX} characters`);
  return value || null;
}

/**
 * The cursor of an older page: the time of the last message shown and, to tell messages of one millisecond apart,
 * its id after a comma.
 */
function beforeOf(written) {
  const comma = written.indexOf(',');
  const stamp = stampOf(comma < 0 ? written : written.slice(0, comma));
  const id = comma < 0 ? null : written.slice(comma + 1);
  if (stamp === null || (id !== null && !MESSAGE_ID.test(id))) {
    throw bad('before must be an ISO-8601 time, or such a time, a comma and a message id');
  }
  return [stamp, id];
}

/**
 * What GET /api/inbox/messages asks for, from its parameters as the request wrote them - or an AppException(400).
 * since is the replay of every change after a cursor and takes no filter; without it the call is a page, newest
 * first, of the messages that pass the filters, older than before when it is given.
 */
export function messagesQuery(query) {
  const limit = pageSize(own(query, 'limit'), LIST_LIMIT, LIST_LIMIT_MAX);
  if (limit === null) throw bad('limit must be a whole number');
  const state = oneOf(query, 'state', STATES);
  const kind = oneOf(query, 'type', TYPES);
  const assignedTo = shortOf(query, 'assigned_to');
  const search = shortOf(query, 'q');
  const asked = { since: null, before_time: null, before_id: null, limit, state: null, type: null, assigned_to: null, q: null };
  if (Object.hasOwn(query, 'since')) {
    if (Object.hasOwn(query, 'before')) throw bad('give since or before, not both');
    if (state || kind || assignedTo || search) throw bad('since replays every change and takes no filter');
    const cursor = recordNumber(query.since || '0');
    if (cursor === null) throw bad('since must be a whole number');
    return { ...asked, since: cursor };
  }
  const [beforeTime, beforeId] = own(query, 'before') ? beforeOf(query.before) : [null, null];
  return { ...asked, before_time: beforeTime, before_id: beforeId, state, type: kind, assigned_to: assignedTo, q: search };
}

/**
 * The text search of the list: the text, in any letter case, in the summary, the description, the graph or the
 * correlation id.
 */
export function matches(row, search) {
  if (!search) return true;
  const wanted = search.toLowerCase();
  const description = row.message.description;
  return [row.summary, isText(description) ? description : null, row.graph_id, row.correlation_id]
    .some((held) => Boolean(held) && held.toLowerCase().includes(wanted));
}

/** Whether a row is older than the cursor of a page: before its time, or of its time and before its id. */
function olderThan(row, query) {
  if (query.before_time === null || row.sent_at < query.before_time) return true;
  return query.before_id !== null && row.sent_at === query.before_time && row.id < query.before_id;
}

/**
 * The rows of a page: those that pass the filters and are older than the cursor, by the message's time and then its
 * id, newest first, as many as the page takes.
 */
export function pageRows(rows, query) {
  const passes = (row) => (query.state === null || row.state === query.state)
    && (query.type === null || row.type === query.type)
    && (query.assigned_to === null || row.assigned_to === query.assigned_to)
    && olderThan(row, query)
    && matches(row, query.q);
  return rows.filter(passes).sort((a, b) => bySent(b, a)).slice(0, query.limit);
}

/**
 * A page as the API returns it: the messages, the cursor of the older page - the time and the id of the last message
 * shown - and whether there may be more.
 */
export function pageOf(rows, limit) {
  const last = rows.at(-1);
  return { messages: rows.map(publicRow), next: last === undefined ? null : `${last.sent_at},${last.id}`, more: rows.length >= limit };
}

/**
 * Rows and comments as one run of changes after a cursor, oldest change first, as many as a page takes. A store
 * returns up to a page of each kind as of one instant, so the run holds every change up to its last one, and a
 * reader that continues from there misses none.
 */
export function changesAfter(rows, comments, since, limit) {
  return [...rows, ...comments].filter((change) => change.seq > since).sort(bySeq).slice(0, limit);
}

/**
 * The replay's page: the rows and the comments whose sequence passed the cursor, oldest change first, as many as the
 * page takes, and the cursor to continue from.
 */
export function replayOf(rows, comments, since, limit) {
  const changes = changesAfter(rows, comments, since, limit);
  return {
    messages: changes.filter(isRow).map(publicRow),
    comments: changes.filter((change) => !isRow(change)).map(publicComment),
    next: newestSeq(changes, since),
    more: changes.length >= limit
  };
}

// --- the stores -------------------------------------------------------------------------------
//
// The contract below is what a field implements on another database; PostgreSQL is the reference and the memory
// store carries the same semantics for development and the tests. Every write moves the change sequence, and a
// change's sequence is greater than every sequence a reader has seen: the feed and a device's replay read by it.
//
//   open(), close()
//   intake(fields, now)       write an accepted message and return the rows it changed: none for a message whose id
//                             the inbox holds; the row, and for an answer its question's row when that row changes. A
//                             question is written by settleQuestion, assigned to whoever the latest comment that
//                             asks for a follow-up names. A question's answer is the earliest answer message that
//                             names it, by the message's time and then its id, whichever arrives first
//   pending(id, who, now)     mark an open question that has not expired as pending, by the person who submitted;
//                             null when the question is not open any more
//   reopen(id, now)           return a pending question to open; null when it is not pending
//   sweep(now, pendingBefore) return to open every question that has been pending since before the instant, then
//                             mark every open question whose expiry has passed as expired, without its resume link
//   comment(fields, now)      write a comment - one written here or one read from the notify topic - under its
//                             message id: a comment whose message id the inbox holds changes nothing. Its question
//                             may not have arrived. A question that is there is assigned to whoever the latest
//                             comment that asks for a follow-up names - by the comment's time, then its message id -
//                             when that is not who it is assigned to. Answers with { comment, question, changes }:
//                             the comment as the inbox holds it, its question's row as it stands - null while the
//                             question has not arrived - and what the write changed, in order
//   get(id), detail(id), page(query)
//   since(seq, limit)         the rows and the comments whose sequence passed the cursor, each oldest change first,
//                             both as of one instant: a change of one kind is never told before an earlier change of
//                             the other
//   latest()                  the newest change sequence (0 when the inbox is empty): where the feed starts
//   counts()
//   conversations(before, limit, correlationId, graphId)
//                             the transcript audit store's conversation rows, newest first
//   conversation(key)         one conversation row with its turns in order, or null

const whoAnswered = (answer) => (isMap(answer.message.answered_by) ? { ...answer.message.answered_by } : null);

/** A question's row once its answer message is there. */
function answeredRow(question, answer, seq, now) {
  return {
    ...question, seq, state: ANSWERED, message: withoutResume(question.message), answered_by: whoAnswered(answer),
    answered_at: answer.sent_at, updated_at: now
  };
}

/** True when a question's row already says what its answer says. */
function answerStands(question, answer) {
  return question.state === ANSWERED && question.answered_at === answer.sent_at
    && isDeepStrictEqual(question.answered_by, whoAnswered(answer));
}

/**
 * The store's semantics in one process: for development - the inbox is empty again after a restart - and for the
 * tests. putConversation stands for what the LLM helper would have written to the transcript audit store.
 */
export class MemoryInboxStore {
  name = 'memory';

  constructor() {
    this.rows = new Map();
    this.comments = [];
    this.conversationRows = new Map();
    this.turnRows = new Map();
    this.seq = 0;
  }

  async open() {
    // nothing to open: the rows are held in this process
  }

  async close() {
    // nothing to close: no connection is held
  }

  bump() {
    this.seq += 1;
    return this.seq;
  }

  keep(row) {
    this.rows.set(row.id, row);
    return row;
  }

  /** The earliest answer that names a question, by the message's time and then its id; null when there is none. */
  answerOf(questionId) {
    let earliest = null;
    for (const row of this.rows.values()) {
      if (row.type === ANSWER && row.question_id === questionId && (earliest === null || bySent(row, earliest) < 0)) earliest = row;
    }
    return earliest;
  }

  /**
   * Whoever the latest comment that asks for a follow-up names: by the comment's time, then its message id, then the
   * order it was written in; null when no comment asks.
   */
  referred(questionId) {
    let latest = null;
    for (const comment of this.comments) {
      if (comment.question_id === questionId && comment.refer_to !== null && (latest === null || byWritten(comment, latest) > 0)) {
        latest = comment;
      }
    }
    return latest === null ? null : latest.refer_to;
  }

  putConversation(conversation, turns) {
    const key = String(conversation.conversation);
    this.conversationRows.set(key, { ...conversation });
    this.turnRows.set(key, turns.map((turn) => ({ ...turn })));
  }

  async intake(fields, now) {
    if (this.rows.has(fields.id)) return [];
    let written = { ...fields };
    if (fields.type === QUESTION) {
      const answer = this.answerOf(fields.id);
      const found = answer === null ? null : [answer.message.answered_by, answer.sent_at];
      written = settleQuestion(fields, found, now, this.referred(fields.id));
    }
    const row = this.keep(newRow(this.bump(), written));
    const changed = [row];
    const question = row.type === ANSWER ? this.rows.get(row.question_id ?? '') : undefined;
    if (question !== undefined && question.type === QUESTION) {
      const answer = this.answerOf(question.id) ?? row;
      if (!answerStands(question, answer)) changed.push(this.keep(answeredRow(question, answer, this.bump(), now)));
    }
    return changed;
  }

  async pending(questionId, who, now) {
    const row = this.rows.get(questionId);
    if (row === undefined || row.type !== QUESTION || row.state !== OPEN || expired(row.expires_at, now)) return null;
    return this.keep({ ...row, seq: this.bump(), state: PENDING, pending_by: who, pending_at: now, updated_at: now });
  }

  async reopen(questionId, now) {
    const row = this.rows.get(questionId);
    if (row === undefined || row.state !== PENDING) return null;
    return this.keep({ ...row, seq: this.bump(), state: OPEN, pending_by: null, pending_at: null, updated_at: now });
  }

  async sweep(now, pendingBefore) {
    const changed = [];
    // two passes, as the reference store's two statements; a change replaces the value under the key being
    // visited, and adds or removes none
    for (const row of this.rows.values()) {
      if (row.state === PENDING && row.pending_at !== null && row.pending_at < pendingBefore) {
        changed.push(this.keep({ ...row, seq: this.bump(), state: OPEN, pending_by: null, pending_at: null, updated_at: now }));
      }
    }
    for (const row of this.rows.values()) {
      if (row.type === QUESTION && row.state === OPEN && expired(row.expires_at, now)) {
        changed.push(this.keep({ ...row, seq: this.bump(), state: EXPIRED, message: withoutResume(row.message), updated_at: now }));
      }
    }
    return changed;
  }

  async comment(fields, now) {
    const found = this.rows.get(fields.question_id);
    let question = found !== undefined && found.type === QUESTION ? found : null;
    const held = this.comments.find((comment) => comment.message_id === fields.message_id);
    if (held !== undefined) return { comment: held, question, changes: [] };
    const comment = { id: this.comments.length + 1, seq: this.bump(), ...fields };
    this.comments.push(comment);
    const changes = [comment];
    const asked = this.referred(comment.question_id);
    if (question !== null && asked !== null && asked !== question.assigned_to) {
      question = this.keep({ ...question, seq: this.bump(), assigned_to: asked, updated_at: now });
      changes.push(question);
    }
    return { comment, question, changes };
  }

  async get(messageId) {
    return this.rows.get(messageId) ?? null;
  }

  async detail(messageId) {
    const row = this.rows.get(messageId);
    if (row === undefined) return null;
    if (row.type !== QUESTION) return { message: row, answer: null, comments: [], notifications: [] };
    const comments = this.comments.filter((comment) => comment.question_id === messageId).sort(byWritten);
    const notifications = [...this.rows.values()]
      .filter((other) => other.type === NOTIFICATION && other.question_id === messageId).sort(bySent);
    return {
      message: row, answer: this.answerOf(messageId), comments: comments.slice(0, DETAIL_LIMIT),
      notifications: notifications.slice(0, DETAIL_LIMIT)
    };
  }

  async page(query) {
    return pageRows([...this.rows.values()], query);
  }

  async since(seq, limit) {
    const rows = [...this.rows.values()].filter((row) => row.seq > seq).sort(bySeq);
    const comments = this.comments.filter((comment) => comment.seq > seq);
    return [rows.slice(0, limit), comments.slice(0, limit)];
  }

  async latest() {
    return this.seq;
  }

  async counts() {
    const result = {};
    for (const row of this.rows.values()) {
      const label = row.state ?? row.type;
      result[label] = (result[label] ?? 0) + 1;
    }
    return result;
  }

  async conversations(before, limit, correlationId, graphId) {
    const light = ({ system: _system, tools: _tools, ...rest }) => rest;
    const newestFirst = (a, b) => {
      const [left, right] = [String(a.started_at), String(b.started_at)];
      if (left === right) return 0;
      return left < right ? 1 : -1;
    };
    return [...this.conversationRows.values()]
      .filter((held) => (missing(before) || String(held.started_at) < before)
        && (missing(correlationId) || held.correlation_id === correlationId)
        && (missing(graphId) || held.graph_id === graphId))
      .sort(newestFirst)
      .slice(0, limit)
      .map(light);
  }

  async conversation(key) {
    const held = this.conversationRows.get(key);
    if (held === undefined) return null;
    return { conversation: { ...held }, turns: (this.turnRows.get(key) ?? []).map((turn) => ({ ...turn })) };
  }
}

// the statements the reference store runs, with pg's placeholders, numbered in the order of the Python twin's. JSON
// travels as compact text cast to jsonb and a stamp as text cast to timestamptz, so both packs run the same
// statements with the same values; a write is one transaction that begins with the lock, and the feed's read is one
// that begins with the snapshot.
export const COLUMNS = 'id, seq, type, question_id, graph_id, correlation_id, node, turn, topic, summary, message, '
  + 'sent_at, received_at, state, screening, expires_at, updated_at, assigned_to, pending_by, '
  + 'pending_at, answered_by, answered_at';
export const COMMENT_COLUMNS = 'id, seq, question_id, author, text, refer_to, created_at, message_id, kind, via, received_at';
// the newest version of the schema that was applied: the store opens on SCHEMA_VERSION or later
export const SQL_SCHEMA = 'SELECT COALESCE(max(version), 0) FROM inbox_schema';
export const SQL_BEGIN = 'BEGIN';
export const SQL_COMMIT = 'COMMIT';
export const SQL_ROLLBACK = 'ROLLBACK';
export const SQL_LOCK = 'SELECT pg_advisory_xact_lock($1)';
// one snapshot for the statements of a read: the rows and the comments after a cursor are read as of one instant
export const SQL_SNAPSHOT = 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY';
export const SQL_ANSWER_OF = "SELECT message -> 'answered_by', sent_at FROM inbox "
  + "WHERE type = 'answer' AND question_id = $1 ORDER BY sent_at, id LIMIT 1";
export const SQL_INSERT = 'INSERT INTO inbox (id, seq, type, question_id, graph_id, correlation_id, node, turn, topic, '
  + 'summary, message, sent_at, received_at, state, screening, expires_at, updated_at, '
  + 'answered_by, answered_at, assigned_to) '
  + "VALUES ($1, nextval('inbox_seq'), $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, "
  + '$11::timestamptz, $12::timestamptz, $13, $14, $15::timestamptz, $16::timestamptz, $17::jsonb, '
  + `$18::timestamptz, $19) ON CONFLICT (id) DO NOTHING RETURNING ${COLUMNS}`;
export const SQL_MARK_ANSWERED = "UPDATE inbox SET seq = nextval('inbox_seq'), state = 'answered', answered_by = $1::jsonb, "
  + "answered_at = $2::timestamptz, message = message - 'resume', updated_at = $3::timestamptz "
  + "WHERE id = $4 AND type = 'question' AND (state <> 'answered' "
  + 'OR answered_at IS DISTINCT FROM $5::timestamptz OR answered_by IS DISTINCT FROM $6::jsonb) '
  + `RETURNING ${COLUMNS}`;
export const SQL_PENDING = "UPDATE inbox SET seq = nextval('inbox_seq'), state = 'pending', pending_by = $1, "
  + 'pending_at = $2::timestamptz, updated_at = $3::timestamptz '
  + "WHERE id = $4 AND type = 'question' AND state = 'open' AND expires_at >= $5::timestamptz "
  + `RETURNING ${COLUMNS}`;
export const SQL_REOPEN = "UPDATE inbox SET seq = nextval('inbox_seq'), state = 'open', pending_by = NULL, "
  + "pending_at = NULL, updated_at = $1::timestamptz WHERE id = $2 AND state = 'pending' "
  + `RETURNING ${COLUMNS}`;
export const SQL_SWEEP_PENDING = "UPDATE inbox SET seq = nextval('inbox_seq'), state = 'open', pending_by = NULL, "
  + 'pending_at = NULL, updated_at = $1::timestamptz '
  + `WHERE state = 'pending' AND pending_at < $2::timestamptz RETURNING ${COLUMNS}`;
export const SQL_SWEEP_EXPIRED = "UPDATE inbox SET seq = nextval('inbox_seq'), state = 'expired', "
  + "message = message - 'resume', updated_at = $1::timestamptz "
  + "WHERE type = 'question' AND state = 'open' AND expires_at < $2::timestamptz "
  + `RETURNING ${COLUMNS}`;
export const SQL_QUESTION = `SELECT ${COLUMNS} FROM inbox WHERE id = $1 AND type = 'question'`;
// a comment is kept once, under its message id: the write looks for it first, inside the lock
export const SQL_COMMENT_HELD = `SELECT ${COMMENT_COLUMNS} FROM inbox_comment WHERE message_id = $1`;
export const SQL_COMMENT = 'INSERT INTO inbox_comment (seq, question_id, author, text, refer_to, created_at, message_id, '
  + 'kind, via, received_at) '
  + "VALUES (nextval('inbox_seq'), $1, $2, $3, $4, $5::timestamptz, $6, $7, $8, $9::timestamptz) "
  + `RETURNING ${COMMENT_COLUMNS}`;
// whoever the latest comment that asks for a follow-up names: by the comment's time, then its message id - a comment
// of schema version 1 has none and comes first - then its number
export const SQL_REFERRED = 'SELECT refer_to FROM inbox_comment WHERE question_id = $1 AND refer_to IS NOT NULL '
  + 'ORDER BY created_at DESC, message_id DESC NULLS LAST, id DESC LIMIT 1';
export const SQL_ASSIGN = "UPDATE inbox SET seq = nextval('inbox_seq'), assigned_to = $1, updated_at = $2::timestamptz "
  + `WHERE id = $3 AND type = 'question' RETURNING ${COLUMNS}`;
export const SQL_GET = `SELECT ${COLUMNS} FROM inbox WHERE id = $1`;
export const SQL_ANSWER_ROW = `SELECT ${COLUMNS} FROM inbox WHERE type = 'answer' AND question_id = $1 `
  + 'ORDER BY sent_at, id LIMIT 1';
export const SQL_COMMENTS = `SELECT ${COMMENT_COLUMNS} FROM inbox_comment WHERE question_id = $1 `
  + 'ORDER BY created_at, id LIMIT $2';
export const SQL_NOTIFICATIONS = `SELECT ${COLUMNS} FROM inbox WHERE type = 'notification' AND question_id = $1 `
  + 'ORDER BY sent_at, id LIMIT $2';
export const SQL_PAGE = `SELECT ${COLUMNS} FROM inbox `
  + 'WHERE ($1::text IS NULL OR state = $2::text) AND ($3::text IS NULL OR type = $4::text) '
  + 'AND ($5::text IS NULL OR assigned_to = $6::text) '
  + String.raw`AND ($7::text IS NULL OR lower(coalesce(summary, '')) LIKE $8::text ESCAPE '\' `
  + String.raw`OR lower(coalesce(message ->> 'description', '')) LIKE $9::text ESCAPE '\' `
  + String.raw`OR lower(graph_id) LIKE $10::text ESCAPE '\' `
  + String.raw`OR lower(correlation_id) LIKE $11::text ESCAPE '\') `
  + 'AND ($12::timestamptz IS NULL OR sent_at < $13::timestamptz '
  + 'OR ($14::text IS NOT NULL AND sent_at = $15::timestamptz AND id < $16::text)) '
  + 'ORDER BY sent_at DESC, id DESC LIMIT $17';
export const SQL_SINCE = `SELECT ${COLUMNS} FROM inbox WHERE seq > $1 ORDER BY seq LIMIT $2`;
export const SQL_COMMENTS_SINCE = `SELECT ${COMMENT_COLUMNS} FROM inbox_comment WHERE seq > $1 ORDER BY seq LIMIT $2`;
export const SQL_LATEST = 'SELECT GREATEST((SELECT COALESCE(max(seq), 0) FROM inbox), '
  + '(SELECT COALESCE(max(seq), 0) FROM inbox_comment))';
export const SQL_COUNTS = 'SELECT COALESCE(state, type) AS label, count(*) FROM inbox GROUP BY COALESCE(state, type)';
export const CONVERSATION_COLUMNS = 'conversation, correlation_id, graph_id, node, model, status, turns, started_at, updated_at, '
  + 'ended_at, expires_at, input_tokens, output_tokens, cache_creation_input_tokens, '
  + 'cache_read_input_tokens';
export const SQL_CONVERSATIONS = `SELECT ${CONVERSATION_COLUMNS} FROM transcript `
  + 'WHERE ($1::timestamptz IS NULL OR started_at < $2::timestamptz) '
  + 'AND ($3::text IS NULL OR correlation_id = $4::text) '
  + 'AND ($5::text IS NULL OR graph_id = $6::text) ORDER BY started_at DESC LIMIT $7';
export const SQL_CONVERSATION = `SELECT ${CONVERSATION_COLUMNS}, system, tools FROM transcript WHERE conversation = $1`;
export const TURN_COLUMNS = 'turn, trace_id, trace_path, correlation_id, started_at, ended_at, stop_reason, status, '
  + 'request_id, input_tokens, output_tokens, cache_creation_input_tokens, '
  + 'cache_read_input_tokens, request, response, calls';
export const SQL_TURNS = `SELECT ${TURN_COLUMNS} FROM transcript_turn WHERE conversation = $1 ORDER BY turn`;

const STAMPS = new Set(['started_at', 'updated_at', 'ended_at', 'expires_at']);
const COUNTERS = new Set(['turns', 'input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']);
const namesOf = (columns) => columns.split(',').map((name) => name.trim());

const compact = (value) => (missing(value) ? null : toJson(value));

/** A stamp as a row carries it: UTC with milliseconds, from the driver's Date or a text. */
function stamp(value) {
  if (missing(value)) return null;
  if (value instanceof Date) return isoUtc(value);
  return stampOf(String(value)) ?? String(value);
}

const json = (value) => (isText(value) ? fromJson(value) : (value ?? null));
const textOrNull = (value) => (missing(value) ? null : String(value));

/** The pattern of the text search: the text in lower case anywhere, with the characters that LIKE reads as its own escaped. */
export function likePattern(search) {
  const escaped = search.toLowerCase().replaceAll('\\', '\\\\').replaceAll('%', String.raw`\%`).replaceAll('_', String.raw`\_`);
  return `%${escaped}%`;
}

/** A row from a record of COLUMNS, as pg returns it by position (jsonb parsed, timestamptz as Dates, int8 as text). */
export function rowFromRecord(record) {
  const [id, seq, type, questionId, graphId, correlationId, node, turn, topic, summary, message, sentAt, receivedAt, state, screening,
    expiresAt, updatedAt, assignedTo, pendingBy, pendingAt, answeredBy, answeredAt] = record;
  return {
    id: String(id), seq: exact(seq), type: String(type), question_id: questionId ?? null, graph_id: String(graphId),
    correlation_id: String(correlationId), node: node ?? null, turn: missing(turn) ? null : Number(turn), topic: String(topic),
    summary: summary ?? null, message: json(message) ?? {}, sent_at: stamp(sentAt) ?? '', received_at: stamp(receivedAt) ?? '',
    state: state ?? null, screening: screening ?? null, expires_at: stamp(expiresAt), updated_at: stamp(updatedAt) ?? '',
    assigned_to: assignedTo ?? null, pending_by: pendingBy ?? null, pending_at: stamp(pendingAt), answered_by: json(answeredBy),
    answered_at: stamp(answeredAt)
  };
}

export function commentFromRecord(record) {
  const [id, seq, questionId, author, written, referTo, createdAt, messageId, kind, via, receivedAt] = record;
  return {
    id: exact(id), seq: exact(seq), question_id: String(questionId), author: String(author), text: String(written),
    refer_to: referTo ?? null, created_at: stamp(createdAt) ?? '', message_id: messageId ?? null, kind: kind ?? null,
    via: via ?? null, received_at: stamp(receivedAt)
  };
}

/** A conversation row of the transcript audit store (the snapshot columns when selected). */
export function conversationFromRecord(record) {
  const names = namesOf(CONVERSATION_COLUMNS);
  if (record.length > names.length) names.push('system', 'tools');
  const result = {};
  names.forEach((name, at) => {
    const value = record[at];
    if (STAMPS.has(name)) result[name] = stamp(value);
    else if (COUNTERS.has(name)) result[name] = Number(value ?? 0);
    else if (name === 'tools') result[name] = json(value);
    else result[name] = textOrNull(value);
  });
  return result;
}

/** A turn row of the transcript audit store: the facts, and the request and the response as the model exchanged them. */
export function turnFromRecord(record) {
  const result = {};
  namesOf(TURN_COLUMNS).forEach((name, at) => {
    const value = record[at];
    if (name === 'started_at' || name === 'ended_at') result[name] = stamp(value);
    else if (name === 'turn' || COUNTERS.has(name)) result[name] = Number(value ?? 0);
    else if (name === 'request' || name === 'response' || name === 'calls') result[name] = json(value);
    else result[name] = textOrNull(value);
  });
  return result;
}

/** The values of SQL_INSERT for a row's fields, in the statement's order. */
export function insertParameters(fields) {
  return [
    fields.id, fields.type, fields.question_id, fields.graph_id, fields.correlation_id, fields.node, fields.turn, fields.topic,
    fields.summary, compact(fields.message), fields.sent_at, fields.received_at, fields.state, fields.screening, fields.expires_at,
    fields.updated_at, compact(fields.answered_by), fields.answered_at ?? null, fields.assigned_to ?? null
  ];
}

/** The values of SQL_COMMENT for a comment's fields, in the statement's order. */
export function commentParameters(fields) {
  return [
    fields.question_id, fields.author, fields.text, fields.refer_to, fields.created_at, fields.message_id, fields.kind,
    fields.via, fields.received_at
  ];
}

/** The values of SQL_PAGE for a query, in the statement's order. */
export function pageParameters(query) {
  const pattern = query.q === null ? null : likePattern(query.q);
  return [
    query.state, query.state, query.type, query.type, query.assigned_to, query.assigned_to, pattern, pattern, pattern, pattern,
    pattern, query.before_time, query.before_time, query.before_id, query.before_time, query.before_id, query.limit
  ];
}

/** The records of a statement, each a list of values in the order of its columns. */
async function records(runner, sql, params = []) {
  const { rows } = await runner.query({ text: sql, values: params, rowMode: 'array' });
  return rows;
}

/**
 * The reference store: the pg driver's pool. It writes the inbox and its comments (schema/postgres.sql) and reads
 * the transcript audit tables beside them.
 */
export class PostgresInboxStore {
  name = 'postgres';

  constructor(pool) {
    this.pool = pool; // pg.Pool, or a recording fake in the tests
  }

  /**
   * A connection taken and returned: a database that does not answer stops the boot by name. The schema that was
   * applied is the version the statements are written for, or a later one: an earlier one stops the boot by name
   * too, since its first comment would fail on a column.
   */
  async open() {
    const client = await this.pool.connect();
    let found;
    try {
      found = await records(client, SQL_SCHEMA);
    } finally {
      client.release();
    }
    const version = Number(found[0]?.[0] ?? 0);
    if (version < SCHEMA_VERSION) {
      throw new InboxError(`the inbox's schema is version ${version} and this dashboard needs version ${SCHEMA_VERSION} - `
        + 'apply schema/postgres.sql, which is safe to repeat');
    }
  }

  async close() {
    await this.pool.end();
  }

  /**
   * One connection and one transaction: its first statement, the work, the commit. A failure rolls back, and a
   * connection that cannot roll back does not return to the pool.
   */
  async transaction(first, params, work) {
    const client = await this.pool.connect();
    let unusable;
    try {
      await client.query(SQL_BEGIN);
      await records(client, first, params);
      const result = await work(client);
      await client.query(SQL_COMMIT);
      return result;
    } catch (error) {
      try {
        await client.query(SQL_ROLLBACK);
      } catch (rollbackError) {
        unusable = rollbackError;
      }
      throw error;
    } finally {
      client.release(unusable);
    }
  }

  /** A write: the lock, then the statements, in one transaction. */
  write(work) {
    return this.transaction(SQL_LOCK, [WRITE_LOCK], work);
  }

  /** One statement as a write, and the rows it returns. */
  async writeRows(sql, params) {
    return this.write(async (client) => (await records(client, sql, params)).map(rowFromRecord));
  }

  async rowsOf(sql, params) {
    return (await records(this.pool, sql, params)).map(rowFromRecord);
  }

  async intake(fields, now) {
    return this.write(async (client) => {
      let written = { ...fields };
      if (fields.type === QUESTION) {
        const found = await records(client, SQL_ANSWER_OF, [fields.id]);
        const answer = found.length > 0 ? [json(found[0][0]), stamp(found[0][1]) ?? ''] : null;
        const asked = await records(client, SQL_REFERRED, [fields.id]);
        written = settleQuestion(fields, answer, now, asked.length > 0 ? asked[0][0] : null);
      }
      const inserted = await records(client, SQL_INSERT, insertParameters(written));
      if (inserted.length === 0) return [];
      const row = rowFromRecord(inserted[0]);
      const changed = [row];
      if (row.type === ANSWER) {
        // the earliest answer of the question, which is this one unless another is there
        const found = await records(client, SQL_ANSWER_OF, [row.question_id]);
        const [who, at] = [compact(json(found[0][0])), stamp(found[0][1])];
        const marked = await records(client, SQL_MARK_ANSWERED, [who, at, now, row.question_id, at, who]);
        changed.push(...marked.map(rowFromRecord));
      }
      return changed;
    });
  }

  async pending(questionId, who, now) {
    const rows = await this.writeRows(SQL_PENDING, [who, now, now, questionId, now]);
    return rows[0] ?? null;
  }

  async reopen(questionId, now) {
    const rows = await this.writeRows(SQL_REOPEN, [now, questionId]);
    return rows[0] ?? null;
  }

  async sweep(now, pendingBefore) {
    return this.write(async (client) => {
      const reopened = await records(client, SQL_SWEEP_PENDING, [now, pendingBefore]);
      const lapsed = await records(client, SQL_SWEEP_EXPIRED, [now, now]);
      return [...reopened, ...lapsed].map(rowFromRecord);
    });
  }

  async comment(fields, now) {
    return this.write(async (client) => {
      const found = await records(client, SQL_QUESTION, [fields.question_id]);
      let question = found.length > 0 ? rowFromRecord(found[0]) : null;
      const held = await records(client, SQL_COMMENT_HELD, [fields.message_id]);
      if (held.length > 0) return { comment: commentFromRecord(held[0]), question, changes: [] };
      const written = await records(client, SQL_COMMENT, commentParameters(fields));
      const comment = commentFromRecord(written[0]);
      const changes = [comment];
      if (question !== null) {
        const asked = await records(client, SQL_REFERRED, [question.id]);
        const named = asked.length > 0 ? asked[0][0] : null;
        if (named !== null && named !== question.assigned_to) {
          const marked = await records(client, SQL_ASSIGN, [named, now, question.id]);
          question = rowFromRecord(marked[0]);
          changes.push(question);
        }
      }
      return { comment, question, changes };
    });
  }

  async get(messageId) {
    const rows = await this.rowsOf(SQL_GET, [messageId]);
    return rows[0] ?? null;
  }

  async detail(messageId) {
    const row = await this.get(messageId);
    if (row === null) return null;
    if (row.type !== QUESTION) return { message: row, answer: null, comments: [], notifications: [] };
    const answer = await this.rowsOf(SQL_ANSWER_ROW, [messageId]);
    const comments = await records(this.pool, SQL_COMMENTS, [messageId, DETAIL_LIMIT]);
    const notifications = await this.rowsOf(SQL_NOTIFICATIONS, [messageId, DETAIL_LIMIT]);
    return { message: row, answer: answer[0] ?? null, comments: comments.map(commentFromRecord), notifications };
  }

  async page(query) {
    return this.rowsOf(SQL_PAGE, pageParameters(query));
  }

  /**
   * The two statements run on one snapshot. Read each on its own, a comment that was written after a row could be
   * told while the row is not: a reader that continues from the comment's sequence would never be told the row.
   */
  async since(seq, limit) {
    return this.transaction(SQL_SNAPSHOT, [], async (client) => {
      const rows = await records(client, SQL_SINCE, [seq, limit]);
      const comments = await records(client, SQL_COMMENTS_SINCE, [seq, limit]);
      return [rows.map(rowFromRecord), comments.map(commentFromRecord)];
    });
  }

  async latest() {
    const found = await records(this.pool, SQL_LATEST);
    return found.length > 0 && !missing(found[0][0]) ? exact(found[0][0]) : 0;
  }

  async counts() {
    const result = {};
    for (const [label, count] of await records(this.pool, SQL_COUNTS)) put(result, String(label), Number(count));
    return result;
  }

  async conversations(before, limit, correlationId, graphId) {
    const [from, correlation, graph] = [before ?? null, correlationId ?? null, graphId ?? null];
    const found = await records(this.pool, SQL_CONVERSATIONS, [from, from, correlation, correlation, graph, graph, limit]);
    return found.map(conversationFromRecord);
  }

  async conversation(key) {
    const found = await records(this.pool, SQL_CONVERSATION, [key]);
    if (found.length === 0) return null;
    const turns = await records(this.pool, SQL_TURNS, [key]);
    return { conversation: conversationFromRecord(found[0]), turns: turns.map(turnFromRecord) };
  }
}

/** The pool from the inbox.postgres.* keys; nothing connects until open(). */
export async function postgresStore(config, importer = (name) => import(name)) {
  let pg;
  try {
    pg = await importer('pg');
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') throw new InboxError(MISSING_POSTGRES);
    throw error;
  }
  const Pool = pg.Pool ?? pg.default?.Pool;
  const pool = new Pool({ ...config.postgres });
  // an idle connection that the server closed: by its type, never by a message that could quote a row
  pool.on('error', (error) => log.warn(`The store lost a connection - ${failure(error)}`));
  return new PostgresInboxStore(pool);
}

// the code of a failure of the system or the runtime, such as ECONNREFUSED or ERR_MODULE_NOT_FOUND
const SYSTEM_CODE = /^E[A-Z0-9_]{2,40}$/;
// what the pg driver and its pool say, word for word, of a connection or a wait that failed: fixed texts, which
// quote no row. Such a failure has no type of its own and no code, so its text is what tells one from another
const DRIVER_SAYS = new Set([
  'Query read timeout', 'timeout exceeded when trying to connect', 'timeout expired', 'Connection terminated',
  'Connection terminated unexpectedly', 'Connection terminated due to connection timeout',
  'Client has encountered a connection error and is not queryable', 'Client was closed and is not queryable',
  'The server does not support SSL connections', 'There was an error establishing an SSL connection',
  'Cannot use a pool after calling end on the pool'
]);

/**
 * A failure as a log may carry it: the type and the database's SQLSTATE, never a message that could quote a row. A
 * failure of the system has one type for all of its kinds here, so its code tells them apart - a connection that was
 * refused, a host that was not found - and a failure of the driver is told by the driver's own fixed text: a query
 * that ran out of time, a connection that ended.
 */
export function failure(error) {
  const constructor = error?.constructor?.name;
  const name = constructor && constructor !== 'Object' ? constructor : (error?.name ?? 'Error');
  const code = error?.code;
  if (error?.severity !== undefined || name === 'DatabaseError') return code ? `${name} sqlstate=${code}` : name;
  if (isText(code) && SYSTEM_CODE.test(code)) return `${name} ${code}`;
  return DRIVER_SAYS.has(error?.message) ? `${name}: ${error.message}` : name;
}

// --- the wake-ups, the feed and the sweep -----------------------------------------------------

/** The item a closing Wakeups puts on every queue: the application is stopping, the stream ends. */
export const CLOSED = Symbol('closed');

/** Every connected device holds a queue; a change - a row or a comment - goes to all of them. */
export class Wakeups {
  constructor() {
    this.queues = new Set();
    this.closing = false;
  }

  subscribe() {
    const queue = { items: [], waiter: null };
    this.queues.add(queue);
    if (this.closing) queue.items.push(CLOSED);
    return queue;
  }

  /** The application is stopping: every connected device's stream ends now, a stream opened from here on ends at once. */
  close() {
    this.closing = true;
    this.publish([CLOSED]);
  }

  unsubscribe(queue) {
    this.queues.delete(queue);
  }

  publish(changes) {
    for (const queue of this.queues) {
      for (const change of changes) queue.items.push(change);
      if (queue.waiter && queue.items.length > 0) {
        const wake = queue.waiter;
        queue.waiter = null;
        wake();
      }
    }
  }

  /** The next change of a queue, or null after the wait. */
  static async next(queue, waitMs) {
    if (queue.items.length > 0) return queue.items.shift();
    let timer;
    const woken = new Promise((resolveWait) => {
      queue.waiter = resolveWait;
    });
    const timedOut = new Promise((resolveWait) => {
      timer = setTimeout(() => resolveWait('timeout'), waitMs);
    });
    const outcome = await Promise.race([woken, timedOut]);
    clearTimeout(timer);
    queue.waiter = null;
    return outcome === 'timeout' && queue.items.length === 0 ? null : (queue.items.shift() ?? null);
  }

  get connected() {
    return this.queues.size;
  }
}

/** A loop that waits - for its interval, or until it is woken - and then does its work, one run at a time. */
class Timed {
  wake = null;
  kicked = false;
  loop = null;
  stopped = false;

  kick() {
    if (this.wake) {
      const wake = this.wake;
      this.wake = null;
      wake();
    } else {
      this.kicked = true;
    }
  }

  async run(waitMs, work) {
    while (!this.stopped) {
      if (!this.kicked) {
        let timer;
        await new Promise((resolveWait) => {
          this.wake = resolveWait;
          timer = setTimeout(resolveWait, waitMs);
          timer.unref();
        });
        clearTimeout(timer);
        this.wake = null;
      }
      this.kicked = false;
      if (this.stopped) break;
      try {
        await work(); // NOSONAR - sequential: each run starts where the last one ended
      } catch (error) {
        log.warn(`A run of the inbox's loop failed - ${failure(error)}`); // the loop goes on: the next run retries
      }
    }
  }

  begin(waitMs, work) {
    if (this.loop !== null) return;
    this.stopped = false;
    this.loop = this.run(waitMs, work);
  }

  async stop() {
    this.stopped = true;
    this.kick();
    if (this.loop !== null) await this.loop;
    this.loop = null;
  }

  get running() {
    return this.loop !== null && !this.stopped;
  }
}

/**
 * The inbox's changes, read by their sequence and handed to the connected devices: a poll every inbox.poll - another
 * instance may have written - and a wake-up from this instance's own writes, whichever comes first.
 */
export class Feed extends Timed {
  cursor = 0;
  // how many changes one read takes
  page = LIST_LIMIT_MAX;

  /**
   * Read what changed since the cursor, tell every device, move the cursor; a store that cannot be read is logged by
   * type and the next poll retries.
   */
  async pollOnce() {
    const told = [];
    for (;;) {
      let found;
      try {
        found = await store().since(this.cursor, this.page); // sequential: each page starts at the cursor the last one moved
      } catch (error) {
        log.warn(`The feed could not read the inbox - ${failure(error)}`); // the store may be down; the next poll retries
        return told;
      }
      const changes = changesAfter(found[0], found[1], this.cursor, this.page);
      if (changes.length > 0) {
        this.cursor = changes.at(-1).seq;
        wakeups.publish(changes);
        told.push(...changes);
      }
      if (changes.length < this.page) return told;
    }
  }

  start(pollMs) {
    this.begin(pollMs, () => this.pollOnce());
  }
}

let theStore = null;
export let wakeups = new Wakeups(); // NOSONAR - reset() replaces it, and an importer reads the live binding
export let feed = new Feed(); // NOSONAR - reset() replaces it, and an importer reads the live binding
let sweeper = new Timed();
// the registry the functions are registered on, which is where each of them asks the identity function
let registry = defaultRegistry;
let postOffice = null;
// what publishes a comment that was written here: publishComment once the Kafka extension is adopted, and nothing in
// an application that reads no topic - its comments stay in it
let publisher = null;

export function store() {
  theStore ??= new MemoryInboxStore();
  return theStore;
}

/** A test hook: a fresh store, fresh wake-ups, a fresh feed, no verifier and no publisher of comments. */
export function reset(freshStore = new MemoryInboxStore()) {
  theStore = freshStore;
  wakeups = new Wakeups();
  feed = new Feed();
  sweeper = new Timed();
  verifier = undefined;
  publisher = null;
}

/** What publishes a comment that was written here, or null for none: set when the Kafka extension is adopted. */
export function publishWith(publish) {
  publisher = publish;
}

/**
 * One sweep: a question that has been pending for longer than inbox.pending.timeout is open again, and an open
 * question past its expiry is expired. A store that cannot be written is logged by type and the next sweep retries.
 */
export async function sweepOnce(config) {
  const moment = Date.now();
  let changed;
  try {
    changed = await store().sweep(isoUtc(new Date(moment)), isoUtc(new Date(moment - config.pendingTimeoutMs)));
  } catch (error) {
    log.warn(`The sweep could not write the inbox - ${failure(error)}`); // the store may be down; the next sweep retries
    return [];
  }
  if (changed.length > 0) feed.kick();
  return changed;
}

export const feedRunning = () => feed.running;
export const sweepRunning = () => sweeper.running;

// --- the intake and the health ----------------------------------------------------------------

/**
 * A reason as a log line may carry it: a JSON string, so a line break in a text that a message supplied stays inside
 * the quotes, and no more than a line holds.
 */
const inALine = (reason) => JSON.stringify(firstCharacters(reason, 200));

/**
 * Take a record of the question topic or the notify topic from the Kafka flow adapter: the dataset an engine's flow
 * receives, whose body is the message and whose metadata names the topic. An accepted message is written - a
 * question, an answer or a notification as a row, a comment with its question - and the feed is woken; a type this
 * version does not read is ignored; a message that is refused answers 400 with the reason, which the adapter's
 * retries end in the binding's dead-letter topic.
 */
export async function intake(_headers, body) {
  const dataset = isMap(body) ? body : {};
  const message = dataset.body;
  const topic = own(dataset.metadata, 'topic');
  const [verdict, reason] = checkMessage(message);
  if (verdict === 'ignore') {
    log.info('Intake ignored a message of a type that this version does not read');
    return { accepted: false };
  }
  if (verdict === 'refuse') {
    log.warn(`Intake refused a message - ${inALine(reason)}`);
    throw bad(reason);
  }
  const kind = String(message.type);
  const now = isoUtc();
  let fields;
  try {
    fields = kind === COMMENT ? commentFields(message, now) : rowFields(message, isText(topic) ? topic : '', now);
  } catch (error) {
    if (error instanceof AppException) log.warn(`Intake refused a ${kind} - ${inALine(error.message)}`);
    throw error;
  }
  let changed;
  try {
    changed = kind === COMMENT ? (await store().comment(fields, now)).changes : await store().intake(fields, now);
  } catch (error) {
    // the adapter retries, and its dead-letter topic keeps what the retries do not write
    log.warn(`Intake could not write the inbox - ${failure(error)}`);
    throw new AppException(503, INBOX_UNAVAILABLE);
  }
  if (changed.length > 0) {
    feed.kick();
    log.info(`Intake took ${kind} ${message.id} of graph ${inALine(message.graph_id)}`);
  }
  return { accepted: true, type: kind, id: message.id, changed: changed.length };
}

export async function inboxHealth(headers) {
  const config = currentSettings();
  if (own(headers, 'type') === 'info') {
    let counts;
    try {
      counts = await store().counts();
    } catch (error) {
      counts = { error: failure(error) }; // health reports a store it cannot read by type
    }
    return {
      // the host renders this map and renders no BigInt: a cursor past the numbers a number holds is told in its digits
      service: INTAKE_ROUTE, href: 'http://127.0.0.1', store: store().name, rows: counts,
      feed: typeof feed.cursor === 'bigint' ? String(feed.cursor) : feed.cursor,
      connected: wakeups.connected, auth: config.auth
    };
  }
  try {
    await store().latest();
  } catch (error) {
    // a store that cannot be read takes the application out of service, by its type
    throw new AppException(503, `the inbox cannot be read - ${failure(error)}`);
  }
  return 'inbox.intake is running fine';
}

// --- identity ---------------------------------------------------------------------------------

/** The bearer token of a request (the AsyncHttpRequest), or null. */
function bearerOf(request) {
  const value = request.header('authorization') ?? '';
  const at = value.indexOf(' ');
  if (at < 0) return null;
  const token = trimmed(value.slice(at + 1));
  return value.slice(0, at).toLowerCase() === 'bearer' && token ? token : null;
}

/** An OAuth 2.0 access token validated against the issuer's published keys (jose), which jose fetches and caches. */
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
 * The name a page gives its user by in development: the X-Inbox-User header, cut to the length of a name, and
 * anonymous without one.
 */
const named = (request) => firstCharacters(trimmed(request.header(USER_HEADER) ?? ''), NAME_MAX) || ANONYMOUS;

/**
 * Who is at the page: nobody is asked in development - the name the page offers is taken as given - or a validated
 * access token, which a page obtains by Authorization Code with PKCE.
 */
export async function identify(request, config) {
  if (config.auth === 'none') return { who: named(request), via: 'none' };
  const bearer = bearerOf(request);
  if (!bearer) throw new ReplyError(401, 'sign-in required - a bearer access token');
  const claims = await oauth2(config).verify(bearer);
  const who = claims.preferred_username || claims.email || claims.sub;
  if (!who) throw new ReplyError(401, 'the access token names nobody');
  return { who: String(who), via: 'oauth2' };
}

/**
 * The identity function: true with who is at the page in the who header, or the refusal the page sees. It is the
 * authentication function of the rest.yaml entries and what every function of the API asks. A field installation
 * registers its own function under this route to integrate its identity provider.
 */
export async function inboxIdentity(_headers, body) {
  let identity;
  try {
    identity = await identify(new AsyncHttpRequest(body), currentSettings());
  } catch (error) {
    if (!(error instanceof ReplyError)) throw error;
    throw new AppException(error.status, error.message);
  }
  return new EventEnvelope().setBody(true).setHeader(SESSION_WHO, identity.who).setHeader(SESSION_VIA, identity.via);
}

/**
 * Who makes a call of the API, asked of the identity function with the request as it came. A function asks for
 * itself and does not read the request's session map: an engine that relays a call does not pass this file's
 * rest.yaml, and a caller of the event endpoint writes that map itself.
 */
export async function person(request) {
  postOffice ??= new PostOffice(undefined, {}, registry);
  const verdict = await postOffice.request(IDENTITY_ROUTE, request.toMap(), { timeoutMs: 10_000 });
  if (verdict.hasError()) throw new AppException(verdict.getStatus(), isText(verdict.body) ? verdict.body : 'Unauthorized');
  const who = own(verdict.headers, SESSION_WHO);
  if (verdict.body !== true || !isText(who) || !who) throw new AppException(401, 'Unauthorized');
  return { who: firstCharacters(trimmed(who), NAME_MAX), via: own(verdict.headers, SESSION_VIA) || '' };
}

// --- the API ----------------------------------------------------------------------------------

/**
 * A JSON reply as a page reads it: serialized here, so a null stays a null - the engines' renderer would leave it
 * out - under its content type.
 */
const jsonReply = (body, status = 200) => new EventEnvelope().setStatus(status).setHeader('content-type', APPLICATION_JSON).setBody(toJson(body));

/**
 * What a page needs before it signs in: the mode, the title and, under oauth2, the issuer, the public client id, the
 * scopes and the audience - no secret, since a public client has none.
 */
export function uiConfig(config) {
  const result = { auth: config.auth, title: config.title };
  if (config.auth === 'oauth2') {
    result.oauth2 = { issuer: config.oauth2Issuer, client_id: config.oauth2ClientId, scopes: config.oauth2Scopes, audience: config.oauth2Audience };
  }
  return result;
}

/** GET /api/inbox/config: the sign-in mode and the title - open, it holds no secret. */
export async function inboxConfig() {
  return jsonReply(uiConfig(currentSettings()));
}

function unavailable(what, error, message = INBOX_UNAVAILABLE) {
  log.warn(`${what} - ${failure(error)}`);
  return new AppException(503, message);
}

/** The parameters of a request as it wrote them, the first value of each. */
const asked = (request) => Object.fromEntries(Object.keys(request.queryParametersMap).map((name) => [name, request.queryParameter(name)]));

/**
 * GET /api/inbox/messages: a page of messages, newest first, with state, type, assigned_to, q, before and limit; or,
 * with since, every row and comment that changed after that cursor of the change sequence, oldest change first - the
 * replay a reconnecting device calls before it listens.
 */
export async function inboxMessages(_headers, body) {
  const request = new AsyncHttpRequest(body);
  await person(request);
  const query = messagesQuery(asked(request));
  try {
    if (query.since !== null) {
      const [rows, comments] = await store().since(query.since, query.limit);
      return jsonReply(replayOf(rows, comments, query.since, query.limit));
    }
    return jsonReply(pageOf(await store().page(query), query.limit));
  } catch (error) {
    throw unavailable('The inbox could not be read', error); // a store that cannot be read is a 503 by type
  }
}

/**
 * GET /api/inbox/messages/{id}: one message and, for a question, its answer, its comments and the notifications that
 * follow it.
 */
export async function inboxMessage(_headers, body) {
  const request = new AsyncHttpRequest(body);
  await person(request);
  const messageId = messageIdOf(request.pathParameter('id'));
  let found;
  try {
    found = await store().detail(messageId);
  } catch (error) {
    throw unavailable('The inbox could not be read', error);
  }
  if (found === null) throw new AppException(404, `message ${messageId} is not in the inbox`);
  return jsonReply(publicDetail(found));
}

/**
 * The host's SSE keep-alive interval (event.stream.keep.alive, the engines' key; default 30s, 0 disables), read as
 * the host reads it - a duration, by the rule above. The setting is the host's, which refuses a value that is no
 * duration when it starts, and this application's boot refuses one longer than a timer holds.
 */
export function keepAliveMs() {
  const ms = durationMs(appConfig().get(KEEP_ALIVE) ?? '30s');
  return ms === null || ms > MAX_TIMER_MS ? 30_000 : ms;
}

/**
 * How often a quiet stream looks for its device: at the host's keep-alive interval, and every 30 seconds when the
 * host sends none or the interval is longer than a timer holds.
 */
export const lookMs = (pingMs) => (pingMs > 0 && pingMs <= MAX_TIMER_MS ? pingMs : 30_000);

/** A change as an event of the stream: its name and its data, serialized here, so a null stays a null. */
const frame = (change) => [isRow(change) ? 'message' : 'comment', toJson(publicChange(change))];

/** Write every change after the cursor, a page at a time, and return the cursor reached. */
export async function replay(out, since, page = LIST_LIMIT_MAX) {
  let cursor = since;
  while (out.connected) {
    const [rows, comments] = await store().since(cursor, page); // sequential: each page starts at the cursor the last one reached
    const changes = changesAfter(rows, comments, cursor, page);
    for (const change of changes) {
      out.writeNamed(...frame(change));
      cursor = change.seq;
    }
    if (changes.length < page) break;
  }
  return cursor;
}

/**
 * One device's stream: the changes since its cursor first, then every change the feed finds, until the device leaves
 * (the edge closes the reply sink and connected turns false) or the application stops (the wake-ups close); the edge
 * sends the keep-alive comments while nothing changes.
 */
async function follow(out, since) {
  const queue = wakeups.subscribe();
  const checkMs = lookMs(keepAliveMs());
  try {
    let cursor = await replay(out, since);
    while (out.connected) {
      const change = await Wakeups.next(queue, checkMs); // sequential: a stream writes its changes in their order
      if (change === null) continue;
      if (change === CLOSED) {
        out.close(); // the application is stopping; the device reconnects
        break;
      }
      if (change.seq > cursor && out.connected) {
        out.writeNamed(...frame(change));
        cursor = change.seq;
      }
    }
  } catch (error) {
    log.warn(`The stream could not read the inbox - ${failure(error)}`); // a store that cannot be read ends the stream; the device reconnects
    out.fail(new AppException(503, INBOX_UNAVAILABLE));
  } finally {
    wakeups.unsubscribe(queue);
  }
}

/**
 * GET /api/inbox/events (a streaming entry): the stream a connected device holds, a message event for a changed row
 * and a comment event for a comment, each with its seq. The first event is ready with the cursor the stream starts
 * from: the device's own (Last-Event-ID or since), else the newest change of the inbox - so a page that opens the
 * stream and then reads the list misses no change, and holds a cursor to come back with before anything has changed.
 * The head goes out at once, with a day's idle allowance; the changes after the cursor and every later one follow
 * from a task of their own, so the function's workers are never held by the devices.
 */
export async function inboxEvents(_headers, event) {
  const request = new AsyncHttpRequest(event.body);
  await person(request);
  let since = streamCursor(request.header('last-event-id'), request.queryParameter('since'));
  if (since === null) {
    try {
      since = await store().latest();
    } catch (error) {
      throw unavailable('The stream could not read the inbox', error); // a 503 by type, before the stream opens
    }
  }
  const out = EventStreamWriter.fromRequest(event, registry);
  out.first(200, 'text/event-stream', STREAM_IDLE_SECONDS);
  out.writeNamed(READY_EVENT, toJson({ seq: since }));
  follow(out, since).catch((error) => log.warn(`A stream ended on a failure - ${failure(error)}`));
}

/**
 * One request to a resume link, and the status and the text of its answer. The runtime's own HTTP client, where
 * fetch would refuse a link by a browser's rules - a port of the Fetch standard's blocked list, such as 10080 or
 * 6000, on which an engine may well listen. It follows no redirect.
 */
function exchange(target, payload, timeoutMs) {
  return new Promise((done, fail) => {
    const url = new URL(target.url);
    const client = url.protocol === 'https:' ? https : http;
    const options = { method: target.method, headers: target.headers, signal: AbortSignal.timeout(timeoutMs) };
    const request = client.request(url, options, (response) => {
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size <= REPLY_BODY_MAX) chunks.push(chunk);
      });
      response.on('end', () => done([response.statusCode, Buffer.concat(chunks).toString('utf8')]));
      response.on('error', fail);
    });
    request.on('error', fail);
    request.end(payload);
  });
}

/** Why a resume link did not answer, by a name: a wait that ran out, else the failure's code or its type. */
function unanswered(error) {
  if (error?.cause?.name === 'TimeoutError' || error?.name === 'TimeoutError') return 'TimeoutError';
  const code = error?.code;
  return isText(code) && SYSTEM_CODE.test(code) ? code : (error?.name ?? 'Error');
}

/**
 * Send a reply to a resume link and return the status and the body of the answer; 502 when there is none. A redirect
 * is not followed: the token goes to the URL the question names.
 */
async function send(target, config) {
  try {
    const [status, written] = await exchange(target, toJson(target.body), config.replyTimeoutMs);
    let parsed;
    try {
      parsed = written ? fromJson(written) : null;
    } catch {
      parsed = { text: firstCharacters(written, 500) };
    }
    return [status, parsed];
  } catch (error) {
    return [502, { type: 'error', status: 502, message: `the resume link did not answer - ${unanswered(error)}` }];
  }
}

/** Why a message cannot be answered now - or nothing, for an open question in time. */
function refuseAnswer(row, now) {
  if (row.type !== QUESTION) throw new AppException(409, `message ${row.id} is no question - nothing to answer`);
  if (row.state === ANSWERED) throw new AppException(409, 'the question is answered');
  if (row.state === PENDING) throw new AppException(409, 'an answer to the question is pending');
  if (row.state === EXPIRED || expired(row.expires_at, now)) throw new AppException(410, 'the question has expired');
}

/** The request that answers a row's question, or the AppException that says why there is none. */
function replyOf(row, answers, who) {
  try {
    return replyRequest(row.message, answers, who);
  } catch (error) {
    if (!(error instanceof ReplyError)) throw error;
    throw new AppException(error.status, error.message);
  }
}

/** Mark a question as pending for the person who answers it, and return the row and the request that answers it. */
async function claim(messageId, answers, who, now) {
  try {
    const row = await store().get(messageId);
    if (row === null) throw new AppException(404, `message ${messageId} is not in the inbox`);
    refuseAnswer(row, now);
    const target = replyOf(row, answers, who);
    return [await store().pending(messageId, who, now), target];
  } catch (error) {
    if (error instanceof AppException) throw error;
    throw unavailable('The inbox could not be written', error); // a store that cannot be read or written is a 503 by type
  }
}

/**
 * POST /api/inbox/messages/{id}/answer with {answers}: the answers go to the question's resume link with the
 * signed-in person as answered_by, and the question is pending until its answer message arrives. A reply that the
 * engine does not accept returns the question to open. The caller gets the row as it then stands and the engine's
 * outcome - its status and its body, which carries the reason of a refusal.
 */
export async function inboxAnswer(_headers, body) {
  const config = currentSettings();
  const request = new AsyncHttpRequest(body);
  const identity = await person(request);
  const answers = answersOf(request.body);
  const messageId = messageIdOf(request.pathParameter('id'));
  const [claimed, target] = await claim(messageId, answers, identity.who, isoUtc());
  if (claimed === null) throw new AppException(409, 'the question is not open any more');
  feed.kick();
  const [status, answer] = await send(target, config);
  let shown = claimed;
  if (status < 200 || status >= 300) {
    try {
      shown = (await store().reopen(messageId, isoUtc())) ?? claimed;
    } catch (error) {
      // the sweep returns the question to open when this write could not
      log.warn(`The inbox could not reopen a question - ${failure(error)}`);
    }
    feed.kick();
  }
  log.info(`Question ${messageId} answer sent - the resume link answered ${status}, the question is ${shown.state}`);
  return jsonReply({ message: publicRow(shown), outcome: { status, body: answer } });
}

/**
 * Hand a comment to the pack's Kafka extension for the notify topic, with the record headers of the protocol - the
 * type, the version and the graph. The extension answers when the broker has taken the record; an
 * AppException(503) when it has not, logged by the status or the type of the failure and never by the comment.
 */
export async function publishComment(message, topic) {
  const headers = { topic, type: COMMENT, spec: SPEC, graph_id: String(message.graph_id) };
  postOffice ??= new PostOffice(undefined, {}, registry);
  let taken;
  try {
    taken = await postOffice.request(PUBLISH_ROUTE, { ...message }, { headers, timeoutMs: PUBLISH_TIMEOUT_MS });
  } catch (error) {
    // the publisher could not be asked: nothing was published as far as this call knows
    log.warn(`A comment could not be published - ${failure(error)}`);
    throw new AppException(503, NOT_PUBLISHED);
  }
  if (taken.hasError()) {
    log.warn(`A comment could not be published - the publisher answered ${taken.getStatus()}`);
    throw new AppException(503, NOT_PUBLISHED);
  }
}

/**
 * POST /api/inbox/messages/{id}/comments with {text, refer_to}: a comment on a question by the signed-in person. It
 * is published to the notify topic as the protocol's comment message, so that every gateway shows it, and kept here
 * under the message's id once the broker has taken it: the comment that comes back from the topic changes nothing.
 * A refer_to asks that one to follow up: the question is assigned to them, and whoever may answer it may still
 * answer it. A 503 says that the comment was not kept here; when the broker took it, it arrives from the topic.
 */
export async function inboxComment(_headers, body) {
  const config = currentSettings();
  const request = new AsyncHttpRequest(body);
  const identity = await person(request);
  const [written, referTo] = commentOf(request.body);
  const messageId = messageIdOf(request.pathParameter('id'));
  let question;
  try {
    question = await store().get(messageId);
  } catch (error) {
    throw unavailable('The inbox could not be read', error);
  }
  if (question === null || question.type !== QUESTION) throw new AppException(404, `question ${messageId} is not in the inbox`);
  const now = isoUtc();
  const message = commentMessage(question, written, referTo, identity.who, randomUUID().replaceAll('-', ''), now);
  if (publisher !== null) await publisher(message, config.commentTopic);
  let kept;
  try {
    kept = await store().comment(commentFields(message, now), now);
  } catch (error) {
    // a store that cannot be written is a 503 by type; the intake keeps what was published
    throw unavailable('The inbox could not be written', error);
  }
  feed.kick();
  log.info(`Question ${messageId} gained a comment`);
  return jsonReply({ comment: publicComment(kept.comment), message: publicRow(kept.question ?? question) }, 201);
}

/**
 * GET /api/inbox/transcripts?before=<iso>&limit=<n>&correlation_id=&graph_id=: the conversations of the transcript
 * audit store, newest first, and the instant to continue from.
 */
export async function inboxTranscripts(_headers, body) {
  const request = new AsyncHttpRequest(body);
  await person(request);
  let before = request.queryParameter('before') || null;
  if (before !== null) {
    before = stampOf(before);
    if (before === null) throw bad('before must be an ISO-8601 time');
  }
  const limit = pageSize(request.queryParameter('limit'), TRANSCRIPTS_LIMIT, TRANSCRIPTS_LIMIT_MAX);
  if (limit === null) throw bad('limit must be a whole number');
  let rows;
  try {
    rows = await store().conversations(before, limit, request.queryParameter('correlation_id') || null, request.queryParameter('graph_id') || null);
  } catch (error) {
    throw unavailable('The transcripts could not be read', error, TRANSCRIPTS_UNAVAILABLE);
  }
  return jsonReply({ conversations: rows, next: rows.length > 0 ? rows.at(-1).started_at : null, more: rows.length >= limit });
}

/**
 * GET /api/inbox/transcripts/{conversation}: one conversation of the transcript audit store with its turns, as the
 * model exchanged them.
 */
export async function inboxTranscript(_headers, body) {
  const request = new AsyncHttpRequest(body);
  await person(request);
  const conversation = request.pathParameter('conversation') ?? '';
  if (!MESSAGE_ID.test(conversation)) throw bad('a conversation is 32 hexadecimal characters');
  let found;
  try {
    found = await store().conversation(conversation);
  } catch (error) {
    throw unavailable('The transcript could not be read', error, TRANSCRIPTS_UNAVAILABLE);
  }
  if (found === null) throw new AppException(404, `conversation ${conversation} is not in the audit store`);
  return jsonReply(found);
}

/**
 * The application's functions. The API's are public - an engine relays a call of the UI to them - and each asks the
 * identity function for itself; the intake, the identity function and the health function are reached from this
 * process alone. The stream is an interceptor behind an entry with stream: true.
 */
export const FUNCTIONS = [
  [INTAKE_ROUTE, intake, { instances: INSTANCES, isPrivate: true }],
  [HEALTH_ROUTE, inboxHealth, { instances: 5, isPrivate: true }],
  [IDENTITY_ROUTE, inboxIdentity, { instances: INSTANCES, isPrivate: true }],
  [CONFIG_ROUTE, inboxConfig, { instances: INSTANCES }],
  [MESSAGES_ROUTE, inboxMessages, { instances: INSTANCES }],
  [MESSAGE_ROUTE, inboxMessage, { instances: INSTANCES }],
  [EVENTS_ROUTE, inboxEvents, { instances: INSTANCES, interceptor: true }],
  [ANSWER_ROUTE, inboxAnswer, { instances: INSTANCES }],
  [COMMENT_ROUTE, inboxComment, { instances: INSTANCES }],
  [TRANSCRIPTS_ROUTE, inboxTranscripts, { instances: INSTANCES }],
  [TRANSCRIPT_ROUTE, inboxTranscript, { instances: INSTANCES }]
];

/**
 * Register the functions on a registry that lacks them: an identity function that a field installation registered
 * before this application was loaded stays.
 */
export function registerFunctions(target = defaultRegistry) {
  for (const [route, handler, options] of FUNCTIONS) {
    if (!target.exists(route)) target.register(route, handler, options);
  }
}

// --- boot -------------------------------------------------------------------------------------

/**
 * Adopt the pack's Kafka extension when the configuration names an adapter file: import minimalist-kafka.mjs from
 * next to this file, or from the extension's own folder beside this one. False - and nothing is imported - when no
 * adapter file is named.
 */
export async function adoptKafka(config, importer = (location) => import(location), found = existsSync) {
  if (!text(config, ADAPTER)) return false;
  const file = [join(HERE, 'minimalist-kafka.mjs'), join(HERE, '..', 'minimalist-kafka', 'minimalist-kafka.mjs')].find((candidate) => found(candidate));
  if (file === undefined) throw new InboxError(MISSING_KAFKA);
  await importer(pathToFileURL(file).href);
  return true;
}

/** The oauth2 mode validates a token with jose: a deployment without it stops the boot by name. */
export async function requireJose(importer = (name) => import(name)) {
  try {
    await importer('jose');
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') throw new InboxError(MISSING_JOSE);
    throw error;
  }
}

/**
 * Load the settings and open the store before the host listens; a configuration the application cannot start with,
 * or a database that does not answer, stops it by name. The feed starts at the inbox's newest sequence and follows
 * from there.
 */
export async function boot({ storeOf = postgresStore, joseOf = requireJose } = {}) {
  const config = configure();
  if (config.auth === 'oauth2') await joseOf();
  if (config.store === 'postgres') {
    theStore = await storeOf(config);
  } else {
    theStore = new MemoryInboxStore();
    log.warn(`The inbox is in memory - it is empty again after a restart and holds no transcripts; set ${STORE}=postgres to keep it`);
  }
  try {
    await theStore.open();
    feed.cursor = await theStore.latest();
  } catch (error) {
    if (error instanceof InboxError) throw error;
    throw new InboxError(`the ${config.store} store could not open - ${failure(error)}`);
  }
  feed.start(config.pollMs);
  sweeper.begin(config.sweepMs, () => sweepOnce(config));
  if (!text(appConfig(), ADAPTER)) {
    log.warn(`${ADAPTER} names no adapter file - nothing reaches ${INTAKE_ROUTE}, and a comment that is written here is not published`);
  }
  const comments = publisher === null ? 'kept here' : `published to ${config.commentTopic}`;
  log.info(`inbox-dashboard ready - store ${theStore.name} (feed from ${feed.cursor}), stream ${EVENTS_PATH}, poll ${config.pollMs} ms, `
    + `sweep ${config.sweepMs} ms, auth ${config.auth}, comments ${comments}`);
}

/**
 * The application is stopping (Platform.onShutdown): end every connected device's stream, so the server can close
 * its connections and the process exits within a container manager's grace period; a device reconnects to the next
 * instance from its last sequence and misses nothing.
 */
export async function closeStreams() {
  wakeups.close();
}

export async function shutdown() {
  await sweeper.stop();
  await feed.stop();
  if (theStore) await theStore.close();
}

/** Register the functions and the hooks of the application on a platform. */
export function attach(target = platform) {
  registry = target.registry ?? defaultRegistry;
  postOffice = null;
  registerFunctions(registry);
  target.onStartup(boot);
  target.onShutdown(closeStreams);
  target.onCleanup(shutdown);
}

/**
 * Attach the application, then adopt the Kafka extension - in that order. The platform runs its start-up callbacks
 * in the order they were registered, and the Kafka extension registers its own when it is imported: the store is
 * open before a consumer starts. A consumer that started first could hand a record to the intake before the store of
 * the configuration was open.
 */
export async function start(target = platform, config = appConfig(), importer = undefined) {
  attach(target);
  const adopted = await adoptKafka(config, importer);
  if (adopted) publisher = publishComment;
  return adopted;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  loadConfig(undefined, HERE);
  await start();
  await platform.run();
} else {
  // loaded by mercury-serve: the boot runs inside the serving loop, before the host listens
  await start();
}
