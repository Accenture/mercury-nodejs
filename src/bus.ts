/**
 * The primitive in-process event bus - the single dispatch pipeline.
 *
 * Every invocation reaches a function the same way: through a per-route FIFO
 * mailbox consumed by `instances` worker loops (the engines' semantics - the
 * parameter is faithful). The HTTP host and the local side of PostOffice are
 * thin ingress adapters over this bus; neither has its own invocation path.
 *
 * Deliberately primitive, riding the runtime's native event loop:
 * - Two operations only: deliver (RPC - ttl-bounded, with a dead-work skip
 *   for queued calls whose caller already timed out) and publish
 *   (drop-n-forget - returns the 202-shape acknowledgement).
 * - No spill tier and no queue cap: back-pressure belongs to the tier that
 *   owns recovery - the engines' flows and graphs. A leaf host fails fast by
 *   deadline (the 408 envelope) instead of hoarding work.
 * - In-memory only; no orchestration, no flows, no persistence, no broadcast.
 *
 * Why a hand-built Mailbox instead of Node's EventEmitter: this contract is
 * an ANYCAST WORK QUEUE - each delivery goes to exactly one of N workers and
 * waits its FIFO turn while all are busy. EventEmitter is a broadcast
 * notifier - emit() invokes every listener synchronously and buffers
 * nothing - so a bounded-concurrency bus would still need this queue in
 * front of it (the emitter demoted to a wake-up bell), and once()-based
 * bridging re-registers a listener per iteration, can drop emissions
 * between iterations, and trips MaxListenersExceededWarning right at the
 * default instances=10. Bare promise waiters also hold no event-loop
 * handles, which is what makes the lifecycle contract exactly true (an idle
 * bus lets the process exit; only an in-flight RPC's deadline timer holds
 * it). The Mailbox is node's missing asyncio.Queue, keeping the python and
 * node twins structurally identical.
 *
 * The bus is internal: application code uses preload() and PostOffice, never
 * this module - the same way engine developers never touch the engine bus.
 */
import { timerMs } from './config.js';
import { EventEnvelope, isoUtc } from './envelope.js';
import { AppException } from './exceptions.js';
import { getLogger, TRACE_RECORD_LOGGER } from './log.js';
import type { ServiceDef } from './registry.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { appOrigin } from './actuator.js';
import { DISTRIBUTED_TRACE_FORWARDER, MY_CID_TAG, MY_CORRELATION_ID, RPC_TAG, runWithTrace, TraceInfo } from './trace.js';

const log = getLogger('mercury.bus');

/** JSON.rawJSON, which the runtime has from Node.js 22 and the compiler's library does not declare. */
const rawJson = (text: string): unknown => (JSON as unknown as { rawJSON(text: string): unknown }).rawJSON(text);

