/**
 * AppConfig tests: resources/ convention, -D overrides, ${ENV:default} substitution, and the shared
 * vectors of how a YAML file, a number, a duration and a switch are read.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AppConfig, durationMs, mainScriptDir, parseDArgs, switchValue, wholeNumber } from '../src/config.js';
import { parseYaml, parseYamlAsText } from '../src/index.js';
import { resetLogForTest } from '../src/log.js';

const VECTORS_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../test/vectors/config-vectors.json');
// the Python twin pins the same digest: change the file in both packs or in neither
const VECTORS_SHA256 = '2b6b7fb3d9f73f1cbce4ac169b954577183d8cd8f1a824e9e2b10723199f161e';
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const vectors: Json = JSON.parse(fs.readFileSync(VECTORS_FILE, 'utf-8'));

function tempFile(name: string, text: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mercury-config-'));
  const file = path.join(dir, name);
  fs.writeFileSync(file, text);
  return file;
}

test('yaml file with dotted access', () => {
  const file = tempFile('application.yml',
    "application:\n  name: 'demo-app'\nrest:\n  server:\n    port: 8086\n");
  const config = new AppConfig(file, []);
  assert.equal(config.get('application.name'), 'demo-app');
  assert.equal(config.get('rest.server.port'), 8086);
});

test('properties format', () => {
  const file = tempFile('application.properties',
    '# comment\nrest.server.port=8087\napplication.name=props-app\n');
  const config = new AppConfig(file, []);
  assert.equal(config.get('rest.server.port'), '8087');
  assert.equal(config.get('application.name'), 'props-app');
});

test('-D argument overrides win (Java/Rust engine syntax)', () => {
  const file = tempFile('application.yml', 'rest:\n  server:\n    port: 8086\n');
  const config = new AppConfig(file, ['-Drest.server.port=9999', '-Dnew.key=live']);
  assert.equal(config.get('rest.server.port'), '9999');
  assert.equal(config.get('new.key'), 'live');
  assert.equal(parseDArgs(['--port', '8080']).size, 0);
});

test('an override value resolves references like a file value', () => {
  // -Dkey='${ENV_VAR}' keeps a credential out of the process list: the reference is resolved in
  // the application with the same ${ENV:default} rule as a file value - an environment variable,
  // a default, another configuration key - and so is a set() value
  const file = tempFile('application.yml', 'peer:\n  port: 8085\n');
  delete process.env.MERCURY_TEST_TOKEN;
  const config = new AppConfig(file, [
    '-Dpeer.url=http://127.0.0.1:${peer.port}/api',
    '-Dwith.default=${NOT_SET_ANYWHERE_EITHER:from-default}',
    '-Dtoken=${MERCURY_TEST_TOKEN}'
  ]);
  assert.equal(config.get('peer.url'), 'http://127.0.0.1:8085/api');
  assert.equal(config.get('with.default'), 'from-default');
  assert.equal(config.get('token'), undefined, 'an unresolved reference is no value, as in a file');
  process.env.MERCURY_TEST_TOKEN = 'env-only';
  try {
    assert.equal(config.get('token'), 'env-only');
    config.set('peer.url', '${MERCURY_TEST_TOKEN}');
    assert.equal(config.get('peer.url'), 'env-only');
  } finally {
    delete process.env.MERCURY_TEST_TOKEN;
  }
});

test('set() is a runtime override (f:setConfig analog)', () => {
  const file = tempFile('application.yml', "some:\n  key: 'original'\n");
  const config = new AppConfig(file, []);
  assert.equal(config.get('some.key'), 'original');
  config.set('some.key', 'changed');
  assert.equal(config.get('some.key'), 'changed');
});

test('${ENV:default} substitution', () => {
  const file = tempFile('application.yml',
    "peer:\n  url: 'http://127.0.0.1:${MERCURY_TEST_PEER_PORT:8085}/api/event'\n" +
    "missing: '${NOT_SET_ANYWHERE}'\n");
  const config = new AppConfig(file, []);
  assert.equal(config.get('peer.url'), 'http://127.0.0.1:8085/api/event');
  process.env.MERCURY_TEST_PEER_PORT = '9090';
  try {
    assert.equal(config.get('peer.url'), 'http://127.0.0.1:9090/api/event');
  } finally {
    delete process.env.MERCURY_TEST_PEER_PORT;
  }
  assert.equal(config.get('missing'), undefined); // unresolved whole-value ref
});

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mercury-resources-'));
}

function withResources(dir: string, yaml: string): string {
  fs.mkdirSync(path.join(dir, 'resources'), { recursive: true });
  const file = path.join(dir, 'resources', 'application.yml');
  fs.writeFileSync(file, yaml);
  return file;
}

test('resources next to the application file', () => {
  const appDir = tempDir();
  const file = withResources(appDir, "application:\n  name: 'demo-app'\nrest:\n  server:\n    port: 8086\n");
  const config = new AppConfig(undefined, [], appDir);
  assert.equal(config.source, file);
  assert.equal(config.resourcesDir, path.join(appDir, 'resources'));
  assert.equal(config.get('application.name'), 'demo-app');
  assert.equal(config.get('rest.server.port'), 8086);
});

test('the working directory is never searched', () => {
  // a decoy in the working directory, nothing next to the application file
  const cwd = tempDir();
  withResources(cwd, "application:\n  name: 'decoy'\n");
  const appDir = tempDir();
  const previous = process.cwd();
  process.chdir(cwd);
  try {
    const config = new AppConfig(undefined, [], appDir);
    assert.equal(config.source, 'none');
    assert.equal(config.get('application.name'), undefined);
    assert.equal(config.resourcesDir, path.join(appDir, 'resources')); // where a companion file would sit
  } finally {
    process.chdir(previous);
  }
});

test('a direct run anchors on the script node ran', () => {
  // the lazy default resolves next to process.argv[1]
  const appDir = tempDir();
  const file = withResources(appDir, "application:\n  name: 'from-script'\n");
  const argv1 = process.argv[1];
  process.argv[1] = path.join(appDir, 'app.mjs');
  try {
    assert.equal(mainScriptDir(), appDir);
    const config = new AppConfig(undefined, []);
    assert.equal(config.source, file);
    assert.equal(config.get('application.name'), 'from-script');
  } finally {
    process.argv[1] = argv1;
  }
});

test('an explicit file keeps its companions beside it', () => {
  const file = tempFile('application.yml', "application:\n  name: 'explicit'\n");
  const config = new AppConfig(file, []);
  assert.equal(config.source, file);
  assert.equal(config.resourcesDir, path.dirname(file));
});

/** An application file that reports its configuration and stops before any function registers. */
function appInADecoyCwd(): { app: string; cwd: string; out: string; expected: string; root: string } {
  const root = tempDir();
  const appDir = path.join(root, 'app');
  const expected = withResources(appDir, "application:\n  name: 'from-app'\n");
  const configModule = new URL('../src/config.js', import.meta.url).href;
  const app = path.join(appDir, 'app.mjs');
  fs.writeFileSync(app, [
    "import { writeFileSync } from 'node:fs';",
    `import { appConfig } from ${JSON.stringify(configModule)};`,
    "writeFileSync(process.env.MERCURY_TEST_OUT, appConfig().get('application.name') + ' ' + appConfig().source);",
    'process.exit(0); // before any function registers - the configuration is the point',
    ''
  ].join('\n'));
  const cwd = path.join(root, 'cwd');
  withResources(cwd, "application:\n  name: 'decoy'\n");
  return { app, cwd, out: path.join(root, 'out.txt'), expected, root };
}

