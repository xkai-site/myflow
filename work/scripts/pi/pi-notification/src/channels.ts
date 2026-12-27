/** Pure channel prerequisites and rule usage. No IO, credentials, rendering or notifier creation. */
import { isDeepStrictEqual } from "node:util";
import { channelProblem } from "./providers/catalog.ts";
import { enabledRoutes, resolveChannels } from "./rules.ts";
import type { CredentialStatus } from "./mail/credentials.ts";
import type { NotificationConfig } from "./types.ts";

type Provider = NotificationConfig["providers"][number];
export type EmailRequirement = "transport" | "from" | "to" | "credential";
export function emailRequirement(provider: Provider | undefined, hasCredential: boolean): EmailRequirement | undefined {
  return provider && !provider.options.transport
    ? "transport"
    : !provider?.options.from
    ? "from"
    : !Array.isArray(provider.options.to) || !provider.options.to.length
    ? "to"
    : !hasCredential
    ? "credential"
    : undefined;
}
/** Shared preflight for every explicit email enable operation. */
export function emailActivationIssue(config: NotificationConfig, credential: () => CredentialStatus, id = "email"): string | undefined {
  const provider = config.providers.find(entry => entry.id === id && entry.type === "email");
  const missing = emailRequirement(provider, true);
  if (missing === "transport") return "请先选择邮件服务商（缺少 transport）。";
  if (missing === "from") return "请填写发件邮箱地址。";
  if (missing === "to") return "请填写收件邮箱地址。";
  const problem = channelProblem(provider!);
  if (problem) return problem;
  const status = credential();
  return status.state === "configured" ? undefined : status.message;
}

export function activatingEmail(current: NotificationConfig, next: NotificationConfig, provider: Provider): boolean {
  if (!provider.enabled || provider.type !== "email") return false;
  const previous = current.providers.find(entry => entry.id === provider.id && entry.type === "email");
  return !previous?.enabled || (!current.enabled && next.enabled) || previous.options.from !== provider.options.from
    || !isDeepStrictEqual(previous.options.transport, provider.options.transport)
    || !isDeepStrictEqual(previous.options.to, provider.options.to);
}
/** Disabled rules count too: reopening a gate must preserve their future routing. */
export function rulesUsingChannel(config: NotificationConfig, id: string): Array<keyof NotificationConfig["rules"]> {
  return (Object.keys(config.rules) as Array<keyof NotificationConfig["rules"]>).filter((key) =>
    resolveChannels(config, config.rules[key]).includes(id)
  );
}
export function enabledChannelUsage(config: NotificationConfig, id: string): number {
  return rulesUsingChannel(config, id).filter((key) => config.rules[key].enabled).length;
}
export function emailReadiness(config: NotificationConfig, credential: CredentialStatus, id = "email"): { label: string; usedBy: number } {
  const hasCredential = credential.state === "configured";
  const provider = config.providers.find(entry => entry.id === id && entry.type === "email");
  const usedBy = enabledChannelUsage(config, id);
  const missing = emailRequirement(provider, hasCredential);
  const label = !provider
    ? "未配置"
    : missing === "transport"
    ? "未选择邮件服务商"
    : missing === "from"
    ? "缺发件地址"
    : missing === "to"
    ? "缺收件地址"
    : channelProblem(provider)
    ? "邮箱配置无效"
    : missing === "credential" && credential.issue?.code === "invalid_environment"
    ? "启动环境授权码无效"
    : missing === "credential" && credential.issue?.code === "locked"
    ? "凭据库未解锁"
    : missing === "credential" && credential.state !== "missing"
    ? "凭据读取失败"
    : missing === "credential"
    ? "缺授权码"
    : !provider.enabled
    ? "配置就绪但渠道关闭"
    : !config.enabled
    ? "总开关已关"
    : !usedBy
    ? "渠道开启但未被规则使用"
    : "已就绪且正在被规则使用";
  return { label, usedBy };
}
export function emailTestBlockReason(config: NotificationConfig, credential: () => CredentialStatus, id = "email"): string | undefined {
  if (!config.enabled) return "通知总开关已关闭，请先开启通知。";
  const provider = config.providers.find(entry => entry.id === id && entry.type === "email");
  if (!provider?.enabled) return "请先开启邮箱通知。";
  return emailActivationIssue(config, credential, id);
}

