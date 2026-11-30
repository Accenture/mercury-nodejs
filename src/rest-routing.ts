/**
 * REST automation, the pure half: the routing table `rest.yaml` declares and the rules of the HTTP
 * edge that need no server - the engines' grammar, keys, messages and error body, never a pack
 * dialect (RFC-0018 in mercury-composable).
 *
 * `rest.yaml` is the router: an entry maps a URL and its methods to a composable function, with CORS,
 * header transforms, an authentication function, a timeout, tracing and static content. This module
 * mirrors the Rust engine's `automation/routing.rs` and the pure rules of its `automation/server.rs`
 * (the Java `RoutingEntry`, `HttpRouter` and `AsyncHttpResponse`): the parser with its load-time
 * refusals, the URL matching with its precedence, the header transforms, the request-body dispatch by
 * content type, the `Accept` negotiation, the payload rendering and the mapping of a reply envelope to
 * an HTTP response. Everything here is pinned by the shared vector file
 * `test/vectors/rest-automation-vectors.json`, byte-identical with the Python pack.
 *
 * What a pack refuses by name, so the grammar itself shows the scope fence: a `flow` binding (`flow:`
 * or `service: http.flow.adapter` - flows run in the engines), the HTTP relay (an `http(s)://`
 * service) and the A/B dual service (a list of two routes). `upload: true` is the pack's bounded form
 * of the engines' streaming upload: the files arrive in the request map, their bytes beside the
 * engines' keys, within `rest.upload.max.bytes` - the multipart body is read by `parseUpload`, the
 * pack's own reader, so both packs take the same parts and refuse the same ones. Deferred as in the
 * Rust port: `custom.content.types`, `mime.types`, XML and request-body streaming.
 */
import type { UploadedFile } from './async-http-request.js';
import { durationMs, parseYaml, switchValue } from './config.js';
import { asText, own, put } from './envelope.js';
import { AppException } from './exceptions.js';

