// Single Webhook with a 100 ms loopback receiver. Linux samples parent + worker concurrently.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const plugin = resolve(process.argv[2]);
const mode = process.argv[3];
assert.ok(mode === "before" || mode === "after");
const load = name => import(pathToFileURL(resolve(plugin, "src", `${name}.ts`)));
await load("providers/email"); // Loaded at plugin initialization on both revisions.
const log = { log() {}, record() {} };
let requests = 0;
const server = createServer(async (req, res) => {
  requests += 1;
  let body = "";
  for await (const chunk of req) body += chunk.toString();
  assert.equal(JSON.parse(body).dedupeKey, "fixture:run");
  await sleep(100);
  res.end("ok");
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const options = { url: `http://127.0.0.1:${server.address().port}/hook` };
const request = { kind: "run_completed", level: "info", title: "fixture", body: "", channels: ["hook"],
  dedupeKey: "fixture:run", meta: { sessionId: "fixture", runId: "run", level: "info" } };
const signal = AbortSignal.timeout(5000);
let peakKiB = 0;
let children = 0;
let sampling = true;
const proc = async (path) => readFile(`/proc/${path}`, "utf8").catch(error => {
  if (error.code !== "ENOENT" && error.code !== "ESRCH") throw error;
  return "";
});
async function sample() {
  while (sampling) {
    const pids = (await proc(`${process.pid}/task/${process.pid}/children`)).trim().split(/\s+/).filter(Boolean);
    const stats = await Promise.all([process.pid, ...pids].map(pid => proc(`${pid}/status`)));
    peakKiB = Math.max(peakKiB, stats.reduce((sum, text) => sum + Number(/^VmRSS:\s+(\d+)/m.exec(text)?.[1] ?? 0), 0));
    children = Math.max(children, pids.length);
    await sleep(5);
  }
}
const notifier = mode === "before"
  ? (await load("providers/webhook")).createWebhookNotifier("hook", options, { log })
  : (await load("delivery-process")).externalNotifier("hook", "webhook", options, log, 5000);
const sampler = sample();
try {
  const start = performance.now();
  await notifier.send(request, signal);
  const elapsedMs = performance.now() - start;
  assert.equal(requests, 1);
  assert.equal(children, mode === "before" ? 0 : 1);
  console.log(JSON.stringify({ elapsedMs, peakKiB, children, requests, simulatedWaitMs: 100 }));
} finally {
  sampling = false;
  await sampler;
  await notifier.dispose();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
