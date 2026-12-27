/** Application operations and read-only diagnostics for notification settings.
 * Owns session transactions, atomic defaults, credential IO and test submission.
 * No terminal component or SDK context: callers supply the reload operation.
 */

import { randomUUID } from "node:crypto";

import {
  describeConfig,
  loadConfig,
  isDisabledByEnv,
  userConfigPath,
  writeUserDefault,
  deleteUserDefault,
  type ConfigLoadResult,
} from "./config.ts";
import { emailContent } from "./mail/content.ts";
import { sanitize, sanitizeError } from "./log.ts";
import { createMailCredentials, QQ_MAIL_URL, QQ_AUTH_HELP_URL, credentialModeLabel, type MailCredentials, type CredentialSavePlan, type CredentialMode, type CredentialStatus, type CredentialIssue, type CredentialResult } from "./mail/credentials.ts";
import { createDefaultTerminalIo, selectTerminalChannel } from "./providers/terminal.ts";
import { evaluateRunOutcome } from "./rules.ts";
import { channelProblem } from "./providers/catalog.ts";
import { mailProfiles, resolveMailTarget, type MailTarget } from "./mail/profiles.ts";
import { credentialEnv, mailTargetId, sameMailTarget } from "./mail/identity.ts";
import { buildSettingItems, channelLabel, type SettingItem, type SettingPatch, type SettingValue } from "./settings.ts";
import { validMailboxId, validateSettingsSave, patchOperations, applyOverlay, applySettingPatch, settingSnapshot, settingUserFilePatch, itemRemovals, builtinDefaultValue, clearItemOverride, sessionOverrideValue, pendingPatch, type SessionOverlay } from "./settings-state.ts";
import { emailActivationIssue, channelActivation, controlStatus, emailReadiness, emailRequirement, emailTestBlockReason, type ChannelActivation } from "./channels.ts";
import type { ApiSnapshot, Logger, NotificationConfig, NotificationService, RunOutcome, RunSummary, TestProgress } from "./types.ts";

export type ItemValue = SettingValue | SettingValue[];
export interface ActionResult {
  ok: boolean;
  message: string;
  feedback?: { kind: "blocked" | "recoverable" | "unknown" | "progress" | "delivery"; next?: "email" | "diagnostics" | "home"; details?: string[] };
}
export interface SettingsRestriction { label: string; reason: string }
export interface SettingsTestResult extends ActionResult { unsubscribe?: () => void }
export interface SettingsHost {
  config(): NotificationConfig;
  emailDeclaredEnabled(id?: string): boolean;
  configureEmail(id: string, transport: Record<string, unknown>, create: boolean): ActionResult;
  completeConnection(plan: { save(value: string): ActionResult }, value: string, from: string | undefined, id: string): ActionResult;
  userRaw(): unknown;
  runtimeState(): { degraded?: boolean; configError?: boolean; quiet?: boolean; terminalIssue?: string; channelIssues?: string[]; hasCredentialFor?(id: string): boolean };
  sessionOverride(item: SettingItem): unknown;
  restrictions(): SettingsRestriction[];
  setValue(item: SettingItem, value: ItemValue): ActionResult;
  /** Snapshot the effective value, never a hovered candidate. */
  saveDefault(item: SettingItem): ActionResult;
  saveChanges(items: readonly SettingItem[]): ActionResult;
  channelActivation(id: string): ChannelActivation;
  enableChannel(id: string, confirmUnified?: boolean): ActionResult;
  test(channels?: string[], onProgress?: (progress: TestProgress) => void): SettingsTestResult;
  testEmail(onProgress?: (progress: TestProgress) => void, id?: string): SettingsTestResult;
  credentialState(id?: string): CredentialStatus;
  credentialEnvironment(id: string): string | undefined;
  localCredentialState(id?: string): CredentialStatus;
  prepareCredentialSave(id?: string, sender?: string): CredentialSavePlan;
  credentialManagementIssue(id?: string): CredentialIssue | undefined;
  credentialStorage?(id?: string): ReturnType<NonNullable<MailCredentials["storage"]>> | undefined;
  selectCredentialStorage?(mode: CredentialMode, id?: string): ActionResult;
  saveCredential(value: string, expectedMode?: CredentialMode, id?: string): ActionResult;
  deleteCredential(expectedMode?: CredentialMode, id?: string): ActionResult;
  openQqSettings(destination?: "help"): ActionResult | Promise<ActionResult>;
  reload(): ActionResult;
  statusLines(): string[];
  followUserDefault(item: SettingItem): ActionResult;
  restoreBuiltinDefault(item: SettingItem): ActionResult;
  itemScope(item: SettingItem): string[];
  preview(): { ok: boolean; message: string; lines: string[] };
}
export function testBlockMessage(reason: string): string {
  const messages: Record<string, string> = {
    silenced: "未发送：当前对话已强制静默，无法开启通知。", disabled: "未发送：请先开启通知总开关。",
    below_min_level: "未发送：此通知的重要程度低于接收范围。", no_channels: "未发送：请先选择接收方式。",
    no_available_channels: "未发送：选中的接收方式已关闭或不存在；请检查接收方式开关。", duplicate: "未发送：该测试已提交。",
    filtered: "未发送：该通知被当前设置筛选。", queue_full: "未发送：等待发送的提醒已满，请稍后重试。",
    queue_replaced: "未发送：等待期间被更重要的提醒替换，请重试。", disposed: "未发送：设置已重载或对话已结束，请重新打开设置测试。",
    internal_error: "测试未完成：请在状态与诊断中查看原因。",
  };
  return messages[reason] ?? "测试未完成。请查看诊断后重试。";
}

