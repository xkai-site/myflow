/**
 * Sparse patch helpers and settings helpers regression.
 *
 * These are the primitives behind the three value layers: the patch utilities merge a single saved
 * field into the raw user file, and the settings helpers answer "was this ever saved?" and "is this
 * candidate the current value?". They are pure functions, so no SDK, session or clock is needed.
 *
 * The end-to-end effects are covered elsewhere: the three-layer precedence and the fork rule in
 * test/host-lifecycle.integration.mjs (S1-S5), the rendered rows in test/settings-ui.integration.mjs.
 *
 *   MSYS_NO_PATHCONV=1 node test/settings-patch.test.mjs
 */

import assert from "node:assert/strict";
import { mergePatch } from "../src/patch.ts";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PLUGIN_DIR = fileURLToPath(new URL("..", import.meta.url));
const patch = await import(pathToFileURL(path.join(PLUGIN_DIR, "src", "patch.ts")).href);
const settings = await import(pathToFileURL(path.join(PLUGIN_DIR, "src", "settings.ts")).href);
import * as settingState from "../src/settings-state.ts";
import { effectiveConfig } from "../src/effective-config.ts";
import { mailTargetId } from "../src/mail/identity.ts";
import * as channels from "../src/channels.ts";
const config = await import(pathToFileURL(path.join(PLUGIN_DIR, "src", "config.ts")).href);
const uiModel = await import(pathToFileURL(path.join(PLUGIN_DIR, "src", "ui-model.ts")).href);

const failures = [];
async function step(name, run) {
  try {
    await run();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.log(`  ✗ ${name}`);
    console.log(`    ${error?.message ?? error}`);
  }
}

const defaultItems = settings.buildSettingItems(config.defaultConfig());
const itemOf = (id) => {
  const item = defaultItems.find((candidate) => candidate.id === id);
  assert.ok(item, `未知配置项: ${id}`);
  return item;
};

console.log("稀疏补丁与配置项助手专项回归：pi-notification");

await step("P1 isPlainObject / getPathValue / hasPath 的边界语义", () => {
  assert.equal(patch.isPlainObject({}), true);
  assert.equal(patch.isPlainObject({ a: 1 }), true);
  assert.equal(patch.isPlainObject([]), false, "数组不是普通对象");
  assert.equal(patch.isPlainObject(null), false);
  assert.equal(patch.isPlainObject("x"), false);
  assert.equal(patch.isPlainObject(5), false);

  assert.equal(patch.getPathValue({ a: { b: 2 } }, "a.b"), 2);
  assert.deepEqual(patch.getPathValue({ a: { b: 2 } }, "a"), { b: 2 }, "路径指向对象时返回该对象本身");
  assert.equal(patch.getPathValue({ a: { b: 2 } }, "a.b.c"), undefined, "路径过长时返回 undefined");
  assert.equal(patch.getPathValue({ a: 1 }, "a.b"), undefined, "中间层是标量时返回 undefined");
  assert.equal(patch.getPathValue({ a: [1] }, "a.0"), undefined, "中间层是数组时返回 undefined");
  assert.equal(patch.getPathValue(undefined, "a"), undefined);
  assert.equal(patch.getPathValue({ a: { b: null } }, "a.b"), null, "显式的 null 要如实返回");

  assert.equal(patch.hasPath({ a: { b: null } }, "a.b"), true);
  assert.equal(patch.hasPath({ a: {} }, "a.b"), false);
  assert.equal(patch.hasPath({ a: 1 }, "a.b"), false);
  assert.equal(patch.hasPath({}, "toString"), false, "继承属性不算已保存");
  assert.equal(patch.hasPath({ a: undefined }, "a"), true, "显式 undefined 仍算存在");
});

await step("P2 setPatchPath 逐层创建、覆盖已有值、绝不修改入参", () => {
  const original = { x: { y: 1 }, keep: true };
  const updated = patch.setPatchPath(original, "x.z", 2);
  assert.deepEqual(updated, { x: { y: 1, z: 2 }, keep: true });
  assert.deepEqual(original, { x: { y: 1 }, keep: true }, "入参必须保持不变");

  assert.deepEqual(patch.setPatchPath({}, "a.b.c", 3), { a: { b: { c: 3 } } });
  assert.deepEqual(patch.setPatchPath({ a: { b: 1 } }, "a.b", 2), { a: { b: 2 } }, "同名路径是覆盖而不是合并");
  const nested = patch.setPatchPath({ a: "scalar" }, "a.b", 1);
  assert.deepEqual(nested, { a: { b: 1 } }, "中间层不是对象时按需替换成对象");
});

