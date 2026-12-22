import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./check-plugin-lock.mjs', import.meta.url));
const metadata = { name: 'pi-fixture', version: '1.2.0' };
const manifest = { ...metadata, pi: { extensions: ['./extensions/index.js'] } };
const entrySource = 'export default function () {}\n';

function check(t, manifest, lock, { extraEntries = {}, linkedDir } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-fixture-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = {
    'package.json': JSON.stringify(manifest),
    'extensions/index.js': entrySource,
    ...extraEntries,
  };
  if (lock !== undefined) files['package-lock.json'] = JSON.stringify(lock);
  for (const [name, text] of Object.entries(files)) {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  if (linkedDir) symlinkSync(linkedDir, join(dir, 'link'), 'junction');
  const expectedNames = new Set(Object.keys(files).map(name => name.split('/')[0]));
  if (linkedDir) expectedNames.add('link');

  const result = spawnSync(process.execPath, [script, dir], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.deepEqual(readdirSync(dir).sort(), [...expectedNames].sort());
  for (const [name, text] of Object.entries(files)) assert.equal(readFileSync(join(dir, name), 'utf8'), text);
  if (result.status !== 0) assert.ok(result.stderr.includes(dir), result.stderr);
  return result;
}

test('matching manifest and lockfile pass', t => {
  const result = check(t, manifest, { ...metadata, packages: { '': metadata } });
  assert.equal(result.status, 0, result.stderr);
});

for (const root of [false, true]) {
  for (const [field, stale] of [['name', 'pi-old'], ['version', '1.1.0']]) {
    const location = `package-lock.json${root ? '.packages[""]' : ''}.${field}`;
    test(`reject stale ${location}`, t => {
      const lock = { ...metadata, packages: { '': { ...metadata } } };
      (root ? lock.packages[''] : lock)[field] = stale;
      const result = check(t, manifest, lock);
      assert.equal(result.status, 1);
      assert.ok(result.stderr.includes(`${location}: got "${stale}"; expected "${metadata[field]}"`), result.stderr);
    });
  }
}

test('a lockfile without the root package fails', t => {
  const result = check(t, manifest, metadata);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /packages\[""\]\.name: got undefined; expected "pi-fixture"/);
});

test('host peers alone need no lockfile', t => {
  const result = check(t, { ...manifest, peerDependencies: { 'pi-host': '*' } });
  assert.equal(result.status, 0, result.stderr);
});

for (const [field, value] of [['name', undefined], ['name', '  '], ['version', 1]]) {
  test(`reject invalid ${field}=${JSON.stringify(value)} even without a lockfile`, t => {
    const result = check(t, { ...manifest, [field]: value });
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(`package.json.${field}:`), result.stderr);
  });
}

for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
  test(`${field} require a lockfile`, t => {
    const result = check(t, { ...manifest, [field]: { 'local-dep': '1.0.0' } });
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(`package-lock.json: missing; expected a lockfile for ${field}`), result.stderr);
  });
}

for (const pi of [undefined, null, {}, { extensions: 'extensions/index.js' }, { extensions: [] }]) {
  test(`reject invalid pi.extensions in pi=${JSON.stringify(pi)}`, t => {
    const result = check(t, { ...metadata, pi });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /package\.json\.pi\.extensions: expected a non-empty array/);
  });
}

for (const entry of [
  null, 17, '', '  ', '/entry.js', 'C:/entry.js', 'C:entry.js', '\\entry.js', '..\\entry.js',
  '../entry.js', './extensions/../../entry.js', './extensions/*.js', '!extensions/index.js', 'extensions/index.js\0',
]) {
  test(`reject invalid entry ${JSON.stringify(entry)}`, t => {
    const result = check(t, { ...metadata, pi: { extensions: [entry] } });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /package\.json\.pi\.extensions\[0\].*expected a package-relative file path/);
  });
}

for (const [entry, error] of [
  ['./extensions/missing.js', /cannot resolve entry/],
  ['./extensions', /expected an existing file/],
  ['extensions/index.js', /duplicate extension entry/],
]) {
  test(`reject bad second entry ${entry}`, t => {
    const result = check(t, { ...metadata, pi: { extensions: ['./extensions/index.js', entry] } });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /package\.json\.pi\.extensions\[1\]/);
    assert.match(result.stderr, error);
  });
}

test('reject an entry reached through a link outside the package', t => {
  const outside = mkdtempSync(join(tmpdir(), 'pi-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'index.js'), entrySource);
  const result = check(t, { ...metadata, pi: { extensions: ['./link/index.js'] } }, undefined,
    { linkedDir: outside });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /package\.json\.pi\.extensions\[0\].*entry resolves outside the package/);
});

test('accept multiple distinct entries in the package', t => {
  const result = check(t, { ...metadata, pi: { extensions: ['./extensions/index.js', 'other/main.mjs'] } },
    undefined, { extraEntries: { 'other/main.mjs': entrySource } });
  assert.equal(result.status, 0, result.stderr);
});
