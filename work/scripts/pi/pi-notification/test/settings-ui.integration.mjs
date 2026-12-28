/** Keyboard/visual task regression for the simplified UI. Temp JSON, fake vault and fake deliveries only. */
import "./fixtures/isolate-keyring.cjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { resolvePiPackageEntry, resolveSdkEntry } from "./sdk-path.ts";
const sdkEntry = resolveSdkEntry();
const { createJiti } = createRequire(sdkEntry)("jiti");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "notify-ui-"));
const cleanup = () => fs.rmSync(tmp, { recursive: true, force: true });
// Imports can fail before the test body's finally. Never leave a shared or persistent cache.
process.once("exit", cleanup);
const jiti = createJiti(import.meta.url, { moduleCache: false, fsCache: path.join(tmp, "jiti"), alias: {
  "@earendil-works/pi-coding-agent": sdkEntry,
  "@earendil-works/pi-ai": resolvePiPackageEntry("@earendil-works/pi-ai", { sdkEntry }),
  "@earendil-works/pi-tui": resolvePiPackageEntry("@earendil-works/pi-tui", { sdkEntry }),
} });
const tui = await jiti.import("@earendil-works/pi-tui");
const { getThemeByName } = await jiti.import(path.join(path.dirname(sdkEntry), "modes/interactive/theme/theme.js"));
const plain = (text) => text.replace(/\x1b\[[0-9;]*m/g, "");
const config = await jiti.import("../src/config.ts");
const settings = await jiti.import("../src/settings.ts");
const settingState = await jiti.import("../src/settings-state.ts");
const channels = await jiti.import("../src/channels.ts");
const model = await jiti.import("../src/ui-model.ts");
const { createQqCredentials, CredentialStoreError } = await jiti.import("../src/mail/credentials.ts");
const { systemCredentialStore } = await jiti.import("../src/infrastructure/keyring.ts");
const { createEmailNotifier } = await jiti.import("../src/providers/email.ts");
const { createSmtpSender } = await jiti.import("../src/mail/smtp.ts");
const { resolveMailTarget } = await jiti.import("../src/mail/profiles.ts");
const { createRegistry } = await jiti.import("../src/providers/registry.ts");
const { createSettingsHost } = await jiti.import("../src/settings-actions.ts");
const { NotifySettingsComponent } = await jiti.import("../src/ui.ts");
const { createService } = await jiti.import("../src/service.ts");
const { evaluateRunOutcome } = await jiti.import("../src/rules.ts");
const K = { up: "\x1b[A", down: "\x1b[B", enter: "\r", esc: "\x1b", space: " ", save: "\x13", test: "\x14", reload: "\x12", status: "\x0f" };
let serial = 0, passed = 0;
const failures = [];
async function step(name, run) { try { await run(); passed++; console.log(`  ✓ ${name}`); } catch (error) { failures.push({ name, error }); console.error(`  ✗ ${name}: ${error.stack}`); } }
function harness(raw, options = {}) {
  const dir = path.join(tmp, String(++serial));
  fs.mkdirSync(path.dirname(config.userConfigPath(dir)), { recursive: true });
  if (raw !== undefined) fs.writeFileSync(config.userConfigPath(dir), JSON.stringify(raw));
  let overlay = settingState.emptyOverlay(), done = false, renders = 0;
  const calls = { set: [], save: [], test: [], reload: 0, credential: [], unsubscribe: 0 };
  const effective = () => settingState.applyOverlay(config.loadConfig({ agentDir: dir }).config, overlay).config;
  const host = {
    emailDeclaredEnabled: (id = "email") => effective().providers.some((p) => p.id === id && p.enabled),
    config: effective, userRaw: () => config.readUserConfigRaw(dir).raw,
    runtimeState: () => ({ degraded: config.loadConfig({ agentDir: dir }).degraded, configError: config.loadConfig({ agentDir: dir }).errors.length > 0, quiet: options.quiet, terminalIssue: options.terminalIssue, channelIssues: options.channelIssues }),
    saveChanges(items) {
      calls.save.push(...items.map((item) => item.id));
      const current = effective();
      const result = config.writeUserDefault(dir, (raw) => settingState.settingUserFilePatch(raw, current, settingState.pendingPatch(items, current)));
      return { ok: result.ok, message: result.ok ? `已保存 ${items.length} 项为以后默认` : "批量保存失败：文件未改动" };
    },
    sessionOverride: (item) => settingState.sessionOverrideValue(overlay, item),
    restrictions: () => options.restrictions ?? [],
    setValue(item, value) {
      calls.set.push({ id: item.id, value });
      const next = settingState.applySettingPatch(overlay, effective(), item.patch(value));
      const checked = settingState.applyOverlay(config.loadConfig({ agentDir: dir }).config, next);
      if (checked.problems.length) return { ok: false, message: "输入有误，未应用" };
      overlay = next;
      return { ok: true, message: "已应用，仅本对话；Ctrl+S 保存为以后默认" };
    },
    channelActivation: (id) => channels.channelActivation(effective(), id, !!options.vault?.value, options.channelIssues),
    enableChannel(id) {
      const plan = host.channelActivation(id);
      if (plan.kind !== "ready") return { ok: false, message: "无法开启" };
      const item = settings.buildSettingItems(effective()).find((item) => item.providerId === id && !item.providerOptionPath);
      const patch = { kind: "compound", operations: [{ kind: "providers", id, value: true },
        ...(plan.addUnified ? [{ kind: "path", path: "channels", value: [...effective().channels, id] }] : [])] };
      overlay = settingState.applySettingPatch(overlay, effective(), patch);
      calls.set.push({ id: item.id, value: true });
      return { ok: true, message: "" };
    },
    saveDefault(item) {
      calls.save.push(item.id);
      const current = effective();
      const result = config.writeUserDefault(dir, (raw) => settingState.settingUserFilePatch(raw, current, settingState.settingSnapshot(item, current)));
      return { ok: result.ok, message: result.ok ? "已保存为以后默认，其他修改未保存" : "保存失败，文件未改动" };
    },
    followUserDefault(item) { overlay = settingState.clearItemOverride(overlay, item); return { ok: true, message: "已使用以后默认" }; },
    restoreBuiltinDefault(item) {
      const result = config.deleteUserDefault(dir, settingState.itemRemovals(item, effective(), overlay));
      if (result.ok) overlay = settingState.clearItemOverride(overlay, item);
      return { ok: result.ok, message: result.ok ? "已恢复初始设置" : "恢复失败" };
    },
    itemScope: (item) => item.paths ? [item.label] : [item.label],
    credentialState: () => options.vault?.value
      ? { source: "vault", state: "configured", revision: calls.credential.length, message: "已保存于本机凭据库" }
      : { source: "missing", state: "missing", revision: calls.credential.length, message: "未配置授权码" },
    credentialManagementIssue: () => options.canManageCredentials === false ? {
      code: "service_unavailable", stage: "connect", message: "系统凭据服务不可用。可通过 PI_NOTIFY_QQ_SMTP_AUTH_CODE 注入。",
    } : undefined,
    localCredentialState: () => host.credentialState(),
    prepareCredentialSave() {
      const issue = host.credentialManagementIssue();
      return issue ? { kind: "blocked", issue } : { kind: "direct", save: (value) => host.saveCredential(value) };
    },
    saveCredential(value) { options.vault.value = value; calls.credential.push("save"); return { ok: true, message: "已保存授权码" }; },
    deleteCredential() { delete options.vault.value; calls.credential.push("delete"); return { ok: true, message: "已移除授权码" }; },
    openQqSettings: () => ({ ok: true, message: "请打开或复制 https://mail.qq.com/ 获取 SMTP 授权码。" }),
    test(channels, onProgress) {
      calls.test.push({ channels, onProgress });
      if (options.immediateTest) options.immediateTest(onProgress);
      return { ok: true, message: "已排队，尚未发送", unsubscribe: () => { calls.unsubscribe++; } };
    },
    testEmail(onProgress, id = "email") { return host.test([id], onProgress); },
    completeConnection(plan, secret, from, id) {
      const result = plan.save(secret);
      const item = settings.buildSettingItems(effective()).find((entry) => entry.id === `provider:${id}:from`);
      return result.ok && from && item.read(effective()) !== from ? host.setValue(item, from) : result;
    },
    reload() { calls.reload++; return { ok: true, message: "已重读，保留本对话修改" }; },
    statusLines: () => ["状态与诊断", ...Array.from({ length: 24 }, (_, i) => `诊断行 ${i}`)],
    preview: () => ({ ok: true, message: "示例，不会发送", lines: ["已完成 [2分35秒，$0.0246] - 示例会话", "固定数据，不读取真实回复"] }),
  };
  if (options.credentials) Object.assign(host, {
    credentialState: options.credentials.status, credentialManagementIssue: options.credentials.managementIssue,
    localCredentialState: options.credentials.localStatus, prepareCredentialSave: options.credentials.prepareSave,
    saveCredential: options.credentials.save, deleteCredential: options.credentials.delete,
  });
  if (options.realActions) {
    const credentials = options.credentials ?? createQqCredentials({ check() {},
      get: () => options.vault?.value, set(value) { options.vault.value = value; }, delete() { delete options.vault.value; } }, () => undefined);
    const application = createSettingsHost({ credentials, credentialsFor: options.credentialsFor, config: effective, declared: effective, configLoad: () => config.loadConfig({ agentDir: dir }),
      agentDir: () => dir, log: { log() {}, record() {} }, sessionId: () => "fake-ui", isSilenced: () => false,
      service() { throw new Error("Settings interactions must not access delivery service"); }, reload() {},
      overlay: () => overlay, setOverlay(next) { overlay = next; }, userRaw: host.userRaw });
    for (const name of ["channelActivation", "enableChannel", "setValue", "saveDefault", "saveChanges", "followUserDefault", "restoreBuiltinDefault", "preview",
      "configureEmail", "completeConnection", "credentialStorage", "selectCredentialStorage", "prepareCredentialSave", "localCredentialState"]) host[name] = application[name];
    if (options.credentialsFor) host.credentialState = application.credentialState;
    if (application.credentialStorage || options.credentialsFor) {
      host.saveCredential = application.saveCredential;
      host.deleteCredential = application.deleteCredential;
    }
  }
  const bindings = { "tui.select.up": K.up, "tui.select.down": K.down, "tui.select.confirm": K.enter, "tui.select.cancel": K.esc, "tui.select.pageUp": "\x1b[5~", "tui.select.pageDown": "\x1b[6~" };
  const component = new NotifySettingsComponent({ host, theme: options.theme ?? { fg: (_, text) => text, bold: (text) => text },
    keybindings: { matches: (data, key) => bindings[key] === data }, requestRender: () => { renders++; }, done: () => { done = true; } });
  return { host, component, calls, dir, state: () => component.debugState(), press: (key) => component.handleInput(key),
    frame: (width = 80) => component.render(width), raw: host.userRaw, overlay: () => overlay, done: () => done, renders: () => renders };
}
const focusedLine = (h) => h.frame().find((line) => line.startsWith("→ ")) ?? "";
function focus(h, label) {
  const matches = (row) => {
    const text = row.replace(/^(?:→ |  )[✓ ]*\s*/, "");
    return text === label || text.startsWith(`${label}  `) || text.startsWith(`${label} ›`);
  };
  let seenFirst = Infinity, seenLast = 0;
  let remaining = 100;
  let frame;
  while (true) {
    frame = h.frame().map(plain);
    const focused = frame.findIndex((line) => line.startsWith("→ "));
    if (focused < 0) break;
    if (matches(frame[focused])) return;

    // Menu and candidate rows share the focus column. The home section heading is not a row.
    let first = focused, end = focused + 1;
    while (frame[first - 1]?.startsWith("  ")) first--;
    while (frame[end]?.startsWith("  ")) end++;
    const rows = frame.slice(first, end);
    const heading = frame[0] === "通知设置" ? rows.indexOf("  接收方式") : -1;
    if (heading >= 0) rows.splice(heading, 1);
    const offset = rows.findIndex((line) => line.startsWith("→ "));
    let target = rows.findIndex(matches);
    if (target < 0) {
      // The range locates the visible rows even when labels repeat or are truncated.
      // No range means the entire list is visible. Otherwise advance just past inspected rows.
      const range = /^(\d+)–(\d+)\/(\d+)$/.exec(frame[end] ?? "");
      if (!range) break;
      const [, start, last, total] = range.map(Number);
      if (last - start + 1 !== rows.length) break;
      seenFirst = Math.min(seenFirst, start);
      seenLast = Math.max(seenLast, last);
      if (seenFirst > 1) target = seenFirst - 1 - start;
      else if (seenLast < total) target = seenLast + 1 - start;
      else break;
    }
    const delta = target - offset;
    const distance = Math.abs(delta);
    if (distance === 0 || distance > remaining) break;
    const key = delta < 0 ? K.up : K.down;
    for (let i = 0; i < distance; i++) h.press(key);
    remaining -= distance;
  }
  assert.fail(`Missing visible option ${label}:\n${frame.join("\n")}`);
}
function row(h, label, open = false) { focus(h, label); if (open) h.press(K.enter); }
function home(h) {
  for (let i = 0; i < 20 && h.frame()[0] !== "通知设置"; i++) h.press(K.esc);
  assert.equal(h.frame()[0], "通知设置");
}

function searchItem(h, id) {
  home(h); h.press("/"); h.press(id); h.press(K.enter);
}
function confirm(h) {
  assert.match(h.frame().join(""), /↑↓ 选择.*Enter 确认/);
  h.press(K.down); h.press(K.enter);
}
function choose(h, label) { row(h, label, true); }
async function runChecks({ updateLayouts }) {
  const layoutFile = new URL("./fixtures/notification-layout.json", import.meta.url);
  let updatedLayouts;
  await step("首页是紧凑控制中心：生效状态、常用任务与明确保存入口", () => {
    const h = harness();
    assert.match(h.frame().join(""), /通知总开关.*提醒时机.*本机通知.*邮箱通知.*发送测试通知.*更多设置/);
    assert.match(h.frame().join(""), /通知已开启/);
    assert.ok(h.frame().length < 12);
    assert.doesNotMatch(h.frame().join(""), /未保存|Ctrl\+|Enter|仅本对话/);
    assert.doesNotMatch(h.frame().join(""), /provider|inherit|minLevel|coalesce|overlay/);
    row(h, "更多设置", true);
    assert.match(h.frame().join(""), /通知内容.*免打扰时段.*专业设置.*通知预览/);
    assert.doesNotMatch(h.frame().join(""), /内容与隐私/);
  });
  await step("常用提醒时机仅完成/失败/等待输入，默认不改变", () => {
    const h = harness(); row(h, "提醒时机", true);
    assert.match(h.frame().join(""), /执行完成.*执行失败.*等待输入/);
    assert.equal(h.host.config().rules.waitingForUser.enabled, false);
    assert.equal(h.host.config().content.mode, "brief");
  });
  await step("失败混合状态可保存但不强制归一", () => {
    const h = harness({ rules: { compactFailed: { enabled: false } } }); searchItem(h, "reminders.failed");
    h.press(K.save); assert.equal(h.raw().rules.runFailed.enabled, true); assert.equal(h.raw().rules.compactFailed.enabled, false);
    choose(h, "关闭"); assert.equal(h.host.config().rules.runFailed.enabled, false); assert.equal(h.raw().rules.runFailed.enabled, true);
  });
  await step("Enter/Space 不写文件；Ctrl+S 只保存已生效而非悬停候选", () => {
    const h = harness(); searchItem(h, "enabled"); h.press(K.down); h.press(K.save);
    assert.equal(h.raw().enabled, true); assert.equal(h.calls.set.length, 0);
    h.press(K.enter); assert.equal(h.host.config().enabled, false); assert.equal(h.raw().enabled, true);
    h.press(K.save); assert.equal(h.raw().enabled, false); assert.deepEqual(Object.keys(h.raw()), ["enabled"]);
  });
  await step("保存失败不回滚本对话值、不改坏 JSON", () => {
    const h = harness(); row(h, "通知总开关"); h.press(K.space);
    fs.writeFileSync(config.userConfigPath(h.dir), "{bad"); h.press(K.save);
    assert.match(h.frame().join(""), /保存失败/); assert.equal(h.overlay().patch.enabled, false);
    assert.equal(fs.readFileSync(config.userConfigPath(h.dir), "utf8"), "{bad");
  });
  await step("专业参数不在设置表或搜索，逐规则开关/等级/接收仍可编辑", () => {
    const h = harness();
    h.press("/"); h.press("delivery"); assert.match(h.frame().join(""), /没有匹配的设置/);
    searchItem(h, "rules.toolFailed.channels"); assert.match(h.frame().join(""), /工具失败：接收方式/);
  });
  await step("返回保留焦点，重读保持本对话修改", () => {
    const h = harness(); row(h, "提醒时机", true); row(h, "执行失败", true);
    assert.equal(h.frame()[0], "提醒时机", "日常开关 Enter 原地切换，不打开候选编辑器");
    h.press(K.reload); assert.equal(h.host.config().rules.runFailed.enabled, false);
    h.press("?"); h.press(K.esc); assert.match(focusedLine(h), /执行失败/);
    h.press(K.esc); assert.match(focusedLine(h), /提醒时机/);
  });
  await step("旧规则自定义不被统一接收设置覆盖", () => {
    const h = harness({ rules: { runFailed: { channels: [] } } });
    home(h);
    row(h, "统一接收选择", true); choose(h, "本机通知"); assert.deepEqual(h.host.config().channels, []);
    assert.deepEqual(h.host.config().rules.runFailed.channels, []);
  });
  await step("归一默认取消；确认只改六个接收数组，结果可单项保存", () => {
    const h = harness({ rules: { runFailed: { channels: [], enabled: false, level: "warning" } } });
    searchItem(h, "routes.unify"); h.press(K.enter); assert.match(focusedLine(h), /取消/); h.press(K.enter);
    assert.deepEqual(h.host.config().rules.runFailed.channels, []);
    h.press(K.enter); confirm(h); h.press(K.save);
    assert.equal(h.raw().rules.runFailed.channels, "inherit"); assert.equal(h.raw().rules.runFailed.enabled, false); assert.equal(h.raw().rules.runFailed.level, "warning");
    assert.equal(Object.keys(h.raw().rules).length, 6);
  });
  await step("逐规则接收方式：跟随统一 / 显式多选 / 空集合", () => {
    const h = harness(); searchItem(h, "rules.runCompleted.channels");
    choose(h, "本机通知"); assert.deepEqual(h.host.config().rules.runCompleted.channels, ["terminal"]);
    choose(h, "本机通知"); assert.deepEqual(h.host.config().rules.runCompleted.channels, []);
    choose(h, "跟随统一设置"); assert.equal(h.host.config().rules.runCompleted.channels, "inherit");
  });
  await step("缺凭据时统一选择只修改路由，首页启用才进入配置页", () => {
    const h = harness(undefined, { vault: {} }); searchItem(h, "channels"); choose(h, "邮箱通知");
    assert.equal(h.frame()[0], "统一接收选择"); assert.equal(h.calls.test.length, 0);
    assert.deepEqual(h.host.config().channels, ["terminal", "email"]); assert.equal(h.host.config().providers.find((p) => p.id === "email").enabled, false);
    home(h); row(h, "邮箱通知", true);
    assert.equal(h.frame()[0], "连接 QQ 邮箱");
  });
  await step("配置齐全的邮箱选择路由也不隐式开启，不产生外发", () => {
    const h = harness({ providers: [{ id: "email", type: "email", options: { from: "sender@qq.com", to: ["reader@example.com"] } }] }, { vault: { value: "fake" } });
    searchItem(h, "channels"); choose(h, "邮箱通知"); h.press(K.save);
    assert.deepEqual(h.host.config().channels, ["terminal", "email"]);
    assert.deepEqual(h.raw().channels, ["terminal", "email"]); assert.equal(h.host.config().providers.find((p) => p.id === "email").enabled, false);
    assert.equal(h.calls.test.length, 0);
  });
  await step("邮箱启用步骤可以重新启用已选但关闭的邮箱", () => {
    const h = harness({ channels: ["terminal", "email"], providers: [{ id: "email", type: "email", enabled: false, options: { from: "sender@qq.com", to: ["reader@example.com"] } }] }, { vault: { value: "fake" } });
    home(h); row(h, "邮箱管理", true); row(h, "邮箱通知", true);
    assert.equal(h.host.config().providers.find((p) => p.id === "email").enabled, true);
  });
  await step("更多设置直达通知内容：预览、当前对话覆盖、保存和恢复", () => {
    const h = harness({ content: { includeAssistantExcerpt: true } }, { realActions: true });
    row(h, "更多设置", true);
    row(h, "通知预览", true);
    assert.match(h.frame().join("\n"), /已完成 \[2分35秒，\$0\.0246\] - 示例会话/);
    assert.doesNotMatch(h.frame().join("\n"), /当前上下文|Agent回复/);
    h.press(K.esc);
    row(h, "通知内容", true);
    assert.equal(h.frame()[0], "通知内容");
    assert.match(h.frame().join("\n"), /简要  会话、状态、用时与成本，异常时附原因 +（默认）/);
    assert.match(h.frame().join("\n"), /完整  邮箱另附上下文使用率和 Agent 回复全文/);
    assert.equal(h.frame().filter((line) => /(?:简要|完整)  /.test(line)).length, 2);
    choose(h, "完整");
    assert.equal(h.host.config().content.mode, "full");
    assert.equal(h.raw().content.mode, undefined);
    h.press(K.esc);
    row(h, "通知预览", true);
    assert.match(h.frame().join("\n"), /当前上下文已使用 42%\s+Agent回复/);
    assert.equal(h.calls.test.length, 0);
    h.press(K.esc);
    row(h, "通知内容", true);
    h.press(K.save);
    assert.deepEqual(h.raw().content, { mode: "full" });
    choose(h, "简要");
    assert.equal(h.host.config().content.mode, "brief");
    h.press("?");
    h.press("a");
    assert.equal(h.host.config().content.mode, "full");
    h.press("d");
    confirm(h);
    assert.equal(h.raw().content?.mode, undefined);
    assert.equal(h.host.config().content.mode, "brief");
  });
  await step("免打扰时间输入仍校验", () => {
    const h = harness(); searchItem(h, "quietHours.start"); choose(h, "自定义…");
    for (let i = 0; i < 5; i++) h.press("\x7f"); h.press("25:00"); h.press(K.enter); assert.match(h.frame().join(""), /Enter 应用.*Esc 取消/);
    assert.equal(h.host.config().quietHours.start, "23:00");
  });
  await step("a/d 单项还原：默认取消，确认才删，其他字段保留", () => {
    const h = harness({ enabled: false, content: { mode: "full" } }); row(h, "通知总开关"); h.press(K.space); h.press("?"); h.press("a");
    assert.equal(h.host.config().enabled, false); h.press("d"); assert.match(focusedLine(h), /取消/); h.press(K.enter); assert.equal(h.raw().enabled, false);
    h.press("d"); confirm(h); assert.equal(h.raw().enabled, undefined); assert.equal(h.raw().content.mode, "full");
  });
  await step("窄屏/宽字符/标记/页数不超宽，详情可以分页", () => {
    const h = harness(); searchItem(h, "channels");
    for (const width of [0, 1, 8, 20, 24, 40, 80, 200]) for (const line of h.frame(width)) assert.ok(tui.visibleWidth(line) <= width);
    h.press("?"); for (let i = 0; i < 10; i++) { for (const line of h.frame(20)) assert.ok(tui.visibleWidth(line) <= 20); h.press(K.down); }
    h.press(K.esc); assert.equal(h.frame()[0], "统一接收选择");
  });
  await step("免打扰折叠可打开时间和例外参数", () => {
    const h = harness(); row(h, "更多设置", true); row(h, "免打扰时段", true);
    row(h, "静默时间与例外", true); assert.match(h.frame().join(""), /开始时间/);
  });
  await step("强制静默是额外限制；关闭组件不写盘", () => {
    const h = harness(undefined, { restrictions: [{ label: "强制静默", reason: "--no-notify" }] });
    assert.match(h.frame().join(""), /强制静默.*通知已停止/); h.press(K.esc); assert.equal(h.done(), true); assert.equal(h.raw(), undefined);
  });
  await step("测试按页面选择接收方式，结果部分成功且不宣称已收到", () => {
    const h = harness({ rules: { runFailed: { channels: ["terminal", "email"] } } });
    searchItem(h, "rules.runFailed.level"); h.press(K.test);
    assert.deepEqual(h.calls.test[0].channels, ["terminal", "email"]);
    const callback = h.calls.test[0].onProgress;
    callback({ id: "t1", stage: "result", result: { providerId: "terminal", ok: true } });
    callback({ id: "t1", stage: "result", result: { providerId: "email", ok: false, error: "测试失败" } });
    callback({ id: "t1", stage: "finished" });
    assert.match(h.frame().join(""), /本机通知：服务已接受.*邮箱通知：发送失败/);
    choose(h, "测试结果与详情 ›"); assert.match(h.frame().join(""), /服务接受不代表实际送达/);
  });
  await step("首页渠道焦点的 Ctrl+T 仅测试该渠道，首页操作行和普通页仍使用统一选择", () => {
    const h = harness({ channels: ["terminal", "email", "hook", "custom"], providers: [
      { id: "terminal", type: "terminal" }, { id: "email", type: "email", enabled: true },
      { id: "hook", type: "debug" }, { id: "custom", type: "debug" }], rules: { runFailed: { channels: ["custom"] } } }, { vault: { value: "fixture-code" } });
    const before = structuredClone(h.host.config()), overlay = structuredClone(h.overlay()), raw = structuredClone(h.raw());
    for (const [label, id] of [["本机通知", "terminal"], ["邮箱通知", "email"], ["Webhook", "hook"], ["custom", "custom"]]) {
      row(h, label); h.press(K.test);
      assert.deepEqual(h.calls.test.at(-1).channels, [id]);
    }
    row(h, "发送测试通知"); h.press(K.test);
    assert.deepEqual(h.calls.test.at(-1).channels, before.channels);
    h.press(K.enter); assert.deepEqual(h.calls.test.at(-1).channels, before.channels);
    row(h, "更多设置", true); h.press(K.test);
    assert.deepEqual(h.calls.test.at(-1).channels, before.channels);
    home(h); row(h, "邮箱管理", true); row(h, "发件 QQ 邮箱"); h.press(K.test);
    assert.deepEqual(h.calls.test.at(-1).channels, ["email"]);
    assert.deepEqual(h.host.config(), before); assert.deepEqual(h.overlay(), overlay); assert.deepEqual(h.raw(), raw);
    assert.equal(h.calls.set.length, 0); assert.equal(h.calls.save.length, 0);
  });
  await step("聚焦测试复用真实发送服务，遵守总开关、强制静默、渠道开关、凭据和可用性", async () => {
    for (const scenario of ["terminal", "email", "master-off", "silenced", "channel-off", "email-missing", "hook-unavailable"]) {
      const vault = scenario === "email-missing" ? {} : { value: "fake-service-only" };
      const h = harness({ enabled: scenario !== "master-off", channels: ["terminal", "email", "hook"], providers: [
        { id: "terminal", type: "terminal", enabled: scenario !== "channel-off" },
        { id: "email", type: "email", enabled: true, options: { from: "fake@qq.com", to: ["reader@example.com"] } },
        { id: "hook", type: "debug", enabled: true }] }, { vault });
      const cfg = h.host.config(), delivered = [];
      const before = structuredClone(cfg), overlay = structuredClone(h.overlay()), raw = structuredClone(h.raw());
      const service = createService({ config: cfg, now: () => Date.now(), log: { record() {}, log() {} }, registry: { create(id, type) {
        return { id, type, validate: () => id === "hook" ? "fake-unavailable" : undefined,
          send: async () => { delivered.push(id); }, dispose: async () => {} };
      } } });
      const credentials = createQqCredentials({ check() {}, get: () => vault.value, set() {}, delete() {} }, () => undefined);
      const application = createSettingsHost({ credentials, config: h.host.config, declared: h.host.config, configLoad: () => config.loadConfig({ agentDir: h.dir }),
        agentDir: () => h.dir, log: { record() {}, log() {} }, sessionId: () => "fake-service", isSilenced: () => scenario === "silenced",
        service: () => service, reload() {}, overlay: h.overlay, setOverlay() { assert.fail("Tests must not write settings"); }, userRaw: h.raw });
      h.host.test = application.test; h.host.testEmail = application.testEmail;
      try {
        const label = scenario.startsWith("email") ? "邮箱通知" : scenario === "hook-unavailable" ? "Webhook" : "本机通知";
        row(h, label); h.press(K.test); await service.flush(1000);
        assert.deepEqual(delivered, scenario === "terminal" ? ["terminal"] : scenario === "email" ? ["email"] : [], scenario);
        assert.match(h.frame().join(""), scenario === "terminal" || scenario === "email" ? /服务已接受/ : /未发送/);
        assert.deepEqual(h.host.config(), before); assert.deepEqual(h.overlay(), overlay); assert.deepEqual(h.raw(), raw);
      } finally { h.component.dispose(); await service.dispose(); }
    }
  });
  await step("外部注入：从 TUI 配置、启用、发送到假 SMTP，全程不触碰本机凭据库", async () => {
    const secret = "fake-headless-credential-only";
    const records = [], deliveries = [];
    let nativeLoads = 0;
    const credentials = createQqCredentials(systemCredentialStore(() => {
      nativeLoads++;
      throw new Error("raw-private-native-error");
    }), () => secret);
    const h = harness({ channels: ["terminal"] }, { credentials, realActions: true });
    const log = { record: (event) => records.push(event), log: (...args) => records.push(args) };
    const registry = createRegistry({ log });
    registry.register("email", (id, options) => createEmailNotifier(id, options, { log, sender: createSmtpSender(resolveMailTarget(options), {
      credentials, lookup: async () => [{ address: "203.0.113.10", family: 4 }],
      transportFactory(transport) {
        assert.equal(transport.auth.pass, secret);
        assert.equal(transport.auth.user, "sender@qq.com");
        return { async sendMail(message) { deliveries.push(message); return { accepted: [message.to], rejected: [] }; } };
      },
    }) }));
    row(h, "邮箱管理", true);
    assert.match(h.frame().join(""), /已配置 · 由启动环境提供/);
    assert.doesNotMatch(h.frame().join(""), /连接 QQ 邮箱|更新授权码|断开连接/);
    row(h, "发件 QQ 邮箱", true); h.press("sender@qq.com"); h.press(K.enter);
    row(h, "收件邮箱（多个）", true); h.press("reader@example.com"); h.press(K.enter);
    row(h, "邮箱通知", true);
    assert.equal(h.host.config().providers.find((provider) => provider.id === "email").enabled, false);
    confirm(h);
    assert.equal(h.host.config().providers.find((provider) => provider.id === "email").enabled, true);
    assert.deepEqual(h.host.config().channels, ["terminal", "email"]);
    assert.match(h.frame().join(""), /已配置 · 由启动环境提供.*未测试/);
    const service = createService({ config: h.host.config(), registry, log, now: Date.now });
    const actions = createSettingsHost({ credentials, config: h.host.config, declared: h.host.config,
      configLoad: () => config.loadConfig({ agentDir: h.dir }), agentDir: () => h.dir, log,
      sessionId: () => "fake-headless", isSilenced: () => false, service: () => service, reload() {},
      overlay: h.overlay, setOverlay() { assert.fail("test must not change settings"); }, userRaw: h.raw });
    h.host.testEmail = actions.testEmail;
    try {
      const overlay = structuredClone(h.overlay());
      row(h, "发送测试邮件", true);
      await service.flush(1000);
      assert.equal(nativeLoads, 0);
      assert.deepEqual(deliveries.map((message) => message.to), ["reader@example.com"]);
      assert.match(h.frame().join(""), /服务已接受，尚未确认收件/);
      if (process.env.PI_NOTIFY_ACCEPTANCE_FRAMES === "1") console.log(`\n[验收画面：启动环境]\n${h.frame(70).join("\n")}`);
      assert.deepEqual(h.overlay(), overlay);
      assert.doesNotMatch(JSON.stringify([h.frame(), h.state(), h.raw(), overlay, records, deliveries]), new RegExp(secret));
      row(h, "高级设置", true); row(h, "凭据说明与诊断", true); h.press(K.esc);
      assert.equal(nativeLoads, 0, "仅浏览高级页和注入诊断不读取本机库");
      row(h, "管理本机授权码副本", true);
      assert.ok(nativeLoads > 0, "只有显式管理操作应尝试打开本机凭据库");
      assert.match(h.frame().join(""), /原生 keyring 模块加载失败/);
      assert.doesNotMatch(h.frame().join(""), /删除本机授权码副本/);
      row(h, "保存本机授权码副本", true);
      assert.equal(h.frame()[0], "邮箱 · 本机授权码副本", "不能打开凭据库时不弹保存输入");
      assert.doesNotMatch(JSON.stringify([h.frame(), records]), /raw-private-native-error/);
    } finally { h.component.dispose(); await service.dispose(); }
  });
  await step("无效注入不连接、不回退，普通邮箱页和诊断不访问本机选源", () => {
    let accesses = 0;
    const credentials = createQqCredentials({}, () => "bad fixture", {
      current() { accesses++; assert.fail("invalid injection must not use local credentials"); },
    });
    const h = harness(undefined, { credentials, realActions: true });
    row(h, "邮箱管理", true);
    assert.match(h.frame().join(""), /启动环境授权码无效.*请修正 PI_NOTIFY_QQ_SMTP_AUTH_CODE 后重启 Pi/);
    assert.doesNotMatch(h.frame().join(""), /连接 QQ 邮箱|更新授权码|断开连接/);
    assert.equal(h.frame()[0], "邮箱管理");
    assert.match(focusedLine(h), /高级设置/);
    row(h, "高级设置", true); row(h, "凭据说明与诊断", true);
    assert.match(h.frame().join(""), /invalid_environment.*environment/);
    assert.equal(accesses, 0);
  });
  await step("逐规则菜单、候选和测试操作均使用规则路由，包括跟随统一和空集合", () => {
    for (const target of [["email"], "inherit", []]) {
      const h = harness({ channels: ["terminal"], rules: { runFailed: { channels: target } } });
      row(h, "更多设置", true); row(h, "专业设置", true); row(h, "逐规则设置", true); row(h, "运行失败", true);
      const expected = target === "inherit" ? ["terminal"] : target;
      for (const label of ["开关", "重要程度", "接收方式", "发送测试通知"]) {
        row(h, label); h.press(K.test); assert.deepEqual(h.calls.test.at(-1).channels, expected);
      }
      h.press(K.enter); assert.deepEqual(h.calls.test.at(-1).channels, expected);
      row(h, "重要程度", true); h.press(K.test); assert.deepEqual(h.calls.test.at(-1).channels, expected);
      assert.equal(h.calls.set.length, 0); assert.equal(h.calls.save.length, 0);
    }
  });
  await step("旧测试与关闭后回调不访问旧页面；新结果不串线", () => {
    const h = harness(); h.press(K.test); const old = h.calls.test[0].onProgress;
    h.press(K.test); assert.equal(h.calls.unsubscribe, 1);
    old({ id: "old", stage: "cancelled", reason: "new" }); assert.doesNotMatch(h.frame().join(""), /测试已停止/);
    const latest = h.calls.test[1].onProgress;
    const focus = focusedLine(h); latest({ id: "new", stage: "sending" }); assert.equal(focusedLine(h), focus);
    h.press(K.esc); const before = h.renders(); latest({ id: "new", stage: "result", result: { providerId: "terminal", ok: true } });
    assert.equal(h.renders(), before); assert.equal(h.calls.unsubscribe, 2);
  });
  await step("同步完成的结果不被已排队提示覆盖", () => {
    const h = harness(undefined, { immediateTest(callback) {
      callback({ id: "sync", stage: "result", result: { providerId: "terminal", ok: true } });
      callback({ id: "sync", stage: "finished" });
    } });
    h.press(K.test); assert.match(h.frame().join(""), /服务已接受/); assert.doesNotMatch(h.frame().join(""), /已排队/);
    h.press(K.esc); assert.equal(h.calls.unsubscribe, 0);
  });
  await step("未知接收方式可见且可取消，旧规则不被改写", () => {
    const h = harness({ channels: ["terminal", "missing"], rules: { runFailed: { channels: ["missing"] } } });
    searchItem(h, "channels"); choose(h, "missing（未找到，可取消选择）");
    assert.deepEqual(h.host.config().channels, ["terminal"]);
    assert.deepEqual(h.host.config().rules.runFailed.channels, ["missing"]);
  });
  await step("邮箱结果不冒充地址或授权码修改后的新配置测试", () => {
    const h = harness({ channels: ["email"], providers: [{ id: "email", type: "email", enabled: true, options: { from: "sender@qq.com", to: ["reader@example.com"] } }] }, { vault: { value: "fake" } });
    home(h); row(h, "邮箱管理", true); row(h, "发送测试邮件", true);
    h.calls.test[0].onProgress({ id: "mail", stage: "result", result: { providerId: "email", ok: true } });
    h.calls.test[0].onProgress({ id: "mail", stage: "finished" });
    assert.match(h.frame().slice(0, 14).join(""), /服务已接受/);
    row(h, "更新授权码", true); h.press("fake-new-code"); h.press(K.enter);
    assert.doesNotMatch(h.frame().slice(0, 14).join(""), /服务已接受/);
    assert.doesNotMatch(JSON.stringify(h.overlay()), /fake-new-code/);
    row(h, "发件 QQ 邮箱", true);
    for (const _ of "sender@qq.com") h.press("\x7f");
    h.press("different@qq.com"); h.press(K.enter);
    assert.doesNotMatch(h.frame().slice(0, 14).join(""), /服务已接受/);
  });
  await step("主题变化后 invalidate 重绘，宽度变化不复用旧缓存", () => {
    let changed = false;
    const h = harness(undefined, { theme: { fg: (_, text) => changed ? `\x1b[32m${text}\x1b[0m` : text, bold: (text) => text } });
    assert.doesNotMatch(h.frame().join(""), /\x1b\[32m/);
    changed = true; h.component.invalidate(); assert.match(h.frame().join(""), /\x1b\[32m/);
    for (const line of h.frame(20)) assert.ok(tui.visibleWidth(line) <= 20);
  });

  await step("首页三个入口独立；配置与开启都可取消，取消意图不带入下一次管理", () => {
    const h = harness(undefined, { vault: {}, realActions: true });
    row(h, "统一接收选择"); h.press(K.space);
    row(h, "邮箱通知"); h.press(K.space);
    assert.equal(h.frame()[0], "统一接收选择");
    assert.match(h.frame().join(""), /✓ 邮箱通知.*渠道已关闭/);
    h.press(K.enter); h.press(K.esc);
    assert.deepEqual(h.host.config().channels, ["terminal"]);
    row(h, "邮箱通知"); h.press(K.space);
    h.press("not-an-address"); h.press("\t"); h.press("fake-tab-code"); h.press(K.enter);
    assert.match(h.frame().join(""), /→ 发件 QQ 邮箱.*请输入有效发件邮箱地址/);
    for (const _ of "not-an-address") h.press("\x7f");
    h.press("demo@qq.com"); h.press("\t"); h.press("\x1b[Z");
    assert.match(h.frame().join(""), /→ 发件 QQ 邮箱.*demo@qq.com.*●/);
    h.press(K.esc);
    assert.equal(h.host.config().providers.find((p) => p.id === "email").options.from, "");
    assert.equal(h.host.credentialState().state, "missing");
    row(h, "邮箱通知", true); h.press("demo@qq.com"); h.press("\t"); h.press("fake-code"); h.press(K.enter);
    assert.equal(h.frame()[0], "填写收件邮箱（多个）");
    h.press(K.esc);
    row(h, "邮箱管理", true); row(h, "收件邮箱（多个）", true); h.press("reader@example.com"); h.press(K.enter);
    assert.equal(h.frame()[0], "邮箱管理");
    row(h, "邮箱通知", true); assert.match(focusedLine(h), /取消/); h.press(K.enter);
    assert.deepEqual(h.host.config().channels, ["terminal"]);
    assert.equal(h.host.config().providers.find((p) => p.id === "email").enabled, false);
    assert.equal(h.raw(), undefined);
  });
  await step("修复未使用：独立规则进入具体接收多选，全关直达提醒时机；不静默改写规则", () => {
    for (const active of [true, false]) for (const channels of [["terminal"], ["terminal", "email"]]) {
      const rules = Object.fromEntries(settings.RULE_INFOS.map(({ key }) => [key, { enabled: active && key === "runCompleted", channels: ["terminal"] }]));
      const h = harness({ channels, rules, providers: [{ id: "email", type: "email", enabled: true,
        options: { from: "demo@qq.com", to: ["demo@qq.com"] } }] }, { vault: { value: "fixture" }, realActions: true });
      row(h, "邮箱管理", true); assert.match(focusedLine(h), /设置接收方式/);
      h.press(K.enter);
      assert.equal(h.frame()[0], active ? "选择提醒的接收方式" : "提醒时机");
      assert.deepEqual(h.overlay(), settingState.emptyOverlay());
      if (active) {
        row(h, "运行完成", true);
        choose(h, "邮箱通知"); h.press(K.esc); h.press(K.esc);
        assert.match(h.frame().join(""), /接收提醒：运行完成/);
        assert.deepEqual(h.host.config().rules.runCompleted.channels, ["terminal", "email"]);
        assert.deepEqual(h.host.config().channels, channels);
      }
    }
  });
  await step("v0.2.3：首页修复只写统一选择，修复确认期间关闭渠道不被重新开启", () => {
    const h = harness({ channels: ["terminal"], providers: [{ id: "email", type: "email", enabled: true,
      options: { from: "sender@qq.com", to: ["reader@example.com"] } }] }, { vault: { value: "fixture" }, realActions: true });
    row(h, "设置接收方式", true);
    const gate = settings.buildSettingItems(h.host.config()).find((item) => item.id === "provider:email");
    h.host.setValue(gate, false);
    confirm(h);
    assert.equal(h.host.config().providers.find((p) => p.id === "email").enabled, false);
    assert.deepEqual(h.host.config().channels, ["terminal"]);
    h.host.followUserDefault(gate);
    h.press(K.reload);
    row(h, "邮箱管理", true);
    assert.match(focusedLine(h), /设置接收方式/);
    h.press(K.enter); confirm(h);
    assert.deepEqual(h.overlay().providers, {});
    assert.deepEqual(h.overlay().patch, { channels: ["terminal", "email"] });
    assert.match(h.frame().join(""), /接收提醒：运行完成/);
    assert.doesNotMatch(h.frame().join(""), /未使用|设置接收方式/);
    if (process.env.PI_NOTIFY_ACCEPTANCE_FRAMES === "1") console.log(`\n[验收画面：修复后]\n${h.frame(70).join("\n")}`);
  });
  await step("未保存数量按真实差异计数、别名去重；撤回和单项保存后归零", () => {
    const h = harness();
    row(h, "提醒时机", true); row(h, "执行失败"); h.press(K.space);
    const pending = () => model.pendingSettings(h.host.config(), h.raw(), h.host.sessionOverride);
    assert.equal(pending().length, 2, "失败控制对应两个实际字段，不重复计算复合项");
    assert.deepEqual(pending().map((item) => item.id), ["rules.runFailed.enabled", "rules.compactFailed.enabled"]);
    h.press(K.save); assert.equal(pending().length, 0);
    assert.notEqual(h.host.sessionOverride(settings.buildSettingItems(h.host.config()).find((item) => item.id === "reminders.failed")), undefined);
    h.press(K.space); assert.equal(pending().length, 2);
    h.press(K.space); assert.equal(pending().length, 0);
  });
  await step("批量保存默认取消、Esc 原焦点返回；确认原子写入所有修改", () => {
    const h = harness({ api: { enabled: false }, future: "keep" });
    row(h, "通知总开关"); h.press(K.space);
    searchItem(h, "content.mode"); choose(h, "完整"); home(h);
    row(h, "保存为默认设置", true);
    assert.match(h.frame().join(""), /将保存以下修改.*其他已打开对话不变/);
    assert.doesNotMatch(h.frame().join(""), /JSON|API|授权码/);
    h.press(K.test); assert.equal(h.calls.test.length, 0, "范围确认中快捷键不得外发");
    h.press(K.enter); assert.deepEqual(h.raw(), { api: { enabled: false }, future: "keep" });
    row(h, "保存为默认设置", true); h.press(K.esc);
    assert.match(focusedLine(h), /保存为默认设置/);
    h.press(K.enter); h.press(K.down); h.press(K.enter);
    assert.deepEqual(h.raw(), { api: { enabled: false }, future: "keep", enabled: false, content: { mode: "full" } });
    assert.doesNotMatch(h.frame().join(""), /保存为默认设置|查看问题详情|测试结果与详情/);
    assert.equal(h.calls.save.length, 2);
  });
  await step("批量写入损坏 JSON 全部拒绝且保留本对话修改，首页直说降级", () => {
    const h = harness(); row(h, "通知总开关"); h.press(K.space);
    fs.writeFileSync(config.userConfigPath(h.dir), "{broken"); h.press(K.reload);
    assert.match(h.frame().join(""), /配置异常.*请查看诊断/);
    row(h, "保存为默认设置", true); h.press(K.down); h.press(K.enter);
    assert.match(h.frame().join(""), /批量保存失败/);
    assert.equal(fs.readFileSync(config.userConfigPath(h.dir), "utf8"), "{broken");
    assert.equal(h.overlay().patch.enabled, false);
  });
  await step("多邮箱：选择预置、添加与连接两个账号、独立测试/保存/断开，不重用凭据", () => {
    const vault = new Map();
    const credentialsFor = (target) => {
      const key = JSON.stringify(target);
      return createQqCredentials({ check() {}, get: () => vault.get(key), set: (code) => vault.set(key, code), delete: () => vault.delete(key) }, () => undefined);
    };
    const h = harness(undefined, { vault: {}, realActions: true, credentialsFor });
    for (const id of ["work", "backup"]) {
      home(h);
      row(h, "邮箱管理", true);
      row(h, "添加邮箱账号", true);
      row(h, "163 邮箱", true);
      h.press(id);
      h.press(K.enter);
      assert.match(h.frame()[0], new RegExp(id));
      row(h, "连接 163 邮箱", true);
      assert.doesNotMatch(h.frame().join(""), /QQ|mail\.qq/);
      h.press(`${id}@163.com`);
      h.press("\t");
      const token = `fake-only-${id}`;
      h.press(token);
      assert.ok(!JSON.stringify([h.frame(), h.state()]).includes(token));
      h.press(K.enter);
      assert.ok(vault.size, h.frame().join("\n"));
      assert.match(focusedLine(h), /收件邮箱/);
      h.press(K.enter);
      h.press("reader@example.com");
      h.press(K.enter);
      assert.match(focusedLine(h), new RegExp(id));
      h.press(K.enter);
      confirm(h);
      h.press(K.test);
      const test = h.calls.test.at(-1);
      assert.deepEqual(test.channels, [id]);
      test.onProgress({ id: "mock", stage: "result", result: { providerId: id, ok: true } });
      test.onProgress({ id: "mock", stage: "finished" });
      assert.match(h.frame().join(""), /测试：服务已接受/);
      assert.ok(!JSON.stringify([h.overlay(), h.state(), h.frame()]).includes(token));
    }
    assert.equal(vault.size, 2);
    row(h, "保存为默认设置", true);
    assert.match(h.frame().join("\n"), /统一接收选择：本机通知、backup/);
    assert.doesNotMatch(h.frame().join("\n"), /work/);
    confirm(h);
    assert.ok(!h.raw().providers.some((p) => p.id === "work"), "保存邮箱页不夹带另一账号");
    const saved = h.raw().providers.find((p) => p.id === "backup");
    assert.equal(saved.options.transport.profile, "163");
    assert.equal(saved.options.from, "backup@163.com");
    assert.equal(saved.enabled, true);
    assert.deepEqual(h.raw().channels, ["terminal", "backup"]);
    assert.deepEqual(h.host.config().channels, ["terminal", "work", "backup"], "局部保存不改变会话路由");
    const fresh = harness(h.raw(), { realActions: true, credentialsFor });
    assert.ok(fresh.host.configureEmail("work", saved.options.transport, true).ok);
    for (const [field, value] of [["from", "work@163.com"], ["to", ["new@example.org"]]]) {
      const item = settings.buildSettingItems(fresh.host.config()).find(entry => entry.id === `provider:work:${field}`);
      assert.ok(fresh.host.setValue(item, value).ok);
    }
    assert.deepEqual(fresh.host.channelActivation("work"), { kind: "ready", addUnified: true });
    assert.equal(fresh.host.enableChannel("work").ok, false, "同名新账号仍须确认加入路由");
    assert.doesNotMatch(JSON.stringify(h.raw()), /fake-only/);
    row(h, "断开连接", true);
    assert.doesNotMatch(h.frame().join(""), /QQ/);
    confirm(h);
    assert.equal(h.host.credentialState("backup").state, "missing");
    assert.equal(h.host.credentialState("work").state, "configured");
    home(h);
    row(h, "邮箱管理：work", true);
    h.press(K.test);
    assert.deepEqual(h.calls.test.at(-1).channels, ["work"]);
  });
  await step("自定义 SMTP：表单可取消，切换安全连接方式、填写认证用户名并检查窄屏布局", () => {
    const h = harness(undefined, { vault: {}, realActions: true });
    row(h, "邮箱管理", true);
    row(h, "邮件服务商", true);
    row(h, "自定义 SMTP", true);
    for (const width of [40, 70, 110]) {
      const frame = h.frame(width);
      assert.match(frame.join(""), /服务器.*端口.*TLS.*用户名/);
      for (const line of frame) assert.ok(tui.visibleWidth(line) <= width);
    }
    h.press("smtp.example.org");
    h.press(K.esc);
    h.press(K.esc);
    assert.deepEqual(h.overlay(), settingState.emptyOverlay());
    row(h, "邮件服务商", true);
    row(h, "自定义 SMTP", true);
    h.press("smtp.example.org");
    h.press("\t");
    for (const _ of "465") h.press("\x7f");
    h.press("587");
    h.press("\t");
    h.press(K.down);
    h.press("\t");
    h.press("bot");
    h.press(K.enter);
    const options = () => h.host.config().providers.find((p) => p.id === "email").options;
    assert.deepEqual(options().transport, { type: "smtp", profile: "custom", host: "smtp.example.org", port: 587, security: "starttls", username: "bot" });
    row(h, "连接 自定义 SMTP", true);
    assert.match(h.frame().join(""), /smtp\.example\.org:587.*STARTTLS.*bot/);
    h.press(K.esc);
    row(h, "邮件服务商", true);
    row(h, "QQ 邮箱", true);
    assert.deepEqual(options().transport, { type: "smtp", profile: "qq" });
    assert.equal(h.calls.test.length, 0);
  });
  await step("邮箱完成闭环：地址、模拟凭据、明确启用、手动测试、只保存邮箱范围", () => {
    const h = harness(undefined, { vault: {} });
    row(h, "提醒时机", true); row(h, "执行完成"); h.press(K.space); home(h);
    home(h); row(h, "邮箱管理", true);
    assert.match(h.frame().join(""), /QQ 邮箱未连接/);
    assert.match(focusedLine(h), /连接 QQ 邮箱/);
    assert.doesNotMatch(h.frame().join(""), /更新授权码|断开连接|发送测试邮件|凭据存储/);
    let opens = 0; h.host.openQqSettings = () => { opens++; assert.fail("不得强制打开浏览器"); };
    h.press(K.enter); assert.match(h.frame().join(""), /发件 QQ 邮箱/);
    h.press("fake@qq.com"); h.press("\t");
    assert.match(h.frame().join(""), /发件 QQ 邮箱.*fake@qq.com.*粘贴授权码/);
    h.press("fake-only-code"); h.press(K.enter);
    assert.equal(opens, 0);
    assert.equal(h.frame()[0], "邮箱管理");
    assert.match(h.frame().join(""), /QQ 邮箱已连接.*下一步：填写收件/);
    assert.match(focusedLine(h), /收件邮箱/);
    h.press(K.enter); h.press("reader@example.com, second@example.com"); h.press(K.enter);
    assert.match(h.frame().join(""), /QQ 邮箱已连接.*reader@example.com/);
    assert.match(focusedLine(h), /邮箱通知  关闭/);
    assert.doesNotMatch(h.frame().join(""), /查看问题详情|凭据存储方式/);
    assert.equal(h.calls.test.length, 0); assert.equal(h.raw(), undefined);
    row(h, "邮箱通知", true);
    confirm(h);
    home(h); row(h, "邮箱管理", true);
    h.press(K.test); assert.deepEqual(h.calls.test[0].channels, ["email"], "邮箱页快捷测试只能发邮箱");
    h.calls.test[0].onProgress({ id: "mail", stage: "result", result: { providerId: "email", ok: true } });
    h.calls.test[0].onProgress({ id: "mail", stage: "finished" });
    assert.match(h.frame().join(""), /服务已接受，尚未确认收件/);
    row(h, "保存为默认设置", true); h.press(K.down); h.press(K.enter);
    const future = config.loadConfig({ agentDir: h.dir }).config;
    assert.equal(future.providers.find((p) => p.id === "email").options.from, "fake@qq.com");
    assert.deepEqual(future.providers.find((p) => p.id === "email").options.to, ["reader@example.com", "second@example.com"]);
    assert.equal(future.providers.find((p) => p.id === "email").enabled, true);
    assert.deepEqual(future.channels, ["terminal", "email"]);
    assert.equal(future.rules.runCompleted.enabled, true, "不夹带其它任务的修改");
    assert.equal(h.host.config().rules.runCompleted.enabled, false);
    assert.doesNotMatch(JSON.stringify(h.raw()) + JSON.stringify(h.overlay()), /fake-only-code/);
    assert.doesNotMatch(h.frame().join(""), /保存为默认设置|测试结果与详情|查看问题详情/);
  });
  await step("安全存储不可用仍保留一致管理入口，Enter 明确反馈安全注入方式", () => {
    const h = harness(undefined, { vault: {}, canManageCredentials: false });
    home(h); row(h, "邮箱管理", true);
    assert.match(h.frame().join(""), /QQ 邮箱未连接/);
    row(h, "连接 QQ 邮箱", true);
    assert.equal(h.frame()[0], "邮箱管理");
    assert.match(h.frame().join(""), /系统凭据服务不可用.*PI_NOTIFY_QQ_SMTP_AUTH_CODE/);
    assert.equal(h.calls.credential.length, 0);
    assert.doesNotMatch(h.frame().join(""), /未加密文件保存|保存到 \//);
  });
  await step("Linux 显式选择未加密文件，取消不改选择，打开的编辑器不跨后端写入", () => {
    let mode = "system", saved, injected, selections = 0;
    const filePath = "/home/mock-account/.local/share/pi-notification/credentials/qq-smtp";
    const system = { check() { assert.fail("system preflight is not required to select the file"); }, get() { return undefined; },
      set() { assert.fail("attempted stale write to system"); }, delete() { assert.fail("attempted stale delete to system"); } };
    const file = { check() {}, get: () => saved, set: (value) => { saved = value; }, delete: () => { saved = undefined; } };
    const credentials = createQqCredentials(system, () => injected, {
      current: () => ({ mode, store: mode === "file" ? file : system }), filePath: () => filePath,
      select: (value) => { mode = value; selections++; },
    });
    const h = harness({ providers: [{ id: "email", type: "email", options: { from: "fake@qq.com" } }] }, { credentials, realActions: true });
    home(h); row(h, "邮箱管理", true); row(h, "高级设置", true);
    row(h, "切换凭据存储方式", true);
    assert.match(h.frame().join(""), /不加密.*同用户程序、root.*磁盘和备份/);
    h.press(K.enter); assert.equal(selections, 0);
    row(h, "切换凭据存储方式", true);
    h.press(K.down); h.press(K.down); h.press(K.enter);
    assert.equal(mode, "file");
    assert.equal(selections, 1);
    assert.match(h.frame().join(""), /凭据存储.*本机文件（未加密）/);
    assert.ok(h.frame().includes(filePath));
    h.press(K.esc); row(h, "连接 QQ 邮箱", true);
    h.press("fake-only-file-input");
    assert.doesNotMatch(JSON.stringify(h.frame()) + JSON.stringify(h.state()), /fake-only-file-input/);
    mode = "system";
    h.press(K.enter);
    assert.match(h.frame().join(""), /已更改凭据存储方式/);
    assert.equal(saved, undefined);
    mode = "file";
    row(h, "连接 QQ 邮箱", true);
    h.press("fake-only-file-input"); h.press(K.enter);
    assert.ok(saved === "fake-only-file-input");
    injected = "different-injection";
    h.press(K.reload);
    assert.match(h.frame().join(""), /由启动环境提供/);
    row(h, "高级设置", true); row(h, "管理本机授权码副本", true);
    row(h, "保存本机授权码副本", true); h.press("fake-updated-copy"); h.press(K.enter);
    assert.ok(saved === "fake-updated-copy");
    assert.ok(credentials.read().value === injected);
    row(h, "删除本机授权码副本", true);
    assert.match(h.frame().join(""), /启动环境注入不变/);
    h.press(K.down); h.press(K.enter);
    assert.equal(saved, undefined);
    assert.equal(mode, "file");
    assert.ok(credentials.read().value === injected);
    row(h, "切换凭据存储方式", true); h.press(K.down); h.press(K.enter);
    assert.equal(mode, "system");
  });
  await step("Linux 特殊确认：路径折行、默认取消、销毁清理、确认成功后普通更新", () => {
    const filePath = "/home/mock-account-with-a-very-long-name/.local/share/pi-notification/credentials/qq-smtp";
    const system = { get() { throw new CredentialStoreError("service_unavailable"); } };
    let mode = "system", saved, writes = 0, fail = false;
    const file = { get: () => saved, set: (value) => { saved = value; } };
    const credentials = createQqCredentials(system, () => undefined, {
      current: () => ({ mode, store: mode === "file" ? file : system }), filePath: () => filePath,
      prepareFileSave: () => ({ path: filePath, write(value) {
        if (fail) throw new CredentialStoreError("file_io_failed", "select");
        saved = value; mode = "file"; writes++;
      } }),
    });
    const configuredAddress = { providers: [{ id: "email", type: "email", options: { from: "fake@qq.com" } }] };
    const h = harness(configuredAddress, { credentials, realActions: true });
    const enterCode = (ui) => { row(ui, "连接 QQ 邮箱", true); ui.press("fake-confirm-only"); ui.press(K.enter); };
    row(h, "邮箱管理", true); enterCode(h);
    assert.equal(h.frame()[0], "保存邮箱凭据");
    assert.match(focusedLine(h), /取消/);
    if (process.env.PI_NOTIFY_ACCEPTANCE_FRAMES === "1") console.log(`\n[验收画面：本机文件确认]\n${h.frame(40).join("\n")}`);
    for (const width of [24, 40, 70, 110]) {
      assert.ok(h.frame(width).map((line) => line.trim()).join("").includes(filePath));
      assert.ok(h.frame(width).every((line) => tui.visibleWidth(line) <= width));
      assert.doesNotMatch(JSON.stringify([h.frame(width), h.state(), h.raw(), h.overlay()]), /fake-confirm-only/);
    }
    h.press(K.enter);
    enterCode(h); h.press(K.esc);
    assert.equal(writes, 0); assert.equal(mode, "system");
    const closed = harness(configuredAddress, { credentials, realActions: true });
    row(closed, "邮箱管理", true); enterCode(closed); closed.component.dispose();
    closed.press(K.up); closed.press(K.enter); assert.equal(writes, 0);
    fail = true; enterCode(h); h.press(K.up); h.press(K.enter);
    assert.match(h.frame().join(""), /无法更改凭据存储方式.*当前选择：系统凭据库.*未能确认保存结果/);
    assert.equal(writes, 0); assert.equal(mode, "system");
    fail = false; enterCode(h); h.press(K.up); h.press(K.enter);
    assert.ok(saved === "fake-confirm-only");
    assert.equal(mode, "file"); assert.equal(writes, 1);
    assert.match(focusedLine(h), /收件邮箱/);
    row(h, "更新授权码", true); h.press("fake-rotated-file"); h.press(K.enter);
    assert.equal(h.frame()[0], "邮箱管理"); assert.ok(saved === "fake-rotated-file");
    assert.equal(writes, 1); assert.equal(h.calls.test.length, 0);
    assert.deepEqual(h.calls.set, []); assert.deepEqual(h.host.config().channels, ["terminal"]);
  });
  await step("获取授权码始终展示可复制的官方网址，宿主打开失败明确反馈", async () => {
    const h = harness(undefined, { vault: {} });
    row(h, "邮箱管理", true);
    h.host.openQqSettings = async () => ({ ok: false, message: "当前宿主无法打开浏览器，请复制官方 URL。" });
    row(h, "连接 QQ 邮箱", true); h.press("\x07");
    await Promise.resolve(); await Promise.resolve();
    for (const width of [40, 70, 110]) {
      assert.match(h.frame(width).join(""), /https:\/\/mail\.qq\.com\//);
      assert.match(h.frame(width).join(""), /https:\/\/help\.mail\.qq\.com\/detail\/106\/985/);
      assert.match(h.frame(width).join(""), /无法打开浏览器/);
    }
    assert.equal(h.calls.test.length, 0); assert.equal(h.calls.set.length, 0);
    h.press("sender@qq.com"); h.press("\t"); h.press("fake-remote-code"); h.press(K.enter);
    assert.deepEqual(h.calls.credential, ["save"]);
    assert.match(h.frame().join(""), /QQ 邮箱已连接/);
  });
  await step("真实凭据核心的读写删失败在 TUI 明确反馈且不泄漏，不改变开关或路由", () => {
    for (const operation of ["read", "write", "delete"]) {
      const fail = () => { throw new Error("fake-native-private"); };
      const credentials = createQqCredentials({ check() {},
        get: operation === "read" ? fail : () => "fake-existing-code",
        set: operation === "write" ? fail : () => {}, delete: operation === "delete" ? fail : () => {},
      }, () => undefined);
      const h = harness({ channels: ["email"], providers: [{ id: "email", type: "email", enabled: false,
        options: { from: "fake@qq.com", to: ["reader@example.com"] } }] }, { credentials });
      const before = JSON.stringify(h.host.config());
      home(h); row(h, "邮箱管理", true);
      if (operation === "read") {
        assert.match(h.frame().join(""), /本机授权码不可用/);
        row(h, "高级设置", true); row(h, "凭据说明与诊断", true);
        assert.match(h.frame().join(""), /凭据读取失败.*unknown.*read/);
        h.press(K.esc); h.press(K.esc); row(h, "连接 QQ 邮箱", true);
        assert.match(h.frame().join(""), /无法打开本机凭据库/);
      } else if (operation === "delete") {
        row(h, "断开连接", true); h.press(K.down); h.press(K.enter);
        assert.match(h.frame().join(""), /QQ 邮箱已连接.*删除.*失败/);
      } else {
        row(h, "更新授权码", true); h.press("fake-submitted-code"); h.press(K.enter);
        assert.match(h.frame().join(""), /保存.*失败/);
      }
      assert.equal(JSON.stringify(h.host.config()), before);
      assert.equal(h.calls.test.length, 0);
      assert.doesNotMatch(JSON.stringify(h.frame()) + JSON.stringify(h.state()) + JSON.stringify(h.overlay()), /fake-native-private|fake-submitted-code|fake-existing-code/);
    }
  });
  await step("有效状态集中解释强制静默、全关、缺渠道、免打扰、等级和例外", () => {
    const state = (raw, options = {}) => { const h = harness(raw, options); return h.frame().join(""); };
    assert.match(state({ enabled: false }), /通知已暂停/);
    assert.match(state({ channels: [] }), /未选择接收方式/);
    assert.match(state({ providers: [{ id: "terminal", type: "terminal", enabled: false }] }), /暂无可用接收方式/);
    assert.match(state(undefined, { quiet: true }), /免打扰中/);
    assert.match(state(undefined, { restrictions: [{ label: "强制静默", reason: "PI_NOTIFY_DISABLE" }] }), /强制静默/);
    assert.match(channels.controlStatus(config.defaultConfig(), { restrictions: [], hasCredential: false, terminalIssue: "PI_NOTIFY_CHANNEL=off" }).label, /暂无可用/);
    assert.doesNotMatch(state({ minLevel: "error", rules: { runFailed: { channels: [] } } }), /配置键|接收例外：|等级筛选：/);
  });
  await step("原生输入：焦点传播、长地址横向滚动、光标移动及粘贴；取消不改值", () => {
    const h = harness(undefined, { vault: { value: "fake-existing-code" } }); h.component.focused = true;
    home(h); row(h, "邮箱管理", true); row(h, "发件 QQ 邮箱", true);
    h.press("\x1b[200~long-fake-address@qq.com\x1b[201~");
    assert.ok(h.frame(40).join("").includes(tui.CURSOR_MARKER));
    h.press("\x1b[D"); h.press("\x7f");
    h.component.focused = false;
    assert.ok(!h.frame(40).join("").includes(tui.CURSOR_MARKER));
    h.press(K.esc); assert.equal(h.host.config().providers.find((p) => p.id === "email").options.from, "");
  });
  await step("授权码分块粘贴、错误与取消不会泄漏明文到渲染/快照/配置", () => {
    const h = harness(undefined, { vault: {} }); h.component.focused = true;
    home(h); row(h, "邮箱管理", true); row(h, "连接 QQ 邮箱", true);
    h.press("fake@qq.com"); h.press("\t"); h.press("fake-cancelled"); h.press(K.esc);
    assert.deepEqual(h.calls.credential, []);
    assert.deepEqual(h.calls.set, [], "取消连接不写入暂填的发件地址");
    row(h, "连接 QQ 邮箱", true); h.press("fake@qq.com"); h.press("\t");
    h.press("\x1b[20"); h.press("0~fake-secret-"); h.press("only\x1b[201~");
    assert.doesNotMatch(h.frame(40).join("") + JSON.stringify(h.state()), /fake-secret-only/);
    assert.match(h.frame(40).join(""), /●/);
    h.press(K.enter); assert.deepEqual(h.calls.credential, ["save"]);
    assert.doesNotMatch(JSON.stringify(h.raw()) + JSON.stringify(h.overlay()), /fake-secret-only/);
    row(h, "更新授权码", true); h.press("\x1b[200~bad\nsecret\x1b[201~"); h.press(K.enter);
    assert.equal(h.frame()[0], "更新授权码"); assert.match(h.frame(40).join(""), /控制字符/);
    h.press(K.esc); assert.equal(h.calls.credential.length, 1);
    row(h, "更新授权码", true); h.press("fake-disposed"); h.component.dispose();
    assert.equal(h.calls.credential.length, 1);
    assert.doesNotMatch(h.frame().join(""), /●/);
    assert.doesNotMatch(JSON.stringify(h.state()), /fake-disposed/);
  });
  await step("范围确认超过五项可分页，未查看项目也不重复或遗漏保存", () => {
    const h = harness();
    for (const [id, label] of [["content.mode", "完整"], ["quietHours.enabled", "开启"], ["rules.runAborted.enabled", "开启"],
      ["rules.runCompleted.enabled", "关闭"], ["rules.toolFailed.enabled", "关闭"], ["rules.waitingForUser.enabled", "开启"]]) {
      searchItem(h, id); choose(h, label);
    }
    home(h); row(h, "保存为默认设置", true);
    assert.match(h.frame(40).join(""), /1–5\/6/);
    h.press("\x1b[6~"); assert.match(h.frame(40).join(""), /2–6\/6/);
    h.press(K.down); h.press(K.enter);
    assert.equal(h.calls.save.length, 6); assert.doesNotMatch(h.frame().join(""), /保存为默认设置/);
  });
  await step("首页渠道开关直接操作，约束统一与逐规则真实投递且保留路由", async () => {
    const h = harness({ channels: ["terminal"], providers: [{ id: "terminal", type: "terminal" }, { id: "hook", type: "debug" }],
      rules: { runFailed: { channels: ["terminal", "hook"] } }, coalesce: { windowMs: 0, cooldownMs: 0 } });
    const deliver = async (status) => {
      const cfg = h.host.config(), sent = [];
      const service = createService({ config: cfg, now: () => Date.now(), log: { record() {}, log() {} }, registry: { create(id, type) {
        return { id, type, validate: () => undefined, send: async () => { sent.push(id); }, dispose: async () => {} };
      } } });
      try {
        const req = evaluateRunOutcome({ outcome: { sessionId: "fake", runId: `fake-${status}`, status, startedAt: 0, durationMs: 1, stopReason: "end_turn", toolFailures: [] } }, cfg);
        if (req) service.submit(req);
        await service.flush(1000); return sent;
      } finally { await service.dispose(); }
    };
    assert.deepEqual(await deliver("failed"), ["terminal", "hook"]);
    row(h, "本机通知", true);
    assert.equal(h.frame()[0], "通知设置"); assert.doesNotMatch(h.frame().join(""), /查看问题详情/);
    assert.deepEqual(h.host.config().channels, ["terminal"]);
    assert.deepEqual(h.host.config().rules.runFailed.channels, ["terminal", "hook"]);
    assert.deepEqual(await deliver("completed"), []);
    assert.deepEqual(await deliver("failed"), ["hook"]);
    assert.match(h.frame().join(""), /通知部分可用/);
    row(h, "本机通知", true);
    assert.equal(h.frame()[0], "通知设置");
    assert.equal(h.host.config().providers.find((p) => p.id === "terminal").enabled, true);
    assert.deepEqual(await deliver("failed"), ["terminal", "hook"]);
    assert.deepEqual(h.host.config().rules.runFailed.channels, ["terminal", "hook"]);
    assert.deepEqual(h.host.config().channels, ["terminal"]);
    assert.equal(h.calls.test.length, 0); assert.equal(h.raw().channels[0], "terminal");
  });
  await step("统一取消不冒充渠道关闭，规则例外继续使用；首页关闭才停止该渠道", () => {
    const h = harness({ channels: ["terminal"], rules: { runFailed: { channels: ["terminal"] } } });
    searchItem(h, "channels"); choose(h, "本机通知"); home(h);
    assert.deepEqual(h.host.config().channels, []);
    assert.equal(h.host.config().providers.find((p) => p.id === "terminal").enabled, true);
    assert.match(h.frame().join(""), /本机通知  开启/);
    row(h, "本机通知", true); row(h, "本机通知", true);
    assert.doesNotMatch(h.frame().join(""), /将加入统一|适用规则：/);
    assert.equal(h.frame()[0], "通知设置");
    assert.equal(h.host.config().providers.find((p) => p.id === "terminal").enabled, true);
    assert.deepEqual(h.host.config().channels, []);
    assert.deepEqual(h.host.config().rules.runFailed.channels, ["terminal"]);
  });
  await step("统一选择不重新开启关闭渠道，逐规则路由保持不变", () => {
    const h = harness({ channels: [], providers: [{ id: "terminal", type: "terminal", enabled: false }], rules: { runFailed: { channels: ["terminal"] } } });
    searchItem(h, "channels"); choose(h, "本机通知");
    assert.equal(h.frame()[0], "统一接收选择");
    assert.equal(h.host.config().providers.find((p) => p.id === "terminal").enabled, false);
    assert.deepEqual(h.host.config().channels, ["terminal"]);
    assert.deepEqual(h.host.config().rules.runFailed.channels, ["terminal"]);
  });
  await step("未使用渠道开启需确认加入统一选择，不改逐规则空集合或关闭规则", () => {
    const h = harness({ channels: [], providers: [{ id: "terminal", type: "terminal", enabled: false }], rules: { runFailed: { channels: [] } } });
    row(h, "本机通知", true);
    assert.match(focusedLine(h), /取消/);
    for (const width of [40, 70, 110]) {
      const frame = h.frame(width);
      assert.match(frame.join(""), /开启后加入统一接收选择。跟随统一设置的提醒将使用此渠道，单独设置不变/);
      assert.match(frame.join(""), /→ 取消[\s\S]*开启并加入统一接收/);
      for (const line of frame) assert.ok(tui.visibleWidth(line) <= width);
    }
    assert.doesNotMatch(h.frame().join(""), /适用规则：/);
    h.press(K.enter); assert.deepEqual(h.host.config().channels, []);
    row(h, "本机通知", true); confirm(h);
    assert.deepEqual(h.host.config().channels, ["terminal"]);
    assert.deepEqual(h.host.config().rules.runFailed.channels, []);
    assert.equal(h.host.config().rules.waitingForUser.enabled, false);
    assert.equal(h.calls.test.length, 0);
  });
  await step("恢复默认可能重新开启渠道时也须确认，取消保留关闭状态", () => {
    const h = harness(); row(h, "本机通知", true); h.press("?"); h.press("a");
    assert.match(h.frame()[0], /使用默认设置/); assert.match(focusedLine(h), /取消/);
    h.press(K.enter); assert.equal(h.host.config().providers.find((p) => p.id === "terminal").enabled, false);
    h.press("a"); confirm(h); assert.equal(h.host.config().providers.find((p) => p.id === "terminal").enabled, true);
  });
  await step("a 的真实提交重查失效凭据和最新默认，取消与失败都不清除 Overlay", () => {
    for (const width of [40, 70, 110]) {
      const vault = { value: "fake-restore-only" };
      const h = harness({ channels: [], providers: [{ id: "email", type: "email", enabled: true,
        options: { from: "fake@qq.com", to: ["reader@example.com"] } }], rules: { runFailed: { channels: ["email"], enabled: false } } }, { vault, realActions: true });
      const file = config.userConfigPath(h.dir), bytes = fs.readFileSync(file, "utf8");
      row(h, "邮箱通知", true); h.press("?");
      const before = structuredClone(h.overlay());
      h.press("a");
      assert.match(h.frame(width).join(""), /使用默认设置.*接收选择不变/);
      for (const line of h.frame(width)) assert.ok(tui.visibleWidth(line) <= width);
      h.press(K.test); h.press(K.save); assert.equal(h.calls.test.length, 0);
      h.press(K.enter); assert.deepEqual(h.overlay(), before);
      h.press("a"); h.press(K.esc); assert.deepEqual(h.overlay(), before);
      h.press("a"); delete vault.value; confirm(h);
      assert.match(h.frame(width).join(""), /未配置授权码/);
      for (const line of h.frame(width)) assert.ok(tui.visibleWidth(line) <= width);
      assert.deepEqual(h.overlay(), before); assert.equal(fs.readFileSync(file, "utf8"), bytes);
      // The target default can change while the confirmation is open. Closing needs no credential.
      h.press("a"); const changed = h.raw(); changed.providers[0].enabled = false;
      fs.writeFileSync(file, JSON.stringify(changed)); confirm(h);
      assert.equal(h.host.config().providers.find((p) => p.id === "email").enabled, false);
      assert.deepEqual(h.overlay().providers, {});
      fs.writeFileSync(file, bytes);
      const item = settings.buildSettingItems(h.host.config()).find((item) => item.id === "provider:email");
      h.host.setValue(item, false);
      vault.value = "fake-restore-only";
      h.press("a"); confirm(h);
      assert.equal(h.host.config().providers.find((p) => p.id === "email").enabled, true);
      assert.deepEqual(h.overlay().providers, {});
      assert.deepEqual(h.host.config().channels, []); assert.deepEqual(h.host.config().rules.runFailed.channels, ["email"]);
      assert.equal(h.calls.test.length, 0); assert.equal(fs.readFileSync(file, "utf8"), bytes);
    }
  });
  await step("d 恢复开启渠道前重查可用性，取消与失败保留两层状态且不加入统一选择", () => {
    for (const width of [40, 70, 110]) {
      const h = harness({ channels: [], providers: [{ id: "custom", type: "debug", enabled: false, options: { keep: true } }] }, { realActions: true });
      searchItem(h, "provider:custom"); choose(h, "关闭"); h.press("?"); h.press("d");
      assert.match(h.frame(width).join(""), /恢复内置默认.*接收选择不变.*其他设置不变/);
      const before = structuredClone(h.overlay()), file = config.userConfigPath(h.dir), bytes = fs.readFileSync(file, "utf8");
      h.press(K.enter); assert.deepEqual(h.overlay(), before); assert.equal(fs.readFileSync(file, "utf8"), bytes);
      h.press("d");
      const raw = h.raw(); raw.providers[0].type = "unregistered";
      fs.writeFileSync(file, JSON.stringify(raw)); const changed = fs.readFileSync(file, "utf8");
      confirm(h);
      assert.match(h.frame(width).join(""), /不可用/);
      assert.deepEqual(h.overlay(), before); assert.equal(fs.readFileSync(file, "utf8"), changed);
      for (const line of h.frame(width)) assert.ok(tui.visibleWidth(line) <= width);
      fs.writeFileSync(file, bytes);
      h.press("d"); confirm(h);
      assert.equal(h.host.config().providers[0].enabled, true);
      assert.equal(h.raw().providers[0].enabled, undefined);
      assert.deepEqual(h.raw().providers[0].options, { keep: true }); assert.deepEqual(h.host.config().channels, []);
      assert.deepEqual(h.overlay().providers, {}); assert.equal(h.calls.test.length, 0);
    }
  });
  await step("邮箱页开关使用同一设置项：Enter/Space、两级问号及单项保存不夹带其他修改", () => {
    for (const key of [K.enter, K.space]) for (const width of [40, 70, 110]) {
      const h = harness({}, { vault: { value: "fake-switch-only" }, realActions: true });
      for (const [id, value] of [["provider:email:from", "fake@qq.com"], ["provider:email:to", ["reader@example.com"]],
        ["channels", ["email"]], ["content.mode", "full"], ["rules.runFailed.channels", []]]) {
        const item = settings.buildSettingItems(h.host.config()).find((item) => item.id === id);
        assert.equal(h.host.setValue(item, value).ok, true);
      }
      row(h, "邮箱管理", true); row(h, "邮箱通知"); h.press(key);
      assert.equal(h.host.config().providers.find((p) => p.id === "email").enabled, true);
      h.press("?");
      assert.match(h.frame(width).join(""), /^设置详情：邮箱通知当前值：开启默认值：关闭（内置）/);
      assert.match(h.frame(width).join(""), /a 使用默认值.*d 恢复内置默认/);
      for (const line of h.frame(width)) assert.ok(tui.visibleWidth(line) <= width);
      h.press("?"); assert.equal(h.frame(width)[0], "操作帮助");
      h.press(K.test); assert.equal(h.calls.test.length, 0);
      h.press(K.esc); h.press(K.esc); assert.match(focusedLine(h), /邮箱通知/);
      const before = structuredClone(h.overlay());
      h.press(K.save);
      assert.deepEqual(h.raw(), { providers: [{ id: "email", type: "email", enabled: true }] });
      assert.deepEqual(h.overlay(), before);
      assert.doesNotMatch(JSON.stringify(h.raw()), /fake-switch-only|fake@qq|reader|channels|content/);
      h.press(key); assert.equal(h.host.config().providers.find((p) => p.id === "email").enabled, false);
      h.press(K.save); assert.equal(h.raw().providers[0].enabled, false);
      h.press("?"); h.press("a");
      assert.equal(h.host.config().providers.find((p) => p.id === "email").enabled, false);
      assert.equal(h.overlay().providers.email, undefined);
      assert.deepEqual(h.host.config().channels, ["email"]); assert.deepEqual(h.host.config().rules.runFailed.channels, []);
      assert.equal(h.calls.test.length, 0);
    }
  });
  await step("首页缺邮箱配置直接进入配置，已配置的邮箱可关闭且不发送测试", () => {
    const h = harness(undefined, { vault: {} }); row(h, "邮箱通知", true);
    assert.equal(h.frame()[0], "连接 QQ 邮箱"); assert.equal(h.calls.set.length, 0);
    h.press(K.esc);
    row(h, "邮箱管理", true);
    const ready = harness({ channels: ["email"], providers: [{ id: "email", type: "email", enabled: true, options: { from: "fake@qq.com", to: ["reader@example.com"] } }] }, { vault: { value: "fake" } });
    row(ready, "邮箱通知", true);
    assert.equal(ready.host.config().providers.find((p) => p.id === "email").enabled, false);
    assert.equal(ready.calls.test.length, 0);
    h.host.testEmail = () => ({ ok: false, message: "未发送：请先开启通知总开关。", feedback: { kind: "blocked", next: "home" } });
    h.press(K.test); assert.match(h.frame().join(""), /返回通知设置 ›/);
    row(h, "返回通知设置", true); assert.equal(h.frame()[0], "通知设置");
  });
  await step("Enter/Space 均能关闭已启用但缺地址或授权码的邮箱，关闭后再次操作进入配置", () => {
    for (const key of [K.enter, K.space]) for (const missing of ["from", "to", "credential"]) {
      const options = { from: "fake@qq.com", to: ["reader@example.com"] };
      if (missing === "from") options.from = "";
      if (missing === "to") options.to = [];
      const h = harness({ channels: ["email"], providers: [{ id: "email", type: "email", enabled: true, options }] },
        { vault: missing === "credential" ? {} : { value: "fake" } });
      assert.match(h.frame().join(""), /邮箱通知  开启（(?:缺|授权码不可用)/);
      row(h, "邮箱通知"); h.press(key);
      assert.equal(h.frame()[0], "通知设置");
      assert.match(h.frame().join(""), /邮箱通知  关闭/);
      assert.doesNotMatch(h.frame().join(""), /缺发件地址|缺收件地址|缺授权码/);
      assert.equal(h.host.config().providers.find((p) => p.id === "email").enabled, false);
      assert.deepEqual(h.host.config().channels, ["email"]);
      h.press(key);

      assert.equal(h.frame()[0], missing === "from" ? "填写发件 QQ 邮箱" : missing === "to" ? "填写收件邮箱（多个）" : "连接 QQ 邮箱");
      assert.equal(h.calls.set.length, 1); assert.equal(h.calls.test.length, 0);
    }
  });
  await step("候选自定义与邮箱页开关的 Enter/Space 使用同一入口", () => {
    for (const key of [K.enter, K.space]) {
      const h = harness({ providers: [{ id: "email", type: "email", enabled: false,
        options: { from: "fake@qq.com", to: ["reader@example.com"] } }] }, { vault: { value: "fake" } });
      home(h); row(h, "邮箱管理", true); row(h, "邮箱通知"); h.press(key);
      assert.match(h.frame().join(""), /单独设置的提醒不受影响/);
      assert.equal(h.host.config().providers.find((p) => p.id === "email").enabled, false);
      confirm(h);
      assert.deepEqual(h.host.config().channels, ["terminal", "email"]);
      searchItem(h, "quietHours.start"); row(h, "自定义…"); h.press(key);
      assert.match(h.frame().join(""), /HH:MM.*Enter 应用/);
    }
  });
  await step("错误与异步反馈仅留在操作上下文，不跟随导航或回流到旧页面", async () => {
    const h = harness();
    h.host.reload = () => ({ ok: false, message: "模拟旧页面错误", feedback: { kind: "recoverable" } });
    h.press(K.reload); assert.match(h.frame().join(""), /模拟旧页面错误/);
    row(h, "提醒时机", true); assert.doesNotMatch(h.frame().join(""), /模拟旧页面错误|查看问题详情/);
    h.press(K.esc); assert.doesNotMatch(h.frame().join(""), /模拟旧页面错误|查看问题详情/);
    h.press(K.test); const cb = h.calls.test.at(-1).onProgress;
    row(h, "更多设置", true);
    cb({ id: "late", stage: "result", result: { providerId: "terminal", ok: false, error: "fake" } });
    cb({ id: "late", stage: "finished" });
    assert.doesNotMatch(h.frame().join(""), /发送失败|测试结果与详情/);
    h.press(K.esc); assert.doesNotMatch(h.frame().join(""), /发送失败|测试结果与详情/);
    let resolve;
    h.host.openQqSettings = () => new Promise((done) => { resolve = done; });
    home(h); row(h, "邮箱管理", true); row(h, "连接 QQ 邮箱", true); h.press("\x07");
    h.press(K.esc); resolve({ ok: false, message: "模拟链接错误" }); await Promise.resolve();
    assert.doesNotMatch(h.frame().join(""), /模拟链接错误/);
  });
  await step("原生输入编辑后的提交值通过 Host 验证，不依赖内部编辑器", () => {
    const h = harness(undefined, { vault: { value: "fake-already-connected" } });
    home(h); row(h, "邮箱管理", true); row(h, "发件 QQ 邮箱", true);
    h.press("\x1b[200~long-fake-address@qq.com\x1b[201~"); h.press("\x1b[D"); h.press("\x7f"); h.press(K.enter);
    assert.deepEqual(h.calls.set.at(-1), { id: "provider:email:from", value: "long-fake-address@qq.cm" });
  });
  await step("焦点移动布局稳定，常规修改/撤销/保存不输出横幅，快捷键仅在帮助", () => {
    for (const width of [40, 70, 110]) {
      const h = harness(); const height = h.frame(width).length;
      for (let i = 0; i < 6; i++) {
        assert.equal(h.frame(width).length, height);
        assert.doesNotMatch(h.frame(width).join(""), /Ctrl\+|Enter|↑↓|来源：|仅本对话/); h.press(K.down);
      }
      row(h, "通知总开关", true); assert.doesNotMatch(h.frame(width).join(""), /已应用|仅本对话/);
      assert.match(h.frame(width).join(""), /当前对话.*未保存修改/);
      h.press(K.enter); assert.doesNotMatch(h.frame().join(""), /保存为默认设置/);
      row(h, "更多设置", true);
      h.press("?");
      assert.match(h.frame(width).join(""), /设置详情：通知内容/);
      h.press("?");
      assert.match(h.frame(width).join(""), /Ctrl\+S/);
    }
  });
  await step("服务接受/跳过/失败独立表达，技术错误只在详情且脱敏、不丢失尾部", () => {
    const h = harness(); h.press(K.test); const cb = h.calls.test[0].onProgress;
    cb({ id: "fake", stage: "sending" }); assert.match(h.frame().join(""), /发送中/);
    cb({ id: "fake", stage: "result", result: { providerId: "terminal", ok: false, error: `FAKE_INTERNAL password=fake-private ${"诊断片段 ".repeat(100)}完整诊断尾部` } });
    cb({ id: "fake", stage: "finished" });
    assert.match(h.frame().join(""), /发送失败/);
    assert.doesNotMatch(h.frame().join(""), /FAKE_INTERNAL|fake-private|诊断片段/);
    row(h, "测试结果与详情", true);
    let pages = "";
    for (let i = 0; i < 60; i++) { pages += h.frame(40).join(""); h.press(K.down); }
    assert.match(pages, /FAKE_INTERNAL/); assert.match(pages, /完整诊断尾部/); assert.doesNotMatch(pages, /fake-private/);
    home(h); h.press(K.test);
    h.calls.test[1].onProgress({ id: "skip", stage: "result", result: { providerId: "terminal", ok: true, skipped: true } });
    assert.match(h.frame().join(""), /未发送/); assert.doesNotMatch(h.frame().join(""), /服务已接受/);
  });
  await step("邮箱测试取消、删除地址/凭据与迟到结果不构成当前验证", () => {
    const h = harness({ channels: ["email"], providers: [{ id: "email", type: "email", enabled: true, options: { from: "fake@qq.com", to: ["reader@example.com"] } }] }, { vault: { value: "fake" } });
    home(h); row(h, "邮箱管理", true); h.press(K.test);
    const cb = h.calls.test[0].onProgress;
    cb({ id: "cancel", stage: "cancelled", reason: "disposed" });
    assert.match(h.frame().join(""), /测试：未发送/);
    h.press(K.test); const accepted = h.calls.test.at(-1).onProgress;
    accepted({ id: "accepted", stage: "result", result: { providerId: "email", ok: true } });
    accepted({ id: "accepted", stage: "cancelled", reason: "disposed" });
    assert.match(h.frame().join(""), /测试：服务已接受，尚未确认收件/);
    h.press(K.test); const stopped = h.calls.test.at(-1).onProgress;
    stopped({ id: "stopped", stage: "sending" }); stopped({ id: "stopped", stage: "cancelled", reason: "disposed" });
    assert.match(h.frame().join(""), /测试：结果未知/);
    assert.doesNotMatch(h.frame().join(""), /未发送/);
    h.press(K.test); h.calls.test.at(-1).onProgress({ id: "no-result", stage: "finished" });
    assert.match(h.frame().join(""), /测试：结果未知/);
    h.press(K.test); const late = h.calls.test.at(-1).onProgress;
    row(h, "收件邮箱（多个）", true); for (const _ of "reader@example.com") h.press("\x7f"); h.press(K.enter);
    late({ id: "late", stage: "result", result: { providerId: "email", ok: true } });
    assert.match(h.frame().join(""), /测试：未测试/);
    row(h, "断开连接", true); h.press(K.down); h.press(K.enter);
    assert.match(h.frame().join(""), /QQ 邮箱未连接/);
    assert.doesNotMatch(h.frame().join(""), /服务已接受|断开连接/);
    assert.match(focusedLine(h), /连接 QQ 邮箱/);
    row(h, "邮箱通知", true);
    assert.equal(h.host.config().providers.find((p) => p.id === "email").enabled, false, "不完整配置也必须可以关闭渠道");
  });
  await step("有效状态不把空路由例外、缺凭据、本机不可用或等级过滤称为全面开启", () => {
    const label = (raw, options = {}) => channels.controlStatus(harness(raw).host.config(), { restrictions: [], hasCredential: false, ...options }).label;
    assert.equal(label({ rules: { runFailed: { channels: [] } } }), "通知部分可用");
    assert.match(label({ channels: ["email"], providers: [{ id: "email", type: "email", enabled: true }] }), /暂无可用/);
    assert.match(label(undefined, { terminalIssue: "fake-unavailable" }), /暂无可用/);
    assert.match(label({ minLevel: "error", rules: { runFailed: { enabled: false }, compactFailed: { enabled: false } } }), /等级筛选暂停/);
    assert.match(label(undefined, { configError: true }), /配置异常/);
    assert.match(label({ channels: ["hook"], providers: [{ id: "hook", type: "webhook", enabled: true }] }, { channelIssues: ["hook"] }), /暂无可用/);
    assert.match(label(undefined, { restrictions: [{ label: "强制静默", reason: "fake" }] }), /通知已停止/);
    assert.match(label({ providers: [{ id: "terminal", type: "noop", enabled: true }] }), /暂无可用/);
  });
  await step("普通渠道开关 Enter/Space 均直接恢复，Esc 不撤销；不夹带统一选择", () => {
    for (const key of [K.enter, K.space]) {
      const h = harness({ channels: [], providers: [{ id: "terminal", type: "terminal", enabled: false }],
        rules: { runFailed: { channels: ["terminal"], enabled: false } } });
      row(h, "本机通知"); h.press(key);
      assert.equal(h.frame()[0], "通知设置");
      assert.equal(h.host.config().providers.find((p) => p.id === "terminal").enabled, true);
      assert.deepEqual(h.host.config().channels, []);
      assert.equal(h.host.config().rules.runFailed.enabled, false);
      assert.equal(h.calls.test.length, 0); assert.equal(h.calls.save.length, 0);
      h.press(K.esc); assert.equal(h.done(), true);
      assert.equal(h.host.config().providers.find((p) => p.id === "terminal").enabled, true);
    }
  });
  await step("统一接收选择增删直接应用，只改路由不改变渠道开关", () => {
    const h = harness({ channels: [] });
    searchItem(h, "channels"); choose(h, "本机通知");
    assert.equal(h.frame()[0], "统一接收选择");
    assert.deepEqual(h.host.config().channels, ["terminal"]);
    h.press(K.space); assert.deepEqual(h.host.config().channels, []);
    assert.equal(h.host.config().providers.find((p) => p.id === "terminal").enabled, true);
  });
  await step("字段详情优先当前值、默认值和还原操作，全局帮助有独立入口", () => {
    for (const width of [40, 70, 110]) {
      const h = harness({ enabled: false });
      row(h, "通知总开关"); h.press("?");
      const details = h.frame(width).join("");
      assert.match(details, /^设置详情：通知总开关当前值：关闭默认值：关闭内置默认：开启/);
      assert.match(details, /a 使用默认值.*d 恢复内置默认/);
      assert.doesNotMatch(details, /Ctrl\+|↑↓|Enter|邮箱授权码/);
      h.press("?"); assert.equal(h.frame(width)[0], "操作帮助");
      h.press(K.esc); assert.match(h.frame(width)[0], /设置详情/);
      home(h); row(h, "更多设置", true); row(h, "操作帮助", true);
      assert.equal(h.frame(width)[0], "操作帮助");
      h.press(K.esc); assert.match(focusedLine(h), /操作帮助/);
    }
  });
  await step("长邮箱与中英文混排保留页面标记，焦点不改变行宽", () => {
    const h = harness({ providers: [{ id: "email", type: "email", options: { from: "long-sender-address@qq.com", to: ["long-reader-address@example.com"] } }] }, { vault: { value: "fake-layout-existing" } });
    home(h); row(h, "邮箱管理", true);
    for (const width of [40, 70, 110]) {
      const addressRows = h.frame(width).filter((line) => /发件 QQ 邮箱|收件邮箱（多个）/.test(line));
      assert.equal(addressRows.length, 2);
      for (const line of addressRows) {
        assert.ok(line.endsWith(" ›"), `页面标记不应被原生列表二次裁切：${line}`);
        assert.ok(tui.visibleWidth(line) <= width - 2);
      }
    }
  });
  await step("删除授权码明确说明全对话影响，默认取消且不外发", () => {
    const h = harness(undefined, { vault: { value: "fake-delete-only" } });
    home(h); row(h, "邮箱管理", true); row(h, "断开连接", true);
    for (const width of [40, 70, 110]) {
      const frame = h.frame(width);
      assert.match(frame.join(""), /当前系统用户的所有 Pi 对话.*不撤销 QQ 端授权，不修改开关或路由/);
      for (const line of frame) assert.ok(tui.visibleWidth(line) <= width);
    }
    assert.match(focusedLine(h), /取消/);
    h.press(K.enter); assert.deepEqual(h.calls.credential, []);
    row(h, "断开连接", true); h.press(K.esc);
    assert.match(focusedLine(h), /断开连接/);
    assert.equal(h.calls.test.length, 0);
  });
  await step("40/70/110 列主要页面布局快照、重复渲染、焦点和滚动回归", () => {
    const frames = {};
    const h = harness(undefined, { vault: {} });
    const capture = (name) => {
      for (const width of [40, 70, 110]) {
        const frame = h.frame(width);
        assert.deepEqual(h.frame(width), frame);
        h.component.invalidate(); assert.deepEqual(h.frame(width), frame);
        for (const line of frame) assert.ok(tui.visibleWidth(line) <= width, `${name}: ${line}`);
        assert.doesNotMatch(frame.slice(name === "email-advanced" ? 1 : 0).join(""), /·/, `${name}: 不使用中点分隔文案`);
        if (!["help", "field-details", "email-connect-address", "email-connect-code"].includes(name)) assert.ok(frame.some((line) => line.includes("→ ")), `${name} focus missing`);
        assert.ok(frame.every((line, index) => index === 0 || line !== "" || frame[index - 1] !== ""), "不应有固定空白");
        frames[`${name}-${width}`] = frame;
      }
    };
    capture("home");
    row(h, "通知总开关", true); capture("home-paused-pending"); h.press(K.enter);
    row(h, "本机通知", true); capture("home-unavailable"); h.press(K.enter);
    row(h, "提醒时机", true); capture("reminders"); home(h);
    home(h); row(h, "邮箱管理", true); capture("email");
    row(h, "连接 QQ 邮箱", true); capture("email-connect-address"); h.press("fake@qq.com"); h.press("\t");
    h.press("fake-layout-only"); capture("email-connect-code"); h.press(K.enter);
    row(h, "保存为默认设置", true); capture("save-review"); h.press(K.esc);
    h.press(K.status); for (let i = 0; i < 24; i++) h.press(K.down); capture("diagnostics-bottom");
    assert.match(h.frame(40).join(""), /诊断行 23/);
    h.press(K.esc); assert.match(focusedLine(h), /保存为默认设置/);
    row(h, "收件邮箱（多个）", true); h.press("reader@example.com"); h.press(K.enter);
    row(h, "邮箱通知", true); capture("email-enable"); confirm(h); capture("email-ready");
    row(h, "高级设置", true); capture("email-advanced"); h.press(K.esc);
    row(h, "断开连接", true); capture("email-disconnect"); h.press(K.esc);
    row(h, "邮箱通知");
    h.press(K.test);
    h.calls.test[0].onProgress({ id: "snapshot", stage: "result", result: { providerId: "email", ok: false, error: "FAKE_FAILURE password=fake-layout-private" } });
    h.calls.test[0].onProgress({ id: "snapshot", stage: "finished" }); capture("email-test-failed");
    h.host.saveChanges = () => ({ ok: false, message: "保存失败：默认设置未改动，当前对话修改仍保留。", feedback: { kind: "unknown", next: "diagnostics", details: ["模拟写入失败"] } });
    row(h, "保存为默认设置", true); h.press(K.down); h.press(K.enter); capture("save-failed");
    home(h); row(h, "更多设置", true); row(h, "操作帮助", true); capture("help"); h.press(K.esc);
    home(h); row(h, "通知总开关"); h.press("?"); capture("field-details"); h.press(K.esc);
    searchItem(h, "content.mode"); h.press(K.save); capture("candidates"); home(h);
    const unused = harness({ channels: [], providers: [{ id: "terminal", type: "terminal", enabled: false }] });
    row(unused, "本机通知", true);
    for (const width of [40, 70, 110]) frames[`enable-review-${width}`] = unused.frame(width);
    if (updateLayouts) updatedLayouts = frames;
    else assert.deepEqual(frames, JSON.parse(fs.readFileSync(layoutFile, "utf8")));
  });
  await step("Pi 亮色/暗色主题在 40/70/110 列保持相同可见布局，标题中性且焦点突出", () => {
    const frames = updatedLayouts ?? JSON.parse(fs.readFileSync(layoutFile, "utf8"));
    for (const name of ["light", "dark"]) {
      const theme = getThemeByName(name); assert.ok(theme, `Pi 内置主题 ${name}`);
      const h = harness(undefined, { theme, vault: {} });
      const check = (page, source = h) => {
        for (const width of [40, 70, 110]) {
          const frame = source.frame(width);
          assert.deepEqual(frame.map(plain), frames[`${page}-${width}`].map(plain), `${name} ${page} ${width}`);
          for (const line of frame) assert.ok(tui.visibleWidth(line) <= width);
          assert.equal(frame[0], theme.bold(plain(frame[0])), "标题仅使用主题字重，不叠加强调色（非 TTY 时字重可为空）");
          if (!["help", "field-details", "email-connect-address", "email-connect-code"].includes(page)) assert.ok(frame.some((line) => plain(line).startsWith("→ ") && line.includes("\x1b[")), "焦点保持主题样式");
          assert.doesNotMatch(frame.slice(page === "email-advanced" ? 1 : 0).join(""), /·/);
        }
      };
      const themedRow = (label, open = false) => row(h, label, open);
      h.press(K.enter); h.press(K.enter); // Match the snapshot's explicit session override at its default value.
      check("home"); themedRow("提醒时机", true); check("reminders"); h.press(K.esc);
      themedRow("邮箱管理", true); check("email");
      themedRow("连接 QQ 邮箱", true); check("email-connect-address"); h.press("fake@qq.com"); h.press("\t");
      h.press("fake-layout-only"); check("email-connect-code"); h.press(K.enter);
      themedRow("保存为默认设置", true); check("save-review"); h.press(K.esc);
      themedRow("收件邮箱（多个）", true); h.press("reader@example.com"); h.press(K.enter);
      themedRow("邮箱通知", true); check("email-enable"); h.press(K.down); h.press(K.enter); check("email-ready");
      themedRow("高级设置", true); check("email-advanced"); h.press(K.esc);
      themedRow("断开连接", true); check("email-disconnect"); h.press(K.esc);
      themedRow("邮箱通知");
      h.press(K.test);
      h.calls.test[0].onProgress({ id: "themed", stage: "result", result: { providerId: "email", ok: false, error: "FAKE_FAILURE password=fake-layout-private" } });
      h.calls.test[0].onProgress({ id: "themed", stage: "finished" }); check("email-test-failed");
      assert.ok(h.frame().includes(theme.fg("error", "测试：发送失败")), "测试失败使用语义错误色");
      h.press(K.esc); themedRow("更多设置", true); themedRow("操作帮助", true); check("help");
      h.press(K.esc); h.press(K.esc); themedRow("通知总开关"); h.press("?"); check("field-details");
      h.press(K.esc); h.press("/"); h.press("content.mode"); h.press(K.enter); h.press(K.save); check("candidates");
      const unused = harness({ channels: [], providers: [{ id: "terminal", type: "terminal", enabled: false }] }, { theme });
      unused.press(K.down); unused.press(K.down); unused.press(K.enter); check("enable-review", unused);
    }
  });
  await step("Ctrl+O 可分页、重读动作可见，Ctrl+T 独立于业务开关", () => {
    const h = harness({ enabled: false }); h.press(K.status); assert.equal(h.frame()[0], "状态与诊断"); row(h, "重新读取配置", true); assert.equal(h.calls.reload, 1);
    h.press(K.esc); h.press(K.test); assert.equal(h.calls.test.length, 1);
  });
  if (updatedLayouts && failures.length === 0) {
    fs.writeFileSync(layoutFile, JSON.stringify(updatedLayouts, null, 2) + "\n");
  }
}

export async function runUiChecks({ updateLayouts = false } = {}) {
  try {
    await runChecks({ updateLayouts });
  } finally {
    cleanup();
    process.off("exit", cleanup);
  }
  console.log(`UI: ${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exitCode = 1;
}

if (import.meta.main) await runUiChecks();
