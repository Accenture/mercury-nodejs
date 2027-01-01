/**
 * REST automation pins: the shared vector file over the pure half, and the edge over real HTTP - the
 * engines' behaviour, the Rust port's test list as the checklist (RFC-0018). The vector file is the
 * Python pack's, byte for byte; the HTTP checklist mirrors tests/test_rest_automation.py there.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AsyncHttpRequest } from '../src/async-http-request.js';
import { appConfig, loadConfig } from '../src/config.js';
import { EventEnvelope } from '../src/envelope.js';
import { EventStreamWriter, keepAliveMs } from '../src/event-stream.js';
import { AppException } from '../src/exceptions.js';
import { FunctionRegistry } from '../src/registry.js';
import { streamHead } from '../src/rest-automation.js';
import {
  acceptFallbackType,
  CorsInfo,
  errorBody,
  HeaderTransform,
  mapResponse,
  negotiateStreamType,
  parseBody,
  parseCookies,
  parseQuery,
  parseTimeout,
  parseUpload,
  renderPayload,
  RouteInfo,
  RoutingTable,
  streamText
} from '../src/rest-routing.js';
import { EventApiServer, RouteMounter } from '../src/server.js';
import { getTrace } from '../src/trace.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const VECTORS_FILE = path.resolve(here, '../../test/vectors/rest-automation-vectors.json');
// the Python twin pins the same digest: change the file in both packs or in neither
const VECTORS_SHA256 = 'd7fdef7f56529bdc1faffdefda87bb1cfc70c91600faa8049940e2c594ca3d24';
const MY_CID = 'my_correlation_id';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const vectors: Json = JSON.parse(fs.readFileSync(VECTORS_FILE, 'utf-8'));
const orNull = (value: unknown): unknown => value ?? null;
const orUndefined = <T>(value: T | null | undefined): T | undefined => value ?? undefined;

// ---- the shared vectors over the pure half ----

function routeView(route: RouteInfo): Json {
  return {
    service: route.service, methods: route.methods, url: route.url, timeout_ms: route.timeoutMs,
    cors: orNull(route.cors?.id), headers: orNull(route.headers?.id), authentication: orNull(route.authentication),
    tracing: route.tracing, stream: route.stream, upload: route.upload, trace_id_header: orNull(route.traceIdHeader),
    correlation_id_header: orNull(route.correlationIdHeader), traceparent_header: orNull(route.traceparentHeader)
  };
}

test('the vector file is the one the python twin runs', () => {
  const digest = createHash('sha256').update(fs.readFileSync(VECTORS_FILE)).digest('hex');
  assert.equal(digest, VECTORS_SHA256, "update both packs' pins when the shared file changes");
  assert.equal(vectors.version, 5);
});

test('vectors: load cases', () => {
  for (const c of vectors.load_cases) {
    if ('error' in c) {
      assert.throws(() => RoutingTable.fromYamlText(c.yaml), (e: unknown) => {
        assert.ok(e instanceof AppException, c.name);
        assert.equal(e.status, 400, c.name);
        assert.equal(e.message, c.error, c.name);
        return true;
      });
      continue;
    }
    const table = RoutingTable.fromYamlText(c.yaml);
    assert.deepEqual(table.routes.map(routeView), c.routes, c.name);
    const content = table.staticContent;
    assert.deepEqual(content.noCachePages, c.static.no_cache_pages, c.name);
    if (c.static.filter === null) {
      assert.equal(content.filter, undefined, c.name);
    } else {
      assert.ok(content.filter, c.name);
      assert.deepEqual({ path: content.filter.pathList, exclusion: content.filter.exclusionList, service: content.filter.service },
        c.static.filter, c.name);
    }
  }
});

test('vectors: timeout cases', () => {
  for (const c of vectors.timeout_cases) {
    assert.equal(orNull(parseTimeout(c.value)), c.ms, JSON.stringify(c));
  }
});

test('vectors: match cases', () => {
  const tables = new Map<string, RoutingTable>();
  for (const [name, yamlText] of Object.entries(vectors.tables as Record<string, string>)) {
    tables.set(name, RoutingTable.fromYamlText(yamlText));
  }
  for (const c of vectors.match_cases) {
    const table = tables.get(c.table)!;
    const found = table.find(c.method, c.path);
    if ('status' in c) {
      assert.equal(found, undefined, c.name);
      const expected = c.status === 405 ? 405 : 404;
      assert.equal(table.pathMatchesAnyMethod(c.path) ? 405 : 404, expected, c.name);
    } else {
      assert.ok(found, c.name);
      assert.equal(found.info.service, c.service, c.name);
      assert.deepEqual(found.pathParams, c.params, c.name);
    }
  }
});

const lowered = (headers: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));

function transformOf(spec: Json | null): HeaderTransform | undefined {
  if (spec === null) {
    return undefined;
  }
  return new HeaderTransform((spec.add ?? []).map((pair: [string, string]) => [...pair] as [string, string]),
    [...(spec.drop ?? [])], [...(spec.keep ?? [])]);
}

test('vectors: header transform cases', () => {
  for (const c of vectors.header_transform_cases) {
    assert.deepEqual(lowered(transformOf(c.transform)!.apply(c.headers)), lowered(c.expect), c.name);
  }
});

test('vectors: body cases', () => {
  for (const c of vectors.body_cases) {
    const parsed = parseBody(orUndefined(c.content_type), Buffer.from(c.body, 'utf-8'));
    assert.equal(parsed.kind, c.kind, c.name);
    const value = parsed.kind === 'bytes' ? (parsed.value as Buffer).toString('utf-8') : parsed.value;
    assert.deepEqual(value, c.value, c.name);
  }
});

test('vectors: query and cookie cases', () => {
  for (const c of vectors.query_cases) {
    assert.deepEqual(parseQuery(c.query), c.expect, JSON.stringify(c));
  }
  for (const c of vectors.cookie_cases) {
    assert.deepEqual(parseCookies(orUndefined(c.header)), c.expect, JSON.stringify(c));
  }
});

test('vectors: negotiation cases', () => {
  for (const c of vectors.negotiation_cases) {
    assert.equal(orNull(acceptFallbackType(orUndefined(c.accept))), c.type, JSON.stringify(c));
  }
  for (const c of vectors.stream_negotiation_cases) {
    assert.equal(negotiateStreamType(orUndefined(c.accept)), c.type, JSON.stringify(c));
  }
});

function build(spec: Json): AsyncHttpRequest {
  const request = new AsyncHttpRequest();
  if ('method' in spec) request.setMethod(spec.method);
  if ('url' in spec) request.setUrl(spec.url);
  if ('host' in spec) request.setTargetHost(spec.host);
  if ('ip' in spec) request.setRemoteIp(spec.ip);
  if ('https' in spec) request.setSecure(spec.https);
  if ('timeout' in spec) request.setTimeoutSeconds(spec.timeout);
  for (const [name, value] of Object.entries(spec.headers ?? {})) request.setHeader(name, value as string);
  for (const [name, value] of Object.entries(spec.path ?? {})) request.setPathParameter(name, value as string);
  for (const [name, value] of Object.entries(spec.query ?? {})) request.setQueryParameter(name, value as string | string[]);
  if ('body' in spec) request.setBody(spec.body);
  if ('query_string' in spec) request.setQueryString(spec.query_string);
  for (const [name, value] of Object.entries(spec.cookies ?? {})) request.setCookie(name, value as string);
  for (const [name, value] of Object.entries(spec.session ?? {})) request.setSessionInfo(name, value as string);
  for (const uploaded of spec.files ?? []) {
    request.addFile(uploaded.name, uploaded.content_type, Buffer.from(uploaded.content_base64, 'base64'), uploaded.tag);
  }
  return request;
}

/** A map's file bytes as the vector file carries them (JSON holds no bytes). */
function withBase64(data: Json): Json {
  if ('contents' in data) {
    const { contents, ...rest } = data;
    return { ...rest, contents_base64: (contents as Uint8Array[]).map((c) => Buffer.from(c).toString('base64')) };
  }
  return data;
}

function fromBase64(data: Json): Json {
  if ('contents_base64' in data) {
    const { contents_base64, ...rest } = data;
    return { ...rest, contents: (contents_base64 as string[]).map((c) => Buffer.from(c, 'base64')) };
  }
  return data;
}

/** The Python accessor a vector names (`path_parameter.user`) read through its camel-cased twin here. */
function read(request: AsyncHttpRequest, key: string): unknown {
  const [name, argument] = key.split('.', 2) as [string, string | undefined];
  const camel = name.replace(/_([a-z])/g, (_m, letter: string) => letter.toUpperCase());
  const attribute = (request as unknown as Record<string, unknown>)[camel];
  if (typeof attribute === 'function') {
    return (attribute as (arg: string) => unknown).call(request, argument ?? '');
  }
  assert.equal(argument, undefined, `${key} names an argument for a property`);
  return attribute;
}

test('vectors: request model cases', () => {
  for (const c of vectors.request_model_cases) {
    assert.deepEqual(withBase64(build(c.build).toMap()), c.map, c.name);
  }
  for (const c of vectors.request_read_cases) {
    const request = new AsyncHttpRequest(c.map);
    for (const [key, expected] of Object.entries(c.expect)) {
      assert.deepEqual(orNull(read(request, key)), expected, `${c.name}: ${key}`);
    }
  }
});

test('vectors: upload read cases', () => {
  for (const c of vectors.upload_read_cases) {
    const request = new AsyncHttpRequest(fromBase64(c.map));
    assert.equal(request.isFile, c.expect.is_file, c.name);
    assert.equal(orNull(request.contentLength), c.expect.content_length, c.name);
    assert.deepEqual(request.uploadTags, c.expect.upload_tags, c.name);
    const files = request.files().map((f) => ({
      name: f.name, content_type: f.contentType, size: f.size, tag: f.tag, content_base64: f.content.toString('base64')
    }));
    assert.deepEqual(files, c.expect.files, c.name);
  }
});

const UPLOAD_BOUND = 16 * 1024 * 1024;

/** A case's body: text, or base64 where the bytes are no UTF-8. */
const uploadBody = (c: Json): Buffer =>
  'body_base64' in c ? Buffer.from(c.body_base64, 'base64') : Buffer.from(c.body, 'utf-8');

test('vectors: upload cases', () => {
  for (const c of vectors.upload_cases) {
    const bound = c.bound ?? UPLOAD_BOUND;
    if ('error' in c) {
      assert.throws(() => parseUpload(uploadBody(c), c.content_type, bound), (e: unknown) => {
        assert.ok(e instanceof AppException, c.name);
        assert.equal(e.status, c.status, c.name);
        assert.equal(e.message, c.error, c.name);
        return true;
      }, c.name);
      continue;
    }
    const { files, fields } = parseUpload(uploadBody(c), c.content_type, bound);
    const found = files.map((f) => ({
      name: f.name, content_type: f.contentType, size: f.size, tag: f.tag, content_base64: f.content.toString('base64')
    }));
    assert.deepEqual(found, c.files, c.name);
    assert.deepEqual(fields, c.fields, c.name);
  }
});

const sortedLines = (lines: Array<[string, string]>): Array<[string, string]> =>
  lines.map(([n, v]) => [n.toLowerCase(), v] as [string, string]).sort((a, b) => `${a[0]}=${a[1]}`.localeCompare(`${b[0]}=${b[1]}`));