await step("P3 mergePatch：数组整体替换、对象深合并、标量覆盖、引用不共享", () => {
  assert.deepEqual(patch.mergePatch({ a: [1, 2, 3] }, { a: [9] }), { a: [9] }, "数组是整体替换，不逐元素合并");
  assert.deepEqual(patch.mergePatch({ a: { b: 1, c: 2 } }, { a: { c: 3 } }), { a: { b: 1, c: 3 } });
  assert.deepEqual(patch.mergePatch({ a: { b: 1 } }, { a: null }), { a: null }, "null 覆盖整个对象");
  assert.deepEqual(patch.mergePatch({ a: { b: 1 } }, { a: 7 }), { a: 7 }, "标量覆盖整个对象");
  assert.deepEqual(patch.mergePatch({ a: 1 }, 5), { a: 1 }, "补丁不是对象时原样返回 base");
  assert.deepEqual(patch.mergePatch(5, { a: 1 }), { a: 1 }, "base 不是对象时以补丁为准");
  assert.deepEqual(patch.mergePatch({}, {}), {});

  const source = { a: { b: 1 }, list: [1] };
  const merged = patch.mergePatch({}, source);
  merged.a.b = 2;
  merged.list.push(2);
  assert.equal(source.a.b, 1, "嵌套对象不得与入参共享引用");
  assert.deepEqual(source.list, [1], "数组也不得与入参共享引用");
});

await step("P4 补丁不能替换结果的原型：__proto__ / constructor / prototype 一律丢弃", () => {
  const polluted = patch.mergePatch({}, JSON.parse('{"__proto__":{"polluted":1}}'));
  assert.equal(Object.getPrototypeOf(polluted), Object.prototype, "原型被替换：非自有属性会混进配置读取");
  assert.equal(polluted.polluted, undefined, "污染键泄漏到了合并结果");
  assert.deepEqual(Object.keys(polluted), [], "污染键不得作为字段落地");

  const nested = patch.mergePatch({ a: { b: 1 } }, { a: JSON.parse('{"__proto__":{"x":1}}') });
  assert.equal(Object.getPrototypeOf(nested.a), Object.prototype, "嵌套对象的原型同样不得被替换");
  assert.deepEqual(nested.a, { b: 1 }, "嵌套合并的其它字段必须保留");

  for (const key of ["constructor", "prototype"]) {
    const merged = patch.mergePatch({}, { [key]: { polluted: 1 } });
    assert.deepEqual(Object.keys(merged), [], `${key} 不得作为字段落地`);
    assert.equal(Object.prototype.polluted, undefined, `${key} 污染了全局原型`);
  }
});

await step("S1 overlay 形状防御：空 overlay 与非法条目", () => {
  assert.deepEqual(settingState.emptyOverlay(), { patch: {}, providers: {}, providerOptions: {} });
  assert.equal(settingState.isEmptyOverlay(settingState.emptyOverlay()), true);
  assert.equal(settingState.isEmptyOverlay({ patch: { enabled: false }, providers: {}, providerOptions: {} }), false);
  assert.equal(settingState.isEmptyOverlay({ patch: {}, providers: { terminal: false }, providerOptions: {} }), false);

  assert.equal(settingState.overlayFromEntry(undefined), undefined);
  assert.equal(settingState.overlayFromEntry(42), undefined);
  for (const value of [
    { providerOptions: { email: { authCode: "fake-session-private" } } },
    { patch: { providers: [{ id: "email", options: { nested: { password: "fake-session-private" } } }] } },
  ]) assert.equal(settingState.overlayFromEntry(value), undefined, "外部会话快照不得恢复邮箱凭据");
  assert.deepEqual(settingState.overlayFromEntry({ patch: {}, providers: {} }), { patch: {}, providers: {}, providerOptions: {} },
    "空快照是合法状态（已清空），必须保留以免 /reload 复活旧值");
  assert.deepEqual(settingState.overlayFromEntry({ patch: "broken", providers: { a: "yes", b: true } }), {
    patch: {},
    providers: { b: true },
    providerOptions: {},
  }, "非对象 patch 归一为空，字符串不能当作渠道开关");
});

function sessionSnapshot(data) {
  return { type: "custom", customType: settingState.SESSION_OVERLAY_ENTRY, data: { sessionId: "s", patch: {}, providers: {}, ...data } };
}

await step("渠道 ID 是动态键：允许敏感词和已有特殊 ID，值内的凭据字段仍拒绝且不进入新快照或诊断", () => {
  for (const id of ["secretary", "token", "credential-box", "password", "authCode", "__proto__", "constructor", "财务.通知"]) {
    const options = { from: "sender@example.org", transport: { type: "smtp", profile: "163" } };
    const disk = config.mergeConfig(config.defaultConfig(), { providers: [{ id, type: "email", options }] }, "user");
    assert.deepEqual(disk.errors, []);
    const item = settings.buildSettingItems(disk.config).find(row => row.id === `provider:${id}`);
    const overlay = settingState.applySettingPatch(settingState.emptyOverlay(), disk.config, item.patch(false));
    overlay.providerOptions = { [id]: { subjectPrefix: "[test]" } };
    const data = settingState.overlayEntryData("s", overlay, 1);
    assert.deepEqual(settingState.overlayFromEntry(data), overlay);
    const restored = settingState.restoreOverlayFromEntries([sessionSnapshot(data)], "s");
    const result = settingState.applyOverlay(disk.config, restored);
    const provider = result.config.providers.find(entry => entry.id === id);
    assert.equal(provider.enabled, false, id);
    assert.equal(provider.options.subjectPrefix, "[test]");
    for (const field of ["password", "authCode", "secret", "credential", "token"]) {
      const bad = { ...data, providerOptions: { [id]: { nested: [{ [field]: "fixture-private" }] } } };
      assert.equal(settingState.overlayFromEntry(bad), undefined);
      const safe = settingState.restoreOverlayFromEntries([sessionSnapshot(bad)], "s");
      assert.equal(safe.providers[id], false);
      assert.doesNotMatch(JSON.stringify([settingState.overlayEntryData("s", safe, 2), settingState.applyOverlay(disk.config, safe)]), /fixture-private/);
    }
  }
  assert.ok(settingState.validMailboxId("secretary"));
  assert.equal(settingState.validMailboxId("__proto__"), false);
});

