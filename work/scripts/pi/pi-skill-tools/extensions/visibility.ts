import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerManagement } from "../src/management.ts";
import { globalPreferences, preferenceReader } from "../src/preferences.ts";

export default function visibility(pi: ExtensionAPI) {
  const agentDir = getAgentDir();
  const preferences = preferenceReader(agentDir, globalPreferences(agentDir));
  // 保留原入口，已有 packages.extensions 白名单无需调整。
  registerManagement(pi, agentDir);

  pi.on("before_agent_start", ({ systemPromptOptions }, ctx) => {
    // 只在 Pi 向 Agent 声明 Bash 时显示入口，不把完整帮助或当前偏好放入提示词。
    const guidelines = systemPromptOptions.toolGuidelines.bash ??= [];
    guidelines.push("For requests to inspect or change skill discovery settings, run `skill-manager --help` in bash first. Change settings only when requested.");
    const lists = preferences(ctx.cwd, message => ctx.ui.notify(message, "error"));
    // 所有例外都不常驻；无例外时只由 Pi 判定原生 Invocation，不补回其他扩展移除的条目。
    systemPromptOptions.skills = systemPromptOptions.skills.filter(({ sourceInfo, name }) =>
      !lists[sourceInfo.scope]?.has(name),
    );
  });
}
