/**
 * Minimalist configuration management, consistent with the Mercury engines.
 *
 * Same conventions as the Java/Rust AppConfigReader: configuration lives in
 * the resources folder NEXT TO THE APPLICATION FILE (resources/application.yml
 * | .yaml | .properties beside the file mercury-serve is given, or beside the
 * script Node ran), mirroring the engines' classpath resources - the working
 * directory is never searched, so the configuration an application starts
 * with does not depend on where it is launched from; `--config` names another
 * file. Keys are dotted; `-Dkey=value` command-line arguments are runtime parameter
 * overrides checked first on every read — the same syntax as the Java
 * engine's JVM system properties and the Rust port's -D arguments (the
 * f:setConfig analog); `${ENV_VAR:default}` substitution resolves the
 * environment first, then a configuration key of that name (a -D override of
 * it before the file's value, as a key is read), then the default; a value its
 * references leave empty is no value - the key reads as its default.
 *
 * A YAML file is read by one rule (`parseYaml`: the core schema of YAML 1.2.2;
 * the Rust engine reads YAML 1.2 too, the Java engine's reader also takes the
 * older spellings of YAML 1.1), and a number, a duration and a switch by one
 * rule (`wholeNumber`, `durationMs`, `switchValue`) - the Python twin reads the
 * same file and the same values the same way.
 *
 * Well-known keys shared with the engines: application.name,
 * rest.server.port (default 8085), log.format (text | json pretty-printed |
 * compact single-line JSONL), log.level (LOG_LEVEL environment variable
 * wins).
 */
import * as fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import YAML from 'yaml';
import type { ScalarTag, Tags } from 'yaml';
import { asText } from './envelope.js';
import { getLogger } from './log.js';

const REF = /\$\{([^}]+)\}/g;

const WHOLE_REF = /^\$\{([^}]+)\}$/;

// whether a text holds a reference at all
const HAS_REF = /\$\{[^}]+\}/;

// what a key reads as when neither an override nor the file carries it
const MISSING: unique symbol = Symbol('missing');

export const DEFAULT_CANDIDATES = [
  'resources/application.yml',
  'resources/application.yaml',
  'resources/application.properties'
];

export const RESOURCES_FOLDER = 'resources';

// --- how a YAML file is read: the same in both packs ----------------------------------------
// Every YAML file of a pack - the configuration file, rest.yaml, a companion file - is read by
// YAML 1.2.2: a plain scalar is resolved by the core schema (section 10.3.2 of the specification),
// its rows tried in the order they stand in below, and what none of them matches is text. The
// Python twin reads by the same rule, and the Rust engine reads YAML 1.2 as well; the Java engine's
// reader reads YAML 1.1. So yes,
// no, on and off are text, as are a number with an underscore (16_000), in base 2 (0b101) or in
// base 60 (1:30), a date and the lone =; 010 is ten and 0o10 is eight; and << is a key like any
// other, never the merge key. The schema is the library's own, with this reader's rows for an
// integer and a float, for exactness: an integer whole at any size, a float that keeps its point
// as text. A scalar under an explicit tag is valid when the core schema has the tag and the
// content is one of the tag's rows (section 3.3.3); a document with any other tag does not load.
const INT_TAG = 'tag:yaml.org,2002:int';
const FLOAT_TAG = 'tag:yaml.org,2002:float';
// the rows of the library's schema this reader replaces with its own
const OWN: ReadonlySet<string> = new Set([INT_TAG, FLOAT_TAG]);
// \d is the digits 0 to 9 and no other here
const INT_BASE_10 = /^[-+]?\d+$/;
const INT_BASE_8 = /^0o[0-7]+$/;
const INT_BASE_16 = /^0x[0-9a-fA-F]+$/;
const EXPONENT = String.raw`(?:[eE][-+]?\d+)?`;
const FLOAT_NUMBER = new RegExp(String.raw`^[-+]?(?:\.\d+|\d+(?:\.\d*)?)${EXPONENT}$`);
const FLOAT_INFINITY = /^[-+]?(?:\.inf|\.Inf|\.INF)$/;
const FLOAT_NAN = /^(?:\.nan|\.NaN|\.NAN)$/;