export const ALLOWED_METHODS = ['GET', 'PUT', 'POST', 'DELETE', 'HEAD', 'PATCH'] as const;
export const DEFAULT_TIMEOUT_MS = 30_000;
export const MIN_TIMEOUT_MS = 1_000;
export const MAX_TIMEOUT_MS = 300_000;
// what an entry's timeout is, in the words of its refusal
const TIMEOUT_RULE = 'a duration such as 30s, 2m or 1500ms (seconds, ms, s, m, h, d)';
export const FLOW_ADAPTER = 'http.flow.adapter';
// the engines' built-in default endpoints (platform-core's default-rest.yaml): merged only when the
// application's rest.yaml does not already claim the URL - a user entry always wins
export const DEFAULT_REST_YAML = `
rest:
  - service: "event.api.service"
    methods: ['POST']
    url: "/api/event"
    timeout: 60s
    tracing: true
  - service: "info.actuator.service"
    methods: ['GET']
    url: "/info"
    timeout: 10s
  - service: "routes.actuator.service"
    methods: ['GET']
    url: "/info/routes"
    timeout: 10s
  - service: "env.actuator.service"
    methods: ['GET']
    url: "/env"
    timeout: 10s
  - service: "health.actuator.service"
    methods: ['GET']
    url: "/health"
    timeout: 30s
  - service: "liveness.actuator.service"
    methods: ['GET']
    url: "/livenessprobe"
    timeout: 10s
`;
// the reserved envelope metadata that never reaches the HTTP wire (the engines' protected metadata:
// the my_* keys of the worker's header view)
const PROTECTED_PREFIX = 'my_';
export const HTML_START = '<html><body><pre>\n';
export const HTML_END = '\n</pre></body></html>';
// ---- an upload's multipart body: what a browser's form sends, and the refusal of anything else ----
// an upload's parts are text fields and files: the refusal of a part that is multipart itself
const NESTED_PART = 'Upload takes text fields and files, not a nested multipart part';
// a boundary as RFC 2046 allows one: up to 70 of these characters, the last one not a space
const BOUNDARY = /^[0-9A-Za-z'()+_,\-./:=? ]{0,69}[0-9A-Za-z'()+_,\-./:=?]$/;
// one parameter of a header - ; name="value" or ; name=value, no blank inside the name or beside
// the equals sign - and what may follow the last one
const PARAMETER = /[ \t]*;[ \t]*([^=;" \t]*)=(?:"([^"]*)"|([^;"]*))/y;
const PARAMETERS_END = /^[ \t]*(?:;[ \t]*)?$/;
// the three characters a form escapes in a field name and a filename
const ESCAPED = /%(22|0[AaDd])/g;
const UNESCAPED: Readonly<Record<string, string>> = { 22: '"', '0a': '\n', '0d': '\r' };
// the charsets the extended form of a parameter may name (RFC 5987: name*, filename*), under
// their names in a refusal; and a run of the percent-encoded bytes of its value
const EXTENDED_CHARSETS: Readonly<Record<string, string>> = { 'utf-8': 'UTF-8', 'iso-8859-1': 'ISO-8859-1' };
const PERCENT_BYTES = /(?:%[0-9A-Fa-f]{2})+/g;
// the transfer encodings that leave a part's bytes as they are
const PLAIN_TRANSFER: ReadonlySet<string> = new Set(['7bit', '8bit', 'binary']);
// the charsets a text field may declare, under their names in a refusal
const FIELD_CHARSETS: Readonly<Record<string, string>> = {
  'utf-8': 'UTF-8', utf8: 'UTF-8', 'iso-8859-1': 'ISO-8859-1', 'us-ascii': 'US-ASCII'
};
// text that is UTF-8 or the error thrown, a byte order mark kept as the character it is
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const CRLF = Buffer.from('\r\n');

type Pair = [string, string];

export type Mapping = Record<string, unknown>;

/** A plain map - a YAML mapping, a decoded MsgPack map; never a list, a buffer or a scalar. */
export function isMapping(value: unknown): value is Mapping {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Uint8Array);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * An entry's `timeout` in milliseconds: a whole number of seconds, or such a number and, right
 * after it, one of `ms`, `s`, `m`, `h`, `d` (`30s`, `2m`, `1500ms`), clamped to 1 s - 5 min as the
 * engines clamp it; no value is the default 30 s. Undefined for a value that is no duration: the
 * Java engine reads one as a second without a word, so here the entry is refused.
 */
export function parseTimeout(value: unknown): number | undefined {
  if (value === undefined || value === null) {
    return DEFAULT_TIMEOUT_MS;
  }
  const ms = durationMs(value);
  return ms === undefined ? undefined : Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, ms));
}

function without(headers: Record<string, string>, lowered: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== lowered) {
      put(result, name, value);
    }
  }
  return result;
}

/**
 * A request or response transform of a `headers` block: `keep` retains only the listed names (and
 * takes precedence over `drop`, which is then ignored - the Java engine's rule), else `drop` removes
 * the listed names; then `add` inserts - names matched case-insensitively.
 */
export class HeaderTransform {
  constructor(readonly add: Pair[] = [], readonly drop: string[] = [], readonly keep: string[] = []) {}

  apply(headers: Record<string, string>): Record<string, string> {
    let result: Record<string, string> = { ...headers };
    if (this.keep.length) {
      const kept = new Set(this.keep.map((name) => name.toLowerCase()));
      const filtered: Record<string, string> = {};
      for (const [name, value] of Object.entries(result)) {
        if (kept.has(name.toLowerCase())) {
          put(filtered, name, value);
        }
      }
      result = filtered;
    } else {
      for (const name of this.drop) {
        result = without(result, name.toLowerCase());
      }
    }
    for (const [name, value] of this.add) {
      result = without(result, name.toLowerCase());
      put(result, name, value);
    }
    return result;
  }

  get empty(): boolean {
    return !(this.add.length || this.drop.length || this.keep.length);
  }
}

export interface HeaderInfo {
  id: string;
  request: HeaderTransform;
  response: HeaderTransform;
}

/**
 * A reusable `cors` block: the `options` lines answer the preflight, the `headers` lines ride every
 * normal response; every line is an `Access-Control-*: value`.
 */
export interface CorsInfo {
  id: string;
  options: Pair[];
  headers: Pair[];
}

/**
 * The static-content filter: a function that inspects the static requests matching `path` but not
 * `exclusion` (patterns: exact, `prefix*` or `*suffix`).
 */
export interface SimpleHttpFilter {
  pathList: string[];
  exclusionList: string[];
  service: string;
}

/**
 * The `static-content` block: the pages served with no-cache headers instead of the ETag protocol
 * (the entry pages, by default) and the optional request filter.
 */
export interface StaticContentConfig {
  noCachePages: string[];
  filter?: SimpleHttpFilter;
}

export function defaultStaticContent(): StaticContentConfig {
  return { noCachePages: ['/', '/index.html'], filter: undefined };
}

/** A path against exact, `prefix*` and `*suffix` patterns (the engines' rule). */
export function matchedElement(patterns: string[], path: string): boolean {
  for (const pattern of patterns) {
    if (pattern.endsWith('*')) {
      if (path.startsWith(pattern.slice(0, -1))) {
        return true;
      }
    } else if (pattern.startsWith('*')) {
      if (path.endsWith(pattern.slice(1))) {
        return true;
      }
    } else if (path === pattern) {
      return true;
    }
  }
  return false;
}

function validPatterns(patterns: string[]): boolean {
  for (const pattern of patterns) {
    if (!pattern) {
      return false;
    }
    const stars = pattern.split('*').length - 1;
    if (stars > 1 || (stars === 1 && !(pattern.startsWith('*') || pattern.endsWith('*')))) {
      return false;
    }
  }
  return true;
}

// a URL segment: a case-insensitive literal, a {param} capture, a bare * (any one segment) or a foo*
// prefix; the last two in trailing position let the URL run longer
export type SegmentKind = 'literal' | 'param' | 'any' | 'prefix';
export interface Segment {
  kind: SegmentKind;
  value: string;
}

/** One `rest` entry, parsed. */
export class RouteInfo {
  readonly service: string;
  readonly methods: string[];
  readonly url: string;
  readonly timeoutMs: number;
  readonly cors?: CorsInfo;
  readonly headers?: HeaderInfo;
  readonly authentication?: string;
  readonly tracing: boolean;
  readonly stream: boolean;
  readonly upload: boolean;
  readonly traceIdHeader?: string;
  readonly correlationIdHeader?: string;
  readonly traceparentHeader?: string;
  readonly segments: Segment[];

  constructor(fields: {
    service: string; methods: string[]; url: string; timeoutMs?: number; cors?: CorsInfo; headers?: HeaderInfo;
    authentication?: string; tracing?: boolean; stream?: boolean; upload?: boolean; traceIdHeader?: string;
    correlationIdHeader?: string; traceparentHeader?: string;
  }) {
    this.service = fields.service;
    this.methods = fields.methods;
    this.url = fields.url;
    this.timeoutMs = fields.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.cors = fields.cors;
    this.headers = fields.headers;
    this.authentication = fields.authentication;
    this.tracing = fields.tracing ?? false;
    this.stream = fields.stream ?? false;
    this.upload = fields.upload ?? false;
    this.traceIdHeader = fields.traceIdHeader;
    this.correlationIdHeader = fields.correlationIdHeader;
    this.traceparentHeader = fields.traceparentHeader;
    this.segments = segmentsOf(fields.url);
  }

  get timeoutSeconds(): number {
    return Math.max(1, Math.floor(this.timeoutMs / 1000));
  }

  isOpenEnded(): boolean {
    const last = this.segments.at(-1);
    return last !== undefined && (last.kind === 'any' || last.kind === 'prefix');
  }

  get literalCount(): number {
    return this.segments.filter((segment) => segment.kind === 'literal').length;
  }

  /**
   * The `{param}` values when the segments match this entry (literals and prefixes
   * case-insensitively; a trailing wildcard needs at least one remaining segment), else undefined.
   */
  matchPath(requestSegments: string[]): Record<string, string> | undefined {
    if (this.isOpenEnded()) {
      if (this.segments.length > requestSegments.length) {
        return undefined;
      }
    } else if (this.segments.length !== requestSegments.length) {
      return undefined;
    }
    const params: Record<string, string> = {};
    for (const [index, { kind, value }] of this.segments.entries()) {
      const actual = requestSegments[index];
      if (kind === 'literal') {
        if (actual.toLowerCase() !== value) {
          return undefined;
        }
      } else if (kind === 'prefix') {
        if (!actual.toLowerCase().startsWith(value)) {
          return undefined;
        }
      } else if (kind === 'param') {
        put(params, value, actual);
      }
    }
    return params;
  }
}

export interface AssignedRoute {
  info: RouteInfo;
  pathParams: Record<string, string>;
}

function segmentsOf(url: string): Segment[] {
  const segments: Segment[] = [];
  for (const part of url.split('/').filter((p) => p.length > 0)) {
    if (part.startsWith('{') && part.endsWith('}') && part.length > 2) {
      segments.push({ kind: 'param', value: part.slice(1, -1) });
    } else if (part === '*') {
      segments.push({ kind: 'any', value: '' });
    } else if (part.endsWith('*')) {
      segments.push({ kind: 'prefix', value: part.slice(0, -1).toLowerCase() });
    } else {
      segments.push({ kind: 'literal', value: part.toLowerCase() });
    }
  }
  return segments;
}

/**
 * A possibly dotted key: the direct key first, then the nested maps a YAML author may have written
 * (`trace: {id: {header: ...}}`) - the engines' ConfigReader rule.
 */
function lookup(entry: Mapping, key: string): unknown {
  if (key in entry) {
    return entry[key];
  }
  let current: unknown = entry;
  for (const part of key.split('.')) {
    if (!isMapping(current) || !(part in current)) {
      return undefined;
    }
    current = current[part];
  }
  return current;
}

/** Python's str.partition on the first separator: [before, found, after]. */
function partition(line: string, separator: string): [string, boolean, string] {
  const at = line.indexOf(separator);
  return at === -1 ? [line, false, ''] : [line.slice(0, at), true, line.slice(at + separator.length)];
}

function parseHeaderLines(lines: unknown, corsId: string, kind: string): Pair[] {
  const out: Pair[] = [];
  if (!Array.isArray(lines)) {
    return out;
  }
  for (const line of lines) {
    if (typeof line !== 'string') {
      continue;
    }
    const [rawName, found, value] = partition(line, ':');
    if (!found) {
      throw new AppException(400, `cors '${corsId}' ${kind} line '${line}' is not 'name: value'`);
    }
    const name = rawName.trim();
    if (!name.toLowerCase().startsWith('access-control-')) {
      throw new AppException(400, `cors '${corsId}' ${kind} line '${name}' must be an Access-Control-* header`);
    }
    out.push([name, value.trim()]);
  }
  return out;
}

function parseCorsBlocks(section: unknown): Map<string, CorsInfo> {
  const blocks = new Map<string, CorsInfo>();
  if (!Array.isArray(section)) {
    return blocks;
  }
  for (const entry of section) {
    if (!isMapping(entry)) {
      continue;
    }
    const corsId = text(entry.id);
    if (corsId === undefined) {
      throw new AppException(400, "cors block missing 'id'");
    }
    blocks.set(corsId, {
      id: corsId,
      options: parseHeaderLines(entry.options, corsId, 'options'),
      headers: parseHeaderLines(entry.headers, corsId, 'headers')
    });
  }
  return blocks;
}

function parseTransform(section: unknown): HeaderTransform {
  const transform = new HeaderTransform();
  if (!isMapping(section)) {
    return transform;
  }
  const add = section.add;
  if (Array.isArray(add)) {
    for (const line of add) {
      if (typeof line === 'string' && line.includes(':')) {
        const [name, , value] = partition(line, ':');
        transform.add.push([name.trim(), value.trim()]);
      }
    }
  }
  for (const [key, target] of [['drop', transform.drop], ['keep', transform.keep]] as const) {
    const names = section[key];
    if (Array.isArray(names)) {
      target.push(...names.filter((name): name is string => typeof name === 'string'));
    }
  }
  return transform;
}

function parseHeaderBlocks(section: unknown): Map<string, HeaderInfo> {
  const blocks = new Map<string, HeaderInfo>();
  if (!Array.isArray(section)) {
    return blocks;
  }
  for (const entry of section) {
    if (!isMapping(entry)) {
      continue;
    }
    const headerId = text(entry.id);
    if (headerId === undefined) {
      throw new AppException(400, "headers block missing 'id'");
    }
    blocks.set(headerId, {
      id: headerId, request: parseTransform(entry.request), response: parseTransform(entry.response)
    });
  }
  return blocks;
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

/** The `filter` block of `static-content`: the path list, then the service, then the patterns' syntax. */
function parseStaticFilter(filterSection: unknown): SimpleHttpFilter {
  const paths = isMapping(filterSection) ? filterSection.path : undefined;
  if (!Array.isArray(paths)) {
    throw new AppException(400, 'static-content.filter.path must be a list');
  }
  const pathList = strings(paths);
  const service = isMapping(filterSection) ? text(filterSection.service) : undefined;
  if (service === undefined) {
    throw new AppException(400, 'static-content.filter.service is required');
  }
  const exclusionList = isMapping(filterSection) ? strings(filterSection.exclusion) : [];
  if (!pathList.length || !validPatterns(pathList) || !validPatterns(exclusionList)) {
    throw new AppException(400, 'static-content.filter path/exclusion has invalid syntax');
  }
  return { pathList, exclusionList, service };
}

function parseStaticContent(data: Mapping): StaticContentConfig {
  const result = defaultStaticContent();
  const section = data['static-content'];
  if (!isMapping(section)) {
    return result;
  }
  if ('no-cache-pages' in section) {
    const listed = strings(section['no-cache-pages']);
    if (!listed.length || !validPatterns(listed)) {
      throw new AppException(400, 'static-content.no-cache-pages has invalid syntax');
    }
    result.noCachePages = listed;
  }
  if ('filter' in section) {
    result.filter = parseStaticFilter(section.filter);
  }
  return result;
}

/** An entry's `service`: one route - never the A/B pair, the HTTP relay or a flow binding (the scope fence). */
function parseService(index: number, entry: Mapping): string {
  const serviceValue = lookup(entry, 'service');
  if (Array.isArray(serviceValue)) {
    throw new AppException(400,
      `rest[${index}] service must be a single route - the A/B dual service is not available in a language pack`);
  }
  const service = text(serviceValue);
  if (service === undefined) {
    throw new AppException(400, `rest[${index}] missing 'service'`);
  }
  const lowered = service.toLowerCase();
  if (lowered.startsWith('http://') || lowered.startsWith('https://')) {
    throw new AppException(400, `rest[${index}] HTTP relay is not available in a language pack (service '${service}')`);
  }
  const flow = text(lookup(entry, 'flow'));
  if (flow !== undefined || lowered === FLOW_ADAPTER) {
    const binding = flow !== undefined ? `flow '${flow}'` : `service '${service}'`;
    throw new AppException(400,
      `rest[${index}] flow binding is not available in a language pack - flows run in the engines (${binding})`);
  }
  return service;
}

/** An entry's `methods`: a list of the allowed names, in upper case. */
function parseMethods(index: number, entry: Mapping): string[] {
  const rawMethods = lookup(entry, 'methods');
  if (!Array.isArray(rawMethods)) {
    throw new AppException(400, `rest[${index}] missing 'methods' list`);
  }
  const methods: string[] = [];
  for (const raw of rawMethods) {
    const method = text(raw);
    if (method === undefined) {
      throw new AppException(400, `rest[${index}] method must be text`);
    }
    const upper = method.toUpperCase();
    if (!(ALLOWED_METHODS as readonly string[]).includes(upper)) {
      const allowed = ALLOWED_METHODS.map((m) => `"${m}"`).join(', ');
      throw new AppException(400, `rest[${index}] invalid method '${upper}' (allowed: [${allowed}])`);
    }
    methods.push(upper);
  }
  return methods;
}

/**
 * A boolean of an entry - `tracing`, `stream`, `upload` - read as the Java engine reads it: `true`
 * turns it on, the boolean or the text in any letter case, which is what a `${NAME:default}`
 * reference resolves to; `false`, no value and an empty one leave it off. The engine reads any
 * other value as off without a word, which is how a flag meant to be on stays off - so here it
 * fails the load, by the entry and the flag.
 */
function parseFlag(index: number, entry: Mapping, key: string): boolean {
  const flag = switchValue(lookup(entry, key), false);
  if (flag === undefined) {
    throw new AppException(400, `rest[${index}] '${key}' must be true or false`);
  }
  return flag;
}

/**
 * One `rest` entry. Its faults are reported in this order, the first one found failing the load:
 * the service, the url, the methods, then the cors and the headers reference, then the timeout,
 * then the flags - tracing, stream, upload.
 */
function parseRoute(index: number, entry: Mapping, corsBlocks: Map<string, CorsInfo>,
                    headerBlocks: Map<string, HeaderInfo>): RouteInfo {
  const service = parseService(index, entry);
  const url = text(lookup(entry, 'url'));
  if (url === undefined) {
    throw new AppException(400, `rest[${index}] missing 'url'`);
  }
  const methods = parseMethods(index, entry);
  let cors: CorsInfo | undefined;
  const corsId = text(lookup(entry, 'cors'));
  if (corsId !== undefined) {
    cors = corsBlocks.get(corsId);
    if (cors === undefined) {
      throw new AppException(400, `rest[${index}] unknown cors id '${corsId}'`);
    }
  }
  let headers: HeaderInfo | undefined;
  const headersId = text(lookup(entry, 'headers'));
  if (headersId !== undefined) {
    headers = headerBlocks.get(headersId);
    if (headers === undefined) {
      throw new AppException(400, `rest[${index}] unknown headers id '${headersId}'`);
    }
  }
  const timeoutMs = parseTimeout(lookup(entry, 'timeout'));
  if (timeoutMs === undefined) {
    throw new AppException(400, `rest[${index}] 'timeout' must be ${TIMEOUT_RULE}`);
  }
  return new RouteInfo({
    service, methods, url,
    timeoutMs,
    cors, headers,
    authentication: text(lookup(entry, 'authentication')),
    tracing: parseFlag(index, entry, 'tracing'),
    stream: parseFlag(index, entry, 'stream'),
    upload: parseFlag(index, entry, 'upload'),
    traceIdHeader: text(lookup(entry, 'trace.id.header')),
    correlationIdHeader: text(lookup(entry, 'correlation.id.header')),
    traceparentHeader: text(lookup(entry, 'traceparent.header'))
  });
}

/**
 * Every string of a loaded YAML document through the configuration's `${ENV:default}` substitution
 * (the engines resolve `${api.origin:*}` in a cors line the same way).
 */
export function substituteValues(data: unknown, resolve: (value: string) => unknown): unknown {
  if (typeof data === 'string') {
    const resolved = resolve(data);
    if (resolved === undefined || resolved === null) {
      return data;
    }
    return typeof resolved === 'string' ? resolved : asText(resolved);
  }
  if (Array.isArray(data)) {
    return data.map((item) => substituteValues(item, resolve));
  }
  if (isMapping(data)) {
    const out: Mapping = {};
    for (const [key, value] of Object.entries(data)) {
      put(out, key, substituteValues(value, resolve));
    }
    return out;
  }
  return data;
}

const pathSegments = (path: string): string[] => path.split('/').filter((s) => s.length > 0);

/** The parsed routing table (the engines' `RoutingEntry`). */
export class RoutingTable {
  constructor(public routes: RouteInfo[] = [],
              public staticContent: StaticContentConfig = defaultStaticContent()) {}

  /**
   * Load and validate a `rest.yaml` document (a parsed YAML mapping). An invalid entry fails the
   * load with the engines' message - a misconfigured endpoint is a startup error.
   */
  static load(data: unknown): RoutingTable {
    if (!isMapping(data)) {
      throw new AppException(400, 'rest.yaml text must be a YAML mapping');
    }
    const corsBlocks = parseCorsBlocks(data.cors);
    const headerBlocks = parseHeaderBlocks(data.headers);
    const entries = data.rest;
    if (!Array.isArray(entries)) {
      throw new AppException(400, "rest.yaml has no 'rest' section");
    }
    const routes: RouteInfo[] = [];
    for (const [index, entry] of entries.entries()) {
      if (!isMapping(entry)) {
        throw new AppException(400, `rest[${index}] is not a map`);
      }
      routes.push(parseRoute(index, entry, corsBlocks, headerBlocks));
    }
    return new RoutingTable(routes, parseStaticContent(data));
  }

  static fromYamlText(yamlText: string): RoutingTable {
    return RoutingTable.load(parseYaml(yamlText));
  }

  hasUrl(url: string): boolean {
    const lowered = url.toLowerCase();
    return this.routes.some((route) => route.url.toLowerCase() === lowered);
  }

  addRoute(route: RouteInfo): void {
    this.routes.push(route);
  }

  /** The engines' default endpoints, added when the file does not claim their URLs. */
  mergeDefaults(): void {
    for (const route of RoutingTable.fromYamlText(DEFAULT_REST_YAML).routes) {
      if (!this.hasUrl(route.url)) {
        this.addRoute(route);
      }
    }
  }

  /**
   * Drop every entry whose service is not registered, the engines' load-time rule (`Skip [GET]
   * /api/x - Service x not available`): an entry whose function was left out must not become a live
   * URL. Returns the skipped `["[methods]", url, service]` for the log.
   */
  retainAvailable(isRegistered: (service: string) => boolean): Array<[string, string, string]> {
    const skipped: Array<[string, string, string]> = [];
    const kept: RouteInfo[] = [];
    for (const route of this.routes) {
      if (isRegistered(route.service)) {
        kept.push(route);
      } else {
        skipped.push([`[${route.methods.join(', ')}]`, route.url, route.service]);
      }
    }
    this.routes = kept;
    return skipped;
  }

  /**
   * The entry a request matches: every segment must match; a non-wildcard entry beats a wildcard
   * one, then more literal segments win. `OPTIONS` matches any entry (the CORS preflight is
   * auto-added per the grammar).
   */
  find(method: string, path: string): AssignedRoute | undefined {
    const segments = pathSegments(path);
    let best: { literals: number; wildcard: boolean; assigned: AssignedRoute } | undefined;
    for (const info of this.routes) {
      if (method !== 'OPTIONS' && !info.methods.includes(method)) {
        continue;
      }
      const params = info.matchPath(segments);
      if (params === undefined) {
        continue;
      }
      const literals = info.literalCount;
      const wildcard = info.isOpenEnded();
      if (best === undefined || (!wildcard && best.wildcard) ||
          (wildcard === best.wildcard && literals > best.literals)) {
        best = { literals, wildcard, assigned: { info, pathParams: params } };
      }
    }
    return best?.assigned;
  }

  /** True when the path matches some entry regardless of method - a known path under a wrong method is 405, never 404. */
  pathMatchesAnyMethod(path: string): boolean {
    const segments = pathSegments(path);
    return this.routes.some((info) => info.matchPath(segments) !== undefined);
  }
}

// ---- the pure rules of the edge ----

const HEX = /^[0-9A-Fa-f]{2}$/;

/**
 * Percent-decoding with `+` as a space, for path and query values - Python's `unquote_plus`: a `%`
 * not followed by two hex digits stays literal, an invalid UTF-8 sequence becomes U+FFFD.
 */
export function urlDecode(value: string): string {
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (char === '%' && HEX.test(value.slice(i + 1, i + 3))) {
      bytes.push(Number.parseInt(value.slice(i + 1, i + 3), 16));
      i += 2;
    } else if (char === '+') {
      bytes.push(0x20);
    } else {
      bytes.push(...encoder.encode(char));
    }
  }
  return Buffer.from(bytes).toString('utf-8');
}

export type QueryValues = Record<string, string | string[]>;

/** Query parameters: one occurrence is a string, a repeated key becomes a list (the engines keep every value). */
export function parseQuery(queryText: string): QueryValues {
  const query: QueryValues = {};
  for (const pair of queryText.split('&').filter((p) => p.length > 0)) {
    const [rawName, , rawValue] = partition(pair, '=');
    const name = urlDecode(rawName);
    const value = urlDecode(rawValue);
    const existing = own(query, name);
    if (existing === undefined) {
      put(query, name, value);
    } else if (Array.isArray(existing)) {
      existing.push(value);
    } else {
      put(query, name, [existing, value]);
    }
  }
  return query;
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) {
    return cookies;
  }
  for (const item of header.split(';')) {
    const [name, found, value] = partition(item, '=');
    if (found) {
      put(cookies, name.trim(), value.trim());
    }
  }
  return cookies;
}

/** The content type without a `;charset=...` suffix; the value matched case-sensitively. */
export function baseContentType(contentType: string | undefined): string | undefined {
  if (contentType === undefined) {
    return undefined;
  }
  return partition(contentType, ';')[0].trim();
}

const invalidUpload = (reason: string): AppException => new AppException(400, `Invalid multipart body - ${reason}`);

const isBlank = (character: string): boolean => character === ' ' || character === '\t';

/** Text without the blanks - spaces and tabs - around it. */
function trimBlanks(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && isBlank(text[start])) {
    start += 1;
  }
  while (end > start && isBlank(text[end - 1])) {
    end -= 1;
  }
  return text.slice(start, end);
}

