import { isDeepStrictEqual } from "node:util";
import { UnavailableDeliveryError, UnconfirmedDeliveryError } from "./delivery-error.ts";
import { sanitizeError } from "./log.ts";
import { supportsDetails } from "./providers/catalog.ts";
import type { DeliveryResult, Logger, NotificationConfig, NotificationRequest, Notifier, NotifierRegistry, ProviderConfig } from "./types.ts";

interface Channel {
  definition: ProviderConfig;
  lifetime: AbortController;
  notifier?: Notifier;
}

/** 请求绑定入队时的渠道代次和全文许可，不在出队时重新按 ID 寻址。 */
export interface DeliveryBinding {
  channels: ReadonlyMap<string, Channel>;
  details?: AbortSignal;
}

export function createDeliveryChannels(
  config: NotificationConfig, registry: NotifierRegistry, log: Logger, now: () => number,
  blocked: () => "silenced" | "disabled" | undefined,
) {
  const releasing = new Set<Promise<void>>();
  let source: ProviderConfig[] | undefined;
  let channels = new Map<string, Channel>();
  let details: AbortController | undefined;

  async function release(notifier: Notifier): Promise<void> {
    try {
      await notifier.dispose();
    } catch (error) {
      log.log("debug", `渠道释放失败（已忽略）: id=${notifier.id}`, {
        error: sanitizeError(error instanceof Error ? error.message : String(error)),
      });
    }
  }

  function retire(channel: Channel): void {
    channel.lifetime.abort(new UnconfirmedDeliveryError("接收方式已变更，发送结果未知"));
    if (!channel.notifier) return;
    const pending = release(channel.notifier);
    releasing.add(pending);
    void pending.finally(() => releasing.delete(pending));
  }

  function update(): void {
    const previous = channels;
    source = config.enabled ? config.providers : undefined;
    channels = new Map();
    for (const provider of source ?? []) {
      const current = previous.get(provider.id);
      // 等价声明保留正常实例和熔断状态；降级占位符可能因环境恢复而重新可用。
      const channel = current && !current.notifier?.skipped && isDeepStrictEqual(current.definition, provider)
        ? current
        : { definition: structuredClone(provider), lifetime: new AbortController() };
      channels.set(provider.id, channel);
    }
    for (const [id, channel] of previous) {
      if (channels.get(id) !== channel) retire(channel);
    }
    if (config.enabled && config.content.mode === "full") {
      details ??= new AbortController();
    } else {
      details?.abort(new UnconfirmedDeliveryError("全文许可已撤回，发送结果未知"));
      details = undefined;
    }
  }

  function refresh(): void {
    if (source !== (config.enabled ? config.providers : undefined) || !!details !== (config.enabled && config.content.mode === "full")) update();
  }

  function bind(): DeliveryBinding {
    refresh();
    return { channels, details: details?.signal };
  }

  async function deliver(
    binding: DeliveryBinding, providerId: string, request: NotificationRequest, signal: AbortSignal, manualTest: boolean,
  ): Promise<DeliveryResult> {
    const channel = binding.channels.get(providerId);
    const admissionIssue = (): string | undefined => {
      const limit = blocked();
      if (limit) return limit === "silenced" ? "本对话已强制静默" : "提醒总开关已关闭";
      refresh();
      if (channels.get(providerId) !== channel) return "此接收方式已变更，未发送旧通知";
      if (signal.aborted) return "发送已取消";
    };
    const skip = (error: string): DeliveryResult => ({ providerId, ok: false, skipped: true, attempts: 0, error, durationMs: 0 });
    const issue = admissionIssue();
    if (issue) return skip(issue);
    if (!channel) return skip("未在配置中定义的接收方式");
    const { definition, lifetime } = channel;
    if (!definition.enabled) return skip("此接收方式已关闭");
    const started = now();
    let attempts = 0;
    try {
      const notifier = channel.notifier ??= registry.create(providerId, definition.type, definition.options);
      const unavailable = notifier.skipped ?? (manualTest ? notifier.validate(definition.options) : undefined);
      if (unavailable) return skip(sanitizeError(unavailable));
      const { details: content, ...brief } = request;
      const grant = content && supportsDetails(definition.type) && !binding.details?.aborted ? binding.details : undefined;
      const signals = [signal, lifetime.signal];
      if (grant) signals.push(grant);
      attempts = 1; // 无重试装饰器的渠道只尝试一次。
      await notifier.send(grant || !content ? request : brief, AbortSignal.any(signals), {
        onAttempts: count => { attempts = count; },
        admissionIssue: () => admissionIssue() ?? (grant?.aborted ? "提醒内容设置已变更，未发送旧通知" : undefined),
      });
      return { providerId, ok: true, attempts, durationMs: now() - started };
    } catch (error) {
      return {
        providerId, ok: false, attempts,
        ...(error instanceof UnavailableDeliveryError ? { skipped: true } : {}),
        error: sanitizeError(error instanceof Error ? error.message : String(error)),
        durationMs: now() - started,
      };
    }
  }

  async function dispose(): Promise<void> {
    for (const channel of channels.values()) retire(channel);
    channels.clear();
    await Promise.all(releasing);
  }

  return { bind, deliver, update, dispose };
}
