/**
 * The answer of a function that answers for itself carries what its execution wrote.
 *
 * An interceptor receives the raw envelope and answers through its reply address; its return
 * value is discarded. The caller writes the record of a request-response call from that answer,
 * so the answer carries the execution's span, its annotations and the time it took, as the reply
 * of a function that returns its answer does. The engines' HTTP client does the same for its own
 * answer.
 *
 * The functions of these tests work for a little over WORK_MS before they answer.
 */
import assert from 'node:assert/strict';
import type * as http from 'node:http';
import { test } from 'node:test';
import { PostOffice } from '../src/client.js';
import { EventEnvelope } from '../src/envelope.js';
import { AppException } from '../src/exceptions.js';
import { FunctionRegistry } from '../src/registry.js';
import { EventApiServer } from '../src/server.js';
import { annotateTrace, runWithTrace } from '../src/trace.js';

const WORK_MS = 300;
const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4749';
const CALLER_SPAN = 'ab'.repeat(8);
const SPAN = /^[0-9a-f]{16}$/;
const NOTE = { destination: 'unit-test' };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface Dataset {
  trace: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

async function work(): Promise<void> {
  annotateTrace('destination', 'unit-test');
  await sleep(WORK_MS + 10);
}

/** An envelope that carries annotations of its own; the execution annotates, or does not. */
function labelled(to: string | undefined, note: boolean): EventEnvelope {
  if (note) {
    annotateTrace('destination', 'unit-test');
  }
  const reply = new EventEnvelope(to, 'labelled');
  reply.annotations = { destination: 'from-the-envelope', mine: 'x' };
  return reply;
}

/** One registry with the functions of these tests, and every trace dataset it emits. */
class Host {
  readonly registry = new FunctionRegistry();
  readonly side: EventEnvelope[] = [];
  readonly datasets: Dataset[] = [];

  constructor() {
    const registry = this.registry;
    registry.register('distributed.trace.forwarder', async (_headers, body) => {
      this.datasets.push(body as Dataset);
    }, { isPrivate: true });
    registry.register('unit.manual', async (_headers, raw) => {
      const event = raw as EventEnvelope;
      await work();
      const reply = new EventEnvelope(event.replyTo, { hello: 'world' });
      if (event.cid) {
        reply.setCorrelationId(event.cid);
      }
      registry.sendEvent(reply);
    }, { interceptor: true });
    registry.register('unit.returning', async () => {
      await work();
      return { hello: 'world' };
    });
    registry.register('unit.failing', async () => {
      await work();
      throw new AppException(409, 'taken');
    }, { interceptor: true });
    registry.register('unit.relaying', async (_headers, raw) => {
      // the answer of another function, passed on: it says how long that function took
      const reply = new EventEnvelope((raw as EventEnvelope).replyTo, 'relayed').setFrom('unit.remote');
      reply.execTime = 12.5;
      registry.sendEvent(reply);
    }, { interceptor: true });
    registry.register('unit.busy', async (_headers, raw) => {
      // an envelope to another route is no answer, and a stream segment is the writer's
      annotateTrace('destination', 'unit-test');
      registry.sendEvent(new EventEnvelope('unit.side', 'aside'));
      registry.sendEvent(new EventEnvelope('unit.side', 'segment').setHeader('x-event-stream', 'data'));
      registry.sendEvent(new EventEnvelope((raw as EventEnvelope).replyTo, 'done'));
    }, { interceptor: true });
    registry.register('unit.silent', async () => {
      await sleep(0);
    }, { interceptor: true });
    registry.register('unit.side', async (_headers, raw) => {
      this.side.push(raw as EventEnvelope);
    }, { interceptor: true });
    registry.register('unit.callback', async () => null);
    registry.register('unit.returning.noted', async () => labelled(undefined, true));
    registry.register('unit.returning.bare', async () => labelled(undefined, false));
    registry.register('unit.sending.noted', async (_headers, raw) => {
      registry.sendEvent(labelled((raw as EventEnvelope).replyTo, true));
    }, { interceptor: true });
    registry.register('unit.sending.bare', async (_headers, raw) => {
      registry.sendEvent(labelled((raw as EventEnvelope).replyTo, false));
    }, { interceptor: true });
  }

  of(service: string): Dataset[] {
    return this.datasets.filter((d) => d.trace.service === service);
  }

  one(service: string): Dataset {
    const found = this.of(service);
    assert.equal(found.length, 1, `${service}: ${JSON.stringify(this.datasets)}`);
    return found[0];
  }

  /** One traced request-response call, through the local bus or to a host's endpoint. */
  async request(route: string, endpoint?: string, timeoutMs = 5000): Promise<EventEnvelope> {
    const po = endpoint ? new PostOffice() : new PostOffice(undefined, {}, this.registry);
    const reply = await runWithTrace(
      { traceId: TRACE_ID, tracePath: 'TEST /answer', spanId: CALLER_SPAN, annotations: {} },
      async () => await po.request(route, {}, { endpoint, timeoutMs }));
    await sleep(50); // the records reach the forwarder after the answer
    return reply;
  }

  /** Serve the registry on an ephemeral port for the time of fn. */
  async serve(fn: (url: string) => Promise<void>): Promise<void> {
    const server: http.Server = new EventApiServer(this.registry).createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as { port: number };
    try {
      await fn(`http://127.0.0.1:${address.port}/api/event`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  close(): void {
    this.registry.bus.close();
  }
}

async function withHost(fn: (host: Host) => Promise<void>): Promise<void> {
  const host = new Host();
  try {
    await fn(host);
  } finally {
    host.close();
  }
}

function between(low: number, value: unknown, high: unknown, what: string): void {
  assert.ok(typeof value === 'number' && value >= low && value <= Number(high),
    `${what}: ${low} <= ${String(value)} <= ${String(high)}`);
}

test('the record of a function that returns its answer is the reference', () => withHost(async (host) => {
  const reply = await host.request('unit.returning');
  const dataset = host.one('unit.returning');
  between(WORK_MS, dataset.trace.exec_time, dataset.trace.round_trip, 'exec_time');
  assert.equal(dataset.trace.span_id, reply.spanId);
  assert.equal(dataset.trace.parent_span_id, CALLER_SPAN);
  assert.deepEqual(dataset.annotations, NOTE);
}));

test('a request-response call to an interceptor records its execution', () => withHost(async (host) => {
  const reply = await host.request('unit.manual');
  assert.deepEqual(reply.body, { hello: 'world' });
  // the answer that the caller reads says who answered, under which span, and how long it took
  assert.equal(reply.sender, 'unit.manual');
  assert.match(reply.spanId ?? '', SPAN);
  assert.ok((reply.execTime ?? -1) >= WORK_MS, `answer: ${reply.execTime}`);
  assert.deepEqual(reply.annotations, NOTE);
  const dataset = host.one('unit.manual');
  between(WORK_MS, dataset.trace.exec_time, dataset.trace.round_trip, 'exec_time');
  assert.equal(dataset.trace.span_id, reply.spanId);
  assert.equal(dataset.trace.parent_span_id, CALLER_SPAN);
  assert.equal(dataset.trace.success, true);
  assert.deepEqual(dataset.annotations, NOTE);
}));

test('the error of an interceptor records its execution too', () => withHost(async (host) => {
  const reply = await host.request('unit.failing');
  assert.equal(reply.getStatus(), 409);
  assert.ok((reply.execTime ?? -1) >= WORK_MS, `answer: ${reply.execTime}`);
  const dataset = host.one('unit.failing');
  assert.equal(dataset.trace.status, 409);
  assert.equal(dataset.trace.success, false);
  assert.ok(Number(dataset.trace.exec_time) >= WORK_MS, JSON.stringify(dataset));
  assert.match(String(dataset.trace.span_id), SPAN);
  assert.deepEqual(dataset.annotations, NOTE);
}));

test('a relayed answer keeps the time and the sender of its writer', () => withHost(async (host) => {
  const reply = await host.request('unit.relaying');
  assert.equal(reply.body, 'relayed');
  assert.equal(reply.execTime, 12.5);
  assert.equal(reply.sender, 'unit.remote');
  // the span is the relaying function's: its record is the caller's record of this call
  const trace = host.one('unit.relaying').trace;
  assert.equal(trace.span_id, reply.spanId);
  assert.match(String(trace.span_id), SPAN);
  assert.equal(trace.exec_time, 12.5);
}));

test('only the answer takes the execution', () => withHost(async (host) => {
  const reply = await host.request('unit.busy');
  assert.equal(reply.body, 'done');
  assert.deepEqual(reply.annotations, NOTE);
  assert.deepEqual(host.side.map((e) => e.body), ['aside', 'segment']);
  for (const event of host.side) {
    assert.equal(event.execTime, undefined);
    assert.equal(event.spanId, undefined);
    assert.deepEqual(event.annotations, {});
  }
}));

for (const route of ['unit.returning.noted', 'unit.sending.noted']) {
  test(`an answer holds the annotations of its execution and no others (${route})`, () => withHost(async (host) => {
    // the Java engine's rule: a returned envelope transports its body, its headers and its
    // status, and the answer's annotations are those the execution wrote with annotateTrace
    const reply = await host.request(route);
    assert.equal(reply.body, 'labelled');
    assert.deepEqual(reply.annotations, NOTE);
    assert.deepEqual(host.one(route).annotations, NOTE);
  }));
}

for (const route of ['unit.returning.bare', 'unit.sending.bare']) {
  test(`an execution that annotates nothing answers with no annotations (${route})`, () => withHost(async (host) => {
    const reply = await host.request(route);
    assert.equal(reply.body, 'labelled');
    assert.deepEqual(reply.annotations, {});
    assert.equal(host.one(route).annotations, undefined);
  }));
}

for (const route of ['unit.returning.noted', 'unit.sending.noted']) {
  test(`an execution without a trace answers with its annotations too (${route})`, () => withHost(async (host) => {
    // the Java engine's worker attaches them whether or not the request carries a trace: a
    // function there always has a trace context, and without a trace its id is empty
    const reply = await new PostOffice(undefined, {}, host.registry).request(route, {}, { timeoutMs: 5000 });
    await sleep(50);
    assert.equal(reply.traceId, undefined);
    assert.deepEqual(reply.annotations, NOTE);
    assert.deepEqual(host.of(route), []);
  }));
}

test('a function answered through a reply route runs under the trace', () => withHost(async (host) => {
  const event = new EventEnvelope('unit.manual', {}).setReplyTo('unit.callback')
    .setTrace(TRACE_ID, 'TEST /callback').setSpanId(CALLER_SPAN);
  assert.ok(host.registry.sendEvent(event));
  await sleep(WORK_MS + 200);
  // the interceptor's own record was right already: its worker awaits the handler
  const manual = host.one('unit.manual').trace;
  assert.ok(Number(manual.exec_time) >= WORK_MS, JSON.stringify(manual));
  assert.equal(manual.parent_span_id, CALLER_SPAN);
  // the function that receives the answer is the child of the interceptor's span
  const received = host.one('unit.callback').trace;
  assert.equal(received.id, TRACE_ID);
  assert.equal(received.path, 'TEST /callback');
  assert.equal(received.parent_span_id, manual.span_id);
  assert.equal(received.from, 'unit.manual');
}));

test('a wire RPC to an interceptor leaves the function record', () => withHost(async (host) => {
  // what a call to a function that returns its answer leaves (event-stream.test): the edge, the
  // ingress and the function's round-trip record, with the span the answer carries
  await host.serve(async (url) => {
    const reply = await host.request('unit.manual', url);
    assert.deepEqual(reply.body, { hello: 'world' });
    assert.ok((reply.execTime ?? -1) >= WORK_MS, `answer: ${reply.execTime}`);
    assert.deepEqual(reply.annotations, NOTE);
    const ingress = host.one('event.api.service').trace;
    const edge = host.one('http.request').trace;
    const dataset = host.one('unit.manual');
    assert.equal(dataset.trace.parent_span_id, ingress.span_id);
    assert.equal(dataset.trace.span_id, reply.spanId);
    between(WORK_MS, dataset.trace.exec_time, dataset.trace.round_trip, 'exec_time');
    assert.ok(Number(edge.exec_time) >= Number(dataset.trace.round_trip), JSON.stringify(edge));
    assert.deepEqual(dataset.annotations, NOTE);
  });
}));

test('a wire RPC to an interceptor that does not answer records the timeout', () => withHost(async (host) => {
  await host.serve(async (url) => {
    const reply = await host.request('unit.silent', url, 1000); // the floor of the host's x-ttl
    assert.equal(reply.getStatus(), 408);
    const fn = host.one('unit.silent').trace;
    assert.equal(fn.status, 408);
    assert.equal(fn.success, false);
    assert.equal(fn.parent_span_id, host.one('event.api.service').trace.span_id);
    assert.equal(host.one('http.request').trace.status, 408);
  });
}));

test('a wire call that is no RPC keeps the one record of the execution', () => withHost(async (host) => {
  // a streaming-capable call carries no rpc tag, so the execution writes its own record and
  // the host adds none
  await host.serve(async (url) => {
    const bodies: unknown[] = [];
    await runWithTrace(
      { traceId: TRACE_ID, tracePath: 'TEST /wire', spanId: CALLER_SPAN, annotations: {} },
      async () => {
        for await (const event of new PostOffice().stream('unit.manual', {}, { endpoint: url, timeoutMs: 5000 })) {
          bodies.push(event.body);
        }
      });
    await sleep(50);
    assert.deepEqual(bodies, [{ hello: 'world' }]);
    const fn = host.one('unit.manual').trace;
    assert.ok(Number(fn.exec_time) >= WORK_MS, JSON.stringify(fn));
    assert.equal('round_trip' in fn, false);
  });
}));
