/**
 * Regression probe; a test fixture, not part of the plugin.
 *
 * It provides three things:
 *  1. two offline fake providers, `probe-fake` (stops successfully) and `probe-fail` (errors), which
 *     emit events through `createAssistantMessageEventStream()` with no network and no LLM call;
 *  2. the `/probe-cmd` command, used to verify that a pure command produces no agent lifecycle;
 *  3. event tracing: hook activity plus a monotonic timestamp is appended to `PROBE_LOG` as JSONL.
 *
 * The trace includes a monotonic timestamp so phase timings can be diagnosed independently of
 * the wall clock.
 */

import { appendFileSync } from "node:fs";

import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

const INSTANCE = process.env.PROBE_INSTANCE ?? Math.random().toString(36).slice(2, 8);
const T0 = process.hrtime.bigint();

/**
 * The target log file is read on **every call** rather than cached at module load: several hosts can
 * be created one after another in the same process, and a cached path would make the second host's
 * probe write into the first host's file.
 */
function logFile(): string | undefined {
  return process.env.PROBE_LOG;
}

function monoMs() {
  return Number(process.hrtime.bigint() - T0) / 1e6;
}

function log(ev, extra = {}) {
  const file = logFile();
  if (!file) return;
  try {
    appendFileSync(file, `${JSON.stringify({
      mono: monoMs(),
      at: Date.now(),
      pid: process.pid,
      instance: INSTANCE,
      ev,
      ...extra,
    })}\n`, "utf8");
  } catch {
    // Tracing failures must not affect the behaviour under test.
  }
}

function mockModel(id) {
  return {
    id,
    name: `Probe ${id}`,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 100000,
    maxTokens: 4096,
  };
}

function assistantMessage(model, overrides) {
  // Test knobs for the content fields: also read from the environment on every call, like
  // PROBE_DELAY_MS, so several hosts in one process can each supply their own values (the module is
  // loaded only once).
  const costUsd = Number(process.env.PROBE_COST_USD ?? 0) || 0;
  const reasoning = process.env.PROBE_REASONING_STATE;
  // The input token count is also what `ctx.getContextUsage()` reports, scaled against
  // model.contextWindow=100000.
  const inputTokens = Number(process.env.PROBE_CONTEXT_TOKENS ?? 1) || 1;
  return {
    role: "assistant",
    content: [
      ...(reasoning ? [{ type: "thinking", thinking: "", thinkingSignature: reasoning }] : []),
      { type: "text", text: assistantText() },
    ],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: inputTokens,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: inputTokens + 1,
      cost: { input: reasoning ? 0 : costUsd, output: 0, cacheRead: 0, cacheWrite: 0, total: costUsd,
        ...(reasoning ? { totalFromProvider: true } : {}) },
    },
    stopReason: "stop",
    timestamp: Date.now(),
    ...overrides,
  };
}

/** Body of the fake assistant message; `PROBE_ASSISTANT_TEXT` substitutes a controlled string including newlines and control characters. */
function assistantText() {
  return process.env.PROBE_ASSISTANT_TEXT ?? "OK";
}

function fixtureUsage(cost: number) {
  return {
    input: 2, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 5,
    cost: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
  };
}

function buildStream(model, mode, toolTurn?: number) {
  const stream = createAssistantMessageEventStream();
  const delay = Number(process.env.PROBE_DELAY_MS ?? 0);
  const schedule = Number.isFinite(delay) && delay > 0
    ? (run) => setTimeout(run, delay)
    : (run) => queueMicrotask(run);
  schedule(() => {
    if (mode === "error" || mode === "retry-error" || mode === "overflow") {
      stream.push({
        type: "error",
        reason: "error",
        error: assistantMessage(model, {
          content: [],
          stopReason: "error",
          errorMessage: mode === "retry-error" ? "429 Too Many Requests: rate limit (probe-retry)"
            : mode === "overflow" ? "Input exceeds the model's maximum context length of 100000 tokens"
              : "Mock provider failure: invalid_request_error (probe-fail)",
        }),
      });
      return;
    }
    if (toolTurn !== undefined) {
      const message = assistantMessage(model, {
        stopReason: "toolUse",
        content: [
          { type: "text", text: `PRIVATE INTERMEDIATE ${toolTurn}` },
          { type: "toolCall", id: `probe-${Date.now()}-${toolTurn}`, name: "probe_content_tool", arguments: {} },
        ],
      });
      stream.push({ type: "start", partial: { ...message, content: [], stopReason: "pending" } });
      stream.push({ type: "done", reason: "toolUse", message });
      return;
    }
    const message = assistantMessage(model, {});
    const pending = { ...message, content: [], stopReason: "pending" };
    stream.push({ type: "start", partial: pending });
    const textIndex = message.content.length - 1;
    stream.push({ type: "text_start", contentIndex: textIndex, partial: pending });
    stream.push({ type: "text_delta", contentIndex: textIndex, delta: assistantText(), partial: message });
    stream.push({ type: "text_end", contentIndex: textIndex, content: assistantText(), partial: message });
    stream.push({ type: "done", reason: "stop", message });
  });
  return stream;
}