// --- how a number, a duration and a switch are read: the same in both packs -----------------
/**
 * The largest whole number both packs hold exactly (2**53 - 1): above it this pack's numbers
 * round, and the twins would read two different numbers from one value.
 */
export const MAX_WHOLE = Number.MAX_SAFE_INTEGER;
/**
 * The longest delay a timer holds here, in milliseconds (2**31 - 1, about 24.8 days): with a longer
 * one `setTimeout` fires at once and `AbortSignal.timeout` fails. A setting that sets a timer is
 * refused above it, in both packs.
 */
export const MAX_TIMER_MS = 2147483647;
// the white space ignored around a number: the characters JavaScript's trim() and Python's
// str.strip() both take for white space, so neither pack accepts a character the other refuses
const SPACE = String.raw`[\t-\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]`;
// the digits 0 to 9 and no other: \d here, where the Python twin asks for them by flag
const WHOLE = new RegExp(String.raw`^${SPACE}*(\d+)${SPACE}*$`);
const DURATION = new RegExp(String.raw`^${SPACE}*(\d+)(ms|s|m|h|d)?${SPACE}*$`);
const UNIT_MS: Readonly<Record<string, number>> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/**
 * The folder of the script Node ran (`node app.mjs`) - where a direct run finds
 * its resources folder; undefined when there is no script (`node -e`, a REPL).
 */
export function mainScriptDir(): string | undefined {
  const script = process.argv[1];
  return script ? dirname(resolve(script)) : undefined;
}

function isFile(candidate: string): boolean {
  return fs.existsSync(candidate) && fs.statSync(candidate).isFile();
}

/** Extract -Dkey=value runtime overrides (Java/Rust engine syntax). */
export function parseDArgs(argv: string[]): Map<string, unknown> {
  const overrides = new Map<string, unknown>();
  for (const arg of argv) {
    if (arg.startsWith('-D') && arg.includes('=')) {
      const idx = arg.indexOf('=');
      const key = arg.slice(2, idx).trim();
      if (key) overrides.set(key, arg.slice(idx + 1));
    }
  }
  return overrides;
}

/**
 * A float of a YAML file. JavaScript has one number type, so a float with a whole value is kept
 * apart from an integer here: as text it keeps its point (`1.0`, never `1`), as the engine and the
 * Python twin write it. A reader of the typed value gets the number.
 */
class YamlFloat {
  constructor(readonly value: number) {}
}

/** An integer of a YAML file, exactly: a number up to MAX_WHOLE, a BigInt beyond it. */
function yamlInt(source: string): number | bigint {
  // BigInt reads the three forms as the schema writes them: a signed decimal, 0o and 0x
  const value = BigInt(source);
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : value;
}

/** A row of the core schema for an integer: the scalars `form` matches. */
const intRow = (form: RegExp): ScalarTag => ({
  identify: (found) => typeof found === 'bigint' || Number.isInteger(found), default: true, tag: INT_TAG,
  test: form, resolve: yamlInt
});

/** A row of the core schema for a float: the scalars `form` matches, as the number `read` makes of one. */
const floatRow = (form: RegExp, read: (source: string) => number): ScalarTag => ({
  identify: (found) => found instanceof YamlFloat, default: true, tag: FLOAT_TAG, test: form,
  resolve: (source) => new YamlFloat(read(source))
});

// in the specification's order: an integer is tried before a float, whose form takes one too
const SCALAR_ROWS: ScalarTag[] = [
  intRow(INT_BASE_10),
  intRow(INT_BASE_8),
  intRow(INT_BASE_16),
  floatRow(FLOAT_NUMBER, Number),
  floatRow(FLOAT_INFINITY, (source) => (source.startsWith('-') ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY)),
  floatRow(FLOAT_NAN, () => Number.NaN)
];

