/**
 * Config validation matrix: field-level checks, degradation, sparse writes and the atomic write path.
 *
 * A separate script because these are pure functions over one object: no SDK, no session, no clock.
 * The host-level effects of a config (thresholds, rules, channels, degradation reaching the user) are
 * covered in test/host-lifecycle.ts (I1-I9) and the quiet-hours reading rules in
 * test/service-coalesce.ts (Q); what is asserted here is the validation surface itself.
 *
 *   MSYS_NO_PATHCONV=1 node test/config-validation.ts
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as config from "../src/config.ts";

const failures: { name: string; error: unknown }[] = [];
async function step(name: string, run: () => void | Promise<void>): Promise<void> {
  try {
    await run();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.log(`  ✗ ${name}`);
    console.log(`    ${error instanceof Error ? error.message : String(error)}`);
  }
}

const merge = (raw: unknown) => config.mergeConfig(config.defaultConfig(), raw, "test");
const errorPaths = (raw: unknown) => merge(raw).errors.map((problem) => problem.path);
const warningPaths = (raw: unknown) => merge(raw).warnings.map((problem) => problem.path);

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-notify-config-"));
const cleanAgentDir = (label: string): string => {
  const agentDir = path.join(TMP, label, "agent");
  fs.mkdirSync(path.join(agentDir, "pi-notification"), { recursive: true });
  return agentDir;
};
const writeRawFile = (agentDir: string, text: string): void => fs.writeFileSync(config.userConfigPath(agentDir), text);

function readRawFile(agentDir: string): Record<string, unknown> | undefined {
  const result = config.readUserConfigRaw(agentDir);
  assert.ok(result.ok, `用户配置读取失败: ${JSON.stringify(result)}`);
  return result.raw;
}

console.log("配置校验专项回归：pi-notification");

await step("C1 version 必须是 1；非法版本导致整份降级并保留原因", async () => {
  assert.deepEqual(errorPaths({ version: 2 }), ["version"]);
  assert.deepEqual(errorPaths({ version: "1" }), ["version"]);
  assert.deepEqual(errorPaths({ version: 1 }), [], "version=1 不该报错");

  const agentDir = cleanAgentDir("version");
  writeRawFile(agentDir, JSON.stringify({ version: 2 }));
  const load = config.loadConfig({ agentDir });
  assert.equal(load.degraded, true);
  assert.ok(load.errors.some((problem) => problem.path === "version"), `缺少 version 错误: ${JSON.stringify(load.errors)}`);
  assert.equal(load.config.minLevel, "error", "降级后应抬高门槛");
});

await step("C2 未知规则名只给警告（前向兼容）且不生效；rules 非对象才是错误", async () => {
  const merged = merge({ rules: { futureRule: { enabled: false }, runCompleted: { enabled: false } } });
  assert.deepEqual(merged.errors, [], "未知规则名不该导致降级");
  assert.deepEqual(merged.warnings.map((problem) => problem.path), ["rules.futureRule"]);
  assert.equal(merged.config.rules.runCompleted.enabled, false, "同一份配置里的已知规则必须生效");

  assert.deepEqual(errorPaths({ rules: [] }), ["rules"]);
  assert.deepEqual(errorPaths({ rules: { runCompleted: false } }), ["rules.runCompleted"]);

  // A rule inherits from the value already on `base`, so saving one field cannot reset its siblings.
  const base = config.defaultConfig();
  base.rules.runCompleted = { enabled: true, level: "warning", channels: ["debug"] };
  const inherited = config.mergeConfig(base, { rules: { runCompleted: { enabled: false } } }, "test");
  assert.deepEqual(inherited.config.rules.runCompleted, { enabled: false, level: "warning", channels: ["debug"] });
});

await step("内容模式严格校验；旧字段读取时忽略、写入时清理，不扩大外发范围", () => {
  assert.deepEqual(config.defaultConfig().content, { mode: "brief" });
  for (const mode of ["brief", "full"]) assert.deepEqual(merge({ content: { mode } }).config.content, { mode });
  for (const mode of [null, true, "FULL", "", []]) assert.deepEqual(errorPaths({ content: { mode } }), ["content.mode"]);
  assert.deepEqual(errorPaths({ content: false }), ["content"]);

  const agentDir = cleanAgentDir("legacy-content");
  const legacy = { includeDuration: false, includeToolFailureNames: "bad", includeSessionLabel: false,
    includeAssistantExcerpt: true, includeCost: false, maxMessageChars: -1 };
  const rest = { channels: ["terminal"], rules: { runFailed: { channels: [] } } };
  writeRawFile(agentDir, JSON.stringify({ ...rest, content: legacy }));
  const load = config.loadConfig({ agentDir });
  assert.equal(load.degraded, false);
  assert.deepEqual(load.config.content, { mode: "brief" });
  assert.deepEqual(load.config.rules.runFailed.channels, []);
  assert.equal(config.writeUserDefault(agentDir, { minLevel: "warning" }).ok, true);
  assert.deepEqual(readRawFile(agentDir), { ...rest, minLevel: "warning" });

  writeRawFile(agentDir, JSON.stringify({ ...rest, content: { ...legacy, futureField: "keep" } }));
  assert.equal(config.writeUserDefault(agentDir, { content: { mode: "full" } }).ok, true);
  assert.deepEqual(readRawFile(agentDir), { ...rest, content: { mode: "full", futureField: "keep" } });
  assert.equal(config.loadConfig({ agentDir }).config.content.mode, "full");
  assert.equal(config.deleteUserDefault(agentDir, { kind: "path", path: "content.mode" }).ok, true);
  assert.equal(config.loadConfig({ agentDir }).config.content.mode, "brief");
});

await step("C3 数值字段边界：边界值通过，越界/非整数/字符串数字一律报错", async () => {
  const cases: [field: string, value: number, valid: boolean][] = [
    ["coalesce.windowMs", 0, true],
    ["coalesce.windowMs", 600000, true],
    ["coalesce.windowMs", -1, false],
    ["coalesce.windowMs", 600001, false],
    ["coalesce.cooldownMs", 1.5, false],
    ["coalesce.toolFailureWindowMs", -1, false],
    ["delivery.maxRetries", 0, true],
    ["delivery.maxRetries", 10, true],
    ["delivery.maxRetries", 11, false],
    ["delivery.concurrency", 1, true],
    ["delivery.concurrency", 0, false],
    ["delivery.concurrency", 9, false],
    ["delivery.channelConcurrency", 1, true],
    ["delivery.channelConcurrency", 8, true],
    ["delivery.channelConcurrency", 9, false],
    ["delivery.queueLimit", 1, true],
    ["delivery.queueLimit", 0, false],
    ["delivery.queueLimit", 1001, false],
    ["delivery.circuitBreakerFailures", 0, true],
    ["delivery.circuitBreakerFailures", 101, false],
  ];
  for (const [dotted, value, ok] of cases) {
    const [group, field] = dotted.split(".");
    const problems = errorPaths({ [group]: { [field]: value } });
    const label = `${dotted}=${JSON.stringify(value)}`;
    if (ok) assert.deepEqual(problems, [], `${label} 应该通过校验: ${problems}`);
    else assert.deepEqual(problems, [dotted], `${label} 应该被拒绝: ${problems}`);
  }

  assert.deepEqual(errorPaths({ shutdownFlushMs: 0 }), [], "0 表示不等待，合法");
  assert.deepEqual(errorPaths({ shutdownFlushMs: 5000 }), [], "上界包含");
  assert.deepEqual(errorPaths({ shutdownFlushMs: 5001 }), ["shutdownFlushMs"]);
  assert.deepEqual(errorPaths({ shutdownFlushMs: -1 }), ["shutdownFlushMs"]);
});

await step("C4 规则内部字段：level / channels / toolFailed 策略与阈值", async () => {
  assert.deepEqual(errorPaths({ rules: { runCompleted: { level: "loud" } } }), ["rules.runCompleted.level"]);
  assert.deepEqual(errorPaths({ rules: { runCompleted: { channels: [""] } } }), ["rules.runCompleted.channels"]);
  assert.deepEqual(errorPaths({ rules: { runCompleted: { channels: "terminal" } } }), ["rules.runCompleted.channels"]);
  assert.deepEqual(errorPaths({ rules: { runCompleted: { enabled: "yes" } } }), ["rules.runCompleted.enabled"]);

  const deduped = merge({ rules: { runCompleted: { channels: ["debug", "debug", "terminal"] } } });
  assert.deepEqual(deduped.config.rules.runCompleted.channels, ["debug", "terminal"], "渠道列表必须去重且保序");

  assert.deepEqual(errorPaths({ rules: { toolFailed: { mode: "batch" } } }), ["rules.toolFailed.mode"]);
  assert.deepEqual(errorPaths({ rules: { toolFailed: { threshold: 0 } } }), ["rules.toolFailed.threshold"]);
  assert.deepEqual(errorPaths({ rules: { toolFailed: { threshold: 101 } } }), ["rules.toolFailed.threshold"]);
  assert.deepEqual(errorPaths({ rules: { toolFailed: { mode: "immediate", threshold: 2 } } }), []);
});

await step("C4b 稀疏规则修改保留专属字段、未修改规则及 base，不靠通用规则类型覆盖", () => {
  const base = config.defaultConfig();
  base.rules.toolFailed = { enabled: true, level: "error", channels: ["debug"], mode: "immediate", threshold: 7 };
  base.rules.waitingForUser = { enabled: true, level: "warning", channels: [], kinds: ["editor"] };
  const before = structuredClone(base);
  const result = config.mergeConfig(base, { rules: {
    toolFailed: { enabled: false },
    waitingForUser: { level: "error" },
    runCompleted: { channels: [] },
  } }, "test");
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.config.rules, { ...before.rules,
    toolFailed: { ...before.rules.toolFailed, enabled: false },
    waitingForUser: { ...before.rules.waitingForUser, level: "error" },
    runCompleted: { ...before.rules.runCompleted, channels: [] },
  });
  const channels = result.config.rules.toolFailed.channels;
  assert.ok(Array.isArray(channels));
  channels.push("terminal");
  result.config.rules.waitingForUser.kinds.push("input");
  assert.deepEqual(base, before, "校验和修改合并结果都不能污染 base");

  const specialized = config.mergeConfig(base, { rules: {
    toolFailed: { mode: "aggregate", threshold: 2 },
    waitingForUser: { kinds: ["select", "select", "custom"] },
  } }, "test");
  assert.deepEqual(specialized.errors, []);
  assert.deepEqual(specialized.warnings.map((problem) => problem.path), ["rules.waitingForUser.kinds"]);
  assert.deepEqual(specialized.config.rules.toolFailed, { ...before.rules.toolFailed, mode: "aggregate", threshold: 2 });
  assert.deepEqual(specialized.config.rules.waitingForUser, { ...before.rules.waitingForUser, kinds: ["select"] });
  assert.deepEqual(base, before);
});

await step("C5 waitingForUser.kinds：未知 kind 报错，custom 只警告并从生效值里滤掉", async () => {
  const unknown = merge({ rules: { waitingForUser: { kinds: ["select", "bogus"] } } });
  assert.deepEqual(unknown.errors.map((problem) => problem.path), ["rules.waitingForUser.kinds"]);
  assert.deepEqual(errorPaths({ rules: { waitingForUser: { kinds: "select" } } }), ["rules.waitingForUser.kinds"]);

  const custom = merge({ rules: { waitingForUser: { kinds: ["select", "custom", "select"] } } });
  assert.deepEqual(custom.errors, [], "custom 不该让整份配置失效");
  assert.deepEqual(custom.warnings.map((problem) => problem.path), ["rules.waitingForUser.kinds"]);
  assert.deepEqual(custom.config.rules.waitingForUser.kinds, ["select"], "custom 必须从生效值里消失");
});

await step("C6 providers：重复 id / 缺 type / options 非对象报错；非法项被丢弃而不是整份失效", async () => {
  assert.deepEqual(errorPaths({ providers: [{ id: "a", type: "debug" }, { id: "a", type: "debug" }] }), ["providers[1].id"]);
  assert.deepEqual(errorPaths({ providers: [{ id: "", type: "debug" }] }), ["providers[0].id"]);
  assert.deepEqual(errorPaths({ providers: [{ id: "a" }] }), ["providers[0].type"]);
  assert.deepEqual(errorPaths({ providers: [{ id: "a", type: "debug", options: "x" }] }), ["providers[0].options"]);
  assert.deepEqual(errorPaths({ providers: [null] }), ["providers[0]"]);

  const mixed = merge({ providers: [{ id: "ok", type: "debug" }, { id: "bad" }] });
  assert.deepEqual(mixed.config.providers.map((provider) => provider.id), ["ok", "email"], "合法渠道保留，旧数组补入内置 email");
  assert.deepEqual(mixed.config.providers[0].options, {}, "options 缺失时补空对象");
  assert.equal(mixed.config.providers[0].enabled, true, "自定义 provider 缺 enabled 时默认开启");
  assert.equal(mixed.config.providers[1].enabled, false, "自动补入的 email 默认关闭");
});

await step("C6c 邮箱默认关闭、稀疏 options 继承，旧用户 providers 数组兼容", () => {
  const defaults = config.defaultConfig();
  const email = defaults.providers.find((provider) => provider.id === "email");
  assert.ok(email);
  assert.equal(email.enabled, false);
  assert.deepEqual(email.options.to, []);
  assert.equal(email.options.from, "");
  assert.deepEqual(merge({ providers: [{ id: "email", type: "email", options: { from: "sender@qq.com" } }] }).config.providers, [
    { ...email, options: { ...email.options, from: "sender@qq.com" } },
    defaults.providers.find((provider) => provider.id === "terminal"),
  ]);
  const legacy = merge({ providers: [{ id: "terminal", type: "terminal", enabled: false }] }).config.providers;
  assert.deepEqual(legacy.map((provider) => provider.id), ["terminal", "email"]);
  assert.equal(legacy[0].enabled, false, "保留旧渠道显式开关");
  assert.equal(legacy[1].enabled, false, "补入邮箱默认关闭");
  const invalid = merge({ providers: [{ id: "email", type: "email", options: { from: "not-an-address", authCode: "do-not-echo" } }] });
  assert.ok(invalid.errors.some((problem) => problem.path === "providers[0].options"));
  assert.doesNotMatch(JSON.stringify(invalid.errors), /do-not-echo|not-an-address/, "错误不得回显敏感字段值");
  const invalidFrom = merge({ providers: [{ id: "email", type: "email", options: { from: "not-an-address" } }] });
  assert.ok(invalidFrom.errors.some((problem) => problem.path === "providers[0].options.from"));
  assert.ok(merge({ providers: [{ id: "email", type: "email", options: { to: ["a@b.com", "c@d.org"] } }] }).errors.length === 0);
});

await step("C6d 逐项保存邮箱参数不丢本机渠道，显式关闭与自定义渠道语义保留", async () => {
  const settings = await import("../src/settings-state.ts");
  const agentDir = cleanAgentDir("email-sparse-save");
  const options = [["from", "sender@qq.com"], ["to", ["recipient@example.org"]]] as const;
  for (const [field, value] of options) {
    const raw = readRawFile(agentDir);
    const result = config.writeUserDefault(agentDir, settings.providerOptionUserFilePatch(raw, "email", "email", field, value));
    assert.equal(result.ok, true);
    const loaded = config.loadConfig({ agentDir }).config;
    assert.equal(loaded.providers.find((p) => p.id === "terminal")?.enabled, true);
    assert.equal(loaded.providers.find((p) => p.id === "email")?.enabled, false, "保存地址不应自动启用邮箱");
    assert.equal(loaded.rules.runCompleted.channels, "inherit", "保存邮箱参数不改变规则继承");
    assert.deepEqual(loaded.channels, ["terminal"], "不自动启用远程路由");
  }
  let raw = readRawFile(agentDir);
  assert.ok(Array.isArray(raw?.providers));
  assert.equal(raw.providers.length, 1, "写盘保持稀疏，不固化本机默认");
  assert.equal(config.writeUserDefault(agentDir, settings.channelUserFilePatch(raw, "email", "email", true)).ok, true);
  let loaded = config.loadConfig({ agentDir }).config;
  assert.equal(loaded.providers.find((p) => p.id === "terminal")?.enabled, true);
  assert.equal(loaded.providers.find((p) => p.id === "email")?.enabled, true);
  raw = readRawFile(agentDir);
  config.writeUserDefault(agentDir, settings.channelUserFilePatch(raw, "terminal", "terminal", false));
  loaded = config.loadConfig({ agentDir }).config;
  assert.equal(loaded.providers.find((p) => p.id === "terminal")?.enabled, false, "不得复活显式关闭的本机渠道");
  assert.equal(merge({ providers: [] }).config.providers.some((p) => p.id === "terminal"), false);
  assert.equal(merge({ providers: [{ id: "debug", type: "debug" }] }).config.providers.some((p) => p.id === "terminal"), false);
});

await step("C6b providers[].enabled 非布尔必须报错，而不是静默当作 true", () => {
  for (const value of ["false", 0, null]) {
    const problems = errorPaths({ providers: [{ id: "x", type: "debug", enabled: value }] });
    assert.deepEqual(problems, ["providers[0].enabled"], `enabled=${JSON.stringify(value)} 被静默接受`);
  }
  // The invalid entry is dropped, so it cannot be used even before degradation kicks in.
  const merged = merge({ providers: [{ id: "ok", type: "debug" }, { id: "bad", type: "debug", enabled: "false" }] });
  assert.deepEqual(merged.config.providers.map((provider) => provider.id), ["ok", "email"]);
});

await step("C7 degradedConfig 形状：仅失败通知、error 门槛、唯一渠道、不启用静默时段", () => {
  const degraded = config.degradedConfig();
  assert.equal(degraded.minLevel, "error");
  assert.equal(degraded.enabled, true, "降级不是关闭通知");
  assert.deepEqual(
    Object.entries(degraded.rules).filter(([, rule]) => rule.enabled).map(([key]) => key),
    ["runFailed"],
  );
  assert.deepEqual(degraded.providers.map((provider) => provider.id), ["terminal"]);
  assert.equal(degraded.quietHours.enabled, false, "降级配置不得因为静默时段再吞掉失败通知");
  assert.deepEqual(degraded.rules.waitingForUser.kinds, ["select", "confirm", "input", "editor"]);
});

await step("C8 loadConfig：坏文件整份降级；只有未知字段时只提示不降级", async () => {
  const broken = cleanAgentDir("broken-json");
  writeRawFile(broken, "{not json");
  const brokenLoad = config.loadConfig({ agentDir: broken });
  assert.equal(brokenLoad.degraded, true);
  assert.equal(brokenLoad.config.minLevel, "error");
  assert.match(JSON.stringify(brokenLoad.errors), /JSON/);
  assert.ok(brokenLoad.sources.some((source) => source.includes("config.json")));

  const nonObject = cleanAgentDir("non-object");
  writeRawFile(nonObject, "[]");
  assert.equal(config.loadConfig({ agentDir: nonObject }).degraded, true, "根不是对象必须降级");

  const missing = cleanAgentDir("missing");
  const defaults = config.loadConfig({ agentDir: missing });
  assert.equal(defaults.degraded, false);
  assert.deepEqual(defaults.errors, []);
  assert.deepEqual(defaults.sources, ["defaults"], "没有文件时只有出厂默认一层");

  const forward = cleanAgentDir("forward");
  writeRawFile(forward, JSON.stringify({ version: 1, futureTop: true, content: { futureField: 1 } }));
  const forwardLoad = config.loadConfig({ agentDir: forward });
  assert.equal(forwardLoad.degraded, false, "未知字段（含已删字段）不得让配置降级");
  assert.deepEqual(forwardLoad.errors, []);
});

await step("C9 isDisabledByEnv 只认 1/true；describeConfig 汇总开关与渠道", () => {
  for (const value of ["1", "true"]) {
    assert.equal(config.isDisabledByEnv({ PI_NOTIFY_DISABLE: value }), true, `${value} 应视为静默`);
  }
  for (const value of ["0", "TRUE", "yes", "", undefined]) {
    assert.equal(config.isDisabledByEnv({ PI_NOTIFY_DISABLE: value }), false, `${String(value)} 不应视为静默`);
  }

  const described = config.describeConfig(config.defaultConfig());
  assert.match(described, /enabled=true/);
  assert.match(described, /minLevel=info/);
  assert.match(described, /rules=runCompleted,runFailed,toolFailed,compactFailed/);
  assert.match(described, /providers=terminal:terminal/);
  assert.match(described, /timeoutMs=30000/);

  const empty = config.defaultConfig();
  empty.providers = [];
  empty.rules.runCompleted.enabled = false;
  empty.rules.runFailed.enabled = false;
  empty.rules.toolFailed.enabled = false;
  empty.rules.compactFailed.enabled = false;
  assert.match(config.describeConfig(empty), /rules=none/);
  assert.match(config.describeConfig(empty), /providers=none/);
});

await step("C10 readUserConfigRaw：缺文件返回空、根不是对象与损坏 JSON 都拒绝", () => {
  const agentDir = cleanAgentDir("raw");
  assert.deepEqual(config.readUserConfigRaw(agentDir), { ok: true, raw: undefined });

  writeRawFile(agentDir, JSON.stringify([1, 2]));
  const array = config.readUserConfigRaw(agentDir);
  assert.equal(array.ok, false);
  assert.match(JSON.stringify(array.problems), /JSON 对象/);

  writeRawFile(agentDir, "\"text\"");
  assert.equal(config.readUserConfigRaw(agentDir).ok, false);

  writeRawFile(agentDir, "{broken");
  assert.equal(config.readUserConfigRaw(agentDir).ok, false);
});

await step("C11 writeUserDefault：稀疏写盘只动这一项，保留其它原文；拒绝损坏文件与非法值", () => {
  const agentDir = cleanAgentDir("sparse");
  writeRawFile(agentDir, JSON.stringify({ content: { mode: "full" }, futureTop: 7 }, null, 2));

  const result = config.writeUserDefault(agentDir, { coalesce: { windowMs: 0 } });
  assert.equal(result.ok, true, `写盘应成功: ${JSON.stringify(result.problems)}`);
  assert.deepEqual(
    readRawFile(agentDir),
    { content: { mode: "full" }, futureTop: 7, coalesce: { windowMs: 0 } },
    "只应新增这一项并保留原文其它字段",
  );
  assert.equal(result.config.coalesce.windowMs, 0, "返回值必须带上合并后的生效配置");
  assert.equal(result.config.coalesce.cooldownMs, config.defaultConfig().coalesce.cooldownMs, "未保存的兄弟字段跟随出厂默认");

  const corrupt = cleanAgentDir("corrupt-write");
  writeRawFile(corrupt, "{broken");
  const refused = config.writeUserDefault(corrupt, { enabled: false });
  assert.equal(refused.ok, false, "损坏文件必须拒绝写入，而不是把降级结果固化下来");
  assert.equal(fs.readFileSync(config.userConfigPath(corrupt), "utf8"), "{broken", "拒绝写入时不得改动原文件");

  const invalidDir = cleanAgentDir("invalid-write");
  const invalid = config.writeUserDefault(invalidDir, { minLevel: "loud" });
  assert.equal(invalid.ok, false);
  assert.equal(fs.existsSync(config.userConfigPath(invalidDir)), false, "非法值不应留下任何文件");
});

await step("C11b 复合事务用最新 raw 构建，批量删除一次完成，非法部分不写入", () => {
  const agentDir = cleanAgentDir("compound");
  const prior = { future: 8, rules: { runFailed: { enabled: false, level: "warning" }, compactFailed: { enabled: true } }, providers: [{ id: "terminal", type: "terminal", future: 3 }] };
  writeRawFile(agentDir, JSON.stringify(prior));
  const saved = config.writeUserDefault(agentDir, (raw) => {
    assert.equal(raw.future, 8);
    return { rules: { runFailed: { enabled: true }, compactFailed: { enabled: "bad" } } };
  });
  assert.equal(saved.ok, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(config.userConfigPath(agentDir), "utf8")), prior);
  const deleted = config.deleteUserDefault(agentDir, [
    { kind: "path", path: "rules.runFailed.enabled" }, { kind: "path", path: "rules.compactFailed.enabled" },
  ]);
  assert.equal(deleted.ok, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(config.userConfigPath(agentDir), "utf8")), { future: 8, rules: { runFailed: { level: "warning" } }, providers: prior.providers });
});

await step("C12 writeUserConfig：写全量快照，失败时不留临时文件也不改动原文件", () => {
  const agentDir = cleanAgentDir("snapshot");
  const written = config.writeUserConfig(agentDir, { version: 1, minLevel: "warning" });
  assert.equal(written.ok, true);
  const onDisk = JSON.parse(fs.readFileSync(config.userConfigPath(agentDir), "utf8"));
  assert.equal(onDisk.minLevel, "warning");
  assert.equal(onDisk.version, 1);
  assert.equal(onDisk.delivery.timeoutMs, config.defaultConfig().delivery.timeoutMs, "快照写盘会把其余字段写成当前默认值");

  const blockedRoot = path.join(TMP, "blocked");
  fs.mkdirSync(blockedRoot, { recursive: true });
  const blocker = path.join(blockedRoot, "not-a-dir");
  fs.writeFileSync(blocker, "x");
  const failed = config.writeUserConfig(path.join(blocker, "agent"), { enabled: false });
  assert.equal(failed.ok, false, "目录不可创建时必须以失败返回而不是抛异常");
  assert.match(failed.problems[0].message, /ENOTDIR|ENOENT|EEXIST/);
  assert.deepEqual(fs.readdirSync(blockedRoot), ["not-a-dir"], "失败后不得留下临时文件");
});

await step("C13 API 独立校验/降级、敏感值不进入错误说明", () => {
  const defaults = config.defaultConfig().api;
  assert.deepEqual(defaults, { enabled: false, url: "", secretEnv: "", headers: {}, includeLabels: false, timeoutMs: 5000, maxRetries: 1, queueLimit: 100 });
  for (const [key, value] of [["timeoutMs", 0], ["maxRetries", 11], ["queueLimit", 0], ["includeLabels", "true"]]) {
    assert.ok(errorPaths({ api: { [key]: value } }).includes(`api.${key}`));
  }
  assert.deepEqual(errorPaths({ api: { enabled: false, headers: { "X-Private": "private-value" } } }), []);
  const sensitive = merge({ api: { url: "https://user:private-password@example.invalid/?arbitrary=private-query", headers: { "X-Pi-Message-Id": "private-header" } } });
  assert.doesNotMatch(JSON.stringify(sensitive.errors), /private-password|private-query|private-header/);
  const dir = cleanAgentDir("api-isolation");
  writeRawFile(dir, JSON.stringify({ minLevel: "loud", api: { enabled: true, url: "http://127.0.0.1:1/hook" } }));
  const badNotification = config.loadConfig({ agentDir: dir });
  assert.equal(badNotification.degraded, true);
  assert.equal(badNotification.config.api.enabled, true, "显式合法 API 不被通知规则降级关闭");
  writeRawFile(dir, JSON.stringify({ version: 2, api: { enabled: true, url: "http://127.0.0.1:1/hook" } }));
  assert.equal(config.loadConfig({ agentDir: dir }).config.api.enabled, false, "未知配置版本不得外发 API");
});

fs.rmSync(TMP, { recursive: true, force: true });

for (const item of failures) {
  console.error(`\n[FAIL] ${item.name}\n${item.error instanceof Error ? item.error.stack ?? item.error.message : String(item.error)}`);
}

if (failures.length === 0) {
  console.log("\n通过：字段校验矩阵 / 降级 / 稀疏与原子写盘 全部断言成立。");
  process.exit(0);
} else {
  console.error(`\n失败：${failures.length} 项断言未通过。`);
  process.exit(1);
}
