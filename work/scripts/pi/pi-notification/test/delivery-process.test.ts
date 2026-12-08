import assert from "node:assert/strict";
import type { ChildProcess, ForkOptions } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { defaultConfig } from "../src/config.ts";
import { externalNotifier, sendOutsidePi } from "../src/delivery-process.ts";
import { withRetry, withTimeout } from "../src/providers/decorators.ts";
import { createService } from "../src/service.ts";
import type { Logger, NotificationRequest } from "../src/types.ts";

const request: NotificationRequest = { kind: "run_completed", level: "info", title: "fixture", body: "", channels: ["hook"],
  dedupeKey: "fixture:run", meta: { sessionId: "fixture", runId: "run", level: "info" } };
const log: Logger = { log() {}, record() {} };

test("discard cancels the real child transport; queued and muted work never reaches the receiver", { timeout: 10_000 }, async t => {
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

test("SMTP retry in a fresh worker skips recipients the previous worker reported accepted", { timeout: 10_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "pi-notify-receipts-"));
  const file = join(dir, "smtp.jsonl");
  const code = "fixture-only-smtp-code";
  const require = createRequire(import.meta.url);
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
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  });
  const logs: unknown[] = [];
  const capture: Logger = { log: (...args) => { logs.push(args); }, record: data => { logs.push(data); } };
  const smtp = externalNotifier("mail", "email", { from: "sender@qq.com", to, transport: { type: "smtp", profile: "qq" } }, capture, 5000);
  const retry = withRetry(smtp, { maxRetries: 1, retryDelayMs: 0, log: capture });
  await retry.send({ ...request, channels: ["mail"] }, t.signal);
  await retry.dispose();
  assert.equal(pids.length, 2);
  assert.notEqual(pids[0], pids[1]);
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
