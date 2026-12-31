import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { CatalogSkill } from "../src/skills.ts";
import { visibilityApi } from "../src/visibility-api.ts";
import { visibilityCommand } from "../src/visibility-cli.ts";
import { globalVisibility, projectVisibility } from "../src/visibility-policy.ts";

function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "skill-cli-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const agent = join(home, "agent");
  const global = globalVisibility(agent);
  const project = projectVisibility(agent, home);
  const skill = (name: string, scope: CatalogSkill["scope"], disableModelInvocation: boolean | undefined) => ({
    name, scope, disableModelInvocation, path: join(home, name, "SKILL.md"), description: `About ${name}`,
  });
  const api = visibilityApi([
    skill("alpha", "user", false), skill("beta", "project", false), skill("manual", "user", true),
    skill("unknown", "user", undefined), skill("temp", "temporary", false),
  ], global, project);
  return { agent, home, global, project, api };
}

test("list filters exact names, omits paths and only includes descriptions on request", t => {
  const { agent, api } = setup(t);
  assert.deepEqual(visibilityCommand("list alpha alpha Beta missing", api), [
    { name: "alpha", scope: "global", visibility: "visible", denied: false, editable: true },
  ]);
  assert.deepEqual(visibilityCommand("list --descriptions temp manual", api), [
    { name: "manual", scope: "global", visibility: "manual-only", denied: false, editable: false, description: "About manual" },
    { name: "temp", scope: "temporary", visibility: "visible", denied: false, editable: false, description: "About temp" },
  ]);
  assert.equal(existsSync(agent), false);
});

test("list filters match the two editable columns and the read-only page", t => {
  const { global, project, api } = setup(t);
  global.save([{ name: "manual", hidden: true }]);
  project.save([{ name: "beta", hidden: true }, { name: "gone", hidden: true }]);
  assert.deepEqual(visibilityCommand("list --visible", api), api.list(["alpha"]));
  assert.deepEqual(visibilityCommand("list --hidden", api), [
    { name: "beta", scope: "project", visibility: "hidden", denied: true, editable: true },
  ]);
  assert.deepEqual(visibilityCommand("list --read-only", api), api.list(["manual", "gone", "temp", "unknown"]));
  assert.deepEqual(visibilityCommand("list --read-only alpha manual --descriptions", api), [
    { name: "manual", scope: "global", visibility: "manual-only", denied: true, editable: false, description: "About manual" },
  ]);
  assert.equal(api.list(["unknown"])[0].visibility, "unknown");
  assert.equal(api.list().length, 6);
  assert.throws(() => visibilityCommand("list --visible --hidden", api), /only one/);
});

test("invalid arguments and rejected batches leave no draft or file behind", t => {
  const { agent, api } = setup(t);
  for (const input of ["", "toggle alpha", "list --hide", "apply", "apply alpha", "apply --hide --restore beta",
    "apply --hide alpha --restore", "apply --hide alpha --typo beta"]) {
    assert.throws(() => visibilityCommand(input, api));
  }
  const result = api.apply(["alpha", "beta", "manual", "unknown", "temp", "missing"], ["beta"]);
  assert.deepEqual(result.rejected, [
    { name: "beta", reason: "conflicting actions" }, { name: "manual", reason: "read-only" },
    { name: "unknown", reason: "read-only" }, { name: "temp", reason: "read-only" },
    { name: "missing", reason: "unknown skill" },
  ]);
  assert.ok(api.list().every(skill => !skill.denied));
  assert.equal(existsSync(agent), false);
  assert.deepEqual(api.apply(["beta", "beta"], []).hidden, [{ name: "beta", scope: "project" }]);
  assert.deepEqual(api.apply(["beta"], []).unchanged, [{ name: "beta", scope: "project" }]);
  assert.deepEqual(api.apply([], ["beta"]).restored, [{ name: "beta", scope: "project" }]);
});

