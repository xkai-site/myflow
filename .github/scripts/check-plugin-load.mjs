import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import dgram from 'node:dgram';
import dns from 'node:dns';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import workers from 'node:worker_threads';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [directory] = process.argv.slice(2);
assert.ok(directory, 'Usage: node check-plugin-load.mjs <plugin-directory>');
assert.ok(process.env.PI_SDK, 'Set PI_SDK to the isolated Pi dist/index.js');
const root = realpathSync.native(directory);
const sdkUrl = pathToFileURL(resolve(process.env.PI_SDK)).href;
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
assert.ok(Array.isArray(manifest.pi?.extensions) && manifest.pi.extensions.length, 'Expected declared extensions');
const expected = manifest.pi.extensions.map(entry => realpathSync.native(resolve(root, entry))).sort();

const temporary = mkdtempSync(join(tmpdir(), 'pi-package-load-'));
try {
  const agentDir = join(temporary, 'agent');
  Object.assign(process.env, {
    HOME: temporary, USERPROFILE: temporary, APPDATA: temporary, LOCALAPPDATA: temporary,
    XDG_CONFIG_HOME: temporary, XDG_DATA_HOME: temporary, XDG_CACHE_HOME: temporary,
    PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1', PI_NOTIFY_DISABLE: '1',
  });
  const attempts = [];
  const blocked = (operation) => function () {
    attempts.push(operation);
    throw new Error(`${operation} disabled during package load`);
  };
  // 拦实际 TCP 连接（包括 HTTPS/Undici）、DNS，以及可绕过本进程拦截的子进程和 worker。
  // 这是工厂副作用检查，不是运行不可信 JavaScript 的安全沙箱。
  globalThis.fetch = blocked('fetch');
  net.Socket.prototype.connect = blocked('socket.connect');
  dgram.createSocket = blocked('dgram.createSocket');
  for (const api of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
    for (const name of Object.getOwnPropertyNames(api)) {
      if (/^(?:lookup(?:Service)?|resolve\w*|reverse)$/.test(name)) api[name] = blocked(`dns.${name}`);
    }
  }
  for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
    childProcess[name] = blocked(`child_process.${name}`);
  }
  childProcess.ChildProcess.prototype.spawn = blocked('ChildProcess.spawn');
  workers.Worker = blocked('Worker');
  syncBuiltinESMExports();

  const sdk = await import(sdkUrl);
  // 从包根按安装包解析清单并加载工厂；不创建会话、不触发命令或 worker。
  const loader = new sdk.DefaultResourceLoader({
    cwd: temporary,
    agentDir,
    settingsManager: sdk.SettingsManager.inMemory({ packages: [root] }, { projectTrusted: false }),
    noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await loader.reload();
  const { extensions, errors } = loader.getExtensions();
  assert.deepEqual(errors, [], `${manifest.name}: ${JSON.stringify(errors)}`);
  assert.deepEqual(extensions.map(extension => realpathSync.native(extension.path)).sort(), expected);
  assert.deepEqual(attempts, [], 'Package load must not attempt network access or background execution');
  console.log(`${manifest.name}: loaded ${extensions.length} declared extension(s)`);
} finally {
  rmSync(temporary, { recursive: true, force: true, maxRetries: 5 });
}