await step("异常快照只从历史收紧开关，不复用旧的开启、账号或内容；新的完整空快照仍能清除覆盖", () => {
  const older = sessionSnapshot({ providers: { email: false, work: true }, patch: { content: { mode: "full" } } });
  const damaged = sessionSnapshot({ providers: { backup: "false" }, mailboxes: ["secretary", 42], patch: { minLevel: "warning" } });
  const foreign = sessionSnapshot({ sessionId: "fork", providers: { email: true } });
  const restored = settingState.restoreOverlayFromEntries([older, damaged, foreign], "s");
  assert.deepEqual(restored.providers, { email: false, work: false, backup: false });
  assert.deepEqual(restored.patch, { minLevel: "warning" });
  assert.deepEqual(restored.mailboxes, ["secretary"]);
  assert.match(restored.recoveryWarning, /快照/);
  for (const corrupt of [{ providers: [] }, { patch: null }, { providerOptions: "broken" }]) {
    const broken = sessionSnapshot(corrupt);
    const closed = settingState.restoreOverlayFromEntries([older, broken], "s");
    assert.equal(closed.patch.enabled, false);
    assert.equal(closed.providers.email, false);
    assert.equal(closed.providers.work, false);
    assert.match(closed.recoveryWarning, /关闭本对话通知/);
    assert.deepEqual(settingState.restoreOverlayFromEntries([older, broken, sessionSnapshot({})], "s"), settingState.emptyOverlay());
  }
});

await step("局部合并错误隔离：保留有效规则、渠道关闭及授权目标检查，不扩大路由或正文权限", () => {
  const options = { from: "a@example.org", transport: { type: "smtp", profile: "163" }, to: ["reader@example.org"] };
  const providers = ["email", "work", "other"].map(id => ({ id, type: "email", enabled: true, options }));
  const base = config.mergeConfig(config.defaultConfig(), { providers, content: { mode: "full" } }, "test").config;
  const overlay = {
    patch: { content: { mode: 42 }, rules: { runFailed: { channels: null }, runCompleted: { channels: ["other"] } } },
    providers: { email: false, work: { mailTarget: mailTargetId({ ...options, from: "b@example.org" }) } },
    providerOptions: { other: { subjectPrefix: "[ok]" } },
  };
  const result = settingState.applyOverlay(base, overlay);
  assert.equal(result.problems.length, 2);
  assert.equal(result.config.content.mode, "brief");
  assert.equal(result.config.rules.runFailed.enabled, false);
  assert.deepEqual(result.config.rules.runCompleted.channels, ["other"]);
  assert.deepEqual(result.config.providers.map(provider => provider.enabled), [false, false, true]);
  assert.equal(result.config.providers[2].options.subjectPrefix, "[ok]");
  assert.ok(base.providers.every(provider => provider.enabled));
  const added = { mailboxes: ["other"], providers: { other: { mailTarget: mailTargetId(options) } },
    providerOptions: { other: options }, patch: { rules: { runFailed: { channels: ["other"] } } } };
  const disk = { config: config.degradedConfig(), degraded: true, warnings: [] };
  const effective = effectiveConfig(disk, added, base, () => assert.fail("文件降级时不应读取邮箱凭据"));
  assert.deepEqual(effective.load.config.providers.filter(p => p.enabled).map(p => p.id), ["terminal"]);
});

await step("历史会话只拒绝无法核实的邮箱开启，保留关闭、非邮箱开关和其他设置", () => {
  const base = config.defaultConfig();
  const email = base.providers.find(provider => provider.id === "email");
  email.enabled = true;
  email.options.from = "sender@qq.com";
  email.options.to = ["reader@example.org"];
  base.providers.find(provider => provider.id === "terminal").enabled = false;
  for (const gate of [true, false, { mailTarget: "invalid" }]) {
    const restored = settingState.overlayFromEntry({ patch: { content: { mode: "full" } }, providers: { email: gate, terminal: true } });
    const applied = settingState.applyOverlay(base, restored);
    assert.equal(applied.config.providers.find(provider => provider.id === "email").enabled, false);
    assert.equal(applied.config.providers.find(provider => provider.id === "terminal").enabled, true);
    assert.equal(applied.config.content.mode, "full");
    assert.deepEqual(applied.problems, []);
    if (gate === true) assert.match(applied.warnings[0].message, /重新开启/);
  }
  assert.equal(email.enabled, true, "不得改写默认声明");
});

