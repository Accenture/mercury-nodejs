/**
 * Minimalist logging, presentation-consistent with the Mercury engines.
 *
 * Text lines follow the Java reference engine's log4j2 pattern:
 *
 *   %d{yyyy-MM-dd HH:mm:ss.SSS} %-5level %logger:%line - %msg
 *
 * Level comes from the LOG_LEVEL environment variable when set (mirroring the
 * engines), else the log.level configuration key, else INFO. log.format
 * carries the engines' three presentations: text (default), json
 * (pretty-printed) and compact (the same object on a single line - JSONL -
 * for log aggregators). A JSON line carries time, level, source (the emitting
 * logger - a logger's name, or an unnamed logger's call site as name:line -
 * under the label the Java engine's JSON layout uses) and message; inside a
 * traced request, the JSON presentations add the application log "context"
 * block (the engines' app-log-context feature - see log-context.ts).
 *
 * A traced function's record is written whatever the level says: the writer
 * exempts the distributed.tracing logger from the configured level. The record
 * passes through the writer, as every line does.
 *
 * maskUrl is the rule for a URL in a line or a trace annotation: no user id,
 * no password, no query string, no fragment.
 *
 * The writer is the hook: every line that passes the level reaches it as a
 * LogLine, and an application may put a writer of its own around the pack's
 * (setLogWriter) - the log-masking extension does.
 */
import { appConfig } from './config.js';
import { logContextConfig } from './log-context.js';
import { getTrace } from './trace.js';

/** The logger of the distributed-trace records - the name the engines use. */
export const TRACE_RECORD_LOGGER = 'distributed.tracing';

const SCHEME_END = '://';
const MASKED = '***';

/**
 * Where the user information of a URL lies: the start of its authority and the
 * last @ inside it, or undefined when the text has none. The authority is what
 * follows the first ://, up to the first /, ? or #, or the end of the text.
 */
function userInformation(text: string): { authority: number; at: number } | undefined {
  const scheme = text.indexOf(SCHEME_END);
  if (scheme === -1) return undefined;
  const authority = scheme + SCHEME_END.length;
  let end = text.length;
  for (const mark of ['/', '?', '#']) {
    const found = text.indexOf(mark, authority);
    if (found !== -1 && found < end) end = found;
  }
  const at = text.lastIndexOf('@', end - 1);
  return at < authority ? undefined : { authority, at };
}

/** True when the authority of a URL holds a user id or a password. */
export function holdsUserInformation(url: string): boolean {
  return userInformation(url) !== undefined;
}

/**
 * Prepare a URL for a log line or a trace annotation: a user id and a password
 * are written as ***, and the query string and the fragment are left out.
 *
 * The rule works on the text and not through a URL parser, so a redis://,
 * mongodb:// or jdbc: URL is read as an https:// one is. When the text holds
 * ://, its authority is what follows the first ://, up to the first /, ? or #,
 * or the end of the text; when the authority holds an @, the part of the
 * authority before its last @ becomes ***. Then the text is cut at its first ?
 * or #. No text is returned as it is.
 *
 * A best effort, with declared limits: a path is written as it is, and a
 * password that holds an unencoded /, ? or # ends the authority early, for this
 * rule as for the client that is given the URL. The request itself is never
 * changed: the rule is for what is written. The same rule and the same vector
 * file in the Java and Rust engines and the Python pack.
 */
export function maskUrl<T extends string | null | undefined>(url: T): T {
  if (!url) return url;
  const cuts = [url.indexOf('?'), url.indexOf('#')].filter((at) => at !== -1);
  const text = cuts.length ? url.slice(0, Math.min(...cuts)) : url;
  const found = userInformation(text);
  return (found ? text.slice(0, found.authority) + MASKED + text.slice(found.at) : text) as T;
}

const LEVELS = ['DEBUG', 'INFO', 'WARN', 'ERROR'] as const;
export type Level = (typeof LEVELS)[number];

let configured = false;
let minLevel = 1; // INFO
let logFormat = 'text';

function setup(): void {
  if (configured) return;
  const config = appConfig();
  const levelName = (process.env.LOG_LEVEL ?? String(config.get('log.level', 'INFO'))).toUpperCase();
  const idx = LEVELS.indexOf(levelName as Level);
  minLevel = idx === -1 ? 1 : idx;
  logFormat = String(config.get('log.format', 'text')).toLowerCase();
  configured = true;
}

/** Re-read log.level and log.format on the next line (tests switch presentations). */
export function resetLogForTest(): void {
  configured = false;
}

