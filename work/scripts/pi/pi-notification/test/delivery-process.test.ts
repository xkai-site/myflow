import assert from "node:assert/strict";
import { execFile, fork, type ChildProcess, type ForkOptions } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { defaultConfig } from "../src/config.ts";
import { externalNotifier, sendOutsidePi } from "../src/delivery-process.ts";
import { createRegistry } from "../src/providers/registry.ts";
import { UnconfirmedDeliveryError, withReliability, withRetry, withTimeout } from "../src/providers/decorators.ts";
import { HttpDeliveryError } from "../src/providers/http.ts";
import { createService } from "../src/service.ts";
import type { DeliveryResult, Logger, NotificationRequest } from "../src/types.ts";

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

test("human Webhook retries follow the worker's HTTP classification; receipts count real attempts", { timeout: 30_000 }, async t => {
  guardWorkers(t);
  const records: Record<string, unknown>[] = [];
  const capture: Logger = { log: (level, message) => records.push({ level, message }), record: row => records.push(row) };
  const statuses: number[] = [];
  const posts: number[] = [];
  const server = createServer((req, res) => {
    req.resume();
    const status = statuses.shift() ?? 500;
    posts.push(status);
    res.writeHead(status, status === 302 ? { location: "/other" } : {}).end("fixture-header fixture-query token=secret-value");
  });
  await new Promise<void>(resolve => { server.listen(0, "127.0.0.1", resolve); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const bound = server.address();
  assert.ok(bound && typeof bound === "object");
  const options = { url: `http://127.0.0.1:${bound.port}/hook?key=fixture-query`, headers: { "X-Key": "fixture-header" } };
  const hook = externalNotifier("hook", "webhook", options, capture, 5000);
  statuses.push(401);
  await assert.rejects(hook.send(request, t.signal), error => {
    assert.ok(error instanceof HttpDeliveryError);
    assert.equal(error.status, 401);
    assert.equal(error.retryable, false);
    assert.doesNotMatch(error.message, /fixture-header|fixture-query|secret-value/);
    return true;
  });

  const config = defaultConfig();
  config.providers = [{ id: "hook", type: "webhook", enabled: true, options }];
  const registry = createRegistry({ log: capture });
  registry.register("webhook", () => withReliability(hook, () => ({
    attemptTimeoutMs: 5000, maxRetries: 1, retryDelayMs: 1, breakerFailures: 0, breakerCooldownMs: 30000,
  }), capture));
  const service = createService({ config, log: capture, now: Date.now, registry });
  t.after(() => service.dispose());
  for (const responses of [[400], [401], [403], [302], [408, 204], [429, 204], [500, 204], [503, 503]]) {
    posts.length = 0;
    records.length = 0;
    statuses.push(...responses);
    const results: DeliveryResult[] = [];
    const submission = service.submit({ ...request, dedupeKey: `http:${responses[0]}` }, {
      manualTest: true, onProgress: event => { if (event.result) results.push(event.result); },
    });
    assert.equal(submission.accepted, true);
    await service.flush(10000);
    assert.deepEqual(posts, responses);
    assert.equal(results.length, 1);
    assert.equal(results[0].ok, responses.at(-1) === 204);
    assert.equal(results[0].attempts, posts.length);
    assert.equal(records.find(row => row.event === "delivery")?.attempts, posts.length);
    assert.deepEqual(records.filter(row => row.event === "delivery_retry").map(row => row.attempt), posts.length === 2 ? [2] : []);
    assert.doesNotMatch(JSON.stringify([records, results, service.snapshot()]), /fixture-header|fixture-query|secret-value/);
  }
});

test("circuit rejection and interrupted backoff do not count as attempts", async t => {
  const config = defaultConfig();
  config.delivery.concurrency = 2;
  config.providers = [{ id: "hook", type: "webhook", enabled: true, options: {} }];
  const registry = createRegistry({ log });
  const calls: string[] = [];
  const records: Record<string, unknown>[] = [];
  const capture: Logger = { log() {}, record: row => records.push(row) };
  registry.register("webhook", id => withReliability({
    id, type: "webhook", validate: () => undefined, async dispose() {},
    async send(req) {
      calls.push(req.dedupeKey);
      throw new HttpDeliveryError("fixture", req.dedupeKey === "retrying");
    },
  }, () => ({ attemptTimeoutMs: 5000, maxRetries: 2, retryDelayMs: 10, breakerFailures: 1, breakerCooldownMs: 30000 }), capture));
  const service = createService({ config, log: capture, now: Date.now, registry });
  t.after(() => service.dispose());
  const receipts: Record<string, number> = {};
  for (const dedupeKey of ["retrying", "trip", "blocked"]) {
    assert.equal(service.submit({ ...request, dedupeKey }, {
      manualTest: true, onProgress: event => { if (event.result) receipts[dedupeKey] = event.result.attempts; },
    }).accepted, true);
  }
  await service.flush(1000);
  assert.deepEqual(calls, ["retrying", "trip"]);
  assert.deepEqual(receipts, { retrying: 1, trip: 1, blocked: 0 });
  assert.equal(records.filter(row => row.event === "circuit_open").length, 1);
  assert.equal(records.filter(row => row.event === "delivery_retry").length, 0);
  assert.equal(records.find(row => row.event === "delivery" && row.dedupeKey === "blocked")?.attempts, 0);
  assert.equal(service.snapshot().failed, 3);
});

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
  const mail = externalNotifier("mail", "email", {}, log, 5000);
  await assert.rejects(withRetry(mail, { maxRetries: 1 }).send(request, t.signal), UnconfirmedDeliveryError);
  const attempts = readFileSync(networkLog, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(attempts.map(({ kind, host }) => [kind, host]), [["fetch", "example.invalid"], ["missing-smtp-fixture", undefined]]);
  assert.ok(attempts.every(({ pid }) => pid !== process.pid));
});

// Startup flags require up to ten sequential Node processes. Each keeps its own deadline.
const proxyProcessTimeoutMs = 7_000;
test("a rejecting loopback proxy never falls back to the webhook receiver", { timeout: 10 * proxyProcessTimeoutMs }, async t => {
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
    promisify(execFile)(process.execPath, [...flags, fixture, url, mode, networkLog], {
      env: { ...env, ...override }, timeout: proxyProcessTimeoutMs, signal: t.signal,
    });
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
  const unknown = "unconfirmed@example.org";
  const pids: number[] = [];
  let withoutCodeAt: number | undefined;
  cp.fork = (filename, args, options) => {
    assert.equal(filename, worker);
    const child = fork(filename, args, {
      ...options,
      execArgv: [...(options.execArgv ?? []), "--require", preload],
      env: { ...options.env, PI_NOTIFY_QQ_SMTP_AUTH_CODE: pids.length === withoutCodeAt ? "" : code, NOTIFY_TEST_EXPECTED_AUTH: code,
        NOTIFY_TEST_SMTP_LOG: file, NOTIFY_TEST_REJECT_ONCE: to[1], NOTIFY_TEST_NO_RECEIPT: unknown, NOTIFY_TEST_ACCOUNT_HOME: dir },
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
  const uncertain = externalNotifier("mail", "email", { ...options, to: [unknown, ...to] }, capture, 5000);
  await assert.rejects(withRetry(uncertain, { maxRetries: 1, retryDelayMs: 0, log: capture }).send(request, t.signal), error => {
    assert.ok(error instanceof UnconfirmedDeliveryError);
    assert.match(error.message, /ETIMEDOUT.*结果未知/);
    assert.doesNotMatch(error.message, /private diagnostic|example.org/);
    return true;
  });
  assert.equal(pids.length, 3, "no retry on a lost SMTP reply");
  const sent = readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(sent.slice(attempts.length).map(row => row.to), [unknown, ...to], "other recipients are still attempted");
  await t.test("SMTP 已明确失败，重试缺少凭据仍回执失败", async retryTest => {
    writeFileSync(file, "");
    withoutCodeAt = pids.length + 1;
    const config = defaultConfig();
    config.providers = [{ id: "mail", type: "email", enabled: true, options }];
    const registry = createRegistry({ log: capture });
    registry.register("email", () => withReliability(externalNotifier("mail", "email", options, capture, 5000), () => ({
      attemptTimeoutMs: 5000, maxRetries: 2, retryDelayMs: 0, breakerFailures: 0, breakerCooldownMs: 30000,
    }), capture));
    const service = createService({ config, log: capture, now: Date.now, registry });
    retryTest.after(() => service.dispose());
    const results: DeliveryResult[] = [];
    assert.equal(service.submit({ ...request, channels: ["mail"] }, {
      manualTest: true, onProgress: event => { if (event.result) results.push(event.result); },
    }).accepted, true);
    await service.flush(5000);
    assert.equal(pids.length, withoutCodeAt + 1);
    const actual = readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(actual.map(row => [row.pid, row.to]), to.map(recipient => [pids.at(-2), recipient]));
    assert.equal(results.length, 1);
    assert.equal(results[0].ok, false);
    assert.equal(results[0].skipped, undefined);
    assert.equal(results[0].attempts, 2);
    assert.match(results[0].error!, /SMTP_RECIPIENT_REJECTED/);
    assert.deepEqual(service.snapshot().byProvider.mail, { delivered: 0, failed: 1, skipped: 0, lastError: results[0].error });
  });
  const diagnostics = JSON.stringify(logs);
  assert.match(diagnostics, /SMTP_RECIPIENT_REJECTED/);
  for (const secret of [...to, unknown, code]) assert.ok(!diagnostics.includes(secret));
});

import { credentialEnv } from "../src/mail/identity.ts";
import { resolveMailTarget } from "../src/mail/profiles.ts";

for (const account of [
  { profile: "qq", host: "smtp.qq.com", from: "sender@qq.com" },
  { profile: "163", host: "smtp.163.com", from: "sender@163.com" },
  { profile: "custom", host: "smtp.example.org", from: "sender@example.org" },
]) test(`裸 Node 邮件 worker 在隔离的 Git 生产依赖布局中发送邮件：${account.profile}`, { timeout: 10_000 }, async t => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "pi-notify-production-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const path of ["package.json", "src", "test/fixtures/offline-smtp.cjs", "test/fixtures/nodemailer.mjs", "test/fixtures/loopback-delivery.cjs"]) {
    cpSync(join(root, path), join(dir, path), { recursive: true });
  }
  // 复刻 npm ci --omit=dev --legacy-peer-deps 的依赖树，不要求 CI npm 缓存已预热。
  const lock = require("../package-lock.json") as { packages: Record<string, { dev?: boolean; peer?: boolean; optional?: boolean }> };
  for (const [path, { dev, peer, optional }] of Object.entries(lock.packages)) {
    if (!path || dev || peer) continue;
    const installed = join(root, path);
    if (optional && !existsSync(installed)) continue;
    cpSync(installed, join(dir, path), { recursive: true, dereference: true,
      filter: source => basename(source) !== "node_modules" });
  }
  const worker = join(dir, "src", "delivery-worker.ts");
  const requireFromWorker = createRequire(worker);
  for (const peer of ["@earendil-works/pi-tui", "@earendil-works/pi-coding-agent"]) {
    assert.throws(() => requireFromWorker.resolve(peer), { code: "MODULE_NOT_FOUND" });
  }
  const { profile, host, from } = account;
  const custom = profile === "custom";
  const transport = custom ? { type: "smtp", profile, host, port: 587, security: "starttls", username: "service" } : { type: "smtp", profile };
  const expected = { profile, host, port: custom ? 587 : 465, security: custom ? "starttls" : "tls", username: custom ? "service" : from, from };
  const target = resolveMailTarget({ transport, from });
  assert.deepEqual(target, expected);
  const code = "fixture-production-only";
  const injection = profile === "qq" ? {} : { [credentialEnv(target)]: code };
  const smtpLog = join(dir, "smtp.jsonl");
  const networkLog = join(dir, "network.jsonl");
  const child = fork(worker, [], { cwd: dir, execArgv: ["--require", join(dir, "test/fixtures/loopback-delivery.cjs"),
    "--require", join(dir, "test/fixtures/offline-smtp.cjs")], env: { ...process.env, NODE_PATH: "", HOME: dir, USERPROFILE: dir,
    ...injection, PI_NOTIFY_QQ_SMTP_AUTH_CODE: profile === "qq" ? code : "wrong-account",
    NOTIFY_TEST_TARGET: JSON.stringify(expected), NOTIFY_TEST_EXPECTED_AUTH: code, NOTIFY_TEST_ACCOUNT_HOME: dir,
    NOTIFY_TEST_NETWORK_LOG: networkLog, NOTIFY_TEST_SMTP_LOG: smtpLog }, stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const stop = () => { child.kill("SIGKILL"); };
  t.signal.addEventListener("abort", stop, { once: true });
  const replies: unknown[] = [];
  child.on("message", reply => replies.push(reply));
  const to = "production@example.org";
  child.send({ type: "email", id: "mail", options: { from, to: [to], transport },
    request: { ...request, body: "摘要", details: { finalReply: "**模拟回复**" } }, timeoutMs: 5000, accepted: [] });
  assert.deepEqual(await once(child, "close"), [0, null]);
  t.signal.removeEventListener("abort", stop);
  assert.deepEqual(replies, [{ event: "accepted", recipient: to }, { event: "done" }]);
  const message = JSON.parse(readFileSync(smtpLog, "utf8"));
  assert.equal(message.pid, child.pid);
  assert.equal(message.text, "摘要\n\nAgent回复\n\n**模拟回复**");
  assert.match(message.html, /<strong>模拟回复<\/strong>/);
  assert.equal(existsSync(networkLog), false);
});

test("deadline releases the caller even when a notifier ignores its signal", { timeout: 1000 }, async () => {
  const stalled = { id: "fixture", type: "test", validate: () => undefined, async dispose() {}, send: () => new Promise<void>(() => {}) };
  await assert.rejects(withTimeout(stalled, { timeoutMs: 10 }).send(request, new AbortController().signal), /投递超时/);
});
