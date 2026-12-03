/** Task-oriented view models. No IO, terminal styling, or delivery side effects. */
import { defaultConfig, mergeConfig } from "./config.ts";
import { buildSettingItems, RULE_INFOS, type SettingItem } from "./settings.ts";
import { emailRequirement, enabledChannelUsage, rulesUsingChannel } from "./channels.ts";
import { resolveChannels } from "./rules.ts";
import { QQ_AUTH_ENV, type CredentialStatus } from "./mail/credentials.ts";
import type { NotificationConfig } from "./types.ts";

export type SaveScope = "all" | "email";

/** Resolve the current operation context once, without changing gates or routing. */
export function settingsTestTarget(config: NotificationConfig, item?: SettingItem, pageId?: string): { channels: string[]; emailOnly: boolean } {
  const channelId = (pageId === "email-config" || pageId === "email-local" || pageId === "email-advanced") ? "email" : pageId === "home" ? item?.providerId : undefined;
  const ruleKey = item?.rule?.key ?? RULE_INFOS.find((rule) => pageId === `rule:${rule.key}`)?.key;
  return {
    channels: channelId ? [channelId] : ruleKey ? resolveChannels(config, config.rules[ruleKey]) : [...config.channels],
    emailOnly: channelId === "email",
  };
}

/** Canonical leaves avoid counting the same switch through both ordinary and expert controls.
 * Overlay presence is NOT dirtiness: an explicitly pinned value may already match the default.
 * Compare raw values, not formatted summaries (mixed states and inherit must remain distinct).
 */
export function pendingSettings(config: NotificationConfig, raw: unknown, override: (item: SettingItem) => unknown, scope: SaveScope = "all"): SettingItem[] {
  const base = mergeConfig(defaultConfig(), raw ?? {}, "user-defaults").config;
  const seen = new Set<string>();
  return buildSettingItems(config).filter((item) => {
    if (item.paths) return false;
    const identity = item.userPath;
    if (seen.has(identity)) return false;
    seen.add(identity);
    if (scope === "email" && item.id !== "channels" && item.providerId !== "email") return false;
    return override(item) !== undefined && JSON.stringify(item.read(config)) !== JSON.stringify(item.read(base));
  });
}

export function emailNeedsSetup(config: NotificationConfig, hasCredential: boolean): boolean {
  const email = config.providers.find((provider) => provider.id === "email" && provider.type === "email");
  return !!email && emailRequirement(email, hasCredential) !== undefined;
}

/** Includes disabled rules: re-enabling a channel must not silently change their future routing. */
export function channelRules(config: NotificationConfig, id: string): string[] {
  const used = rulesUsingChannel(config, id);
  return RULE_INFOS.filter((rule) => used.includes(rule.key)).map((rule) => rule.label);
}

export function emailSetup(config: NotificationConfig, credential: CredentialStatus): {
  label: string;
  next?: "connect" | "from" | "to" | "enable" | "route";
  hint?: string;
} {
  if (credential.state !== "configured") {
    if (credential.source === "environment") return { label: "启动环境授权码无效", hint: `请修正 ${QQ_AUTH_ENV} 后重启 Pi。` };
    return credential.state === "missing" || credential.issue?.code === "service_unavailable"
      ? { label: "QQ 邮箱未连接", next: "connect" }
      : { label: "本机授权码不可用", next: "connect", hint: "查看高级设置中的凭据说明与诊断。" };
  }
  const email = config.providers.find((provider) => provider.id === "email" && provider.type === "email");
  const missing = emailRequirement(email, true);
  const label = credential.source === "environment" ? "已配置 · 由启动环境提供" : "QQ 邮箱已连接";
  if (missing === "from") return { label, next: "from", hint: "下一步：填写发件 QQ 邮箱" };
  if (missing === "to") return { label, next: "to", hint: "下一步：填写收件邮箱" };
  if (email?.enabled && !enabledChannelUsage(config, "email")) return { label, next: "route", hint: "当前没有提醒通过邮箱发送" };
  return { label, next: email?.enabled ? undefined : "enable" };
}
