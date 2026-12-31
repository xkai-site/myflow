import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { discovery, labels } from "../src/discovery.ts";
import { preferenceReader, reportPreferenceErrors } from "../src/preferences.ts";
import { Type } from "typebox";
import { DEFAULT_LIMIT, searchSkills, type SkillEntry } from "../src/search.ts";
import { ALGORITHM_VERSION, createSkillCatalog, type RetrievalDetails } from "../src/skills.ts";

function formatMatch({ name, description, path }: SkillEntry): string {
  const summary = description.length > 200 ? description.slice(0, 200) + "…" : description;
  return `${name} — ${summary}\n${path}`;
}

export default function retrieval(pi: ExtensionAPI) {
  const { catalog, remember } = createSkillCatalog(pi);
  const preferences = preferenceReader(getAgentDir());
  let cwd = process.cwd();
  pi.on("session_start", (_event, ctx) => {
    cwd = ctx.cwd;
    // 前置扩展可能在首轮就移除条目。在加载时取得标记，不依赖 before_agent_start 顺序。
    catalog(cwd);
  });

  pi.on("before_agent_start", ({ systemPromptOptions }) => remember(systemPromptOptions.skills));

  pi.registerTool({
    name: "skill_select",
    label: "Skill search",
    description: `Search registered Pi skills by name or task, including skills absent from the system prompt but excluding those set to ${labels.manual}. Returns matching names, descriptions and file paths.`,
    promptSnippet: "skill_select(query?, limit?): find registered skills by task or name",
    promptGuidelines: [
      "When no currently listed skill is an obvious fit, or the available skills do not adequately cover the task, use skill_select with concise English keywords describing the task. If results are weak, try a synonym or broader category. Read the relevant skill file before applying it.",
    ],
    annotations: { readOnlyHint: true, openWorldHint: false },
    parameters: Type.Object({
      query: Type.Optional(Type.String({ description: "Skill name or task keywords. Omit to browse by name." })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: `Maximum results (default ${DEFAULT_LIMIT}).` })),
    }),
    async execute(_id, { query, limit = DEFAULT_LIMIT }, _signal, _update, ctx) {
      const directory = ctx?.cwd ?? cwd;
      const lists = preferences(directory);
      reportPreferenceErrors(lists.errors, ctx);
      const skills = catalog(directory).filter(skill => {
        const entries = lists[skill.scope];
        if (entries === "paused") return false;
        const { effective } = discovery(skill.disableModelInvocation, entries?.get(skill.name));
        return effective === "resident" || effective === "on-demand";
      });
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
