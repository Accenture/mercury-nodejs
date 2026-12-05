/**
 * The Event API host: POST /api/event, exactly as the engines speak it.
 *
 * Mirrors the Java engine's EventApiService: request body = envelope bytes;
 * x-ttl (ms, floor 1000) bounds handler execution; x-async: true means
 * drop-n-forget (HTTP 202 with an ack envelope). Transport-level failures
 * (400 / 403 / 404 / 408, and 413 for a body over the 16 MiB the host reads
 * into memory) set the HTTP status; a handler's own outcome — including
 * AppException and unexpected errors — rides HTTP 200 with the status inside
 * the envelope, exactly like an engine function's reply.
 * Reserved header hygiene: x-event-api and transported my_* keys are removed
 * from the handler's header view; the my_cid tag is injected as the
 * read-only my_correlation_id header.
 * The host also serves the engines' actuator endpoints (/info, /info/routes,
 * /env, /health, /livenessprobe) for operations and Kubernetes probes - see
 * actuator.ts.
 * A traced call leaves the records a Java or Rust callee leaves for the same
 * call, so a span lineage stays continuous into this host: http.request
 * (POST /api/event, the edge's round trip, parented onto the caller's span -
 * the envelope's span, else the traceparent header's), event.api.service
 * (the ingress, parented onto the edge) and, for an RPC, the function's
 * round-trip record with the responder's span (the caller side's record in
 * the engines); a drop-n-forget or streaming function emits its own record,
 * parented onto the service. An untraced call records nothing.
 * With rest.automation=true the host also serves the entries of rest.yaml
 * (rest-automation.ts) in front of its own paths, an extension's routes and
 * the static folder.
 */
import { randomBytes } from 'node:crypto';
import * as http from 'node:http';
import { Actuator, appOrigin, sendError } from './actuator.js';
import { DeliveryTimeout, EventBus, Mailbox, raceMs, roundTripRecord, TraceFields } from './bus.js';
import { AppConfig, appConfig, wholeNumber } from './config.js';
import { EventEnvelope, isoUtc, put } from './envelope.js';
import { resolveFolder, StaticContent } from './static-content.js';
import {
  DATA,
  dataFrame,
  envelopeFrame,
  EOF,
  errorText,
  EXCEPTION,
  exceptionEnvelope,
  CLIENT_GONE,
  keepAliveMs,
  nextSegment,
  STREAM_CALLER_REQUIRED,
  streamSignal,
  TEXT_EVENT_STREAM,
  X_TTL
} from './event-stream.js';
import { AppException } from './exceptions.js';
import { getLogger } from './log.js';
import { enabled as logContextEnabled } from './log-context.js';
import { activate as activateOtelForwarder } from './otel/index.js';
import { defaultRegistry, FunctionRegistry, ServiceDef } from './registry.js';
import { readBody, RestAutomation, restError, unrendered } from './rest-automation.js';
import { MY_CID_TAG, MY_CORRELATION_ID, RPC_TAG } from './trace.js';

const OCTET_STREAM = 'application/octet-stream';
// the engines' reserved route name for the Event-over-HTTP ingress
const EVENT_API_SERVICE = 'event.api.service';
const SERVER_PORT = 'rest.server.port';
const DEFAULT_PORT = 8085;
// the edge's own service name and path in its round-trip record (the engines' REST edge)
const HTTP_REQUEST = 'http.request';
const EDGE_PATH = 'POST /api/event';

/**
 * An extension's route mounter (`Platform.addRoutes`): asked, in order, after the host's own paths and
 * before the catch-all, whether it serves this request - a page a person opens, a stream a browser
 * holds. It answers true when it has taken the response, false to let the next one look.
 */
