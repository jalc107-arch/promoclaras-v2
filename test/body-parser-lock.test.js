import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = name => JSON.parse(readFileSync(new URL(name, import.meta.url), 'utf8'));

test('body-parser security pin agrees with every resolved lockfile entry', () => {
  const manifest = read('../package.json');
  const lock = read('../package-lock.json');
  assert.equal(manifest.overrides?.['body-parser'], '1.20.9');
  assert.ok(lock.packages, 'expected npm lockfile packages');
  const entries = Object.entries(lock.packages).filter(([path]) =>
    /(^|\/)node_modules\/body-parser$/.test(path));
  assert.ok(entries.length > 0, 'body-parser must be present in lockfile');
  for (const [path, entry] of entries) {
    assert.equal(entry.version, '1.20.9', path);
  }
});