function runFrom(cwd: string, out: string, args: string[]): string {
  const result = spawnSync(process.execPath, args,
    { cwd, env: { ...process.env, MERCURY_TEST_OUT: out }, encoding: 'utf-8', timeout: 120000 });
  assert.equal(result.status, 0, result.stderr);
  return fs.readFileSync(out, 'utf-8');
}

test('node app.mjs resolves next to the script', () => {
  // `node app.mjs` from a decoy working directory finds the resources folder next to app.mjs
  const { app, cwd, out, expected } = appInADecoyCwd();
  assert.equal(runFrom(cwd, out, [app]), `from-app ${expected}`);
});

test('mercury-serve resolves next to the application file', () => {
  // the CLI, run from a decoy working directory, loads the resources folder next to the app
  const { app, cwd, out, expected, root } = appInADecoyCwd();
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  assert.equal(runFrom(cwd, out, [cli, app]), `from-app ${expected}`);
  // --config names another file
  const other = path.join(root, 'other.yml');
  fs.writeFileSync(other, "application:\n  name: 'other'\n");
  assert.equal(runFrom(cwd, out, [cli, app, '--config', other]), `other ${other}`);
});

test('the application folder is known', () => {
  const appDir = tempDir();
  withResources(appDir, "application:\n  name: 'demo-app'\n");
  assert.equal(new AppConfig(undefined, [], appDir).appDir, appDir);
  // an explicit file keeps the application folder it was given - the static content folder
  // resolves under it, the companions beside the file
  const other = tempFile('other.yml', "application:\n  name: 'other'\n");
  const config = new AppConfig(other, [], appDir);
  assert.equal(config.appDir, appDir);
  assert.equal(config.resourcesDir, path.dirname(other));
});

