import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./check-plugin-lock.mjs', import.meta.url));
const metadata = { name: 'pi-fixture', version: '1.2.0' };

function check(t, manifest, lock) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-fixture-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = { 'package.json': JSON.stringify(manifest) };
  if (lock !== undefined) files['package-lock.json'] = JSON.stringify(lock);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);

  const result = spawnSync(process.execPath, [script, dir], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.deepEqual(readdirSync(dir).sort(), Object.keys(files).sort());
  for (const [name, text] of Object.entries(files)) assert.equal(readFileSync(join(dir, name), 'utf8'), text);
  if (result.status !== 0) assert.ok(result.stderr.includes(dir), result.stderr);
  return result;
}

test('matching manifest and lockfile pass', t => {
  const result = check(t, metadata, { ...metadata, packages: { '': metadata } });
  assert.equal(result.status, 0, result.stderr);
});

for (const root of [false, true]) {
  for (const [field, stale] of [['name', 'pi-old'], ['version', '1.1.0']]) {
    const location = `package-lock.json${root ? '.packages[""]' : ''}.${field}`;
    test(`reject stale ${location}`, t => {
      const lock = { ...metadata, packages: { '': { ...metadata } } };
      (root ? lock.packages[''] : lock)[field] = stale;
      const result = check(t, metadata, lock);
      assert.equal(result.status, 1);
      assert.ok(result.stderr.includes(`${location}: got "${stale}"; expected "${metadata[field]}"`), result.stderr);
    });
  }
}

test('a lockfile without the root package fails', t => {
  const result = check(t, metadata, metadata);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /packages\[""\]\.name: got undefined; expected "pi-fixture"/);
});

test('host peers alone need no lockfile', t => {
  const result = check(t, { ...metadata, peerDependencies: { 'pi-host': '*' } });
  assert.equal(result.status, 0, result.stderr);
});

for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
  test(`${field} require a lockfile`, t => {
    const result = check(t, { ...metadata, [field]: { 'local-dep': '1.0.0' } });
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(`package-lock.json: missing; expected a lockfile for ${field}`), result.stderr);
  });
}
