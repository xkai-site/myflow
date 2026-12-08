import assert from "node:assert/strict";
import { execFile, type ChildProcess, type ForkOptions } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { defaultConfig } from "../src/config.ts";
import { externalNotifier, sendOutsidePi } from "../src/delivery-process.ts";
import { createRegistry } from "../src/providers/registry.ts";
import { withRetry, withTimeout } from "../src/providers/decorators.ts";
import { createService } from "../src/service.ts";
import type { Logger, NotificationRequest } from "../src/types.ts";

const request: NotificationRequest = { kind: "run_completed", level: "info", title: "fixture", body: "", channels: ["hook"],
  dedupeKey: "fixture:run", meta: { sessionId: "fixture", runId: "run", level: "info" } };
const log: Logger = { log() {}, record() {} };
const require = createRequire(import.meta.url);
const { guardWorkerFork } = require("./fixtures/loopback-delivery.cjs") as {
  guardWorkerFork(log: string): { starts(): number; restore(): void };
};
const offlineEnv = { http_proxy: "", HTTP_PROXY: "", https_proxy: "", HTTPS_PROXY: "", all_proxy: "", ALL_PROXY: "",
  no_proxy: "*", NO_PROXY: "*", NODE_OPTIONS: "", NODE_USE_ENV_PROXY: "", NODE_EXTRA_CA_CERTS: "" };
Object.assign(process.env, offlineEnv);

function guardWorkers(t: import("node:test").TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pi-notify-network-"));
  const file = join(dir, "network.jsonl");
  const guard = guardWorkerFork(file);
  t.after(() => { guard.restore(); rmSync(dir, { recursive: true, force: true }); });
  return file;
}

