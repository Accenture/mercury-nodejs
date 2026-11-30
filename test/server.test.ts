/** Event API host tests: engine-mirrored semantics over real HTTP. */
import { encode } from '@msgpack/msgpack';
import assert from 'node:assert/strict';
import type * as http from 'node:http';
import { after, before, test } from 'node:test';
import { PostOffice } from '../src/client.js';
import { AppConfig } from '../src/config.js';
import { EventEnvelope } from '../src/envelope.js';
import { EventStreamWriter, SseParser } from '../src/event-stream.js';
import { AppException } from '../src/exceptions.js';
import { FunctionRegistry } from '../src/registry.js';
import { EventApiServer, serverPort } from '../src/server.js';
import { annotateTrace, getTrace } from '../src/trace.js';

const OCTET = 'application/octet-stream';

function buildRegistry(): FunctionRegistry {
  const registry = new FunctionRegistry();
  registry.register('unit.echo', async (headers, body) => ({ headers, body }));
  registry.register('unit.upper', (headers, body) => {
    const info = getTrace();
    const text = (body as Record<string, unknown>)?.text ?? '';
    return { text: String(text).toUpperCase(), trace_id: info?.traceId ?? null, cid: info?.cid ?? null };
  });
  registry.register('unit.annotated', async () => {
    annotateTrace('checked', 'yes');
    return { ok: true };
  });
  registry.register('unit.app.error', async () => {
    throw new AppException(400, "missing 'text'");
  });
  registry.register('unit.boom', async () => {
    throw new Error('kaboom');
  });
  registry.register('unit.slow', async () => {
    await new Promise((resolve) => setTimeout(resolve, 5000).unref());
    return { late: true };
  });
  registry.register('unit.secret', async () => ({ secret: true }), { isPrivate: true });
  return registry;
}

let server: http.Server;
let base: string;

before(async () => {
  server = new EventApiServer(buildRegistry()).createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  base = `http://127.0.0.1:${address.port}`;
});

after(() => new Promise<void>((resolve) => server.close(() => resolve())));

async function postEvent(event: EventEnvelope, ttl = '10000',
                         extra: Record<string, string> = {}) {
  const response = await fetch(`${base}/api/event`, {
    method: 'POST',
    headers: { 'content-type': OCTET, 'x-ttl': ttl, ...extra },
    body: event.toBytes()
  });
  const reply = EventEnvelope.fromBytes(new Uint8Array(await response.arrayBuffer()));
  return { status: response.status, reply };
}

test('rpc success with exec_time', async () => {
  const { status, reply } = await postEvent(new EventEnvelope('unit.echo', { a: 1 }));
  assert.equal(status, 200);
  assert.equal(reply.getStatus(), 200);
  assert.deepEqual((reply.body as Record<string, unknown>).body, { a: 1 });
  assert.equal(reply.sender, 'unit.echo');
  assert.ok(typeof reply.execTime === 'number');
  assert.ok((reply.execTime as number) >= 0);
});

test('sync handler sees trace context', async () => {
  const event = new EventEnvelope('unit.upper', { text: 'hello' })
    .setTrace('trace-100', 'TEST /upper').setCorrelationId('cid-9');
  const { status, reply } = await postEvent(event);
  assert.equal(status, 200);
  assert.deepEqual(reply.body, { text: 'HELLO', trace_id: 'trace-100', cid: 'cid-9' });
});

test('reserved header hygiene and my_cid injection', async () => {
  const event = new EventEnvelope('unit.echo', {})
    .setHeader('x-event-api', 'callback')
    .setHeader('my_secret', 'x')
    .setHeader('content-type', 'application/json');
  event.tags['my_cid'] = 'biz-123';
  const { reply } = await postEvent(event);
  const delivered = (reply.body as Record<string, unknown>).headers as Record<string, string>;
  assert.ok(!('x-event-api' in delivered));
  assert.ok(!('my_secret' in delivered));
  assert.equal(delivered['my_correlation_id'], 'biz-123');
  assert.equal(delivered['content-type'], 'application/json');
});

