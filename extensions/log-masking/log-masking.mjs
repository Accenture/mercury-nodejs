/**
 * Log masking - an elective filter for the pack's logger.
 *
 * It applies the rules of a log-masking.yaml file to a line before the pack's writer writes it: to
 * a line's message, and to each text value of a structured message such as a trace record. The
 * Node.js twin of the Java engine's extensions/log-masking and of the Rust engine's
 * mercury-log-masking crate, with the same rule file (RFC-0019 in mercury-composable).
 *
 * Adopt it in an application: copy this file next to the application file and a rule file into its
 * resources folder, and call install() before the application's functions load:
 *
 *   import { install } from './log-masking.mjs';
 *
 *   install();
 *
 * Nothing is filtered until an application does so. The module is a best effort that an
 * installation chooses, extends or replaces: it masks what its rules match and nothing else, and
 * the rules are the installation's - sample/log-masking.yaml is a sample to start from.
 *
 * What it does not reach: the context block of the JSON formats, which the writer adds after the
 * filter; a line that a library prints without the logger; the trace export of the OpenTelemetry
 * forwarder and the transcript audit store, which do not pass through the logger.
 */
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { appConfig, getLogger, getLogWriter, parseYaml, setLogWriter } from 'mercury-composable';

const log = getLogger('log-masking');

/**
 * Where the rule file is read from when the application names no other place: the resources
 * folder next to the application file.
 */
export const DEFAULT_LOCATION = 'classpath:/log-masking.yaml';
/** The bound on the text a pattern runs against when the rule file gives none. */
export const DEFAULT_MAX_LENGTH = 8192;

const DEFAULT_REPLACEMENT = '***';
const PREFIX = 'log-masking: ';
const CLASSPATH = 'classpath:';
const FILEPATH = 'file:';
const MASKING = 'masking';
const MAX_LENGTH = 'max.length';
const RULES = 'rules';
const NAME = 'name';
const PATTERN = 'pattern';
const REPLACEMENT = 'replacement';
const IGNORE_CASE = 'ignore.case';
const SECTION_KEYS = [MAX_LENGTH, RULES];
const RULE_KEYS = [NAME, PATTERN, REPLACEMENT, IGNORE_CASE];
const MAX_DEPTH = 64;
const DEPTH_MARK = `[log-masking: nested deeper than ${MAX_DEPTH} levels]`;
const UNREAD_MARK = '[log-masking: this line could not be read]';
// the largest bound: what the other runtimes hold in a signed 32-bit integer
const MAX_BOUND = 2147483647;

/** A rule file that cannot be used. Its text names the key at fault. */
export class MaskingError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MaskingError';
  }
}

