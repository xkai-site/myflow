import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'yaml';

function workflow(name) {
  return parse(readFileSync(new URL(`../workflows/${name}.yml`, import.meta.url), 'utf8'));
}

const regular = ['windows-2025', 'ubuntu-24.04'];
const macOS = ['macos-15'];
const pluginRun = { directory: 'work/scripts/pi/${{ inputs.plugin }}', shell: 'bash' };

function requireFailurePropagation(target) {
  assert.equal(target['continue-on-error'] ?? false, false, 'continue-on-error would mask failures');
}

// 只接受直接执行的命令和已知 shell，不尝试解释任意脚本或 Actions 表达式。
// 特别是 usage 在 Linux 上额外跑的 npm test 不能替代所有组合的无条件步骤。
function requireRun(source, jobName, command, { directory, shell, condition } = {}) {
  const job = source.jobs[jobName];
  assert.equal(job.if, undefined, `${jobName} must run for every matrix entry`);
  requireFailurePropagation(job);
  const step = job.steps.find(step => step.if === condition && step.run && (
    typeof command === 'string' ? step.run.trim() === command : command.test(step.run)
  ));
  assert.ok(step, `Missing required ${command} (${condition ?? 'unconditional'})`);
  requireFailurePropagation(step);
  const defaults = { ...source.defaults?.run, ...job.defaults?.run };
  assert.equal(step.shell ?? defaults.shell, shell);
  assert.equal(step['working-directory'] ?? defaults['working-directory'], directory);
  return step;
}

function requireTestScript(directory, script = 'test') {
  const manifest = new URL(`../../${directory}/package.json`, import.meta.url);
  const { scripts } = JSON.parse(readFileSync(manifest, 'utf8'));
  assert.ok(scripts?.[script]?.trim(), `Missing ${script} script in ${directory}`);
}

for (const [name, expected, selector, condition] of [
  ['plugin-ci', regular, 'changes', "needs.changes.outputs.plugins != '[]'"],
  ['plugin-macos-compatibility', macOS, 'select'],
  ['release-plugin', [...regular, ...macOS], undefined, "github.ref == 'refs/heads/main'"],
]) {
  test(`${name} sends every selected plugin to the expected platforms and checks`, () => {
    const { jobs } = workflow(name);
    const job = jobs.test;
    assert.equal(job.uses, './.github/workflows/test-plugin.yml');
    assert.equal(job.needs, selector);
    assert.equal(job.if, condition);
    requireFailurePropagation(job);
    if (selector) {
      const selection = jobs[selector];
      const step = selection.steps.find(step => step.id === 'select');
      assert.equal(selection.if, undefined);
      assert.ok(step?.run?.trim(), 'Missing plugin selection');
      assert.equal(step.if, undefined);
      requireFailurePropagation(selection);
      requireFailurePropagation(step);
      assert.equal(selection.outputs.plugins, '${{ steps.select.outputs.plugins }}');
      assert.deepEqual(job.strategy.matrix, { plugin: `\${{ fromJSON(needs.${selector}.outputs.plugins) }}` });
      assert.equal(job.with.plugin, '${{ matrix.plugin }}');
    } else {
      assert.equal(job.strategy, undefined);
      assert.equal(job.with.plugin, '${{ inputs.plugin }}');
    }
    assert.deepEqual(JSON.parse(job.with.platforms).sort(), expected.toSorted());
    assert.equal(job.with.release ?? false, name === 'release-plugin');
  });
}

test('Plugin CI requires the workflow checks even when no plugins change', () => {
  requireRun(workflow('plugin-ci'), 'changes', 'node --test .github/scripts/*.test.mjs');
});

test('Plugin CI passes the event base to the selector and publishes its result', () => {
  const source = workflow('plugin-ci');
  // 浅检出可能找不到基线，让选择器回退到全选。
  const checkout = source.jobs.changes.steps.find(step => step.uses?.startsWith('actions/checkout@'));
  assert.equal(checkout?.with?.['fetch-depth'], 0);

  // 显式 bash 的 -e 会在赋值命令失败时退出，不能把选择失败当成空矩阵。
  const step = requireRun(source, 'changes', [
    'matrix=$(node .github/scripts/select-changed-plugins.mjs "$BASE")',
    'echo "plugins=$matrix" | tee -a "$GITHUB_OUTPUT"',
  ].join('\n'), { shell: 'bash' });
  assert.equal(step.id, 'select');
  assert.equal(step.env?.BASE, '${{ github.event.pull_request.base.sha || github.event.before }}');
});

test('the shared workflow runs npm test for every plugin and platform', () => {
  const source = workflow('test-plugin');
  const job = source.jobs.test;
  assert.deepEqual(job.strategy.matrix, { os: '${{ fromJSON(inputs.platforms) }}' });
  assert.equal(job['runs-on'], '${{ matrix.os }}');
  requireRun(source, 'test', 'npm test', pluginRun);
  // plugin-index.test.mjs 独立核对发布选项和仓库中的所有插件清单。
  for (const name of workflow('release-plugin').on.workflow_dispatch.inputs.plugin.options) {
    requireTestScript(`work/scripts/pi/${name}`);
  }
});

const usage = "inputs.plugin == 'pi-usage-openai'";

test('usage host tests must also propagate failures', () => {
  const source = workflow('test-plugin');
  requireTestScript('work/scripts/pi/pi-usage-openai', 'test:host');
  requireRun(source, 'test', 'npm run test:host', { ...pluginRun, condition: usage });
});

