/** Unified destinations, per-rule overrides and manual notification delivery. */
import assert from "node:assert/strict";
import * as config from "../src/config.ts";
import * as settingState from "../src/settings-state.ts";
import * as channels from "../src/channels.ts";
import * as rules from "../src/rules.ts";
import { createService } from "../src/service.ts";
import { createRuntime } from "../src/runtime.ts";
import type { CredentialStatus } from "../src/mail/credentials.ts";
import type { NotificationConfig, NotificationRequest } from "../src/types.ts";

const configuredCredential: CredentialStatus = { state: "configured", source: "environment", revision: 0, message: "fake configured" };

const failures: { name: string; error: unknown }[] = [];
let total = 0;
async function step(name: string, run: () => void | Promise<void>): Promise<void> {
  total++;
  try {
    await run();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.error(`  ✗ ${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
const merged = (raw: unknown): NotificationConfig => {
  const result = config.mergeConfig(config.defaultConfig(), raw, "test");
  assert.deepEqual(result.errors, []);
  return result.config;
};
const req = (key: string, channels = ["terminal"]): NotificationRequest => ({ level: "info", kind: "run_completed", title: "Fixed test", body: "No user content", dedupeKey: key, channels,
  meta: { sessionId: "test", runId: key, level: "info" } });
const harness = (c: NotificationConfig) => {
  const sends: NotificationRequest[] = [];
  const service = createService({ config: c, now: () => 1000000, log: { log() {}, record() {} }, registry: { register() {}, create(id, type) {
    return { id, type, validate: () => undefined, async send(r) { sends.push(r); }, async dispose() {} };
  } } });
  return { service, sends };
};
function runtimeHarness(c: NotificationConfig) {
  const h = harness(c);
  let reads = 0;
  const runtime = createRuntime({ config: c, service: h.service, now: () => 1000, instanceToken: "test",
    log: { log() {}, record() {} }, isSilenced: () => false, readSessionCost: () => ++reads / 4 });
  return { ...h, runtime, reads: () => reads };
}
{
  await step("legacy JSON explicit routes stay custom, even when equal to defaults", () => {
    const c = merged({ rules: { runCompleted: { channels: ["terminal"] }, runFailed: { channels: [] } } });
    assert.deepEqual(c.rules.runCompleted.channels, ["terminal"]);
    assert.deepEqual(c.rules.runFailed.channels, []);
    assert.deepEqual(c.channels, ["terminal"]);
  });
  await step("inherit, custom and empty destinations have distinct semantics", () => {
    const c = merged({ channels: ["terminal", "email", "email"], rules: { runCompleted: { channels: "inherit" }, runFailed: { channels: [] } } });
    assert.deepEqual(rules.resolveChannels(c, c.rules.runCompleted), ["terminal", "email"]);
    assert.deepEqual(rules.resolveChannels(c, c.rules.runFailed), []);
    assert.deepEqual(rules.resolveChannels(c, { channels: ["missing"] }), ["missing"]);
    assert.equal(config.defaultConfig().rules.runCompleted.channels, "inherit");
  });
  await step("old session arrays survive; changing unified destinations does not erase them", () => {
    const overlay = settingState.overlayFromEntry({ patch: { rules: { runCompleted: { channels: ["custom"] } } }, providers: {} });
    assert.ok(overlay);
    overlay.patch.channels = ["terminal", "email"];
    const applied = settingState.applyOverlay(config.defaultConfig(), overlay);
    assert.deepEqual(applied.problems, []);
    assert.deepEqual(rules.resolveChannels(applied.config, applied.config.rules.runCompleted), ["custom"]);
    assert.deepEqual(rules.resolveChannels(applied.config, applied.config.rules.runFailed), ["terminal", "email"]);
  });
  await step("length followed by abort uses the same warning floor for settings, cost and delivery", async () => {
    const c = config.defaultConfig();
    for (const rule of Object.values(c.rules)) rule.enabled = false;
    c.rules.runAborted.enabled = true;
    c.minLevel = "warning";
    const h = runtimeHarness(c);
    const { runtime } = h;
    const status = () => channels.controlStatus(c, { restrictions: [], hasCredential: false }).label;
    const settle = async () => {
      const event = { sessionId: "test", at: 1000 };
      runtime.handle({ ...event, kind: "run_started" });
      runtime.handle({ ...event, kind: "assistant_message", assistant: { stopReason: "length" } });
      runtime.handle({ ...event, kind: "run_settled", settled: { isIdle: true, aborted: true } });
      await h.service.flush(1000);
    };
    try {
      await settle();
      assert.equal(h.reads(), 2);
      assert.equal(h.sends[0].kind, "run_aborted");
      assert.equal(h.sends[0].level, "warning");
      assert.match(h.sends[0].title, /已中止.*\$0\.2500/);
      assert.equal(status(), "通知已开启");
      c.minLevel = "error";
      await settle();
      assert.equal(h.reads(), 3, "only the baseline is needed above the warning floor");
      assert.match(status(), /等级筛选暂停/);
      c.minLevel = "warning";
      c.rules.runAborted.channels = [];
      await settle();
      assert.equal(h.reads(), 4, "an empty override does not inherit a cost consumer");
      assert.equal(status(), "未选择接收方式");
      assert.equal(h.sends.length, 1);
    } finally { await h.service.dispose(); }
  });
  await step("only aggregate tool failures consume settlement cost on their own route", async () => {
    for (const mode of ["immediate", "aggregate"] as const) {
      const c = config.defaultConfig();
      c.channels = [];
      c.rules.toolFailed = { enabled: true, mode, threshold: 2, channels: ["terminal"], level: "warning" };
      const h = runtimeHarness(c);
      const { runtime } = h;
      const event = { sessionId: "test", at: 1000 };
      try {
        runtime.handle({ ...event, kind: "run_started" });
        for (const [index, toolName] of ["read", "bash", "read"].entries()) {
          runtime.handle({ ...event, kind: "tool_finished", tool: { toolCallId: String(index), toolName, isError: true } });
        }
        await h.service.flush(1000);
        assert.equal(h.sends.length, mode === "immediate" ? 1 : 0);
        runtime.handle({ ...event, kind: "run_settled", settled: { isIdle: true } });
        await h.service.flush(1000);
        assert.equal(h.reads(), mode === "immediate" ? 1 : 2);
        assert.equal(h.sends.length, 1);
        assert.equal(h.sends[0].body, "累计失败 3 次");
        assert.equal(h.sends[0].title.includes("$0.2500"), mode === "aggregate");
      } finally { await h.service.dispose(); }
    }
  });
  await step("tool thresholds are per tool immediately and combined only at settlement", () => {
    const c = config.defaultConfig();
    const rule = c.rules.toolFailed;
    rule.threshold = 2;
    const toolFailures = [{ toolName: "read", count: 1 }, { toolName: "bash", count: 2 }];
    const input = { sessionId: "test", runId: "r", toolFailures };
    rule.mode = "immediate";
    assert.equal(rules.evaluateToolFailure({ ...input, toolName: "read" }, c), null);
    assert.equal(rules.evaluateToolFailure({ ...input, toolName: "bash" }, c)?.body, "累计失败 3 次");
    assert.equal(rules.evaluateToolFailure(input, c), null, "do not resend at settlement");
    rule.mode = "aggregate";
    assert.equal(rules.evaluateToolFailure({ ...input, toolName: "bash" }, c), null, "no immediate reminders");
    assert.equal(rules.evaluateToolFailure(input, c)?.body, "累计失败 3 次");
    rule.threshold = 4;
    assert.equal(rules.evaluateToolFailure(input, c), null);
  });
  await step("manual test bypasses error threshold, ordinary bypassFilters does not", async () => {
    const c = config.defaultConfig();
    c.minLevel = "error";
    const h = harness(c);
    try {
      const result = h.service.submit(req("manual"), { manualTest: true });
      assert.equal(result.accepted, true);
      await h.service.flush(1000);
      assert.equal(h.sends.length, 1);
      const ordinary = h.service.submit(req("ordinary"), { bypassFilters: true });
      assert.equal(ordinary.accepted, false);
      assert.equal(ordinary.reason, "below_min_level");
    } finally { await h.service.dispose(); }
  });
  await step("disabled master switch returns rejection, never a queued-success claim", async () => {
    const c = config.defaultConfig();
    c.enabled = false;
    const h = harness(c);
    try {
      const result = h.service.submit(req("off"), { manualTest: true });
      assert.deepEqual(result, { accepted: false, reason: "disabled" });
      assert.equal(h.sends.length, 0);
    } finally { await h.service.dispose(); }
  });
  await step("configured email without any enabled rule reference is not ready-to-remind", () => {
    const c = config.defaultConfig();
    const email = c.providers.find((p) => p.id === "email");
    assert.ok(email);
    email.enabled = true;
    email.options.from = "sender@qq.com";
    email.options.to = ["reader@example.com"];
    const state = channels.emailReadiness(c, configuredCredential);
    assert.equal(state.usedBy, 0);
    assert.match(state.label, /渠道开启但未被规则使用/);
    c.channels = ["terminal", "email"];
    assert.ok(channels.emailReadiness(c, configuredCredential).usedBy > 0);
  });
}
if (failures.length) process.exitCode = 1;
console.log(`Routing: ${total - failures.length}/${total} passed`);