/** The library's core schema with this reader's rows for an integer and a float in place of its own. */
function scalarTags(tags: Tags): Tags {
  return [...tags.filter((tag) => typeof tag === 'string' || !OWN.has(tag.tag)), ...SCALAR_ROWS];
}

/**
 * A YAML text as its document tree: a mapping a `Map` with its keys as YAML read them, a float a
 * `YamlFloat`; null for an empty document. A tab is read as two spaces, as the Java engine reads a
 * file, so one indented with tabs loads here too. A text the reader cannot read is the error
 * thrown - a syntax error, a second document, a tag it does not know.
 */
function readYaml(yamlText: string): unknown {
  // the core schema by name, so a %YAML 1.1 directive in the text does not bring the older one
  // back; no merge key and no tag beyond the schema's own; duplicate keys tolerated, the last
  // winning, as the engines read a file. The library's warnings are not logged: the only one a
  // document leaves - a tag the schema does not have - is thrown below
  const document = YAML.parseDocument(yamlText.replaceAll('\t', '  '), {
    schema: 'core', merge: false, resolveKnownTags: false, uniqueKeys: false, logLevel: 'error',
    customTags: scalarTags
  });
  const fault = document.errors[0] ?? document.warnings[0];
  if (fault !== undefined) {
    throw fault;
  }
  return document.toJS({ mapAsMap: true });
}

/** A float as Python writes one (`repr`) - the shortest digits that read back as the same number. */
function floatText(value: number): string {
  if (Number.isNaN(value)) {
    return 'nan';
  }
  if (!Number.isFinite(value)) {
    return value > 0 ? 'inf' : '-inf';
  }
  const sign = value < 0 || Object.is(value, -0) ? '-' : '';
  const [mantissa, power] = Math.abs(value).toExponential().split('e');
  const digits = mantissa.replace('.', '');
  const exponent = Number(power);
  if (exponent < -4 || exponent >= 16) {
    const fraction = digits.length > 1 ? `.${digits.slice(1)}` : '';
    return `${sign}${digits[0]}${fraction}e${exponent < 0 ? '-' : '+'}${String(Math.abs(exponent)).padStart(2, '0')}`;
  }
  if (exponent < 0) {
    return `${sign}0.${'0'.repeat(-exponent - 1)}${digits}`;
  }
  const whole = digits.slice(0, exponent + 1).padEnd(exponent + 1, '0');
  return `${sign}${whole}.${digits.slice(exponent + 1) || '0'}`;
}

/**
 * A value as the text a setting reads - what `getProperty` returns, and what a `${...}` reference
 * inside a longer text is replaced by: a float of the file with its point, as the Python twin
 * writes one, anything else as `asText` writes it.
 */
function propertyText(value: unknown): string {
  return value instanceof YamlFloat ? floatText(value.value) : asText(value);
}

/**
 * A mapping key as a part of a dotted key: one YAML read as a boolean, a number or null (`True:`,
 * `8080:`, `~:`) is the text of that value. A key that is a list or a mapping fails the load, as
 * it does in the Python twin.
 */
function keyText(key: unknown): string {
  if (key === null) {
    return 'null';
  }
  if (typeof key === 'object' && !(key instanceof YamlFloat)) {
    throw new TypeError('A YAML mapping key must be a scalar, not a list or a mapping');
  }
  return propertyText(key);
}

/** A value as a reader of the typed value gets it: a float of the file is its number. */
const unwrap = (value: unknown): unknown => (value instanceof YamlFloat ? value.value : value);

/** A scalar as the text a setting reads; one without a value stays null. */
const scalarText = (value: unknown): unknown => (value === null ? null : propertyText(value));

/**
 * A document tree as plain JavaScript: a mapping an object keyed by text, a scalar what `scalar`
 * makes of it - by default its value, a float a number.
 */
