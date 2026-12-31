import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createManager } from "../src/manager.ts";
import { globalPreferences, projectPreferences } from "../src/preferences.ts";
import type { CatalogSkill } from "../src/skills.ts";
import { write } from "./host.ts";

function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "skill-manager-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const agent = join(home, "agent");
  const skill = (name: string, scope: CatalogSkill["scope"], disableModelInvocation: boolean | undefined): CatalogSkill => ({
    name, scope, disableModelInvocation, path: join(home, name, "SKILL.md"), description: `About ${name}`,
  });
  const catalog = [
    skill("alpha", "user", false), skill("beta", "project", false), skill("manual", "user", true),
    skill("unknown", "user", undefined), skill("temp", "temporary", false),
  ];
  const open = (cwd = home) => createManager(catalog, globalPreferences(agent), projectPreferences(agent, cwd));
  const file = join(agent, "config", "skill-visibility.json");
  return { agent, home, open, file, catalog };
}

test("skills marked Manual Only upstream can be granted retrieval but never Resident; temporary and unknown stay read-only", t => {
  const { agent, open } = setup(t);
  const manager = open();
  const [, , manual, unknown, temp] = manager.rows;
  assert.throws(() => manager.select(manual, "resident", true), /cannot be Resident/);
  for (const skill of [unknown, temp]) {
    for (const state of ["on-demand", "resident", "manual", "default"] as const) {
      assert.throws(() => manager.select(skill, state, true), /Read-only/);
    }
  }
  assert.equal(manager.policy(unknown).effective, undefined);
  assert.equal(manager.policy(temp).effective, "resident");
  assert.equal(existsSync(agent), false);
  manager.select(manual, "on-demand", true);
  assert.equal(open().policy(manual).effective, "on-demand");
  assert.throws(() => manager.select(manual, "resident", true), /cannot be Resident/);
  manager.select(manual, "manual", true);
  assert.equal(open().policy(manual).preference, undefined);
  assert.equal(manager.policy(manual).effective, "manual");
});

test("legacy records in both scopes follow upstream without granting retrieval; new preferences are isolated", t => {
  const { home, agent, open, file } = setup(t);
  const original = JSON.stringify({ denylist: ["alpha", "gone"], extra: true });
  write(file, original);
  const root = projectPreferences(agent, home).root;
  const id = createHash("sha256").update(root).digest("hex");
  const project = join(agent, "config", "skill-visibility", `${id}.json`);
  const legacy = JSON.stringify({ hidden: { "project:beta": true, "project:alpha": true } });
  write(project, legacy);
  const manager = open();
  const [alpha, beta, , , , unloaded] = manager.rows;
  assert.equal(manager.rows.length, 6);
  assert.equal(unloaded.name, "alpha");
  assert.equal(unloaded.unloaded, true);
  assert.throws(() => manager.select(unloaded, "default", true), /Read-only/);
  for (const row of [alpha, beta]) {
    const manual = { ...row, disableModelInvocation: true };
    assert.equal(manager.policy(row).effective, "on-demand");
    assert.equal(manager.policy(manual).effective, "manual");
    assert.equal(manager.policy(manual).conflict, false);
    assert.equal(manager.policy(row).effective, "on-demand");
  }
  assert.equal(readFileSync(file, "utf8"), original);
  assert.equal(readFileSync(project, "utf8"), legacy);
  manager.select(alpha, "manual", true);
  manager.select({ ...beta, disableModelInvocation: true }, "on-demand", true);
  const other = join(home, "other");
  mkdirSync(other);
  const second = open(other);
  assert.equal(second.policy(alpha).effective, "manual");
  assert.equal(second.policy({ ...alpha, scope: "project" }).effective, "resident");
  assert.equal(second.policy({ ...beta, disableModelInvocation: true }).effective, "manual");
  assert.equal(open().policy({ ...beta, disableModelInvocation: true }).effective, "on-demand");
  assert.equal(open().policy(unloaded).preference, "hidden");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
    denylist: ["alpha", "gone"], extra: true, discovery: { alpha: { baseline: "resident", state: "manual" } },
  });
});

test("a stale decision cannot overwrite another session; an independent project draft still saves", t => {
  const { open, file } = setup(t);
  const manager = open();
  const [alpha, beta] = manager.rows;
  manager.select(alpha, "on-demand", true);
  manager.select(alpha, "default", false);
  manager.select(beta, "manual", false);
  open().select(alpha, "manual", true);
  const saved = readFileSync(file, "utf8");
  assert.throws(() => manager.save(), /another session/);
  assert.equal(readFileSync(file, "utf8"), saved);
  assert.deepEqual(manager.changes.map(({ name, pending }) => [name, pending]), [["alpha", true], ["beta", false]]);
  assert.equal(open().policy(beta).effective, "manual");
});

test("Accept All retries failed scopes only, including when an accepted skill is subsequently customized", t => {
  const { agent, home, open, file, catalog } = setup(t);
  const [alpha, beta] = catalog;
  const setupManager = open();
  setupManager.select(alpha, "on-demand", true);
  setupManager.select(beta, "on-demand", true);
  alpha.disableModelInvocation = true;
  beta.disableModelInvocation = true;
  const manager = open();
  assert.deepEqual(manager.conflicts(), [alpha, beta]);
  mkdirSync(`${file}.lock`);
  assert.throws(() => manager.acceptAll(true), /busy/);
  assert.deepEqual(manager.conflicts(), [alpha]);
  assert.equal(manager.policy(beta).moved, true);
  assert.ok(!projectPreferences(agent, home).entries.has("beta"));
  manager.select(beta, "on-demand", true);
  assert.equal(manager.policy(beta).moved, false);
  rmSync(`${file}.lock`, { recursive: true });
  manager.acceptAll(true);
  assert.deepEqual(manager.conflicts(), []);
  assert.deepEqual(open().policy(beta).preference, { baseline: "manual", state: "on-demand" });
  assert.equal(open().policy(alpha).preference, undefined);
});

test("saving another item must not silently adopt a concurrent decision as the new Accept All baseline", t => {
  const { open, catalog } = setup(t);
  const [alpha, , manual] = catalog;
  open().select(alpha, "on-demand", true);
  alpha.disableModelInvocation = true;
  const manager = open();
  open().select(alpha, "on-demand", true);
  manager.select(manual, "on-demand", true);
  assert.deepEqual(manager.conflicts(), [alpha]);
  assert.throws(() => manager.acceptAll(true), /another session/);
  assert.deepEqual(open().policy(alpha).preference, { baseline: "manual", state: "on-demand" });
});

test("review tracks net changes and keeps unsaved reversals of saved changes", t => {
  const { open, agent } = setup(t);
  const manager = open();
  const [alpha, beta] = manager.rows;
  manager.select(alpha, "on-demand", false);
  manager.select(alpha, "resident", false);
  manager.save();
  assert.equal(manager.changes.length, 0);
  assert.equal(existsSync(agent), false);

  manager.select(alpha, "manual", true);
  manager.select(alpha, "default", false);
  manager.select(beta, "on-demand", false);
  assert.equal(manager.changes.length, 2);
  assert.ok(manager.changes.every(change => change.pending));
  assert.equal(manager.policy(alpha).effective, "resident");
  assert.equal(open().policy(alpha).effective, "manual");
  manager.save();
  assert.equal(open().policy(alpha).preference, undefined);
  assert.equal(open().policy(beta).effective, "on-demand");
  assert.equal(manager.changes.length, 1);
  assert.equal(manager.changes[0].pending, false);
});