test('vectors: response cases', () => {
  for (const c of vectors.response_cases) {
    const cors: CorsInfo | undefined = c.cors === null ? undefined
      : { id: 'c', options: [], headers: (c.cors.headers ?? []).map((pair: [string, string]) => [...pair] as [string, string]) };
    const mapped = mapResponse({
      status: c.status, replyHeaders: c.reply_headers, body: c.body, accept: orUndefined(c.accept), isHead: c.head,
      transform: transformOf(c.transform), cors, cid: c.cid, cidHeader: c.cid_header
    });
    assert.equal(mapped.status, c.expect.status, c.name);
    assert.deepEqual(sortedLines(mapped.headers), sortedLines(c.expect.headers), c.name);
    assert.equal(mapped.body.toString('utf-8'), c.expect.body, c.name);
  }
});

test('vectors: render cases', () => {
  for (const c of vectors.render_cases) {
    assert.equal(renderPayload(c.body, orUndefined(c.type)).toString('utf-8'), c.text, JSON.stringify(c));
  }
  for (const c of vectors.stream_text_cases) {
    assert.equal(streamText(c.body), c.text, JSON.stringify(c));
  }
  for (const c of vectors.error_body_cases) {
    assert.deepEqual(errorBody(c.status, c.message), c.expect);
  }
});

test('a bytes body rides raw', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const mapped = mapResponse({
    status: 200, replyHeaders: { 'content-type': 'image/png' }, body: png, accept: '*/*', isHead: false,
    transform: undefined, cors: undefined, cid: 'c', cidHeader: 'x-correlation-id'
  });
  assert.ok(mapped.body.equals(png));
  assert.ok(mapped.headers.some(([n, v]) => n === 'content-type' && v === 'image/png'));
});

// ---- the edge over HTTP ----

const REST_YAML = `rest:
  - service: "http.echo"
    methods: ['GET', 'POST']
    url: "/api/echo/{user}"
    timeout: 5s
    cors: cors_1
    headers: header_1
  - service: "ghost.service"
    methods: ['GET']
    url: "/api/ghost"
  - service: "plain.text"
    methods: ['GET']
    url: "/index.html"
  - service: "header.probe"
    methods: ['GET', 'HEAD']
    url: "/api/headers"
    headers: header_1
  - service: "request.view"
    methods: ['GET']
    url: "/api/request/view"
  - service: "plain.text"
    methods: ['GET']
    url: "/api/files/*"
  - service: "plain.text"
    methods: ['GET']
    url: "/api/v*/ping"
  - service: "plain.text"
    methods: ['GET']
    url: "/api/mid/*/end"
  - service: "trace.probe"
    methods: ['GET']
    url: "/api/traced"
    tracing: true
  - service: "trace.probe"
    methods: ['GET']
    url: "/api/renamed/traceparent/probe"
    tracing: true
    traceparent.header: "X-Endpoint-Trace"
  - service: "trace.header.echo"
    methods: ['GET']
    url: "/api/echo/headers"
    timeout: 5s
  - service: "plain.text"
    methods: ['GET']
    url: "/api/text"
  - service: "body.probe"
    methods: ['POST']
    url: "/api/probe"
  - service: "slow.text"
    methods: ['GET']
    url: "/api/slow"
    timeout: 1s
  - service: "http.echo"
    methods: ['GET']
    url: "/api/secure"
    authentication: "api.key.check"
  - service: "failing.service"
    methods: ['GET']
    url: "/api/fail"
  - service: "json.error.service"
    methods: ['GET']
    url: "/api/fail/json"
  - service: "envelope.probe"
    methods: ['GET']
    url: "/api/envelope/{user}"
  - service: "token.stream"
    methods: ['POST']
    url: "/api/stream"
    stream: true
    headers: header_1
  - service: "stream.fail"
    methods: ['POST']
    url: "/api/stream/fail"
    stream: true
  - service: "lines.stream"
    methods: ['POST']
    url: "/api/stream/lines"
    stream: true
  - service: "token.stream"
    methods: ['POST']
    url: "/api/stream/single"
  - service: "info.actuator.service"
    methods: ['GET']
    url: "/ops/info"
    authentication: "api.key.check"
  - service: "upload.probe"
    methods: ['POST']
    url: "/api/upload"
    upload: true
  - service: "hold.stream"
    methods: ['GET']
    url: "/api/stream/hold"
    stream: true
cors:
  - id: cors_1
    options:
      - "Access-Control-Allow-Origin: *"
      - "Access-Control-Allow-Methods: GET, POST, OPTIONS"
    headers:
      - "Access-Control-Allow-Origin: \${api.origin:*}"
headers:
  - id: header_1
    response:
      add: ["x-served-by: mercury"]
`;

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

let root: string;

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'mercury-rest-'));
});

after(() => {
  loadConfig(); // a fresh default configuration for the other modules
  fs.rmSync(root, { recursive: true, force: true });
});

let folders = 0;

/**
 * An application folder whose resources hold the rest.yaml (and a web bundle), loaded as the shared
 * configuration with the settings given; the caller restores the default configuration afterwards.
 */
function configured(restYaml: string | undefined, settings: Record<string, unknown> = {},
                    publicFiles: Record<string, string> = {}): string {
  const folder = path.join(root, `app${++folders}`);
  fs.mkdirSync(path.join(folder, 'resources'), { recursive: true });
  if (restYaml !== undefined) {
    write(path.join(folder, 'resources', 'rest.yaml'), restYaml);
  }
  for (const [name, text] of Object.entries(publicFiles)) {
    write(path.join(folder, 'resources', 'public', name), text);
  }
  loadConfig(undefined, folder);
  const config = appConfig();
  config.set('rest.automation', true);
  for (const [key, value] of Object.entries(settings)) {
    config.set(key, value);
  }
  return folder;
}

/** What the probe functions observed. */
class Probe {
  trace: [string | undefined, string | undefined, string | undefined] | undefined;
  datasets: Json[] = [];
  heldOpen: boolean | undefined;
  disconnected = 0;
  watchers: Promise<void>[] = [];
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function buildRegistry(probe: Probe): FunctionRegistry {
  const registry = new FunctionRegistry();
  const asMap = (body: unknown): Json | undefined =>
    body !== null && typeof body === 'object' && !Array.isArray(body) ? body as Json : undefined;

  registry.register('http.echo', async (headers, body) => {
    const request = new AsyncHttpRequest(body);
    return {
      user: request.pathParameter('user'), q: request.queryParameter('q'), my_cid: headers[MY_CID],
      echo_body: request.body, method: request.method, session: request.session, headers: request.headers
    };
  });
  registry.register('plain.text', async () => 'plain response');
  registry.register('slow.text', async () => {
    await sleep(2500);
    return 'late';
  });
  registry.register('body.probe', async (_headers, body) => {
    const request = new AsyncHttpRequest(body);
    const value = request.body;
    const map = asMap(body);
    const kind = map === undefined || !('body' in map) ? 'missing'
      : value === null ? 'null'
        : typeof value === 'string' ? 'text'
          : value instanceof Uint8Array ? 'bytes'
            : Array.isArray(value) ? 'list'
              : asMap(value) !== undefined ? 'map' : 'other';
    const content = value instanceof Uint8Array ? Buffer.from(value).toString('utf-8') : value;
    return { kind, content, query: request.queryParametersMap };
  });
  registry.register('request.view', async (_headers, body) => {
    const request = new AsyncHttpRequest(body);
    return {
      q: request.queryParametersMap.q, single: request.queryParameter('single'),
      cookie_first: request.cookie('first'), cookie_second: request.cookie('second'),
      cookie_header: request.header('cookie'), query: request.queryString, https: request.isSecure,
      ip: request.remoteIp, timeout: request.timeoutSeconds
    };
  });
  registry.register('api.key.check', async (_headers, body) => {
    const request = new AsyncHttpRequest(body);
    const allowed = request.header('x-api-key') === 'open-sesame';
    return new EventEnvelope().setHeader('user', 'demo').setBody(allowed);
  });
  registry.register('header.probe', async () => new EventEnvelope().setStatus(302)
    .setHeader('Location', '/somewhere/else').setHeader('Content-Type', 'application/vnd.demo+json')
    .setHeader('Set-Cookie', 'first=1; Path=/|second=2; HttpOnly').setHeader('X-Custom', 'custom-value')
    .setHeader('x-stream-id', 'stream.100.in').setHeader('x-ttl', '10').setBody({ moved: true }));
  registry.register('trace.probe', async (headers) => {
    const info = getTrace();
    probe.trace = [info?.traceId, info?.tracePath, headers[MY_CID]];
    return 'traced';
  });
  registry.register('trace.header.echo', async (_headers, body) => ({ headers: new AsyncHttpRequest(body).headers }));
  registry.register('failing.service', async () => {
    throw new AppException(404, 'nothing here');
  });
  registry.register('json.error.service', async () => new EventEnvelope().setStatus(409).setBody('{"custom":true}'));
  registry.register('envelope.probe', async (_headers, body) => {
    const request = new AsyncHttpRequest(body);
    return new EventEnvelope().setStatus(202).setHeader('x-typed-reply', 'envelope')
      .setBody({ user: request.pathParameter('user'), accepted: true });
  });
  registry.register('token.stream', async (_headers, event) => {
    const out = EventStreamWriter.fromRequest(event as EventEnvelope, registry);
    out.first(200, 'text/event-stream');
    out.write('hello');
    out.writeNamed('tokens', { n: 2 });
    out.close({ usage: 1 });
  }, { interceptor: true });
  registry.register('lines.stream', async (_headers, event) => {
    const out = EventStreamWriter.fromRequest(event as EventEnvelope, registry);
    out.first(200, 'application/json');
    out.write('hello');
    out.write({ n: 2 });
    out.close();
  }, { interceptor: true });
  registry.register('stream.fail', async (_headers, event) => {
    const out = EventStreamWriter.fromRequest(event as EventEnvelope, registry);
    out.first(200, 'text/event-stream');
    out.write('partial');
    out.fail(new AppException(503, 'upstream down'));
  }, { interceptor: true });
  registry.register('hold.stream', async (_headers, event) => {
    // a long-lived producer: the head alone, then it watches whether anyone still listens
    const out = EventStreamWriter.fromRequest(event as EventEnvelope, registry);
    out.first(200, 'text/event-stream', 600);
    out.write(null);
    probe.heldOpen = out.connected;
    probe.watchers.push((async () => {
      while (out.connected) {
        await sleep(50);
      }
      probe.disconnected += 1;
    })());
  }, { interceptor: true });
  registry.register('upload.probe', async (_headers, body) => {
    const request = new AsyncHttpRequest(body);
    const map = asMap(body);
    return {
      files: request.files().map((f) => ({
        name: f.name, type: f.contentType, size: f.size, tag: f.tag, sha256: createHash('sha256').update(f.content).digest('hex')
      })),
      query: request.queryParametersMap, body_present: map !== undefined && 'body' in map,
      size: request.contentLength, is_file: request.isFile
    };
  });
  registry.register('distributed.trace.forwarder', async (_headers, body) => {
    const map = asMap(body);
    if (map !== undefined) {
      probe.datasets.push(map);
    }
  }, { isPrivate: true });
  return registry;
}

interface Served { base: string; api: EventApiServer; stop: () => Promise<void> }

async function start(registry: FunctionRegistry, routes: RouteMounter[] = []): Promise<Served> {
  const api = new EventApiServer(registry);
  const server = api.createServer(routes);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  return {
    base: `http://127.0.0.1:${address.port}`,
    api,
    stop: () => new Promise<void>((resolve) => {
      registry.bus.close();
      server.closeAllConnections();
      server.close(() => resolve());
    })
  };
}

interface Exchange { status: number; lines: Array<[string, string]>; body: Buffer }

/** One exchange with only the headers given - no Accept unless sent; the headers as lowercased lines so repeats stay visible. */
function exchange(url: string, method = 'GET', headers: Record<string, string> = {},
                  data?: Buffer | string): Promise<Exchange> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const payload = data === undefined ? undefined : typeof data === 'string' ? Buffer.from(data, 'utf-8') : data;
    const sent: Record<string, string> = { ...headers };
    if (payload !== undefined) {
      sent['content-length'] = String(payload.length);
    }
    const request = http.request({
      host: target.hostname, port: target.port, path: `${target.pathname}${target.search}`, method, headers: sent
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => {
        const lines: Array<[string, string]> = [];
        for (let i = 0; i < response.rawHeaders.length; i += 2) {
          lines.push([response.rawHeaders[i].toLowerCase(), response.rawHeaders[i + 1]]);
        }
        resolve({ status: response.statusCode ?? 0, lines, body: Buffer.concat(chunks) });
      });
    });
    request.on('error', reject);
    request.end(payload);
  });
}