test('annotations ride the reply', async () => {
  const { reply } = await postEvent(new EventEnvelope('unit.annotated', {}));
  assert.deepEqual(reply.annotations, { checked: 'yes' });
});

test('AppException is the portable error on HTTP 200', async () => {
  const { status, reply } = await postEvent(new EventEnvelope('unit.app.error', {}));
  assert.equal(status, 200); // handler-level errors ride HTTP 200, engine-style
  assert.equal(reply.getStatus(), 400);
  assert.equal(reply.body, "missing 'text'");
  assert.equal(reply.stack, undefined);
});

test('unexpected exception maps to 500 with stack', async () => {
  const { status, reply } = await postEvent(new EventEnvelope('unit.boom', {}));
  assert.equal(status, 200);
  assert.equal(reply.getStatus(), 500);
  assert.equal(reply.body, 'kaboom');
  assert.ok(reply.stack);
  assert.ok(reply.stack.includes('Error'));
});

test('unknown route 404 with engine message', async () => {
  const { status, reply } = await postEvent(new EventEnvelope('no.where', {}));
  assert.equal(status, 404);
  assert.equal(reply.getStatus(), 404);
  assert.equal(reply.body, 'Route no.where not found');
});

test('private route 403', async () => {
  const { status, reply } = await postEvent(new EventEnvelope('unit.secret', {}));
  assert.equal(status, 403);
  assert.equal(reply.body, 'unit.secret is private');
});

test('missing routing path 400', async () => {
  const { status, reply } = await postEvent(new EventEnvelope(undefined, { x: 1 }));
  assert.equal(status, 400);
  assert.equal(reply.body, 'Missing routing path');
});

test('compact request rejected 400', async () => {
  const response = await fetch(`${base}/api/event`, {
    method: 'POST',
    headers: { 'content-type': OCTET, 'x-ttl': '5000' },
    body: encode({ '0': 'e1', T: 'unit.echo' })
  });
  assert.equal(response.status, 400);
  const reply = EventEnvelope.fromBytes(new Uint8Array(await response.arrayBuffer()));
  assert.ok(String(reply.body).includes('standard'));
});

test('timeout 408 mirrors engine message', async () => {
  const { status, reply } = await postEvent(new EventEnvelope('unit.slow', {}), '1000');
  assert.equal(status, 408);
  assert.equal(reply.getStatus(), 408);
  assert.equal(reply.body, 'Timeout for 1000 ms');
});

test('async drop-n-forget 202 ack', async () => {
  const { status, reply } = await postEvent(new EventEnvelope('unit.echo', {}), '10000',
    { 'x-async': 'true' });
  assert.equal(status, 202);
  assert.equal(reply.getStatus(), 202);
  const ack = reply.body as Record<string, unknown>;
  assert.equal(ack.type, 'async');
  assert.equal(ack.delivered, true);
  assert.ok('time' in ack);
});

test('actuator endpoints are wired', async () => {
  // shapes are pinned in actuator.test.ts - this pins the host wiring only
  const live = await fetch(`${base}/livenessprobe`);
  assert.equal(live.status, 200);
  assert.equal(await live.text(), 'OK');
  const info = await fetch(`${base}/info`);
  assert.equal(info.status, 200);
  const body = await info.json() as { runtime: { language: string } };
  assert.equal(body.runtime.language, 'node.js');
});

test("a body over the host's limit is a transport failure 413", async () => {
  // 16 MiB is what the host reads into memory; one byte more is refused before it is decoded - in an
  // envelope, as every transport failure of the Event API is
  const response = await fetch(`${base}/api/event`, {
    method: 'POST',
    headers: { 'content-type': OCTET, 'x-ttl': '5000' },
    body: new Uint8Array(16 * 1024 * 1024 + 1)
  });
  assert.equal(response.status, 413);
  assert.equal(response.headers.get('content-type'), OCTET);
  const reply = EventEnvelope.fromBytes(new Uint8Array(await response.arrayBuffer()));
  assert.equal(reply.getStatus(), 413);
  assert.equal(reply.body, 'Request body exceeds 16777216 bytes');
});

// ---- a reply the wire codec refuses ----

