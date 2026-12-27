import { execFileSync } from 'node:child_process';

// 仅比较发布包和执行发布、测试的规则。普通 CI、重试调度和其他插件不参与分发。
const releaseDependencies = [
  '.github/workflows/release-plugin.yml',
  '.github/workflows/test-plugin.yml',
  '.github/scripts/plugin-index.test.mjs',
  '.github/scripts/check-plugin-lock.mjs',
  '.github/scripts/check-plugin-changelog.mjs',
  '.github/scripts/check-plugin-load.mjs',
  '.github/scripts/typecheck-plugin.mjs',
  '.github/scripts/pi-host',
];

export function fetchMain() {
  execFileSync('git', ['fetch', '--quiet', '--no-tags', 'origin', 'refs/heads/main']);
  return execFileSync('git', ['rev-parse', 'FETCH_HEAD'], { encoding: 'utf8' }).trim();
}

export function releaseInputsMatch(plugin, source, main) {
  if (!/^pi-([a-z0-9]+-)*[a-z0-9]+$/.test(plugin) || ![source, main].every(sha => /^[0-9a-f]{40}$/.test(sha))) {
    throw new Error('Expected a plugin name and full commit SHAs');
  }
  const directory = `work/scripts/pi/${plugin}`;
  execFileSync('git', ['cat-file', '-e', `${source}:${directory}/package.json`]);
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', source, main]);
    execFileSync('git', ['diff', '--quiet', source, main, '--', directory, ...releaseDependencies]);
    return true;
  } catch (error) {
    // 两个命令都用 1 表示条件不成立；对象缺失等 Git 错误不能当成正常差异。
    if (error.status === 1) return false;
    throw error;
  }
}

if (import.meta.main) {
  const [plugin, source] = process.argv.slice(2);
  const main = fetchMain();
  if (!releaseInputsMatch(plugin, source, main)) {
    console.error(`Source is not an ancestor of ${main} or release inputs changed. Do not retry.`);
    process.exitCode = 1;
  } else {
    console.log(`Release inputs for ${plugin} match origin/main at ${main}.`);
  }
}
