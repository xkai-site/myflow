/**
 * Delivery service: threshold filtering, dedupe, quiet hours, coalescing window and
 * cooldown, bounded queue, concurrent delivery, timeout and idempotent dispose.
 * It only cares that a notification goes out; it does not know where events come from
 * and knows channels only by `providerId`.
 *
 * Hard constraints:
 *  - `submit()` is synchronous, never awaits the network and never throws; delivery
 *    runs as an independent task.
 *  - `flush(timeoutMs)` is only for shutdown paths and always has a budget.
 */

import { setImmediate as nextTurn } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { sanitizeError } from "./log.ts";
import { UnavailableDeliveryError } from "./delivery-error.ts";
import { isDisabledByEnv } from "./config.ts";
import { createNoopNotifier } from "./providers/noop.ts";
import type {
  DeliveryResult,
  Logger,
  NotificationConfig,
  NotificationRequest,
  NotificationService,
  Notifier,
  NotifierRegistry,
  ServiceSnapshot,
  SubmitOptions,
  SubmissionResult,
  TestProgress,
} from "./types.ts";

export interface ServiceOptions {
  config: NotificationConfig;
  registry: NotifierRegistry;
  log: Logger;
  now(): number;
  isSilenced?(): boolean;
}

import { LEVEL_RANK } from "./types.ts";

/** Cap on remembered dedupe keys, so a long-lived process cannot grow without bound. */
const DEDUPE_LIMIT = 512;

type ProviderTable = ReadonlyMap<string, NotificationConfig["providers"][number]>;
interface QueuedDelivery {
  request: NotificationRequest;
  providers: ProviderTable;
}