await step("S2 hasUserDefault / userDefaultValue：按路径存在性判断，不靠与出厂默认比较", () => {
  const modeItem = itemOf("content.mode");
  const providerItem = itemOf("provider:terminal");
  const minLevelItem = itemOf("minLevel");

  assert.equal(settingState.hasUserDefault(undefined, modeItem), false, "没有用户文件时未保存");
  assert.equal(settingState.hasUserDefault({}, modeItem), false);
  assert.equal(settingState.hasUserDefault({ content: {} }, modeItem), false);
  assert.equal(settingState.hasUserDefault({ content: { mode: "brief" } }, modeItem), true, "等于出厂默认的值只要被保存过也算保存过");
  assert.equal(settingState.userDefaultValue({ content: { mode: "brief" } }, modeItem), "brief");
  assert.equal(settingState.userDefaultValue({ content: {} }, modeItem), undefined);

  assert.equal(settingState.hasUserDefault({ providers: "terminal" }, providerItem), false, "providers 不是数组时视为未保存");
  assert.equal(settingState.hasUserDefault({ providers: [{ id: "terminal" }] }, providerItem), false, "条目里没有 enabled 就是未保存");
  assert.equal(settingState.hasUserDefault({ providers: [{ id: "terminal", enabled: false }] }, providerItem), true);
  assert.equal(settingState.userDefaultValue({ providers: [{ id: "terminal", enabled: false }] }, providerItem), false);
  assert.equal(settingState.userDefaultValue({ providers: [{ id: "other", enabled: false }] }, providerItem), undefined);

  assert.equal(settingState.hasUserDefault({ minLevel: "error" }, minLevelItem), true);
  assert.equal(settingState.userDefaultValue({ minLevel: "error" }, minLevelItem), "error");
  assert.equal(settingState.userDefaultValue({}, minLevelItem), undefined);
});

await step("S3 isCurrentValue / collectionValue：标量相等，集合按成员", () => {
  assert.equal(settings.isCurrentValue("enum", "brief", "brief"), true);
  assert.equal(settings.isCurrentValue("enum", "brief", "full"), false);
  assert.equal(settings.isCurrentValue("collection", ["a", "b"], "b"), true);
  assert.equal(settings.isCurrentValue("collection", ["a"], "b"), false);
  assert.equal(settings.isCurrentValue("collection", "b", "b"), false, "集合项要求数组，标量不算成员");
  assert.equal(settings.isCurrentValue("collection", undefined, "b"), false);

  assert.deepEqual(settings.collectionValue(["a"], "b"), ["a", "b"], "新成员追加到末尾，顺序稳定");
  assert.deepEqual(settings.collectionValue(["a", "b"], "a"), ["b"], "再次点击即移除");
  assert.deepEqual(settings.collectionValue(undefined, "a"), ["a"], "当前值不是数组时从空集合开始");
  assert.deepEqual(settings.collectionValue(["a"], "a"), [], "最后一个成员也能移除");
});

await step("S4 配置项契约：枚举项给出全部候选，时间项给出预设集", () => {
  assert.deepEqual(
    itemOf("minLevel").candidates(config.defaultConfig()).map((candidate) => candidate.value),
    ["info", "warning", "error"],
  );
  assert.equal(itemOf("quietHours.start").candidates(config.defaultConfig()).length, 7);
  assert.equal(settings.CUSTOM_ROW_LABEL, "自定义…", "custom 行标签是 UI 与测试共用的常量");
  assert.deepEqual(
    itemOf("quietHours.enabled").candidates(config.defaultConfig()).map((candidate) => candidate.value),
    [true, false],
  );
});