/**
 * The parameters of a header after its first value - `; name="a"; filename=b` - under their names
 * in lower case, the first of a name standing: a value in double quotes runs to the next one, a
 * bare value to the next semicolon. Undefined when the text is anything else.
 */
function parameters(text: string): Map<string, string> | undefined {
  const found = new Map<string, string>();
  let at = 0;
  for (;;) {
    PARAMETER.lastIndex = at;
    const match = PARAMETER.exec(text);
    if (match === null) {
      break;
    }
    const name = match[1].toLowerCase();
    if (!found.has(name)) {
      found.set(name, match[2] ?? trimBlanks(match[3]));
    }
    at = PARAMETER.lastIndex;
  }
  return PARAMETERS_END.test(text.slice(at)) ? found : undefined;
}

/**
 * A part's header as its first value, in lower case, and its parameters; a header the part does
 * not carry is an empty value without parameters.
 */
function headerParameters(headers: Map<string, string>, name: string): [string, Map<string, string>] {
  const [first, found, rest] = partition(headers.get(name) ?? '', ';');
  const params = parameters(found ? `;${rest}` : '');
  if (params === undefined) {
    throw invalidUpload("a part's header parameters are malformed");
  }
  return [trimBlanks(first).toLowerCase(), params];
}

/** The boundary the request's content type declares, as the bytes the body is delimited by. */
function boundaryOf(contentType: string | undefined): Buffer {
  const [, found, rest] = partition(contentType ?? '', ';');
  const boundary = parameters(found ? `;${rest}` : '')?.get('boundary') ?? '';
  if (!BOUNDARY.test(boundary)) {
    throw invalidUpload('the content type declares no boundary');
  }
  return Buffer.from(boundary, 'latin1');
}