export type RouteMounter = (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => Promise<boolean>;
const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;
const log = getLogger('mercury.server');

function transportError(res: http.ServerResponse, status: number, message: string): void {
  const reply = new EventEnvelope().setStatus(status).setBody(message);
  const bytes = reply.toBytes();
  res.writeHead(status, { 'content-type': OCTET_STREAM, 'content-length': bytes.length });
  res.end(bytes);
}

/**
 * A single-shot reply written as the HTTP 200 that carries its envelope; returns the status and the
 * error for the edge's record. A reply the wire codec refuses - a type MsgPack does not hold - is
 * answered as any other reply that cannot be rendered: a 500, here an envelope as every transport
 * failure of this endpoint is.
 */
function relay(res: http.ServerResponse, route: string | undefined,
               reply: EventEnvelope): [number, string | undefined] {
  let bytes: Uint8Array;
  try {
    bytes = reply.toBytes();
  } catch (e) {
    const failure = unrendered(route, e);
    transportError(res, failure.status, failure.message);
    return [failure.status, failure.message];
  }
  res.writeHead(200, { 'content-type': OCTET_STREAM, 'content-length': bytes.length });
  res.end(bytes);
  return [200, undefined];
}

/**
 * The port `rest.server.port` names (8085 without one): a whole number up to 65535, 0 for one the
 * system picks. The Java engine starts no server for a value it cannot read, without a word; here
 * such a value stops the start, by name.
 */
export function serverPort(config: AppConfig): number {
  const port = wholeNumber(config.get(SERVER_PORT) ?? DEFAULT_PORT);
  if (port === undefined || port > 65535) {
    throw new AppException(400, `${SERVER_PORT} must be a port number from 0 to 65535`);
  }
  return port;
}

/** The request body as an envelope; a body the codec rejects is answered with the 400 and yields undefined. */
function decodeEvent(res: http.ServerResponse, raw: Buffer): EventEnvelope | undefined {
  try {
    return EventEnvelope.fromBytes(raw);
  } catch (e) {
    // CompactFormatError is an Error - one catch covers the codec errors
    transportError(res, 400, e instanceof Error ? e.message : String(e));
    return undefined;
  }
}

/**
 * The body of a `POST /api/event` within the host's limit; a body over it is answered with the
 * 413 - a transport failure as the others are, an envelope - and yields undefined.
 */
async function eventBody(req: http.IncomingMessage, res: http.ServerResponse): Promise<Buffer | undefined> {
  try {
    return await readBody(req);
  } catch (e) {
    if (e instanceof AppException) {
      transportError(res, e.status, e.message);
      return undefined;
    }
    throw e;
  }
}

function handlerHeaders(event: EventEnvelope): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(event.headers)) {
    const key = k.toLowerCase();
    if (key !== 'x-event-api' && !key.startsWith('my_')) {
      put(headers, k, v);
    }
  }
  const myCid = event.tags[MY_CID_TAG];
  if (myCid) {
    headers[MY_CORRELATION_ID] = myCid;
  }
  return headers;
}

/**
 * The remote caller's span: the one on the envelope (the engines' PostOffice stamps the
 * calling function's span), else the W3C traceparent header's.
 */
function callerSpan(req: http.IncomingMessage, event: EventEnvelope): string | undefined {
  if (event.spanId) {
    return event.spanId;
  }
  const match = TRACEPARENT.exec(String(req.headers['traceparent'] ?? '').trim().toLowerCase());
  return match ? match[2] : undefined;
}

/**
 * The trace records of one traced call through the /api/event edge - what a Java or Rust
 * callee leaves for the same call: http.request (the edge's round trip, the backend's SERVER
 * span, parented onto the caller's span) and event.api.service (the ingress, parented onto
 * the edge); the relayed event carries the service's span, so the function parents onto it.
 * An RPC adds the function's round-trip record - the caller side's record in the engines
 * (InboxBase) - with the responder's span from the reply.
 */
class Edge {
  readonly traceId: string;
  readonly tracePath: string | undefined;
  readonly route: string;
  readonly edgeSpan = randomBytes(8).toString('hex');
  readonly serviceSpan = randomBytes(8).toString('hex');
  private readonly start = isoUtc();
  private readonly started = process.hrtime.bigint();

  constructor(private readonly bus: EventBus, event: EventEnvelope,
              private readonly caller: string | undefined) {
    this.traceId = event.traceId ?? '';
    this.tracePath = event.tracePath;
    this.route = event.to ?? '';
  }

  private elapsed(): number {
    return Math.round(Number(process.hrtime.bigint() - this.started) / 1000) / 1000;
  }