/** A map as the configuration and the wire give it: a plain object, not a list and not an instance of a class. */
function isPlainMap(value: object): boolean {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * An error body for a line: a text as it is, a map or a list as a JSON string - compact, with its characters as
 * they are and a whole number past a double with every digit, as the Python pack writes a map or a list - and any
 * other value as it prints. A line never fails the worker: a body that JSON cannot write is written by its kind.
 */
function errorText(body: unknown): string {
  if (typeof body !== 'object' || body === null || !(Array.isArray(body) || isPlainMap(body))) return String(body);
  try {
    return JSON.stringify(body, (_key, item: unknown) => (typeof item === 'bigint' ? rawJson(String(item)) : item));
  } catch {
    return Object.prototype.toString.call(body); // [object Object] or [object Array]: it reads no member of the body
  }
}

/** An RPC delivery missed its deadline; adapters shape the 408 for their protocol. */
export class DeliveryTimeout extends Error {
  readonly ttlMs: number;

  constructor(ttlMs: number) {
    super(`Timeout for ${ttlMs} ms`);
    this.name = 'DeliveryTimeout';
    this.ttlMs = ttlMs;
  }
}

/** One execution of an interceptor: what its answer takes from it. */
interface Execution {
  info: TraceInfo;
  replyTo: string | undefined;
  started: bigint;
}

// The interceptor execution that the current code runs in. An interceptor answers for itself,
// so no worker shapes its answer: the answer takes the execution's context when it is sent.
const executions = new AsyncLocalStorage<Execution | undefined>();

/** True for a stream's segment (event-stream.ts imports this module, so the marker is read here). */
function isStreamSegment(event: EventEnvelope): boolean {
  return Object.keys(event.headers).some((key) => key.toLowerCase() === 'x-event-stream');
}

/**
 * Give the answer of an interceptor what a worker gives the reply of a function that returns
 * it: the execution's span, its annotations and the time it took - the caller writes the
 * record of a request-response call from them - and the sender and the trace, so a function
 * that receives the answer through a reply route runs under the trace, as the child of this
 * execution.
 *
 * The answer is an unmarked envelope sent from inside the execution to the request's reply
 * address. An envelope to another route is not one, and a stream's segments are the stream
 * writer's. An answer that another function wrote keeps that function's sender and time.
 */
export function stampAnswer(event: EventEnvelope,
                            execution: Execution | undefined = executions.getStore()): void {
  if (!execution?.replyTo || event.to !== execution.replyTo || isStreamSegment(event)) {
    return;
  }
  const info = execution.info;
  if (!event.sender && info.route) {
    event.setFrom(info.route);
  }
  if (info.traceId && !event.traceId) {
    event.setTrace(info.traceId, info.tracePath ?? execution.replyTo);
  }
  if (info.spanId) {
    event.setSpanId(info.spanId);
  }
  // the answer's annotations are the execution's, as a worker's reply holds them
  event.annotations = { ...info.annotations };
  event.execTime ??= Math.round(Number(process.hrtime.bigint() - execution.started) / 1000) / 1000;
}

/** The 202 drop-n-forget acknowledgement (EventApiService shape). */
export function asyncAck(): EventEnvelope {
  return new EventEnvelope().setStatus(202)
    .setBody({ type: 'async', delivered: true, time: isoUtc() });
}

export interface TraceFields {
  traceId?: string;
  tracePath?: string;
  cid?: string;
  // the raw envelope: delivery context for engine-managed tags (e.g. the
  // business correlation-id), and the verbatim event an interceptor handler
  // receives - reply_to and correlation id travel the engines' way
  envelope?: EventEnvelope;
}

interface Delivery extends TraceFields {
  service: ServiceDef;
  headers: Record<string, string>;
  body: unknown;
  settled: boolean;
  resolve?: (reply: EventEnvelope) => void; // drop-n-forget deliveries carry no resolver
}

/**
 * The caller's business correlation-id at delivery: the engine-managed my_cid
 * envelope tag, else a my_correlation_id view already injected by an HTTP host
 * (the engines' WorkerHandler resolution order).
 */
function businessCid(delivery: Delivery): string | undefined {
  return delivery.envelope?.tags[MY_CID_TAG] ?? delivery.headers[MY_CORRELATION_ID];
}

/**
 * The handler's header view, with the read-only business correlation-id
 * injected at delivery (engine parity).
 */
function headersView(delivery: Delivery, myCid: string | undefined): Record<string, string> {
  if (myCid && !(MY_CORRELATION_ID in delivery.headers)) {
    return { ...delivery.headers, [MY_CORRELATION_ID]: myCid };
  }
  return delivery.headers;
}

// the engines' distributed-trace log stream (Java Telemetry parity)
const telemetryLog = getLogger(TRACE_RECORD_LOGGER);

/**
 * The execution's trace context. Under a trace, every execution mints its own
 * 16-hex span and records the caller's span (from the inbound envelope) as
 * its parent - the engines' WorkerHandler model.
 */
function traceInfoOf(delivery: Delivery, myCid: string | undefined): TraceInfo {
  return {
    route: delivery.service.route,
    traceId: delivery.traceId,
    tracePath: delivery.tracePath,
    cid: delivery.cid,
    myCorrelationId: myCid,
    spanId: delivery.traceId ? randomBytes(8).toString('hex') : undefined,
    parentSpanId: delivery.envelope?.spanId,
    annotations: {}
  };
}

/**
 * True for an RPC round-trip: a local reply resolver, or the engines' rpc
 * envelope tag transported over the wire. The worker-side record of an
 * RPC-served execution is suppressed (engine parity): the caller's side
 * records the round trip - the PostOffice for a local call, the /api/event
 * edge for a wire call - with the responder's span from the reply.
 */
function isRpc(delivery: Delivery): boolean {
  return Boolean(delivery.resolve) || Boolean(delivery.envelope?.tags[RPC_TAG]);
}

/**
 * Emit the engines' distributed-trace dataset for a traced, non-RPC
 * execution - the same record shape the Java reference engine logs
 * (message = {"trace": {...}, "annotations": {...}}), so polyglot log
 * aggregation and stdout log-ingest agents stitch spans across runtimes.
 */
function emitTrace(delivery: Delivery, info: TraceInfo, start: string,
                   execTime: number, status: number, success: boolean,
                   exception: string | undefined): Record<string, unknown> | undefined {
  if (!info.traceId || isRpc(delivery)) {
    return undefined;
  }
  const trace: Record<string, unknown> = {
    origin: appOrigin(),
    id: info.traceId,
    path: info.tracePath,
    service: delivery.service.route,
    start,
    success,
    from: delivery.envelope?.sender ?? 'unknown',
    exec_time: execTime,
    status
  };
  if (!success && exception) {
    trace.exception = exception;
  }
  if (info.spanId) {
    trace.span_id = info.spanId;
  }
  if (info.parentSpanId) {
    trace.parent_span_id = info.parentSpanId;
  }
  const dataset: Record<string, unknown> = { trace };
  if (Object.keys(info.annotations).length) {
    dataset.annotations = { ...info.annotations };
  }
  telemetryLog.info(dataset);
  return dataset;
}

/**
 * The caller-side record of an RPC round trip - the engines' InboxBase record. Its span is
 * the responder's own (the reply carries it), its parent the caller's span, its exec_time
 * the responder's and its round_trip the wait measured by the caller; the worker-side
 * record of an RPC-served execution is suppressed, so this is the one record for that span
 * (the wire-format contract's rpc tag).
 */
export function roundTripRecord(args: {
  service: string; sender: string | undefined; traceId: string; tracePath: string | undefined;
  reply: EventEnvelope; parentSpanId: string | undefined; start: string; roundTripMs: number;
}): Record<string, unknown> {
  const { reply } = args;
  const trace: Record<string, unknown> = {
    origin: appOrigin(), id: args.traceId, path: args.tracePath, service: args.service,
    start: args.start, exec_time: reply.execTime,
    round_trip: Math.round(args.roundTripMs * 1000) / 1000,
    status: reply.getStatus(), success: !reply.hasError()
  };
  if (args.sender) {
    trace.from = args.sender;
  }
  if (reply.spanId) {
    trace.span_id = reply.spanId;
  }
  if (args.parentSpanId) {
    trace.parent_span_id = args.parentSpanId;
  }
  if (reply.hasError()) {
    // for data privacy, only a recognized error message is shown (the engines' InboxBase)
    trace.exception = typeof reply.body === 'string' ? reply.body : '***';
  }
  return trace;
}

const CLOSED: unique symbol = Symbol('bus-closed');

/** Unbounded FIFO handing items to awaiting consumers (node's missing asyncio.Queue). */
export class Mailbox<T> {
  private readonly items: T[] = [];
  private readonly waiters: Array<(item: T) => void> = [];

  push(item: T): void {
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter(item);
    } else {
      this.items.push(item);
    }
  }

  next(): Promise<T> {
    const item = this.items.shift();
    if (item !== undefined) {
      return Promise.resolve(item);
    }
    return new Promise((resolve) => this.waiters.push(resolve));
  }
}