/**
 * Where the first delimiter starts: at the first byte, or on a line of its own after a preamble,
 * which is ignored.
 */
function firstDelimiter(body: Buffer, delimiter: Buffer): number {
  if (body.subarray(0, delimiter.length).equals(delimiter)) {
    return 0;
  }
  const at = body.indexOf(Buffer.concat([CRLF, delimiter]));
  if (at === -1) {
    throw invalidUpload('no part is delimited by the boundary the content type declares');
  }
  return at + 2;
}

/**
 * Where the part after a delimiter starts - past blanks and the line end - or -1 when the delimiter
 * is the closing one, with two dashes after it; what follows that is ignored.
 */
function afterDelimiter(body: Buffer, start: number): number {
  let at = start;
  if (body.toString('latin1', at, at + 2) === '--') {
    return -1;
  }
  while (body[at] === 0x20 || body[at] === 0x09) {
    at += 1;
  }
  if (body.toString('latin1', at, at + 2) !== '\r\n') {
    throw invalidUpload('a delimiter is followed by neither a line end nor the closing dashes');
  }
  return at + 2;
}

/**
 * A part's header lines under their names in lower case, the first of a name standing, and where
 * its content starts - after the empty line.
 */
function partHeaders(body: Buffer, start: number): [Map<string, string>, number] {
  const headers = new Map<string, string>();
  let at = start;
  for (;;) {
    const end = body.indexOf(CRLF, at);
    if (end === -1) {
      throw invalidUpload('the closing delimiter is missing');
    }
    if (end === at) {
      return [headers, end + 2];
    }
    let line: string;
    try {
      line = UTF8.decode(body.subarray(at, end));
    } catch {
      throw invalidUpload("a part's headers are not UTF-8");
    }
    const [name, found, value] = partition(line, ':');
    if (!found) {
      throw invalidUpload("a part's header line is not 'name: value'");
    }
    const key = trimBlanks(name).toLowerCase();
    if (!headers.has(key)) {
      headers.set(key, trimBlanks(value));
    }
    at = end + 2;
  }
}

