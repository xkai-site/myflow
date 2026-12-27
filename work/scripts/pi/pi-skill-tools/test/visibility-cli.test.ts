import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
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
  return { agent, global, project, api };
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

test("a partial write reports the saved scope and returns only pending edits as failures", t => {
  const { api, project } = setup(t);
  t.mock.method(project, "save", () => { throw new Error("cannot save project"); });
  assert.deepEqual(api.apply(["alpha", "beta"], []), {
    hidden: [{ name: "alpha", scope: "global" }], restored: [], unchanged: [],
    rejected: [{ name: "beta", reason: "Error: cannot save project" }],
  });
});
