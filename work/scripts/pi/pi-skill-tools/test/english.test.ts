import assert from "node:assert/strict";
import test from "node:test";
import { searchSkills } from "../src/search.ts";

// 从实际搜索入口验证双向匹配，避免只验证词干函数而漏掉短语、名称子串等旁路。
function checkPair(a: string, b: string, related: boolean) {
  for (const [query, term] of [[a, b], [b, a]]) {
    const catalog = [
      { name: `guide-${term}`, description: "", path: "/guide/SKILL.md" },
      { name: "reference", description: term, path: "/reference/SKILL.md" },
    ];
    const matches = searchSkills(catalog, query);
    assert.deepEqual(matches, related ? catalog : [], `${query} → ${term}`);
  }
}

test("regular plurals, verb endings and common action nouns match in both directions", () => {
  for (const [a, b] of [
    ["api", "apis"], ["class", "classes"], ["cache", "caches"], ["query", "queries"],
    ["retry", "retried"], ["fix", "fixes"], ["debug", "debugging"], ["plan", "planned"],
    ["route", "routing"], ["render", "rendering"], ["migrate", "migrations"],
    ["verify", "verification"], ["optimize", "optimization"], ["install", "installation"],
    ["configure", "configuration"], ["deploy", "deployment"], ["improve", "improvement"],
    ["compress", "compression"], ["convert", "conversion"], ["invert", "inversion"],
  ]) {
    checkPair(a, b, true);
  }
});

test("a shared prefix or embedded English word alone is not evidence of the same task", () => {
  for (const [a, b] of [
    ["access", "accessibility"], ["import", "important"], ["react", "reaction"],
    ["install", "uninstall"], ["analysis", "analyst"], ["notes", "not"],
    ["conversion", "conversation"], ["convert", "conversation"], ["state", "station"],
    ["experience", "experiment"], ["design", "designate"],
    ["ui", "guidelines"], ["api", "capital"], ["process", "processor"],
  ]) {
    checkPair(a, b, false);
  }
});

test("do not strip suffixes from identifiers or lose non-English literal matches", () => {
  checkPair("v2", "v2s", false);
  const catalog = [{ name: "report", description: "自动生成测试报告", path: "/report/SKILL.md" }];
  assert.deepEqual(searchSkills(catalog, "测试报告"), catalog);
});