/**
 * A field name or a filename as the form spelt it: a double quote, a line feed and a carriage
 * return arrive as `%22`, `%0A` and `%0D`.
 */
const unescapeName = (text: string): string =>
  text.replace(ESCAPED, (_m, code: string) => UNESCAPED[code.toLowerCase()]);

/**
 * A part's field name and, for a file, its filename - after the part is held against what an upload
 * takes: no part that is multipart itself, a `form-data` disposition with a `name`, and bytes that
 * arrive as they are.
 */
function partNames(headers: Map<string, string>): [string, string | undefined] {
  const declared = (baseContentType(headers.get('content-type')) ?? '').toLowerCase();
  if (declared === 'multipart' || declared.startsWith('multipart/')) {
    throw new AppException(400, NESTED_PART);
  }
  const [disposition, params] = headerParameters(headers, 'content-disposition');
  const name = named(params, 'name');
  if (disposition !== 'form-data' || name === undefined) {
    throw invalidUpload("a part is not 'Content-Disposition: form-data' with a name");
  }
  const transfer = headers.get('content-transfer-encoding');
  if (transfer !== undefined && !PLAIN_TRANSFER.has(transfer.toLowerCase())) {
    throw new AppException(400, 'Upload takes the bytes of a part as they are, not a'
      + ` Content-Transfer-Encoding of '${transfer}'`);
  }
  const encoding = headers.get('content-encoding');
  if (encoding !== undefined && encoding.toLowerCase() !== 'identity') {
    throw new AppException(400, 'Upload takes the bytes of a part as they are, not a'
      + ` Content-Encoding of '${encoding}'`);
  }
  return [name, named(params, 'filename')];
}