const header = (lines: Array<[string, string]>, name: string): string | undefined =>
  lines.find(([k]) => k === name)?.[1];
const headersNamed = (lines: Array<[string, string]>, name: string): string[] =>
  lines.filter(([k]) => k === name).map(([, v]) => v);
const json = (body: Buffer): Json => JSON.parse(body.toString('utf-8'));

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (predicate()) {
      return;
    }
    await sleep(20);
  }
  throw new assert.AssertionError({ message: 'telemetry not seen' });
}

describe('the edge over HTTP', () => {
  const probe = new Probe();
  let served: Served;
  let base: string;

  before(async () => {
    configured(REST_YAML, { 'http.traceparent.header': 'X-Trace-Context' });
    served = await start(buildRegistry(probe));
    base = served.base;
  });

  after(async () => {
    await served.stop();
    loadConfig();
  });

  test('function response headers survive the REST boundary', async () => {
    const { status, lines, body } = await exchange(`${base}/api/headers`);
    assert.equal(status, 302);
    assert.equal(header(lines, 'location'), '/somewhere/else');
    assert.equal(header(lines, 'content-type'), 'application/vnd.demo+json');
    assert.equal(header(lines, 'x-custom'), 'custom-value');
    assert.deepEqual(headersNamed(lines, 'set-cookie'), ['first=1; Path=/', 'second=2; HttpOnly']);
    assert.equal(header(lines, 'x-served-by'), 'mercury');
    assert.equal(header(lines, 'x-stream-id'), undefined);
    assert.equal(header(lines, 'x-ttl'), undefined);
    assert.deepEqual(json(body), { moved: true });
  });

  test('a HEAD response carries the headers but no body', async () => {
    const { status, lines, body } = await exchange(`${base}/api/headers`, 'HEAD');
    assert.equal(status, 302);
    assert.equal(header(lines, 'location'), '/somewhere/else');
    assert.notEqual(header(lines, 'content-type'), 'application/vnd.demo+json');
    assert.equal(body.length, 0);
  });

  test('GET with a path parameter, a query and a generated correlation id', async () => {
    const { status, lines, body } = await exchange(`${base}/api/echo/eric?q=hello%20world`, 'GET', { Accept: 'application/json' });
    assert.equal(status, 200);
    assert.equal(header(lines, 'content-type'), 'application/json');
    assert.equal(header(lines, 'x-served-by'), 'mercury');
    assert.equal(header(lines, 'access-control-allow-origin'), '*');
    const data = json(body);
    assert.equal(data.user, 'eric');
    assert.equal(data.q, 'hello world');
    assert.equal(data.method, 'GET');
    assert.ok(data.my_cid);
    assert.equal(data.my_cid, header(lines, 'x-correlation-id'));
  });

  test('the response echoes an inbound correlation id', async () => {
    const { status, lines, body } = await exchange(`${base}/api/echo/eric`, 'GET', { 'X-Correlation-Id': 'cid-echo-0101' });
    assert.equal(status, 200);
    assert.equal(header(lines, 'x-correlation-id'), 'cid-echo-0101');
    assert.equal(json(body).my_cid, 'cid-echo-0101');
  });

  test('POST with a JSON body', async () => {
    const { status, body } = await exchange(`${base}/api/echo/poster`, 'POST',
      { 'Content-Type': 'application/json', 'X-Correlation-Id': 'order-777' }, '{"item":"book","qty":2}');
    assert.equal(status, 200);
    const data = json(body);
    assert.deepEqual(data.echo_body, { item: 'book', qty: 2 });
    assert.equal(data.my_cid, 'order-777');
  });

  test('the body dispatch mirrors the content-type rules', async () => {
    const probeBody = async (headers: Record<string, string>, data: string): Promise<Json> => {
      const { status, body } = await exchange(`${base}/api/probe`, 'POST', headers, data);
      assert.equal(status, 200, body.toString());
      return json(body);
    };
    assert.equal((await probeBody({ 'Content-Type': 'application/json' }, '{"item":"book"}')).kind, 'map');
    const mislabelled = await probeBody({ 'Content-Type': 'application/json' }, 'import graph from tutorial-1');
    assert.equal(mislabelled.kind, 'text');
    assert.equal(mislabelled.content, 'import graph from tutorial-1');
    const empty = await probeBody({ 'Content-Type': 'application/json' }, '');
    assert.equal(empty.kind, 'map');
    assert.deepEqual(empty.content, {});
    assert.equal((await probeBody({ 'Content-Type': 'text/plain' }, '{"item":"book"}')).kind, 'text');
    const form = await probeBody({ 'Content-Type': 'application/x-www-form-urlencoded' }, 'a=1&b=hello+world');
    assert.equal(form.kind, 'null');
    assert.deepEqual(form.query, { a: '1', b: 'hello world' });
    const raw = await probeBody({}, '{"item":"book"}');
    assert.equal(raw.kind, 'bytes');
    assert.equal(raw.content, '{"item":"book"}');
  });

  test("an unknown path is the engines' 404", async () => {
    const { status, lines, body } = await exchange(`${base}/api/nowhere`);
    assert.equal(status, 404);
    assert.equal(header(lines, 'content-type'), 'application/json');
    assert.deepEqual(json(body), { status: 404, message: 'Resource not found', type: 'error' });
  });

  test('an entry without a registered service is skipped at the start', async () => {
    const ghost = await exchange(`${base}/api/ghost`);
    assert.equal(ghost.status, 404);
    assert.equal(json(ghost.body).message, 'Resource not found');
    assert.equal((await exchange(`${base}/api/echo/alice`)).status, 200);
  });

  test('the root falls back to the /index.html entry', async () => {
    const index = await exchange(`${base}/index.html`, 'GET', { Accept: 'text/plain' });
    assert.equal(index.status, 200);
    assert.equal(index.body.toString(), 'plain response');
    const rootPage = await exchange(`${base}/`, 'GET', { Accept: 'text/plain' });
    assert.equal(rootPage.status, 200);
    assert.equal(rootPage.body.toString(), index.body.toString());
  });

  test('a returned envelope sets the status and the headers', async () => {
    const { status, lines, body } = await exchange(`${base}/api/envelope/carol`, 'GET', { Accept: 'application/json' });
    assert.equal(status, 202);
    assert.equal(header(lines, 'x-typed-reply'), 'envelope');
    assert.deepEqual(json(body), { user: 'carol', accepted: true });
  });

  test('a function failure is the standard error body, a JSON-looking one is left alone', async () => {
    const failed = await exchange(`${base}/api/fail`);
    assert.equal(failed.status, 404);
    assert.equal(header(failed.lines, 'content-type'), 'application/json');
    assert.deepEqual(json(failed.body), { status: 404, message: 'nothing here', type: 'error' });
    const custom = await exchange(`${base}/api/fail/json`);
    assert.equal(custom.status, 409);
    assert.equal(custom.body.toString(), '{"custom":true}');
  });

  test('the CORS preflight, and 405 without a CORS block', async () => {
    const preflight = await exchange(`${base}/api/echo/any`, 'OPTIONS');
    assert.equal(preflight.status, 204);
    assert.equal(header(preflight.lines, 'access-control-allow-origin'), '*');
    assert.ok((header(preflight.lines, 'access-control-allow-methods') ?? '').includes('POST'));
    const refused = await exchange(`${base}/api/text`, 'OPTIONS');
    assert.equal(refused.status, 405);
    assert.equal(json(refused.body).message, 'Method not allowed');
  });

  test('a known path under a wrong method is 405', async () => {
    const { status, body } = await exchange(`${base}/api/text`, 'PUT');
    assert.equal(status, 405);
    assert.equal(json(body).message, 'Method not allowed');
  });

  test('a slow function times out as 408', async () => {
    const { status, body } = await exchange(`${base}/api/slow`);
    assert.equal(status, 408);
    assert.deepEqual(json(body), { status: 408, message: 'Timeout for 1000 ms', type: 'error' });
  });

  test('the authentication gate and the session map, and a built-in behind it', async () => {
    const refused = await exchange(`${base}/api/secure`);
    assert.equal(refused.status, 401);
    assert.equal(json(refused.body).message, 'Unauthorized');
    const allowed = await exchange(`${base}/api/secure`, 'GET', { 'X-Api-Key': 'open-sesame' });
    assert.equal(allowed.status, 200);
    assert.deepEqual(json(allowed.body).session, { user: 'demo' });
    // a built-in service behind the entry's authentication
    assert.equal((await exchange(`${base}/ops/info`)).status, 401);
    const info = await exchange(`${base}/ops/info`, 'GET', { 'X-Api-Key': 'open-sesame' });
    assert.equal(info.status, 200);
    assert.ok('app' in json(info.body));
  });

  test("the edge starts the trace and adopts the traceparent's parent", async () => {
    const upstreamTrace = '4bf92f3577b34da6a3ce929d0e0e4736';
    const upstreamSpan = '00f067aa0ba902b7';
    const { status } = await exchange(`${base}/api/traced?flag=on`, 'GET',
      { traceparent: `00-${upstreamTrace}-${upstreamSpan}-01`, 'X-Correlation-Id': 'biz-9' });
    assert.equal(status, 200);
    // the trace path is the method and the path: the query string is left out (RFC-0019)
    assert.deepEqual(probe.trace, [upstreamTrace, 'GET /api/traced', 'biz-9']);
    await waitFor(() => {
      const services = new Set(probe.datasets.map((d) => d.trace.service));
      return services.has('http.request') && services.has('trace.probe');
    });
    const edge = probe.datasets.find((d) => d.trace.service === 'http.request')!.trace;
    const fn = probe.datasets.find((d) => d.trace.service === 'trace.probe')!.trace;
    assert.equal(edge.id, upstreamTrace);
    assert.equal(edge.parent_span_id, upstreamSpan);
    assert.equal(edge.path, 'GET /api/traced');
    assert.equal(edge.status, 200);
    assert.equal(edge.success, true);
    assert.ok(!('from' in edge));
    assert.equal(fn.parent_span_id, edge.span_id);
    assert.equal(fn.from, 'http.request');
    assert.equal(fn.path, 'GET /api/traced');
    assert.ok('round_trip' in fn);
  });

  test('the trace path leaves a fragment out', async () => {
    // a browser sends no fragment; where a client does, the trace path ends before it
    const { port } = new URL(base);
    const answer = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(Number(port), '127.0.0.1', () => {
        socket.write('GET /api/traced?flag=on#top HTTP/1.1\r\nHost: localhost\r\n' +
          'traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01\r\nConnection: close\r\n\r\n');
      });
      const chunks: Buffer[] = [];
      socket.on('data', (chunk: Buffer) => chunks.push(chunk));
      socket.on('end', () => resolve(Buffer.concat(chunks).toString('latin1')));
      socket.on('error', reject);
    });
    assert.ok(answer.startsWith('HTTP/1.1 200 '), answer.slice(0, 40));
    assert.equal(probe.trace?.[1], 'GET /api/traced');
  });

  test('content negotiation', async () => {
    const plain = await exchange(`${base}/api/text`, 'GET', { Accept: 'text/plain' });
    assert.equal(plain.status, 200);
    assert.equal(header(plain.lines, 'content-type'), 'text/plain');
    assert.equal(plain.body.toString(), 'plain response');
    const any = await exchange(`${base}/api/text`, 'GET', { Accept: '*/*' });
    assert.equal(header(any.lines, 'content-type'), 'application/json');
    assert.equal(any.body.toString(), 'plain response');
    const html = await exchange(`${base}/api/echo/html?q=1`, 'GET', { Accept: 'text/html' });
    assert.equal(header(html.lines, 'content-type'), 'text/html');
    assert.ok(html.body.toString().startsWith('<html><body><pre>\n'));
    assert.ok(html.body.toString().endsWith('\n</pre></body></html>'));
    const none = await exchange(`${base}/api/text`);
    assert.equal(header(none.lines, 'content-type'), undefined);
    assert.equal(none.body.toString(), 'plain response');
  });

  test("the request model matches the engines' keys", async () => {
    const { status, body } = await exchange(`${base}/api/request/view?q=a&q=b&single=1`, 'GET',
      { Accept: 'application/json', Cookie: 'first=alpha; second=beta', 'X-Forwarded-Proto': 'https' });
    assert.equal(status, 200);
    const data = json(body);
    assert.deepEqual(data.q, ['a', 'b']);
    assert.equal(data.single, '1');
    assert.equal(data.cookie_first, 'alpha');
    assert.equal(data.cookie_second, 'beta');
    assert.ok(!('cookie_header' in data)); // a null entry is omitted from the JSON
    assert.equal(data.query, 'q=a&q=b&single=1');
    assert.equal(data.https, true);
    assert.equal(data.ip, '127.0.0.1');
    assert.equal(data.timeout, 30);
  });

  test('the wildcard grammar', async () => {
    const accept = { Accept: '*/*' };
    assert.equal((await exchange(`${base}/api/files/a/b`, 'GET', accept)).status, 200);
    assert.equal((await exchange(`${base}/api/files`, 'GET', accept)).status, 404);
    assert.equal((await exchange(`${base}/api/v2/ping`, 'GET', accept)).status, 200);
    assert.equal((await exchange(`${base}/api/mid/x/end`, 'GET', accept)).status, 200);
    assert.equal((await exchange(`${base}/api/mid/end`, 'GET', accept)).status, 404);
  });

  test('the traceparent header names', async () => {
    // the custom global name (http.traceparent.header) delivers the context when the standard is absent
    const custom: string = '1af92f3577b34da6a3ce929d0e0e4701';
    await exchange(`${base}/api/traced`, 'GET', { 'X-Trace-Context': `00-${custom}-00f067aa0ba902b7-01` });
    assert.equal(probe.trace?.[0], custom);
    // the standard traceparent wins over the custom name
    const standard: string = '3af92f3577b34da6a3ce929d0e0e4703';
    await exchange(`${base}/api/traced`, 'GET', {
      'X-Trace-Context': '00-2af92f3577b34da6a3ce929d0e0e4702-00f067aa0ba902b7-01',
      traceparent: `00-${standard}-00f067aa0ba902b8-01`
    });
    assert.equal(probe.trace?.[0], standard);
    // the per-endpoint override beats the global name
    const endpoint: string = '5af92f3577b34da6a3ce929d0e0e4705';
    await exchange(`${base}/api/renamed/traceparent/probe`, 'GET', {
      'X-Endpoint-Trace': `00-${endpoint}-00f067aa0ba902b7-01`,
      'X-Trace-Context': '00-6af92f3577b34da6a3ce929d0e0e4706-00f067aa0ba902b8-01'
    });
    assert.equal(probe.trace?.[0], endpoint);
    // no header at all: a fresh trace id, 32 hex
    await exchange(`${base}/api/traced`);
    assert.equal(probe.trace?.[0]?.length, 32);
  });

  test("the endpoint's timeout rides the request as x-ttl", async () => {
    const stamped = await exchange(`${base}/api/echo/headers`, 'GET', { Accept: 'application/json' });
    assert.equal(json(stamped.body).headers['x-ttl'], '5000');
    const sent = await exchange(`${base}/api/echo/headers`, 'GET', { Accept: 'application/json', 'x-ttl': '1500' });
    assert.equal(json(sent.body).headers['x-ttl'], '1500');
  });

  test('a stream renders Server-Sent Events', async () => {
    const { status, lines, body } = await exchange(`${base}/api/stream`, 'POST', { Accept: 'text/event-stream' });
    assert.equal(status, 200);
    assert.equal(header(lines, 'content-type'), 'text/event-stream');
    assert.equal(header(lines, 'cache-control'), 'no-cache');
    assert.equal(header(lines, 'x-served-by'), 'mercury');
    assert.ok(header(lines, 'x-correlation-id'));
    const text = body.toString('utf-8');
    assert.ok(text.includes('data: hello\n\n'));
    assert.ok(text.includes('event: tokens\ndata: {"n":2}\n\n'));
    assert.ok(text.endsWith('event: done\ndata: {"usage":1}\n\n'));
  });

  test('a stream renders chunked text without SSE', async () => {
    // the head's content type wins over Accept: an SSE head stays SSE under */*
    const sse = await exchange(`${base}/api/stream`, 'POST', { Accept: '*/*' });
    assert.equal(sse.status, 200);
    assert.equal(header(sse.lines, 'content-type'), 'text/event-stream');
    // a JSON head renders chunked: text verbatim, a structure as one JSON line, no done frame
    const { status, lines, body } = await exchange(`${base}/api/stream/lines`, 'POST', { Accept: '*/*' });
    assert.equal(status, 200);
    assert.equal(header(lines, 'content-type'), 'application/json');
    assert.equal(body.toString(), 'hello{"n":2}\n');
  });

  test('a stream failure in band', async () => {
    const { status, body } = await exchange(`${base}/api/stream/fail`, 'POST', { Accept: 'text/event-stream' });
    assert.equal(status, 200);
    const text = body.toString('utf-8');
    assert.ok(text.includes('data: partial\n\n'));
    assert.ok(text.endsWith('event: error\ndata: {"status":503,"message":"upstream down","type":"error"}\n\n'));
  });

  test('a streaming function without the stream flag answers single-shot', async () => {
    const { status, lines, body } = await exchange(`${base}/api/stream/single`, 'POST', { Accept: 'text/plain' });
    assert.equal(status, 200);
    // the first event completes the exchange (the engines' rule): the head's content type and the
    // first segment's text, nothing more
    assert.equal(header(lines, 'content-type'), 'text/event-stream');
    assert.equal(body.toString(), 'hello');
  });

  test("the default entries serve the host's paths", async () => {
    const event = new EventEnvelope('plain.text');
    const response = await fetch(`${base}/api/event`, {
      method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-ttl': '5000' }, body: event.toBytes()
    });
    assert.equal(response.status, 200);
    const reply = EventEnvelope.fromBytes(new Uint8Array(await response.arrayBuffer()));
    assert.equal(reply.body, 'plain response');
    const info = await exchange(`${base}/info`);
    assert.equal(info.status, 200);
    assert.ok('app' in json(info.body));
    assert.equal((await exchange(`${base}/livenessprobe`)).status, 200);
  });

  test('a client that leaves a stream is noticed at the next keep-alive', async () => {
    // a device's feed is quiet for as long as nothing changes, so the idle allowance never tells the edge that the
    // client is gone: the keep-alive comment does - a ping that cannot be written ends the stream and closes the
    // sink, and the producer's `connected` turns false, so a long-lived producer stops
    appConfig().set('event.stream.keep.alive', '200ms');
    try {
      await new Promise<void>((resolve, reject) => {
        const target = new URL(`${base}/api/stream/hold`);
        const request = http.request({ host: target.hostname, port: target.port, path: target.pathname, method: 'GET' }, (response) => {
          try {
            assert.equal(response.statusCode, 200);
            assert.equal(response.headers['content-type'], 'text/event-stream');
          } catch (e) {
            reject(e);
            return;
          }
          response.destroy(); // the client leaves without reading
          resolve();
        });
        request.on('error', reject);
        request.end();
      });
      await sleep(1000);
      assert.equal(probe.heldOpen, true, 'the stream was open when the head left');
      assert.equal(probe.disconnected, 1, 'the producer learnt that nobody listens');
      await Promise.all(probe.watchers);
    } finally {
      appConfig().set('event.stream.keep.alive', undefined);
    }
  });

  // ---- upload: the bounded form of the engines' streaming upload ----

  test('a multipart upload delivers the files and the fields', async () => {
    const { status, body } = await postForm(`${base}/api/upload`, form());
    assert.equal(status, 200, body.toString());
    const data = json(body);
    assert.deepEqual(data.files, [
      { name: 'report.pdf', type: 'application/pdf', size: PDF_BYTES.length, tag: 'doc', sha256: sha256(PDF_BYTES) },
      { name: 'page.png', type: 'image/png', size: PNG_BYTES.length, tag: 'image', sha256: sha256(PNG_BYTES) }
    ]);
    assert.deepEqual(data.query, { note: 'hello world' });
    assert.equal(data.size, PDF_BYTES.length + PNG_BYTES.length);
    assert.equal(data.is_file, true);
    assert.equal(data.body_present, false);
  });

  test('a JSON post to an upload entry dispatches as usual', async () => {
    const { status, body } = await exchange(`${base}/api/upload`, 'POST', { 'Content-Type': 'application/json' }, '{"a": 1}');
    assert.equal(status, 200);
    const data = json(body);
    assert.deepEqual(data.files, []);
    assert.equal(data.is_file, false);
    assert.equal(data.body_present, true);
  });

  test('multipart to an entry without upload is bytes', async () => {
    const { status, body } = await postForm(`${base}/api/probe`, form());
    assert.equal(status, 200);
    const data = json(body);
    assert.equal(data.kind, 'bytes');
    assert.ok(String(data.content).includes('report.pdf'));
  });

  test('an upload refuses a nested multipart part', async () => {
    // an upload's parts are text fields and files: a part that is multipart itself is refused by name -
    // wherever it stands in the body, with or without a filename
    const nested: Part = [['Content-Disposition: form-data; name="files"', 'Content-Type: multipart/mixed; boundary=inner'], INNER];
    const named: Part = [['Content-Disposition: form-data; name="files"; filename="bundle"',
      'Content-Type: Multipart/Mixed; boundary=inner'], INNER];
    const bare: Part = [['Content-Disposition: form-data; name="files"', 'Content-Type: multipart/related'], Buffer.from('x')];
    const note = textField('note', 'hello');
    const refused: Record<string, Part[]> = {
      'ahead of a field': [nested, note],
      'ahead of a file': [nested, filePart('doc', 'a.bin', Buffer.from([1, 2]))],
      'after a field': [note, nested],
      alone: [nested],
      'with a filename, ahead of a field': [named, note],
      'with a filename, after a field': [note, named],
      'without a boundary of its own': [bare, note]
    };
    for (const [name, parts] of Object.entries(refused)) {
      const form = multipartBody(...parts);
      const { status, lines, body } = await exchange(`${base}/api/upload`, 'POST', form.headers, form.body);
      assert.equal(status, 400, name);
      assert.equal(header(lines, 'content-type'), 'application/json', name);
      assert.deepEqual(json(body), { status: 400, message: NESTED_PART, type: 'error' }, name);
    }
    // the same form without the nested part is delivered
    const form = multipartBody(note, filePart('doc', 'a.bin', Buffer.from([1, 2])));
    const { status, body } = await exchange(`${base}/api/upload`, 'POST', form.headers, form.body);
    assert.equal(status, 200);
    assert.deepEqual(json(body).query, { note: 'hello' });
    assert.deepEqual(json(body).files.map((f: Json) => f.name), ['a.bin']);
  });

  test('an upload whose parts do not follow the declared boundary is 400', async () => {
    // the content type declares the boundary a,b and the parts are delimited by a: no reading of the
    // header may deliver them
    const body = '--a\r\nContent-Disposition: form-data; name="note"\r\n\r\nhello\r\n--a--\r\n';
    const headers = { 'Content-Type': 'multipart/form-data; boundary=a,b', Accept: 'application/json' };
    const reply = await exchange(`${base}/api/upload`, 'POST', headers, body);
    assert.equal(reply.status, 400);
    assert.ok(String(json(reply.body).message).startsWith('Invalid multipart body - '), reply.body.toString());
  });

  // ---- the host's limit on a body it reads into memory ----

  test("a body over the host's limit is the engines' 413", async () => {
    // a body over 16 MiB is refused in the engines' error body - behind an entry, and behind the default
    // entry of the Event API - where the host used to read whatever arrived
    const octets = { 'Content-Type': 'application/octet-stream', Accept: 'application/json' };
    for (const path of ['/api/upload', '/api/event']) {
      const { status, lines, body } = await exchange(`${base}${path}`, 'POST', octets, Buffer.alloc(BODY_LIMIT + 1));
      assert.equal(status, 413, path);
      assert.equal(header(lines, 'content-type'), 'application/json', path);
      assert.equal(body.toString('utf-8'), BODY_TOO_LARGE, path);
    }
    // a body of exactly the limit is read and delivered
    const { status, body } = await exchange(`${base}/api/upload`, 'POST', octets, Buffer.alloc(BODY_LIMIT));
    assert.equal(status, 200);
    assert.equal(json(body).body_present, true);
  });
});