/**
 * Race one PENDING promise against a timeout; null on expiry. The pending
 * promise survives a lost race (a bare promise cannot be cancelled), so a
 * caller that keeps waiting must keep reusing THE SAME promise until it
 * resolves - a fresh queue.next() per cycle would leave an abandoned waiter
 * in the mailbox that steals and drops the next item. A caller that
 * terminates on expiry may race a fresh promise each time.
 */
export async function raceMs<T>(pending: Promise<T>, timeoutMs: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  const expiry = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timerMs(Math.max(1, timeoutMs)));
  });
  try {
    return await Promise.race([pending, expiry]);
  } finally {
    clearTimeout(timer);
  }
}

/** Route an envelope to a local target - wired by the registry (backref). */
export type EnvelopeRouter = (event: EventEnvelope) => boolean;

/** Per-registry bus: one FIFO mailbox and N workers per registered route. */
export class EventBus {
  private readonly mailboxes = new Map<string, Mailbox<Delivery | typeof CLOSED>>();
  // per-request reply sinks (the engines' inbox idea): generated local route
  // names backed by queues - the reply_to addressing of interceptor dispatch
  // and of streaming responses. Local-only by design.
  private readonly sinks = new Map<string, Mailbox<EventEnvelope>>();
  // reply routing for the interceptor error contract (registry owns this bus)
  private router: EnvelopeRouter | undefined;
  private sinkSequence = 0;