/** A map as a rule file and a structured message hold one: an object that is no list and no class instance. */
function isMap(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Where a text of more than `maxLength` characters, counted as Unicode code points, is cut; -1 for a text within the bound. */
function cutIndex(text, maxLength) {
  // a text has at most as many characters as it has UTF-16 units, so a short one is not counted
  if (text.length <= maxLength) return -1;
  let units = 0;
  let points = 0;
  while (units < text.length) {
    if (points === maxLength) return units;
    // a character above the basic plane is a surrogate pair, two units; a surrogate without its
    // pair is read as itself, one unit
    units += text.codePointAt(units) > 0xffff ? 2 : 1;
    points += 1;
  }
  return -1;
}

/** One rule: what its pattern matches - or its first group only - becomes the replacement. */
class Rule {
  constructor(name, pattern, ignoreCase, replacement) {
    this.name = name;
    this.source = pattern;
    this.ignoreCase = ignoreCase;
    this.replacement = replacement;
    // g for every match, d for the place of the first group
    this.regex = new RegExp(pattern, ignoreCase ? 'gdi' : 'gd');
    // the pattern with an empty alternative matches an empty text: the result counts the groups
    this.grouped = new RegExp(`${pattern}|`).exec('').length > 1;
  }

  /**
   * A pattern that this runtime cannot run on a text - it ran out of stack, say - must not fail the
   * code that logged the line, and the text that the rule could not read is not written.
   */
  apply(text) {
    try {
      return this.replace(text);
    } catch {
      return `[log-masking: the rule '${this.name}' could not read this text]`;
    }
  }

  replace(text) {
    let written;
    let last = 0;
    for (const match of text.matchAll(this.regex)) {
      let start;
      let end;
      if (this.grouped) {
        const span = match.indices[1];
        // the group took no part in this match
        if (!span) continue;
        [start, end] = span;
      } else {
        start = match.index;
        end = start + match[0].length;
      }
      // the span holds no characters
      if (start < last || start === end) continue;
      written ??= [];
      written.push(text.slice(last, start), this.replacement);
      last = end;
    }
    if (!written) return text;
    written.push(text.slice(last));
    return written.join('');
  }

  toString() {
    return `${this.name}|${this.source}|${IGNORE_CASE}=${this.ignoreCase}|${this.replacement}`;
  }
}

/**
 * The rules of a log-masking.yaml file, and what they do to a text and to a structured message.
 *
 * A rule replaces what its pattern matches or, when the pattern has a capture group, its first
 * group only, so that a rule can keep a name and mask its value. A match in which that group took
 * no part, and a span of no characters, are left as they are. The replacement is a literal text.
 * The rules are applied in the file's order, each to the result of the one before.
 *
 * A text of more than max.length characters is cut at that length before the rules read it, and a
 * mark follows what is written: what the rules did not read is not written as if they had.
 */
export class MaskingRules {
  #rules;
  #cutMark;

  constructor(rules, maxLength) {
    this.#rules = rules;
    this.maxLength = maxLength;
    this.#cutMark = ` [log-masking: cut at ${maxLength} characters]`;
  }

  /**
   * Read a rule file: classpath: is the resources folder next to the application file, file: a
   * path. Throws MaskingError when the file is not there, is not a YAML document, or holds a rule
   * that cannot be used.
   */
  static load(location) {
    const place = (location ?? '').trim() || DEFAULT_LOCATION;
    const origin = `${PREFIX}${place}: `;
    const text = read(place, origin);
    let document;
    try {
      document = parseYaml(text);
    } catch (e) {
      const line = e?.linePos?.[0]?.line;
      // the library's text holds the place and a frame of the file after its first sentence
      const problem = String(e?.message ?? e).split('\n', 1)[0].replace(/ at line \d+, column \d+:?$/, '');
      throw new MaskingError(`${origin}the rule file is not a YAML document - ${problem}` +
        (line === undefined ? '' : ` (line ${line})`));
    }
    return parse(document, origin);
  }

  /** The rules from the content of a rule file: a map that holds the masking section. */
  static of(file) {
    return parse(file, PREFIX);
  }

  /**
   * Apply the rules to a text - a line's message or a text value of a structured message. The same
   * text comes back when no rule changed it.
   */
  mask(text) {
    if (!text) return text;
    const cut = cutIndex(text, this.maxLength);
    let current = cut === -1 ? text : text.slice(0, cut);
    for (const rule of this.#rules) {
      current = rule.apply(current);
    }
    return cut === -1 ? current : current + this.#cutMark;
  }

  /**
   * Apply the rules to the text values of a structured message, at any depth. The keys, and the
   * values that are no text, map or list, are left as they are. The same object comes back when no
   * rule changed a value, and a copy otherwise: the message that the application logged is never
   * changed.
   */
  maskValues(message) {
    return this.#value(message, 0);
  }

  #value(value, depth) {
    if (typeof value === 'string') return this.mask(value);
    if (Array.isArray(value)) return depth >= MAX_DEPTH ? DEPTH_MARK : this.#list(value, depth);
    if (isMap(value)) return depth >= MAX_DEPTH ? DEPTH_MARK : this.#map(value, depth);
    return value;
  }

  #map(value, depth) {
    let copy;
    for (const [key, before] of Object.entries(value)) {
      const after = this.#value(before, depth + 1);
      if (after !== before) {
        copy ??= { ...value };
        copy[key] = after;
      }
    }
    return copy ?? value;
  }

  #list(value, depth) {
    let copy;
    for (let at = 0; at < value.length; at += 1) {
      const after = this.#value(value[at], depth + 1);
      if (after !== value[at]) {
        copy ??= [...value];
        copy[at] = after;
      }
    }
    return copy ?? value;
  }

  /** The number of rules. */
  get size() {
    return this.#rules.length;
  }

  /** The rules as they were read, on one line: two sets of rules are the same when this is. */
  toString() {
    return `${MAX_LENGTH}=${this.maxLength}; ${RULES}=[${this.#rules.join(', ')}]`;
  }
}

/** The file a location names, or undefined when the application file is unknown. */
function pathOf(place) {
  if (place.startsWith(CLASSPATH)) {
    const resources = appConfig().resourcesDir;
    return resources === undefined ? undefined : join(resources, place.slice(CLASSPATH.length).replace(/^\/+/, ''));
  }
  const value = place.startsWith(FILEPATH) ? place.slice(FILEPATH.length) : place;
  if (isAbsolute(value)) return value;
  const appDir = appConfig().appDir;
  return appDir === undefined ? undefined : join(appDir, value);
}

function read(place, origin) {
  const path = pathOf(place);
  let found = false;
  try {
    found = path !== undefined && statSync(path).isFile();
  } catch {
    found = false;
  }
  if (!found) {
    throw new MaskingError(`${origin}the rule file was not found`);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path));
  } catch (e) {
    const reason = e instanceof TypeError ? 'it is not UTF-8 text' : e?.code ?? 'Error';
    throw new MaskingError(`${origin}the rule file cannot be read - ${reason}`);
  }
}