const BOUNDARY = 'mercury-test-boundary';
type Part = [string[], Buffer];

/**
 * A multipart/form-data request written out part by part - each part its header lines and its
 * content - so both packs post the same bytes.
 */
function multipartBody(...parts: Part[]): { headers: Record<string, string>; body: Buffer } {
  const chunks: Buffer[] = [];
  for (const [lines, content] of parts) {
    chunks.push(Buffer.from(`--${BOUNDARY}\r\n${lines.join('\r\n')}\r\n\r\n`, 'utf-8'), content, Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${BOUNDARY}--\r\n`));
  return {
    headers: { 'Content-Type': `multipart/form-data; boundary=${BOUNDARY}`, Accept: 'application/json' },
    body: Buffer.concat(chunks)
  };
}

const textField = (name: string, text: string): Part =>
  [[`Content-Disposition: form-data; name="${name}"`], Buffer.from(text, 'utf-8')];
const filePart = (name: string, filename: string, content: Buffer): Part =>
  [[`Content-Disposition: form-data; name="${name}"; filename="${filename}"`, 'Content-Type: application/octet-stream'], content];

const NESTED_PART = 'Upload takes text fields and files, not a nested multipart part';
const INNER = Buffer.from('--inner\r\nContent-Disposition: attachment; filename="a.txt"\r\nContent-Type: text/plain\r\n\r\nAAA\r\n'
  + '--inner\r\nContent-Disposition: attachment; filename="b.txt"\r\nContent-Type: text/plain\r\n\r\nBBB\r\n'
  + '--inner--');
const BODY_LIMIT = 16 * 1024 * 1024;
const BODY_TOO_LARGE = '{\n  "status": 413,\n  "message": "Request body exceeds 16777216 bytes",\n  "type": "error"\n}';

const PDF_BYTES = Buffer.from('%PDF-1.4 a small document');
const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(' a small image')]);
const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex');

function form(): FormData {
  const data = new FormData();
  data.append('doc', new Blob([PDF_BYTES], { type: 'application/pdf' }), 'report.pdf');
  data.append('image', new Blob([PNG_BYTES], { type: 'image/png' }), 'page.png');
  data.append('note', 'hello world');
  return data;
}

/** The form as a multipart body - encoded by the runtime, posted without a library. */
async function postForm(url: string, data: FormData): Promise<Exchange> {
  const encoded = new Response(data);
  const body = Buffer.from(await encoded.arrayBuffer());
  return exchange(url, 'POST', { 'Content-Type': encoded.headers.get('content-type')! }, body);
}

const DEFAULT_OVERRIDE_YAML = `rest:
  - service: "event.api.service"
    methods: ['POST']
    url: "/api/event"
    timeout: 60s
    cors: cors_1
    tracing: true
cors:
  - id: cors_1
    options:
      - "Access-Control-Allow-Origin: *"
    headers:
      - "Access-Control-Allow-Origin: *"
`;

const NAMES_YAML = `rest:
  - service: "names.view"
    methods: ['GET', 'POST']
    url: "/names/{__proto__}/{constructor}"
    authentication: "names.auth"
    upload: true
`;
// what the function behind the entry sees of the requests of the test below, the same in both packs
const NAMES_SEEN: Json = JSON.parse(`{
  "path": {"__proto__": "one", "constructor": "two"},
  "query": {"__proto__": "q1", "constructor": ["q2", "q3"], "toString": "q4"},
  "cookies": {"__proto__": "k1", "constructor": "k2"},
  "session": {"__proto__": "s1", "constructor": "s2"},
  "header": "h1",
  "absent": {"query": true, "cookie": true, "session": true, "path": true}
}`);

test('a name every object carries is a name like any other', async () => {
  // __proto__, constructor and toString - names every object here carries - as a query parameter, a
  // form field, an upload's field, a cookie, a header, a path parameter and a session key reach the
  // function as plain values, and one the request does not hold reads as any name it does not
  // hold: the same request reads the same in both packs
  const registry = new FunctionRegistry();
  registry.register('names.auth', async () =>
    new EventEnvelope().setHeader('__proto__', 's1').setHeader('constructor', 's2').setBody(true));
  registry.register('names.view', async (_headers, body) => {
    const request = new AsyncHttpRequest(body);
    return {
      path: request.pathParameters, query: request.queryParametersMap, cookies: request.cookies,
      session: request.session, header: request.header('__proto__'),
      absent: {
        query: request.queryParameter('valueOf') === undefined, cookie: request.cookie('toString') === undefined,
        session: request.sessionInfo('toString') === undefined, path: request.pathParameter('toString') === undefined
      }
    };
  });
  // written as JSON, where __proto__ is a key like any other: in an object literal it is not
  const sent: Record<string, string> = JSON.parse('{"Cookie": "__proto__=k1; constructor=k2", "__proto__": "h1"}');
  const withQuery = (query: Json): Json => ({ ...NAMES_SEEN, query });
  configured(NAMES_YAML);
  const served = await start(registry);
  try {
    const url = `${served.base}/names/one/two`;
    let reply = await exchange(`${url}?__proto__=q1&constructor=q2&constructor=q3&toString=q4`, 'GET', sent);
    assert.equal(reply.status, 200);
    assert.deepEqual(json(reply.body), NAMES_SEEN);
    // a form's fields, and an upload's, join the query parameters under the same names
    reply = await exchange(url, 'POST', { ...sent, 'Content-Type': 'application/x-www-form-urlencoded' },
      '__proto__=q1&constructor=q2&constructor=q3&toString=q4');
    assert.equal(reply.status, 200);
    assert.deepEqual(json(reply.body), withQuery({ ...NAMES_SEEN.query, constructor: 'q3' }));
    const multipart = multipartBody(textField('__proto__', 'q1'), textField('toString', 'q4'));
    reply = await exchange(url, 'POST', { ...sent, ...multipart.headers }, multipart.body);
    assert.equal(reply.status, 200);
    assert.deepEqual(json(reply.body), withQuery(JSON.parse('{"__proto__": "q1", "toString": "q4"}')));
  } finally {
    await served.stop();
    loadConfig();
  }
});

test('a user entry overrides a default and adds CORS', async () => {
  configured(DEFAULT_OVERRIDE_YAML);
  const served = await start(buildRegistry(new Probe()));
  try {
    const response = await fetch(`${served.base}/api/event`, {
      method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: new EventEnvelope('plain.text').toBytes()
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
    const preflight = await exchange(`${served.base}/api/event`, 'OPTIONS');
    assert.equal(preflight.status, 204);
    assert.equal(header(preflight.lines, 'access-control-allow-origin'), '*');
    // the other defaults are still merged
    assert.equal((await exchange(`${served.base}/health`)).status, 200);
  } finally {
    await served.stop();
    loadConfig();
  }
});

test('rest.automation off leaves the host unchanged', async () => {
  configured(REST_YAML, { 'rest.automation': false });
  const registry = buildRegistry(new Probe());
  const served = await start(registry);
  try {
    assert.equal(served.api.rest, undefined);
    const { status, body } = await exchange(`${served.base}/api/echo/eric`);
    assert.equal(status, 404);
    assert.equal(json(body).message, 'Resource not found');
  } finally {
    await served.stop();
    loadConfig();
  }
});

test('a missing rest.yaml serves the defaults only', async () => {
  configured(undefined);
  const served = await start(buildRegistry(new Probe()));
  try {
    assert.ok(served.api.rest);
    assert.deepEqual(served.api.rest.table.routes.map((r) => r.url).sort(),
      ['/api/event', '/info', '/info/routes', '/env', '/health', '/livenessprobe'].sort());
    assert.equal((await exchange(`${served.base}/info`)).status, 200);
  } finally {
    await served.stop();
    loadConfig();
  }
});

test('an invalid rest.yaml fails the start', () => {
  configured("rest:\n  - service: http.flow.adapter\n    flow: demo\n    methods: ['GET']\n    url: /x\n");
  try {
    assert.throws(() => new EventApiServer(buildRegistry(new Probe())), (e: unknown) => {
      assert.ok(e instanceof AppException);
      assert.ok(e.message.includes('flow binding is not available in a language pack'), e.message);
      return true;
    });
  } finally {
    loadConfig();
  }
});

test('the file: location form', () => {
  const elsewhere = path.join(root, 'elsewhere', 'routes.yaml');
  write(elsewhere, "rest:\n  - service: plain.text\n    methods: ['GET']\n    url: /elsewhere\n");
  configured(undefined, { 'yaml.rest.automation': `file:${elsewhere}` });
  try {
    const api = new EventApiServer(buildRegistry(new Probe()));
    assert.ok(api.rest);
    assert.ok(api.rest.table.hasUrl('/elsewhere'));
  } finally {
    loadConfig();
  }
});

const EXTENSION_YAML = `rest:
  - service: "plain.text"
    methods: ['GET']
    url: "/ext/claimed"
`;

test("entries win over an extension's routes and over files", async () => {
  configured(EXTENSION_YAML, {}, {
    'index.html': '<h1>bundle</h1>', 'about.html': '<h1>about</h1>', 'style.css': 'body {}',
    'ext/claimed': "a file at an entry's path"
  });
  const mount: RouteMounter = async (_req, res, url) => {
    if (url.pathname === '/ext/claimed' || url.pathname === '/ext/free') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(url.pathname === '/ext/claimed' ? 'extension' : 'extension free');
      return true;
    }
    return false;
  };
  const served = await start(buildRegistry(new Probe()), [mount]);
  try {
    assert.equal((await exchange(`${served.base}/ext/claimed`, 'GET', { Accept: 'text/plain' })).body.toString(), 'plain response');
    assert.equal((await exchange(`${served.base}/ext/free`)).body.toString(), 'extension free');
    const about = await exchange(`${served.base}/about.html`);
    assert.equal(about.status, 200);
    assert.equal(about.body.toString(), '<h1>about</h1>');
  } finally {
    await served.stop();
    loadConfig();
  }
});

const STATIC_YAML = `rest:
  - service: "plain.text"
    methods: ['GET']
    url: "/api/text"
static-content:
  no-cache-pages: ["/", "/index.html"]
  filter:
    path: ["/", "/private/*", "*.html"]
    exclusion: ["*.css"]
    service: "http.request.filter"
`;

test('the static-content filter and the no-cache pages', async () => {
  configured(STATIC_YAML, {}, {
    'index.html': '<h1>bundle</h1>', 'about.html': '<h1>about</h1>', 'style.css': 'body {}',
    'private/page.html': '<h1>private</h1>'
  });
  const registry = buildRegistry(new Probe());
  const seen: Json[] = [];
  registry.register('http.request.filter', async (_headers, body) => {
    const request = new AsyncHttpRequest(body);
    seen.push(request.toMap());
    if (request.url.startsWith('/private/')) {
      return new EventEnvelope().setStatus(302).setHeader('Location', '/login');
    }
    return new EventEnvelope().setHeader('x-filter', 'demo');
  });
  const served = await start(registry);
  try {
    const about = await exchange(`${served.base}/about.html`);
    assert.equal(about.status, 200);
    assert.equal(about.body.toString(), '<h1>about</h1>');
    assert.equal(header(about.lines, 'x-filter'), 'demo');
    assert.ok(header(about.lines, 'etag'));
    assert.equal(header(about.lines, 'pragma'), undefined);
    const last = seen.at(-1)!;
    assert.equal(last.method, 'GET');
    assert.equal(last.url, '/about.html');
    assert.equal(last.body, null);
    assert.ok('headers' in last);
    const css = await exchange(`${served.base}/style.css`);
    assert.equal(css.status, 200);
    assert.equal(header(css.lines, 'x-filter'), undefined);
    const priv = await exchange(`${served.base}/private/page.html`);
    assert.equal(priv.status, 302);
    assert.equal(header(priv.lines, 'location'), '/login');
    assert.equal(priv.body.length, 0);
    const index = await exchange(`${served.base}/`);
    assert.equal(index.status, 200);
    assert.equal(index.body.toString(), '<h1>bundle</h1>');
    assert.equal(header(index.lines, 'cache-control'), 'no-cache, no-store');
    assert.equal(header(index.lines, 'pragma'), 'no-cache');
    assert.equal(header(index.lines, 'expires'), 'Thu, 01 Jan 1970 00:00:00 GMT');
    const text = await exchange(`${served.base}/api/text`, 'GET', { Accept: 'text/plain' });
    assert.equal(text.status, 200);
    assert.equal(text.body.toString(), 'plain response');
    const missing = await exchange(`${served.base}/missing.html`);
    assert.equal(missing.status, 404);
    assert.equal(json(missing.body).message, 'Resource not found');
  } finally {
    await served.stop();
    loadConfig();
  }
});

/** A GET whose request target is sent as written: `exchange` writes it through `URL`, which escapes a `'`. */
function getAsWritten(base: string, target: string): Promise<{ status: number; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const { hostname, port } = new URL(base);
    const request = http.request({ host: hostname, port, path: target, method: 'GET' }, (response) => {
      response.resume();
      response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers }));
    });
    request.on('error', reject);
    request.end();
  });
}

