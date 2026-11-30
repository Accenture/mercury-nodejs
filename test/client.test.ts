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
