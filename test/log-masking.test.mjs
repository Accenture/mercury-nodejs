/**
 * The elective log-masking extension (RFC-0019 in mercury-composable): the rules of a
 * log-masking.yaml file applied to a line before the pack's writer writes it. The rules are held by
 * the vector file shared with the Java and Rust engines and the Python pack.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { getLogger, getLogWriter, loadConfig, parseYaml, setLogWriter } from 'mercury-composable';
import { resetLogForTest } from '../dist/src/log.js';
import {
  DEFAULT_LOCATION, install, MaskingError, MaskingRules, maskingWriter, uninstall
} from '../extensions/log-masking/log-masking.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const EXTENSION = join(ROOT, 'extensions', 'log-masking');
const SAMPLE_FILE = join(EXTENSION, 'sample', 'log-masking.yaml');
const vectors = JSON.parse(readFileSync(new URL('./vectors/log-masking-vectors.json', import.meta.url), 'utf-8'));
const sets = Object.fromEntries(vectors.sets.map((entry) => [entry.id, entry]));
const sample = () => MaskingRules.of(sets.sample.file);

/** What is written to stdout while a function runs. */
function captured(run) {
  const chunks = [];
  const original = process.stdout.write;
  process.stdout.write = (chunk) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    run();
  } finally {
    process.stdout.write = original;
  }
  return chunks.join('');
}

// ---- the rules, by the shared vectors ----

test('the vector file is the shared one', () => {
  assert.equal(vectors.format, 'mercury-log-masking-vectors');
  assert.equal(vectors.version, '1');
  const count = (key) => vectors.sets.reduce((sum, entry) => sum + entry[key].length, 0);
  assert.deepEqual([vectors.sets.length, count('texts'), count('messages'), vectors.refused.length], [5, 27, 6, 15]);
});

test('a text is written as the rules leave it', () => {
  for (const entry of vectors.sets) {
    const rules = MaskingRules.of(entry.file);
    for (const item of entry.texts) {
      assert.equal(rules.mask(item.text), item.written, `${entry.id}/${item.id}`);
    }
  }
});

test('a structured message keeps its shape', () => {
  for (const entry of vectors.sets) {
    const rules = MaskingRules.of(entry.file);
    for (const item of entry.messages) {
      const message = structuredClone(item.message);
      assert.deepEqual(rules.maskValues(message), item.written, `${entry.id}/${item.id}`);
      // the message that the application logged is never changed
      assert.deepEqual(message, item.message, `${entry.id}/${item.id}`);
    }
  }
});

test('a rule file that cannot be used is refused by name', () => {
  for (const item of vectors.refused) {
    assert.throws(() => MaskingRules.of(item.file), (e) => {
      assert.ok(e instanceof MaskingError, item.id);
      assert.ok(e.message.includes(item.names), `${item.id}: ${e.message}`);
      assert.ok(e.message.startsWith('log-masking: '), e.message);
      return true;
    });
  }
});

test('the shipped sample holds the rules of the vectors', () => {
  assert.deepEqual(parseYaml(readFileSync(SAMPLE_FILE, 'utf-8')), sets.sample.file);
  const rules = MaskingRules.load(`file:${SAMPLE_FILE}`);
  assert.deepEqual([rules.size, rules.maxLength], [4, 8192]);
});

test('what no rule changes is the same object', () => {
  const rules = sample();
  const message = { type: 'info', items: [1, 'two'], nested: { ok: true } };
  assert.equal(rules.maskValues(message), message);
  assert.equal(rules.maskValues(message.items), message.items);
});

test('a value that is no text, map or list is left as it is', () => {
  const rules = sample();
  const when = new Date(0);
  const written = rules.maskValues({ n: 7, f: 0.5, b: true, none: null, when, list: ['a@example.com'] });
  assert.deepEqual(written, { n: 7, f: 0.5, b: true, none: null, when, list: ['<e-mail>'] });
  assert.equal(written.when, when);
});

test('a message nested too deep is not written unread', () => {
  let deep = 'someone@example.com';
  for (let level = 0; level < 70; level += 1) deep = { next: deep };
  const text = JSON.stringify(sample().maskValues(deep));
  assert.ok(!text.includes('someone@example.com'));
  assert.ok(text.includes('[log-masking: nested deeper than 64 levels]'));
});

