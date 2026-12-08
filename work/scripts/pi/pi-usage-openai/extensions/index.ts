import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatCodexUsage, parseCodexUsage } from "./codex-usage.ts";
import { queryCodexUsage } from "./usage-service.ts";

export default function (pi: ExtensionAPI) {
  const animations = new Set<ReturnType<typeof setInterval>>();
  const session = new AbortController();
  const isClosed = () => session.signal.aborted;
  pi.on("session_shutdown", () => {
    session.abort();
    for (const animation of animations) clearInterval(animation);
    animations.clear();
  });

  pi.registerCommand("usage-openai", {
    description: "查询当前 Codex / ChatGPT 账号的用量和重置时间",
    handler: async (_args, ctx) => {
      if (isClosed()) return;
      const widgetKey = "usage-openai-progress";
      const frames = ["|", "/", "-", "\\"];
      let frame = 0;
      let animation: ReturnType<typeof setInterval> | undefined;
      try {
        if (ctx.hasUI) {
          const updateProgress = () => {
            ctx.ui.setWidget(widgetKey, [`正在查询 OpenAI 用量 ${frames[frame]}`]);
            frame = (frame + 1) % frames.length;
          };
          updateProgress();
          animation = setInterval(updateProgress, 180);
          animations.add(animation);
        }
        const response = await queryCodexUsage(ctx.modelRegistry, undefined, session.signal);
        if (!isClosed()) ctx.ui.notify(formatCodexUsage(parseCodexUsage(response)), "info");
      } catch (error) {
        if (!isClosed()) {
          const message = error instanceof Error ? error.message : "查询 OpenAI 用量失败。";
          ctx.ui.notify(message, "error");
        }
      } finally {
        if (animation) {
          clearInterval(animation);
          animations.delete(animation);
        }
        if (!isClosed() && ctx.hasUI) ctx.ui.setWidget(widgetKey, undefined);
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
