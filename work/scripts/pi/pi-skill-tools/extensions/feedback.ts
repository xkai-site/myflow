import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { getPackageDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ALGORITHM_VERSION, registeredSkills, type RetrievalDetails } from "../src/skills.ts";

export default async function feedback(pi: ExtensionAPI) {
  // SDK 未公开这两个函数。跟随宿主 read 的路径拼写规则和 Skill 去重规则，避免自行猜测。
  const core = join(getPackageDir(), "dist", "core");
  const { resolveReadPath } = await import(pathToFileURL(join(core, "tools/path-utils.js")).href);
  const { getResourcePathKey } = await import(pathToFileURL(join(core, "source-info.js")).href);

  // 首次读取时资源发现已完成。/reload 会重建扩展，避免每次 read 都对全部入口做 realpath。
  let namesByPath: Map<string, string> | undefined;

  // 只观测，不返回结果补丁。Pi 的 tool_result 分发器会隔离并报告单个回调的异常。
  pi.on("tool_result", (event, ctx) => {
    const { toolName, toolCallId, parentToolCallId, input } = event;
    if (event.isError || (toolName !== "skill_select" && toolName !== "read")) return;
    const call = parentToolCallId === undefined ? { toolCallId } : { toolCallId, parentToolCallId };

    if (toolName === "skill_select") {
      const details = event.details as RetrievalDetails | undefined;
      if (details?.algorithmVersion !== ALGORITHM_VERSION) return;
      const { limit, candidates, total, algorithmVersion } = details;
      pi.appendEntry("myflow:skill-retrieval", {
        query: input.query ?? "",
        limit,
        candidates: [...candidates],
        total,
        algorithmVersion,
        ...call,
      });
      return;
    }

    const reader = pi.getAllTools().find(tool => tool.name === "read");
    if (reader?.sourceInfo.source !== "builtin" || typeof input.path !== "string") return;
    namesByPath ??= new Map(registeredSkills(pi).map(skill => [getResourcePathKey(skill.path), skill.name]));
    const path = resolveReadPath(input.path, ctx.cwd);
    const name = namesByPath.get(getResourcePathKey(path));
    if (name !== undefined) pi.appendEntry("myflow:skill-read", { name, ...call });
  });
}