function parse(document, origin) {
  const section = isMap(document) ? document[MASKING] : undefined;
  if (!isMap(section)) {
    throw new MaskingError(`${origin}'${MASKING}' is missing: the section that holds the rules`);
  }
  refuseOtherKeys(section, SECTION_KEYS, `${origin}'${MASKING}`);
  const maxLength = maxLengthOf(section[MAX_LENGTH], origin);
  const entries = section[RULES];
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new MaskingError(`${origin}'${MASKING}.${RULES}' must hold at least one rule`);
  }
  return new MaskingRules(entries.map((entry, at) => ruleOf(entry, `'${MASKING}.${RULES}[${at}]`, origin)), maxLength);
}

/** A key that is not one of the file's is refused: a rule option with a slip in its name would do nothing. */
function refuseOtherKeys(holder, known, quotedParent) {
  for (const key of Object.keys(holder)) {
    if (!known.includes(key)) {
      throw new MaskingError(`${quotedParent}.${key}' is not a key of this file - the keys here are ${known.join(', ')}`);
    }
  }
}

function maxLengthOf(value, origin) {
  if (value === undefined || value === null) return DEFAULT_MAX_LENGTH;
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_BOUND) return value;
  throw new MaskingError(`${origin}'${MASKING}.${MAX_LENGTH}' must be a whole number of 1 or more`);
}

function ruleOf(entry, key, origin) {
  // key is the quoted key without its closing quote, so that a key of the rule can follow it
  if (!isMap(entry)) {
    throw new MaskingError(`${origin}${key}' is not a rule - a rule has a name and a pattern`);
  }
  refuseOtherKeys(entry, RULE_KEYS, origin + key);
  const name = entry[NAME];
  if (typeof name !== 'string' || !name.trim()) {
    throw new MaskingError(`${origin}${key}' has no name`);
  }
  const named = ` (${name})`;
  const pattern = entry[PATTERN];
  if (typeof pattern !== 'string' || !pattern) {
    throw new MaskingError(`${origin}${key}'${named} has no pattern`);
  }
  const replacement = entry[REPLACEMENT];
  if (replacement !== undefined && replacement !== null && typeof replacement !== 'string') {
    throw new MaskingError(`${origin}${key}.${REPLACEMENT}'${named} must be a text`);
  }
  const ignoreCase = entry[IGNORE_CASE];
  if (ignoreCase !== undefined && ignoreCase !== null && typeof ignoreCase !== 'boolean') {
    throw new MaskingError(`${origin}${key}.${IGNORE_CASE}'${named} must be true or false`);
  }
  try {
    return new Rule(name, pattern, ignoreCase === true, replacement ?? DEFAULT_REPLACEMENT);
  } catch (e) {
    throw new MaskingError(`${origin}${key}'${named} has a pattern that does not compile - ${e?.message ?? e}`);
  }
}

// ---- the filter ----

/**
 * The rules as a writer around another: a line's text is masked after its arguments are rendered,
 * a structured message keeps its shape, and a line that no rule changes is handed on as it is. A
 * filter that fails does not fail the code that logged the line: the line is written as a mark,
 * since what the rules could not read is not written.
 */
export function maskingWriter(rules, inner) {
  return (line) => {
    let message;
    try {
      message = typeof line.message === 'string' ? rules.mask(line.message) : rules.maskValues(line.message);
    } catch {
      message = UNREAD_MARK;
    }
    inner(message === line.message ? line : { ...line, message });
  };
}

// ---- adopting it ----

let installed;

/**
 * Put the rules of a rule file in force: a writer around the pack's, through which every line of
 * the application passes, the trace records included. Call it before the application's functions
 * load. A second call replaces the rules.
 *
 * A rule file that is not there, or that holds a rule which cannot be used, stops the start: the
 * reason is logged by the rule's name and thrown as a MaskingError, which ends an application that
 * does not catch it. A filter that quietly filters nothing is worse than none.
 */
export function install(location = DEFAULT_LOCATION) {
  let rules;
  try {
    rules = MaskingRules.load(location);
  } catch (e) {
    if (e instanceof MaskingError) {
      log.error(`Log masking cannot start - ${e.message}`);
    }
    throw e;
  }
  uninstall();
  const inner = getLogWriter();
  const writer = maskingWriter(rules, inner);
  setLogWriter(writer);
  installed = { inner, writer };
  log.info(`Log masking is in force: ${rules.size} rule(s) of ${location}, max.length ${rules.maxLength}`);
  return rules;
}

/** Take the filter off: the writer that it wrapped is in force again. */
export function uninstall() {
  // the writer in force is always a function, so without an installed filter nothing compares equal
  if (getLogWriter() === installed?.writer) {
    setLogWriter(installed.inner);
  }
  installed = undefined;
}