export interface SettingsDeps {
  credentials: MailCredentials;
  credentialsFor?(target: MailTarget): MailCredentials;
  /** Optional browser/link capability belongs to the host, never to the mail core. */
  openUrl?(url: string): Promise<boolean>;
  log: Logger;
  config(): NotificationConfig;
  configLoad(): ConfigLoadResult;
  /** Declaration last read from disk plus this conversation's overlay, before any runtime guard.
   * Activation checks compare against it so a downgrade already in effect (email closed for a
   * missing credential) is never mistaken for a channel this operation opens. */
  declared(): NotificationConfig;
  service(): NotificationService;
  agentDir(): string;
  /** Re-reads the config and applies the current session overlay, without rebuilding the extension. */
  reload(): void;
  /** Session-level silence flag, set by `--no-notify`. */
  isSilenced(): boolean;
  /** Session id loaded at first enable, used for display. */
  sessionId(): string | undefined;
  /** True while a user prompt is open. */
  isWaitingForUser?(): boolean;
  apiSnapshot?(): ApiSnapshot;
  /** Session overlay; writes go through `setOverlay`. */
  overlay(): SessionOverlay;
  /** Writes the overlay: applies the effective config and persists a session entry. */
  setOverlay(next: SessionOverlay): void;
  /** Raw user file, re-read on every call, used for the presence of sparse user defaults. */
  userRaw(): unknown;
}

/** Local preflight only: no probe, channel creation, or network request. Technical reasons stay
 * in diagnostics, while the model receives only the unusable ids. */
function channelProblems(config: NotificationConfig): Array<{ id: string; reason: string }> {
  return config.providers.flatMap((provider) => {
    const reason = provider.type === "email" && emailRequirement(provider, true) ? undefined : channelProblem(provider);
    return reason ? [{ id: provider.id, reason }] : [];
  });
}

// No backend or legacy environment is available before an additional account has a sender.
const unbound = createMailCredentials({
  get: () => undefined, check() {},
  set() { throw new Error("未指定发件地址"); },
  delete() { throw new Error("未指定发件地址"); },
}, () => undefined, undefined, "PI_NOTIFY_SMTP_AUTH_<账号标识>");

function account(deps: SettingsDeps, config: NotificationConfig, id = "email", sender?: string): MailCredentials {
  const provider = config.providers.find(entry => entry.id === id && entry.type === "email");
  if (provider && !provider.options.transport) return unbound;
  if (!provider || !deps.credentialsFor) return deps.credentials;
  const from = sender ?? provider.options.from;
  if (!from) return id === "email" && (provider.options.transport as { profile: string }).profile === "qq" ? deps.credentials : unbound;
  return deps.credentialsFor(resolveMailTarget({ ...provider.options, from }));
}

function credentialAvailable(deps: SettingsDeps, config: NotificationConfig, id: string): boolean {
  const provider = config.providers.find(entry => entry.id === id && entry.type === "email");
  return !!provider && !emailRequirement(provider, true) && account(deps, config, id).status().state === "configured";
}