  /** The ingress record, when the event is handed on - the engines' EventApiService execution, parented onto the edge. */
  recordService(): void {
    this.bus.emit({
      origin: appOrigin(), id: this.traceId, path: EDGE_PATH, service: EVENT_API_SERVICE,
      start: this.start, from: HTTP_REQUEST, exec_time: this.elapsed(), status: 200, success: true,
      span_id: this.serviceSpan, parent_span_id: this.edgeSpan
    });
  }

  /** The RPC's round-trip record, parented onto the service - the engines' InboxBase record for the relayed call. */
  recordFunction(sender: string | undefined, reply: EventEnvelope, dispatched: string, started: bigint): void {
    this.bus.emit(roundTripRecord({
      service: this.route, sender, traceId: this.traceId, tracePath: this.tracePath, reply,
      parentSpanId: this.serviceSpan, start: dispatched,
      roundTripMs: Number(process.hrtime.bigint() - started) / 1e6
    }), reply.annotations);
  }

  /** The edge's round-trip record when the response is complete - the engines' REST edge: the whole call under the caller's span, the HTTP status sent. */
  recordEdge(status: number, error?: string): void {
    const trace: Record<string, unknown> = {
      origin: appOrigin(), id: this.traceId, path: EDGE_PATH, service: HTTP_REQUEST,
      start: this.start, exec_time: this.elapsed(), status, success: status < 400, span_id: this.edgeSpan
    };
    if (this.caller) {
      trace.parent_span_id = this.caller;
    }
    if (status >= 400 && error) {
      trace.exception = error;
    }
    this.bus.emit(trace);
  }
}

/** A transport refusal, recorded at the edge when the call was traced. */
function refuse(res: http.ServerResponse, edge: Edge | undefined, status: number, message: string): void {
  if (edge) {
    edge.recordService();
    edge.recordEdge(status, message);
  }
  transportError(res, status, message);
}

export class EventApiServer {
  readonly actuator: Actuator;
  readonly files: StaticContent;
  /** The REST automation edge (`rest.automation=true`), or undefined when the host is as it was. */
  readonly rest: RestAutomation | undefined;

  /** Thin ingress: protocol guards + header hygiene, then the registry's bus. */
  constructor(readonly registry: FunctionRegistry = defaultRegistry) {
    this.actuator = new Actuator(registry);
    // the static content folder is resolved from the configuration at construction, as the
    // Actuator's settings are
    this.files = new StaticContent(resolveFolder(appConfig()));
    // REST automation (rest.automation=true): the routing table of rest.yaml, loaded at
    // construction so a misconfigured entry fails the start, never a request
    this.rest = RestAutomation.load(appConfig(), this);
    // read here for the same reason: a keep-alive that is no duration stops the start, and so
    // does a log context switch that is neither true nor false
    keepAliveMs();
    logContextEnabled(appConfig());
  }

  /**
   * The Event API service for one request whose body was read: the host's own `POST /api/event`
   * handler, also the built-in `event.api.service` of a REST automation entry.
   */
  async handleEvent(req: http.IncomingMessage, res: http.ServerResponse,
                    raw: Buffer): Promise<void> {
    // a value that is no whole number counts as none
    const ttl = Math.max(1000, wholeNumber(req.headers[X_TTL]) ?? 0);
    const isAsync = req.headers['x-async'] === 'true';
    const event = decodeEvent(res, raw);
    if (!event) {
      return;
    }
    if (!event.to) {
      transportError(res, 400, 'Missing routing path');
      return;
    }
    const bus = this.registry.bus;
    const edge = event.traceId ? new Edge(bus, event, callerSpan(req, event)) : undefined;
    const service = this.registry.get(event.to);
    if (!service) {
      refuse(res, edge, 404, `Route ${event.to} not found`);
      return;
    }
    if (service.isPrivate) {
      refuse(res, edge, 403, `${event.to} is private`);
      return;
    }
    if (!event.sender) {
      // the engines' EventApiService parity: its PostOffice fills the sender
      // with its own route when the wire envelope carries none
      event.setFrom(EVENT_API_SERVICE);
    }
    if (edge) {
      // the relayed event carries the service's span, so the function parents
      // onto it - the engines' relay
      event.setSpanId(edge.serviceSpan);
      edge.recordService();
    }
    const headers = handlerHeaders(event);
    const trace = {
      traceId: event.traceId, tracePath: event.tracePath, cid: event.cid,
      envelope: event
    };
    if (isAsync) {
      const ack = bus.publish(service, headers, event.body, trace);
      const bytes = ack.toBytes();
      res.writeHead(202, { 'content-type': OCTET_STREAM, 'content-length': bytes.length });
      res.end(bytes);
      edge?.recordEdge(202);
      return;
    }
    if (service.interceptor) {
      // interceptor dispatch (the reply_to mechanism): the handler receives
      // the raw envelope with a per-request reply sink as its reply address
      // and answers manually - single-shot or streaming
      await this.dispatchInterceptor(req, res, service, event, headers, ttl, edge);
      return;
    }
    await this.deliver(res, service, event, headers, ttl, trace, edge);
  }

