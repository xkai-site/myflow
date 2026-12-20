import assert from "node:assert/strict";
import test from "node:test";
import { searchSkills, type SkillEntry } from "../src/search.ts";

function skill(name: string, description = ""): SkillEntry {
  return { name, description, path: `/skills/${name}/SKILL.md` };
}

test("exact name returns only that skill, ignoring case and outer whitespace", () => {
  const exact = skill("react-performance");
  const other = skill("react-performance-guide", "React performance");
  assert.deepEqual(searchSkills([other, exact], " REACT-PERFORMANCE "), [exact]);
});

test("omitted and blank queries browse by name, default to five and leave the catalog intact", () => {
  const catalog = ["zulu", "echo", "delta", "charlie", "bravo", "alpha"].map(name => skill(name));
  const original = structuredClone(catalog);
  const names = searchSkills(catalog).map(entry => entry.name);
  assert.deepEqual(names, ["alpha", "bravo", "charlie", "delta", "echo"]);
  assert.deepEqual(searchSkills(catalog, "  ", 2), [skill("alpha"), skill("bravo")]);
  assert.deepEqual(catalog, original);
});

test("a phrase in the name outranks the same phrase in a description", () => {
  const name = skill("web-design-guide");
  const description = skill("audit", "Web design guide");
  assert.deepEqual(searchSkills([description, name], "WEB, design!"), [name, description]);
});

test("a continuous phrase outranks the same words separated in a description", () => {
  const split = skill("alpha", "Loading and speed");
  const phrase = skill("zulu", "Loading speed");
  assert.deepEqual(searchSkills([split, phrase], "loading speed"), [phrase, split]);
});

test("English word matches outrank related forms; unrelated results are excluded", () => {
  const exactWord = skill("zulu", "Migrate a database");
  const related = skill("alpha", "Plan schema migrations");
  const catalog = [related, skill("convert", "Convert PDF to Markdown"), exactWord];
  assert.deepEqual(searchSkills(catalog, "migrate"), [exactWord, related]);
});

test("break ties by name before limiting results, not by registration order", () => {
  const first = skill("alpha", "Render components");
  const last = skill("zulu", "Render components");
  const catalog = [last, first];
  assert.deepEqual(searchSkills(catalog, "render"), [first, last]);
  assert.deepEqual(searchSkills(catalog, "render", 1), [first]);
  assert.deepEqual(catalog, [last, first]);
});

test("distinct query words outweigh repeating one word across the name and description", () => {
  const narrow = skill("cache", "Cache");
  const broad = skill("inspector", "Cache and latency");
  const catalog = [narrow, broad];
  assert.deepEqual(searchSkills(catalog, "cache latency"), [broad, narrow]);
  assert.deepEqual(searchSkills(catalog, "cache cache latency"), [broad, narrow]);
});

test("a compound name can refine an otherwise matching query", () => {
  const changelog = skill("release-changelog");
  const plugin = skill("plugin-release");
  assert.deepEqual(searchSkills([plugin, changelog], "release changes"), [changelog, plugin]);
});

test("short Han keywords match inside continuous descriptions, below whole words", () => {
  const continuous = skill("alpha", "自动生成测试报告");
  const wholeWord = skill("zulu", "测试 和 报告");
  const catalog = [continuous, wholeWord];
  for (const query of ["测试", "报告"]) {
    assert.deepEqual(searchSkills(catalog, query), [wholeWord, continuous], query);
  }
  assert.deepEqual(searchSkills(catalog, "试报告"), [continuous]);
});

test("mixed queries combine Han substrings with English word forms", () => {
  const englishOnly = skill("alpha", "Exports artifacts");
  const mixed = skill("zulu", "Exports CI测试报告");
  assert.deepEqual(searchSkills([englishOnly, mixed], "export 报告"), [mixed, englishOnly]);
  assert.deepEqual(searchSkills([mixed], "报告"), [mixed]);
});

test("single Han characters and embedded English words do not recall a result", () => {
  const catalog = [skill("important-guide", "测 important；reimport 测；自动生成测试报告；𠮷")];
  for (const query of ["测", "𠮷", "试报表", "import", "测 import", "import 测"]) {
    assert.deepEqual(searchSkills(catalog, query), [], query);
  }
});

test("Han boundaries permit adjacent English words without matching their substrings", () => {
  const report = skill("report", "自动生成测试API报告");
  const name = skill("自动测import任务");
  const unrelated = skill("自动测importantly任务", "自动生成测试APIs报告和restAPI报告");
  const catalog = [report, name, unrelated];
  for (const query of ["测试API", "API报告"]) {
    assert.deepEqual(searchSkills(catalog, query), [report], query);
  }
  for (const query of ["测import", "import任"]) {
    assert.deepEqual(searchSkills(catalog, query), [name], query);
  }
});

test("non-English literals match without translation; nonmatches never fall back to browsing", () => {
  const localized = skill("report", "生成 测试报告");
  const catalog = [skill("frontend-design", "Design web pages"), localized];
  assert.deepEqual(searchSkills(catalog, "测试报告"), [localized]);
  for (const query of ["?!", "help me", "前端页面设计", "Spring Boot", "SKILL.md"]) {
    assert.deepEqual(searchSkills(catalog, query), [], query);
  }
});