/** Bytes as text in a charset a text field may declare; undefined when they are not that text. */
function decodeField(content: Buffer, charset: string): string | undefined {
  if (charset === 'ISO-8859-1') {
    return content.toString('latin1');
  }
  if (charset === 'US-ASCII') {
    return content.every((byte) => byte < 0x80) ? content.toString('latin1') : undefined;
  }
  try {
    return UTF8.decode(content);
  } catch {
    return undefined;
  }
}

/**
 * A parameter in the extended form of RFC 5987 (`name*`, `filename*`) as text - what a client
 * writes for a name that is not ASCII: `charset'language'value`, the charset UTF-8 or ISO-8859-1
 * in any letter case, the language passed over, and the value's bytes percent-encoded, any other
 * character standing for itself.
 */
function extendedText(key: string, value: string): string {
  const first = value.indexOf("'");
  const second = first === -1 ? -1 : value.indexOf("'", first + 1);
  if (second === -1) {
    throw invalidUpload(`a part's ${key} is not charset'language'value`);
  }
  const declared = value.slice(0, first);
  const lowered = declared.toLowerCase();
  const charset = Object.hasOwn(EXTENDED_CHARSETS, lowered) ? EXTENDED_CHARSETS[lowered] : undefined;
  if (charset === undefined) {
    throw new AppException(400, `Upload takes a part's ${key} in UTF-8 or ISO-8859-1, not in '${declared}'`);
  }
  const encoded = value.slice(second + 1);
  if (encoded.replace(PERCENT_BYTES, '').includes('%')) {
    throw invalidUpload(`a part's ${key} holds a % that two hexadecimal digits do not follow`);
  }
  let asDeclared = true;
  const text = encoded.replace(PERCENT_BYTES, (run) => {
    const decoded = decodeField(Buffer.from(run.replaceAll('%', ''), 'hex'), charset);
    asDeclared &&= decoded !== undefined;
    return decoded ?? '';
  });
  if (!asDeclared) {
    throw new AppException(400, `Upload parameter ${key} of a part is not ${charset}`);
  }
  return text;
}

/**
 * A part's `name` or `filename`: the extended parameter when the part carries one - it wins over
 * the plain one, wherever it stands - else the plain one as the form spelt it; undefined when the
 * part carries neither.
 */
function named(params: Map<string, string>, key: string): string | undefined {
  const extended = params.get(`${key}*`);
  if (extended !== undefined) {
    return extendedText(`${key}*`, extended);
  }
  const plain = params.get(key);
  return plain === undefined ? undefined : unescapeName(plain);
}