const UNRENDERABLE = 'Reply cannot be rendered';
const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
type Trace = Record<string, unknown>;
// a function: a type MsgPack does not hold
const unencodable = (): Record<string, unknown> => ({ when: () => 1 });

/**
 * A host of functions whose reply holds a function - a type MsgPack does not hold - and of the
 * forwarder that collects the trace records.
 */
async function unencodableHost(): Promise<{ base: string; datasets: Trace[]; stop: () => Promise<void> }> {
  const registry = new FunctionRegistry();
  const datasets: Trace[] = [];
  registry.register('unit.unencodable', async () => unencodable());
  registry.register('unit.unencodable.manual', async (_headers, event) => {
    registry.sendEvent(new EventEnvelope((event as EventEnvelope).replyTo, unencodable()));
  }, { interceptor: true });
  registry.register('unit.unencodable.head', async (_headers, event) => {
    const out = EventStreamWriter.fromRequest(event as EventEnvelope, registry);
    out.first(200, 'text/event-stream');
    // the head carries the first segment's body: one the codec refuses, before anything is sent
    out.write(unencodable());
  }, { interceptor: true });
  registry.register('unit.unencodable.segment', async (_headers, event) => {
    const out = EventStreamWriter.fromRequest(event as EventEnvelope, registry);
    out.first(200, 'text/event-stream');
    out.write('one');
    out.write('two');
    out.write(unencodable());
    out.write('four');
    out.close();
  }, { interceptor: true });
  registry.register('distributed.trace.forwarder', async (_headers, body) => {
    const trace = (body as Record<string, unknown> | null)?.trace;
    if (trace !== null && typeof trace === 'object') {
      datasets.push(trace as Trace);
    }
  }, { isPrivate: true });
  const host = new EventApiServer(registry).createServer();
  await new Promise<void>((resolve) => host.listen(0, '127.0.0.1', resolve));
  const address = host.address() as { port: number };
  return {
    base: `http://127.0.0.1:${address.port}`,
    datasets,
    stop: () => new Promise<void>((resolve) => {
      registry.bus.close();
      host.closeAllConnections();
      host.close(() => resolve());
    })
  };
}

