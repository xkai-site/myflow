import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const [directory] = process.argv.slice(2);
if (!directory || !process.env.PI_SDK) {
  throw new Error('Set PI_SDK to the isolated Pi dist/index.js and run: node typecheck-plugin.mjs <plugin-directory>');
}

const host = createRequire(realpathSync.native(process.env.PI_SDK));
const compiler = process.env.PI_TSC ?? host.resolve('typescript/bin/tsc');
const typeRoots = dirname(dirname(host.resolve('@types/node/package.json')));
const modules = dirname(typeRoots);
const temporary = mkdtempSync(join(tmpdir(), 'pi-plugin-types-'));
try {
  // 只映射宿主提供的模块。插件自身的依赖仍须从独立包解析。
  const config = join(temporary, 'tsconfig.json');
  writeFileSync(config, JSON.stringify({
    compilerOptions: {
      target: 'ES2024',
      module: 'NodeNext',
      rootDir: resolve(directory),
      strict: true,
      noEmit: true,
      noUnusedLocals: true,
      skipLibCheck: true,
      allowImportingTsExtensions: true,
      erasableSyntaxOnly: true,
      verbatimModuleSyntax: true,
      types: ['node'],
      typeRoots: [typeRoots],
      paths: {
        '@earendil-works/pi-*': [join(modules, '@earendil-works/pi-*/dist/index.d.ts')],
        typebox: [join(modules, 'typebox/build/index.d.mts')],
      },
    },
    include: ['extensions', 'src', 'test', 'eval'].map(dir => resolve(directory, dir, '**/*.ts')),
  }, (_, value) => typeof value === 'string' ? value.replaceAll('\\', '/') : value));
  const result = spawnSync(process.execPath, [compiler, '-p', config], { stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
