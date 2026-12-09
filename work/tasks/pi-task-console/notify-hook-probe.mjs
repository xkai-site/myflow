// Adapter-level hook probe with a CPU-heavy transport setup; no external I/O.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const plugin = resolve(process.argv[2]);
const load = name => import(pathToFileURL(resolve(plugin, "src", `${name}.ts`)));
const { defaultConfig } = await load("config");
const { createService } = await load("service");
const { createRuntime } = await load("runtime");
const config = defaultConfig();
config.coalesce.windowMs = 0;
config.coalesce.cooldownMs = 0;
const log = { log() {}, record() {} };
const channel = {
  id: "terminal", type: "terminal", validate() {}, async dispose() {},
  async send() {
    const end = performance.now() + 15;
    while (performance.now() < end) { /* Simulated synchronous credential/format setup. */ }
  },
};
const service = createService({ config, registry: { create: () => channel }, log, now: Date.now });
let reads = 0;
const runtime = createRuntime({ config, service, log, now: Date.now, instanceToken: "fixture", isSilenced: () => false,
  readSessionCost: () => { reads += 1; return 1; } });
const signal = (kind, extra) => runtime.handle({ kind, sessionId: "fixture", at: Date.now(), ...extra });
signal("session_started");
config.enabled = false;
signal("run_started");
signal("assistant_message", { assistant: { stopReason: "stop" } });
signal("run_settled", { settled: { isIdle: true } });
const costReadsWhenDisabled = reads;
config.enabled = true;
const hookMs = [];
const completionMs = [];
for (let i = 0; i < 10; i += 1) {
  signal("run_started");
  signal("assistant_message", { assistant: { stopReason: "stop" } });
  const start = performance.now();
  signal("run_settled", { settled: { isIdle: true } });
  hookMs.push(performance.now() - start);
  await service.flush(1000);
  completionMs.push(performance.now() - start);
}
assert.equal(service.snapshot().delivered, hookMs.length);
await runtime.shutdown("reload");
console.log(JSON.stringify({ hookMs, completionMs, costReadsWhenDisabled, maxRssKiB: process.resourceUsage().maxRSS }));