/** The trace records of a service, once the edge's own record - the last one written - is in. */
async function records(datasets: Trace[], service: string): Promise<Trace[]> {
  for (let i = 0; i < 100; i++) {
    if (datasets.some((d) => d.service === 'http.request')) {
      return datasets.filter((d) => d.service === service);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("the edge's record was not seen");
}

const traced = (route: string): EventEnvelope => new EventEnvelope(route, {}).setTrace(TRACE_ID, 'TEST /unencodable');

async function postTo(hostBase: string, event: EventEnvelope): Promise<Response> {
  return fetch(`${hostBase}/api/event`, {
    method: 'POST',
    headers: { 'content-type': OCTET, 'x-ttl': '10000', accept: 'text/event-stream' },
    body: event.toBytes()
  });
}

for (const route of ['unit.unencodable', 'unit.unencodable.manual', 'unit.unencodable.head']) {
  test(`a reply the wire codec refuses is a 500 envelope and is recorded - ${route}`, async () => {
    // an RPC reply, an interceptor's single-shot answer and a stream's head: a reply that cannot
    // travel is answered with one message, in an envelope as every transport failure is, and the
    // edge's record carries the status sent
    const host = await unencodableHost();
    try {
      const response = await postTo(host.base, traced(route));
      const reply = EventEnvelope.fromBytes(new Uint8Array(await response.arrayBuffer()));
      assert.equal(response.status, 500);
      assert.equal(reply.getStatus(), 500);
      assert.equal(reply.body, UNRENDERABLE);
      const edge = await records(host.datasets, 'http.request');
      assert.deepEqual(edge.map((d) => d.status), [500]);
      assert.equal(edge[0].success, false);
      assert.equal(edge[0].exception, UNRENDERABLE);
      assert.equal(edge[0].id, TRACE_ID);
    } finally {
      await host.stop();
    }
  });
}

test('the function of an unencodable reply keeps its own record', async () => {
  const host = await unencodableHost();
  try {
    const response = await postTo(host.base, traced('unit.unencodable'));
    assert.equal(response.status, 500);
    await response.arrayBuffer();
    await records(host.datasets, 'http.request');
    // the function answered: its round trip is the record of a success
    const fn = host.datasets.filter((d) => d.service === 'unit.unencodable');
    assert.deepEqual(fn.map((d) => d.status), [200]);
    assert.equal(fn[0].success, true);
    assert.ok('round_trip' in fn[0]);
  } finally {
    await host.stop();
  }
});

test('a segment the wire codec refuses fails the stream in band', async () => {
  const host = await unencodableHost();
  try {
    const response = await postTo(host.base, traced('unit.unencodable.segment'));
    assert.equal(response.status, 200);
    const frames = new SseParser().feed(new Uint8Array(await response.arrayBuffer()));
    // the head with the first segment, the segment before the fault, then the failure - nothing
    // after it
    assert.deepEqual(frames.map(([name]) => name), ['envelope', undefined, 'envelope']);
    assert.equal(EventEnvelope.fromBytes(Buffer.from(frames[0][1], 'base64')).body, 'one');
    assert.equal(frames[1][1], 'two');
    const failure = EventEnvelope.fromBytes(Buffer.from(frames[2][1], 'base64'));
    assert.equal(failure.getStatus(), 500);
    assert.deepEqual(failure.body, { type: 'error', status: 500, message: UNRENDERABLE });
    const edge = await records(host.datasets, 'http.request');
    assert.deepEqual(edge.map((d) => d.status), [500]);
  } finally {
    await host.stop();
  }
});

// ---- settings and headers read by the one rule for a number ----

test('the port is a whole number up to 65535', () => {
  const port = (value: unknown): number => {
    const config = new AppConfig(undefined, [], '/nowhere');
    if (value !== undefined) {
      config.set('rest.server.port', value);
    }
    return serverPort(config);
  };
  assert.equal(port(undefined), 8085);
  assert.equal(port(9000), 9000);
  assert.equal(port('9000'), 9000);
  assert.equal(port(' 9000 '), 9000);
  assert.equal(port(9000.0), 9000);
  assert.equal(port(0), 0);
  assert.equal(port(65535), 65535);
  for (const value of ['80_85', '8085.0', '+8085', '0x1F95', '\u0668\u0660\u0668\u0665', 'http', '', 8085.5, -1, 65536, true]) {
    assert.throws(() => port(value), (e: unknown) => {
      assert.ok(e instanceof AppException, String(value));
      assert.equal(e.message, 'rest.server.port must be a port number from 0 to 65535', String(value));
      return true;
    }, String(value));
  }
});

test('a time to live longer than a timer holds waits for the reply', async () => {
  // 3,000,000,000 ms is more than the 2,147,483,647 a timer holds here: the wait is capped at
  // that, where it was a 408 at once; a caller's header is never refused for its length
  for (const ttl of ['2147483648', '3000000000', '9007199254740991']) {
    const { status, reply } = await postEvent(new EventEnvelope('unit.echo', { a: 1 }), ttl);
    assert.equal(status, 200, ttl);
    assert.deepEqual((reply.body as Record<string, unknown>).body, { a: 1 }, ttl);
  }
  // and so does a remote call with a timeout of that length, where the request was aborted at once
  const po = new PostOffice(`${base}/api/event`);
  for (const timeoutMs of [3000000000, 5000000000, Infinity]) {
    const reply = await po.request('unit.echo', { a: 2 }, { timeoutMs });
    assert.equal(reply.getStatus(), 200, String(timeoutMs));
  }
});

test('the x-ttl of an event is a whole number of milliseconds', async () => {
  // a value that is no whole number counts as none - the floor of a second - where each runtime's
  // own number reader took 5_000 (the Python twin) or 5000ms (this pack) for five seconds
  for (const ttl of ['5_000', '5000ms']) {
    const { status, reply } = await postEvent(new EventEnvelope('unit.slow', {}), ttl);
    assert.equal(status, 408, ttl);
    assert.equal(reply.body, 'Timeout for 1000 ms', ttl);
  }
});