test("discard cancels the real child transport; queued and muted work never reaches the receiver", { timeout: 10_000 }, async t => {
  guardWorkers(t);
  const arrived = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  let posts = 0;
  const server = createServer((req, res) => {
    posts += 1;
    req.resume();
    res.on("close", closed.resolve);
    arrived.resolve();
  });
  await new Promise<void>(resolve => { server.listen(0, "127.0.0.1", resolve); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const bound = server.address();
  assert.ok(bound && typeof bound === "object");
  const config = defaultConfig();
  config.coalesce.windowMs = 0;
  config.coalesce.cooldownMs = 0;
  config.delivery.concurrency = 1;
  config.providers.push({ id: "hook", type: "webhook", enabled: true, options: {} });
  let silent = false;
  const service = createService({ config, log, now: Date.now, isSilenced: () => silent, registry: {
    register() {}, create() { return { id: "hook", type: "webhook", validate: () => undefined, async dispose() {},
      send: (req, signal) => sendOutsidePi({ type: "webhook", id: "hook", request: req,
        options: { url: `http://127.0.0.1:${bound.port}/hook` } }, signal, log),
    }; },
  } });
  t.after(() => service.dispose());
  assert.equal(service.submit(request).accepted, true);
  assert.equal(posts, 0);
  await arrived.promise;
  assert.equal(service.submit({ ...request, dedupeKey: "queued" }).accepted, true);
  service.discardPending("reload");
  await closed.promise;
  await service.flush(1000);
  silent = true;
  assert.deepEqual(service.submit({ ...request, dedupeKey: "silent" }), { accepted: false, reason: "silenced" });
  await nextTurn();
  assert.equal(posts, 1);
  assert.equal(service.snapshot().active, 0);
});

test("worker network fixture records and blocks a non-loopback webhook, and refuses unmocked SMTP", { timeout: 10_000 }, async t => {
  const networkLog = guardWorkers(t);
  await assert.rejects(sendOutsidePi({ type: "webhook", id: "hook", options: { url: "https://example.invalid/hook" }, request }, t.signal, log), /HTTP 请求失败/);
  await assert.rejects(sendOutsidePi({ type: "email", id: "mail", options: {}, request, timeoutMs: 5000, accepted: [] }, t.signal, log), /投递进程中断/);
  const attempts = readFileSync(networkLog, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(attempts.map(({ kind, host }) => [kind, host]), [["fetch", "example.invalid"], ["missing-smtp-fixture", undefined]]);
  assert.ok(attempts.every(({ pid }) => pid !== process.pid));
});

test("a rejecting loopback proxy never falls back to the webhook receiver", { timeout: 15_000 }, async t => {
  const networkLog = guardWorkers(t);
  let posts = 0;
  const receiver = createServer((req, res) => {
    posts += 1;
    req.resume();
    res.writeHead(204).end();
  });
  let connects = 0;
  const proxy = createServer();
  proxy.on("connect", (_req, socket) => {
    connects += 1;
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  });
  async function listen(server: typeof receiver): Promise<string> {
    await new Promise<void>(resolve => { server.listen(0, "127.0.0.1", resolve); });
    t.after(() => { server.closeAllConnections(); server.close(); });
    const bound = server.address();
    assert.ok(bound && typeof bound === "object");
    return `http://127.0.0.1:${bound.port}`;
  }
  const url = await listen(receiver);
  const proxyUrl = await listen(proxy);
  const env = { ...process.env, ...offlineEnv, http_proxy: proxyUrl, HTTP_PROXY: proxyUrl, no_proxy: "", NO_PROXY: "" };
  const fixture = fileURLToPath(new URL("./fixtures/proxy-host.mjs", import.meta.url));
  const run = (mode: string, override: NodeJS.ProcessEnv = {}, flags: string[] = []) =>
    promisify(execFile)(process.execPath, [...flags, fixture, url, mode, networkLog], { env: { ...env, ...override }, timeout: 7000 });
  const nativeProxyFlag = process.allowedNodeEnvironmentFlags.has("--use-env-proxy");
  if (nativeProxyFlag) {
    await run("compare", { NODE_OPTIONS: "--use-env-proxy" });
    assert.equal(connects, 2, "both the in-process sender and the worker must reach the proxy");
    assert.equal(posts, 0);
    await run("compare", {}, ["--use-env-proxy"]);
    await run("compare", { NODE_USE_ENV_PROXY: "1" });
  }
  await run("proxy"); // Pi's own httpProxy setting also becomes proxy environment variables.
  assert.equal(connects, nativeProxyFlag ? 7 : 1);
  assert.equal(posts, 0);
  await run("direct", { no_proxy: "127.0.0.1", NO_PROXY: "127.0.0.1", NODE_OPTIONS: '--tls-min-v1.3 --tls-cipher-list="HIGH:!aNULL"',
    NOTIFY_TEST_TLS_MIN: "TLSv1.3", NOTIFY_TEST_TLS_CIPHERS: "HIGH:!aNULL" });
  assert.equal(connects, nativeProxyFlag ? 7 : 1);
  assert.equal(posts, 1);
  await run("unsupported", { http_proxy: "", HTTP_PROXY: "", all_proxy: proxyUrl, ALL_PROXY: proxyUrl });
  await run("unsupported", { http_proxy: "socks5://127.0.0.1:9", HTTP_PROXY: "socks5://127.0.0.1:9" });
  if (nativeProxyFlag) await run("unsupported", { NODE_OPTIONS: "--no-use-env-proxy" });
  const preload = fileURLToPath(new URL("./fixtures/loopback-delivery.cjs", import.meta.url)).replaceAll("\\", "/");
  await run("unsupported", { NODE_OPTIONS: `--require ${JSON.stringify(preload)}` });
  await run("unsupported", { NODE_EXTRA_CA_CERTS: join(networkLog, "missing.pem") });
  assert.equal(connects, nativeProxyFlag ? 7 : 1);
  assert.equal(posts, 1);
  assert.throws(() => readFileSync(networkLog), { code: "ENOENT" });
});

test("custom email rejects malformed raw recipients; valid SMTP retry preserves accepted receipts", { timeout: 10_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "pi-notify-receipts-"));
  const file = join(dir, "smtp.jsonl");
  const networkLog = join(dir, "network.jsonl");
  const guard = guardWorkerFork(networkLog);
  const code = "fixture-only-smtp-code";
  const cp: { fork(filename: string, args: string[], options: ForkOptions): ChildProcess } = require("node:child_process");
  const { fork } = cp;
  const worker = fileURLToPath(new URL("../src/delivery-worker.ts", import.meta.url));
  const preload = fileURLToPath(new URL("./fixtures/offline-smtp.cjs", import.meta.url));
  const to = ["accepted@example.org", "retry@example.org"];
  const pids: number[] = [];
  cp.fork = (filename, args, options) => {
    assert.equal(filename, worker);
    const child = fork(filename, args, {
      ...options,
      execArgv: [...(options.execArgv ?? []), "--require", preload],
      env: { ...options.env, PI_NOTIFY_QQ_SMTP_AUTH_CODE: code, NOTIFY_TEST_EXPECTED_AUTH: code,
        NOTIFY_TEST_SMTP_LOG: file, NOTIFY_TEST_REJECT_ONCE: to[1], NOTIFY_TEST_ACCOUNT_HOME: dir },
    });
    assert.ok(child.pid);
    pids.push(child.pid);
    return child;
  };
  syncBuiltinESMExports();
  t.after(() => {
    cp.fork = fork;
    guard.restore();
    rmSync(dir, { recursive: true, force: true });
  });
  const logs: unknown[] = [];
  const capture: Logger = { log: (...args) => { logs.push(args); }, record: data => { logs.push(data); } };
  const options = { from: "sender@qq.com", to, transport: { type: "smtp", profile: "qq" } };
  const invalid = { ...options, to: [to[0], 42] };
  const finalReply = "fixture private reply";
  const full = { ...request, channels: ["custom-mail"], details: { finalReply } };
  await t.test("admission rejects the raw list before starting a worker", async admission => {
    const config = defaultConfig();
    config.content.mode = "full";
    config.providers.push({ id: "custom-mail", type: "email", enabled: true, options: invalid });
    const registry = createRegistry({ log: capture });
    registry.register("email", (id, raw) => externalNotifier(id, "email", raw as Record<string, unknown>, capture, 5000));
    const service = createService({ config, log: capture, now: Date.now, registry });
    admission.after(() => service.dispose());
    assert.equal(service.submit(full).accepted, true);
    await service.flush(5000);
    assert.equal(service.snapshot().byProvider["custom-mail"].skipped, 1);
    assert.deepEqual(pids, []);
  });
  await t.test("the real worker rejects the raw list even without admission", async workerTest => {
    const before = pids.length;
    await assert.rejects(sendOutsidePi({ type: "email", id: "custom-mail", options: invalid, request: full, timeoutMs: 5000, accepted: [] }, workerTest.signal, capture), /地址字符串数组/);
    assert.equal(pids.length, before + 1);
    assert.throws(() => readFileSync(file), { code: "ENOENT" });
    assert.ok(!JSON.stringify(logs).includes(finalReply));
  });
  pids.length = 0;

  const smtp = externalNotifier("mail", "email", options, capture, 5000);
  const retry = withRetry(smtp, { maxRetries: 1, retryDelayMs: 0, log: capture });
  await retry.send({ ...request, channels: ["mail"] }, t.signal);
  await retry.dispose();
  assert.equal(pids.length, 2);
  assert.notEqual(pids[0], pids[1]);
  assert.throws(() => readFileSync(networkLog), { code: "ENOENT" });
  const attempts = readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(attempts.map(({ pid, to }) => [pid, to]), [[pids[0], to[0]], [pids[0], to[1]], [pids[1], to[1]]]);
  const diagnostics = JSON.stringify(logs);
  assert.match(diagnostics, /SMTP_RECIPIENT_REJECTED/);
  for (const secret of [...to, code]) assert.ok(!diagnostics.includes(secret));
});

test("deadline releases the caller even when a notifier ignores its signal", { timeout: 1000 }, async () => {
  const stalled = { id: "fixture", type: "test", validate: () => undefined, async dispose() {}, send: () => new Promise<void>(() => {}) };
  await assert.rejects(withTimeout(stalled, { timeoutMs: 10 }).send(request, new AbortController().signal), /投递超时/);
});