type QueryCase = [string, Record<string, string | string[]>];

const QUERY_YAML = `rest:
  - service: "query.keep"
    methods: ['GET']
    url: "/api/query"
`;

test('the query string is raw and its values are decoded once', async () => {
  configured(QUERY_YAML);
  const received: AsyncHttpRequest[] = [];
  const registry = new FunctionRegistry();
  registry.register('query.keep', async (_headers, body) => {
    received.push(new AsyncHttpRequest(body));
    return 'ok';
  });
  const cases: QueryCase[] = [
    ['next=https%3A%2F%2Fshop.example%2Fs%3Fq%3Dred%2520shoes%2526hats',
      { next: 'https://shop.example/s?q=red%20shoes%26hats' }],
    ['q=50%2541', { q: '50%41' }],
    ['q=5%25ab', { q: '5%ab' }],
    ['q=100%25', { q: '100%' }],
    ['q=a%2Bb&q=c+d%20e&x=1%262%3D3', { q: ['a+b', 'c d e'], x: '1&2=3' }],
    // the host's URL would hand this one over as q=%27a%27
    ["q='a'", { q: "'a'" }]
  ];
  const served = await start(registry);
  try {
    for (const [sent, expected] of cases) {
      const { status } = await getAsWritten(served.base, `/api/query?${sent}`);
      assert.equal(status, 200, sent);
      const request = received.at(-1)!;
      assert.deepEqual(request.queryParametersMap, expected, sent);
      assert.equal(request.queryString, sent);
    }
  } finally {
    await served.stop();
    loadConfig();
  }
});