function plain(node: unknown, scalar: (value: unknown) => unknown = unwrap): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => plain(item, scalar));
  }
  if (node instanceof Map) {
    const out: Record<string, unknown> = {};
    for (const [key, value] of node) {
      // defined, not assigned: a key named __proto__ is a key like any other
      Object.defineProperty(out, keyText(key), {
        value: plain(value, scalar), writable: true, enumerable: true, configurable: true
      });
    }
    return out;
  }
  return scalar(node);
}

/**
 * A YAML text as both packs read it - the configuration file, `rest.yaml`, a companion file - as
 * plain JavaScript values; null for an empty document.
 */
export function parseYaml(yamlText: string): unknown {
  return plain(readYaml(yamlText));
}

/**
 * A YAML text as `parseYaml` reads it, with every scalar that is not text as the text a setting
 * reads - a boolean `true` or `false`, an integer its digits, a float with its point (`1.0`, which
 * as a number here would lose it) - and a scalar without a value null. For a companion file whose
 * values are text to its reader: `app-log-context.yaml`, the MCP binding's server file.
 */
export function parseYamlAsText(yamlText: string): unknown {
  return plain(readYaml(yamlText), scalarText);
}

/**
 * What a number is read from: a string as written, or the digits of a number with a whole value -
 * an integer, which is all this pack sees of a float such as 16000.0. Undefined for anything else:
 * a boolean, a fraction, a number beyond MAX_WHOLE.
 */
function numberText(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value;
  }
  return typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : undefined;
}

/** The whole number a run of ASCII digits spells, or undefined above MAX_WHOLE. */
function digitsOf(digits: string | undefined): number | undefined {
  const number = digits === undefined ? Number.NaN : Number(digits);
  return Number.isSafeInteger(number) ? number : undefined;
}

/**
 * The whole number a value spells - a number with a whole value, or ASCII digits with white space
 * around them at most - up to MAX_WHOLE; undefined when it spells none: a sign, an underscore, a
 * point or an exponent in text, a digit of another script, a boolean.
 */
export function wholeNumber(value: unknown): number | undefined {
  return digitsOf(WHOLE.exec(numberText(value) ?? '')?.[1]);
}

/**
 * Milliseconds from a whole number of seconds, or from such a number and, right after it, one of
 * `ms`, `s`, `m`, `h`, `d` - up to MAX_WHOLE milliseconds; undefined when the value is neither.
 */
export function durationMs(value: unknown): number | undefined {
  const match = DURATION.exec(numberText(value) ?? '');
  const count = digitsOf(match?.[1]);
  if (count === undefined) {
    return undefined;
  }
  const ms = count * UNIT_MS[match?.[2] ?? 's'];
  return Number.isSafeInteger(ms) ? ms : undefined;
}

/**
 * A timer's delay, capped at the longest one a timer holds: a delay that comes from outside - a
 * caller's `x-ttl`, a stream's idle allowance - waits that long instead of not at all.
 */
export function timerMs(ms: number): number {
  return Math.min(ms, MAX_TIMER_MS);
}

/**
 * What a switch is set to: the boolean, or the text `true` or `false` in any letter case; no value
 * and an empty one are the default. Undefined for any other value - it is never read as off.
 */
export function switchValue(value: unknown, defaultValue: boolean): boolean | undefined {
  if (value === undefined || value === null || value === '') {
    return defaultValue;
  }
  if (typeof value === 'boolean') {
    return value;
  }
  const lowered = typeof value === 'string' ? value.toLowerCase() : '';
  return lowered === 'true' || lowered === 'false' ? lowered === 'true' : undefined;
}

let reporting = false;

/**
 * Log a reference that leads back to a key being resolved, as the engine logs it. The logger reads
 * its own settings here: a loop in one of those is met again while the line is written, and is
 * logged once.
 */
function reportLoop(name: string): void {
  if (reporting) {
    return;
  }
  reporting = true;
  try {
    getLogger('mercury.config').warn(`Config loop for '${name}' detected`);
  } finally {
    reporting = false;
  }
}

