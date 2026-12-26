/** Reliability policies for human notifications. A channel itself only sends once. */
import { setTimeout as sleep } from "node:timers/promises";
import { deliveryError, deliveryFailure, UnavailableDeliveryError, UnconfirmedDeliveryError } from "../delivery-error.ts";
import type { DeliveryOptions, Logger, NotificationRequest, Notifier } from "../types.ts";
import { HttpDeliveryError } from "./http.ts";

export { UnconfirmedDeliveryError };

type Numberish = number | (() => number);

function resolveNumber(value: Numberish | undefined, fallback: number): number {
  const raw = typeof value === "function" ? value() : value;
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : fallback;
}

/** Preserve the channel's validation, optional formatting and lifetime across wrappers. */
function decorate(inner: Notifier, send: Notifier["send"]): Notifier {
  return {
    id: inner.id,
    type: inner.type,
    validate: raw => inner.validate(raw),
    ...(inner.format ? { format: inner.format.bind(inner) } : {}),
    send,
    dispose: () => inner.dispose(),
  };
}

/** Per-attempt deadline, even if the inner channel ignores cancellation. */
export function withTimeout(
  inner: Notifier,
  options: { timeoutMs: Numberish; log?: Logger },
): Notifier {
  return decorate(inner, async (req, signal, delivery) => {
    const timeoutMs = resolveNumber(options.timeoutMs, 0);
    if (timeoutMs <= 0) return inner.send(req, signal, delivery);
    if (signal.aborted) throw new Error("投递已取消");
    const timer = new AbortController();
    const timerId = setTimeout(() => timer.abort(new Error("timeout")), timeoutMs);
    const combined = AbortSignal.any([signal, timer.signal]);
    let onAbort!: () => void;
    const interrupted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(combined.reason);
      combined.addEventListener("abort", onAbort, { once: true });
    });
    try {
      await Promise.race([inner.send(req, combined, delivery), interrupted]);
      combined.throwIfAborted();
    } catch (error) {
      const budgetExpired = signal.aborted && signal.reason?.name === "TimeoutError";
      const attemptExpired = timer.signal.aborted && !signal.aborted;
      if (!budgetExpired && !attemptExpired) throw error;
      const message = budgetExpired ? `投递总预算耗尽: ${inner.id}` : `投递超时（${timeoutMs}ms）: ${inner.id}`;
      // Killing a worker or a Windows toast cannot revoke an already accepted notification.
      if (inner.type === "terminal" || inner.type === "webhook" || inner.type === "email") {
        throw new UnconfirmedDeliveryError(`${message}，发送结果未知`);
      }
      throw new Error(message);
    } finally {
      clearTimeout(timerId);
      combined.removeEventListener("abort", onAbort);
    }
  });
}

/** Bounded exponential backoff. Count a retry only when it actually starts. */
export function withRetry(
  inner: Notifier,
  options: { maxRetries: Numberish; retryDelayMs?: Numberish; log?: Logger },
): Notifier {
  return decorate(inner, async (req, signal, delivery) => {
    const maxRetries = Math.floor(resolveNumber(options.maxRetries, 0));
    const baseDelay = resolveNumber(options.retryDelayMs, 250);
    if (signal.aborted) {
      delivery?.onAttempts?.(0);
      throw new Error("投递已取消");
    }
    let lastError: unknown;
    for (let attempt = 1; ; attempt += 1) {
      // 退避期间配置或熔断状态可能变化；获准发起后才记录次数和重试日志。
      const issue = delivery?.admissionIssue?.();
      if (attempt === 1 && issue) {
        delivery?.onAttempts?.(0);
        throw new UnavailableDeliveryError(issue);
      }
      if (attempt > 1) {
        if (issue || delivery?.canRetry?.() === false) throw lastError;
        options.log?.record({
          event: "delivery_retry",
          providerId: inner.id,
          kind: req.kind,
          dedupeKey: req.dedupeKey,
          attempt,
          maxRetries,
          error: deliveryFailure(lastError).message,
        });
      }
      delivery?.onAttempts?.(attempt);
      try {
        await inner.send(req, signal, delivery);
        return;
      } catch (error) {
        // 重试时凭据可能已撤回；不能把先前已经失败的投递改记为跳过。
        if (error instanceof UnavailableDeliveryError) throw attempt === 1 ? error : lastError;
        if (signal.aborted || attempt > maxRetries || delivery?.canRetry?.() === false || delivery?.admissionIssue?.()) throw error;
        if (error instanceof UnconfirmedDeliveryError || (error instanceof HttpDeliveryError && !error.retryable)) throw error;
        lastError = error;
        try {
          await sleep(baseDelay * 2 ** (attempt - 1), undefined, { signal });
        } catch (interrupted) {
          // 退避时尚未开始下一次投递，保留最后一次已知的失败。
          throw signal.aborted ? lastError : interrupted;
        }
      }
    }
  });
}

