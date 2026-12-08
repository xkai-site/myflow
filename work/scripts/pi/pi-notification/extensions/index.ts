/**
 * Plugin entry point: thin wiring only (register, convert shapes, forward). No judgement logic
 * and no network access here.
 *
 * Public hooks feed one plain-data runtime; machine HTTP facts and human notifications are
 * independent outputs. No OSC 7501 parser/emitter or control API.
 *
 * Three hard constraints:
 *  - The only exit is `agent_settled`; `agent_end` must never be registered because retries,
 *    compaction retries and queued continuations fire it more than once per run.
 *  - The `agent_settled` handler enqueues and returns with no `await` in its body, because it
 *    blocks the next run.
 *  - `session_shutdown` flushes with a short budget, and the instance it belonged to must not
 *    produce further conclusions.
 *  - The newer hooks follow the same enqueue-only discipline: `tool_execution_end` and the
 *    `ui_prompt_*` pair sit on interactive paths, where awaiting would relay the delay to the user.
 */

import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { basename } from "node:path";
import { randomUUID } from "node:crypto";

import { handleNotifyCommand } from "../src/commands.ts";
import {
  CONFIG_VERSION,
  defaultConfig,
  isDisabledByEnv,
  loadConfig,
  readUserConfigRaw,
  type ConfigLoadResult,
} from "../src/config.ts";
import { createRuntime } from "../src/runtime.ts";
import { emailActivationBlock } from "../src/channels.ts";
import { createLogger } from "../src/log.ts";
import { withReliability } from "../src/providers/decorators.ts";
import { createDebugNotifier } from "../src/providers/debug.ts";
import { externalNotifier } from "../src/delivery-process.ts";
import { systemCredentialStore } from "../src/infrastructure/keyring.ts";
import { linuxCredentialSelection } from "../src/infrastructure/file-credentials.ts";
import { createQqCredentials, QQ_AUTH_ENV } from "../src/mail/credentials.ts";
import { createRegistry } from "../src/providers/registry.ts";
import { createTerminalNotifier } from "../src/providers/terminal.ts";
import { createService } from "../src/service.ts";
import {
  SESSION_OVERLAY_ENTRY,
  applyOverlay,
  emptyOverlay,
  isEmptyOverlay,
  overlayEntryData,
  restoreOverlayFromEntries,
  type SessionOverlay,
} from "../src/settings-state.ts";
import type { AssistantStopReason, CompactionReason, Notifier, NotificationConfig, SignalEvent, UIPromptKind } from "../src/types.ts";

function isAssistantStopReason(value: unknown): value is AssistantStopReason {
  return (
    value === "pending" || value === "stop" || value === "length" || value === "toolUse"
    || value === "error" || value === "aborted" || value === "deferred"
  );
}

/** Pi 1.8.0 exposes getSessionStats() to SDK hosts, not extensions. Match /session's
 * cost sum over all entries (not the active branch or the compacted model context). */
function sessionCostOf(ctx: ExtensionContext | undefined): number | undefined {
  if (!ctx) return undefined;
  try {
    let total = 0;
    for (const entry of ctx.sessionManager.getEntries()) {
      let usage;
      if (entry.type === "usage") usage = entry.usage;
      else if (entry.type === "message" && entry.message.role === "assistant") usage = entry.message.usage;
      else if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.usage) usage = entry.message.usage;
      else if ((entry.type === "compaction" || entry.type === "branch_summary") && entry.usage) usage = entry.usage;
      else continue;
      const cost = usage?.cost?.total;
      if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) return undefined;
      total += cost;
    }
    return Number.isFinite(total) ? total : undefined;
  } catch {
    // A stale/unavailable context must not suppress run status or delivery.
    return undefined;
  }
}

/**
 * Use Pi's context usage and matching window (including the resolved model's window).
 * After compaction Pi may report unknown tokens until the next response.
 */
function contextPercentOf(ctx: ExtensionContext): number | undefined {
  try {
    const usage = ctx.getContextUsage();
    if (!usage) return undefined;
    const { tokens, contextWindow } = usage;
    if (tokens === null || !Number.isFinite(tokens) || tokens < 0
      || !Number.isFinite(contextWindow) || contextWindow <= 0) return undefined;
    return Math.round((tokens / contextWindow) * 100);
  } catch {
    return undefined;
  }
}

/** `ui_prompt_*` kinds; unknown strings are rejected so they cannot reach an allow-list comparison. */
function asPromptKind(value: unknown): UIPromptKind | undefined {
  return value === "select" || value === "confirm" || value === "input" || value === "editor" || value === "custom"
    ? value
    : undefined;
}