  /**
   * The RPC: the function's reply relayed on HTTP 200, or the 408 when the ttl expires - the
   * function's round trip and the edge recorded when the call was traced.
   */
  private async deliver(res: http.ServerResponse, service: ServiceDef, event: EventEnvelope,
                        headers: Record<string, string>, ttl: number, trace: TraceFields,
                        edge?: Edge): Promise<void> {
    const dispatched = isoUtc();
    const started = process.hrtime.bigint();
    try {
      const reply = await this.registry.bus.deliver(service, headers, event.body, ttl, trace);
      log.info(`Handled ${event.to} status=${reply.getStatus()} ` +
        `exec_time=${reply.execTime}ms trace_id=${event.traceId ?? 'none'}`);
      const [status, error] = relay(res, event.to, reply);
      if (edge) {
        // the function answered - its own record stands whatever becomes of the reply
        edge.recordFunction(event.sender, reply, dispatched, started);
        edge.recordEdge(status, error);
      }
    } catch (e) {
      if (e instanceof DeliveryTimeout) {
        log.warn(`Event ${event.to} timeout for ${ttl} ms (trace_id=${event.traceId ?? 'none'})`);
        if (edge) {
          const timeout = new EventEnvelope().setStatus(408).setBody(`Timeout for ${ttl} ms`);
          edge.recordFunction(event.sender, timeout, dispatched, started);
          edge.recordEdge(408, `Timeout for ${ttl} ms`);
        }
        transportError(res, 408, `Timeout for ${ttl} ms`);
      } else {
        transportError(res, 500, (e as Error).message ?? String(e));
      }
    }
  }

