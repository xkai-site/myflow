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

  pi.on("session_start", async (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    draft = new Draft(pi, ctx);
    installEditor(ctx, draft);
    try {
      draft.setShortcuts(await loadSettings(getAgentDir()));
    } catch (error) {
      if (!(error instanceof OptimizationError)) throw error;
      ctx.ui.notify(error.message, "error");
    }
  });
  pi.on("session_before_compact", event => {
    if (event.reason === "manual") draft?.beginCompaction();
  });
  pi.on("session_compact", event => {
    if (event.reason === "manual") draft?.waitForUnlock();
  });
  pi.on("session_compact_failed", event => {
    if (event.reason === "manual") draft?.endCompaction();
  });
  pi.on("agent_start", () => draft?.endCompaction());
  pi.on("session_before_tree", () => draft?.cancel());
  pi.on("session_shutdown", () => {
    draft?.dispose();
    draft = undefined;
  });
}
