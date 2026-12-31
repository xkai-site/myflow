import { randomUUID } from "node:crypto";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { replaceControlCharacters } from "@earendil-works/pi-tui";
import { discovery, labels } from "../src/discovery.ts";
import { createManager } from "../src/manager.ts";
import { runManagerCommand } from "../src/manager-cli.ts";
import { manageSkills } from "../src/manager-ui.ts";
import { globalPreferences, projectPreferences, type PreferenceFile, type PreferenceEdit } from "../src/preferences.ts";
import { createSkillCatalog, type CatalogSkill } from "../src/skills.ts";

// 只有已观察到的声明往返才开启下一次提醒。未知、未加载、描述变化都不改变处理记录。
function observe(ctx: ExtensionContext, file: PreferenceFile, skills: CatalogSkill[]) {
  const edits: PreferenceEdit[] = [];
  const warnings: string[] = [];
  for (const { name, disableModelInvocation } of skills) {
    const expected = file.entries.get(name);
    if (typeof expected !== "object" || disableModelInvocation === undefined) continue;
    const { conflict } = discovery(disableModelInvocation, expected);
    if (conflict && !expected.notice && ctx.mode === "tui") {
      edits.push({ name, expected, preference: { ...expected, notice: randomUUID() } });
      const safe = replaceControlCharacters(name);
      warnings.push(`${safe} is now ${labels.manual} because its upstream policy changed. Review in /skill-manager.`);
    } else if (!conflict && expected.notice) {
      const { baseline, state } = expected;
      edits.push({ name, expected, preference: { baseline, state } });
    }
  }
  // 先持锁认领，避免并发启动的两个会话都发出提醒。未回答不等于接受新默认值。
  if (edits.length) file.save(edits);
  for (const message of warnings) ctx.ui.notify(message, "warning");
}

export default function management(pi: ExtensionAPI) {
  const agentDir = getAgentDir();
  const { catalog } = createSkillCatalog(pi);
  let autoSave = true;

  function open(cwd: string, skills = catalog(cwd)) {
    const project = projectPreferences(agentDir, cwd);
    return { manager: createManager(skills, globalPreferences(agentDir), project), root: project.root };
  }

  pi.registerFlag("skill-manager", {
    type: "string",
    description: "Manage skill discovery in print mode. Usage: pi -p --no-session --skill-manager=help",
  });
  pi.on("session_start", (_event, ctx) => {
    const input = pi.getFlag("skill-manager");
    if (ctx.mode === "print" && typeof input === "string") {
      runManagerCommand(input, () => open(ctx.cwd).manager);
      return;
    }
    for (const scope of ["user", "project"] as const) {
      try {
        const file = scope === "user" ? globalPreferences(agentDir) : projectPreferences(agentDir, ctx.cwd);
        if ([...file.entries.values()].some(value => typeof value === "object")) {
          observe(ctx, file, catalog(ctx.cwd).filter(skill => skill.scope === scope));
        }
      } catch (error) {
        ctx.ui.notify(`Cannot check ${scope} discovery preferences: ${error}`, "error");
      }
    }
  });

  pi.registerCommand("skill-manager", {
    description: `Manage skill discovery: ${labels.resident}, ${labels["on-demand"]}, ${labels.manual}`,
    async handler(args, ctx) {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("/skill-manager requires interactive mode.", "warning");
        return;
      }
      if (args.trim()) {
        ctx.ui.notify("Use /skill-manager without arguments to review preferences.", "info");
        return;
      }
      try {
        const skills = catalog(ctx.cwd, ctx.getSystemPromptOptions().skills);
        const { manager, root } = open(ctx.cwd, skills);
        autoSave = await manageSkills(ctx, manager, root, autoSave);
      } catch (error) {
        ctx.ui.notify(replaceControlCharacters(String(error)), "error");
      }
    },
  });
}
