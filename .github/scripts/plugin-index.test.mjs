import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const packages = join(root, 'work/scripts/pi');
const plugins = readdirSync(packages, { withFileTypes: true })
  .filter(dir => dir.isDirectory() && existsSync(join(packages, dir.name, 'package.json')))
  .map(dir => dir.name).sort();

test('plugin directory names identify the packages and their distribution repositories', () => {
  for (const name of plugins) {
    const manifest = JSON.parse(readFileSync(join(packages, name, 'package.json'), 'utf8'));
    assert.match(name, /^pi-([a-z0-9]+-)*[a-z0-9]+$/);
    assert.equal(manifest.name, name);
    assert.ok(existsSync(join(packages, name, 'README.md')), `Missing ${name}/README.md`);
  }
});

test('README links list every current plugin exactly once', () => {
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  const links = [...readme.matchAll(/\[([^\]]+)\]\(work\/scripts\/pi\/([^/]+)\/README\.md\)/g)];
  assert.deepEqual(links.map(([, label, dir]) => {
    assert.equal(label, dir);
    return dir;
  }).sort(), plugins);
});

function pluginOptions(workflow) {
  const lines = readFileSync(join(root, '.github/workflows', workflow), 'utf8')
    .split(/\r?\n/).map(line => line.replace(/\s+#.*$/, '').trimEnd()).filter(Boolean);
  const options = lines.findIndex(line => line.trim() === 'options:');
  assert.notEqual(options, -1, `Missing plugin options in ${workflow}`);
  const names = [];
  for (const line of lines.slice(options + 1)) {
    if (line.search(/\S/) <= lines[options].search(/\S/)) break;
    assert.match(line, /^ +- \S+$/, 'Expected a list of plugin names under options');
    names.push(line.trim().slice(2));
  }
  return names.sort();
}

test('the release selector lists exactly the current packages', () => {
  assert.deepEqual(pluginOptions('release-plugin.yml'), plugins);
});

test('macOS compatibility offers all plugins together or individually', () => {
  assert.deepEqual(pluginOptions('plugin-macos-compatibility.yml'), ['all', ...plugins]);
});
