// Real idle worker, offline native file auth, 32 seconds after startup readiness.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const plugin = resolve(process.argv[2]);
const sdk = await realpath(process.env.PI_SDK);
const dir = await mkdtemp(join(await realpath(tmpdir()), "usage-idle-probe-"));
const authPath = join(dir, "auth.json");
const load = name => import(pathToFileURL(join(plugin, "src", `${name}.ts`)).href);
const { stateDir } = await load("pi-runtime");
const { ensureState, save, readConfig } = await load("state");
const { VERSION } = await load("controller");
const { accountKey } = await import(pathToFileURL(join(plugin, "extensions", "usage-service.ts")).href);
const account = "fixture-usage-idle";
const token = `header.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: account } })).toString("base64url")}.signature`;
await writeFile(authPath, JSON.stringify({ "openai-codex": { type: "oauth", access: token, refresh: "unused", expires: Date.now() + 3_600_000 } }));
const state = stateDir(authPath);
ensureState(state);
save(state, "config", { ...readConfig(state), account: accountKey(account), enabled: true, notBefore: Date.now() + 12 * 3600_000 });
save(state, "launch", { id: "idle-probe", version: VERSION, revision: "initial", at: Date.now() });
const preload = join(dir, "count.mjs");
await writeFile(preload, `
  import { createRequire, syncBuiltinESMExports } from 'node:module';
  const fs = createRequire(import.meta.url)('node:fs');
  const { lstatSync, readFileSync, writeFileSync, fsyncSync, renameSync, openSync, closeSync } = fs;
  const state = ${JSON.stringify(state)};
  const config = ${JSON.stringify(join(state, "config.json"))};
  const open = new Map();
  let metrics, cpu, at;
  globalThis.fetch = async () => { throw new Error('Idle probe may not reach the network'); };
  process.on('message', ({ action }) => {
    if (action === 'start') {
      metrics = { configReads: 0, configBytes: 0, configStats: 0, statusWrites: 0, statusBytes: 0, fsyncs: 0 };
      at = performance.now();
      cpu = process.cpuUsage();
    }
    process.send(action === 'start' ? 'ready' : { ...metrics, elapsedMs: performance.now() - at,
      cpuMs: Object.values(process.cpuUsage(cpu)).reduce((a, b) => a + b) / 1000 });
  });
  fs.lstatSync = (file, ...args) => {
    if (metrics && file === config) metrics.configStats++;
    return lstatSync(file, ...args);
  };
  fs.readFileSync = (file, ...args) => {
    const data = readFileSync(file, ...args);
    if (metrics && file === config) {
      metrics.configReads++;
      metrics.configBytes += Buffer.byteLength(data);
    }
    return data;
  };
  fs.openSync = (file, ...args) => {
    const fd = openSync(file, ...args);
    if (typeof file === 'string' && file.startsWith(state)) open.set(fd, file);
    return fd;
  };
  fs.closeSync = fd => { open.delete(fd); return closeSync(fd); };
  fs.fsyncSync = fd => { if (metrics && open.has(fd)) metrics.fsyncs++; return fsyncSync(fd); };
  fs.writeFileSync = (file, value, ...args) => {
    if (metrics && open.get(file)?.endsWith('status.json.tmp')) metrics.statusBytes += Buffer.byteLength(value);
    return writeFileSync(file, value, ...args);
  };
  fs.renameSync = (from, to) => {
    if (metrics && typeof to === 'string' && to.startsWith(state) && to.endsWith('status.json')) metrics.statusWrites++;
    return renameSync(from, to);
  };
  syncBuiltinESMExports();
`);
const child = spawn(process.execPath, ["--import", pathToFileURL(preload).href, join(plugin, "src", "worker.ts"), authPath, sdk, "idle-probe"], {
  stdio: ["ignore", "ignore", "inherit", "ipc"],
});
const exit = once(child, "exit");
try {
  let ready = false;
  for (let i = 0; i < 100; i++) {
    const status = await readFile(join(state, "status.json"), "utf8").catch(() => undefined);
    if (status && JSON.parse(status).phase === "waiting") { ready = true; break; }
    await sleep(100);
  }
  assert.ok(ready, "Worker did not enter idle wait");
  const start = once(child, "message");
  child.send({ action: "start" });
  assert.equal((await start)[0], "ready");
  await sleep(32_000);
  const finish = once(child, "message");
  child.send({ action: "end" });
  console.log(JSON.stringify((await finish)[0]));
} finally {
  child.kill("SIGTERM");
  child.disconnect();
  await exit;
  await rm(dir, { recursive: true, force: true });
}
