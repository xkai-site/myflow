import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { preferenceReader, reportPreferenceErrors } from "../src/preferences.ts";

export default function visibility(pi: ExtensionAPI) {
  const preferences = preferenceReader(getAgentDir());
  pi.on("before_agent_start", ({ systemPromptOptions }, ctx) => {
    const lists = preferences(ctx.cwd);
    // 所有例外都不常驻；原生 Invocation 仍由 Pi 过滤，不补回其他扩展移除的条目。
    systemPromptOptions.skills = systemPromptOptions.skills.filter(({ sourceInfo, name }) => {
      const entries = lists[sourceInfo.scope];
      return entries !== "paused" && !entries?.has(name);
    });
    reportPreferenceErrors(lists.errors, ctx);
  });
}