/** A text field's bytes as text: UTF-8, unless the part declares ISO-8859-1 or US-ASCII. */
function fieldText(name: string, headers: Map<string, string>, content: Buffer): string {
  const declared = headerParameters(headers, 'content-type')[1].get('charset') ?? 'utf-8';
  const lowered = declared.toLowerCase();
  const charset = Object.hasOwn(FIELD_CHARSETS, lowered) ? FIELD_CHARSETS[lowered] : undefined;
  if (charset === undefined) {
    throw new AppException(400, `Upload takes a text field in UTF-8, ISO-8859-1 or US-ASCII, not in '${declared}'`);
  }
  const text = decodeField(content, charset);
  if (text === undefined) {
    throw new AppException(400, `Upload text field '${name}' is not ${charset}`);
  }
  return text;
}

/**
 * The files and the text fields of a `multipart/form-data` body, read as a browser's form sends
 * one and the same way in both packs. The body is delimited by the boundary its content type
 * declares, with `\r\n` line ends; a part is `Content-Disposition: form-data` with a `name` and, for
 * a file, a `filename` (an empty one included: a file input left empty) - in quotes, where `%22`,
 * `%0A` and `%0D` stand for a quote and the two line ends, or bare, or in the extended form a
 * client writes for a name that is not ASCII (`filename*=UTF-8''...`, `name*`), which wins over
 * the plain one. A file's type is its
 * `Content-Type` as written, `application/octet-stream` without one; its bytes are the bytes that
 * arrived. A text field is UTF-8, or the ISO-8859-1 or US-ASCII its part declares; a later field of
 * a name replaces an earlier one. The parts' contents together, counted in bytes in the order they
 * arrive, may not exceed `bound` - a 413. Anything else is a 400 that names it: a part that is
 * multipart itself, a part without a name, an extended parameter that is malformed, in another
 * charset or not the text it declares, a transfer or content encoding that changes the bytes, a
 * field in another charset or one that is not the text it declares, a body that is not delimited
 * as declared.
 */
export function parseUpload(body: Buffer, contentType: string | undefined,
                            bound: number): { files: UploadedFile[]; fields: Record<string, string> } {
  const delimiter = Buffer.concat([Buffer.from('--'), boundaryOf(contentType)]);
  const closing = Buffer.concat([CRLF, delimiter]);
  const files: UploadedFile[] = [];
  const fields: Record<string, string> = {};
  let total = 0;
  let at = firstDelimiter(body, delimiter);
  for (;;) {
    at = afterDelimiter(body, at + delimiter.length);
    if (at === -1) {
      return { files, fields };
    }
    const [headers, start] = partHeaders(body, at);
    const [name, filename] = partNames(headers);
    const end = body.indexOf(closing, start);
    if (end === -1) {
      throw invalidUpload('the closing delimiter is missing');
    }
    const content = body.subarray(start, end);
    total += content.length;
    if (total > bound) {
      throw new AppException(413, `Upload exceeds ${bound} bytes`);
    }
    if (filename === undefined) {
      put(fields, name, fieldText(name, headers, content));
    } else {
      files.push({
        name: filename, contentType: headers.get('content-type') || 'application/octet-stream',
        size: content.length, tag: name || 'file', content
      });
    }
    at = end + 2;
  }
}

/**
 * The request body by its declared content type: `value` (a map, a list, text or null), `form`
 * (fields that become query parameters) or `bytes`.
 */
export interface ParsedBody {
  kind: 'value' | 'form' | 'bytes' | 'upload';
  value: unknown;
}

/**
 * The engines' content-type dispatch: `application/json` - an empty body is `{}`, a body in matching
 * brackets is parsed and a parse failure falls back to the raw text, anything else stays text, and
 * there is no JSON sniffing under any other type; `application/xml`, `text/html` and `text/plain` -
 * text; `application/x-www-form-urlencoded` - form fields; anything else or no content type - raw
 * bytes, an empty payload null.
 */
export function parseBody(contentType: string | undefined, data: Buffer): ParsedBody {
  const ct = baseContentType(contentType) || '?';
  if (ct.startsWith('application/json')) {
    const body = data.toString('utf-8');
    const trimmed = body.trim();
    if (!trimmed) {
      return { kind: 'value', value: {} };
    }
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        return { kind: 'value', value: JSON.parse(body) };
      } catch {
        return { kind: 'value', value: body };
      }
    }
    return { kind: 'value', value: body };
  }
  if (ct === 'application/x-www-form-urlencoded') {
    const fields: Record<string, string> = {};
    for (const pair of data.toString('utf-8').split('&').filter((p) => p.length > 0)) {
      const [name, , value] = partition(pair, '=');
      put(fields, urlDecode(name), urlDecode(value));
    }
    return { kind: 'form', value: fields };
  }
  if (ct.startsWith('application/xml') || ct.startsWith('text/html') || ct.startsWith('text/plain')) {
    return { kind: 'value', value: data.toString('utf-8') };
  }
  if (!data.length) {
    return { kind: 'value', value: null };
  }
  return { kind: 'bytes', value: Buffer.from(data) };
}

/**
 * The response content type when the function set none: `text/html` for a browser,
 * `application/json` for json, `*\/*` and xml (the port's XML deferral), no `Accept` means no
 * content-type header at all, anything else `text/plain`.
 */
export function acceptFallbackType(accept: string | undefined): string | undefined {
  if (accept === undefined) {
    return undefined;
  }
  if (accept.includes('text/html')) {
    return 'text/html';
  }
  if (accept.includes('application/json') || accept.includes('*/*') || accept.includes('application/xml')) {
    return 'application/json';
  }
  return 'text/plain';
}

/** The content type of a streamed response when the head sets none. */
export function negotiateStreamType(accept: string | undefined): string {
  if (accept === undefined) {
    return 'application/json';
  }
  if (accept.includes('*/*') || accept.includes('application/json')) {
    return 'application/json';
  }
  if (accept.includes('text/event-stream')) {
    return 'text/event-stream';
  }
  if (accept.includes('text/html')) {
    return 'text/html';
  }
  if (accept.includes('application/xml')) {
    return 'application/xml';
  }
  return 'text/plain';
}

/** Map entries whose value is null are omitted (the engines' serializer default). */
export function stripNulls(value: unknown): unknown {
  if (isMapping(value)) {
    const out: Mapping = {};
    for (const [key, item] of Object.entries(value)) {
      if (item !== null && item !== undefined) {
        put(out, key, stripNulls(item));
      }
    }
    return out;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripNulls(item));
  }
  return value;
}

/** A map or list body as the engines render it: pretty-printed, two spaces, Unicode kept. */
export function prettyJson(value: unknown): string {
  return JSON.stringify(stripNulls(value), null, 2);
}

