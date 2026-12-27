import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { visibilityChanges } from "../src/visibility-changes.ts";
import { globalVisibility, projectVisibility } from "../src/visibility-policy.ts";
import { write } from "./host.ts";

test("user skills share the global file without creating per-project files", t => {
  const agent = mkdtempSync(join(tmpdir(), "skill-visibility-"));
  t.after(() => rmSync(agent, { recursive: true, force: true }));
  const first = globalVisibility(agent);
  const second = globalVisibility(agent);
  assert.deepEqual(readdirSync(agent), []);
  first.save([{ name: "alpha", hidden: true }]);
  second.save([{ name: "beta", hidden: true }]);
  first.refresh();
  assert.deepEqual(first.denied, new Set(["alpha", "beta"]));
  second.save([{ name: "alpha", hidden: false }]);
  assert.deepEqual(globalVisibility(agent).denied, new Set(["beta"]));
  assert.deepEqual(readdirSync(join(agent, "config")), ["skill-visibility.json"]);
  const file = join(agent, "config", "skill-visibility.json");
  write(file, "{");
  assert.throws(() => second.save([{ name: "beta", hidden: false }]), /Cannot read/);
  assert.deepEqual(second.denied, new Set(["beta"]));
  assert.equal(readFileSync(file, "utf8"), "{");
});

test("project lists follow worktrees, not nested directories or .gitignore", t => {
  const home = mkdtempSync(join(tmpdir(), "skill-visibility-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const agent = join(home, "agent");
  const repo = join(home, "repo");
  const subdir = join(repo, "src");
  const other = join(home, "other");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(subdir);
  write(join(repo, ".gitignore"), "!.pi/**\n");
  write(join(other, ".git"), "gitdir: ../repo/.git/worktrees/other\n");
  const open = (cwd: string) => projectVisibility(agent, cwd);
  const project = open(subdir);
  assert.equal(existsSync(agent), false);
  project.save([{ name: "alpha", hidden: true }]);
  assert.deepEqual(open(repo).denied, new Set(["alpha"]));
  assert.deepEqual(open(other).denied, new Set());
  assert.deepEqual(globalVisibility(agent).denied, new Set());
  assert.deepEqual(readdirSync(repo).sort(), [".git", ".gitignore", "src"]);
  assert.equal(readFileSync(join(repo, ".gitignore"), "utf8"), "!.pi/**\n");
  assert.deepEqual(readdirSync(subdir), []);

  // 另一个会话先保存后，当前会话的改动只更新目标名称。
  open(repo).save([{ name: "beta", hidden: true }]);
  project.save([{ name: "alpha", hidden: false }]);
  assert.deepEqual(open(subdir).denied, new Set(["beta"]));
  const lists = join(agent, "config", "skill-visibility");
  const file = join(lists, readdirSync(lists)[0]);
  write(file, JSON.stringify({ hidden: { "user:alpha": true, "user:gamma": false, "project:beta": true } }));
  assert.deepEqual(open(repo).denied, new Set(["beta"]));
  assert.deepEqual(globalVisibility(agent).denied, new Set());
  project.save([{ name: "beta", hidden: false }]);
  assert.equal(existsSync(file), false);
  assert.deepEqual(readdirSync(other), [".git"]);
});

test("review tracks net changes and keeps unsaved reversals of saved changes", t => {
  const home = mkdtempSync(join(tmpdir(), "skill-visibility-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const agent = join(home, "agent");
  const user = globalVisibility(agent);
  const project = projectVisibility(agent, home);
  const changes = visibilityChanges(user, project);
  changes.move("user", "demo", true, false);
  changes.move("user", "demo", false, false);
  changes.save();
  assert.equal(changes.entries.length, 0);
  assert.equal(existsSync(agent), false);

  changes.move("user", "demo", true, true);
  changes.move("user", "demo", false, false);
  changes.move("project", "demo", true, false);
  assert.equal(changes.entries.length, 2);
  assert.ok(changes.entries.every(change => change.pending));
  assert.equal(changes.denied("user", "demo"), false);
  assert.deepEqual(user.denied, new Set(["demo"]));
  changes.save();
  assert.deepEqual(user.denied, new Set());
  assert.deepEqual(project.denied, new Set(["demo"]));
  assert.equal(changes.entries.length, 1);
  assert.equal(changes.entries[0].pending, false);
});

test("a failed batch leaves only unsaved scopes pending and retries do not rewrite saved scopes", t => {
  const home = mkdtempSync(join(tmpdir(), "skill-visibility-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const agent = join(home, "agent");
  const user = globalVisibility(agent);
  const project = projectVisibility(agent, home);
  const changes = visibilityChanges(user, project);
  const globalSave = t.mock.method(user, "save");
  changes.move("user", "alpha", true, false);
  changes.move("user", "beta", true, false);
  changes.move("project", "gamma", true, false);
  const dir = join(agent, "config", "skill-visibility");
  write(dir, "not a directory");
  assert.throws(() => changes.save());
  assert.deepEqual(user.denied, new Set(["alpha", "beta"]));
  assert.deepEqual(project.denied, new Set());
  assert.deepEqual(changes.entries.filter(change => change.pending).map(change => change.name), ["gamma"]);
  rmSync(dir);
  changes.save();
  assert.equal(globalSave.mock.callCount(), 1);
  assert.deepEqual(project.denied, new Set(["gamma"]));
  assert.ok(changes.entries.every(change => !change.pending));
});

test("without a Git worktree each Pi working directory has its own policy", t => {
  const home = mkdtempSync(join(tmpdir(), "skill-visibility-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const child = join(home, "nested");
  mkdirSync(child);
  const open = (cwd: string) => projectVisibility(join(home, "agent"), cwd);
  open(home).save([{ name: "demo", hidden: true }]);
  assert.deepEqual(open(child).denied, new Set());
  assert.deepEqual(open(home).denied, new Set(["demo"]));
});