  /**
   * Dispatch to an interceptor and classify its first reply exactly like the
   * engines: unmarked = the classic single-shot response, byte-identical;
   * marked = the envelope-mode SSE dialect for a caller that accepts
   * text/event-stream, or the pinned 406 refusal for one that does not.
   */
  private async dispatchInterceptor(req: http.IncomingMessage, res: http.ServerResponse,
                                    service: ServiceDef, event: EventEnvelope,
                                    headers: Record<string, string>, ttl: number,
                                    edge?: Edge): Promise<void> {
    const bus = this.registry.bus;
    const [sinkRoute, queue] = bus.openSink();
    const capable = String(req.headers['accept'] ?? '').includes(TEXT_EVENT_STREAM);
    // the execution of a request-response call writes no record of its own (the rpc tag), so
    // the host writes the function's round trip, as it does for a function that returns its
    // answer; any other call leaves the record its execution writes
    const rpc = event.tags[RPC_TAG] ? edge : undefined;
    const dispatched = isoUtc();
    const started = process.hrtime.bigint();
    try {
      const handlerEvent = new EventEnvelope(event.to, event.body, headers);
      handlerEvent.setReplyTo(sinkRoute);
      if (Object.keys(event.tags).length) {
        // engine-managed tags (e.g. the business correlation-id) ride the
        // delivered envelope verbatim, the engines' way
        handlerEvent.tags = { ...event.tags };
      }
      if (event.cid) {
        handlerEvent.setCorrelationId(event.cid);
      }
      if (event.traceId) {
        handlerEvent.setTrace(event.traceId, event.tracePath ?? service.route);
      }
      if (event.spanId) {
        // the service's span (the caller's when the call is untraced at the
        // edge) - the handler's span parents onto it
        handlerEvent.setSpanId(event.spanId);
      }
      if (event.sender) {
        handlerEvent.setFrom(event.sender);
      }
      bus.publishEnvelope(service, handlerEvent);
      const first = await raceMs(queue.next(), Math.max(100, ttl));
      if (!first) {
        log.warn(`Event ${event.to} timeout for ${ttl} ms ` +
          `(trace_id=${event.traceId ?? 'none'})`);
        rpc?.recordFunction(event.sender,
          new EventEnvelope().setStatus(408).setBody(`Timeout for ${ttl} ms`), dispatched, started);
        edge?.recordEdge(408, `Timeout for ${ttl} ms`);
        transportError(res, 408, `Timeout for ${ttl} ms`);
        return;
      }
      const marker = streamSignal(first);
      if (marker === undefined) {
        // the classic single-shot reply (a manual answer, or the bus's error
        // contract for an uncaught interceptor exception)
        log.info(`Handled ${event.to} status=${first.getStatus()} ` +
          `exec_time=${first.execTime ?? 0}ms trace_id=${event.traceId ?? 'none'}`);
        const [status, error] = relay(res, event.to, first);
        // the function answered - its own record stands whatever becomes of the reply
        rpc?.recordFunction(event.sender, first, dispatched, started);
        edge?.recordEdge(status, error);
        return;
      }
      if (!capable) {
        // a streaming reply cannot ride a single-shot response
        edge?.recordEdge(406, STREAM_CALLER_REQUIRED);
        transportError(res, 406, STREAM_CALLER_REQUIRED);
        return;
      }
      let head: Buffer;
      try {
        head = envelopeFrame(first);
      } catch (e) {
        // a head the wire codec refuses, before anything is sent: the single-shot answer
        const failure = unrendered(event.to, e);
        edge?.recordEdge(failure.status, failure.message);
        transportError(res, failure.status, failure.message);
        return;
      }
      const status = await streamResponse(res, queue, first, head, marker, ttl);
      // the engines' edge: a stream failing in-band after its head reports the
      // failure's own status
      edge?.recordEdge(status);
    } finally {
      bus.closeSink(sinkRoute);
    }
  }

  /**
   * The Event API host: `POST /api/event`, the actuator paths, then the routes of the extensions given
   * (`Platform.addRoutes`), then the static content folder for a GET or HEAD and, last, the engines'
   * error shape - so the host's paths always win, an extension's path wins over a file and a file wins
   * over the catch-all. A folder's `index.html` replaces the engines' landing page at `/`. With REST
   * automation on, the entries of `rest.yaml` come first - the host's paths among them as the engines'
   * default entries - and the table's service check runs here, after the extensions' boot work.
   */
  createServer(routes: RouteMounter[] = []): http.Server {
    this.rest?.startup();
    const extension = async (req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> => {
      for (const mount of routes) {
        if (await mount(req, res, url)) {
          return true;
        }
      }
      return false;
    };
    // a static file for a GET or HEAD that names one - under the static-content rules of rest.yaml
    // when REST automation is on
    const staticFile = (req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> =>
      this.rest ? this.rest.serveStatic(req, res, url) : this.files.serve(req, res, url.pathname);
    return http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const method = req.method ?? '';
      const fileRequest = method === 'GET' || method === 'HEAD';
      const own = async (): Promise<boolean> => {
        // the rest.yaml entries win over the host's paths, an extension's routes and a file; a path
        // nothing claims falls through to the static folder under the static-content rules
        if (this.rest && await this.rest.handle(req, res, url)) {
          return true;
        }
        if (method === 'POST' && url.pathname === '/api/event') {
          const raw = await eventBody(req, res);
          if (raw !== undefined) {
            await this.handleEvent(req, res, raw);
          }
          return true;
        }
        // the actuator's paths stay the host's (a static folder's index.html replaces the landing page
        // at /); an extension's path is asked next, then the static folder for a GET or HEAD; anything
        // else is the engines' error shape, not Node's default
        if (fileRequest && url.pathname === '/' && await staticFile(req, res, url)) {
          return true;
        }
        if (method === 'GET' && await this.actuator.handle(url.pathname, res)) {
          return true;
        }
        if (await extension(req, res, url)) {
          return true;
        }
        return fileRequest && await staticFile(req, res, url);
      };
      own().then((handled) => {
        if (!handled) {
          if (this.rest) {
            // nothing claims the path: the engines' 404, in their header shape
            restError(res, 404, 'Resource not found');
          } else {
            sendError(res, 404, 'Resource not found');
          }
        }
      }).catch((e) => {
        if (!res.headersSent) {
          sendError(res, 500, (e as Error).message ?? String(e));
        } else {
          res.destroy();
        }
      });
    });
  }
}