test('a surrogate without its pair counts as one character at the cut', () => {
  const rules = MaskingRules.of(sets.cut.file);
  const mark = ' [log-masking: cut at 16 characters]';
  const letters = 'a'.repeat(15);
  // a high surrogate that a letter follows, and a low one that follows nothing: one character each
  assert.equal(rules.mask(`\ud83d${letters}bcd`), `\ud83d${letters}${mark}`);
  assert.equal(rules.mask(`\ude00${letters}bcd`), `\ude00${letters}${mark}`);
  // two pairs, twelve letters and a high surrogate at the end: 17 units and 15 characters, so no cut
  const ends = `\u{1f600}\u{1f600}${'a'.repeat(12)}\ud83d`;
  assert.equal(ends.length, 17);
  assert.equal(rules.mask(ends), ends);
  // a pair is one character: sixteen pairs are within the bound, and a letter more is cut after them
  const pairs = '\u{1f600}'.repeat(16);
  assert.equal(rules.mask(pairs), pairs);
  assert.equal(rules.mask(`${pairs}b`), `${pairs}${mark}`);
});

// ---- the sample rules against texts made to provoke them ----

test('a sample rule reads a provoking text in time', () => {
  const rules = sample();
  const texts = {
    letters: 'a'.repeat(8192),
    'at-signs': 'a@'.repeat(4096),
    'dots-then-at': 'a.'.repeat(4095) + '@a',
    'no-top-level-domain': 'x@' + 'a-'.repeat(4095),
    names: 'password='.repeat(910),
    'open-quote': 'token: "' + 'a'.repeat(8180),
    bearers: 'Bearer '.repeat(1170),
    'digit-groups': '1234 '.repeat(1638),
    'digit-groups-with-dashes': '1234-'.repeat(1638)
  };
  for (const [name, text] of Object.entries(texts)) {
    const started = performance.now();
    rules.mask(text);
    assert.ok(performance.now() - started < 2000, name);
  }
});

// ---- the pack's hook: the writer ----

test("the pack's writer can be wrapped, and the trace record passes through it at any level", () => {
  const seen = [];
  const inner = getLogWriter();
  const before = process.env.LOG_LEVEL;
  process.env.LOG_LEVEL = 'ERROR';
  resetLogForTest();
  setLogWriter((line) => {
    seen.push(line);
  });
  try {
    getLogger('unit.test').info('a line below the level');
    getLogger('unit.test').error('a line', 'with', { n: 1 });
    getLogger('distributed.tracing').info({ trace: { id: 't-1' } });
    assert.deepEqual(seen, [
      { level: 'ERROR', source: 'unit.test', message: 'a line with {"n":1}' },
      { level: 'INFO', source: 'distributed.tracing', message: { trace: { id: 't-1' } } }
    ]);
    // setting no writer puts the pack's own back
    assert.equal(typeof setLogWriter(), 'function');
    assert.equal(getLogWriter(), inner);
  } finally {
    setLogWriter(inner);
    if (before === undefined) delete process.env.LOG_LEVEL; else process.env.LOG_LEVEL = before;
    resetLogForTest();
  }
});

// ---- the filter ----

test('a line and a trace record are masked before the writer formats them', () => {
  const lines = [];
  const writer = maskingWriter(sample(), (line) => lines.push(line));
  const dataset = { trace: { path: 'GET /api/profile/100', service: 'hello.world', status: 200 },
    annotations: { user: 'someone@example.com', attempt: 2 } };
  const plain = { level: 'INFO', source: 'unit.test', message: 'Loaded PUBLIC hello.node, instances=10' };
  writer({ level: 'INFO', source: 'unit.test', message: 'signing in someone@example.com with password=sample-word' });
  writer({ level: 'INFO', source: 'distributed.tracing', message: dataset });
  writer(plain);
  assert.equal(lines[0].message, 'signing in <e-mail> with password=***');
  assert.deepEqual(lines[1].message, { trace: dataset.trace, annotations: { user: '<e-mail>', attempt: 2 } });
  // the application's own map is as it was, and a line that no rule changes is the same object
  assert.equal(dataset.annotations.user, 'someone@example.com');
  assert.equal(lines[2], plain);
});

test('a filter that fails writes a mark and never throws', () => {
  const lines = [];
  const broken = { mask() { throw new Error('a rule failed'); }, maskValues() { throw new Error('a rule failed'); } };
  const writer = maskingWriter(broken, (line) => lines.push(line));
  writer({ level: 'INFO', source: 'unit.test', message: 'signing in someone@example.com' });
  writer({ level: 'INFO', source: 'unit.test', message: { user: 'someone@example.com' } });
  assert.deepEqual(lines.map((line) => line.message),
    ['[log-masking: this line could not be read]', '[log-masking: this line could not be read]']);
});

// ---- install() ----

