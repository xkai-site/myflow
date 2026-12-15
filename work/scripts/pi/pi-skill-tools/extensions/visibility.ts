import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

function readDenylist(): Set<string> {
  const path = join(getAgentDir(), "config", "skill-visibility.json");
  let config;
  try {
    config = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Set();
    throw new Error(`无法读取 ${path}：${error}`, { cause: error });
  }

  const names = config?.denylist;
  if (!Array.isArray(names) || !names.every(name => typeof name === "string" && name.trim())) {
    throw new Error(`${path} 的 denylist 必须是由非空 Skill 名称组成的数组`);
  }
  return new Set(names.map(name => name.trim()));
}

export default function visibility(pi: ExtensionAPI) {
  const denylist = readDenylist();

  pi.on("before_agent_start", ({ systemPromptOptions }) => {
    // 只过滤当轮提示词，不改动原生注册表或 Skill 的 frontmatter。
    systemPromptOptions.skills = systemPromptOptions.skills.filter(
      skill => skill.sourceInfo.scope !== "user" || !denylist.has(skill.name),
    );
  });
}
