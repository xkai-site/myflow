/**
 * Bounded delivery scheduler. submit() never waits for the network or throws into a hook;
 * flush(timeoutMs) is budgeted and reserved for shutdown paths.
 */
import { setImmediate as nextTurn } from "node:timers/promises";
import { createDeliveryChannels, type DeliveryBinding } from "./delivery-channels.ts";
import { sanitizeError } from "./log.ts";
import { createSubmissionPolicy } from "./submission-policy.ts";
import { LEVEL_RANK } from "./types.ts";
import type {
  DeliveryResult,
  Logger,
  NotificationConfig,
  NotificationRequest,
  NotificationService,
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

interface QueuedDelivery {
  request: NotificationRequest;
  binding: DeliveryBinding;
  manualTest: boolean;
}

export function createService(options: ServiceOptions): NotificationService & { updateProviders(): void } {
  const { config, registry, log, now } = options;
  const queue: QueuedDelivery[] = [];
  const inFlight = new Set<AbortController>();
  let drainWaiters: Array<() => void> = [];
  let active = 0;
  let disposed = false;
  const stats: ServiceSnapshot = {
    queued: 0,
    active: 0,
    delivered: 0,
    failed: 0,
    skipped: 0,
    byProvider: Object.create(null),
    deduped: 0,
    dropped: 0,
    coalesced: 0,
    cooled: 0,
  };
  const policy = createSubmissionPolicy(config, log, now, stats, options.isSilenced);
  const channels = createDeliveryChannels(config, registry, log, now, policy.blocked);

  // Only explicit tests have observers; bounded by active + queued work and removed on every completion path.
  const observers = new Map<NotificationRequest, (progress: TestProgress) => void>();
  function progress(req: NotificationRequest, stage: TestProgress["stage"], result?: DeliveryResult, reason?: string): void {
    const observer = observers.get(req);
    if (stage === "finished" || stage === "cancelled") observers.delete(req);
    try { observer?.({ id: req.dedupeKey, stage, ...(result ? { result } : {}), ...(reason ? { reason } : {}) }); }
    catch { /* A closed or faulty UI must never affect delivery or escape a hook. */ }
  }

  function notifyDrained(): void {
    if (active > 0 || queue.length > 0) return;
    const waiters = drainWaiters;
    drainWaiters = [];
    for (const resolve of waiters) resolve();
  }

  function recordResult(req: NotificationRequest, result: DeliveryResult): void {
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

  async function deliver({ request: req, binding, manualTest }: QueuedDelivery, controller: AbortController): Promise<void> {
    const timeoutMs = Number.isFinite(config.delivery.timeoutMs) ? config.delivery.timeoutMs : 30000;
    const signal = timeoutMs > 0
      ? AbortSignal.any([AbortSignal.timeout(timeoutMs), controller.signal])
      : controller.signal;
    try {
      const maxParallel = Math.max(1, Math.min(8, Math.floor(config.delivery.channelConcurrency || 4)));
      // Bounded concurrent fan-out per notification: one slow channel cannot hold up the others.
      for (let offset = 0; offset < req.channels.length; offset += maxParallel) {
        const batch = req.channels.slice(offset, offset + maxParallel);
        const results = await Promise.all(batch.map(id => channels.deliver(binding, id, req, signal, manualTest)));
        for (const result of results) recordResult(req, result);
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
      }).finally(() => {
        inFlight.delete(controller);
        active -= 1;
        if (disposed) notifyDrained();
        else pump();
      });
    }
    notifyDrained();
  }

  function enqueue(item: QueuedDelivery): boolean {
    const limit = Number.isFinite(config.delivery.queueLimit) && config.delivery.queueLimit > 0
      ? Math.floor(config.delivery.queueLimit)
      : 50;
    if (queue.length < limit) {
      queue.push(item);
      return true;
    }
    // Queue full: drop the newest lowest-level entry instead of growing without bound.
    const req = item.request;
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
    updateProviders: channels.update,

    submit(req: NotificationRequest, submitOptions?: SubmitOptions): SubmissionResult {
      try {
        if (disposed) return { accepted: false, reason: "disposed" };
        const admission = policy.admit(req, submitOptions);
        if (!admission.accepted) return admission;
        const manualTest = submitOptions?.manualTest === true;
        if (manualTest && submitOptions.onProgress) observers.set(req, submitOptions.onProgress);
        if (!enqueue({ request: req, binding: channels.bind(), manualTest })) {
          progress(req, "cancelled", undefined, "queue_full");
          return { accepted: false, reason: "queue_full" };
        }
        admission.commit();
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
    isQuietHours: policy.isQuietHours,

    snapshot(): ServiceSnapshot {
      return { ...stats, queued: queue.length, active };
    },

    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      discardPending("dispose");
      await channels.dispose();
      log.record({ event: "service_disposed" });
    },
  };
}
