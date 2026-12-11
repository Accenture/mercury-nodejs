/**
 * The rule for a URL that the pack writes to a log line or a trace annotation (RFC-0019 in
 * mercury-composable), held by the vector file shared with the Java and Rust engines and the
 * Python pack.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { maskUrl } from '../src/index.js';

const VECTORS_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../test/vectors/mask-url-vectors.json');
const vectors: { format: string; version: string; vectors: { id: string; text: string; written: string }[] } =
  JSON.parse(fs.readFileSync(VECTORS_FILE, 'utf-8'));

test('the vector file is the shared one', () => {
  assert.equal(vectors.format, 'mercury-mask-url-vectors');
  assert.equal(vectors.version, '1');
  assert.equal(vectors.vectors.length, 36);
});

test('a URL is written by the shared rule', () => {
  for (const vector of vectors.vectors) {
    assert.equal(maskUrl(vector.text), vector.written, vector.id);
  }
});

test('no text is returned as it is', () => {
  assert.equal(maskUrl(undefined), undefined);
  assert.equal(maskUrl(null), null);
  assert.equal(maskUrl(''), '');
});

// Put together at run time: a repository credential scanner reports a database URL that is written out
// with a user id and a password, whatever the password is. The shared vector file holds the written-out
// forms.
function url(scheme: string, userInformation: string, rest: string): string {
  return `${scheme}://${userInformation}@${rest}`;
}

test('the rule reads a text and never parses a URL', () => {
  // a text that no URL parser takes is still cut and masked
  assert.equal(maskUrl(url('redis', ':sample-word', 'cache:6379/0?db=1')), 'redis://***@cache:6379/0');
  const text = url('jdbc:postgresql', 'app:sample-word', 'db:5432/orders');
  assert.equal(maskUrl(text), 'jdbc:postgresql://***@db:5432/orders');
});