// ---- the shared vectors: one file, read the same way by both packs ----

/** The configuration of an application.yml with this text, under these -D overrides. */
function loaded(text: string, overrides: Record<string, string> = {}): AppConfig {
  return new AppConfig(tempFile('application.yml', text), Object.entries(overrides).map(([key, value]) => `-D${key}=${value}`));
}

/** The kind of a value `get` returns, in the vectors' words. */
function kindOf(value: unknown): string {
  if (value === null || value === undefined) {
    return 'null';
  }
  if (typeof value === 'boolean') {
    return 'boolean';
  }
  if (typeof value === 'bigint' || typeof value === 'number') {
    return 'number';
  }
  return typeof value === 'string' ? 'text' : 'other';
}

/** A kind of the vectors as this pack tells it: an integer and a float are one kind of number here. */
const kindHere = (kind: string): string => (kind === 'integer' || kind === 'float' ? 'number' : kind);

test('the vector file is the one the python twin runs', () => {
  const digest = createHash('sha256').update(fs.readFileSync(VECTORS_FILE)).digest('hex');
  assert.equal(digest, VECTORS_SHA256, "update both packs' pins when the shared file changes");
  assert.equal(vectors.version, 2);
});

test('vectors: scalar cases', () => {
  // what a setting's reader receives for every scalar of the list: the kind of value from get, the
  // text from getProperty - or a file that does not load. The expected values are those of YAML
  // 1.2.2's core schema, from a reference written from the specification
  for (const c of vectors.scalar_cases) {
    const text = `k: ${c.yaml}\n`;
    if (c.kind === 'error') {
      assert.throws(() => loaded(text), Error, c.yaml);
      continue;
    }
    const config = loaded(text);
    assert.equal(kindOf(config.get('k')), kindHere(c.kind), c.yaml);
    assert.equal(config.getProperty('k') ?? null, c.text, c.yaml);
  }
});

test('vectors: an integer is whole and exact, a float keeps its point', () => {
  for (const c of vectors.scalar_cases) {
    if (c.kind !== 'integer' && c.kind !== 'float') {
      continue;
    }
    const value = loaded(`k: ${c.yaml}\n`).get('k');
    if (c.kind === 'integer') {
      // exact: a number up to the largest whole one this pack holds, a BigInt beyond it
      assert.equal(String(value), c.text, c.yaml);
      assert.equal(typeof value === 'bigint' || Number.isSafeInteger(value), true, c.yaml);
    } else {
      assert.equal(typeof value, 'number', c.yaml);
    }
  }
});

test('vectors: key cases', () => {
  for (const c of vectors.key_cases) {
    const config = loaded(c.yaml);
    for (const [key, expected] of Object.entries(c.expect)) {
      assert.equal(config.getProperty(key) ?? null, expected, `${c.name}: ${key}`);
    }
    assert.equal(config.exists(''), false, c.name);
  }
});

