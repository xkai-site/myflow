import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test, { type TestContext } from "node:test";
import { addManagerBin, managerCommand } from "../src/manager-cli.ts";
import { createManager } from "../src/manager.ts";
import { globalPreferences, projectPreferences } from "../src/preferences.ts";
import type { CatalogSkill } from "../src/skills.ts";
import { packageRoot, write } from "./host.ts";

function setup(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "skill-cli-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const agent = join(cwd, "agent");
  const file = join(agent, "config", "skill-visibility.json");
  const skill = (name: string, scope: CatalogSkill["scope"], disableModelInvocation?: boolean): CatalogSkill => ({
    name, scope, disableModelInvocation, path: join(cwd, name, "SKILL.md"), description: `About ${name}`,
  });
  const catalog = [
    skill("beta", "project", false), skill("alpha", "user", false), skill("native", "user", true),
    skill("temp", "temporary", false), skill("unknown", "user"),
  ];
  const open = () => createManager(catalog, globalPreferences(agent), projectPreferences(agent, cwd));
  function run(input: string, status = 0) {
    const result = managerCommand(input, open);
    assert.equal(result.status, status, `${input}: ${result.output}`);
    return JSON.parse(result.output);
  }
  return { agent, cwd, file, catalog, run, open };
}

const alpha = { name: "alpha", scope: "global" };
const beta = { name: "beta", scope: "project" };
const native = { name: "native", scope: "global" };
const empty = { applied: [], unchanged: [], rejected: [] };

test("manager PATH cleanup preserves existing entries and other extensions' changes", t => {
  const original = process.env.PATH!;
  t.after(() => { process.env.PATH = original; });
  const bin = join(packageRoot, "bin");
  process.env.PATH = ["first", bin, "last"].join(delimiter);
  assert.equal(addManagerBin(), undefined);
  assert.equal(process.env.PATH, ["first", bin, "last"].join(delimiter));
  process.env.PATH = "first";
  const remove = addManagerBin();
  assert.ok(remove);
  assert.equal(process.env.PATH, ["first", bin].join(delimiter));
  process.env.PATH += `${delimiter}last`;
  remove();
  assert.equal(process.env.PATH, ["first", "last"].join(delimiter));
});

test("CLI help and syntax errors never open a manager or run a prefix of a command", () => {
  const open = () => assert.fail("unexpected manager creation");
  for (const option of ["help", "--help", "-h"]) {
    const { status, output } = managerCommand(option, open);
    assert.equal(status, 0);
    assert.match(output, /skill-manager list .*--manual-only.*--conflicts/);
    assert.match(output, /skill-manager apply .*--manual-only NAME.*--default/);
    assert.match(output, /skill-manager accept .*--all/);
    assert.match(output, /manual-only\s+no\s+no\s+yes/);
    assert.match(output, /on-demand\s+no\s+yes\s+yes/);
    assert.match(output, /resident\s+yes\s+yes\s+yes/);
    assert.match(output, /Exit 0:[\s\S]*Exit 1:[\s\S]*Exit 2:/);
  }
  for (const input of ["", "remove alpha", "list --resident --manual-only", "list --hidden", "list --default", "apply",
    "list --manual", "apply --manual alpha", "apply alpha", "apply --manual-only alpha\u00a0beta", "apply --manual-only",
    "apply --manual-only --default alpha", "apply --manual-only alpha --hide beta", "apply --resident alpha --manual-only alpha",
    "accept", "accept --all alpha", "accept --manual-only", "accept --all --all"]) {
    const { status, output } = managerCommand(input, open);
    assert.equal(status, 2, input);
    assert.ok(JSON.parse(output).error, input);
  }
});

test("CLI help JSON examples match real conflict and write results", t => {
  const { run, open, catalog } = setup(t);
  const { output } = managerCommand("--help", open);
  const exampleList = output.match(/^\s*(\[\{.*\}\])$/m)?.[1];
  const exampleUpdate = output.match(/(\{"applied":.*\})$/m)?.[1];
  assert.ok(exampleList && exampleUpdate);
  assert.deepEqual(run("apply --on-demand alpha"), JSON.parse(exampleUpdate));
  catalog.find(row => row.name === "alpha")!.disableModelInvocation = true;
  assert.deepEqual(run("list --conflicts"), JSON.parse(exampleList));
});

test("CLI list uses effective states, exact names, optional descriptions and no internal paths or notices", t => {
  const { agent, file, run } = setup(t);
  assert.deepEqual(run("list beta alpha missing alpha"), [alpha, beta].map(target => ({
    ...target, upstream: "resident", effective: "resident", preference: null, baseline: null,
    conflict: false, editable: true, unloaded: false,
  })));
  assert.deepEqual(run("list --manual-only --descriptions"), [{
    ...native, upstream: "manual-only", effective: "manual-only", preference: null, baseline: null,
    conflict: false, editable: true, unloaded: false, description: "About native",
  }]);
  assert.deepEqual(run("list alpha --on-demand"), []);
  assert.deepEqual(run("list --resident"), run("list alpha beta"));
  assert.deepEqual(run("list --conflicts"), []);
  assert.equal(existsSync(agent), false);
  write(file, JSON.stringify({ denylist: ["alpha", "native"], discovery: {
    native: { baseline: "resident", state: "on-demand", notice: "private-id" },
  } }));
  const before = readFileSync(file, "utf8");
  assert.deepEqual(run("list --conflicts"), [{
    ...native, upstream: "manual-only", effective: "manual-only", preference: "on-demand", baseline: "resident",
    conflict: true, editable: true, unloaded: false,
  }]);
  assert.deepEqual(run("list --manual-only"), run("list --conflicts"));
  assert.equal(run("list --on-demand")[0].preference, "hidden");
  assert.equal(readFileSync(file, "utf8"), before);
});