/** The leaves of a document tree under their dotted keys; a float stays a `YamlFloat`, for its text. */
function flatten(prefix: string, node: unknown, out: Map<string, unknown>): void {
  if (node instanceof Map) {
    for (const [k, v] of node) {
      const key = keyText(k);
      flatten(prefix ? `${prefix}.${key}` : key, v, out);
    }
  } else {
    out.set(prefix, node instanceof YamlFloat ? node : plain(node));
  }
}

function parseProperties(text: string): Map<string, unknown> {
  const result = new Map<string, unknown>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const idx = line.indexOf('=');
    result.set(line.slice(0, idx).trim(), line.slice(idx + 1).trim());
  }
  return result;
}

export class AppConfig {
  private store = new Map<string, unknown>();
  private readonly overrides: Map<string, unknown>;
  /**
   * The configuration file loaded (an explicit path as given, else the absolute
   * path of the file found next to the application file), or 'none'.
   */
  readonly source: string;
  /**
   * The resources folder companion files (app-log-context.yaml) share with the
   * configuration file - beside an explicit file, else next to the application
   * file; undefined when there is neither.
   */
  readonly resourcesDir?: string;

  /**
   * The application file's folder - the `appDir` given (the CLI passes the application file's),
   * else the folder of the script Node ran; undefined in an interactive session. The `resources`
   * folder and the static content folder are resolved under it.
   */
  readonly appDir?: string;

  /**
   * `path` names the configuration file explicitly; otherwise the file is one of
   * DEFAULT_CANDIDATES under `appDir` - the application file's folder, defaulting
   * to the folder of the script Node ran. The working directory is never searched.
   */
  constructor(path?: string, argv?: string[], appDir?: string) {
    this.overrides = parseDArgs(argv ?? process.argv.slice(2));
    this.appDir = appDir ?? mainScriptDir();
    let loaded = 'none';
    if (path) {
      if (!isFile(path)) {
        throw new Error(`Configuration file not found - ${path}`);
      }
      this.load(path);
      loaded = path;
      this.resourcesDir = dirname(resolve(path));
    } else {
      const folder = appDir ?? mainScriptDir();
      if (folder) {
        this.resourcesDir = join(folder, RESOURCES_FOLDER);
        for (const candidate of DEFAULT_CANDIDATES) {
          const probe = join(folder, candidate);
          if (isFile(probe)) {
            this.load(probe);
            loaded = probe;
            break;
          }
        }
      }
    }
    this.source = loaded;
  }

  private load(path: string): void {
    const text = fs.readFileSync(path, 'utf-8');
    if (path.endsWith('.yml') || path.endsWith('.yaml')) {
      const tree = readYaml(text);
      const flat = new Map<string, unknown>();
      // a document that is not a mapping - an empty file, a list, a lone scalar - has no keys
      flatten('', tree instanceof Map ? tree : new Map(), flat);
      this.store = flat;
    } else {
      this.store = parseProperties(text);
    }
  }

  /** Runtime override, checked first on every read (f:setConfig analog). */
  set(key: string, value: unknown): void {
    if (!key?.trim()) {
      throw new Error('Config key must not be empty');
    }
    this.overrides.set(key, value);
  }

  /**
   * A key's value as it was given - an override first, then the file's; `MISSING` when neither
   * carries the key, and when the one that does carries no value: a key written without one
   * (`key:`, a YAML null) reads as a key that is not there, as in the Java engine, and an override
   * set to null or undefined clears the key rather than uncovering the file's.
   */
  private stored(key: string): unknown {
    const value = this.overrides.has(key) ? this.overrides.get(key) : this.store.get(key);
    return value ?? MISSING;
  }

