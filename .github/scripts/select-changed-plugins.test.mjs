import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./select-changed-plugins.mjs', import.meta.url));
const prefix = 'work/scripts/pi';
const manifest = plugin => `${prefix}/${plugin}/package.json`;
const source = plugin => `${prefix}/${plugin}/extensions/index.js`;
const alpha = [manifest('pi-alpha'), source('pi-alpha')];
const beta = [manifest('pi-beta'), source('pi-beta')];
const image = ['work/scripts/image/package.json', 'work/scripts/image/src/cli.ts', '.github/workflows/image-ci.yml'];

function select(t, before, after, baseOverride) {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-changes-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(cwd, 'gitconfig'),
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
  const git = (args, input) => execFileSync('git', args, { cwd, env, input, encoding: 'utf8' });
  git(['init', '--quiet', '--initial-branch=fixture', '--template=']);
  // 只在临时仓库创建两棵提交树；不使用调用方的索引或工作区。
  const snapshot = files => files.map(path => `M 100644 inline ${path}\ndata 1\nx\n`).join('');
  const commit = (mark, files) => `commit refs/heads/fixture\nmark :${mark}\n` +
    `committer Fixture <fixture@example.invalid> ${mark} +0000\ndata 1\nx\n` +
    `${mark === 2 ? 'from :1\n' : ''}deleteall\n${snapshot(files)}\n`;
  git(['fast-import', '--quiet'], `${commit(1, before)}${commit(2, after)}done\n`);
  const base = baseOverride ?? git(['rev-parse', 'HEAD^']).trim();
  const result = spawnSync(process.execPath, [script, base], { cwd, env, encoding: 'utf8' });
  assert.ifError(result.error);
  return result;
}

function expectPlugins(result, plugins) {
  assert.equal(result.status, 0, result.stderr);
  // GITHUB_OUTPUT 使用单行值，下游还会直接与字符串 '[]' 比较。
  assert.equal(result.stdout, `${JSON.stringify(plugins)}\n`);
}

test('select only the affected plugin for a single plugin change', t => {
  const before = [...alpha, ...beta];
  expectPlugins(select(t, before, [...before, `${prefix}/pi-beta/README.md`]), ['pi-beta']);
});

test('select only changed and newly added plugins', t => {
  const before = [...alpha, ...beta];
  const after = [...before, `${prefix}/pi-beta/README.md`, manifest('pi-new'), source('pi-new')];
  expectPlugins(select(t, before, after), ['pi-beta', 'pi-new']);
});

test('fail when a known plugin loses its manifest but still has tracked files', t => {
  const result = select(t, [...alpha, ...beta], [source('pi-alpha'), ...beta]);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.ok(result.stderr.includes(`Plugin manifest missing: ${manifest('pi-alpha')}`), result.stderr);
});

test('ignore a fully deleted plugin, unrelated directories and changes outside the plugin scope', t => {
  const result = select(t, [...alpha, ...beta, `${prefix}/notes/old.md`],
    [...beta, `${prefix}/notes/new.md`, 'README.md']);
  expectPlugins(result, []);
});

test('Image-only changes leave the plugin matrix empty', t => {
  const before = [...alpha, ...beta];
  expectPlugins(select(t, before, [...before, ...image]), []);
});

test('release retry policy and its CI checks do not trigger unrelated plugin jobs', t => {
  const before = [...alpha, ...beta];
  const after = [...before, '.github/workflows/retry-plugin-release.yml', '.github/scripts/retry-plugin-release.mjs',
    '.github/scripts/retry-plugin-release.test.mjs', '.github/scripts/check-release-inputs.mjs',
    '.github/scripts/check-release-inputs.test.mjs', '.github/scripts/plugin-workflows.test.mjs'];
  expectPlugins(select(t, before, after), []);
  expectPlugins(select(t, before, [...after, `${prefix}/pi-alpha/src/change.ts`]), ['pi-alpha']);
  expectPlugins(select(t, before, [...after, '.github/scripts/new-shared-check.mjs']), ['pi-alpha', 'pi-beta']);
  expectPlugins(select(t, before, after, '0'.repeat(40)), ['pi-alpha', 'pi-beta']);
});

test('moving a package out of the plugin tree and adding Image CI does not select plugins', t => {
  expectPlugins(select(t, [...alpha, ...beta], [...beta, ...image]), []);
});

test('allow deletion of the last plugin', t => {
  expectPlugins(select(t, alpha, []), []);
});

for (const path of ['.github/workflows/test-plugin.yml', '.github/scripts/check-plugin-lock.mjs']) {
  test(`select all remaining plugins when ${path} changes`, t => {
    expectPlugins(select(t, [...alpha, ...beta, manifest('pi-deleted')], [...alpha, ...beta, path]),
      ['pi-alpha', 'pi-beta']);
  });
}

test('CI changes do not mask a missing manifest', t => {
  const result = select(t, alpha, [source('pi-alpha'), '.github/workflows/plugin-ci.yml']);
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes(`Plugin manifest missing: ${manifest('pi-alpha')}`), result.stderr);
});

test('select all HEAD plugins when the base commit is unavailable', t => {
  const current = [...alpha, ...beta, `${prefix}/notes/README.md`];
  expectPlugins(select(t, current, current, '0'.repeat(40)), ['pi-alpha', 'pi-beta']);
});