  bindRouter(router: EnvelopeRouter): void {
    this.router = router;
  }

  /** Open a per-request reply sink under a generated local route name. */
  openSink(): [string, Mailbox<EventEnvelope>] {
    const route = `inbox.${++this.sinkSequence}.${Date.now().toString(36)}`;
    const queue = new Mailbox<EventEnvelope>();
    this.sinks.set(route, queue);
    return [route, queue];
  }

  closeSink(route: string): void {
    this.sinks.delete(route);
  }

  /** True while a reply sink is open - the request it serves has not completed, timed out or lost its client. */
  hasSink(route: string): boolean {
    return this.sinks.has(route);
  }

  /**
   * Deliver an envelope to a reply sink; false when the sink is gone (a
   * completed, timed-out or disconnected request) - late segments are no-op
   * drops, the engines' semantics.
   */
  offerSink(route: string, event: EventEnvelope): boolean {
    const queue = this.sinks.get(route);
    if (!queue) {
      return false;
    }
    queue.push(event);
    return true;
  }

  private mailbox(service: ServiceDef): Mailbox<Delivery | typeof CLOSED> {
    let mailbox = this.mailboxes.get(service.route);
    if (!mailbox) {
      // lazy: the mailbox and its workers start on first use
      const created = new Mailbox<Delivery | typeof CLOSED>();
      mailbox = created;
      this.mailboxes.set(service.route, created);
      for (let n = 0; n < service.instances; n++) {
        // workers are long-lived loops created lazily on first use, so they
        // would inherit the creating caller's trace store - detach so nothing
        // from an arbitrary first caller leaks into later executions' logs
        // a worker is created by whoever calls first: it runs with a clean context
        void executions.run(undefined, () => runWithTrace(undefined, () => this.runWorker(created)));
      }
    }
    return mailbox;
  }