export function createService(options: ServiceOptions): NotificationService & { updateProviders(): void } {
  const { config, registry, log, now } = options;
  const notifiers = new Map<string, Notifier>();
  let providersSource: NotificationConfig["providers"] | undefined;
  let providersEnabled: boolean | undefined;
  let providers: ProviderTable = new Map();
  function providersById(): ProviderTable {
    if (providersSource !== config.providers || providersEnabled !== config.enabled) {
      providersSource = config.providers;
      providersEnabled = config.enabled;
      // 不变的接收方式沿用原引用；改过再改回也不能复活旧请求。
      providers = new Map(config.providers.map((provider) => {
        const previous = providersEnabled ? providers.get(provider.id) : undefined;
        return [provider.id, previous && isDeepStrictEqual(previous, provider) ? previous : { ...provider }];
      }));
      notifiers.clear();
    }
    return providers;
  }

  const queue: QueuedDelivery[] = [];
  // Only explicit tests have observers; bounded by active + queued work and removed on every completion path.
  const observers = new Map<NotificationRequest, (progress: TestProgress) => void>();
  const testRequests = new WeakSet<NotificationRequest>();
  function progress(req: NotificationRequest, stage: TestProgress["stage"], result?: DeliveryResult, reason?: string): void {
    const observer = observers.get(req);
    if (stage === "finished" || stage === "cancelled") observers.delete(req);
    try { observer?.({ id: req.dedupeKey, stage, ...(result ? { result } : {}), ...(reason ? { reason } : {}) }); }
    catch { /* A closed or faulty UI must never affect delivery or escape a hook. */ }
  }
  const blocked = (): string | undefined => options.isSilenced?.() || isDisabledByEnv() ? "silenced" : !config.enabled ? "disabled" : undefined;
  const seen = new Map<string, true>();
  /**
   * Threshold filtering:
   *  - `coalesceUntil`: at most one notification per logical run (sessionId + runId);
   *  - `cooldownUntil`: minimum interval per kind.
   * Both tables advance only when a request is actually enqueued, so a dropped
   * notification never pushes the window further out for the next one.
   */
  const coalesceUntil = new Map<string, number>();
  const cooldownUntil = new Map<string, number>();
  let active = 0;
  let disposed = false;
  const stats: ServiceSnapshot = {
    queued: 0,
    active: 0,
    delivered: 0,
    failed: 0,
    skipped: 0,
    byProvider: {},
    deduped: 0,
    dropped: 0,
    coalesced: 0,
    cooled: 0,
  };
  let drainWaiters: Array<() => void> = [];
  const inFlight = new Set<AbortController>();

  const notifyDrained = (): void => {
    if (active > 0 || queue.length > 0) return;
    const waiters = drainWaiters;
    drainWaiters = [];
    for (const resolve of waiters) resolve();
  };

  /** Keeps the window tables bounded: expired entries are dropped once the limit is exceeded. */
  function pruneWindow(table: Map<string, number>, nowMs: number): void {
    if (table.size <= DEDUPE_LIMIT) return;
    for (const [key, until] of table) {
      if (until <= nowMs) table.delete(key);
    }
  }

  /** Local-time half-open interval, may wrap past midnight; equal endpoints mean all day. */
  function isQuietHours(): boolean {
    const quiet = config.quietHours;
    if (!quiet.enabled) return false;
    const date = new Date(now());
    const minute = date.getHours() * 60 + date.getMinutes();
    const minutes = (value: string): number => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
    const start = minutes(quiet.start);
    const end = minutes(quiet.end);
    return start === end || (start < end ? minute >= start && minute < end : minute >= start || minute < end);
  }

  /**
   * Quiet hours, then coalescing window, then cooldown. Returning true means the request
   * was dropped and the caller should return. Both windows advance only for requests that
   * were allowed through.
   */
  function filtered(req: NotificationRequest, nowMs: number): boolean {
    if (isQuietHours() && !config.quietHours.exceptLevels.includes(req.level)) {
      log.record({ event: "quiet_hours_drop", kind: req.kind, dedupeKey: req.dedupeKey });
      return true; // Do not advance the coalescing or cooldown window.
    }
    // An open run window applies even to a request with no window of its own.
    const until = coalesceUntil.get(`${req.meta.sessionId}:${req.meta.runId}`);
    if (until !== undefined && nowMs < until) {
      stats.coalesced += 1;
      log.record({ event: "coalesce_drop", kind: req.kind, dedupeKey: req.dedupeKey });
      log.log("debug", `同一运行已在合并窗口内，合并掉: kind=${req.kind}`);
      return true;
    }
    const cooldownMs = config.coalesce.cooldownMs;
    const cooldown = cooldownUntil.get(req.kind);
    if (cooldownMs > 0 && cooldown !== undefined && nowMs < cooldown) {
      stats.cooled += 1;
      log.record({ event: "cooldown_drop", kind: req.kind, dedupeKey: req.dedupeKey, cooldownMs });
      log.log("debug", `同 kind 冷却中，已拦下: kind=${req.kind}`);
      return true;
    }
    return false;
  }

  function advanceWindows(req: NotificationRequest, nowMs: number): void {
    const windowMs = req.coalesceWindowMs ?? config.coalesce.windowMs;
    if (Number.isFinite(windowMs) && windowMs > 0) {
      coalesceUntil.set(`${req.meta.sessionId}:${req.meta.runId}`, nowMs + Math.floor(windowMs));
      pruneWindow(coalesceUntil, nowMs);
    }
    if (config.coalesce.cooldownMs > 0) {
      cooldownUntil.set(req.kind, nowMs + config.coalesce.cooldownMs);
      pruneWindow(cooldownUntil, nowMs);
    }
  }

  function notifierFor(providerId: string): Notifier {
    // Refresh the provider table before consulting the cache: `/notify reload` may keep the
    // same id while changing its type or enabled flag.
    const provider = providersById().get(providerId);
    if (!provider) return createNoopNotifier(providerId, "unknown", "未在配置中定义的接收方式");
    if (!provider.enabled) return createNoopNotifier(providerId, provider.type, "此接收方式已关闭");
    const cached = notifiers.get(providerId);
    if (cached) return cached;
    const notifier = registry.create(providerId, provider.type, provider.options);
    notifiers.set(providerId, notifier);
    return notifier;
  }

  async function deliver({ request: req, providers: bound }: QueuedDelivery, controller: AbortController): Promise<void> {
    const timeoutMs = Number.isFinite(config.delivery.timeoutMs) ? config.delivery.timeoutMs : 30000;
    const signal = timeoutMs > 0
      ? AbortSignal.any([AbortSignal.timeout(timeoutMs), controller.signal])
      : controller.signal;
    const startedAt = now();
    try {
      const maxParallel = Math.max(1, Math.min(8, Math.floor(config.delivery.channelConcurrency || 4)));
      const { details, ...brief } = req;
      // Bounded concurrent fan-out per notification: one slow channel cannot hold up the others.
      for (let offset = 0; offset < req.channels.length; offset += maxParallel) {
        const batch = req.channels.slice(offset, offset + maxParallel);
        const results = await Promise.all(batch.map(async (providerId): Promise<DeliveryResult> => {
          const admissionIssue = (): string | undefined => {
            const limit = blocked();
            if (limit) return limit === "silenced" ? "本对话已强制静默" : "提醒总开关已关闭";
            const current = providersById().get(providerId);
            if (current !== bound.get(providerId)) return "此接收方式已变更，未发送旧通知";
          };
          const issue = admissionIssue() ?? (signal.aborted ? "发送已取消" : undefined);
          if (issue) return { providerId, ok: false, skipped: true, attempts: 0, error: issue, durationMs: 0 };
          const channelStarted = now();
          let attempts = 0;
          try {
            const notifier = notifierFor(providerId);
            const unavailable = notifier.skipped ?? (testRequests.has(req) ? notifier.validate(providersById().get(providerId)?.options ?? {}) : undefined);
            if (unavailable) return { providerId, ok: false, skipped: true, attempts: 0, error: sanitizeError(unavailable), durationMs: 0 };
            // Project at delivery time: queued full content cannot reach other providers,
            // or email if the user has since switched back to brief.
            const useDetails = details !== undefined && notifier.type === "email" && config.content.mode === "full";
            attempts = 1; // Undecorated notifiers send exactly once.
            await notifier.send(!details || useDetails ? req : brief, signal, {
              onAttempts: count => { attempts = count; },
              admissionIssue: () => admissionIssue() ??
                (useDetails && config.content.mode !== "full" ? "提醒内容设置已变更，未发送旧通知" : undefined),
            });
            return { providerId, ok: true, attempts, durationMs: now() - channelStarted };
          } catch (error) {
            return {
              providerId, ok: false, attempts,
              ...(error instanceof UnavailableDeliveryError ? { skipped: true } : {}),
              error: sanitizeError(error instanceof Error ? error.message : String(error)),
              durationMs: now() - channelStarted,
            };
          }
        }));
        for (const result of results) {
          const at = now();
          stats.lastAttemptAt = at;
          const perProvider = stats.byProvider[result.providerId] ??= { delivered: 0, failed: 0, skipped: 0 };
          if (result.skipped) {
            stats.skipped += 1;
            perProvider.skipped += 1;
          } else if (result.ok) {
            stats.delivered += 1;
            perProvider.delivered += 1;
            stats.lastOkAt = at;
          } else {
            stats.failed += 1;
            perProvider.failed += 1;
            perProvider.lastError = result.error;
            stats.lastError = result.error;
          }
          log.record({
            event: "delivery", kind: req.kind, level: req.level, dedupeKey: req.dedupeKey,
            sessionId: req.meta.sessionId, runId: req.meta.runId, providerId: result.providerId,
            ok: result.ok, skipped: result.skipped ?? false, attempts: result.attempts,
            durationMs: result.durationMs, ...(result.error ? { error: result.error } : {}),
          });
          progress(req, "result", result);
          if (!result.ok && !result.skipped) log.log("warning", `通知投递失败: id=${result.providerId} kind=${req.kind} ${result.error ?? ""}`);
        }
      }
    } finally {
      progress(req, "finished");
    }
  }

  function pump(): void {
    const concurrency = Number.isFinite(config.delivery.concurrency) && config.delivery.concurrency > 0
      ? Math.floor(config.delivery.concurrency)
      : 1;
    while (!disposed && active < concurrency && queue.length > 0) {
      const item = queue.shift();
      if (!item) break;
      const { request: req } = item;
      active += 1;
      const controller = new AbortController();
      inFlight.add(controller);
      // Reserve the slot now; formatting, validation and delivery start off the hook stack.
      void nextTurn().then(() => {
        if (controller.signal.aborted) return;
        progress(req, "sending");
        return deliver(item, controller);
      }).catch((error: unknown) => {
          progress(req, "cancelled", undefined, "internal_error");
          // Last guard: no promise may escape a Pi hook, but the cause still has to be diagnosable.
          log.record({
            event: "delivery_internal_error",
            kind: req.kind,
            dedupeKey: req.dedupeKey,
            error: sanitizeError(error instanceof Error ? error.message : String(error)),
          });
          log.log("error", `投递过程发生异常（已忽略）: kind=${req.kind}`);
        })
        .finally(() => {
          inFlight.delete(controller);
          active -= 1;
          if (disposed) {
            notifyDrained();
            return;
          }
          pump();
          notifyDrained();
        });
    }
    notifyDrained();
  }

  function enqueue(req: NotificationRequest): boolean {
    const limit = Number.isFinite(config.delivery.queueLimit) && config.delivery.queueLimit > 0
      ? Math.floor(config.delivery.queueLimit)
      : 50;
    const item = { request: req, providers: providersById() };
    if (queue.length < limit) {
      queue.push(item);
      return true;
    }
    // Queue full: drop the newest lowest-level entry instead of growing without bound.
    let victimIndex = -1;
    let victimRank = Number.POSITIVE_INFINITY;
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      const rank = LEVEL_RANK[queue[i].request.level];
      if (rank < victimRank) {
        victimRank = rank;
        victimIndex = i;
      }
    }
    const incomingRank = LEVEL_RANK[req.level];
    if (victimIndex === -1 || incomingRank < victimRank) {
      stats.dropped += 1;
      log.record({ event: "queue_drop", dropped: "incoming", kind: req.kind, dedupeKey: req.dedupeKey });
      log.log("warning", `队列已满，丢弃新通知: kind=${req.kind} limit=${limit}`);
      return false;
    }
    const [dropped] = queue.splice(victimIndex, 1);
    progress(dropped.request, "cancelled", undefined, "queue_replaced");
    queue.push(item);
    stats.dropped += 1;
    log.record({ event: "queue_drop", dropped: "existing", kind: dropped.request.kind, dedupeKey: dropped.request.dedupeKey });
    log.log("warning", `队列已满，丢弃低等级通知: kind=${dropped.request.kind} limit=${limit}`);
    return true;
  }

  function discardPending(reason: string): void {
    const dropped = queue.length;
    for (const req of observers.keys()) progress(req, "cancelled", undefined, reason);
    queue.length = 0;
    for (const controller of inFlight) controller.abort();
    inFlight.clear();
    if (dropped > 0) {
      log.record({ event: "queue_discarded", reason, count: dropped });
      log.log("debug", `丢弃未投递通知: reason=${reason} count=${dropped}`);
    }
    notifyDrained();
  }

  return {
    updateProviders() { providersById(); },

    submit(req: NotificationRequest, submitOptions?: SubmitOptions): SubmissionResult {
      try {
        if (disposed) return { accepted: false, reason: "disposed" };
        const limit = blocked();
        if (limit) return { accepted: false, reason: limit };
        if (!submitOptions?.manualTest && LEVEL_RANK[req.level] < LEVEL_RANK[config.minLevel]) return { accepted: false, reason: "below_min_level" };
        if (req.channels.length === 0) return { accepted: false, reason: "no_channels" };
        if (submitOptions?.manualTest && !req.channels.some((id) => providersById().get(id)?.enabled)) return { accepted: false, reason: "no_available_channels" };
        if (seen.has(req.dedupeKey)) {
          stats.deduped += 1;
          log.record({ event: "dedupe_drop", kind: req.kind, dedupeKey: req.dedupeKey });
          return { accepted: false, reason: "duplicate" };
        }
        // Self-tests bypass time windows; otherwise a filtered test would look like a broken channel.
        const applyFilters = !submitOptions?.manualTest && !submitOptions?.bypassFilters;
        const nowMs = now();
        if (applyFilters && filtered(req, nowMs)) return { accepted: false, reason: "filtered" };
        if (submitOptions?.manualTest) testRequests.add(req);
        if (submitOptions?.manualTest && submitOptions.onProgress) observers.set(req, submitOptions.onProgress);
        if (!enqueue(req)) {
          progress(req, "cancelled", undefined, "queue_full");
          return { accepted: false, reason: "queue_full" };
        }
        seen.set(req.dedupeKey, true);
        if (seen.size > DEDUPE_LIMIT) seen.delete(seen.keys().next().value!);
        if (applyFilters) advanceWindows(req, nowMs);
        progress(req, "queued");
        log.record({
          event: "submit",
          kind: req.kind,
          level: req.level,
          dedupeKey: req.dedupeKey,
          channels: req.channels,
        });
        pump();
        return { accepted: true, ...(submitOptions?.onProgress ? { unsubscribe: () => { observers.delete(req); } } : {}) };
      } catch (error) {
        progress(req, "cancelled", undefined, "internal_error");
        // No exception from the notification path may escape into a Pi hook.
        log.log("error", "提交通知时发生异常（已忽略）", {
          error: sanitizeError(error instanceof Error ? error.message : String(error)),
        });
        return { accepted: false, reason: "internal_error" };
      }
    },

    async flush(timeoutMs: number): Promise<void> {
      if (active === 0 && queue.length === 0) return;
      pump();
      const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await new Promise<void>((resolve) => {
        drainWaiters.push(resolve);
        timer = setTimeout(resolve, budget);
      });
      if (timer) clearTimeout(timer);
      if (active > 0 || queue.length > 0) {
        log.log("warning", `收尾投递超预算未完成: pending=${queue.length} active=${active} budgetMs=${budget}`);
      }
    },

    discardPending,
    isQuietHours,

    snapshot(): ServiceSnapshot {
      return { ...stats, queued: queue.length, active };
    },

    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      discardPending("dispose");
      for (const notifier of notifiers.values()) {
        try {
          await notifier.dispose();
        } catch (error) {
          log.log("debug", `渠道释放失败（已忽略）: id=${notifier.id}`, {
            error: sanitizeError(error instanceof Error ? error.message : String(error)),
          });
        }
      }
      notifiers.clear();
      log.record({ event: "service_disposed" });
    },
  };
}