await step("S5 中文化只改展示：值/配置键不变，阈值与规则严重程度使用不同文案", () => {
  const labels = (id) => itemOf(id).candidates(config.defaultConfig()).map((candidate) => candidate.label);
  // Values stay the enum ids; only the labels are translated.
  assert.deepEqual(labels("minLevel"), ["所有等级", "警告及错误", "仅错误"], "通知门槛应表达“及以上”");
  assert.deepEqual(labels("rules.runFailed.level"), ["提示", "警告", "错误"], "规则严重程度用常见日志等级名");
  assert.ok(!defaultItems.some((item) => item.id === "rules.toolFailed.mode"));
  assert.ok(!defaultItems.some((item) => item.id === "rules.waitingForUser.kinds"));
  assert.deepEqual(labels("quietHours.exceptLevels"), ["提示", "警告", "错误"]);
  assert.deepEqual(itemOf("content.mode").candidates(config.defaultConfig()).map(({ value }) => value), ["brief", "full"]);
  assert.deepEqual(defaultItems.filter((item) => item.group === "内容").map((item) => item.id), ["content.mode"]);
  assert.deepEqual(labels("provider:terminal"), ["开启", "关闭"]);

  // format() is the single display path: parent rows, detail rows and the summary all read it.
  assert.equal(itemOf("minLevel").format("error"), "仅错误");
  assert.equal(itemOf("rules.runFailed.level").format("error"), "错误");
  assert.equal(itemOf("content.mode").format("full"), "完整");
  const channels = itemOf("rules.runCompleted.channels");
  assert.equal(channels.format(["terminal", "hook"]), "本机通知、hook", "未知或自定义渠道仍保留原名");
  assert.deepEqual(channels.candidates(config.defaultConfig()).map((candidate) => candidate.value), ["terminal", "email"], "显示名变化不得改动存储 ID");
  assert.deepEqual(channels.candidates(config.defaultConfig()).map((candidate) => candidate.label), ["本机通知", "邮箱通知"]);
  assert.equal(itemOf("quietHours.exceptLevels").format(["error"]), "错误");
  assert.equal(itemOf("provider:terminal").format(false), "关闭");
  assert.equal(itemOf("content.mode").format(undefined), "—");
});

await step("S6 JSON-only 参数不出现在 TUI 表；保留时间校验", () => {
  for (const id of ["coalesce.windowMs", "delivery.timeoutMs", "delivery.maxRetries", "shutdownFlushMs", "rules.toolFailed.threshold"]) {
    assert.ok(!defaultItems.some((item) => item.id === id));
  }
  assert.equal(itemOf("quietHours.start").inputHint, "HH:MM（00:00–23:59）");
  assert.equal(itemOf("quietHours.start").parseInput("25:00").ok, false);
});

await step("S7 来源按 overlay 存在性判定：false / 空集合 / 与默认同值都算“已覆盖”", () => {
  const boolItem = itemOf("quietHours.enabled");
  const channelsItem = itemOf("rules.runCompleted.channels");
  const minLevelItem = itemOf("minLevel");

  // false is a value, not “no override”: comparing values would misreport it as inherited.
  assert.equal(settingState.sessionOverrideValue({ patch: { quietHours: { enabled: false } }, providers: {} }, boolItem), false);
  assert.equal(settingState.sessionOverrideValue({ patch: {}, providers: {} }, boolItem), undefined);
  // An empty collection is still an explicit choice.
  assert.deepEqual(
    settingState.sessionOverrideValue({ patch: { rules: { runCompleted: { channels: [] } } }, providers: {} }, channelsItem),
    [],
  );
  assert.equal(settingState.sessionOverrideValue({ patch: { rules: {} }, providers: {} }, channelsItem), undefined);
  // Same value as the user default: presence decides, so it still counts as a conversation override.
  assert.equal(settingState.sessionOverrideValue({ patch: { minLevel: "info" }, providers: {} }, minLevelItem), "info");
  assert.equal(settingState.sessionOverrideValue({ patch: { minLevel: "error" }, providers: {} }, minLevelItem), "error");

  // Channel switches live in the provider map, and a false switch is a real override.
  const terminal = itemOf("provider:terminal");
  assert.equal(settingState.sessionOverrideValue({ patch: {}, providers: { terminal: false } }, terminal), false);
  assert.equal(settingState.sessionOverrideValue({ patch: {}, providers: { terminal: true } }, terminal), true);
  assert.equal(settingState.sessionOverrideValue({ patch: {}, providers: {} }, terminal), undefined);
});

