/**
 * Application log context tests - the engines' app-log-context twin: default
 * template rendering, the updateContext developer API and feature gating.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { AppConfig, appConfig, loadConfig } from '../src/config.js';
import { AppException } from '../src/exceptions.js';
import {
  enabled,
  LogContextConfig,
  logContextConfig,
  resetLogContextForTest
} from '../src/log-context.js';
import { FunctionRegistry } from '../src/registry.js';
import { EventApiServer } from '../src/server.js';
import { runWithTrace, TraceInfo, updateContext } from '../src/trace.js';

// mirror of the engines' built-in default-log-context.yaml
const DEFAULT_TEMPLATE: Record<string, string> = {
  cid: '$cid', traceId: '$traceId', tracePath: '$tracePath', spanId: '$spanId',
  parentSpanId: '$parentSpanId', service: '$service', timestamp: '$utc'
};

function infoUnderTest(): TraceInfo {
  return {
    route: 'llm.chat',
    traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
    tracePath: 'POST /api/agent/run',
    myCorrelationId: 'biz-7788',
    spanId: '82d8a6ccd03638fe',
    parentSpanId: '00f067aa0ba902b7',
    annotations: {}
  };
}

test('the default template renders the standard trace context', () => {
  const context = new LogContextConfig(DEFAULT_TEMPLATE).render(infoUnderTest());
  assert.equal(context.cid, 'biz-7788');
  assert.equal(context.traceId, '4bf92f3577b34da6a3ce929d0e0e4736');
  assert.equal(context.tracePath, 'POST /api/agent/run');
  assert.equal(context.spanId, '82d8a6ccd03638fe');
  assert.equal(context.parentSpanId, '00f067aa0ba902b7');
  assert.equal(context.service, 'llm.chat');
  assert.ok(typeof context.timestamp === 'string');
  // absent values are omitted, never rendered as "null" - and cid is the
  // BUSINESS correlation-id only
  const bare = new LogContextConfig(DEFAULT_TEMPLATE).render(
    { route: 'llm.chat', traceId: 't-1', cid: 'internal-routing-id', annotations: {} });
  assert.ok(!('cid' in bare));
  assert.ok(!('spanId' in bare));
});

test('custom templates carry tokens and constants, and validate tokens', () => {
  const config = new LogContextConfig({ trace: '$traceId', deployment: 'blue' });
  const context = config.render(infoUnderTest());
  assert.deepEqual(context, {
    trace: '4bf92f3577b34da6a3ce929d0e0e4736', deployment: 'blue'
  });
  assert.throws(() => new LogContextConfig({ x: '$bogus' }),
    /Invalid log context token/);
});

test('updateContext merges custom keys and guards reserved keys', () => {
  const config = new LogContextConfig(DEFAULT_TEMPLATE);
  const info: TraceInfo = { ...infoUnderTest() };
  runWithTrace(info, () => {
    updateContext('tenant', 'acme');
    assert.equal(config.render(info).tenant, 'acme');
    updateContext('tenant', null);
    assert.ok(!('tenant' in config.render(info)));
    assert.throws(() => updateContext('cid', 'nope'), /reserved/);
  });
  // outside a hosted request: a silent no-op, the engines' semantics
  updateContext('tenant', 'ignored');
});

test('the template file is read as every YAML file of the pack', () => {
  // app-log-context.yaml goes through the pack's one reader, YAML 1.2.2: what only YAML 1.1 takes
  // for a boolean or a number is text, a constant that is not text is the text a setting reads, and
  // an entry without a value is dropped, as the engines drop it
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mercury-log-context-'));
  fs.writeFileSync(path.join(dir, 'application.yml'), 'application.name: demo\n');
  fs.writeFileSync(path.join(dir, 'app-log-context.yaml'),
    'context:\n  trace: $traceId\n  word: yes\n  flag: true\n  rate: 1.0\n  zero: 010\n  count: 16_000\n' +
    "  none:\n  quoted: 'on'\n  empty: ''\n");
  loadConfig(path.join(dir, 'application.yml'));
  resetLogContextForTest();
  try {
    assert.deepEqual(logContextConfig().render(infoUnderTest()), {
      trace: '4bf92f3577b34da6a3ce929d0e0e4736', word: 'yes', flag: 'true', rate: '1.0', zero: '10',
      count: '16_000', quoted: 'on', empty: ''
    });
  } finally {
    loadConfig();
    resetLogContextForTest();
  }
});

test('a constant given in code is the text a setting reads', () => {
  const context = new LogContextConfig({ flag: true, count: 3, ratio: 0.5, none: null }).render(infoUnderTest());
  assert.deepEqual(context, { flag: 'true', count: '3', ratio: '0.5' });
});

// the values a switch is read from, and what it is set to: null for one that is refused
const SWITCH_PROBES: Array<[unknown, boolean | null]> = [
  [true, true], ['true', true], ['TRUE', true], ['tRuE', true], [false, false], ['false', false],
  ['False', false], ['yes', null], ['no', null], ['on', null], ['off', null], ['1', null], [1, null],
  [0, null], [' true ', null], ['maybe', null]
];

test('the switch is true or false and on without a value', () => {
  const config = new AppConfig(undefined, []);
  assert.equal(enabled(config), true);
  config.set('app.log.context', '');
  assert.equal(enabled(config), true);
  for (const [value, expected] of SWITCH_PROBES) {
    config.set('app.log.context', value);
    if (expected === null) {
      assert.throws(() => enabled(config), (e: unknown) => e instanceof AppException && e.status === 400 &&
        e.message === 'app.log.context must be true or false', String(value));
    } else {
      assert.equal(enabled(config), expected, String(value));
    }
  }
});

test('a switch that is neither stops the host by name', () => {
  try {
    appConfig().set('app.log.context', 'off');
    assert.throws(() => new EventApiServer(new FunctionRegistry()),
      (e: unknown) => e instanceof AppException && e.message === 'app.log.context must be true or false');
    appConfig().set('app.log.context', 'FALSE');
    assert.deepEqual(new EventApiServer(new FunctionRegistry()).registry.routes(), []);
  } finally {
    appConfig().set('app.log.context', 'true');
  }
});

test('the app.log.context flag disables the feature', () => {
  try {
    appConfig().set('app.log.context', 'false');
    resetLogContextForTest();
    assert.equal(logContextConfig().enabled, false);
  } finally {
    appConfig().set('app.log.context', 'true');
    resetLogContextForTest();
  }
  assert.equal(logContextConfig().enabled, true);
  // and the packaged default-log-context.yaml is what loaded - the engines'
  // resource-file twin, not a code constant
  const rendered = logContextConfig().render(infoUnderTest());
  assert.equal(rendered.service, 'llm.chat');
  assert.equal(rendered.cid, 'biz-7788');
});
