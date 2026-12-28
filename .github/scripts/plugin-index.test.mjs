import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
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

// Node 的通配符零匹配也能退出 0。只固定不可缺失的边界，其余用例由各组自动发现。
const requiredSuites = {
  'pi-notification': ['config-write.test.ts', 'delivery-process.test.ts', 'message-api.test.mjs', 'cli-smoke.integration.ts',
    'host-lifecycle.integration.mjs', 'settings-ui.integration.mjs'],
  'pi-prompt-optimizer': ['config.test.ts', 'host.test.ts'],
  'pi-skill-tools': ['search.test.ts', 'visibility-policy.test.ts', 'host.test.ts', 'feedback.test.ts'],
  'pi-usage-openai': ['warmup.test.ts', 'host.ts'],
};

for (const name of plugins) {
  test(`${name} runs its required test groups in full`, () => {
    const dir = join(packages, name);
    const { scripts } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    if (name === 'pi-notification') {
      assert.equal(scripts.test, 'npm run test:unit && npm run test:integration');
      assert.equal(scripts['test:unit'], 'node --test --test-concurrency=4 "test/*.test.{ts,mjs}"');
      assert.equal(scripts['test:unit:serial'], scripts['test:unit'].replace('concurrency=4', 'concurrency=1'));
      assert.equal(scripts['test:integration'], 'node --test --test-concurrency=2 "test/*.integration.{ts,mjs}"');
    } else {
      assert.match(scripts.test, /^node --test(?: --test-concurrency=[1-9]\d*)? test\/\*\.test\.ts$/);
      assert.ok(readdirSync(join(dir, 'test')).some(file => file.endsWith('.test.ts')), 'No tests discovered');
    }
    if (name === 'pi-usage-openai') {
      assert.equal(scripts['test:host'], 'node test/run-host.ts');
      assert.equal(scripts.typecheck, 'node test/typecheck.ts');
    }
    for (const file of requiredSuites[name] ?? []) {
      const path = join(dir, 'test', file);
      const stat = statSync(path);
      assert.ok(stat.isFile() && stat.size > 0, `Missing test suite: ${path}`);
    }
  });
}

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