await step("S8 渠道内置缺省：开关缺省为开启；定义来源看用户文件，不看同名 id", () => {
  const terminal = itemOf("provider:terminal");
  assert.equal(settingState.builtinDefaultValue(terminal), true, "渠道开关的内置缺省是开启");
  assert.equal(settingState.builtinDefaultValue(itemOf("minLevel")), "info");
  assert.equal(settingState.builtinDefaultValue(itemOf("content.mode")), "brief");
  // Definition origin: the user file is the only layer that can provide a definition besides the
  // factory defaults, so a same-named user entry still means “user-provided”.
  assert.equal(settingState.providerDefinitionSource(terminal, undefined), "default");
  assert.equal(settingState.providerDefinitionSource(terminal, { providers: [{ id: "terminal", type: "webhook" }] }), "user");
  assert.equal(settingState.providerDefinitionSource(terminal, { providers: "broken" }), "default");

  const customConfig = config.defaultConfig();
  customConfig.providers = [{ id: "team.myhook", type: "debug", enabled: false, options: {} }];
  const custom = settings.buildSettingItems(customConfig).find((item) => item.providerId === "team.myhook");
  assert.ok(custom, "自定义渠道项缺失");
  assert.equal(settingState.providerDefinitionSource(custom, undefined), "default", "用户文件没写就按出厂默认处理");
  assert.equal(settingState.providerDefinitionSource(custom, { providers: [{ id: "team.myhook" }] }), "user");
  // The switch itself still has a built-in default of on, matching checkProviders.
  assert.equal(settingState.builtinDefaultValue(custom), true, "自定义渠道的开关内置缺省仍为开启");

  // A dotted id is addressed as a whole (array lookup / overlay map key), never split as a path.
  assert.equal(custom.userPath, "providers.team.myhook.enabled");
  assert.equal(settingState.hasUserDefault({ providers: [{ id: "team.myhook", enabled: false }] }, custom), true);
  assert.equal(settingState.userDefaultValue({ providers: [{ id: "team.myhook", enabled: false }] }, custom), false);
  assert.equal(settingState.hasUserDefault({ providers: [{ id: "team.my", enabled: false }] }, custom), false);
  assert.equal(settingState.sessionOverrideValue({ patch: {}, providers: { "team.myhook": false } }, custom), false);
  assert.equal(settingState.sessionOverrideValue({ patch: {}, providers: { team: true } }, custom), undefined);

  // Prototype members are not overrides: ids like `toString` / `constructor` must be read as own keys.
  const weirdConfig = config.defaultConfig();
  weirdConfig.providers = [
    { id: "toString", type: "debug", enabled: true, options: {} },
    { id: "constructor", type: "debug", enabled: true, options: {} },
  ];
  const weirdItems = settings.buildSettingItems(weirdConfig);
  for (const id of ["toString", "constructor"]) {
    const weird = weirdItems.find((item) => item.providerId === id);
    assert.ok(weird, `缺少渠道项 ${id}`);
    assert.equal(settingState.sessionOverrideValue({ patch: {}, providers: {} }, weird), undefined, `${id} 不得把原型成员当覆盖`);
    assert.equal(settingState.sessionOverrideValue({ patch: {}, providers: { [id]: false } }, weird), false);
  }
});

await step("S9 渠道用户文件补丁：只改目标 enabled，保留 options/未知字段/其他渠道", () => {
  const raw = {
    providers: [
      { id: "terminal", type: "terminal", enabled: true, options: {} },
      { id: "debug", type: "debug", enabled: true, options: { url: "https://example.invalid/hook" }, note: "keep-me" },
    ],
  };
  const patched = settingState.channelUserFilePatch(raw, "terminal", "terminal", false);
  assert.deepEqual(patched, {
    providers: [
      { id: "terminal", type: "terminal", enabled: false, options: {} },
      { id: "debug", type: "debug", enabled: true, options: { url: "https://example.invalid/hook" }, note: "keep-me" },
    ],
  }, `只应改目标渠道的 enabled: ${JSON.stringify(patched)}`);
  // 数组是整体替换的字段，补丁必须带完整数组。
  assert.equal(Array.isArray(patched.providers), true);
  // 入参保持不变（不把别的渠道的本对话选择/options 当输入改掉）。
  assert.equal(raw.providers[0].enabled, true);
  assert.equal(raw.providers[1].enabled, true);

  // 只存在于出厂默认的渠道：新增最小条目，不复制出厂 options。
  assert.deepEqual(
    settingState.channelUserFilePatch(undefined, "terminal", "terminal", false),
    { providers: [{ id: "terminal", type: "terminal", enabled: false }] },
  );
  // providers 不是数组时按空数组重建为合法数组。
  assert.deepEqual(
    settingState.channelUserFilePatch({ providers: "broken" }, "terminal", "terminal", false),
    { providers: [{ id: "terminal", type: "terminal", enabled: false }] },
  );
  // 目标不在用户文件里时只追加，不重写已有条目。
  const appended = settingState.channelUserFilePatch({ providers: [{ id: "debug", enabled: true, options: { tag: 1 } }] }, "terminal", "terminal", false);
  assert.deepEqual(appended, {
    providers: [
      { id: "debug", enabled: true, options: { tag: 1 } },
      { id: "terminal", type: "terminal", enabled: false },
    ],
  });
});

await step("S10 恢复清空最后一个 overlay：空快照仍然被认作有效快照（不复活旧值）", () => {
  const entry = (sessionId, patch) => ({
    type: "custom",
    customType: settingState.SESSION_OVERLAY_ENTRY,
    data: { sessionId, patch, providers: {} },
  });
  const entries = [entry("s", { minLevel: "error" }), entry("s", {})];
  assert.deepEqual(
    settingState.restoreOverlayFromEntries(entries, "s"),
    { patch: {}, providers: {}, providerOptions: {} },
    "最后一条空快照表示已清空，不能被忽略而恢复成 error",
  );
});