test('the static-content filter is given query values that are decoded once', async () => {
  configured(STATIC_YAML, {}, { 'about.html': '<h1>about</h1>' });
  const seen: AsyncHttpRequest[] = [];
  const registry = buildRegistry(new Probe());
  registry.register('http.request.filter', async (_headers, body) => {
    seen.push(new AsyncHttpRequest(body));
    return new EventEnvelope().setHeader('x-filter', 'demo');
  });
  const cases: QueryCase[] = [
    ['next=https%3A%2F%2Fshop.example%2Fs%3Fq%3Dred%2520shoes%2526hats',
      { next: 'https://shop.example/s?q=red%20shoes%26hats' }],
    ['q=50%2541', { q: '50%41' }],
    ['a%2520b=1&q=a%2Bb&q=c+d%20e', { 'a%20b': '1', q: ['a+b', 'c d e'] }]
  ];
  const served = await start(registry);
  try {
    for (const [sent, expected] of cases) {
      const { status, headers } = await getAsWritten(served.base, `/about.html?${sent}`);
      assert.equal(status, 200, sent);
      assert.equal(headers['x-filter'], 'demo');
      assert.deepEqual(seen.at(-1)!.queryParametersMap, expected, sent);
    }
  } finally {
    await served.stop();
    loadConfig();
  }
});

const CORS_ERRORS_YAML = `rest:
  - service: "cors.slow"
    methods: ['GET']
    url: "/api/slow"
    timeout: 1s
    cors: cors_1
  - service: "cors.slow"
    methods: ['GET']
    url: "/api/refused"
    timeout: 1s
    cors: cors_1
    authentication: "cors.refuse"
  - service: "cors.unrenderable"
    methods: ['GET']
    url: "/api/unrenderable"
    timeout: 1s
    cors: cors_1
  - service: "cors.slow"
    methods: ['POST']
    url: "/api/upload"
    timeout: 1s
    cors: cors_1
    upload: true
  - service: "info.actuator.service"
    methods: ['GET']
    url: "/info"
    timeout: 1s
    cors: cors_1
    authentication: "cors.refuse"
  - service: "info.actuator.service"
    methods: ['POST']
    url: "/info"
    timeout: 1s
    cors: cors_1
    upload: true
  - service: "event.api.service"
    methods: ['POST']
    url: "/api/event"
    timeout: 1s
    cors: cors_1
  - service: "cors.slow"
    methods: ['GET']
    url: "/api/private"
    authentication: "cors.refuse"
cors:
  - id: cors_1
    headers:
      - "Access-Control-Allow-Origin: https://app.example"
`;

test('the CORS headers ride the errors of the edge', async () => {
  configured(CORS_ERRORS_YAML);
  const registry = new FunctionRegistry();
  registry.register('cors.slow', async () => {
    await sleep(2500);
  });
  registry.register('cors.refuse', async () => false);
  registry.register('cors.unrenderable', async () => ({ value: 10n }));
  const served = await start(registry);
  try {
    const malformed = { 'Content-Type': 'multipart/form-data; boundary=b' };
    // an envelope for the slow function: the built-in Event API answers its own timeout
    const octets = { 'Content-Type': 'application/octet-stream' };
    const slowEvent = Buffer.from(new EventEnvelope('cors.slow').toBytes());
    const cases: Array<[string, string, Record<string, string>, Buffer | string | undefined, number]> = [
      ['GET', '/api/slow', {}, undefined, 408],
      ['GET', '/api/refused', {}, undefined, 401],
      ['GET', '/api/unrenderable', {}, undefined, 500],
      ['POST', '/api/upload', malformed, 'x', 400],
      ['GET', '/info', {}, undefined, 401],
      ['POST', '/info', malformed, 'x', 400],
      ['POST', '/api/event', octets, slowEvent, 408]
    ];
    for (const [method, path, headers, data, expected] of cases) {
      const { status, lines } = await exchange(`${served.base}${path}`, method, headers, data);
      assert.equal(status, expected, path);
      assert.equal(header(lines, 'access-control-allow-origin'), 'https://app.example', path);
    }
    // no CORS block, no CORS headers
    const priv = await exchange(`${served.base}/api/private`);
    assert.equal(priv.status, 401);
    assert.equal(header(priv.lines, 'access-control-allow-origin'), undefined);
  } finally {
    await served.stop();
    loadConfig();
  }
});

test('cors lines resolve configuration references', () => {
  process.env.REST_TEST_ORIGIN = 'https://app.example';
  try {
    configured(REST_YAML.replace('${api.origin:*}', '${REST_TEST_ORIGIN:*}'));
    const api = new EventApiServer(buildRegistry(new Probe()));
    assert.ok(api.rest);
    const entry = api.rest.table.find('GET', '/api/echo/x');
    assert.ok(entry?.info.cors);
    assert.deepEqual(entry.info.cors.headers, [['Access-Control-Allow-Origin', 'https://app.example']]);
  } finally {
    delete process.env.REST_TEST_ORIGIN;
    loadConfig();
  }
});

const FLAGS_YAML = `rest:
  - service: "plain.text"
    methods: ['POST']
    url: "/api/flags/environment"
    tracing: \${REST_TEST_TRACING:true}
    stream: \${REST_TEST_STREAM:false}
    upload: \${REST_TEST_UPLOAD}
  - service: "plain.text"
    methods: ['POST']
    url: "/api/flags/configuration"
    tracing: \${rest.test.flag}
    stream: \${REST_TEST_UNSET:false}
    upload: \${REST_TEST_UNSET:}
`;

/** The flags' application folder: the rest.yaml beside an application.yml that holds a boolean. */
function flagsConfigured(): void {
  const folder = configured(FLAGS_YAML);
  write(path.join(folder, 'resources', 'application.yml'), 'rest.test.flag: true\n');
  loadConfig(undefined, folder);
  appConfig().set('rest.automation', true);
}

function flagsOf(table: RoutingTable, url: string): Json {
  const entry = table.find('POST', url);
  assert.ok(entry, url);
  return { tracing: entry.info.tracing, stream: entry.info.stream, upload: entry.info.upload };
}

