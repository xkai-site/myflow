import type { ExtensionAPI, ExtensionCommandContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { formatCodexUsage, parseCodexUsage } from "./codex-usage.ts";
import { createUsageQuery } from "./usage-service.ts";

function startProgress(ui: ExtensionUIContext, signal: AbortSignal) {
  const widgetKey = "usage-openai-progress";
  const frames = ["|", "/", "-", "\\"];
  let frame = 0;
  const update = () => {
    ui.setWidget(widgetKey, [`正在查询 OpenAI 用量 ${frames[frame]}`]);
    frame = (frame + 1) % frames.length;
  };
  update();
  const timer = setInterval(update, 180);
  return () => {
    clearInterval(timer);
    if (!signal.aborted) ui.setWidget(widgetKey, undefined);
  };
}

interface ActiveUsage {
  query: ReturnType<typeof createUsageQuery>;
  pending: number;
  stopProgress?: () => void;
}

export default function (pi: ExtensionAPI) {
  const active = new Map<string | ExtensionCommandContext, ActiveUsage>();
  const session = new AbortController();
  const isClosed = () => session.signal.aborted;
  pi.on("session_shutdown", () => {
    session.abort();
    for (const usage of active.values()) usage.stopProgress?.();
    active.clear();
  });

  pi.registerCommand("usage-openai", {
    description: "查询当前 Codex / ChatGPT 账号的用量和重置时间",
    handler: async (_args, ctx) => {
      if (isClosed()) return;
      const key = ctx.sessionManager?.getSessionId() ?? ctx;
      let usage = active.get(key);
      if (!usage) {
        usage = { query: createUsageQuery(session.signal), pending: 0 };
        active.set(key, usage);
      }
      usage.pending++;
      try {
        if (ctx.hasUI) usage.stopProgress ??= startProgress(ctx.ui, session.signal);
        const response = await usage.query(ctx.modelRegistry);
        if (!isClosed()) ctx.ui.notify(formatCodexUsage(parseCodexUsage(response)), "info");
      } catch (error) {
        if (!isClosed()) {
          const message = error instanceof Error ? error.message : "查询 OpenAI 用量失败。";
          ctx.ui.notify(message, "error");
        }
      } finally {
        usage.pending--;
        if (usage.pending === 0 && !isClosed()) {
          active.delete(key);
          usage.stopProgress?.();
        }
      }
    },
  });

  pi.registerCommand("usage-openai-warmup", {
    description: "管理 OpenAI 五小时额度预热的计划、状态和记录",
    handler: async (_args, ctx) => {
      if (isClosed()) return;
      if (!ctx.hasUI) {
        ctx.ui.notify("请在 Pi 交互界面运行 /usage-openai-warmup 管理额度预热。", "warning");
        return;
      }
      try {
        const { manageWarmup } = await import("../src/warmup-ui.ts");
        if (!isClosed()) await manageWarmup(ctx, isClosed);
      } catch {
        if (!isClosed()) ctx.ui.notify("无法加载后台预热管理，请检查 Pi 版本和插件安装。", "error");
      }
    },
  });
}