/**
 * Render the envelope-mode SSE dialect: envelope frames for the head (`head`,
 * the first envelope's frame), the terminals and non-text segments; raw
 * frames for plain text. The x-ttl allowance (overridable by the producer's
 * head control, a whole number of seconds) is the per-segment idle; expiry
 * fails the stream in-band with the standard 408 error body. Keep-alive
 * comments ride while the producer is quiet (event.stream.keep.alive, the
 * engines' key).
 */
async function streamResponse(res: http.ServerResponse, queue: Mailbox<EventEnvelope>,
                              first: EventEnvelope, head: Buffer, firstMarker: string,
                              ttl: number): Promise<number> {
  let idleMs = ttl;
  for (const [key, value] of Object.entries(first.headers)) {
    if (key.toLowerCase() === X_TTL) {
      const seconds = wholeNumber(value);
      if (seconds) {
        idleMs = seconds * 1000;
      }
    }
  }
  res.writeHead(first.getStatus(), {
    'content-type': TEXT_EVENT_STREAM,
    'cache-control': 'no-cache'
  });
  res.write(head);
  let status = first.getStatus();
  if (firstMarker === DATA) {
    status = await streamSegments(res, queue, idleMs);
  }
  res.end();
  return status;
}

/**
 * Render the segments until the terminal; the status returned is the stream's outcome -
 * 200, or an in-band failure's own status - for the edge's record.
 */
async function streamSegments(res: http.ServerResponse, queue: Mailbox<EventEnvelope>,
                              idleMs: number): Promise<number> {
  const pingMs = keepAliveMs();
  // a disconnected client ends the stream; late segments are no-op drops
  for (;;) {
    if (res.writableEnded || res.destroyed) {
      log.debug('Client disconnected from event stream');
      return 200;
    }
    const event = await nextSegment(res, queue, idleMs, pingMs);
    if (event === CLIENT_GONE) {
      log.debug('Client disconnected from event stream');
      return 200;
    }
    if (!event) {
      // idle expiry - fail in-band (the engines' housekeeper parity)
      const seconds = Math.trunc(idleMs / 1000);
      res.write(envelopeFrame(exceptionEnvelope(408, `Timeout for ${seconds} seconds`)));
      return 408;
    }
    let action: ReturnType<typeof classifySegment>;
    try {
      action = classifySegment(event);
    } catch (e) {
      // a segment the wire codec refuses fails the stream in band, as an exception does
      const failure = unrendered(event.sender, e);
      res.write(envelopeFrame(exceptionEnvelope(failure.status, failure.message)));
      return failure.status;
    }
    if (action.warn) {
      log.warn('Dropping event - invalid x-event-stream signal');
    }
    if (action.frame?.length) {
      res.write(action.frame);
    }
    if (action.end) {
      return action.status ?? 200;
    }
  }
}

/**
 * The wire consequence of one sink envelope in envelope mode: a data frame
 * (raw or escape-hatch), a terminal envelope frame that ends the response
 * cleanly (no cosmetic frames on this wire), the in-band terminal for the
 * bus's uncaught-interceptor-exception contract, or a warned drop.
 */
function classifySegment(event: EventEnvelope): { frame?: Buffer; end: boolean; warn?: boolean; status?: number } {
  const marker = streamSignal(event);
  if (marker === DATA) {
    return { frame: dataFrame(event, false), end: false };
  }
  if (marker === EOF || marker === EXCEPTION) {
    return { frame: envelopeFrame(event), end: true, status: event.hasError() ? event.getStatus() : 200 };
  }
  if (marker === undefined && event.hasError()) {
    // fail in-band with the exact status
    const frame = envelopeFrame(exceptionEnvelope(event.getStatus(), errorText(event.body)));
    return { frame, end: true, status: event.getStatus() };
  }
  return { end: false, warn: true };
}

