import { getAgentDir, loadSkills, type ExtensionAPI, type Skill } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { DEFAULT_LIMIT, searchSkills, type SkillEntry } from "../src/search.ts";
import { ALGORITHM_VERSION, registeredSkills, type RetrievalDetails } from "../src/skills.ts";

function formatMatch({ name, description, path }: SkillEntry): string {
  const summary = description.length > 200 ? description.slice(0, 200) + "…" : description;
  return `${name} — ${summary}\n${path}`;
}

export default function retrieval(pi: ExtensionAPI) {
  // getCommands() 不含调用标记。默认先于 Visibility 读取 Pi 的结构化元数据，不以提示词列表限定检索范围。
  const disabledByPath = new Map<string, boolean>();
  function rememberFlags(skills: Skill[]) {
    for (const skill of skills) {
      disabledByPath.set(skill.sourceInfo.path, skill.disableModelInvocation);
    }
  }

  pi.on("before_agent_start", ({ systemPromptOptions }) => {
    rememberFlags(systemPromptOptions.skills);
  });

  function retrievableSkills() {
    const registered = registeredSkills(pi);
    // 首轮前直接调用工具，或前置扩展移除了部分条目时，只让 Pi 补载缺失的注册入口。
    const missing = registered.filter(skill => !disabledByPath.has(skill.path)).map(skill => skill.path);
    if (missing.length) {
      rememberFlags(loadSkills({ cwd: process.cwd(), agentDir: getAgentDir(), skillPaths: missing, includeDefaults: false }).skills);
    }
    return registered.filter(skill => disabledByPath.get(skill.path) === false);
  }

  pi.registerTool({
    name: "skill_select",
    label: "Skill search",
    description: "Search registered Pi skills by name or task, including skills absent from the system prompt but excluding manual-only skills. Returns matching names, descriptions and file paths.",
    promptSnippet: "skill_select(query?, limit?): find registered skills by task or name",
    promptGuidelines: [
      "When no currently listed skill is an obvious fit, or the available skills do not adequately cover the task, use skill_select with concise English keywords describing the task. If results are weak, try a synonym or broader category. Read the relevant skill file before applying it.",
    ],
    annotations: { readOnlyHint: true, openWorldHint: false },
    parameters: Type.Object({
      query: Type.Optional(Type.String({ description: "Skill name or task keywords. Omit to browse by name." })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: `Maximum results (default ${DEFAULT_LIMIT}).` })),
    }),
    async execute(_id, { query, limit = DEFAULT_LIMIT }) {
      const skills = retrievableSkills();
      const matches = searchSkills(skills, query, limit);
      const text = matches.map(formatMatch).join("\n\n");
      return {
        content: [{ type: "text", text: text || "No matching registered skills." }],
        details: {
          total: skills.length,
          matched: matches.length,
          candidates: matches.map(skill => skill.name),
          limit,
          algorithmVersion: ALGORITHM_VERSION,
        } satisfies RetrievalDetails,
      };
    },
  });
}