export function compactJson(value: unknown): string {
  return JSON.stringify(stripNulls(value));
}

/**
 * A segment body as line-oriented text: text as is, bytes as UTF-8, a structure as compact JSON
 * (the engines' stream framing is line-oriented).
 */
export function streamText(body: unknown): string {
  if (body === null || body === undefined) {
    return '';
  }
  if (typeof body === 'string') {
    return body;
  }
  if (body instanceof Uint8Array) {
    return Buffer.from(body).toString('utf-8');
  }
  return compactJson(body);
}

/**
 * The response body per the effective content type: text and bytes ride raw regardless of the
 * negotiated type; a map or list renders as pretty JSON, wrapped in the HTML shell when the type is
 * `text/html`.
 */
export function renderPayload(body: unknown, contentType: string | undefined): Buffer {
  if (body === null || body === undefined) {
    return Buffer.alloc(0);
  }
  if (typeof body === 'string') {
    return Buffer.from(body, 'utf-8');
  }
  if (body instanceof Uint8Array) {
    return Buffer.from(body);
  }
  const rendered = prettyJson(body);
  if (contentType?.startsWith('text/html') && (isMapping(body) || Array.isArray(body))) {
    return Buffer.from(`${HTML_START}${rendered}${HTML_END}`, 'utf-8');
  }
  return Buffer.from(rendered, 'utf-8');
}

/** The engines' error shape: `{"status": n, "message": "...", "type": "error"}`. */
export function errorBody(status: number, message: string): Record<string, unknown> {
  return { status, message, type: 'error' };
}

export function errorPayload(status: number, message: string): Buffer {
  return Buffer.from(prettyJson(errorBody(status, message)), 'utf-8');
}

/** A reply envelope mapped to HTTP: the status, the header lines in order (`set-cookie` may repeat) and the body bytes. */
export interface MappedResponse {
  status: number;
  headers: Pair[];
  body: Buffer;
}

/**
 * The body to render, and whether it is the standard error body: a failure - an error status with
 * a text body and no headers of its own, the shape of a thrown `AppException` - becomes that body
 * unless the text already looks like JSON or XML.
 */
function failureBody(status: number, body: unknown, replyHeaders: Record<string, string>):
    { body: unknown; standardError: boolean } {
  if (status >= 400 && typeof body === 'string' && !Object.keys(replyHeaders).length) {
    const message = body.trim();
    if (!(message.startsWith('{') || message.startsWith('[') || message.startsWith('<'))) {
      return { body: errorBody(status, message), standardError: true };
    }
  }
  return { body, standardError: false };
}

/** The reserved `my_*` metadata and the streaming handles, which never reach the wire. */
function isReservedHeader(key: string, value: string): boolean {
  if (key.startsWith(PROTECTED_PREFIX)) {
    return true;
  }
  if (key === 'x-stream-id' && value.startsWith('stream.') && value.includes('.in')) {
    return true;
  }
  return key === 'x-ttl';
}

/**
 * A reply's headers apart, the reserved ones left out: the function-set content type (not for
 * HEAD), the `set-cookie` values split at `|`, and the other headers under lowercased names.
 */
function splitReplyHeaders(replyHeaders: Record<string, string>, isHead: boolean):
    { contentType: string | undefined; cookies: string[]; headers: Record<string, string> } {
  let contentType: string | undefined;
  const cookies: string[] = [];
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(replyHeaders)) {
    const key = name.toLowerCase();
    if (isReservedHeader(key, value)) {
      continue;
    }
    if (key === 'content-type') {
      if (!isHead) {
        contentType = value.toLowerCase();
      }
    } else if (key === 'set-cookie') {
      cookies.push(...value.split('|').map((c) => c.trim()));
    } else {
      put(headers, key, value);
    }
  }
  return { contentType, cookies, headers };
}

/**
 * The header map of the response: the entry's transform over the function's headers, the
 * correlation id unless the function set one, the content type, and the CORS headers last.
 */
function wireHeaders(functionHeaders: Record<string, string>, contentType: string | undefined, entry: {
  transform: HeaderTransform | undefined; cors: CorsInfo | undefined; cid: string; cidHeader: string;
}): Record<string, string> {
  const { transform, cors, cid, cidHeader } = entry;
  let headers = functionHeaders;
  if (transform !== undefined) {
    headers = transform.apply(headers);
  }
  if (!Object.keys(headers).some((name) => name.toLowerCase() === cidHeader)) {
    put(headers, cidHeader, cid);
  }
  if (contentType !== undefined) {
    headers['content-type'] = contentType;
  }
  if (cors !== undefined) {
    for (const [name, value] of cors.headers) {
      headers[name.toLowerCase()] = value;
    }
  }
  return headers;
}

/**
 * The engines' mapping of a function's reply to the HTTP response. A failure - an error status
 * with a text body and no headers of its own, the shape of a thrown `AppException` - renders as the
 * standard error body unless the text already looks like JSON or XML. The reserved `my_*` metadata
 * and the streaming handles never reach the wire; a function-set `content-type` wins over the
 * `Accept` negotiation (not for HEAD); `set-cookie` values separated by `|` become one header each;
 * the entry's response transform filters the headers (content type and cookies bypass it); the
 * correlation id is echoed under its header name unless the function set one; the CORS headers come
 * last; a HEAD response carries no body.
 */
export function mapResponse(args: {
  status: number; replyHeaders: Record<string, string>; body: unknown; accept: string | undefined;
  isHead: boolean; transform: HeaderTransform | undefined; cors: CorsInfo | undefined; cid: string; cidHeader: string;
}): MappedResponse {
  const { status, replyHeaders, accept, isHead } = args;
  const { body, standardError } = failureBody(status, args.body, replyHeaders);
  const reply = splitReplyHeaders(replyHeaders, isHead);
  let contentType = reply.contentType;
  if (contentType === undefined && !isHead) {
    contentType = acceptFallbackType(accept);
  }
  if (standardError && contentType === undefined && !isHead) {
    contentType = 'application/json';
  }
  const payload = isHead ? Buffer.alloc(0) : renderPayload(body, contentType);
  const headers = wireHeaders(reply.headers, contentType, args);
  const lines: Pair[] = Object.entries(headers);
  for (const cookie of reply.cookies) {
    if (cookie) {
      lines.push(['set-cookie', cookie]);
    }
  }
  return { status, headers: lines, body: payload };
}