export class Platform {
  private readonly startup: Array<() => Promise<void>> = [];
  private readonly stopping: Array<() => Promise<void>> = [];
  private readonly cleanup: Array<() => Promise<void>> = [];
  private readonly routes: RouteMounter[] = [];

  constructor(readonly registry: FunctionRegistry = defaultRegistry) {}

  /**
   * Run an async callback before the host listens - the place for an extension's asynchronous
   * boot work, such as connecting to a peer and registering the routes it serves. A callback
   * that throws fails `run`, so a boot failure is a failure to start, never a run-time surprise.
   */
  onStartup(callback: () => Promise<void>): void {
    this.startup.push(callback);
  }

  /**
   * Run an async callback the moment the application starts to stop (`shutdown`, or SIGINT/SIGTERM
   * while running), before the cleanup callbacks and before the server closes - the place to end a
   * long-lived response, such as a stream a browser holds, which otherwise keeps the server from
   * closing past a container manager's grace period.
   */
  onShutdown(callback: () => Promise<void>): void {
    this.stopping.push(callback);
  }

  /** Run an async callback when the host shuts down (`shutdown`, or SIGINT/SIGTERM while running), after the shutdown callbacks. */
  onCleanup(callback: () => Promise<void>): void {
    this.cleanup.push(callback);
  }

  /**
   * Mount an extension's own HTTP routes on the host, in the same process and port as `/api/event`,
   * under the same logging and shutdown - the escape hatch for what a `rest.yaml` entry cannot express
   * (a WebSocket, a protocol of its own). A page, a JSON endpoint or a Server-Sent Events stream is a
   * `rest.yaml` entry and a function, as the extensions here are written. The mounter is asked, in
   * order, after the host's paths and before the catch-all that answers the engines' error shape; a
   * `rest.yaml` entry wins over a mounted route. It answers true when it has taken the response.
   */
  addRoutes(mount: RouteMounter): void {
    this.routes.push(mount);
  }

  /** The Event API server with this platform's extension routes - `run` listens on it. */
  createServer(): http.Server {
    return new EventApiServer(this.registry).createServer(this.routes);
  }

  /** Run the shutdown callbacks in order (the streams end), then the cleanup callbacks, last registered first. */
  async shutdown(): Promise<void> {
    for (const callback of this.stopping) {
      await callback(); // NOSONAR - sequential: the shutdown callbacks run in the order they were registered
    }
    for (const callback of [...this.cleanup].reverse()) {
      await callback(); // NOSONAR - sequential: the cleanup callbacks run one at a time, last registered first
    }
  }

  /** Start the Event API host. Resolves once listening; runs until stopped. */
  async run(options: { port?: number; host?: string } = {}): Promise<http.Server> {
    const config = appConfig();
    const appName = config.getProperty('application.name', 'application');
    const port = options.port ?? serverPort(config);
    const host = options.host ?? '127.0.0.1';
    // the opt-in OpenTelemetry forwarder registers on the extension route before
    // the route list is announced
    activateOtelForwarder(config, this.registry);
    // an extension's boot work runs before the host listens, so the routes it registers are
    // announced with the others and a failure stops the start
    for (const callback of this.startup) {
      await callback(); // NOSONAR - sequential: an extension's boot work runs in the order it was registered
    }
    for (const service of this.registry.routes()) {
      const visibility = service.isPrivate ? 'PRIVATE' : 'PUBLIC';
      log.info(`Loaded ${visibility} ${service.route}, instances=${service.instances}`);
    }
    log.info(`Configuration: ${config.source}`);
    const server = this.createServer();
    await new Promise<void>((resolve) => server.listen(port, host, resolve));
    log.info(`${appName} - Event API service started on port ${port}`);
    if (this.cleanup.length > 0 || this.stopping.length > 0) {
      // only an application with shutdown or cleanup work takes over the signals: the others stop as before
      const stop = (): void => {
        this.shutdown()
          .catch((e: unknown) => log.warn(`Cleanup failed - ${(e as Error).message}`))
          .finally(() => server.close(() => process.exit(0)));
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    }
    return server;
  }
}

export const platform = new Platform();