function formatStatus(deps: SettingsDeps): string {
  const config = deps.config();
  const load = deps.configLoad();
  const snapshot = deps.service().snapshot();
  const selection = selectTerminalChannel(createDefaultTerminalIo().environment());

  const email = config.providers.find((provider) => provider.id === "email");
  const primary = account(deps, config);
  const credential = primary.status();
  const emailConfigured = email?.enabled === true && emailRequirement(email, credential.state === "configured") === undefined;
  const lines: string[] = [];
  const effective = controlStatus(config, { restrictions: forcedOff(deps) ? [{ label: "强制静默", reason: "" }] : [],
    hasCredential: credential.state === "configured", hasCredentialFor: id => credentialAvailable(deps, config, id), configError: load.errors.length > 0, degraded: load.degraded,
    quiet: deps.service().isQuietHours(), terminalIssue: selection.channel === "none" ? selection.reason ?? "不可用" : undefined,
    channelIssues: channelProblems(config).map((entry) => entry.id) });
  lines.push(`pi-notification: ${effective.label}`);
  if (forcedOff(deps)) lines.push(`  限制来源：${[deps.isSilenced() ? "--no-notify" : "", isDisabledByEnv() ? "PI_NOTIFY_DISABLE" : ""].filter(Boolean).join("、")}`);
  const readiness = emailReadiness(config, credential);
  lines.push(`  邮箱：${readiness.label}；${readiness.usedBy} 类提醒使用邮箱。`);
  for (const provider of config.providers) {
    if (provider.type !== "email" || provider.id === "email") continue;
    const status = account(deps, config, provider.id).status();
    lines.push(`  邮箱 ${provider.id}：${emailReadiness(config, status, provider.id).label}；${status.message}`);
  }
  lines.push("  诊断详情：");
  for (const issue of channelProblems(config)) lines.push(`  ${channelLabel(issue.id)}：${issue.reason}`);
  lines.push(`  规则/渠道: ${describeConfig(config)}`);
  if (deps.sessionId()) lines.push(`  会话: ${deps.sessionId()}${deps.isWaitingForUser?.() ? "（等待用户输入）" : ""}`);
  for (const problem of load.errors) lines.push(`  ⚠ 配置错误 ${problem.path}: ${problem.message}`);
  for (const problem of load.warnings) lines.push(`  提示 ${problem.path}: ${problem.message}`);
  // “Rule enabled” only means “passes the filter”; it is never a promise that a notification was
  // delivered, and no enabled channel is a state worth spelling out.
  const enabledProviders = config.providers.filter((provider) => provider.enabled);
  lines.push(enabledProviders.length === 0
    ? "  送达前提: 没有启用的渠道，通知不会发送"
    : `  送达前提: ${enabledProviders.length} 个渠道启用；规则开启只表示通过筛选，实际送达取决于渠道可用性`);
  lines.push(
    `  合并/冷却: 同运行窗口 ${config.coalesce.windowMs}ms / 同 kind 冷却 ${config.coalesce.cooldownMs}ms`
    + ` / 工具失败 ${config.rules.toolFailed.mode}(${config.rules.toolFailed.threshold})`,
  );
  const quiet = config.quietHours;
  lines.push(`  静默时段: ${quiet.start}–${quiet.end}（${!quiet.enabled ? "未开启" : deps.service().isQuietHours() ? "当前生效" : "当前未生效"}；本地时间；例外 ${quiet.exceptLevels.join(",") || "无"}）`);  lines.push(`  配置来源: ${load.sources.join(" → ")}${load.degraded ? "（已降级）" : ""}`);
  lines.push(`  用户默认: ${userConfigPath(deps.agentDir())}（未单独保存的项使用内置默认）`);
  const storage = credential.source === "environment" ? undefined : primary.storage?.();
  if (storage) lines.push(`  凭据存储方式：${"mode" in storage ? credentialModeLabel[storage.mode] : storage.issue.message}`);
  const credentialStatus = credential.message;
  const profile = mailProfiles.find(entry => entry.id === (email?.options.transport as { profile?: string })?.profile);
  lines.push(`  终端机制: ${selection.channel}${selection.reason ? `（${selection.reason}）` : ""}；邮箱 ${email?.enabled ? (emailConfigured ? "已启用且参数齐全" : "已启用但不可用") : "已关闭"}；${profile?.id === "qq" ? "QQ SMTP" : profile?.label ?? "SMTP"} 授权码：${credentialStatus}`);
  lines.push(
    `  投递统计: 成功 ${snapshot.delivered} / 失败 ${snapshot.failed} / 跳过 ${snapshot.skipped} / 去重 ${snapshot.deduped}`
    + ` / 合并 ${snapshot.coalesced} / 冷却 ${snapshot.cooled}`
    + ` / 丢弃 ${snapshot.dropped} / 在队 ${snapshot.queued} / 在途 ${snapshot.active}`,
  );
  const api = deps.apiSnapshot?.();
  lines.push(`  机器 API（独立开关）: 配置${config.api.enabled ? "开启" : "关闭"} / 当前${api?.enabled ? "开启" : "关闭"}${forcedOff(deps) ? "（强制静默：通知与 API 均不外发）" : ""}`);
  if (api) {
    lines.push(`  API 统计: 成功 ${api.delivered} / 失败 ${api.failed} / 丢弃 ${api.dropped} / 在队 ${api.queued} / 在途 ${api.active}；best-effort，无补发/心跳`);
    if (api.lastError) lines.push(`  API 错误: ${sanitizeError(api.lastError)}`);
  }
  for (const [providerId, counts] of Object.entries(snapshot.byProvider)) {
    lines.push(`  渠道 ${providerId}: 成功 ${counts.delivered} / 失败 ${counts.failed} / 跳过 ${counts.skipped}`);
  }
  lines.push(`  上次成功: ${snapshot.lastOkAt ? new Date(snapshot.lastOkAt).toLocaleString() : "—"}`);
  if (snapshot.lastError) {
    const smtpDiagnostic = /^(.*)，SMTP 错误代码：([A-Z0-9_]{1,32})$/.exec(snapshot.lastError);
    if (smtpDiagnostic) {
      lines.push(`  上次错误: ${smtpDiagnostic[1]}`);
      lines.push(`  SMTP 错误代码: ${smtpDiagnostic[2]}`);
    } else {
      lines.push(`  上次错误: ${snapshot.lastError}`);
    }
  }
  // The four diagnostic groups the status page keeps apart: config blocking, current silence, the
  // self-test submission and the real delivery counters. Placed after the session line so the
  // waiting state stays inside the first page.
  lines.push("  服务接受不代表实际送达，请检查接收端。");
  return lines.map((line) => sanitizeError(line, Math.max(1, line.length))).join("\n");
}

