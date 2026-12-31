import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerManagement } from "../src/management.ts";
import { globalVisibility, preferenceReader } from "../src/visibility-policy.ts";

export default function visibility(pi: ExtensionAPI) {
  const agentDir = getAgentDir();
  const preferences = preferenceReader(agentDir, globalVisibility(agentDir));
  // 保留原入口，已有 packages.extensions 白名单无需调整。
  registerManagement(pi, agentDir);

  pi.on("before_agent_start", ({ systemPromptOptions }, ctx) => {
    const lists = preferences(ctx.cwd, message => ctx.ui.notify(message, "error"));
    // 所有例外都不常驻；无例外时只由 Pi 判定原生 Invocation，不补回其他扩展移除的条目。
    systemPromptOptions.skills = systemPromptOptions.skills.filter(({ sourceInfo, name }) =>
      !lists[sourceInfo.scope]?.denied.has(name),
    );
  });
}