  /** RPC: enqueue and await the reply envelope within the ttl. */
  deliver(service: ServiceDef, headers: Record<string, string>, body: unknown,
          ttlMs: number, trace: TraceFields = {}): Promise<EventEnvelope> {
    const delivery: Delivery = { service, headers, body, settled: false, ...trace };
    this.mailbox(service).push(delivery);
    return new Promise<EventEnvelope>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!delivery.settled) {
          // dead-work mark: a worker reaching this delivery later will skip it
          delivery.settled = true;
          reject(new DeliveryTimeout(ttlMs));
        }
      }, timerMs(Math.max(100, ttlMs)));
      // deliberately referenced: an in-flight RPC is pending work and holds the
      // process open (at most until its deadline); an idle bus holds nothing
      delivery.resolve = (reply) => {
        clearTimeout(timer);
        resolve(reply);
      };
    });
  }

  /** Drop-n-forget: enqueue and return the 202-shape acknowledgement. */
  publish(service: ServiceDef, headers: Record<string, string>, body: unknown,
          trace: TraceFields = {}): EventEnvelope {
    this.mailbox(service).push({ service, headers, body, settled: false, ...trace });
    return asyncAck();
  }

  /**
   * Route one envelope to a local function (the reply_to mechanism):
   * drop-n-forget delivery carrying the raw envelope, so an interceptor
   * handler receives reply_to and the correlation id the engines' way.
   */
  publishEnvelope(service: ServiceDef, event: EventEnvelope): void {
    this.mailbox(service).push({
      service, headers: { ...event.headers }, body: event.body, settled: false,
      traceId: event.traceId, tracePath: event.tracePath, cid: event.cid,
      envelope: event
    });
  }

  /** Stop all workers (orderly shutdown; worker promises hold no OS handle). */
  close(): void {
    for (const mailbox of this.mailboxes.values()) {
      mailbox.push(CLOSED);
    }
    this.mailboxes.clear();
  }

  private async runWorker(mailbox: Mailbox<Delivery | typeof CLOSED>): Promise<void> {
    for (;;) {
      const delivery = await mailbox.next();
      if (delivery === CLOSED) {
        mailbox.push(CLOSED); // release the next worker on the same mailbox
        return;
      }
      // dead-work check: the caller of a queued RPC already gave up (408 sent)
      if (delivery.settled) {
        continue;
      }
      const reply = delivery.service.interceptor
        ? await this.executeInterceptor(delivery) // NOSONAR - sequential: a worker runs one delivery at a time
        : await this.execute(delivery); // NOSONAR - sequential: a worker runs one delivery at a time
      if (delivery.resolve) {
        if (!delivery.settled) {
          delivery.settled = true;
          delivery.resolve(reply);
        }
      } else if (reply.hasError()) {
        log.warn(`Async event ${delivery.service.route} ended with status ` +
          `${reply.getStatus()} - ${errorText(reply.body)}`);
      }
    }
  }

  /** Run the handler under its trace context and shape the outcome as a reply. */
  private async execute(delivery: Delivery): Promise<EventEnvelope> {
    const myCid = businessCid(delivery);
    const headers = headersView(delivery, myCid);
    const info = traceInfoOf(delivery, myCid);
    const startIso = isoUtc();
    const start = process.hrtime.bigint();
    let reply: EventEnvelope;
    try {
      const result = await runWithTrace(info, async () =>
        await delivery.service.handler(headers, delivery.body));
      reply = result instanceof EventEnvelope ? result : new EventEnvelope(undefined, result);
    } catch (e) {
      if (e instanceof AppException) {
        reply = new EventEnvelope().setStatus(e.status).setBody(e.message);
      } else {
        // any handler failure becomes the portable error contract
        // (status 500 + message + stack), mirroring the engines
        const error = e as Error;
        reply = new EventEnvelope().setStatus(500).setBody(error.message ?? String(e));
        if (error.stack) {
          reply.stack = error.stack;
        }
      }
    }
    reply.sender = reply.sender ?? delivery.service.route;
    reply.execTime = Math.round(Number(process.hrtime.bigint() - start) / 1000) / 1000;
    if (info.spanId) {
      // the responder's span rides the reply, so the caller's round-trip record chains
      // onto it - the engines' WorkerHandler contract
      reply.setSpanId(info.spanId);
    }
    // the answer's annotations are those the execution wrote with annotateTrace: a returned
    // envelope transports its body, its headers and its status (the Java engine's
    // WorkerHandler, which sets the response's annotations from the trace)
    reply.annotations = { ...info.annotations };
    this.forward(emitTrace(delivery, info, startIso, reply.execTime, reply.getStatus(),
      !reply.hasError(), reply.hasError() ? String(reply.body) : undefined));
    return reply;
  }

  /**
   * Run an interceptor handler: it receives the raw envelope, replies
   * manually through reply_to (the engines' EventInterceptor contract), and
   * its return value is discarded. An uncaught exception becomes an error
   * envelope to the delivery's reply_to - so a caller waiting on a reply
   * sink sees it - and a streaming host renders it in-band.
   */
  private async executeInterceptor(delivery: Delivery): Promise<EventEnvelope> {
    const event = delivery.envelope ??
      new EventEnvelope(delivery.service.route, delivery.body, delivery.headers);
    const myCid = businessCid(delivery);
    const headers = headersView(delivery, myCid);
    const info = traceInfoOf(delivery, myCid);
    const startIso = isoUtc();
    const start = process.hrtime.bigint();
    // the answer that the handler sends to its reply address takes this execution's context
    const execution: Execution = { info, replyTo: event.replyTo, started: start };
    let error: unknown;
    try {
      await executions.run(execution, () => runWithTrace(info, async () =>
        await delivery.service.handler(headers, event)));
    } catch (e) {
      error = e;
      this.replyInterceptorError(delivery.service.route, event, e, execution);
    }
    let status = 200;
    if (error instanceof AppException) {
      status = error.status;
    } else if (error) {
      status = 500;
    }
    const execTime = Math.round(Number(process.hrtime.bigint() - start) / 1000) / 1000;
    this.forward(emitTrace(delivery, info, startIso, execTime, status, !error,
      error ? String((error as Error).message ?? error) : undefined));
    // an interceptor's own outcome is never auto-replied
    return new EventEnvelope();
  }

  /**
   * Hand an emitted dataset to the engines' extension route when a function is
   * registered there (the OpenTelemetry forwarder, or an application's own): a
   * drop-n-forget envelope routed like a reply, carrying no trace - so the
   * forwarder's own execution emits no dataset, the engines' zero-tracing forwarder.
   */
  /**
   * Emit one distributed-trace dataset the engines' way: the record on the telemetry log
   * stream, then the extension route. The caller-side records - an RPC round trip recorded
   * by the PostOffice, the edge records of a call through /api/event - come through here;
   * a worker-side record is emitted by the execution itself.
   */
  emit(trace: Record<string, unknown>, annotations?: Record<string, unknown>): void {
    const dataset: Record<string, unknown> = { trace };
    if (annotations && Object.keys(annotations).length) {
      dataset.annotations = { ...annotations };
    }
    telemetryLog.info(dataset);
    this.forward(dataset);
  }

  private forward(dataset: Record<string, unknown> | undefined): void {
    if (!dataset || !this.router) {
      return;
    }
    this.router(new EventEnvelope(DISTRIBUTED_TRACE_FORWARDER, dataset));
  }

  private replyInterceptorError(route: string, event: EventEnvelope, e: unknown,
                                execution: Execution): void {
    let error: EventEnvelope;
    if (e instanceof AppException) {
      error = new EventEnvelope().setStatus(e.status).setBody(e.message);
    } else {
      const raw = e as Error;
      error = new EventEnvelope().setStatus(500).setBody(raw.message ?? String(e));
      if (raw.stack) {
        error.stack = raw.stack;
      }
    }
    error.sender = route;
    if (event.cid) {
      error.setCorrelationId(event.cid);
    }
    if (event.replyTo) {
      // the handler's context has ended, so the error takes the execution's here
      stampAnswer(error.setTo(event.replyTo), execution);
    }
    const delivered = Boolean(event.replyTo && this.router?.(error));
    if (!delivered) {
      log.warn(`Interceptor ${route} ended with status ` +
        `${error.getStatus()} - ${errorText(error.body)}`);
    }
  }
}