function configView(config: NotificationConfig): string {
  // Provider options may hold arbitrary header or query credentials; never guess secret names
  // with a regex.
  const visible = { ...config, api: { enabled: config.api.enabled, options: "[隐藏，请在用户配置文件查看]" },
    providers: config.providers.map(({ options: _options, ...provider }) => ({ ...provider, options: "[隐藏，请在配置文件查看]" })) };
  return sanitize(JSON.stringify(visible, null, 2), 12000);
}

/** While the session is force-silenced the UI must not be able to turn notifications on. */
function forcedOff(deps: SettingsDeps): boolean {
  return deps.isSilenced() || isDisabledByEnv();
}

/**
 * Connects the UI write requests to the real config and persistence.
 *
 * Enter (setValue) writes the session overlay, effective immediately and preserved across
 * `/reload` for the same conversation. Ctrl+S (saveDefault) performs one sparse write and then
 * re-reads the config so both the current value and the user default are fresh.
 */
export function createSettingsHost(deps: SettingsDeps): SettingsHost {
  /** Short user-facing summaries and separate, redacted diagnostics. */
  const blocked = (message: string, next: "email" | "diagnostics" | "home" = "diagnostics"): ActionResult =>
    ({ ok: false, message, feedback: { kind: "blocked", next } });
  const failed = (message: string, details: string[] = []): ActionResult => ({ ok: false, message,
    feedback: { kind: details.length ? "recoverable" : "unknown", next: "diagnostics", details: (details.length ? details : ["此操作未返回详细错误信息，无法确定原因。"]).map((text) => sanitizeError(text, Math.max(1, text.length))) } });

  /** Session-level restrictions that override the user's own setting; shown as extra limits, never as a user default. */
  const restrictions = (): SettingsRestriction[] => {
    const list: SettingsRestriction[] = [];
    if (deps.isSilenced()) list.push({ label: "强制静默", reason: "--no-notify" });
    if (isDisabledByEnv()) list.push({ label: "强制静默", reason: "PI_NOTIFY_DISABLE" });
    return list;
  };

  const credentials = (id = "email", sender?: string) => account(deps, deps.config(), id, sender);
  const emailActivationMessage = (id: string, config = deps.config()) => emailActivationIssue(config, () => account(deps, config, id).status(), id) ?? "请先完成邮箱配置。";
  const activation = (config: NotificationConfig, id: string) => channelActivation(config, id, credentialAvailable(deps, config, id));
  /** The current declaration on one baseline: re-applying the overlay undoes runtime-only
   * downgrades, so “before” and “after” describe what the user declared, not what the host allows. */
  const declaredOn = (base: NotificationConfig) => applyOverlay(base, deps.overlay()).config;
  /** All gate writes share prerequisites; restoration never consumes the plan's routing suggestion.
   * `before` must come from the same baseline as `next`, otherwise a channel the runtime closed on
   * its own (email without a credential) looks like a new activation of an untouched channel. */
  const checkActivation = (next: NotificationConfig, explicitChannels: readonly string[] = [],
    before: NotificationConfig = deps.config()): ActionResult | undefined => {
    for (const provider of next.providers) {
      // 目标不完整时无法绑定开启覆盖，仍要向用户报告缺少的启用条件。
      const explicit = explicitChannels.includes(provider.id);
      if (!provider.enabled && !explicit) continue;
      const opening = explicit || !before.providers.find((entry) => entry.id === provider.id)?.enabled;
      const resumingEmail = provider.type === "email" && !before.enabled && next.enabled;
      if (!opening && !resumingEmail) continue;
      if (opening && forcedOff(deps)) return blocked("强制静默期间无法开启通知。");
      const plan = activation(next, provider.id);
      if (plan.kind === "blocked") return blocked(plan.message);
      if (plan.kind === "email") return blocked(emailActivationMessage(provider.id, next), "email");
    }
    return undefined;
  };
  const fromDisk = (overlay = deps.overlay()) => applyOverlay(loadConfig({ agentDir: deps.agentDir() }).config, overlay).config;

  // 编辑、使用默认值和恢复内置值都可能改变授权身份。只关闭这次操作涉及的邮箱。
  const applyItem = (base: NotificationConfig, next: SessionOverlay, id?: string) => {
    const checked = applyOverlay(base, next);
    // 重读时已隔离的异常渠道不能阻止用户关闭其他渠道，编辑该渠道本身仍须通过校验。
    checked.problems = checked.problems.filter(problem => id === undefined
      ? !problem.path.startsWith("providers.")
      : problem.path === `providers.${id}.options`);
    if (!id || checked.problems.length) return checked;
    const before = deps.declared().providers.find(provider => provider.id === id);
    const after = checked.config.providers.find(provider => provider.id === id);
    if (before?.type === "email" && after?.type === "email" && !sameMailTarget(before.options, after.options)) {
      next.providers = { ...next.providers, [id]: false };
      // 空覆盖可能直接返回磁盘基线，不可就地修改。
      const providers = checked.config.providers.map(provider => provider === after ? { ...after, enabled: false } : provider);
      return { ...checked, config: { ...checked.config, providers } };
    }
    return checked;
  };

  const applyPatch = (item: SettingItem, patch: SettingPatch): ActionResult => {
    const next = applySettingPatch(deps.overlay(), deps.declared(), patch);
    const checked = applyItem(deps.declared(), next, item.providerId);
    // 仅关闭总开关不会新增外发权限。其他字段的旧错误仍由配置合成层隔离并报告。
    const closing = patch.kind === "path" && patch.path === "enabled" && patch.value === false;
    if (!closing && checked.problems.length) {
      return failed(`未应用${item.label}。请检查配置。`, checked.problems.map((problem) => `${problem.path}: ${problem.message}`));
    }
    const issue = checkActivation(checked.config,
      patchOperations(patch).flatMap((op) => op.kind === "providers" && op.value ? [op.id] : []), deps.declared());
    if (issue) return issue;
    deps.setOverlay(next);
    return { ok: true, message: "" };
  };

  const savePatch = (current: NotificationConfig, patch: SettingPatch) => writeUserDefault(deps.agentDir(),
    raw => settingUserFilePatch(raw, current, patch),
    (saved, raw) => validateSettingsSave(raw, saved, current, patch));

  const sendTest = (channels: string[], onProgress?: (progress: TestProgress) => void) => {
    if (forcedOff(deps)) return blocked(testBlockMessage("silenced"));
    const id = `manual:${randomUUID()}`;
    const sessionId = deps.sessionId();
    const result = deps.service().submit({
      level: "info", kind: "run_completed", title: "Pi 测试提醒", body: "固定内容测试。请检查接收端；服务接受不代表实际送达。",
      dedupeKey: id, channels: [...channels], meta: { sessionId: sessionId ?? "manual", runId: id, level: "info" },
    }, { manualTest: true, onProgress: (event) => { if (deps.sessionId() === sessionId) onProgress?.(event); } });
    deps.log.record({ event: "notify_test", id, accepted: result.accepted, channels, ...(result.accepted ? {} : { reason: result.reason }) });
    if (!result.accepted && result.reason === "internal_error") return failed("无法完成测试。请查看诊断后重试。");
    return result.accepted ? { ok: true, message: "测试：等待发送", feedback: { kind: "progress" as const }, unsubscribe: result.unsubscribe }
      : blocked(testBlockMessage(result.reason), result.reason === "disabled" || result.reason === "no_channels" || result.reason === "no_available_channels" ? "home" : "diagnostics");
  };

  const connectionKey = (id: string, sender?: string) => {
    const provider = deps.config().providers.find(entry => entry.id === id && entry.type === "email");
    return provider && mailTargetId({ ...provider.options, from: sender ?? provider.options.from });
  };
  const changedTarget = (): CredentialResult => {
    const message = "邮箱账号或服务器已变更，请重新连接。";
    return { ok: false, message, issue: { code: "store_changed", stage: "prepare", message } };
  };
  let credentialRevision = 0;
  const logCredentialSave = (result: CredentialResult): CredentialResult => {
    credentialRevision++;
    deps.log.record({ event: "notify_mail_credential_saved", ok: result.ok, ...(!result.ok ? { code: result.issue.code, stage: result.issue.stage } : {}) });
    return result;
  };

  return {
    config: () => deps.config(),
    userRaw: () => deps.userRaw(),
    emailDeclaredEnabled: (id = "email") => deps.declared().providers.some(provider => provider.id === id && provider.type === "email" && provider.enabled),
    runtimeState: () => {
      const terminal = selectTerminalChannel(createDefaultTerminalIo().environment());
      return { hasCredentialFor: id => credentialAvailable(deps, deps.config(), id), degraded: deps.configLoad().degraded, configError: deps.configLoad().errors.length > 0, quiet: deps.service().isQuietHours(), channelIssues: channelProblems(deps.config()).map((entry) => entry.id),
        terminalIssue: terminal.channel === "none" ? terminal.reason ?? "不可用" : undefined };
    },
    sessionOverride: (item) => sessionOverrideValue(deps.overlay(), item),
    restrictions,

    setValue(item, value) {
      if (item.id === "enabled" && forcedOff(deps) && value === true) return blocked("强制静默期间无法开启通知。");
      return applyPatch(item, item.patch(value));
    },

    channelActivation: (id) => forcedOff(deps) ? { kind: "blocked", message: "强制静默期间无法开启通知。" } : activation(deps.config(), id),

    enableChannel(id, confirmUnified = false) {
      // Confirmation is not authority: recheck current prerequisites before committing.
      if (forcedOff(deps)) return blocked("强制静默期间无法开启通知。");
      const current = deps.config();
      const plan = activation(current, id);
      if (plan.kind === "blocked") return blocked(plan.message);
      if (plan.kind === "email") return blocked(emailActivationMessage(id), "email");
      if (plan.kind === "routing") return blocked(plan.message, "email");
      if (plan.addUnified && !confirmUnified) return blocked("加入统一接收选择前需要确认。");
      const item = buildSettingItems(current).find((entry) => entry.providerId === id && !entry.providerOptionPath)!;
      const opening = !item.read(current);
      if (!opening && !plan.addUnified) return { ok: true, message: "" };
      return applyPatch(item, { kind: "compound", operations: [
        ...(opening ? [{ kind: "providers" as const, id, value: true }] : []),
        ...(plan.addUnified ? [{ kind: "path" as const, path: "channels", value: [...current.channels, id] }] : []),
      ] });
    },

    saveDefault(item) {
      if (item.id === "enabled" && forcedOff(deps)) {
        return blocked("强制静默期间不能保存通知总开关。");
      }
      const current = deps.config();
      const result = savePatch(current, settingSnapshot(item, current));
      if (!result.ok) {
        const problems = result.problems.map((problem) => sanitizeError(`${problem.path}: ${problem.message}`));
        deps.log.record({ event: "notify_default_write_failed", item: item.id, problems });
        return failed(`保存失败：${item.label}。默认设置未改动，当前对话修改仍保留。`, result.problems.map((problem) => `${problem.path}: ${problem.message}`));
      }
      deps.reload(); // Re-read only after a successful write, so both layers refresh together.
      deps.log.record({ event: "notify_default_saved", item: item.id, path: item.paths ?? item.userPath });
      return { ok: true, message: "" };
    },

    saveChanges(items) {
      if (!items.length) return { ok: true, message: "" };
      if (forcedOff(deps) && items.some((item) => item.id === "enabled" || (item.providerId && !item.providerOptionPath && item.read(deps.config()) === true))) {
        return blocked("强制静默期间不能保存通知总开关或开启接收方式。");
      }
      const current = deps.config();
      const result = savePatch(current, pendingPatch(items, current));
      if (!result.ok) {
        deps.log.record({ event: "notify_defaults_write_failed", items: items.map((item) => item.id), problems: result.problems.map((problem) => sanitizeError(`${problem.path}: ${problem.message}`)) });
        return failed("保存失败：默认设置未改动，当前对话修改仍保留。请查看详情后重试。", result.problems.map((problem) => `${problem.path}: ${problem.message}`));
      }
      deps.reload();
      deps.log.record({ event: "notify_defaults_saved", items: items.map((item) => item.id) });
      return { ok: true, message: "" };
    },

    configureEmail(id, transport, create) {
      const existing = deps.config().providers.find(provider => provider.id === id);
      if (create && (!validMailboxId(id) || existing)) return blocked("请输入未使用的渠道 ID：以字母开头，限 64 位字母、数字、下划线和连字符。");
      if (!create && existing?.type !== "email") return blocked("邮箱渠道已变更，请重新打开设置。");
      const next = structuredClone(deps.overlay());
      if (create) {
        next.mailboxes = [...(next.mailboxes ?? []), id];
        next.providers[id] = false;
      }
      next.providerOptions = { ...next.providerOptions, [id]: { ...next.providerOptions[id], transport } };
      const checked = applyItem(deps.declared(), next, id);
      if (checked.problems.length) return blocked(checked.problems[0].message);
      deps.setOverlay(next);
      return { ok: true, message: "已设置邮件服务商，请确认账号和授权后开启。" };
    },

    testEmail(onProgress, id = "email") {
      if (forcedOff(deps)) return blocked(testBlockMessage("silenced"));
      const reason = emailTestBlockReason(deps.config(), () => credentials(id).status(), id);
      if (reason) return blocked(`邮箱测试未发送：${reason}`, !deps.config().enabled ? "home" : "email");
      return sendTest([id], onProgress);
    },

    credentialState(id) {
      const status = credentials(id).status();
      return { ...status, revision: status.revision + credentialRevision };
    },
    credentialEnvironment(id) {
      const provider = deps.config().providers.find(entry => entry.type === "email" && entry.id === id);
      return provider?.options.transport && provider.options.from ? credentialEnv(resolveMailTarget(provider.options)) : undefined;
    },
    localCredentialState: (id) => credentials(id).localStatus(),
    prepareCredentialSave(id = "email", sender) {
      const plan = credentials(id, sender).prepareSave();
      if (plan.kind === "blocked") return plan;
      const target = connectionKey(id, sender);
      return { ...plan, save(value) {
        if (target !== connectionKey(id, sender)) return changedTarget();
        return logCredentialSave(plan.save(value));
      } };
    },
    completeConnection(plan, value, from, id) {
      const item = buildSettingItems(deps.config()).find(entry => entry.id === `provider:${id}:from`);
      if (!item) return blocked("邮箱渠道已变更，请重新连接。");
      const result = plan.save(value);
      if (!result.ok || !from || item.read(deps.config()) === from) return result;
      const address = applyPatch(item, item.patch(from));
      return address.ok ? result : { ...address, message: `授权码已保存，但发件邮箱未应用。${address.message}` };
    },
    credentialManagementIssue: id => credentials(id).managementIssue(),
    ...(deps.credentials.storage && deps.credentials.selectStorage ? {
      credentialStorage: (id?: string) => credentials(id).storage?.(),
      selectCredentialStorage(mode: CredentialMode, id?: string) {
        credentialRevision++;
        const result = credentials(id).selectStorage!(mode);
        return result.ok ? result : blocked(result.message, "email");
      },
    } : {}),

    saveCredential(value, expectedMode, id) {
      const result = logCredentialSave(credentials(id).save(value, expectedMode));
      return result.ok ? result : blocked(result.message, "email");
    },

    deleteCredential(expectedMode, id) {
      credentialRevision++;
      const result = credentials(id).delete(expectedMode);
      deps.log.record({ event: "notify_mail_credential_deleted", ok: result.ok, ...(!result.ok ? { code: result.issue.code, stage: result.issue.stage } : {}) });
      return result.ok ? result : blocked(result.message, "email");
    },

    async openQqSettings(destination) {
      const url = destination === "help" ? QQ_AUTH_HELP_URL : QQ_MAIL_URL;
      const manual = "请复制页面上的官方链接到浏览器。";
      if (!deps.openUrl) return { ok: true, message: manual };
      try {
        return await deps.openUrl(url) ? { ok: true, message: "已请求打开官方链接。" }
          : { ok: false, message: `当前宿主无法打开浏览器。${manual}` };
      } catch { return { ok: false, message: `打开浏览器失败。${manual}` }; }
    },

    test(channels, onProgress) {
      return sendTest(channels ?? deps.config().channels, onProgress);
    },

    reload() {
      // Compare two declarations read on the same layer: the last one and the candidate. A channel
      // the runtime already downgraded is closed in both, so this never blocks an unrelated reload.
      const issue = checkActivation(fromDisk(), [], deps.declared());
      if (issue) return issue;
      deps.reload();
      const load = deps.configLoad();
      deps.log.record({ event: "notify_reload", degraded: load.degraded });
      return load.degraded || load.errors.length > 0
        ? failed("配置异常。请修复后重新读取。", load.errors.map((problem) => `${problem.path}: ${problem.message}`))
        : { ok: true, message: "" };
    },

    /** “沿用以后默认”: drop only this conversation's override, so the user default applies again. */
    followUserDefault(item) {
      const next = clearItemOverride(deps.overlay(), item);
      const load = loadConfig({ agentDir: deps.agentDir() });
      const checked = applyItem(load.config, next, item.providerId);
      const problems = [...load.errors, ...checked.problems];
      if (problems.length) return failed(`未恢复${item.label}。当前对话修改仍保留。`, problems.map((problem) => `${problem.path}: ${problem.message}`));
      const issue = checkActivation(checked.config, [], declaredOn(load.config));
      if (issue) return issue;
      deps.setOverlay(next);
      deps.log.record({ event: "notify_override_cleared", item: item.id });
      return { ok: true, message: "" };
    },

    /** “恢复此项内置默认”: clear the user default and the conversation override for one item. */
    restoreBuiltinDefault(item) {
      const next = clearItemOverride(deps.overlay(), item);
      // The declaration before the removal, on the disk layer. The candidate built inside the file
      // transaction is the matching “after”: comparing the runtime config instead would treat a
      // channel the host already downgraded as opened by this operation.
      const before = declaredOn(loadConfig({ agentDir: deps.agentDir() }).config);
      let issue: ActionResult | undefined;
      // Validate the actual post-removal defaults inside the file transaction, before either layer changes.
      const result = deleteUserDefault(deps.agentDir(), itemRemovals(item, deps.config(), deps.overlay()), (base) => {
        const checked = applyItem(base, next, item.providerId);
        if (checked.problems.length) return checked.problems;
        // 自定义邮箱删除 enabled 后默认开启。不能只检查会话中的账号，却在磁盘开启另一个账号。
        if (item.providerId && !item.providerOptionPath && item.read(base) === true && item.read(checked.config) === false) {
          issue = blocked("默认邮箱账号与当前授权目标不同，请先核对并保存账号。", "email");
        } else {
          issue = checkActivation(checked.config, [], before);
        }
        return issue ? [{ path: item.userPath, message: issue.message }] : [];
      });
      if (issue) return issue;
      if (!result.ok) {
        const problems = result.problems.map((problem) => sanitizeError(`${problem.path}: ${problem.message}`));
        deps.log.record({ event: "notify_default_delete_failed", item: item.id, problems });
        return failed(`恢复失败：${item.label}。默认设置未改动。`, result.problems.map((problem) => `${problem.path}: ${problem.message}`));
      }
      // Only after the file is clean does the conversation override go away: a failed write must not
      // silently drop this conversation's value.
      deps.setOverlay(next);
      deps.log.record({ event: "notify_default_removed", item: item.id, path: item.userPath });
      if (item.id === "enabled" && forcedOff(deps) && builtinDefaultValue(item) === true) {
        // The default really is back to on, but the session-level silence still wins; never bypass it.
        return { ok: true, message: "默认设置已恢复；当前仍强制静默。", feedback: { kind: "blocked", next: "diagnostics" } };
      }
      return { ok: true, message: "" };
    },

    /**
     * Read-only example body. A clone of the effective config is used with the completion rule turned
     * on only for the example, and the data is fixed: nothing reads the conversation, and nothing is
     * submitted, so a preview can never notify anyone.
     */
    preview() {
      const config: NotificationConfig = structuredClone(deps.config());
      config.rules.runCompleted = { ...config.rules.runCompleted, enabled: true };
      const outcome: RunOutcome = {
        sessionId: "preview", runId: "preview", status: "completed", startedAt: 0,
        durationMs: 155000, stopReason: "stop", toolFailures: [],
        costUsd: 0.0246, finalReply: "已修复登录问题。\n\n- 已添加回归测试。",
      };
      const summary: RunSummary = { sessionName: "示例会话", contextPercent: 42 };
      const request = evaluateRunOutcome({ outcome, summary }, config);
      const lines = ["固定数据示例，不读取当前对话，不发送通知。"];
      if (request) {
        lines.push(`标题：${request.title}`);
        if (request.details) lines.push("", "仅邮箱追加以下内容：", ...emailContent(request).text.split("\n"));
        else lines.push("正常完成时无额外正文；异常原因会放在正文。");
      }
      deps.log.record({ event: "notify_preview" });
      return { ok: true, message: "通知预览（内容示意，不会发送）", lines };
    },

    itemScope: (item) => itemRemovals(item, deps.config(), deps.overlay()).map((entry) => entry.kind === "path"
      ? buildSettingItems(deps.config()).find((candidate) => candidate.userPath === entry.path)?.label ?? "此设置项"
      : `${channelLabel(entry.id)}${entry.kind === "provider" ? "开关" : "设置"}`),
    statusLines: () => formatStatus(deps).split("\n"),
  };
}

/** Reused by the non-TUI branches: sanitized status text and config view. */
export { formatStatus as formatNotifyStatus, configView as notifyConfigView };