test('vectors: reference cases', () => {
  for (const c of vectors.reference_cases) {
    const before: Record<string, string | undefined> = {};
    const names = [...(c.unset ?? []), ...Object.keys(c.env ?? {})] as string[];
    for (const name of names) {
      before[name] = process.env[name];
      delete process.env[name];
    }
    Object.assign(process.env, c.env ?? {});
    try {
      const config = loaded(c.file, c.overrides);
      const defaults: Record<string, string> = c.defaults ?? {};
      for (const [key, expected] of Object.entries(c.expect)) {
        assert.equal(config.getProperty(key, defaults[key]) ?? null, expected, `${c.name}: ${key}`);
        if (key in defaults) {
          // a key read with a default gives the same from get: the cases with one hold text
          assert.equal(config.get(key, defaults[key]), expected, `${c.name}: ${key}`);
        }
      }
      for (const [key, kind] of Object.entries(c.kinds ?? {})) {
        assert.equal(kindOf(config.get(key)), kindHere(kind as string), `${c.name}: ${key}`);
      }
    } finally {
      for (const name of names) {
        if (before[name] === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = before[name];
        }
      }
    }
  }
});

test('vectors: default cases', () => {
  // a key written without a value is a key that is not there: the default, as in the engine
  for (const c of vectors.default_cases) {
    const config = loaded(c.file, c.overrides);
    for (const [key, expected] of Object.entries(c.expect)) {
      assert.equal(config.getProperty(key, c.defaults[key]), expected, `${c.name}: ${key}`);
      assert.equal(config.get(key, c.defaults[key]), expected, `${c.name}: ${key}`);
    }
  }
});

test('the spellings of YAML 1.1 are text and a leading zero is no octal', () => {
  // the file is read by YAML 1.2.2: what only YAML 1.1 takes for a boolean or a number is text, 010
  // is ten, 0o10 is eight, and << is a key like any other
  const config = loaded('a: yes\nb: 16_000\nc: 1:30\nd: 0b101\ne: 2026-11-30\nf: 010\ng: 0o10\n' +
    'h: =\ni: On\nj: 0x1F\nk: 1e3\n<<:\n  x: 1\n');
  assert.deepEqual(Object.fromEntries([...'abcdehi'].map((key) => [key, config.get(key)])), {
    a: 'yes', b: '16_000', c: '1:30', d: '0b101', e: '2026-11-30', h: '=', i: 'On'
  });
  assert.deepEqual([...'fgj'].map((key) => config.get(key)), [10, 8, 31]);
  assert.equal(config.getProperty('k'), '1000.0');
  assert.equal(config.get('<<.x'), 1);
});

test('a companion file is read by the same reader', () => {
  // parseYaml reads any YAML text of the pack - a companion file of an extension too - and
  // parseYamlAsText gives the text a setting reads of every value that is not text
  const text = 'a: 010\nb: 1.0\nc: yes\nd: ~\ne: [true, 2.50, 0o17]\nf:\n  g: 1e3\n';
  assert.deepEqual(parseYaml(text), { a: 10, b: 1, c: 'yes', d: null, e: [true, 2.5, 15], f: { g: 1000 } });
  assert.deepEqual(parseYamlAsText(text),
    { a: '10', b: '1.0', c: 'yes', d: null, e: ['true', '2.5', '15'], f: { g: '1000.0' } });
  assert.equal(parseYaml(''), null);
  assert.equal(parseYamlAsText(''), null);
  assert.throws(() => parseYaml('a: !!binary aGVsbG8=\n'), Error);
});

test('a tag outside the core schema does not load', () => {
  // the core schema's tags and no other: a scalar under one is valid when its content is one of
  // the tag's forms, and under ! it is text
  const config = loaded("a: !!float 1\nb: !!int '0x1F'\nc: !!str 010\nd: ! 010\ne: !!null ~\n");
  assert.deepEqual([...'abcde'].map((key) => config.getProperty(key) ?? null), ['1.0', '31', '010', '010', null]);
  for (const text of ['a: !!binary aGVsbG8=\n', 'a: !!timestamp 2026-11-30\n', 'a: !!set {a, b}\n',
    'a: !!int 1_0\n', 'a: !!bool yes\n', 'a: !custom x\n']) {
    assert.throws(() => loaded(text), Error, text);
  }
});