await step("历史会话覆盖仅清理废弃内容字段，保留明确选择和其它覆盖", () => {
  const legacy = { sessionId: "s", patch: { content: { includeAssistantExcerpt: true, maxMessageChars: "bad" },
    channels: ["email"], rules: { runFailed: { channels: [] } } }, providers: { terminal: false } };
  const entry = { type: "custom", customType: settingState.SESSION_OVERLAY_ENTRY, data: legacy };
  const overlay = settingState.restoreOverlayFromEntries([entry], "s");
  assert.deepEqual(overlay.patch, { channels: ["email"], rules: { runFailed: { channels: [] } } });
  assert.deepEqual(overlay.providers, { terminal: false });
  assert.equal(settingState.applyOverlay(config.defaultConfig(), overlay).config.content.mode, "brief");

  const item = itemOf("content.mode");
  const updated = settingState.applySettingPatch(overlay, config.defaultConfig(), item.patch("full"));
  const saved = settingState.overlayEntryData("s", updated, 1);
  assert.deepEqual(saved.patch, { ...overlay.patch, content: { mode: "full" } });
  assert.deepEqual(settingState.overlayFromEntry(saved), updated);
  assert.deepEqual(settingState.clearItemOverride(updated, item), overlay);
});

await step("S11 removePath：删除单项并剪空祖先，保留旁支，缺失即幂等零变化", () => {
  assert.deepEqual(patch.removePath({ quietHours: { enabled: true, start: "22:00" } }, "quietHours.enabled"),
    { quietHours: { start: "22:00" } }, "应删除单项并保留兄弟字段");
  assert.deepEqual(patch.removePath({ content: { mode: "full" } }, "content.mode"), {}, "删空祖先对象");
  assert.deepEqual(patch.removePath({ content: { mode: "full" }, coalesce: { windowMs: 0 } }, "content.mode"),
    { coalesce: { windowMs: 0 } }, "旁支必须保留");
  assert.deepEqual(patch.removePath({}, "content.mode"), {}, "缺失路径是零变化");
  assert.deepEqual(patch.removePath(undefined, "enabled"), {}, "没有用户文件时结果是空对象");
  const source = { content: { mode: "full" } };
  patch.removePath(source, "content.mode");
  assert.deepEqual(source, { content: { mode: "full" } }, "入参不得被修改");
});

await step("S12 removeArrayEntryField：按 provider id 删一个字段，保留定义/options/未知字段/其它渠道", () => {
  const raw = {
    providers: [
      { id: "terminal", type: "terminal", enabled: false, options: {} },
      { id: "debug", type: "debug", enabled: false, options: { url: "https://example.invalid" }, note: "keep" },
    ],
  };
  assert.deepEqual(patch.removeArrayEntryField(raw, "providers", "terminal", "enabled"), {
    providers: [
      { id: "terminal", type: "terminal", options: {} },
      { id: "debug", type: "debug", enabled: false, options: { url: "https://example.invalid" }, note: "keep" },
    ],
  });
  assert.equal(raw.providers[0].enabled, false, "入参不得被修改");
  assert.deepEqual(patch.removeArrayEntryField({ providers: "broken" }, "providers", "terminal", "enabled"), { providers: "broken" }, "非数组时零变化");
  assert.deepEqual(patch.removeArrayEntryField({}, "providers", "terminal", "enabled"), {}, "缺失即零变化");
});

await step("S13 clearItemOverride：只清目标项的本对话覆盖（普通字段/渠道都支持）", () => {
  const minLevel = itemOf("minLevel");
  const terminal = itemOf("provider:terminal");
  assert.deepEqual(
    settingState.clearItemOverride({ patch: { minLevel: "error", enabled: false }, providers: {}, providerOptions: {} }, minLevel),
    { patch: { enabled: false }, providers: {}, providerOptions: {} },
  );
  assert.deepEqual(
    settingState.clearItemOverride({ patch: {}, providers: { terminal: false, debug: true }, providerOptions: {} }, terminal),
    { patch: {}, providers: { debug: true }, providerOptions: {} },
  );
});

await step("S14 复合项保存有效混合状态，不统一、不泄漏其他会话字段", () => {
  const current = config.defaultConfig();
  current.rules.compactFailed.enabled = false;
  current.content.mode = "full";
  const item = itemOf("reminders.failed");
  assert.equal(item.read(current), "mixed");
  const saved = settingState.settingUserFilePatch({}, current, settingState.settingSnapshot(item, current));
  assert.deepEqual(saved, { rules: { runFailed: { enabled: true }, compactFailed: { enabled: false } } });
  const next = settingState.applySettingPatch(settingState.emptyOverlay(), current, item.patch(false));
  assert.equal(settingState.applyOverlay(current, next).config.rules.runFailed.enabled, false);
  assert.equal(settingState.clearItemOverride(next, item).patch.rules, undefined);
});

