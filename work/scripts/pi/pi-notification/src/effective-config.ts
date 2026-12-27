import { activatingEmail, emailActivationIssue } from "./channels.ts";
import { isDisabledByEnv, type ConfigLoadResult } from "./config.ts";
import type { CredentialStatus } from "./mail/credentials.ts";
import { applyOverlay, type SessionOverlay } from "./settings-state.ts";
import type { NotificationConfig, ProviderConfig } from "./types.ts";

/** 同一基线产生声明与运行快照。临时静默和缺少凭据都不回写用户声明或路由。 */
export function effectiveConfig(disk: ConfigLoadResult, overlay: SessionOverlay, current: NotificationConfig,
  status: (provider: ProviderConfig) => CredentialStatus) {
  const { config: declared, problems, warnings: overlayWarnings = [] } = applyOverlay(disk.config, overlay);
  const warnings = [...disk.warnings, ...problems, ...overlayWarnings];
  const providers = declared.providers.map(provider => {
    // 文件降级时只允许原有的本机回退，不能由会话新增邮箱重建外发渠道。
    if (disk.degraded && provider.type !== "terminal") return { ...provider, enabled: false };
    if (!activatingEmail(current, declared, provider)) return provider;
    const issue = emailActivationIssue(declared, () => status(provider), provider.id);
    if (!issue) return provider;
    warnings.push({ path: `providers.${provider.id}.enabled`, message: `邮箱未开启：${issue}` });
    return { ...provider, enabled: false };
  });
  const config = { ...declared, enabled: declared.enabled && !isDisabledByEnv(), providers };
  return { declared, load: { ...disk, config, warnings } };
}