function timestamp(): string {
  const d = new Date();
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

function callSite(): string {
  // frame 0 = Error, 1 = callSite, 2 = Logger method, 3 = the caller
  const stack = new Error('log call site').stack?.split('\n') ?? [];
  const frame = stack[4] ?? stack[3] ?? '';
  // right-to-left parse of ".../name.js:LINE:COL[)]" - linear, no regex scanning
  const end = frame.endsWith(')') ? frame.length - 1 : frame.length;
  const colCut = frame.lastIndexOf(':', end - 1);
  const lineCut = colCut > 0 ? frame.lastIndexOf(':', colCut - 1) : -1;
  if (lineCut <= 0) return 'unknown:0';
  const line = frame.slice(lineCut + 1, colCut);
  if (!/^\d+$/.test(line)) return 'unknown:0';
  const start = Math.max(frame.lastIndexOf('/', lineCut), frame.lastIndexOf('\\', lineCut),
                         frame.lastIndexOf('(', lineCut), frame.lastIndexOf(' ', lineCut)) + 1;
  const name = frame.slice(start, lineCut).replace(/\.[cm]?js$/, '');
  return `${name}:${line}`;
}

type LogMessage = string | Record<string, unknown>;

function renderMessage(message: LogMessage, args: unknown[]): LogMessage {
  // a structured (object) message stays structural in the JSON presentations
  // and renders as compact JSON in text mode - used by the distributed-trace
  // dataset records, which stdout log-ingest agents parse
  if (typeof message === 'object' && message !== null && !args.length) {
    return message;
  }
  const head = typeof message === 'string' ? message : JSON.stringify(message);
  return args.length
    ? `${head} ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`
    : head;
}

/** A line on its way to the writer: after its arguments are rendered, before it is formatted. */
export interface LogLine {
  level: Level;
  /** The emitting logger: its name, or an unnamed logger's call site as name:line. */
  source: string;
  /** A text, or a structured message - an object that the JSON formats keep as one. */
  message: LogMessage;
}

/** What takes a line and writes it. */
export type LogWriter = (line: LogLine) => void;

let writer: LogWriter = writeLine;

/** The writer in force: the pack's own, or the one an application set. */
export function getLogWriter(): LogWriter {
  return writer;
}

/**
 * Put a writer in the pack's place - the hook for an application that reads, changes or drops a
 * line before it is written. A writer that wraps the one in force (getLogWriter) keeps the pack's
 * formats: it hands the line on, as it is or changed. Every line of the application passes through
 * the writer, the trace records included; it runs for every line, so it is the application's to
 * keep light. It sees a line before it is formatted: the context block of the JSON formats is
 * added after it. Without an argument the pack's own writer is back in force.
 *
 * @returns the writer that was in force
 */
export function setLogWriter(next?: LogWriter): LogWriter {
  const before = writer;
  writer = next ?? writeLine;
  return before;
}

function write(level: Level, name: string | undefined, message: LogMessage, args: unknown[]): void {
  setup();
  // the trace record is written whatever the configured level says, through this writer
  if (LEVELS.indexOf(level) < minLevel && name !== TRACE_RECORD_LOGGER) return;
  writer({ level, source: name ?? callSite(), message: renderMessage(message, args) });
}

/** The pack's writer: one line in the configured format, to stdout. */
export function writeLine(line: LogLine): void {
  setup();
  const { level, source, message: rendered } = line;
  if (logFormat === 'json' || logFormat === 'compact') {
    const entry: Record<string, unknown> = {
      time: timestamp(),
      level,
      source,
      message: rendered
    };
    // the application log context (the engines' app-log-context feature):
    // a "context" block on every structured line inside a traced request,
    // correlating app logs with the distributed-trace telemetry stream
    const info = getTrace();
    if (info?.traceId) {
      const contextConfig = logContextConfig();
      if (contextConfig.enabled) {
        entry.context = contextConfig.render(info);
      }
    }
    // engine presentations: json = pretty-printed, compact = one line (JSONL)
    const indent = logFormat === 'json' ? 2 : undefined;
    process.stdout.write(JSON.stringify(entry, null, indent) + '\n');
  } else {
    const text = typeof rendered === 'string' ? rendered : JSON.stringify(rendered);
    process.stdout.write(`${timestamp()} ${level.padEnd(5)} ${source} - ${text}\n`);
  }
}

export class Logger {
  constructor(private readonly name?: string) {}
  debug(message: LogMessage, ...args: unknown[]): void { write('DEBUG', this.name, message, args); }
  info(message: LogMessage, ...args: unknown[]): void { write('INFO', this.name, message, args); }
  warn(message: LogMessage, ...args: unknown[]): void { write('WARN', this.name, message, args); }
  error(message: LogMessage, ...args: unknown[]): void { write('ERROR', this.name, message, args); }
}

/** A logger writing engine-consistent log lines. */
export function getLogger(name?: string): Logger {
  return new Logger(name);
}
