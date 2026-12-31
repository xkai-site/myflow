import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { replaceControlCharacters } from "@earendil-works/pi-tui";
import { discovery, labels } from "./discovery.ts";
import { createSkillCatalog, type CatalogSkill } from "./skills.ts";
import { visibilityApi } from "./visibility-api.ts";
import { addVisibilityBin, runVisibilityCommand } from "./visibility-cli.ts";
import { globalVisibility, projectVisibility, type GlobalVisibility, type PreferenceEdit } from "./visibility-policy.ts";
import { manageSkills } from "./visibility-ui.ts";

// 只有已观察到的声明往返才开启下一次提醒。未知、未加载、描述变化都不改变处理记录。
function observe(ctx: ExtensionContext, file: GlobalVisibility, skills: CatalogSkill[]) {
  const edits: PreferenceEdit[] = [];
  const warnings: string[] = [];
  for (const { name, disableModelInvocation } of skills) {
    const expected = file.preference(name);
    if (typeof expected !== "object" || disableModelInvocation === undefined) continue;
    const { conflict } = discovery(disableModelInvocation, expected);
    if (conflict && !expected.notice && ctx.mode === "tui") {
      edits.push({ name, expected, preference: { ...expected, notice: randomUUID() } });
      const safe = replaceControlCharacters(name);
      warnings.push(`${safe} changed to Manual after an update. Restore On Demand? [y/n]\n` +
        `/skill-manager y ${safe}  or  /skill-manager n ${safe}`);
    } else if (!conflict && expected.notice) {
      const { baseline, state } = expected;
      edits.push({ name, expected, preference: { baseline, state } });
    }
  }
  // 先持锁认领，避免并发启动的两个会话都发出提醒。未回答不等于接受新默认值。
  if (edits.length) file.save(edits);
  for (const message of warnings) ctx.ui.notify(message, "warning");
}

export function registerManagement(pi: ExtensionAPI, agentDir: string) {
  const catalog = createSkillCatalog(pi);
  let autoSave = true;
  let removeBin: (() => void) | undefined;

  function open(cwd: string, skills = catalog(cwd)) {
    const user = globalVisibility(agentDir);
    const project = projectVisibility(agentDir, cwd);
    return { project, api: visibilityApi(skills, user, project) };
  }

  pi.registerFlag("skill-visibility", {
    type: "string",
    description: "Manage the skill denylist in print mode. Usage: pi -p --no-session --skill-visibility help",
  });
  pi.on("session_start", (_event, ctx) => {
    const input = pi.getFlag("skill-visibility");
    if (ctx.mode === "print" && typeof input === "string") {
      runVisibilityCommand(input, () => open(ctx.cwd).api);
      return;
    }
    removeBin ??= addVisibilityBin();
    for (const scope of ["user", "project"] as const) {
      try {
        const file = scope === "user" ? globalVisibility(agentDir) : projectVisibility(agentDir, ctx.cwd);
        if ([...file.denied].some(name => typeof file.preference(name) === "object")) {
          observe(ctx, file, catalog(ctx.cwd).filter(skill => skill.scope === scope));
        }
      } catch (error) {
        ctx.ui.notify(`Cannot check ${scope} discovery preferences: ${error}`, "error");
      }
    }
  });
  pi.on("session_shutdown", () => {
    removeBin?.();
    removeBin = undefined;
  });

  for (const command of ["skill-manager", "skill-visibility"]) {
    const legacy = command === "skill-visibility";
    pi.registerCommand(command, {
      description: legacy ? "Manage prompt visibility (legacy; use /skill-manager for discovery)" :
        "Manage Resident, On Demand and Manual skills",
      async handler(args, ctx) {
        if (ctx.mode !== "tui") {
          ctx.ui.notify(`/${command} requires interactive mode.`, "warning");
          return;
        }
        try {
          const { api, project } = open(ctx.cwd, catalog(ctx.cwd, ctx.getSystemPromptOptions().skills));
          if (!legacy && args.trim()) {
            const answer = /^([yn])\s+(.+)$/.exec(args.trim());
            const skill = api.rows().find(row => row.name === answer?.[2] && !row.unloaded);
            if (!answer || !skill || !api.policy(skill).conflict) {
              ctx.ui.notify("No matching conflict. Use /skill-manager to review current preferences.", "warning");
              return;
            }
            const state = answer[1] === "y" ? "on-demand" : "manual";
            api.select(skill, state, true);
            ctx.ui.notify(ctx.ui.theme.fg("success", `${labels[state]} applied!`), "info");
            return;
          }
          autoSave = await manageSkills(ctx, api, project.root, autoSave, legacy);
        } catch (error) {
          ctx.ui.notify(replaceControlCharacters(String(error)), "error");
        }
      },
    });
  }
}