  /** A key's value with its references resolved, a float of the file still a `YamlFloat`. */
  private read(key: string, defaultValue: unknown): unknown {
    const value = this.stored(key);
    if (value === MISSING) {
      return defaultValue;
    }
    if (typeof value !== 'string') {
      return value;
    }
    // an override's value resolves references the way a file value does, so a credential
    // may be given as -Dkey='${ENV_VAR}' and never appear in the process list
    const resolved = this.substitute(value, defaultValue, [key]);
    // a value its references leave empty is no value, as in the Java engine - '${NAME:}' is the
    // idiom for an optional setting; an empty text written as one (key: '') stays one
    return resolved === '' && HAS_REF.test(value) ? defaultValue : resolved;
  }

  get(key: string, defaultValue: unknown = undefined): unknown {
    return unwrap(this.read(key, defaultValue));
  }

  getProperty(key: string, defaultValue?: string): string | undefined {
    const value = this.read(key, defaultValue);
    return value === undefined || value === null ? undefined : propertyText(value);
  }

  /**
   * Resolve ${ENV:default} substitution in a text value - the same rules as
   * configuration values (used by companion config files such as
   * app-log-context.yaml).
   */
  resolveText(value: string): unknown {
    return unwrap(this.substitute(value, undefined, []));
  }

  /**
   * A text value with its references resolved, as text - what `getProperty` returns for a key
   * that holds it; undefined when the whole value is a reference that resolves to nothing (used
   * for `rest.yaml`, whose values are text).
   */
  resolveProperty(value: string): string | undefined {
    const resolved = this.substitute(value, undefined, []);
    return resolved === undefined || resolved === null ? undefined : propertyText(resolved);
  }

  exists(key: string): boolean {
    return this.overrides.has(key) || this.store.has(key);
  }

  /**
   * `value` with its references resolved; `seen` names the keys being resolved on the way here,
   * which is how a reference that leads back to one of them is told.
   */
  private substitute(value: string, defaultValue: unknown, seen: readonly string[]): unknown {
    const whole = WHOLE_REF.exec(value.trim());
    if (whole) {
      const resolved = this.resolveRef(whole[1], seen);
      return resolved === undefined ? defaultValue : resolved;
    }
    return value.replace(REF, (_m, ref: string) => {
      const resolved = this.resolveRef(ref, seen);
      return resolved === undefined || resolved === null ? '' : propertyText(resolved);
    });
  }

  /**
   * What `${name:default}` stands for, in the engine's order: the environment variable, then the
   * key of that name as a key is read - an override before the file's value - then the default. A
   * reference that leads back to a key being resolved is a loop: it is logged, as the engine logs
   * it, and has no value, so its default stands.
   */
  private resolveRef(ref: string, seen: readonly string[]): unknown {
    const idx = ref.indexOf(':');
    const name = (idx === -1 ? ref : ref.slice(0, idx)).trim();
    const fallback = idx === -1 ? undefined : ref.slice(idx + 1);
    // the environment's own variables only: `in` would also find what every object inherits
    if (Object.hasOwn(process.env, name)) {
      return process.env[name];
    }
    const base = name ? this.stored(name) : MISSING;
    if (base === MISSING) {
      return fallback;
    }
    if (seen.includes(name)) {
      reportLoop(name);
      return fallback;
    }
    if (typeof base === 'string' && HAS_REF.test(base)) {
      const resolved = this.substitute(base, undefined, [...seen, name]);
      // a key its own references leave without a value, or empty, is read as a key is: it has
      // none, so the default of the reference to it stands
      return resolved === undefined || resolved === null || resolved === '' ? fallback : resolved;
    }
    return base;
  }
}

let instance: AppConfig | undefined;

/**
 * The shared AppConfig singleton (created on first use - a direct `node app.mjs`
 * run resolves its resources folder next to the script).
 */
export function appConfig(): AppConfig {
  instance ??= new AppConfig();
  return instance;
}

/**
 * Replace the shared AppConfig (used by the CLI before startup, with the
 * application file's folder as `appDir`).
 */
export function loadConfig(path?: string, appDir?: string): AppConfig {
  instance = new AppConfig(path, undefined, appDir);
  return instance;
}