test('install puts the rules in force and says so', () => {
  const inner = getLogWriter();
  try {
    let rules;
    const out = captured(() => {
      rules = install(`file:${SAMPLE_FILE}`);
      getLogger('unit.test').warn('token=sample-word for someone@example.com');
      getLogger('distributed.tracing').info({ annotations: { user: 'someone@example.com' } });
    });
    assert.equal(rules.size, 4);
    assert.ok(out.includes(`Log masking is in force: 4 rule(s) of file:${SAMPLE_FILE}, max.length 8192`), out);
    assert.ok(out.includes(' - token=***'), out);
    assert.ok(out.includes('{"annotations":{"user":"<e-mail>"}}'), out);
    assert.ok(!out.includes('sample-word') && !out.includes('someone@example.com'), out);
    // a second call replaces the rules: one filter around the pack's writer, not two
    const first = getLogWriter();
    captured(() => install(`file:${SAMPLE_FILE}`));
    assert.notEqual(getLogWriter(), first);
    uninstall();
    assert.equal(getLogWriter(), inner);
  } finally {
    uninstall();
    setLogWriter(inner);
  }
});

test('install reads the rule file of the resources folder', () => {
  const folder = mkdtempSync(join(tmpdir(), 'log-masking-'));
  mkdirSync(join(folder, 'resources'));
  copyFileSync(SAMPLE_FILE, join(folder, 'resources', 'log-masking.yaml'));
  const inner = getLogWriter();
  try {
    loadConfig(undefined, folder);
    assert.equal(DEFAULT_LOCATION, 'classpath:/log-masking.yaml');
    let rules;
    const out = captured(() => {
      rules = install();
    });
    assert.equal(rules.size, 4);
    assert.ok(out.includes('Log masking is in force: 4 rule(s) of classpath:/log-masking.yaml, max.length 8192'), out);
  } finally {
    uninstall();
    setLogWriter(inner);
    loadConfig();
  }
});

test('a rule file that cannot be used stops the start', () => {
  // a filter that quietly filters nothing is worse than none
  const folder = mkdtempSync(join(tmpdir(), 'log-masking-'));
  const cases = [
    ['no-file', undefined, 'the rule file was not found'],
    ['not-yaml', 'masking: [unclosed', 'the rule file is not a YAML document'],
    ['pattern-does-not-compile', "masking:\n  rules:\n    - name: 'open group'\n      pattern: 'id-(\\d+'\n",
      "'masking.rules[0]' (open group) has a pattern that does not compile"],
    ['yaml-1-2-switch', "masking:\n  rules:\n    - name: 'digits'\n      pattern: '\\d+'\n      ignore.case: yes\n",
      "'masking.rules[0].ignore.case' (digits) must be true or false"]
  ];
  const inner = getLogWriter();
  for (const [name, content, reason] of cases) {
    const file = join(folder, `${name}.yaml`);
    if (content !== undefined) writeFileSync(file, content);
    const out = captured(() => {
      assert.throws(() => install(`file:${file}`), (e) => e instanceof MaskingError, name);
    });
    assert.ok(out.includes(`Log masking cannot start - log-masking: file:${file}: ${reason}`), `${name}: ${out}`);
    assert.equal(getLogWriter(), inner, name);
  }
});

// ---- a copy next to the application file ----

const APP = `import { install } from './log-masking.mjs'; // the copy next to this file

install();
const { getLogger } = await import('mercury-composable');
getLogger('app').info('signing in someone@example.com with password=sample-word');
process.exit(0); // before any function registers - the line is the point
`;

test('an application adopts the copy next to its file', () => {
  const folder = mkdtempSync(join(tmpdir(), 'log-masking-app-'));
  mkdirSync(join(folder, 'app', 'resources'), { recursive: true });
  mkdirSync(join(folder, 'app', 'node_modules'));
  mkdirSync(join(folder, 'cwd'));
  symlinkSync(ROOT, join(folder, 'app', 'node_modules', 'mercury-composable'), 'dir');
  writeFileSync(join(folder, 'app', 'app.mjs'), APP);
  copyFileSync(join(EXTENSION, 'log-masking.mjs'), join(folder, 'app', 'log-masking.mjs'));
  copyFileSync(SAMPLE_FILE, join(folder, 'app', 'resources', 'log-masking.yaml'));
  for (const launch of [[], [join(ROOT, 'dist', 'src', 'cli.js')]]) {
    const result = spawnSync(process.execPath, [...launch, join(folder, 'app', 'app.mjs')],
      { cwd: join(folder, 'cwd'), encoding: 'utf-8', timeout: 120000 });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes('Log masking is in force: 4 rule(s) of classpath:/log-masking.yaml, max.length 8192'),
      result.stdout);
    assert.ok(result.stdout.includes(' - signing in <e-mail> with password=***'), result.stdout);
    assert.ok(!result.stdout.includes('sample-word'), result.stdout);
  }
});
