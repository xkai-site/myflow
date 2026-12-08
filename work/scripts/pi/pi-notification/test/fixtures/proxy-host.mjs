// Launch under actual Node startup flags, then compare the in-process and worker transports.
import assert from "node:assert/strict";
import { sendOutsidePi } from "../../src/delivery-process.ts";
import { createWebhookNotifier } from "../../src/providers/webhook.ts";
import { guardWorkerFork } from "./loopback-delivery.cjs";

const [url, mode, networkLog] = process.argv.slice(2);
const guard = guardWorkerFork(networkLog);
const diagnostics = [];
const log = { log: (...args) => diagnostics.push(args), record: data => diagnostics.push(data) };
const request = { kind: "run_completed", level: "info", title: "fixture", body: "", channels: ["hook"],
  dedupeKey: "fixture:run", meta: { sessionId: "fixture", runId: "run", level: "info" } };
const options = { url };
const signal = AbortSignal.timeout(9000);
const inProcess = () => createWebhookNotifier("hook", options, { log }).send(request, signal);
const inWorker = () => sendOutsidePi({ type: "webhook", id: "hook", options, request }, signal, log);
try {
  if (mode === "pi") {
    const { applyHttpProxySettings, configureHttpDispatcher } = await import(process.env.NOTIFY_TEST_PI_DISPATCHER);
    for (const name of ["http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY"]) delete process.env[name];
    applyHttpProxySettings(process.env.NOTIFY_TEST_PI_PROXY);
    configureHttpDispatcher();
    const sensitive = /fixture-proxy-(user|password)|synthetic-query/;
    const checkFailure = error => {
      assert.match(error.message, /HTTP 请求失败/);
      assert.doesNotMatch(error.message, sensitive);
      return true;
    };
    for (const phase of ["configured", "removed", "replaced"]) {
      if (phase === "removed") {
        for (const name of ["http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY"]) delete process.env[name];
      } else if (phase === "replaced") {
        process.env.HTTP_PROXY = process.env.HTTPS_PROXY = new URL(url).origin; // the sink, not the configured proxy
      }
      await assert.rejects(inProcess, checkFailure, `Pi: ${phase}`);
      await assert.rejects(inWorker, checkFailure, `worker: ${phase}`);
    }
    process.env.no_proxy = process.env.NO_PROXY = `127.0.0.1:${new URL(url).port}`;
    await inProcess();
    await inWorker();
    assert.doesNotMatch(JSON.stringify(diagnostics), sensitive);
  } else {
    if (mode === "compare") await assert.rejects(inProcess, /HTTP 请求失败/);
    const send = inWorker();
    if (mode === "direct") await send;
    else if (mode === "unsupported") await assert.rejects(send, /无法继承/);
    else await assert.rejects(send, /HTTP 请求失败/);
  }
} finally {
  guard.restore();
}