test("an entry's flags resolve configuration references", () => {
  // a reference resolves to text - its default, an environment variable - or to the value of a
  // configuration key; a flag reads each of them as the Java engine does
  delete process.env.REST_TEST_TRACING;
  delete process.env.REST_TEST_UNSET;
  process.env.REST_TEST_STREAM = 'TRUE';
  process.env.REST_TEST_UPLOAD = 'true';
  try {
    flagsConfigured();
    const api = new EventApiServer(buildRegistry(new Probe()));
    assert.ok(api.rest);
    // the default after the colon, an environment variable over its default, one without a default
    assert.deepEqual(flagsOf(api.rest.table, '/api/flags/environment'), { tracing: true, stream: true, upload: true });
    // a configuration key that holds a boolean, a default of false, an empty default
    assert.deepEqual(flagsOf(api.rest.table, '/api/flags/configuration'), { tracing: true, stream: false, upload: false });
  } finally {
    delete process.env.REST_TEST_STREAM;
    delete process.env.REST_TEST_UPLOAD;
    loadConfig();
  }
});

test('a flag reference that is neither true nor false fails the start', () => {
  process.env.REST_TEST_TRACING = 'on';
  process.env.REST_TEST_UPLOAD = 'true';
  try {
    flagsConfigured();
    assert.throws(() => new EventApiServer(buildRegistry(new Probe())), (e: unknown) => {
      assert.ok(e instanceof AppException);
      assert.equal(e.status, 400);
      assert.equal(e.message, "rest[0] 'tracing' must be true or false");
      return true;
    });
  } finally {
    delete process.env.REST_TEST_TRACING;
    delete process.env.REST_TEST_UPLOAD;
    loadConfig();
  }
});

test('an upload over the bound is 413', async () => {
  configured(REST_YAML, { 'rest.upload.max.bytes': 40 });
  const served = await start(buildRegistry(new Probe()));
  try {
    const { status, body } = await postForm(`${served.base}/api/upload`, form());
    assert.equal(status, 413);
    assert.deepEqual(json(body), { status: 413, message: 'Upload exceeds 40 bytes', type: 'error' });
  } finally {
    await served.stop();
    loadConfig();
  }
});

test('the upload bound counts a text field in bytes', async () => {
  // the bound is a number of bytes: a field counts as the bytes that arrived, not as the length of its
  // text - 600 two-byte characters are 1,200 bytes
  const tooLarge = { status: 413, message: 'Upload exceeds 1000 bytes', type: 'error' };
  const over: Record<string, Part[]> = {
    '600 two-byte characters': [textField('note', 'é'.repeat(600))],
    '334 three-byte characters': [textField('note', '€'.repeat(334))],
    '260 four-byte characters': [textField('note', '😀'.repeat(260))],
    'a 600-byte file and 300 two-byte characters': [filePart('doc', 'a.bin', Buffer.alloc(600, 1)), textField('note', 'é'.repeat(300))]
  };
  const within: Record<string, Part[]> = {
    '500 two-byte characters': [textField('note', 'é'.repeat(500))],
    'a 400-byte file and 300 two-byte characters': [filePart('doc', 'a.bin', Buffer.alloc(400, 1)), textField('note', 'é'.repeat(300))]
  };
  configured(REST_YAML, { 'rest.upload.max.bytes': 1000 });
  const served = await start(buildRegistry(new Probe()));
  try {
    for (const [name, parts] of Object.entries(over)) {
      const form = multipartBody(...parts);
      const { status, body } = await exchange(`${served.base}/api/upload`, 'POST', form.headers, form.body);
      assert.equal(status, 413, name);
      assert.deepEqual(json(body), tooLarge, name);
    }
    for (const [name, parts] of Object.entries(within)) {
      const form = multipartBody(...parts);
      const { status, body } = await exchange(`${served.base}/api/upload`, 'POST', form.headers, form.body);
      assert.equal(status, 200, name);
      assert.deepEqual(json(body).query, { note: parts.at(-1)![1].toString('utf-8') }, name);
    }
  } finally {
    await served.stop();
    loadConfig();
  }
});

// ---- a reply that cannot be rendered ----

const UNRENDERABLE_YAML = `rest:
  - service: "unrenderable.reply"
    methods: ['GET']
    url: "/api/unrenderable"
    tracing: true
  - service: "unrenderable.events"
    methods: ['GET']
    url: "/api/unrenderable/events"
    stream: true
    tracing: true
  - service: "unrenderable.lines"
    methods: ['GET']
    url: "/api/unrenderable/lines"
    stream: true
    tracing: true
`;
const UNRENDERABLE = '{\n  "status": 500,\n  "message": "Reply cannot be rendered",\n  "type": "error"\n}';
const UNRENDERABLE_FRAME = 'event: error\ndata: {"status":500,"message":"Reply cannot be rendered","type":"error"}\n\n';

/** Functions whose reply the serializer refuses: a BigInt is not JSON. */
function unrenderableRegistry(probe: Probe): FunctionRegistry {
  const registry = buildRegistry(probe);
  registry.register('unrenderable.reply', async () => ({ when: 10n }));
  registry.register('unrenderable.events', async (_headers, event) => {
    const out = EventStreamWriter.fromRequest(event as EventEnvelope, registry);
    out.first(200, 'text/event-stream');
    out.write('one');
    out.write({ when: 10n });
    out.write('three');
    out.close();
  }, { interceptor: true });
  registry.register('unrenderable.lines', async (_headers, event) => {
    const out = EventStreamWriter.fromRequest(event as EventEnvelope, registry);
    out.first(200, 'application/json');
    out.write('one');
    out.write({ when: 10n });
    out.write('three');
    out.close();
  }, { interceptor: true });
  return registry;
}

/** The edge's `http.request` record of the request for `path`. */
async function edgeRecord(probe: Probe, path: string): Promise<Json> {
  const found = (): Json[] => probe.datasets.map((d) => d.trace)
    .filter((trace) => trace.service === 'http.request' && trace.path === `GET ${path}`);
  await waitFor(() => found().length > 0);
  return found()[0];
}

test("a reply that cannot be rendered is the engines' 500 and is traced", async () => {
  const probe = new Probe();
  configured(UNRENDERABLE_YAML);
  const served = await start(unrenderableRegistry(probe));
  try {
    const { status, lines, body } = await exchange(`${served.base}/api/unrenderable`, 'GET', { Accept: 'application/json' });
    assert.equal(status, 500);
    assert.equal(header(lines, 'content-type'), 'application/json');
    assert.equal(body.toString('utf-8'), UNRENDERABLE);
    const edge = await edgeRecord(probe, '/api/unrenderable');
    assert.equal(edge.status, 500);
    assert.equal(edge.success, false);
    assert.equal(edge.exception, 'Reply cannot be rendered');
  } finally {
    await served.stop();
    loadConfig();
  }
});

test('a segment that cannot be rendered fails the stream in band and is traced', async () => {
  const probe = new Probe();
  configured(UNRENDERABLE_YAML);
  const served = await start(unrenderableRegistry(probe));
  try {
    // Server-Sent Events: the segments before it, then the error frame - nothing after it
    const events = await exchange(`${served.base}/api/unrenderable/events`, 'GET', { Accept: 'text/event-stream' });
    assert.equal(events.status, 200);
    assert.equal(header(events.lines, 'content-type'), 'text/event-stream');
    assert.equal(events.body.toString('utf-8'), `data: one\n\n${UNRENDERABLE_FRAME}`);
    const eventsEdge = await edgeRecord(probe, '/api/unrenderable/events');
    assert.equal(eventsEdge.status, 500);
    assert.equal(eventsEdge.exception, 'Reply cannot be rendered');
    // a chunked stream has no error frame: it ends, and the record tells
    const chunked = await exchange(`${served.base}/api/unrenderable/lines`, 'GET', { Accept: '*/*' });
    assert.equal(chunked.status, 200);
    assert.equal(header(chunked.lines, 'content-type'), 'application/json');
    assert.equal(chunked.body.toString('utf-8'), 'one');
    const chunkedEdge = await edgeRecord(probe, '/api/unrenderable/lines');
    assert.equal(chunkedEdge.status, 500);
    assert.equal(chunkedEdge.exception, 'Reply cannot be rendered');
  } finally {
    await served.stop();
    loadConfig();
  }
});

// ---- the loose ends: one rule for a setting, an upload, a refusal ----

test('the edge reads every upload case as the reader does', async () => {
  // every upload case of the shared vectors through the edge over HTTP: the files and the fields a
  // function receives, or the engines' error body with the reader's status and message
  const byBound = new Map<number, Json[]>();
  for (const c of vectors.upload_cases as Json[]) {
    const bound = c.bound ?? UPLOAD_BOUND;
    byBound.set(bound, [...(byBound.get(bound) ?? []), c]);
  }
  for (const [bound, cases] of byBound) {
    configured(REST_YAML, { 'rest.upload.max.bytes': bound });
    const served = await start(buildRegistry(new Probe()));
    try {
      for (const c of cases) {
        const headers = { 'Content-Type': c.content_type, Accept: 'application/json' };
        const { status, body } = await exchange(`${served.base}/api/upload`, 'POST', headers, uploadBody(c));
        const reply = json(body);
        if ('error' in c) {
          assert.equal(status, c.status, c.name);
          assert.deepEqual(reply, { status: c.status, message: c.error, type: 'error' }, c.name);
          continue;
        }
        assert.equal(status, 200, c.name);
        assert.deepEqual(reply.files, (c.files as Json[]).map((f) => ({
          name: f.name, type: f.content_type, size: f.size, tag: f.tag,
          sha256: sha256(Buffer.from(f.content_base64, 'base64'))
        })), c.name);
        assert.deepEqual(reply.query, c.fields, c.name);
      }
    } finally {
      await served.stop();
      loadConfig();
    }
  }
});

test('an upload that outgrows its bound by more than its framing is refused unread', async () => {
  // the body is read within the bound and the megabyte its delimiters and headers may take: one that
  // outgrows that is the 413 of the bound, whatever its parts would have been
  const headers = { 'Content-Type': `multipart/form-data; boundary=${BOUNDARY}`, Accept: 'application/json' };
  configured(REST_YAML, { 'rest.upload.max.bytes': 40 });
  const served = await start(buildRegistry(new Probe()));
  try {
    const over = await exchange(`${served.base}/api/upload`, 'POST', headers, Buffer.alloc(40 + 1024 * 1024 + 1, 'x'));
    assert.equal(over.status, 413);
    assert.deepEqual(json(over.body), { status: 413, message: 'Upload exceeds 40 bytes', type: 'error' });
    // a body that small is read, and refused for what it is
    const within = await exchange(`${served.base}/api/upload`, 'POST', headers, Buffer.alloc(40 + 1024 * 1024, 'x'));
    assert.equal(within.status, 400);
    assert.equal(json(within.body).message,
      'Invalid multipart body - no part is delimited by the boundary the content type declares');
  } finally {
    await served.stop();
    loadConfig();
  }
});

const OVERRIDE_YAML = `rest:
  - service: "plain.text"
    methods: ['POST']
    url: "/api/override"
    tracing: \${rest.test.flag:false}
    timeout: \${rest.test.timeout:10s}
`;

/** The override entry's application folder: the rest.yaml beside an application.yml that turns the flag off. */
function overrideConfigured(settings: Record<string, unknown> = {}): void {
  const folder = configured(OVERRIDE_YAML);
  write(path.join(folder, 'resources', 'application.yml'), 'rest.test.flag: false\n');
  loadConfig(undefined, folder);
  const config = appConfig();
  config.set('rest.automation', true);
  for (const [key, value] of Object.entries(settings)) {
    config.set(key, value);
  }
}

