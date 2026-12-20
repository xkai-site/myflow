import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./check-plugin-load.mjs', import.meta.url));

test('package load fails even if the extension catches blocked side effects', t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-load-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sdk = join(root, 'sdk.mjs');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fixture', pi: { extensions: ['./index.mjs'] } }));
  // 此测试只验证 smoke 的拦截边界；真实 SDK 的包根加载在各插件的 CI 中验证。
  writeFileSync(sdk, `
    import { join } from 'node:path';
    import { pathToFileURL } from 'node:url';
    export const SettingsManager = { inMemory: settings => settings };
    export class DefaultResourceLoader {
      constructor({ settingsManager }) { this.path = join(settingsManager.packages[0], 'index.mjs'); }
      async reload() { await (await import(pathToFileURL(this.path).href)).default(); }
      getExtensions() { return { errors: [], extensions: [{ path: this.path }] }; }
    }
  `);
  const plugin = join(root, 'index.mjs');
  const run = () => spawnSync(process.execPath, [script, root], {
    env: { ...process.env, PI_SDK: sdk }, encoding: 'utf8', timeout: 10_000,
  });
  writeFileSync(plugin, 'export default function () {}');
  const allowed = run();
  assert.ifError(allowed.error);
  assert.equal(allowed.status, 0, allowed.stderr);
  writeFileSync(plugin, `
    import { request } from 'node:https';
    import { lookup } from 'node:dns/promises';
    import { Worker } from 'node:worker_threads';
    import { spawnSync } from 'node:child_process';
    export default async function () {
      try { request('https://127.0.0.1:1').on('error', () => {}).end(); } catch {}
      try { await lookup('127.0.0.1'); } catch {}
      try { await fetch('https://127.0.0.1:1'); } catch {}
      try { new Worker('', { eval: true }); } catch {}
      try { spawnSync(process.execPath, ['-e', '']); } catch {}
    }
  `);
  const rejected = run();
  assert.ifError(rejected.error);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /Package load must not attempt network access or background execution/);
  for (const operation of ['socket.connect', 'dns.lookup', 'fetch', 'Worker', 'child_process.spawnSync']) {
    assert.ok(rejected.stderr.includes(`'${operation}'`), rejected.stderr);
  }
});