test("CLI refuses ambiguous, read-only, missing and illegal targets without writing other edits", t => {
  const { agent, cwd, run, file } = setup(t);
  const preference = { baseline: "resident", state: "manual" } as const;
  projectPreferences(agent, cwd).save(["alpha", "gone"].map(name => ({ name, expected: undefined, preference })));
  const readOnly = run("list --read-only --descriptions");
  assert.deepEqual(readOnly.map((row: { name: string }) => row.name), ["alpha", "gone", "temp", "unknown"]);
  assert.deepEqual(readOnly[1], {
    name: "gone", scope: "project", upstream: null, effective: null, preference: "manual-only", baseline: "resident",
    conflict: false, editable: false, unloaded: true, description: null,
  });
  assert.equal(readOnly[2].effective, "resident");
  assert.equal(readOnly[3].effective, null);
  const before = projectPreferences(agent, cwd).entries;
  assert.deepEqual(run("apply --manual-only beta alpha gone temp unknown missing --resident native", 1), {
    ...empty, rejected: [
      { name: "alpha", reason: "Ambiguous scope" }, { name: "gone", reason: "Read-only skill" },
      { name: "temp", reason: "Read-only skill" }, { name: "unknown", reason: "Read-only skill" },
      { name: "missing", reason: "Unknown skill" }, { name: "native", reason: "Skills marked Manual Only upstream cannot be Resident" },
    ],
  });
  assert.equal(existsSync(file), false);
  assert.deepEqual(projectPreferences(agent, cwd).entries, before);
});

test("CLI uses manual-only for discovery states but preserves manual in stored preferences", t => {
  const { run, file } = setup(t);
  run("apply --manual-only alpha --on-demand native");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).discovery, {
    alpha: { baseline: "resident", state: "manual" },
    native: { baseline: "manual", state: "on-demand" },
  });
  assert.deepEqual(run("list alpha native"), [
    { ...alpha, upstream: "resident", effective: "manual-only", preference: "manual-only", baseline: "resident",
      conflict: false, editable: true, unloaded: false },
    { ...native, upstream: "manual-only", effective: "on-demand", preference: "on-demand", baseline: "manual-only",
      conflict: false, editable: true, unloaded: false },
  ]);
  assert.deepEqual(run("list --manual-only"), run("list alpha"));
});

test("CLI apply deduplicates, clears exceptions and grants only explicit On Demand for native Manual Only", t => {
  const { run, open } = setup(t);
  assert.deepEqual(run("apply --on-demand native alpha alpha --manual-only beta"), { ...empty, applied: [native, alpha, beta] });
  assert.deepEqual(run("apply --on-demand native alpha --manual-only beta"), { ...empty, unchanged: [native, alpha, beta] });
  const manager = open();
  assert.deepEqual(manager.rows.slice(0, 3).map(row => manager.policy(row).effective), ["manual", "on-demand", "on-demand"]);
  assert.deepEqual(run("apply --resident alpha --default beta --manual-only native"), { ...empty, applied: [alpha, beta, native] });
  assert.deepEqual(run("apply --default alpha beta native"), { ...empty, unchanged: [alpha, beta, native] });
  assert.deepEqual(run("list --resident alpha beta"), run("list alpha beta"));
});

test("CLI accepts unresolved names only; bulk acceptance skips individual grants and follows future defaults", t => {
  const { catalog, run, file } = setup(t);
  run("apply --on-demand alpha beta");
  for (const row of catalog.slice(0, 2)) row.disableModelInvocation = true;
  const before = readFileSync(file, "utf8");
  assert.deepEqual(run("accept alpha native", 1), { ...empty, rejected: [{ name: "native", reason: "No pending conflict" }] });
  assert.equal(readFileSync(file, "utf8"), before);
  assert.deepEqual(run("accept alpha alpha"), { ...empty, applied: [alpha] });
  assert.deepEqual(run("apply --on-demand beta"), { ...empty, applied: [beta] });
  assert.deepEqual(run("accept --all"), empty);
  for (const row of catalog.slice(0, 2)) row.disableModelInvocation = false;
  assert.equal(run("list alpha")[0].effective, "resident");
  assert.equal(run("list beta")[0].effective, "on-demand");
});

test("CLI reports actual partial saves, safe retry and unreadable configuration", t => {
  const { run, file, agent } = setup(t);
  mkdirSync(`${file}.lock`, { recursive: true });
  const failed = run("apply --manual-only alpha beta", 1);
  assert.deepEqual(failed.applied, [beta]);
  assert.equal(failed.rejected.length, 1);
  assert.equal(failed.rejected[0].name, "alpha");
  assert.match(failed.rejected[0].reason, /busy/);
  assert.equal(existsSync(file), false);
  rmSync(`${file}.lock`, { recursive: true });
  assert.deepEqual(run("apply --manual-only alpha beta"), { ...empty, applied: [alpha], unchanged: [beta] });
  write(file, "{");
  assert.match(run("apply --default beta", 1).error, /Cannot read/);
  assert.equal(readFileSync(file, "utf8"), "{");
  rmSync(file);
  assert.equal(globalPreferences(agent).entries.size, 0);
  assert.equal(run("list beta")[0].effective, "manual-only");
});