test('a reference in rest.yaml sees an override', () => {
  // `tracing: ${flag:false}` with -Dflag=true is on, as in the Java engine: a reference reads the
  // key as a key is read - an override before the file's value
  try {
    overrideConfigured();
    let api = new EventApiServer(buildRegistry(new Probe()));
    let entry = api.rest?.table.find('POST', '/api/override');
    assert.ok(entry);
    assert.equal(entry.info.tracing, false);
    assert.equal(entry.info.timeoutMs, 10000);
    overrideConfigured({ 'rest.test.flag': 'true', 'rest.test.timeout': '45s' });
    api = new EventApiServer(buildRegistry(new Probe()));
    entry = api.rest?.table.find('POST', '/api/override');
    assert.ok(entry);
    assert.equal(entry.info.tracing, true);
    assert.equal(entry.info.timeoutMs, 45000);
  } finally {
    loadConfig();
  }
});

const KEEP_ALIVE_RULE = 'event.stream.keep.alive must be a duration such as 30s, 2m or 500ms'
  + ' (seconds, ms, s, m, h, d), or 0 for none';
const UPLOAD_BOUND_RULE = 'rest.upload.max.bytes must be a whole number >= 0';
const TIMEOUT_RULE = "rest[0] 'timeout' must be a duration such as 30s, 2m or 1500ms (seconds, ms, s, m, h, d)";
const WRONG_SETTINGS: Array<[string, unknown, string]> = [
  ['rest.automation', 'maybe', 'rest.automation must be true or false'],
  ['rest.automation', 'yes', 'rest.automation must be true or false'],
  ['rest.automation', 1, 'rest.automation must be true or false'],
  ['rest.automation', ' true ', 'rest.automation must be true or false'],
  ['rest.upload.max.bytes', '12abc', UPLOAD_BOUND_RULE],
  ['rest.upload.max.bytes', '1_000', UPLOAD_BOUND_RULE],
  ['rest.upload.max.bytes', '0x10', UPLOAD_BOUND_RULE],
  ['rest.upload.max.bytes', '1e3', UPLOAD_BOUND_RULE],
  ['rest.upload.max.bytes', '40.9', UPLOAD_BOUND_RULE],
  ['rest.upload.max.bytes', 40.9, UPLOAD_BOUND_RULE],
  ['rest.upload.max.bytes', -5, UPLOAD_BOUND_RULE],
  ['rest.upload.max.bytes', '-5', UPLOAD_BOUND_RULE],
  ['rest.upload.max.bytes', '', UPLOAD_BOUND_RULE],
  ['rest.upload.max.bytes', true, UPLOAD_BOUND_RULE],
  ['rest.upload.max.bytes', 9007199254740992, UPLOAD_BOUND_RULE],
  ['event.stream.keep.alive', '1.5s', KEEP_ALIVE_RULE],
  ['event.stream.keep.alive', '0.5s', KEEP_ALIVE_RULE],
  ['event.stream.keep.alive', '1_0s', KEEP_ALIVE_RULE],
  ['event.stream.keep.alive', '1e3ms', KEEP_ALIVE_RULE],
  ['event.stream.keep.alive', '-1s', KEEP_ALIVE_RULE],
  ['event.stream.keep.alive', 'soon', KEEP_ALIVE_RULE],
  ['event.stream.keep.alive', '', KEEP_ALIVE_RULE],
  // longer than a timer of this pack holds: 2147483647 ms
  ['event.stream.keep.alive', '2147483648ms', KEEP_ALIVE_RULE],
  ['event.stream.keep.alive', '25d', KEEP_ALIVE_RULE],
  ['event.stream.keep.alive', 2147484, KEEP_ALIVE_RULE],
  ['app.log.context', 'off', 'app.log.context must be true or false'],
  ['app.log.context', 'yes', 'app.log.context must be true or false'],
  ['app.log.context', 0, 'app.log.context must be true or false'],
  ['rest.test.timeout', '1_0s', TIMEOUT_RULE],
  ['rest.test.timeout', '\u0663s', TIMEOUT_RULE],
  ['rest.test.timeout', '1e3', TIMEOUT_RULE]
];

test('a setting that is wrong stops the start by name', () => {
  // a switch that is neither true nor false, a bound that is no whole number, a keep-alive and an
  // entry's timeout that are no duration: none of them is read as off or as a default
  for (const [key, value, message] of WRONG_SETTINGS) {
    const label = `${key}=${JSON.stringify(value)}`;
    try {
      overrideConfigured({ [key]: value });
      assert.throws(() => new EventApiServer(buildRegistry(new Probe())), (e: unknown) => {
        assert.ok(e instanceof AppException, label);
        assert.equal(e.status, 400, label);
        assert.equal(e.message, message, label);
        return true;
      }, label);
    } finally {
      loadConfig();
    }
  }
});

test('a switch written yes or on in the file is refused', () => {
  // yes, no, on and off are text in the packs - the Java engine's reader takes them for booleans, a
  // spelling no guide documents - so a switch written that way in the file is refused by name: never
  // read as on, and never as off
  for (const word of ['yes', 'Yes', 'on', 'ON', 'no', 'off']) {
    try {
      const folder = configured(OVERRIDE_YAML);
      write(path.join(folder, 'resources', 'application.yml'), `rest.automation: ${word}\n`);
      loadConfig(undefined, folder);
      assert.equal(appConfig().get('rest.automation'), word);
      assert.throws(() => new EventApiServer(buildRegistry(new Probe())), (e: unknown) => {
        assert.ok(e instanceof AppException, word);
        assert.equal(e.message, 'rest.automation must be true or false', word);
        return true;
      }, word);
    } finally {
      loadConfig();
    }
  }
});

const RIGHT_SETTINGS: Array<[Record<string, unknown>, number, number]> = [
  [{}, 16 * 1024 * 1024, 30000],
  [{ 'rest.upload.max.bytes': '40', 'event.stream.keep.alive': '500ms' }, 40, 500],
  [{ 'rest.upload.max.bytes': 16000.0, 'event.stream.keep.alive': 2 }, 16000, 2000],
  [{ 'rest.upload.max.bytes': ' 0 ', 'event.stream.keep.alive': '0' }, 0, 0],
  [{ 'rest.upload.max.bytes': 9007199254740991, 'event.stream.keep.alive': '1h' }, 9007199254740991, 3600000],
  [{ 'rest.automation': 'TRUE', 'event.stream.keep.alive': ' 2m ' }, 16 * 1024 * 1024, 120000],
  [{ 'event.stream.keep.alive': '2147483647ms', 'app.log.context': 'FALSE' }, 16 * 1024 * 1024, 2147483647],
  [{ 'event.stream.keep.alive': '24d', 'app.log.context': true }, 16 * 1024 * 1024, 2073600000]
];

test('a number and a duration are read by one rule', () => {
  for (const [settings, bound, keepAlive] of RIGHT_SETTINGS) {
    const label = JSON.stringify(settings);
    try {
      overrideConfigured(settings);
      const api = new EventApiServer(buildRegistry(new Probe()));
      assert.ok(api.rest, label);
      assert.equal((api.rest as unknown as { uploadMaxBytes: number }).uploadMaxBytes, bound, label);
      assert.equal(keepAliveMs(), keepAlive, label);
    } finally {
      loadConfig();
    }
  }
});

test('the switch is off for false, no value and an empty one', () => {
  for (const value of [false, 'false', 'FALSE', '', null, undefined]) {
    try {
      overrideConfigured({ 'rest.automation': value });
      assert.equal(new EventApiServer(buildRegistry(new Probe())).rest, undefined, String(value));
    } finally {
      loadConfig();
    }
  }
});

test("a head's x-ttl is a whole number of seconds", () => {
  // the idle allowance a stream's head asks for: digits and nothing else, in both packs
  const idle = (ttl: string): number => streamHead(new EventEnvelope().setHeader('x-ttl', ttl), 30000).idleMs;
  assert.equal(idle('5'), 5000);
  assert.equal(idle(' 5 '), 5000);
  for (const ttl of ['0', '1_0', '+5', '-5', '5.0', '5e0', '\u0665', 'five', '']) {
    assert.equal(idle(ttl), 30000, ttl);
  }
});

const FILTER_FAILS_YAML = `rest:
  - service: "plain.text"
    methods: ['GET']
    url: "/api/text"
static-content:
  filter:
    path: ["*.html"]
    service: "http.request.filter"
`;

test("a filter reply that cannot be rendered is the engines' 500", async () => {
  // a filter's own reply is the response when its status is not 200; one that cannot be rendered is
  // answered as any other such reply - never with the host's catch-all
  configured(FILTER_FAILS_YAML, {}, { 'about.html': '<h1>about</h1>' });
  const registry = buildRegistry(new Probe());
  registry.register('http.request.filter', async () =>
    new EventEnvelope().setStatus(401).setHeader('x-filter', 'demo').setBody({ when: 10n }));
  const served = await start(registry);
  try {
    const { status, lines, body } = await exchange(`${served.base}/about.html`, 'GET', { Accept: 'application/json' });
    assert.equal(status, 500);
    assert.equal(header(lines, 'content-type'), 'application/json');
    assert.equal(body.toString('utf-8'), UNRENDERABLE);
    assert.equal(header(lines, 'x-filter'), undefined);
  } finally {
    await served.stop();
    loadConfig();
  }
});

const TRACED_UPLOAD_YAML = `rest:
  - service: "upload.probe"
    methods: ['POST']
    url: "/api/traced/upload"
    upload: true
    tracing: true
`;

/** The edge's `http.request` records of the requests for `path`, once `count` are seen. */
async function edgeRecords(probe: Probe, path: string, count: number): Promise<Json[]> {
  const found = (): Json[] => probe.datasets.map((d) => d.trace)
    .filter((trace) => trace.service === 'http.request' && trace.path === path);
  await waitFor(() => found().length >= count);
  return found();
}

test('a refusal while the request is read is traced', async () => {
  // the engines record a traced request once its trace is resolved: a refusal raised while the body
  // is read - a 400, a 413 - leaves the edge's record, under the caller's span
  const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
  const callerSpan = '00f067aa0ba902b7';
  const route = 'POST /api/traced/upload';
  const probe = new Probe();
  configured(TRACED_UPLOAD_YAML, { 'rest.upload.max.bytes': 40 });
  const served = await start(buildRegistry(probe));
  try {
    const nameless = multipartBody([['Content-Type: text/plain'], Buffer.from('x')]);
    const refused = await exchange(`${served.base}/api/traced/upload`, 'POST',
      { ...nameless.headers, traceparent: `00-${traceId}-${callerSpan}-01` }, nameless.body);
    assert.equal(refused.status, 400);
    const refusal = "Invalid multipart body - a part is not 'Content-Disposition: form-data' with a name";
    assert.equal(json(refused.body).message, refusal);
    let records = await edgeRecords(probe, route, 1);
    assert.equal(records[0].status, 400);
    assert.equal(records[0].success, false);
    assert.equal(records[0].exception, refusal);
    assert.equal(records[0].id, traceId);
    assert.equal(records[0].parent_span_id, callerSpan);
    const large = multipartBody(filePart('doc', 'a.bin', Buffer.alloc(41, 1)));
    const over = await exchange(`${served.base}/api/traced/upload`, 'POST', large.headers, large.body);
    assert.equal(over.status, 413);
    records = await edgeRecords(probe, route, 2);
    assert.equal(records[1].status, 413);
    assert.equal(records[1].exception, 'Upload exceeds 40 bytes');
    // an upload the edge takes is recorded as before, once
    const fits = multipartBody(filePart('doc', 'a.bin', Buffer.alloc(40, 1)));
    const taken = await exchange(`${served.base}/api/traced/upload`, 'POST', fits.headers, fits.body);
    assert.equal(taken.status, 200);
    records = await edgeRecords(probe, route, 3);
    assert.deepEqual(records.map((r) => r.status), [400, 413, 200]);
  } finally {
    await served.stop();
    loadConfig();
  }
});
