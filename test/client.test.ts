/** PostOffice client tests against the in-process host (full wrapper loop). */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { PostOffice } from '../src/client.js';
import { appConfig, loadConfig } from '../src/config.js';
import { EventEnvelope } from '../src/envelope.js';
import { AppException } from '../src/exceptions.js';
import { FunctionRegistry } from '../src/registry.js';
import { EventApiServer } from '../src/server.js';
import { getTrace, runWithTrace } from '../src/trace.js';

function buildRegistry(): FunctionRegistry {
  const registry = new FunctionRegistry();
  registry.register('client.echo', async (headers, body) => ({ headers, body }));
  registry.register('client.whoami', async () => {
    const info = getTrace();
    return {
      trace_id: info?.traceId ?? null,
      trace_path: info?.tracePath ?? null,
      cid: info?.cid ?? null
    };
  });
  return registry;
}

let server: http.Server;
let endpoint: string;

before(async () => {
  server = new EventApiServer(buildRegistry()).createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  endpoint = `http://127.0.0.1:${address.port}/api/event`;
});

after(() => new Promise<void>((resolve) => server.close(() => resolve())));

test('rpc round trip', async () => {
  const po = new PostOffice(endpoint);
  const reply = await po.request('client.echo', { hello: 'world' },
    { headers: { h1: 'v1' }, timeoutMs: 5000 });
  assert.equal(reply.getStatus(), 200);
  const body = reply.body as Record<string, unknown>;
  assert.deepEqual(body.body, { hello: 'world' });
  assert.equal((body.headers as Record<string, string>).h1, 'v1');
});

test('trace context propagates through the client', async () => {
  const po = new PostOffice(endpoint);
  const reply = await runWithTrace(
    { traceId: 'trace-777', tracePath: 'TEST /client', cid: 'cid-42', annotations: {} },
    () => po.request('client.whoami', {}, { timeoutMs: 5000 }));
  assert.deepEqual(reply.body,
    { trace_id: 'trace-777', trace_path: 'TEST /client', cid: 'cid-42' });
});

test('error reply is returned, not thrown', async () => {
  const po = new PostOffice(endpoint);
  const reply = await po.request('no.such.route', {}, { timeoutMs: 5000 });
  assert.equal(reply.getStatus(), 404);
  assert.equal(reply.body, 'Route no.such.route not found');
});

test('drop-n-forget ack', async () => {
  const po = new PostOffice(endpoint);
  const ack = await po.send('client.echo', { fire: 'forget' }, { timeoutMs: 5000 });
  assert.equal(ack.getStatus(), 202);
  assert.equal((ack.body as Record<string, unknown>).delivered, true);
});

const GUARDED_YAML = `rest:
  - service: "event.api.service"
    methods: ['POST']
    url: "/api/event"
    authentication: "client.guard"
`;

test('an edge-level REST error is the failure it carries', async () => {
  // a peer whose /api/event sits behind a REST automation entry with an authentication function
  // that lets nobody through: the entry answers for the Event API - JSON, not an envelope - and
  // request() and send() return the failure it carries, as stream() and the engines' client do
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mercury-client-'));
  fs.mkdirSync(path.join(folder, 'resources'));
  fs.writeFileSync(path.join(folder, 'resources', 'rest.yaml'), GUARDED_YAML);
  loadConfig(undefined, folder);
  appConfig().set('rest.automation', true);
  const registry = buildRegistry();
  registry.register('client.guard', async () => false);
  const guarded = new EventApiServer(registry).createServer();
  await new Promise<void>((resolve) => guarded.listen(0, '127.0.0.1', resolve));
  const address = guarded.address() as { port: number };
  try {
    const po = new PostOffice(`http://127.0.0.1:${address.port}/api/event`);
    const reply = await po.request('client.echo', { hello: 'world' }, { timeoutMs: 5000 });
    assert.equal(reply.getStatus(), 401);
    assert.equal(reply.body, 'Unauthorized');
    const ack = await po.send('client.echo', { fire: 'forget' }, { timeoutMs: 5000 });
    assert.equal(ack.getStatus(), 401);
    assert.equal(ack.body, 'Unauthorized');
    const streamed: EventEnvelope[] = [];
    for await (const segment of po.stream('client.echo', {}, { timeoutMs: 5000 })) {
      streamed.push(segment);
    }
    assert.deepEqual(streamed.map((s) => [s.getStatus(), s.body]), [[401, 'Unauthorized']]);
  } finally {
    await new Promise<void>((resolve) => guarded.close(() => resolve()));
    loadConfig();
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

// what the Java engine's EventEmitter says for such a target
const NO_CREDENTIAL_IN_TARGET = 'Event-over-HTTP target must not contain a user id or a password - ' +
  'send an access token or an API key in a request header';

test('an endpoint with a user id and a password is refused before the call', async () => {
  // an Event-over-HTTP target holds no user id and no password: a peer that needs authentication
  // takes an access token or an API key in a request header (RFC-0019). The call is refused by a
  // text that names the fault and never the endpoint, and nothing is sent
  let calls = 0;
  const peer = http.createServer((_req, res) => {
    calls += 1;
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.end(Buffer.from(new EventEnvelope().setBody('served').toBytes()));
  });
  await new Promise<void>((resolve) => peer.listen(0, '127.0.0.1', resolve));
  const { port } = peer.address() as { port: number };
  const target = `http://sample-user:sample-word@127.0.0.1:${port}/api/event`;
  const refused = (e: unknown): boolean => {
    assert.ok(e instanceof AppException, String(e));
    assert.equal(e.status, 400);
    assert.equal(e.message, NO_CREDENTIAL_IN_TARGET);
    return true;
  };
  try {
    const po = new PostOffice(target);
    await assert.rejects(po.request('client.echo', {}, { timeoutMs: 2000 }), refused);
    await assert.rejects(po.send('client.echo', {}, { timeoutMs: 2000 }), refused);
    await assert.rejects((async () => {
      for await (const _segment of po.stream('client.echo', {}, { timeoutMs: 2000 })) { /* none */ }
    })(), refused);
    // an endpoint that a call names is read by the same rule
    await assert.rejects(new PostOffice().request('client.echo', {}, { timeoutMs: 2000, endpoint: target }), refused);
    assert.equal(calls, 0);
    const reply = await new PostOffice(`http://127.0.0.1:${port}/api/event`).request('client.echo', {}, { timeoutMs: 2000 });
    assert.equal(reply.body, 'served');
    assert.equal(calls, 1);
  } finally {
    await new Promise<void>((resolve) => peer.close(() => resolve()));
  }
});

test('a reply that is neither an envelope nor a REST error is still thrown', async () => {
  // a peer that answers something else - a proxy's page, JSON that is no error body - is not read
  // as a failure the function sent: the call throws, as it did
  const peer = http.createServer((_req, res) => {
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'notice', message: 'maintenance' }));
  });
  await new Promise<void>((resolve) => peer.listen(0, '127.0.0.1', resolve));
  const address = peer.address() as { port: number };
  try {
    const po = new PostOffice(`http://127.0.0.1:${address.port}/api/event`);
    await assert.rejects(po.request('client.echo', {}, { timeoutMs: 5000 }), (e: unknown) => {
      assert.ok(e instanceof AppException);
      assert.equal(e.status, 503);
      assert.ok(e.message.startsWith('Invalid event-over-http response - '));
      return true;
    });
  } finally {
    await new Promise<void>((resolve) => peer.close(() => resolve()));
  }
});