function providerConfig(modelId, mode) {
  let calls = 0;
  return {
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "dummy-not-a-secret",
    api: "openai-completions",
    models: [mockModel(modelId)],
    streamSimple(model, context) {
      if (process.env.PROBE_OVERFLOW_ONCE === "1") {
        delete process.env.PROBE_OVERFLOW_ONCE;
        return buildStream(model, "overflow");
      }
      const turns = Number(process.env.PROBE_TOOL_TURNS ?? 0);
      const priorTools = turns > 0
        ? context.messages.slice(context.messages.findLastIndex((message) => message.role === "user") + 1)
          .filter((message) => message.role === "toolResult" && message.toolName === "probe_content_tool").length
        : 0;
      return buildStream(model, mode === "retry" ? (++calls === 1 ? "retry-error" : "ok") : mode,
        priorTools < turns ? priorTools : undefined);
    },
  };
}

export default function probeExtension(pi) {
  pi.registerProvider("probe-fake", providerConfig("fake-model", "ok"));
  pi.registerProvider("probe-fail", providerConfig("fail-model", "error"));
  pi.registerProvider("probe-retry", providerConfig("retry-model", "retry"));
  pi.registerTool({
    name: "probe_content_tool",
    label: "Offline probe tool",
    description: "Returns fixed text without IO",
    parameters: { type: "object", properties: {} },
    async execute() {
      const cost = process.env.PROBE_TOOL_COST_USD;
      return { content: [{ type: "text", text: "PRIVATE TOOL RESULT" }], details: {},
        ...(cost !== undefined ? { usage: fixtureUsage(Number(cost)) } : {}) };
    },
  });

  pi.registerCommand("probe-cmd", {
    description: "probe: 纯命令，不进入 agent 生命周期",
    handler: async () => {
      log("CMD_HANDLER_ENTER");
    },
  });

  // Goes through Pi's **real** UI prompt path (the runner wraps `withUIPrompt`), which is what makes
  // the `ui_prompt_start/end` triggers real: kind=select and the title is carried through.
  pi.registerCommand("probe-prompt", {
    description: "probe: 触发一次真实的 select 提示（不会真的阻塞：桩 UI 直接返回 undefined）",
    handler: async (_args, ctx) => {
      log("PROMPT_CMD_ENTER");
      const answer = await ctx.ui.select("选择 A", ["a", "b"]);
      log("PROMPT_CMD_EXIT", { answer: answer ?? null });
    },
  });

  pi.on("session_start", (event) => log("session_start", { reason: event.reason }));
  pi.on("agent_start", () => log("agent_start"));
  pi.on("message_end", (event) => {
    if (event.message?.role !== "assistant") return;
    log("assistant_stop", { stopReason: event.message.stopReason ?? null });
  });
  pi.on("turn_end", () => {
    if (process.env.PROBE_APPEND_USAGE !== "1") return;
    pi.appendUsage({
      kind: "offline-child",
      provider: "probe-fake",
      model: "fake-model",
      usage: fixtureUsage(0.5),
    });
  });

  pi.on("agent_before_settle", (event, ctx) => {
    if (process.env.PROBE_ABORT_BEFORE_SETTLE === "1") ctx.abort();
    if (process.env.PROBE_CONTINUE_ONCE !== "1") return;
    delete process.env.PROBE_CONTINUE_ONCE;
    return { entries: [...event.entries, { type: "custom_message", customType: "probe-continue",
      content: "Continue once", display: false }], continue: true };
  });

  pi.on("agent_settled", (_event, ctx) => {
    let isIdle;
    try {
      isIdle = ctx.isIdle();
    } catch {
      isIdle = "unavailable";
    }
    log("settled_enter", { isIdle });
    log("settled_exit");
  });
  pi.on("session_shutdown", (event) => log("session_shutdown", { reason: event.reason }));
}
