// 离线负载探针。通知会 fork 子进程，运行时使用空环境和临时 HOME。
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { defaultConfig } from "../../scripts/pi/pi-notification/src/config.ts";
import { externalNotifier } from "../../scripts/pi/pi-notification/src/delivery-process.ts";
import { withCircuitBreaker, withReliability } from "../../scripts/pi/pi-notification/src/providers/decorators.ts";
import { createService } from "../../scripts/pi/pi-notification/src/service.ts";
import registerUsage from "../../scripts/pi/pi-usage-openai/extensions/index.ts";
import { createScheduler } from "../../scripts/pi/pi-video-generation/src/background/scheduler.ts";
import { backgroundDir, TaskStore } from "../../scripts/pi/pi-video-generation/src/background/state.ts";
import { MAX_ACTIVE_TASKS, MAX_QUEUED_TASKS, newTaskId } from "../../scripts/pi/pi-video-generation/src/background/protocol.ts";

const verify = process.argv.includes("--verify");

async function webhook() {
  process.env.no_proxy = "127.0.0.1";
  process.env.NO_PROXY = "127.0.0.1";
  let posts = 0;
  const server = createServer((req, res) => {
    posts++;
    req.resume();
    res.writeHead(401).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const config = defaultConfig();
  const options = { url: `http://127.0.0.1:${server.address().port}/fixture` };
  config.providers = [{ id: "hook", type: "webhook", enabled: true, options }];
  let attempts;
  const log = { log() {}, record(row) { if (row.event === "delivery") attempts = row.attempts; } };
  const { timeoutMs, maxRetries, circuitBreakerFailures } = config.delivery;
  const notifier = externalNotifier("hook", "webhook", options, log, timeoutMs);
  const registry = { create: () => withReliability(notifier, () => ({ attemptTimeoutMs: timeoutMs / (1 + maxRetries),
    maxRetries, retryDelayMs: 250, breakerFailures: circuitBreakerFailures, breakerCooldownMs: 30000 }), log) };
  const service = createService({ config, log, registry, now: Date.now });
  try {
    const start = performance.now();
    const outcome = service.submit({ kind: "run_completed", level: "info", title: "test", body: "", channels: ["hook"],
      dedupeKey: "test", meta: { sessionId: "test", runId: "1", level: "info" } });
    assert.equal(outcome.accepted, true);
    await service.flush(5000);
    assert.equal(service.snapshot().failed, 1);
    console.log({ webhook401: { posts, attempts, elapsedMs: performance.now() - start } });
    if (verify) assert.deepEqual({ posts, attempts }, { posts: 1, attempts: 1 });
  } finally {
    await service.dispose();
    server.close();
    await once(server, "close");
  }
}

async function breaker() {
  // 模拟慢失败，避免用真实 sleep 测时间边界。
  let now = 0;
  let calls = 0;
  const inner = { id: "test", type: "webhook", async send() {
    calls++;
    now += 30_000;
    throw new Error("timeout");
  } };
  const notifier = withCircuitBreaker(inner, { failures: 3, cooldownMs: 30_000, now: () => now });
  const signal = new AbortController().signal;
  for (let i = 0; i < 4; i++) await assert.rejects(notifier.send({}, signal));
  console.log({ breaker: { callsAfterFourRequests: calls, threshold: 3 } });
  if (verify) assert.equal(calls, 3);
}

async function videoQueue() {
  const root = await mkdtemp(join(await realpath(tmpdir()), "pi-queue-"));
  const template = new URL("../../scripts/pi/pi-video-generation/model.json", import.meta.url);
  const config = JSON.parse(await readFile(template, "utf8"));
  Object.assign(config.providers[0], { apiKey: "fixture", baseUrl: "https://video.example.test" });
  const gate = Promise.withResolvers();
  const idle = Promise.withResolvers();
  let posts = 0;
  try {
    await mkdir(join(root, "pi-video-generation"));
    await writeFile(join(root, "pi-video-generation/model.json"), JSON.stringify(config));
    const store = new TaskStore(backgroundDir(root));
    const scheduler = await createScheduler({ agentDir: root, instance: "fixture", store,
      onIdle: idle.resolve, onStoreError: idle.reject, fetch: async (_url, init) => {
        if (init.method === "POST") {
          posts++;
          return Response.json({ output: { task_id: `remote-${posts}`, task_status: "RUNNING" } });
        }
        await gate.promise;
        return Response.json({ output: { task_status: "FAILED" } });
      } });
    const action = () => ({ action: "submit", id: newTaskId(), cwd: root, providerId: config.providers[0].id,
      modelId: config.models[0].id, task: "t2v", prompt: "test", images: [], parameters: {} });
    const jobs = Array.from({ length: MAX_ACTIVE_TASKS + MAX_QUEUED_TASKS }, action);
    for (const job of jobs) await scheduler.dispatch(job);
    const deadline = performance.now() + 5000;
    while (posts < MAX_ACTIVE_TASKS && performance.now() < deadline) await sleep(10);
    assert.equal(posts, MAX_ACTIVE_TASKS);
    for (const { id } of jobs.slice(MAX_ACTIVE_TASKS)) await scheduler.dispatch({ action: "cancel", cwd: root, id });
    const next = await scheduler.dispatch(action()).then(r => r.phase, e => e.status);
    console.log({ queue: { active: posts, cancelledWhileWaiting: MAX_QUEUED_TASKS, next } });
    gate.resolve();
    await idle.promise;
    assert.equal((await store.list()).filter(r => r.phase === "cancelled").length, MAX_QUEUED_TASKS);
    assert.equal(posts, MAX_ACTIVE_TASKS + (next === "queued" ? 1 : 0));
    if (verify) assert.equal(next, "queued");
  } finally {
    gate.resolve();
    await rm(root, { recursive: true, force: true });
  }
}

async function usageBurst() {
  let query;
  registerUsage({ on() {}, registerCommand(name, { handler }) { if (name === "usage-openai") query = handler; } });
  const original = globalThis.fetch;
  let reads = 0;
  let gets = 0;
  let results = 0;
  const ctx = { hasUI: false, ui: { notify(_text, type) { if (type === "info") results++; } }, modelRegistry: {
    getRegisteredNativeProvider() {}, getRegisteredProviderConfig() {}, async getProviderAuth() {
      reads++;
      return { source: "OAuth", auth: { apiKey: "fixture", headers: { "chatgpt-account-id": "fixture" } } };
    },
  } };
  globalThis.fetch = async () => {
    gets++;
    await sleep(10);
    return Response.json({ plan_type: "plus" });
  };
  try {
    await Promise.all(Array.from({ length: 10 }, () => query("", ctx)));
    console.log({ usage: { reads, gets, results } });
    if (verify) assert.deepEqual({ reads, gets, results }, { reads: 10, gets: 1, results: 10 });
  } finally {
    globalThis.fetch = original;
  }
}

await webhook();
await breaker();
await videoQueue();
await usageBurst();
