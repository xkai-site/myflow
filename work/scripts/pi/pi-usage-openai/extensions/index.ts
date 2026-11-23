import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { queryCodexUsage } from "./codex-auth.ts";
import { formatCodexUsage, parseCodexUsage } from "./codex-usage.ts";

export default function (pi: ExtensionAPI) {
  const animations = new Set<ReturnType<typeof setInterval>>();
  let closed = false;
  pi.on("session_shutdown", () => {
    closed = true;
    for (const animation of animations) clearInterval(animation);
    animations.clear();
  });

  pi.registerCommand("usage-openai", {
    description: "查询当前 Codex / ChatGPT 账号的用量",
    handler: async (_args, ctx) => {
      if (closed) return;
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
        // A refresh may rotate the shared login token. Let it finish, but never use old UI after shutdown.
        const response = await queryCodexUsage();
        if (!closed) ctx.ui.notify(formatCodexUsage(parseCodexUsage(response)), "info");
      } catch (error) {
        if (!closed) {
          const message = error instanceof Error ? error.message : "查询 OpenAI 用量失败。";
          ctx.ui.notify(message, "error");
        }
      } finally {
        if (animation) {
          clearInterval(animation);
          animations.delete(animation);
        }
        if (!closed && ctx.hasUI) ctx.ui.setWidget(widgetKey, undefined);
      }
    },
  });
}
