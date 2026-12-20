import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { searchSkills, type SkillEntry } from "../src/search.ts";

function formatMatch({ name, description, path }: SkillEntry): string {
  const summary = description.length > 200 ? description.slice(0, 200) + "…" : description;
  return `${name} — ${summary}\n${path}`;
}

export default function retrieval(pi: ExtensionAPI) {
  pi.registerTool({
    name: "skill_select",
    label: "Skill search",
    description: "Search all registered Pi skills by name or task, including skills absent from the system prompt. Returns matching names, descriptions and file paths.",
    promptSnippet: "skill_select(query?, limit?): find registered skills by task or name",
    promptGuidelines: [
      "When no currently listed skill is an obvious fit, or the available skills do not adequately cover the task, use skill_select with concise English keywords describing the task. If results are weak, try a synonym or broader category. Read the relevant skill file before applying it.",
    ],
    annotations: { readOnlyHint: true, openWorldHint: false },
    parameters: Type.Object({
      query: Type.Optional(Type.String({ description: "Skill name or task keywords. Omit to browse by name." })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: "Maximum results (default 5)." })),
    }),
    async execute(_id, { query, limit }) {
      // 直接使用当前注册表，避免把已过滤的提示词列表误当成完整检索目录。
      const skills = pi.getCommands()
        .filter(command => command.source === "skill")
        .map(command => ({
          name: command.name.slice("skill:".length),
          description: command.description ?? "",
          path: command.sourceInfo.path,
        }));

      const matches = searchSkills(skills, query, limit);
      const text = matches.map(formatMatch).join("\n\n");
      return {
        content: [{ type: "text", text: text || "No matching registered skills." }],
        details: { total: skills.length, matched: matches.length },
      };
    },
  });
}