test('a value its references leave empty reads as its default', () => {
  // '${NAME:}' is the idiom for an optional setting: unset, the key reads as its default, as in
  // the Java engine; an empty text written as one stays an empty text
  delete process.env.MERCURY_TEST_EFFORT;
  const config = loaded("llm.effort: '${MERCURY_TEST_EFFORT:}'\nliteral: ''\n");
  assert.equal(config.get('llm.effort'), undefined);
  assert.equal(config.get('llm.effort', 'medium'), 'medium');
  assert.equal(config.getProperty('llm.effort', 'medium'), 'medium');
  assert.equal(config.getProperty('literal', 'dflt'), '');
  // where a text is resolved, not a key read, nothing changes: an empty text stays one
  assert.equal(config.resolveProperty('${MERCURY_TEST_EFFORT:}'), '');
  process.env.MERCURY_TEST_EFFORT = 'high';
  try {
    assert.equal(config.get('llm.effort', 'medium'), 'high');
  } finally {
    delete process.env.MERCURY_TEST_EFFORT;
  }
});

test('an override set to null clears the key', () => {
  // set(key, null) leaves the key without a value - its default - and never uncovers the value the
  // file holds; a later set gives it one again
  const config = loaded('a: text\nuses: ${a:fallback}\n');
  assert.equal(config.get('a', 'dflt'), 'text');
  for (const cleared of [null, undefined]) {
    config.set('a', cleared);
    assert.equal(config.get('a', 'dflt'), 'dflt');
    assert.equal(config.get('a'), undefined);
    assert.equal(config.getProperty('a', 'dflt'), 'dflt');
    assert.equal(config.get('uses'), 'fallback');
    assert.equal(config.exists('a'), true);
  }
  config.set('a', 'again');
  assert.equal(config.get('a', 'dflt'), 'again');
});

test('vectors: number, duration and switch cases', () => {
  for (const c of vectors.whole_number_cases) {
    assert.equal(wholeNumber(c.value) ?? null, c.number, JSON.stringify(c));
  }
  for (const c of vectors.duration_cases) {
    assert.equal(durationMs(c.value) ?? null, c.ms, JSON.stringify(c));
  }
  for (const c of vectors.switch_cases) {
    assert.equal(switchValue(c.value, c.default) ?? null, c.switch, JSON.stringify(c));
  }
});

test('a reference sees a -D argument and a set override', () => {
  // ${flag:false} with -Dflag=true is true, as in the Java engine, where a reference reads the
  // system property before the file; set is the same override, made at run time
  const text = 'flag: false\nuses: ${flag:false}\nother: ${late:none}\n';
  assert.equal(loaded(text).get('uses'), false);
  const config = loaded(text, { flag: 'true' });
  assert.equal(config.get('uses'), 'true');
  assert.equal(config.get('other'), 'none');
  config.set('late', 'set');
  assert.equal(config.get('other'), 'set');
  config.set('flag', false);
  assert.equal(config.get('uses'), false);
});

test('a reference loop is logged and has no value', (t) => {
  const config = loaded('a: ${b:1}\nb: ${a:2}\nc: ${c}\n');
  const lines: string[] = [];
  resetLogForTest();
  t.mock.method(process.stdout, 'write', (chunk: string | Uint8Array) => {
    lines.push(String(chunk));
    return true;
  });
  try {
    assert.equal(config.get('a'), '2');
    assert.equal(config.get('c', 'default'), 'default');
  } finally {
    t.mock.restoreAll();
  }
  const warnings = lines.filter((line) => line.includes('mercury.config')).map((line) => line.trim().split(' - ')[1]);
  assert.deepEqual(warnings, ["Config loop for 'a' detected", "Config loop for 'c' detected"]);
});

test('resolveProperty is the text a value reads as', () => {
  const config = loaded('flag: true\nrate: 1.0\n');
  assert.equal(config.resolveText('${flag}'), true);
  assert.equal(config.resolveProperty('${flag}'), 'true');
  assert.equal(config.resolveText('${rate}'), 1);
  assert.equal(config.resolveProperty('${rate}'), '1.0');
  assert.equal(config.resolveProperty('is ${flag} at ${rate}'), 'is true at 1.0');
  assert.equal(config.resolveProperty('${NOT_SET_ANYWHERE}'), undefined);
  assert.equal(config.resolveProperty('plain'), 'plain');
});
