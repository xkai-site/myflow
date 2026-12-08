// Launch under actual Node startup flags, then compare the in-process and worker transports.
import assert from "node:assert/strict";
import { sendOutsidePi } from "../../src/delivery-process.ts";
import { createWebhookNotifier } from "../../src/providers/webhook.ts";
import { guardWorkerFork } from "./loopback-delivery.cjs";

const [url, mode, networkLog] = process.argv.slice(2);
const guard = guardWorkerFork(networkLog);
const log = { log() {}, record() {} };
const request = { kind: "run_completed", level: "info", title: "fixture", body: "", channels: ["hook"],
  dedupeKey: "fixture:run", meta: { sessionId: "fixture", runId: "run", level: "info" } };
const options = { url };
const signal = AbortSignal.timeout(5000);
try {
  if (mode === "compare") {
    await assert.rejects(createWebhookNotifier("hook", options, { log }).send(request, signal), /HTTP 请求失败/);
  }
  const send = sendOutsidePi({ type: "webhook", id: "hook", options, request }, signal, log);
  if (mode === "direct") await send;
  else if (mode === "unsupported") await assert.rejects(send, /无法继承/);
  else await assert.rejects(send, /HTTP 请求失败/);
} finally {
  guard.restore();
}