interface CircuitState {
  consecutiveFailures: number;
  openUntil?: number;
  probing?: boolean;
}

interface CircuitOptions {
  failures: Numberish;
  cooldownMs?: Numberish;
  now?: () => number;
  log?: Logger;
}

/** The breaker counts failed deliveries, not individual retries. */
function createCircuit() {
  let state: CircuitState = { consecutiveFailures: 0 };
  return async function send(
    inner: Notifier, options: CircuitOptions, req: NotificationRequest, signal: AbortSignal, delivery?: DeliveryOptions,
  ): Promise<void> {
    const now = options.now ?? Date.now;
    const threshold = Math.floor(resolveNumber(options.failures, 0));
    if (!threshold) {
      state = { consecutiveFailures: 0 };
      return inner.send(req, signal, delivery);
    }
    if (signal.aborted) {
      delivery?.onAttempts?.(0);
      throw new Error("投递已取消");
    }
    const cooldownMs = resolveNumber(options.cooldownMs, 30000);
    // Opening replaces the state. Earlier in-flight calls can still finish for their own
    // callers, but cannot close, extend or reopen a newer circuit.
    const current = state;
    const { openUntil } = current;
    const probe = openUntil !== undefined;
    if (probe) {
      const waitMs = Math.max(0, openUntil - now());
      if (waitMs > 0 || current.probing) {
        delivery?.onAttempts?.(0);
        options.log?.record({
          event: "circuit_open_skip",
          providerId: inner.id,
          kind: req.kind,
          consecutiveFailures: current.consecutiveFailures,
          waitMs,
        });
        if (current.probing) throw new Error("渠道已熔断（正在探测恢复情况）");
        throw new Error(`渠道已熔断（连续 ${current.consecutiveFailures} 次失败，${Math.ceil(waitMs / 1000)}s 后再试）`);
      }
      current.probing = true;
    }
    try {
      await inner.send(req, signal, {
        ...delivery,
        canRetry: () => !probe && state === current && delivery?.canRetry?.() !== false,
      });
      if (state !== current) return;
      if (probe) state = { consecutiveFailures: 0 };
      else current.consecutiveFailures = 0;
    } catch (error) {
      if (state !== current) throw error;
      if (error instanceof UnavailableDeliveryError || signal.reason instanceof UnconfirmedDeliveryError) {
        // 配置撤销不代表渠道故障，尤其不能让已撤回的全文请求熔断简要投递。
        current.probing = false;
        throw error;
      }
      current.consecutiveFailures += 1;
      const { consecutiveFailures } = current;
      if (probe || consecutiveFailures >= threshold) {
        state = { consecutiveFailures, openUntil: now() + cooldownMs };
        options.log?.record({ event: "circuit_open", providerId: inner.id, consecutiveFailures, cooldownMs });
      }
      throw error;
    }
  };
}

export function withCircuitBreaker(inner: Notifier, options: CircuitOptions): Notifier {
  const send = createCircuit();
  return decorate(inner, (...args) => send(inner, options, ...args));
}

/** Redact diagnostics without discarding the retry classification. */
export function withRedaction(inner: Notifier, options: { log?: Logger } = {}): Notifier {
  return decorate(inner, async (req, signal, delivery) => {
    try {
      await inner.send(req, signal, delivery);
    } catch (error) {
      const safe = deliveryFailure(error);
      options.log?.record({ event: "delivery_error_redacted", providerId: inner.id, error: safe.message });
      throw deliveryError(safe);
    }
  });
}

export interface ReliabilityOptions {
  attemptTimeoutMs: number;
  maxRetries: number;
  retryDelayMs: number;
  breakerFailures: number;
  breakerCooldownMs: number;
}

/** Share only breaker state across deliveries; each retry loop keeps its own deadlines. */
export function withReliability(
  notifier: Notifier,
  resolve: () => ReliabilityOptions,
  log?: Logger,
): Notifier {
  const send = createCircuit();
  const channel = decorate(notifier, (...args) => {
    const { attemptTimeoutMs, maxRetries, retryDelayMs, breakerFailures, breakerCooldownMs } = resolve();
    const timed = withTimeout(notifier, { timeoutMs: attemptTimeoutMs });
    const attempts = withRetry(timed, { maxRetries, retryDelayMs, log });
    return send(attempts, { failures: breakerFailures, cooldownMs: breakerCooldownMs, log }, ...args);
  });
  return withRedaction(channel, { log });
}