export default function piNotification(pi: ExtensionAPI): void {
  const log = createLogger();
  const systemStore = systemCredentialStore();
  const selection = process.platform === "linux" ? linuxCredentialSelection(systemStore) : undefined;
  const credentials = createQqCredentials(systemStore, () => process.env[QQ_AUTH_ENV], selection);
  const INSTANCE_TOKEN = randomUUID();

  function guardEmailActivation(next: ConfigLoadResult, current: NotificationConfig): ConfigLoadResult {
    const issue = emailActivationBlock(current, next.config, () => credentials.status());
    return !issue ? next : { ...next,
      config: { ...next.config, providers: next.config.providers.map((provider) => provider.id === "email" ? { ...provider, enabled: false } : provider) },
      warnings: [...next.warnings, { path: "providers.email.enabled", message: `邮箱未开启：${issue}` }],
    };
  }

  // Startup and a fresh extension /reload are activation boundaries too. Never persist this gate
  // or change routes: the file remains the user's declaration, but missing prerequisites cannot open it.
  const initial = loadConfig({ agentDir: getAgentDir() });
  let load: ConfigLoadResult = guardEmailActivation(initial, defaultConfig());
  const config: NotificationConfig = load.config;
  /** Disk plus this conversation's overlay exactly as declared, before any runtime downgrade. The
   * settings activation check compares against it, so an email gate the host already closed for a
   * missing credential never blocks restoring unrelated fields. */
  let declared: NotificationConfig = structuredClone(initial.config);
  if (isDisabledByEnv()) config.enabled = false;

  /**
   * Per-conversation choices: Enter writes here and never to the user file.
   * The effective config is factory defaults, then user defaults from disk, then this overlay,
   * combined in one pass inside `adoptConfig`.
   */
  let overlay: SessionOverlay = emptyOverlay();

  const registry = createRegistry({ log });

  /**
   * Reliability options are derived from the **current** config (`session_start` re-reads it), so
   * they are thunks rather than a snapshot. The per-attempt deadline must stay below
   * `delivery.timeoutMs / (maxRetries + 1)`, otherwise the first attempt consumes the whole budget
   * and the retry fails immediately on an already aborted signal, which is the same as no retry.
   */
  const reliability = () => {
    const maxRetries = Math.max(0, Math.floor(config.delivery.maxRetries));
    const attempts = maxRetries + 1;
    return {
      attemptTimeoutMs: Math.max(250, Math.floor(config.delivery.timeoutMs / attempts)),
      maxRetries,
      retryDelayMs: 250,
      breakerFailures: Math.max(0, Math.floor(config.delivery.circuitBreakerFailures)),
      breakerCooldownMs: 30000,
    };
  };
  /** Every channel shares one reliability stack, so timeout, retry, breaker and redaction exist once. */
  const reliable = (notifier: Notifier): Notifier => withReliability({ ...notifier,
    async send(req, signal) {
      // Recheck before every retry, not just before entering the queue.
      if (pi.getFlag("no-notify") === true || isDisabledByEnv() || !config.enabled) throw new Error("提醒已关闭或本对话已强制静默");
      if (!config.providers.find((provider) => provider.id === notifier.id)?.enabled) throw new Error("此接收方式已关闭");
      await notifier.send(req, signal);
    },
  }, reliability, log);

  // Default channel: desktop notification through OSC 777, OSC 99 or a Windows toast.
  registry.register("terminal", (id) =>
    reliable(createTerminalNotifier(id, { log })));
  // Diagnostic channel: writes the notification as one log line instead of touching the output.
  registry.register("debug", (id) =>
    reliable(createDebugNotifier(id, { log })));
  // Human delivery has no need for a Pi context. The machine stream remains session-owned.
  for (const type of ["email", "webhook"] as const) {
    registry.register(type, (id, options) => {
      const notifier = externalNotifier(id, type, (options ?? {}) as Record<string, unknown>, log, config.delivery.timeoutMs);
      if (type === "webhook") return reliable(notifier);
      return reliable({ ...notifier, validate(raw) {
        const invalid = notifier.validate(raw);
        if (invalid) return invalid;
        // Preserve the unavailable-channel receipt; the worker rechecks before SMTP.
        const status = credentials.status();
        return status.state === "configured" ? undefined : status.message;
      } });
    });
  }

  const service = createService({ config, registry, log, now: () => Date.now(), isSilenced: () => pi.getFlag("no-notify") === true });
  let sessionContext: ExtensionContext | undefined;
  const runtime = createRuntime({
    config, service, log, now: () => Date.now(), instanceToken: INSTANCE_TOKEN,
    isSilenced: () => pi.getFlag("no-notify") === true || isDisabledByEnv(),
    readSessionCost: () => sessionCostOf(sessionContext),
  });
  const lifecycle = runtime.lifecycle;

  let currentSessionId: string | undefined;
  /** Session name from `/name`, refreshed by `session_info_changed`. */
  let sessionName: string | undefined;
  /** Project directory name, used as the fallback label when the session has no name. */
  let projectName: string | undefined;
  function observe(ctx: ExtensionContext, kind: SignalEvent["kind"], extra: Partial<SignalEvent> = {}): void {
    const sessionId = sessionIdOf(ctx);
    if (sessionId) runtime.handle({ ...extra, kind, sessionId, at: Date.now() });
  }
  function isIdleOf(ctx: ExtensionContext): boolean {
    try { return ctx.isIdle(); } catch { return true; }
  }
  function compactReason(value: unknown): CompactionReason {
    return value === "overflow" || value === "threshold" ? value : "manual";
  }

  /** A stale `ctx` throws after a session switch or reload, so every access is defended. */
  function sessionIdOf(ctx: ExtensionContext | undefined): string | undefined {
    try {
      return ctx?.sessionManager?.getSessionId();
    } catch {
      return undefined;
    }
  }

  function guard(where: string, run: () => void): void {
    try {
      run();
    } catch (error) {
      // Never throw into a hook: fewer notifications beats blocking Pi.
      log.log("error", `${where} 处理失败（已忽略）`, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Copies a re-merged config into the in-memory object the service and lifecycle already hold. */
  function adoptConfig(next: ConfigLoadResult, reason: string): void {
    // Layer the per-conversation overlay first: it only holds fields the user changed, so every
    // other field is inherited from the config on disk.
    const applied = applyOverlay(next.config, overlay);
    const merged: ConfigLoadResult = applied.problems.length > 0
      ? { ...next, config: applied.config, warnings: [...next.warnings, ...applied.problems] }
      : { ...next, config: applied.config };
    if (applied.problems.length > 0) {
      // The overlay itself is no longer valid (for example the file now holds a conflicting value):
      // ignore it as a whole so delivery is unaffected.
      log.log("warning", "本对话覆盖已失效，已忽略（详见状态总览）");
    }
    // The same preflight also guards file/session reloads and races after UI confirmation.
    // Reject only a new activation, never rewrite any unified or per-rule route.
    declared = structuredClone(merged.config);
    const guarded = guardEmailActivation(merged, config);
    load = guarded;
    const effective = guarded.config;
    if (isDisabledByEnv()) effective.enabled = false;
    // Replaced field by field: the service and lifecycle hold a reference to this same object.
    config.enabled = effective.enabled;
    config.minLevel = effective.minLevel;
    config.channels = effective.channels;
    config.rules = effective.rules;
    config.coalesce = effective.coalesce;
    config.quietHours = effective.quietHours;
    config.content = effective.content;
    config.delivery = effective.delivery;
    config.shutdownFlushMs = effective.shutdownFlushMs;
    config.providers = effective.providers;
    config.api = effective.api;
    runtime.updateConfig();
    log.record({
      event: "config_loaded",
      reason,
      sources: next.sources,
      degraded: next.degraded,
      errors: next.errors,
      warnings: guarded.warnings,
      overlay: !isEmptyOverlay(overlay),
      enabled: config.enabled,
      minLevel: config.minLevel,
    });
    for (const problem of next.errors) {
      log.log("error", `配置错误 ${problem.path}: ${problem.message}`);
    }
    for (const problem of guarded.warnings) {
      log.log("warning", `配置提示 ${problem.path}: ${problem.message}`);
    }
  }

  /** Shared by `session_start` and Ctrl+R; it never rebuilds the lifecycle. */
  function reloadConfig(_ctx: ExtensionContext, reason: string): void {
    adoptConfig(loadConfig({ agentDir: getAgentDir() }), reason);
  }

  /**
   * Restores this conversation's overlay, the result of Enter.
   * The filtering rules, including entries copied by `/fork`, live in `restoreOverlayFromEntries`
   * and are covered by unit tests.
   */
  function restoreOverlay(ctx: ExtensionContext, sessionId: string): void {
    try {
      overlay = restoreOverlayFromEntries(ctx.sessionManager.getEntries(), sessionId);
    } catch (error) {
      overlay = emptyOverlay();
      log.log("warning", "恢复本对话覆盖失败（已忽略）", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Each overlay is a full snapshot, including the empty one: that is how “everything was cleared”
   * is expressed, so a later `/reload` cannot resurrect the previous entry's choices. Skipping the
   * empty snapshot here would make the last non-empty entry win again on restore.
   */
  function persistOverlay(): void {
    try {
      pi.appendEntry(SESSION_OVERLAY_ENTRY, overlayEntryData(currentSessionId, overlay, Date.now()));
    } catch (error) {
      // Without a session file `appendEntry` may be unavailable; the in-memory overlay still applies.
      log.log("warning", "本对话覆盖未能写入会话（仅本次进程内有效）", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Enter in the UI: write the overlay, persist a session entry, then re-apply the effective config. */
  function setOverlay(next: SessionOverlay): void {
    overlay = next;
    persistOverlay();
    adoptConfig(loadConfig({ agentDir: getAgentDir() }), "session_overlay");
  }

  if (load.errors.length > 0 || load.warnings.length > 0) {
    log.record({ event: "config_loaded_initial", degraded: load.degraded, errors: load.errors, warnings: load.warnings });
  }
  if (load.degraded) {
    log.log("error", `配置非法，已降级为「仅失败通知 / 仅终端 / error 门槛」。原因见状态总览（Ctrl+O）。`);
  }

  pi.registerFlag("no-notify", {
    description: "本会话不发送通知或机器 API 消息（不改配置文件）",
    type: "boolean",
    default: false,
  });

  pi.registerCommand("notify", {
    description: "Notification Center",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      try {
        await handleNotifyCommand(args, ctx, {
          log,
          credentials,
          config: () => config,
          configLoad: () => load,
          declared: () => declared,
          service: () => service,
          agentDir: () => getAgentDir(),
          reload: (commandCtx) => reloadConfig(commandCtx, "notify_reload"),
          isSilenced: () => pi.getFlag("no-notify") === true,
          sessionId: () => currentSessionId,
          isWaitingForUser: () => lifecycle.isWaitingForUser(),
          apiSnapshot: () => runtime.apiSnapshot(),
          overlay: () => overlay,
          setOverlay,
          userRaw: () => {
            const raw = readUserConfigRaw(getAgentDir());
            return raw.ok ? raw.raw : undefined;
          },
        });
      } catch (error) {
        // Exceptions from the command must not escape.
        log.log("error", "notify 命令失败（已忽略）", {
          error: error instanceof Error ? error.message : String(error),
        });
        try {
          ctx.ui.notify("pi-notification: 命令执行失败，详见状态总览（Ctrl+O）或诊断日志", "error");
        } catch {
          // Ignore when the UI is unavailable.
        }
      }
    },
  });

  pi.on("session_start", (event, ctx) => {
    guard("session_start", () => {
      const sessionId = sessionIdOf(ctx) ?? "unknown";
      currentSessionId = sessionId;
      sessionContext = ctx;
      try {
        sessionName = pi.getSessionName() || undefined;
      } catch {
        sessionName = undefined; // Treat an unreadable name as unnamed; nothing else is affected.
      }
      try {
        // A filesystem root basename is an empty string, which the rules treat as absent, so no
        // empty brackets are ever produced.
        projectName = basename(ctx.cwd) || undefined;
      } catch {
        projectName = undefined;
      }

      restoreOverlay(ctx, sessionId);
      reloadConfig(ctx, `session_start:${event.reason}`);
      runtime.handle({ kind: "session_started", sessionId, at: Date.now(), reason: event.reason,
        labels: { sessionName, projectName }, settled: { isIdle: isIdleOf(ctx) } });

      log.record({
        event: "plugin_session_start",
        instance: INSTANCE_TOKEN,
        sessionId,
        reason: event.reason,
        version: CONFIG_VERSION,
        enabled: config.enabled,
        silenced: pi.getFlag("no-notify") === true,
        minLevel: config.minLevel,
        providers: config.providers.filter((provider) => provider.enabled).map((provider) => provider.id),
        degraded: load.degraded,
      });

      if (load.degraded && ctx.mode === "tui") {
        // Degrading must not silently switch everything off: say that notifications still work and
        // only the config is broken.
        ctx.ui.notify("pi-notification: 配置有误，已降级为仅发送失败通知。用 /notify status 查看原因。", "warning");
      }
    });
  });

  pi.on("agent_start", (_event, ctx) => {
    guard("agent_start", () => {
      // Pi's pre-prompt compaction and before_agent_start are already finished; the first
      // agent request has not been sent. Only a new logical run samples a baseline.
      observe(ctx, "run_started");
    });
  });

  // Read-only: captures the assistant stopReason and errorMessage. It must not return a value,
  // otherwise the message would enter the replacement chain.
  pi.on("message_end", (event, ctx) => {
    guard("message_end", () => {
      const message = event.message as {
        role?: string;
        stopReason?: unknown;
        errorMessage?: unknown;
      };
      if (message?.role !== "assistant") return;
      observe(ctx, "assistant_message", { assistant: {
        stopReason: isAssistantStopReason(message.stopReason) ? message.stopReason : undefined,
        ...(typeof message.errorMessage === "string" ? { errorMessage: message.errorMessage } : {}),
      } });
    });
  });

  pi.on("turn_start", (_event, ctx) => {
    guard("turn_start", () => observe(ctx, "turn_started"));
  });

  // Unlike message_end, turn_end sees the finalized message after replacement handlers.
  // It is only a candidate: a retry, a follow-up or an extension continuation can still run.
  pi.on("turn_end", ({ message, toolResults }, ctx) => {
    guard("turn_end", () => {
      if (config.content.mode !== "full" || message.role !== "assistant" || toolResults.length > 0) return;
      if (message.stopReason !== "stop" && message.stopReason !== "length") return;
      if (message.content.some((part) => part.type === "toolCall")) return;
      const text = message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n\n");
      if (text.trim()) observe(ctx, "turn_finished", { replyCandidate: text });
    });
  });

  // Read-only: refreshes the title label when the session name changes. The name itself is never
  // recorded, only whether one exists.
  pi.on("session_info_changed", (event, ctx) => {
    guard("session_info_changed", () => {
      const name = typeof event.name === "string" && event.name.trim() !== "" ? event.name : undefined;
      sessionName = name;
      observe(ctx, "session_updated", { labels: { sessionName, projectName } });
      log.record({ event: "session_name_changed", hasName: name !== undefined });
    });
  });

  pi.on("tool_execution_end", (event, ctx) => {
    guard("tool_execution_end", () => {
      if (!event.toolName) return;
      observe(ctx, "tool_finished", { tool: { toolName: event.toolName, toolCallId: event.toolCallId, isError: event.isError === true } });
    });
  });

  // Observation only: never return cancel/compaction or retain preparation/branch entries.
  pi.on("session_before_compact", (event, ctx) => {
    guard("session_before_compact", () => observe(ctx, "compact_started", { compact: { reason: compactReason(event.reason), aborted: false } }));
  });
  pi.on("session_compact", (event, ctx) => {
    guard("session_compact", () => observe(ctx, "compact_completed", { compact: { reason: compactReason(event.reason), aborted: false } }));
  });
  pi.on("session_compact_failed", (event, ctx) => {
    guard("session_compact_failed", () => observe(ctx, "compact_failed", { compact: {
      reason: compactReason(event.reason), aborted: event.aborted === true,
      ...(typeof event.errorMessage === "string" ? { errorMessage: event.errorMessage } : {}),
    } }));
  });

  pi.on("ui_prompt_start", (event, ctx) => {
    guard("ui_prompt_start", () => observe(ctx, "ui_prompt_start", { uiPrompt: {
      kind: asPromptKind(event.kind) ?? "custom", ...(typeof event.title === "string" ? { title: event.title } : {}),
    } }));
  });
  pi.on("ui_prompt_end", (event, ctx) => {
    guard("ui_prompt_end", () => observe(ctx, "ui_prompt_end", { uiPrompt: { kind: asPromptKind(event.kind) ?? "custom" } }));
  });

  // Pi has appended finalized messages and in-run compaction by this boundary. Sample now,
  // not during delivery: awaiting a sender here would block the next user input.
  pi.on("agent_settled", (event, ctx) => {
    guard("agent_settled", () => observe(ctx, "run_settled", {
      settled: { isIdle: isIdleOf(ctx), aborted: event.aborted === true },
      labels: { sessionName, projectName },
      contextPercent: config.content.mode === "full" ? contextPercentOf(ctx) : undefined,
    }));
  });

  pi.on("session_shutdown", async (event) => {
    try { await runtime.shutdown(event.reason); }
    catch (error) {
      log.log("error", "session_shutdown 处理失败（已忽略）", { error: error instanceof Error ? error.message : String(error) });
    } finally {
      sessionContext = undefined;
      log.record({ event: "plugin_shutdown", instance: INSTANCE_TOKEN, reason: event.reason });
    }
  });
}