test("restore can clear manual and unloaded entries, but never guesses between scopes", t => {
  const { global, project, api } = setup(t);
  global.save([{ name: "manual", hidden: true }, { name: "other", hidden: true }]);
  project.save([{ name: "alpha", hidden: true }, { name: "gone", hidden: true }]);
  assert.deepEqual(api.list(["other", "gone"]), [
    { name: "gone", scope: "project", visibility: "unloaded", denied: true, editable: false, unloaded: true },
  ]);
  assert.deepEqual(api.apply([], ["alpha"]).rejected, [{ name: "alpha", reason: "ambiguous scope" }]);
  assert.deepEqual(api.apply([], ["manual", "gone"]).restored, [
    { name: "manual", scope: "global" }, { name: "gone", scope: "project" },
  ]);
  assert.deepEqual(project.denied, new Set(["alpha"]));
  assert.deepEqual(global.denied, new Set(["other"]));
});

test("native Manual can be granted retrieval but never Resident; temporary and unknown stay read-only", t => {
  const { api, agent } = setup(t);
  const [, , manual, unknown, temp] = api.rows();
  assert.throws(() => api.select(manual, "resident", true), /cannot be Resident/);
  for (const skill of [unknown, temp]) {
    for (const state of ["on-demand", "resident", "manual", "default"] as const) {
      assert.throws(() => api.select(skill, state, true), /Read-only/);
    }
  }
  assert.equal(api.policy(unknown).effective, undefined);
  assert.equal(api.policy(temp).effective, "resident");
  assert.equal(existsSync(agent), false);
  api.select(manual, "on-demand", true);
  assert.equal(api.policy(manual).effective, "on-demand");
  assert.equal(api.list(["manual"])[0].visibility, "manual-only");
  assert.deepEqual(api.apply([], ["manual"]).rejected, [{ name: "manual", reason: "use /skill-manager" }]);
  api.select(manual, "manual", true);
  assert.equal(api.policy(manual).preference, undefined);
  assert.equal(api.policy(manual).effective, "manual");
});

test("legacy records in both scopes follow upstream without granting retrieval; new preferences are isolated", t => {
  const { agent, home, global, project, api } = setup(t);
  const [alpha, beta] = api.rows();
  global.save([{ name: "alpha", hidden: true }]);
  project.save([{ name: "beta", hidden: true }]);
  for (const row of [alpha, beta]) {
    assert.equal(api.policy(row).effective, "on-demand");
    const manual = { ...row, disableModelInvocation: true };
    assert.equal(api.policy(manual).effective, "manual");
    assert.equal(api.policy(manual).conflict, false);
    assert.equal(api.policy(row).effective, "on-demand");
  }
  api.select(alpha, "manual", true);
  api.select({ ...beta, disableModelInvocation: true }, "on-demand", true);
  const other = join(home, "other");
  mkdirSync(other);
  const second = visibilityApi([], globalVisibility(agent), projectVisibility(agent, other));
  assert.equal(second.policy(alpha).effective, "manual");
  assert.equal(second.policy({ ...alpha, scope: "project" }).effective, "resident");
  assert.equal(second.policy({ ...beta, disableModelInvocation: true }).effective, "manual");
  assert.equal(api.policy({ ...beta, disableModelInvocation: true }).effective, "on-demand");
  assert.equal(api.apply([], ["alpha"]).rejected.length, 1);
  assert.equal(api.policy(alpha).effective, "manual");
});

test("a stale decision cannot overwrite another session; an independent project draft still saves", t => {
  const { agent, global, project, api } = setup(t);
  const [alpha, beta] = api.rows();
  api.select(alpha, "on-demand", true);
  const file = join(agent, "config", "skill-visibility.json");
  const newer = visibilityApi([], globalVisibility(agent), project);
  api.select(alpha, "default", false);
  api.select(beta, "manual", false);
  newer.select(alpha, "manual", true);
  const saved = readFileSync(file, "utf8");
  assert.throws(() => api.changes.save(), /another session/);
  assert.equal(readFileSync(file, "utf8"), saved);
  assert.deepEqual(api.changes.entries.map(({ name, pending }) => [name, pending]), [["alpha", true], ["beta", false]]);
  assert.equal(visibilityApi([], global, project).policy(beta).effective, "manual");
});

test("a partial write reports the saved scope and returns only pending edits as failures", t => {
  const { api, project } = setup(t);
  t.mock.method(project, "save", () => { throw new Error("cannot save project"); });
  assert.deepEqual(api.apply(["alpha", "beta"], []), {
    hidden: [{ name: "alpha", scope: "global" }], restored: [], unchanged: [],
    rejected: [{ name: "beta", reason: "Error: cannot save project" }],
  });
});