function availability(config: NotificationConfig, id: string, hasCredential: boolean, terminalIssue?: string, issues: readonly string[] = []) {
  const provider = config.providers.find(entry => entry.id === id);
  if (!provider) return "missing";
  if (!provider.enabled) return "disabled";
  if (provider.type === "noop") return "noop";
  if (provider.type === "email") {
    const missing = emailRequirement(provider, hasCredential);
    if (missing) return missing;
  }
  if (issues.includes(id) || (provider.type === "terminal" && terminalIssue) || channelProblem(provider)) return "unavailable";
  return enabledChannelUsage(config, id) ? "ready" : "unused";
}
export function channelState(
  config: NotificationConfig,
  id: string,
  hasCredential: boolean,
  terminalIssue?: string,
  channelIssues: readonly string[] = []
): string {
  const labels = {
    missing: "未配置", disabled: "关闭", noop: "不发送", unavailable: "开启（不可用）",
    transport: "开启（未选择邮件服务商）", from: "开启（缺发件地址）", to: "开启（缺收件地址）", credential: "开启（授权码不可用）",
    ready: "开启", unused: "开启（未使用）",
  };
  return labels[availability(config, id, hasCredential, terminalIssue, channelIssues)];
}
/** Effective availability summary; it is not a delivery receipt. */
export interface ControlStatus {
  label: string;
  tone: "text" | "warning" | "error";
}
export function controlStatus(
  config: NotificationConfig,
  options: {
    restrictions: { label: string; reason: string }[];
    degraded?: boolean;
    configError?: boolean;
    quiet?: boolean;
    terminalIssue?: string;
    channelIssues?: readonly string[];
    hasCredential: boolean;
    hasCredentialFor?(id: string): boolean;
  }
): ControlStatus {
  const state = (label: string, tone: ControlStatus["tone"] = "warning"): ControlStatus => ({ label, tone });
  if (options.restrictions.length) return state("强制静默，通知已停止");
  if (options.degraded || options.configError) return state("配置异常，请查看诊断", "error");
  if (!config.enabled) return state("通知已暂停");
  const enabled = enabledRoutes(config);
  if (!enabled.length) return state("没有开启的提醒时机");
  const used = [...new Set(enabled.flatMap(route => route.channels))];
  if (!used.length) return state("未选择接收方式");
  const available = used.filter(
    id => availability(config, id, options.hasCredentialFor?.(id) ?? options.hasCredential, options.terminalIssue, options.channelIssues) === "ready"
  );
  if (!available.length) return state("暂无可用接收方式", "error");
  const eligible = enabled.filter(route => route.meetsMinimum);
  if (!eligible.length) return state("当前通知均被等级筛选暂停");
  const deliverable = eligible.filter(route => route.channels.some(id => available.includes(id)));
  if (!deliverable.length) return state("符合等级的通知无可用接收方式");
  if (options.quiet)
    return state(config.quietHours.exceptLevels.length ? "免打扰中，仅接收例外等级" : "免打扰中，通知已暂停");
  const partial = available.length < used.length || deliverable.length < enabled.length;
  return state(partial ? "通知部分可用" : "通知已开启", partial ? "warning" : "text");
}

export type ChannelActivation =
  | { kind: "ready"; addUnified: boolean }
  | { kind: "routing"; target: "rules" | "timing"; message: string }
  | { kind: "email"; field: EmailRequirement }
  | { kind: "blocked"; message: string };
export function channelActivation(
  config: NotificationConfig,
  id: string,
  hasCredential: boolean,
  channelIssues: readonly string[] = []
): ChannelActivation {
  const provider = config.providers.find((entry) => entry.id === id);
  if (!provider || channelIssues.includes(id))
    return { kind: "blocked", message: "此接收方式暂不可用。请查看配置详情。" };
  const missing = provider.type === "email" ? emailRequirement(provider, hasCredential) : undefined;
  if (missing && missing !== "credential") return { kind: "email", field: missing };
  const problem = channelProblem(provider);
  if (problem) return { kind: "blocked", message: "此接收方式暂不可用。请查看配置详情。" };
  if (missing) return { kind: "email", field: missing };
  if (provider.type === "email") {
    if (enabledChannelUsage(config, id)) return { kind: "ready", addUnified: false };
    const active = Object.values(config.rules).filter((rule) => rule.enabled);
    if (!active.length) return { kind: "routing", target: "timing", message: "没有开启的提醒规则，请先选择提醒时机。" };
    if (!active.some((rule) => rule.channels === "inherit")) {
      return { kind: "routing", target: "rules", message: "已开启的提醒均有独立接收方式，请选择要发送到邮箱的规则。" };
    }
    return { kind: "ready", addUnified: true };
  }
  return { kind: "ready", addUnified: !config.channels.includes(id) && !rulesUsingChannel(config, id).length };
}
