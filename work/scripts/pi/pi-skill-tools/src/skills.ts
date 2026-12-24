import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SkillEntry } from "./search.ts";

// 仅在检索语义变化时更新，不跟随插件发布版本。
export const ALGORITHM_VERSION = "myflow:skill-select:v1";

export interface RetrievalDetails {
  total: number;
  matched: number;
  candidates: string[];
  limit: number;
  algorithmVersion: typeof ALGORITHM_VERSION;
}

// 提示词中的 Skill 可能被过滤，检索和读取识别都以 Pi 注册表为准。
export function registeredSkills(pi: ExtensionAPI): SkillEntry[] {
  return pi.getCommands()
    .filter(command => command.source === "skill")
    .map(command => ({
      name: command.name.slice("skill:".length),
      description: command.description ?? "",
      path: command.sourceInfo.path,
    }));
}
