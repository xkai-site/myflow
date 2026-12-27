import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createSkillCatalog } from "../src/skills.ts";
import { visibilityApi } from "../src/visibility-api.ts";
import { addVisibilityBin, runVisibilityCommand } from "../src/visibility-cli.ts";
import { globalVisibility, projectVisibility, type ProjectVisibility } from "../src/visibility-policy.ts";
import { manageVisibility } from "../src/visibility-ui.ts";

export default function visibility(pi: ExtensionAPI) {
  const agentDir = getAgentDir();
  const global = globalVisibility(agentDir);
  let project: ProjectVisibility | undefined;
  let autoSave = true;
  const catalog = createSkillCatalog(pi);

  pi.registerFlag("skill-visibility", {
    type: "string",
    description: "List or update the skill denylist in print mode (list [--descriptions] | apply --hide/--restore names)",
  });

  let removeBin: (() => void) | undefined;
  pi.on("session_start", (_event, ctx) => {
    const input = pi.getFlag("skill-visibility");
    if (ctx.mode === "print" && typeof input === "string") {
      runVisibilityCommand(input, () => visibilityApi(catalog(ctx.cwd), global, projectVisibility(agentDir, ctx.cwd)));
      return;
    }
    removeBin ??= addVisibilityBin();
  });
  pi.on("session_shutdown", () => {
    removeBin?.();
    removeBin = undefined;
  });

  pi.registerCommand("skill-visibility", {
    description: "Manage global and project skill visibility in the system prompt",
    async handler(_args, ctx) {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("/skill-visibility requires interactive mode.", "warning");
        return;
      }
      global.refresh();
      project = projectVisibility(agentDir, ctx.cwd);
      autoSave = await manageVisibility(ctx, catalog(ctx.cwd), global, project, autoSave);
    },
  });

  pi.on("before_agent_start", ({ systemPromptOptions }, ctx) => {
    // 其他项目中的 Pi 实例也能更新用户级名单；读取失败时沿用上一次有效配置。
    try {
      global.refresh();
    } catch (error) {
      ctx.ui.notify(`Using the last valid global denylist: ${error}`, "error");
    }
    // CLI 在独立 Pi 进程中保存，下一轮同步两份名单。读取失败时不能沿用其他项目的记录。
    try {
      if (project?.cwd === ctx.cwd) project.refresh();
      else project = projectVisibility(agentDir, ctx.cwd);
    } catch (error) {
      if (project?.cwd !== ctx.cwd) project = undefined;
      const fallback = project ? "Using the last valid project denylist" : "Using only the global denylist";
      ctx.ui.notify(`${fallback}: ${error}`, "error");
    }
    // 只改本轮的结构化 Skills 段，由 Pi 决定是否记录 system 更新。
    systemPromptOptions.skills = systemPromptOptions.skills.filter(({ sourceInfo, name }) => {
      if (sourceInfo.scope === "user") return !global.denied.has(name);
      if (sourceInfo.scope === "project") return !project?.denied.has(name);
      return true;
    });
  });
}
