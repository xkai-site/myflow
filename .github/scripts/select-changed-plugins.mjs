import { execFileSync, spawnSync } from 'node:child_process';

const pluginPath = 'work/scripts/pi/';
const ciPaths = ['.github/workflows', '.github/scripts'];
// 这些文件不参与插件安装、加载或测试。changes 作业仍无条件执行共享检查。
const outsidePluginJobs = new Set([
  '.github/workflows/image-ci.yml',
  '.github/workflows/retry-plugin-release.yml',
  '.github/scripts/retry-plugin-release.mjs',
  '.github/scripts/retry-plugin-release.test.mjs',
  '.github/scripts/check-release-inputs.mjs',
  '.github/scripts/check-release-inputs.test.mjs',
  '.github/scripts/plugin-workflows.test.mjs',
]);

function gitPaths(...args) {
  return execFileSync('git', args, { encoding: 'utf8' }).split('\0').filter(Boolean);
}

function pluginTree(ref) {
  const dirs = new Set();
  const manifests = new Set();
  for (const path of gitPaths('ls-tree', '-rz', '--name-only', ref, '--', pluginPath)) {
    const [plugin, ...parts] = path.slice(pluginPath.length).split('/');
    if (parts.length === 0) continue;
    dirs.add(plugin);
    if (parts.length === 1 && parts[0] === 'package.json') manifests.add(plugin);
  }
  return { dirs, manifests };
}

function selectPlugins(base) {
  const head = pluginTree('HEAD');
  const baseCommit = spawnSync('git', ['rev-parse', '--verify', '--quiet', '--end-of-options', `${base}^{commit}`], {
    encoding: 'utf8',
  });
  if (baseCommit.error) throw baseCommit.error;
  // 首次推送或历史改写找不到基线时，仍检查 HEAD 中的全部插件。
  if (baseCommit.status !== 0) return [...head.manifests].sort();

  const baseRef = baseCommit.stdout.trim();
  const missing = [...pluginTree(baseRef).manifests]
    .filter(plugin => head.dirs.has(plugin) && !head.manifests.has(plugin));
  // 允许整个插件删除；还留下文件的旧插件不能只删除清单来跳过检查。
  if (missing.length) {
    throw new Error(`Plugin manifest missing: ${missing.map(plugin => `${pluginPath}${plugin}/package.json`).join(', ')}`);
  }

  // PR 的 HEAD 是待测合并提交；只取与基线相比的净变更。
  const changed = gitPaths('diff', '--name-only', '--no-renames', '-z', baseRef, 'HEAD', '--', ...ciPaths, pluginPath);
  const all = changed.some(path => !outsidePluginJobs.has(path) &&
    ciPaths.some(dir => path === dir || path.startsWith(`${dir}/`)));
  const changedPlugins = new Set(changed.filter(path => path.startsWith(pluginPath))
    .map(path => path.slice(pluginPath.length).split('/')[0]));
  return [...head.manifests].filter(plugin => all || changedPlugins.has(plugin)).sort();
}

try {
  console.log(JSON.stringify(selectPlugins(process.argv[2] ?? '')));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