test('the shared workflow requires the appropriate typecheck for every plugin', () => {
  const source = workflow('test-plugin');
  requireRun(source, 'test', 'node ../../../../.github/scripts/typecheck-plugin.mjs .', {
    ...pluginRun, condition: "inputs.plugin != 'pi-usage-openai'",
  });
  requireRun(source, 'test', 'npm run typecheck', { ...pluginRun, condition: usage });
});

test('the shared workflow requires loading the standalone package with only production dependencies', () => {
  const source = workflow('test-plugin');
  const load = /^node (?:\.\.\/){4}\.github\/scripts\/check-plugin-load\.mjs "\$package_arg"$/m;
  const step = requireRun(source, 'test', load, pluginRun);
  assert.equal(step.env?.PLUGIN, '${{ inputs.plugin }}');

  // 只约束加载前在独立包目录执行的安装命令，不锁定整个打包脚本或 npm 的其他参数顺序。
  const preparation = step.run.slice(0, step.run.search(load));
  const install = preparation.match(/^[ \t]*\(cd "\$package" && npm ci ([^()#;&|\n]+)\)$/m);
  const options = install?.[1].trim().split(/\s+/);
  assert.ok(options?.includes('--omit=dev'), 'Install standalone production dependencies before loading the package');
  assert.ok(!options.includes('--include=dev'), 'Do not include dev dependencies in the standalone package');
});

test('Usage on Linux must also run tests on its minimum Node.js version', () => {
  const source = workflow('test-plugin');
  const condition = `${usage} && runner.os == 'Linux'`;
  const regularTest = requireRun(source, 'test', 'npm test', pluginRun);
  const minimumTest = requireRun(source, 'test', 'npm test', { ...pluginRun, condition });
  const { steps } = source.jobs.test;
  const setup = steps.slice(steps.indexOf(regularTest) + 1, steps.indexOf(minimumTest))
    .findLast(step => step.uses?.startsWith('actions/setup-node@'));
  assert.ok(setup, 'Set up minimum Node.js after the regular test and before the minimum-version test');
  assert.equal(setup.if, condition);
  requireFailurePropagation(setup);

  const manifest = new URL('../../work/scripts/pi/pi-usage-openai/package.json', import.meta.url);
  const { engines } = JSON.parse(readFileSync(manifest, 'utf8'));
  const minimumVersion = engines?.node?.match(/^>=(\d+\.\d+\.\d+)$/)?.[1];
  assert.ok(minimumVersion, 'Usage engines.node must declare its minimum version as >=X.Y.Z');
  assert.equal(setup.with?.['node-version'], minimumVersion);
});

test('publishing requires successful tests including release-only validation', () => {
  const source = workflow('test-plugin');
  const release = source.on.workflow_call.inputs.release;
  assert.equal(release.type, 'boolean');
  assert.equal(release.default, false);
  requireRun(source, 'test', 'node --test .github/scripts/plugin-index.test.mjs', {
    directory: '.', shell: 'bash', condition: 'inputs.release',
  });
  requireRun(source, 'test', 'node ../../../../.github/scripts/check-plugin-changelog.mjs .', {
    ...pluginRun, condition: '${{ !inputs.release }}',
  });
  requireRun(source, 'test', 'node ../../../../.github/scripts/check-plugin-changelog.mjs . --release', {
    ...pluginRun, condition: 'inputs.release',
  });
  const publish = workflow('release-plugin').jobs.publish;
  assert.equal(publish.needs, 'test');
  // 省略 if 时 Actions 隐式要求 success()；needs 单独不能阻止 always() 绕过失败。
  assert.equal(publish.if ?? 'success()', 'success()');
});

test('only a failed main release can request a retry, without using the distribution token', () => {
  const release = workflow('release-plugin');
  assert.equal(release['run-name'], 'Release ${{ inputs.plugin }} from ${{ github.ref_name }}');
  const source = workflow('retry-plugin-release');
  assert.deepEqual(source.on, {
    workflow_run: { workflows: [release.name], branches: ['main'], types: ['completed'] },
  });
  assert.deepEqual(source.permissions, { actions: 'write', checks: 'read', contents: 'read' });
  const retry = source.jobs.retry;
  assert.equal(retry.if, [
    "github.event.workflow_run.event == 'workflow_dispatch'",
    "github.event.workflow_run.path == '.github/workflows/release-plugin.yml'",
    'github.event.workflow_run.head_repository.full_name == github.repository',
    "github.event.workflow_run.conclusion == 'failure'",
    'github.event.workflow_run.run_attempt < 3',
  ].join(' && '));
  assert.doesNotMatch(JSON.stringify(source), /MYFLOW_RELEASE_TOKEN/);
  assert.deepEqual(retry.steps.find(step => step.uses?.startsWith('actions/checkout@')).with,
    { 'fetch-depth': 0, 'persist-credentials': false });
  assert.equal(retry.steps.at(-1).run, 'node .github/scripts/retry-plugin-release.mjs');
});

test('Image CI runs typecheck and tests on both platforms and propagates failures', () => {
  const source = workflow('image-ci');
  const job = source.jobs.test;
  assert.deepEqual(job.strategy.matrix.os.toSorted(), regular.toSorted());
  assert.deepEqual(Object.keys(job.strategy.matrix), ['os']);
  assert.equal(job['runs-on'], '${{ matrix.os }}');
  requireRun(source, 'test', 'npm run typecheck', { directory: 'work/scripts/image' });
  requireRun(source, 'test', 'npm test', { directory: 'work/scripts/image' });
  requireTestScript('work/scripts/image');
});
