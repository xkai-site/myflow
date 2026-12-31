import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { visibilityChanges } from "../src/visibility-changes.ts";
import { globalVisibility, projectVisibility } from "../src/visibility-policy.ts";
import { write } from "./host.ts";

function hideBetaInChild(agent: string, cwd?: string) {
  const policy = new URL("../src/visibility-policy.ts", import.meta.url).href;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", `
    const [policy, agent, cwd] = process.argv.slice(1);
    const { globalVisibility, projectVisibility } = await import(policy);
    const list = cwd ? projectVisibility(agent, cwd) : globalVisibility(agent);
    list.save([{ name: "beta", hidden: true }]);
  `, "--", policy, agent, ...(cwd ? [cwd] : [])], { encoding: "utf8", timeout: 10_000 });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

function assertBusy(error: string, lock: string) {
  assert.match(error, /busy/i);
  assert.ok(error.includes(lock), error);
  assert.match(error, /retry.*all writers have exited/i);
}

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
  assert.deepEqual(readdirSync(join(agent, "config")), ["skill-visibility.json"]);
});

test("invalid discovery data cannot grant access or be overwritten while refreshing or saving", t => {
  const agent = mkdtempSync(join(tmpdir(), "skill-discovery-"));
  t.after(() => rmSync(agent, { recursive: true, force: true }));
  const file = join(agent, "config", "skill-visibility.json");
  const list = globalVisibility(agent);
  list.save([{ name: "demo", hidden: true }]);
  for (const discovery of [
    null, [], { demo: { baseline: "manual", state: "resident" } },
    { demo: { state: "on-demand" } }, { missing: { baseline: "manual", state: "on-demand" } },
    { demo: { state: "on-demand", baseline: "manual", notice: "invalid" } },
  ]) {
    const malformed = JSON.stringify({ denylist: ["demo"], discovery });
    write(file, malformed);
    assert.throws(() => list.refresh(), /invalid discovery/);
    assert.throws(() => list.save([{ name: "other", hidden: true }]), /invalid discovery/);
    assert.equal(list.preference("demo"), "hidden");
    assert.equal(readFileSync(file, "utf8"), malformed);
  }
});

test("a concurrent global hide fails without losing the winner and can be retried", t => {
  const agent = mkdtempSync(join(tmpdir(), "skill-global-race-"));
  t.after(() => rmSync(agent, { recursive: true, force: true }));
  const user = globalVisibility(agent);
  let contender: ReturnType<typeof hideBetaInChild> | undefined;
  user.save([{
    // applyEdits reads this getter after save has read its config.
    get name() {
      contender = hideBetaInChild(agent);
      return "alpha";
    },
    hidden: true,
  }]);

  assert.ok(contender);
  assert.equal(contender.status, 1, `concurrent beta save reported success; disk has ${[...globalVisibility(agent).denied]}`);
  const lock = join(agent, "config", "skill-visibility.json.lock");
  assertBusy(contender.stderr, lock);
  assert.deepEqual(globalVisibility(agent).denied, new Set(["alpha"]));
  assert.equal(existsSync(lock), false);

  const retry = hideBetaInChild(agent);
  assert.equal(retry.status, 0, retry.stderr);
  assert.deepEqual(globalVisibility(agent).denied, new Set(["alpha", "beta"]));
  assert.equal(existsSync(lock), false);
});

test("removing the last project entry excludes a concurrent add until retry", t => {
  const home = mkdtempSync(join(tmpdir(), "skill-project-race-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const agent = join(home, "agent");
  const project = projectVisibility(agent, home);
  project.save([{ name: "alpha", hidden: true }]);
  const dir = join(agent, "config", "skill-visibility");
  const [file] = readdirSync(dir);
  let contender: ReturnType<typeof hideBetaInChild> | undefined;
  project.save([{
    get name() {
      contender = hideBetaInChild(agent, home);
      return "alpha";
    },
    hidden: false,
  }]);

  assert.ok(contender);
  assert.equal(contender.status, 1, `concurrent beta save reported success; disk has ${[...projectVisibility(agent, home).denied]}`);
  assertBusy(contender.stderr, join(dir, `${file}.lock`));
  assert.deepEqual(readdirSync(dir), []);
  assert.deepEqual(project.denied, new Set());

  const retry = hideBetaInChild(agent, home);
  assert.equal(retry.status, 0, retry.stderr);
  assert.deepEqual(projectVisibility(agent, home).denied, new Set(["beta"]));
  assert.deepEqual(readdirSync(dir), [file]);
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

test("a busy project leaves only that scope pending and can be retried after lock recovery", t => {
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

  projectVisibility(agent, home).save([{ name: "prior", hidden: true }]);
  const [file] = readdirSync(dir);
  const lock = join(dir, `${file}.lock`);
  const denied = project.denied;
  mkdirSync(lock); // 遗留的空锁目录；没有进行中的写入。
  assert.throws(() => changes.save(), (error: unknown) => {
    assert.ok(error instanceof Error);
    assertBusy(error.message, lock);
    return true;
  });
  assert.deepEqual(user.denied, new Set(["alpha", "beta"]));
  assert.strictEqual(project.denied, denied);
  assert.deepEqual(project.denied, new Set());
  assert.deepEqual(projectVisibility(agent, home).denied, new Set(["prior"]));
  assert.deepEqual(readdirSync(lock), []);
  assert.deepEqual(changes.entries.filter(change => change.pending).map(change => change.name), ["gamma"]);
  rmdirSync(lock);
  changes.save();
  assert.equal(globalSave.mock.callCount(), 1);
  assert.deepEqual(project.denied, new Set(["prior", "gamma"]));
  assert.ok(changes.entries.every(change => !change.pending));
  assert.deepEqual(readdirSync(dir), [file]);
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
