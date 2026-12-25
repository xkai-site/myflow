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
  const step = job.steps.find(step => step.run?.trim() === command && step.if === condition);
  assert.ok(step, `Missing required ${command} (${condition ?? 'unconditional'})`);
  requireFailurePropagation(step);
  const defaults = { ...source.defaults?.run, ...job.defaults?.run };
  assert.equal(step.shell ?? defaults.shell, shell);
  assert.equal(step['working-directory'] ?? defaults['working-directory'], directory);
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

test('usage host and Linux-only tests must also propagate failures', () => {
  const source = workflow('test-plugin');
  const usage = "inputs.plugin == 'pi-usage-openai'";
  requireTestScript('work/scripts/pi/pi-usage-openai', 'test:host');
  requireRun(source, 'test', 'npm run test:host', { ...pluginRun, condition: usage });
  requireRun(source, 'test', 'npm test', { ...pluginRun, condition: `${usage} && runner.os == 'Linux'` });
});

test('publishing requires successful tests including release-only validation', () => {
  const source = workflow('test-plugin');
  const release = source.on.workflow_call.inputs.release;
  assert.equal(release.type, 'boolean');
  assert.equal(release.default, false);
  requireRun(source, 'test', 'node --test .github/scripts/plugin-index.test.mjs', {
    directory: '.', shell: 'bash', condition: 'inputs.release',
  });
  requireRun(source, 'test', 'node ../../../../.github/scripts/check-plugin-changelog.mjs . --release', {
    ...pluginRun, condition: 'inputs.release',
  });
  const publish = workflow('release-plugin').jobs.publish;
  assert.equal(publish.needs, 'test');
  // 省略 if 时 Actions 隐式要求 success()；needs 单独不能阻止 always() 绕过失败。
  assert.equal(publish.if ?? 'success()', 'success()');
});

test('Image CI runs npm test on both platforms and propagates failures', () => {
  const source = workflow('image-ci');
  const job = source.jobs.test;
  assert.deepEqual(job.strategy.matrix.os.toSorted(), regular.toSorted());
  assert.deepEqual(Object.keys(job.strategy.matrix), ['os']);
  assert.equal(job['runs-on'], '${{ matrix.os }}');
  requireRun(source, 'test', 'npm test', { directory: 'work/scripts/image' });
  requireTestScript('work/scripts/image');
});
