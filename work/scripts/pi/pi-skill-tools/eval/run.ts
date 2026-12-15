import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { searchSkills } from "../src/search.ts";
import catalog from "./catalog.json" with { type: "json" };
import pairs from "./word-pairs.json" with { type: "json" };

// 只冻结检索要用的 metadata，不读取本机注册表，也不保存用户目录。
const skills = catalog.map(skill => ({ ...skill, path: `skills/${skill.name}/SKILL.md` }));
const names = new Set(skills.map(skill => skill.name));
const file = readFileSync(new URL("./queries.tsv", import.meta.url), "utf8");
const [header, ...rows] = file.trimEnd().split(/\r?\n/);
assert.equal(header, "group\tquery\texpected\tbaseline");
assert.equal(names.size, skills.length, "目录中有重名 Skill");
assert.equal(names.size, 20);
assert.equal(rows.length, 75);

function classify(expected: string, matches: string[]) {
  if (expected === "-") return matches.length ? "noise" : "empty";
  if (matches[0] === expected) return "first";
  return matches.includes(expected) ? "top5" : "miss";
}

const results = rows.map(row => {
  const fields = row.split("\t");
  const [group, query, expected, baseline] = fields;
  assert.ok(fields.length === 4 && group && query.trim(), `样本格式错误：${row}`);
  if (group === "none") {
    assert.ok(expected === "-" && ["empty", "noise"].includes(baseline), row);
  } else {
    assert.ok(names.has(expected) && ["first", "top5", "miss"].includes(baseline), row);
  }
  const matches = searchSkills(skills, query, 5).map(skill => skill.name);
  return { group, query, expected, baseline, actual: classify(expected, matches), matches };
});

for (const [group, samples] of Map.groupBy(results, result => result.group)) {
  const total = samples.length;
  if (group === "none") {
    const noise = samples.filter(result => result.actual === "noise").length;
    console.log(`${group}: 误召回 ${noise}/${total}`);
  } else {
    const first = samples.filter(result => result.actual === "first").length;
    const top5 = first + samples.filter(result => result.actual === "top5").length;
    console.log(`${group}: Top-1 ${first}/${total}, Hit@5 ${top5}/${total}`);
  }
}

// 质量变化供人工复核，不把当前排名当作必须维持的行为契约。
const changes = results.filter(result => result.actual !== result.baseline);
console.log(`与基线相比，命中档位变化 ${changes.length}/${results.length}`);
for (const { query, expected, baseline, actual, matches } of changes) {
  console.log(`${baseline} → ${actual} | ${query} | 目标: ${expected} | 候选: ${matches.join(", ") || "-"}`);
}

// 独立于整库排名：用单词描述测试真实召回路径，短语匹配也可能引起误召回。
function retrieves(query: string, description: string) {
  const probe = { name: "probe", description, path: "probe/SKILL.md" };
  return searchSkills([probe], query).length > 0;
}

const missed = pairs.related.filter(([a, b]) => !retrieves(a, b) || !retrieves(b, a));
const merged = pairs.distinct.filter(([a, b]) => retrieves(a, b) || retrieves(b, a));
console.log(`相关词双向命中 ${pairs.related.length - missed.length}/${pairs.related.length}`);
console.log(`对照词误召回 ${merged.length}/${pairs.distinct.length}`);
for (const [a, b] of missed) console.log(`未双向命中: ${a} / ${b}`);
for (const [a, b] of merged) console.log(`不应归并: ${a} / ${b}`);
