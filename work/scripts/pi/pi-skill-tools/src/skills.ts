import { getAgentDir, loadSkills, type ExtensionAPI, type Skill, type SourceInfo } from "@earendil-works/pi-coding-agent";
import type { SkillEntry } from "./search.ts";

// 仅在检索语义变化时更新，不跟随插件发布版本。
export const ALGORITHM_VERSION = "myflow:skill-select:v2";

export interface RetrievalDetails {
  total: number;
  matched: number;
  candidates: string[];
  limit: number;
  algorithmVersion: typeof ALGORITHM_VERSION;
}

// 提示词中的 Skill 可能被过滤，候选集以 Pi 注册表为准。
export function registeredSkills(pi: ExtensionAPI) {
  return pi.getCommands()
    .filter(command => command.source === "skill")
    .map(command => ({
      name: command.name.slice("skill:".length),
      description: command.description ?? "",
      path: command.sourceInfo.path,
      scope: command.sourceInfo.scope,
    }));
}

export interface CatalogSkill extends SkillEntry {
  scope: SourceInfo["scope"];
  disableModelInvocation: boolean | undefined;
}

// Visibility 和 Retrieval 可独立启用。各自在过滤前记录 Pi 已加载的标记，避免重读变动中的文件。
export function createSkillCatalog(pi: ExtensionAPI) {
  const flags = new Map<string, boolean>();
  function remember(skills: Skill[]) {
    for (const skill of skills) flags.set(skill.sourceInfo.path, skill.disableModelInvocation);
  }
  pi.on("before_agent_start", ({ systemPromptOptions }) => remember(systemPromptOptions.skills));

  return function catalog(cwd: string, baseSkills?: Skill[]): CatalogSkill[] {
    if (baseSkills) remember(baseSkills);
    const registered = registeredSkills(pi);
    // getCommands() 不带调用标记。首轮前或条目被前置扩展移除时，只补载缺失的注册入口。
    const missing = registered.filter(skill => !flags.has(skill.path)).map(skill => skill.path);
    if (missing.length) {
      const loaded = loadSkills({ cwd, agentDir: getAgentDir(), skillPaths: missing, includeDefaults: false });
      remember(loaded.skills);
    }
    return registered.map(skill => ({ ...skill, disableModelInvocation: flags.get(skill.path) }));
  };
}
