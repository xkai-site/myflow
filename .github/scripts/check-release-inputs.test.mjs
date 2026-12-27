import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./check-release-inputs.mjs', import.meta.url));
const plugin = 'pi-skill-tools';
const directory = `work/scripts/pi/${plugin}`;

function repository(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'release-inputs-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const options = { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(cwd, 'gitconfig'), GIT_AUTHOR_NAME: 'Fixture', GIT_COMMITTER_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' } };
  const git = (...args) => execFileSync('git', args, options).trim();
  git('init', '--quiet', '--initial-branch=main', '--template=');
  git('remote', 'add', 'origin', '.');
  function commit(...paths) {
    for (const path of paths) {
      mkdirSync(join(cwd, dirname(path)), { recursive: true });
      writeFileSync(join(cwd, path), path);
    }
    git('add', '--', ...paths);
    git('commit', '--quiet', '-m', 'fixture');
    return git('rev-parse', 'HEAD');
  }
  const source = commit(`${directory}/package.json`);
  function check(sha = source) {
    return spawnSync(process.execPath, [script, plugin, sha], options);
  }
  return { git, commit, check };
}

test('retry the original commit after changes outside the package and its release checks', t => {
  const { commit, check } = repository(t);
  assert.equal(check().status, 0);
  const latest = commit('wiki/guide.md', 'README.md', '.agents/skills/myflow-plugin-ci/SKILL.md',
    'work/scripts/pi/pi-notification/src/index.ts', '.github/workflows/plugin-ci.yml',
    '.github/workflows/retry-plugin-release.yml', '.github/scripts/retry-plugin-release.mjs',
    '.github/scripts/plugin-workflows.test.mjs');
  const result = check();
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(latest));
});

test('an identical tree on an unrelated branch and a missing source are not sufficient', t => {
  const { git, check } = repository(t);
  const unrelated = git('commit-tree', 'HEAD^{tree}', '-m', 'different root');
  assert.equal(check(unrelated).status, 1);
  assert.notEqual(check('0'.repeat(40)).status, 0);
});

for (const path of [
  `${directory}/README.md`, `${directory}/src/index.ts`, '.github/workflows/release-plugin.yml',
  '.github/workflows/test-plugin.yml', '.github/scripts/pi-host/package-lock.json',
  '.github/scripts/plugin-index.test.mjs', '.github/scripts/check-plugin-lock.mjs',
  '.github/scripts/check-plugin-changelog.mjs', '.github/scripts/check-plugin-load.mjs',
  '.github/scripts/typecheck-plugin.mjs',
]) {
  test(`do not retry after changing ${path}`, t => {
    const { commit, check } = repository(t);
    commit(path);
    const result = check();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Do not retry/);
  });
}
