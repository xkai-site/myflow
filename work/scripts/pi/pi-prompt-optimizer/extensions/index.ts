import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { loadSettings } from "../src/config.ts";
import { OptimizationError } from "../src/errors.ts";
import { Draft } from "../src/draft.ts";
import { installEditor } from "../src/editor.ts";
import { optimizerSettings } from "../src/settings.ts";

export default function (pi: ExtensionAPI) {
  let draft: Draft | undefined;

  pi.registerCommand("optimize", {
    description: "Refine a prompt or open the editor",
    handler: async (args, ctx) => {
      if (!draft) return ctx.ui.notify("Requires the Pi terminal UI.", "warning");
      await draft.command(args);
    },
  });
  pi.registerCommand("optimize-cancel", {
    description: "Cancel prompt refinement",
    handler: async () => draft?.cancel(),
  });
  pi.registerCommand("optimizer-settings", {
    description: "Configure the prompt optimizer",
    handler: async (_args, ctx) => {
      if (!draft) return ctx.ui.notify("Requires the Pi terminal UI.", "warning");
      await optimizerSettings(ctx, draft);
    },
  });

  pi.on("session_start", async (event, ctx) => {
    if (ctx.mode !== "tui") return;
    draft = new Draft(pi, ctx);
    installEditor(ctx, draft);
    try {
      // /reload 此时还没重载 Pi 键位，不能用旧绑定发出冲突警告。
      draft.setShortcuts(await loadSettings(getAgentDir()), event.reason !== "reload");
    } catch (error) {
      if (!(error instanceof OptimizationError)) throw error;
      ctx.ui.notify(error.message, "error");
    }
  });
  pi.on("session_before_compact", () => draft?.pauseDelivery("compaction"));
  pi.on("session_before_tree", () => {
    draft?.cancel();
    draft?.pauseDelivery("tree");
  });
  pi.on("turn_end", () => draft?.endResponse());
  pi.on("agent_end", () => draft?.endResponse());
  // 自动压缩后可能直接重试或继续生成，不一定会先回到空闲。
  pi.on("context", () => draft?.beginResponse());
  pi.on("session_shutdown", () => {
    draft?.dispose();
    draft = undefined;
  });
}