await step("S15 接收多选只修改路由，保存和恢复不改变独立渠道开关", () => {
  const current = config.defaultConfig();
  const item = itemOf("channels");
  let overlay = settingState.applySettingPatch(settingState.emptyOverlay(), current, item.patch(["terminal", "email"]));
  let effective = settingState.applyOverlay(current, overlay).config;
  assert.equal(effective.providers.find((p) => p.id === "email").enabled, false);
  assert.deepEqual(effective.channels, ["terminal", "email"]);
  assert.equal(effective.rules.runFailed.channels, "inherit");
  overlay = settingState.applySettingPatch(overlay, effective, itemOf("provider:email").patch(false));
  const restored = settingState.clearItemOverride(overlay, item);
  assert.equal(restored.providers.email, false, "专业页显式禁用归属于自身");
  assert.equal(restored.patch.channels, undefined);
  effective = settingState.applyOverlay(current, overlay).config;
  const raw = { providers: [{ id: "email", type: "email", options: { from: "saved@qq.com" }, future: 7 }] };
  const saved = settingState.settingUserFilePatch(raw, effective, settingState.settingSnapshot(item, effective));
  assert.deepEqual(saved, { channels: ["terminal", "email"] }, "Ctrl+S 只保存路由，不夹带渠道开关或地址");
  assert.equal(raw.providers[0].options.from, "saved@qq.com");
  assert.equal(raw.providers[0].future, 7);
  const roundTrip = settingState.overlayFromEntry(settingState.overlayEntryData("s", overlay, 1));
  assert.deepEqual(roundTrip, overlay);
});

await step("S16 显式归一只修改六个 channels；旧元数据不猜测归属", () => {
  const item = itemOf("routes.unify");
  const overlay = settingState.applySettingPatch({ ...settingState.emptyOverlay(), patch: { rules: { runFailed: { enabled: false, level: "warning", channels: [] } } } }, config.defaultConfig(), item.patch("inherit"));
  assert.equal(overlay.patch.rules.runFailed.enabled, false);
  assert.equal(overlay.patch.rules.runFailed.level, "warning");
  assert.equal(Object.keys(overlay.patch.rules).length, 6);
  assert.equal(overlay.patch.rules.runFailed.channels, "inherit");
  assert.deepEqual(settingState.clearItemOverride(overlay, item).patch, { rules: { runFailed: { enabled: false, level: "warning" } } });
  const legacy = { ...settingState.emptyOverlay(), providers: { email: true } };
  assert.equal(settingState.clearItemOverride(legacy, itemOf("channels")).providers.email, true);
});

await step("S17 邮箱批量补丁只写已审查叶字段，不快照无关渠道/API/显式例外", () => {
  const raw = { providers: [{ id: "terminal", type: "terminal", enabled: true, options: {} }, { id: "debug", type: "debug", enabled: true, options: { tag: "keep" }, future: 7 }],
    api: { enabled: false }, rules: { runFailed: { channels: [] } } };
  const base = config.mergeConfig(config.defaultConfig(), raw, "test").config;
  const items = settings.buildSettingItems(base);
  const find = (id) => items.find((item) => item.id === id);
  let overlay = settingState.emptyOverlay();
  for (const [id, value] of [["channels", ["terminal", "email"]], ["provider:email:from", "fake@qq.com"], ["provider:terminal", false], ["provider:debug", false]]) {
    overlay = settingState.applySettingPatch(overlay, base, find(id).patch(value));
  }
  const current = settingState.applyOverlay(base, overlay).config;
  const pending = uiModel.pendingSettings(current, raw, (item) => settingState.sessionOverrideValue(overlay, item), "email");
  assert.deepEqual(pending.map((item) => item.id), ["channels", "provider:email:from"]);
  const patch = settingState.settingUserFilePatch(raw, current, settingState.pendingPatch(pending, current));
  assert.deepEqual(patch.channels, ["terminal", "email"]);
  assert.equal(patch.providers.find((provider) => provider.id === "debug").enabled, true);
  assert.deepEqual(patch.providers.find((provider) => provider.id === "debug").options, { tag: "keep" });
  assert.equal(patch.providers.find((provider) => provider.id === "debug").future, 7);
  assert.equal(patch.providers.find((provider) => provider.id === "terminal").enabled, true, "不能固化其它已选渠道开关");
  assert.equal(patch.api, undefined); assert.equal(patch.rules, undefined);
  assert.deepEqual(mergePatch(raw, patch).rules.runFailed.channels, []);
});

await step("S18 渠道 id 与原型成员同名时，其他渠道覆盖不会被整批丢弃", () => {
  const base = config.mergeConfig(config.defaultConfig(), { providers: [
    { id: "constructor", type: "debug", enabled: true },
    { id: "toString", type: "debug", enabled: true },
    { id: "terminal", type: "terminal", enabled: true },
  ] }, "test").config;
  const overlay = { ...settingState.emptyOverlay(), providers: { terminal: false } };
  const result = settingState.applyOverlay(base, overlay);
  assert.deepEqual(result.problems, []);
  assert.equal(result.config.providers.find((provider) => provider.id === "terminal").enabled, false);
  for (const id of ["constructor", "toString"]) assert.equal(result.config.providers.find((provider) => provider.id === id).enabled, true);
  assert.equal(base.providers.find((provider) => provider.id === "terminal").enabled, true);
});

for (const item of failures) {
  console.error(`\n[FAIL] ${item.name}\n${item.error?.stack ?? item.error}`);
}

if (failures.length === 0) {
  console.log("\n通过：补丁语义 / overlay 形状 / 用户默认存在性 / 候选值 全部断言成立。");
  process.exit(0);
} else {
  console.error(`\n失败：${failures.length} 项断言未通过。`);
  process.exit(1);
}
