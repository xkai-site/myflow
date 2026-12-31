import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createManager } from "../src/manager.ts";
import { globalPreferences, preferenceReader, projectPreferences, type PreferenceFile } from "../src/preferences.ts";
import { write } from "./host.ts";

const onDemand = { baseline: "resident", state: "on-demand" } as const;
const add = (name: string) => ({ name, expected: undefined, preference: onDemand });
const remove = (name: string) => ({ name, expected: onDemand, preference: undefined });
const names = (file: PreferenceFile) => [...file.entries.keys()].sort();

function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "skill-discovery-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const agent = join(home, "agent");
  const file = join(agent, "config", "skill-visibility.json");
  const dir = join(agent, "config", "skill-visibility");
  return { home, agent, file, dir };
}

function addBetaInChild(agent: string, cwd?: string) {
  const policy = new URL("../src/preferences.ts", import.meta.url).href;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", `
    const [policy, agent, cwd] = process.argv.slice(1);
    const { globalPreferences, projectPreferences } = await import(policy);
    const file = cwd ? projectPreferences(agent, cwd) : globalPreferences(agent);
    file.save([{ name: "beta", expected: undefined, preference: { baseline: "resident", state: "manual" } }]);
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
  const { agent, file } = setup(t);
  const first = globalPreferences(agent);
  const second = globalPreferences(agent);
  assert.equal(existsSync(agent), false);
  first.save([add("alpha")]);
  second.save([add("beta")]);
  first.refresh();
  assert.deepEqual(names(first), ["alpha", "beta"]);
  second.save([remove("alpha")]);
  assert.deepEqual(names(globalPreferences(agent)), ["beta"]);
  assert.deepEqual(readdirSync(join(agent, "config")), ["skill-visibility.json"]);
  write(file, "{");
  assert.throws(() => second.save([remove("beta")]), /Cannot read/);
  assert.deepEqual(names(second), ["beta"]);
  assert.equal(readFileSync(file, "utf8"), "{");
  assert.deepEqual(readdirSync(join(agent, "config")), ["skill-visibility.json"]);
});

test("invalid discovery data cannot grant access or be overwritten while refreshing or saving", t => {
  const { agent, file } = setup(t);
  write(file, JSON.stringify({ denylist: ["demo"] }));
  const list = globalPreferences(agent);
  for (const discovery of [
    null, [], { demo: { baseline: "manual", state: "resident" } },
    { demo: { state: "on-demand" } }, { missing: { baseline: "manual", state: "on-demand" } },
    { demo: { state: "on-demand", baseline: "manual", notice: "invalid" } },
  ]) {
    const malformed = JSON.stringify({ denylist: ["demo"], discovery });
    write(file, malformed);
    assert.throws(() => list.refresh(), /invalid discovery/);
    assert.throws(() => list.save([add("other")]), /invalid discovery/);
    assert.equal(list.entries.get("demo"), "hidden");
    assert.equal(readFileSync(file, "utf8"), malformed);
  }
});

for (const scope of ["global", "project"] as const) {
  const action = scope === "project" ? "deleting the last project entry" : "saving global preferences";
  test(`${action} excludes a concurrent save until retry`, t => {
    const { agent, home, dir, file } = setup(t);
    const cwd = scope === "project" ? home : undefined;
    const open = () => cwd ? projectPreferences(agent, cwd) : globalPreferences(agent);
    const list = open();
    if (cwd) list.save([add("alpha")]);
    const path = cwd ? join(dir, readdirSync(dir)[0]) : file;
    let contender: ReturnType<typeof addBetaInChild> | undefined;
    list.save([{
      ...(cwd ? remove("alpha") : add("alpha")),
      // 在读入当前版本后启动第二个真实写入进程。
      get name() {
        contender = addBetaInChild(agent, cwd);
        return "alpha";
      },
    }]);
    assert.ok(contender);
    assert.equal(contender.status, 1, `concurrent beta save reported success; disk has ${names(open())}`);
    assertBusy(contender.stderr, `${path}.lock`);
    assert.deepEqual(names(open()), cwd ? [] : ["alpha"]);
    assert.deepEqual(names(list), names(open()));
    if (cwd) assert.deepEqual(readdirSync(dir), []);
    assert.equal(existsSync(`${path}.lock`), false);
    const retry = addBetaInChild(agent, cwd);
    assert.equal(retry.status, 0, retry.stderr);
    assert.deepEqual(names(open()), cwd ? ["beta"] : ["alpha", "beta"]);
    assert.deepEqual(open().entries.get("beta"), { baseline: "resident", state: "manual" });
    assert.equal(existsSync(`${path}.lock`), false);
    if (cwd) assert.equal(readdirSync(dir).length, 1);
  });
}

test("project lists follow worktrees, not nested directories or .gitignore", t => {
  const { home, agent, dir } = setup(t);
  const repo = join(home, "repo");
  const subdir = join(repo, "src");
  const other = join(home, "other");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(subdir);
  write(join(repo, ".gitignore"), "!.pi/**\n");
  write(join(other, ".git"), "gitdir: ../repo/.git/worktrees/other\n");
  const open = (cwd: string) => projectPreferences(agent, cwd);
  const project = open(subdir);
  assert.equal(existsSync(agent), false);
  project.save([add("alpha")]);
  assert.deepEqual(names(open(repo)), ["alpha"]);
  assert.deepEqual(names(open(other)), []);
  assert.deepEqual(names(globalPreferences(agent)), []);
  assert.deepEqual(readdirSync(repo).sort(), [".git", ".gitignore", "src"]);
  assert.equal(readFileSync(join(repo, ".gitignore"), "utf8"), "!.pi/**\n");
  assert.deepEqual(readdirSync(subdir), []);
  open(repo).save([add("beta")]);
  project.save([remove("alpha")]);
  assert.deepEqual(names(open(subdir)), ["beta"]);
  const file = join(dir, readdirSync(dir)[0]);
  write(file, JSON.stringify({ hidden: { "user:alpha": true, "user:gamma": false, "project:beta": true } }));
  assert.deepEqual(names(open(repo)), ["beta"]);
  assert.deepEqual(names(globalPreferences(agent)), []);
  open(repo).save([{ name: "beta", expected: "hidden", preference: undefined }]);
  assert.equal(existsSync(file), false);
  assert.deepEqual(readdirSync(other), [".git"]);
});

test("a reader shares snapshots within a worktree, never across projects or after deletion", t => {
  const { home, agent, dir } = setup(t);
  const first = join(home, "first");
  const nested = join(first, "nested");
  const other = join(home, "other");
  mkdirSync(join(first, ".git"), { recursive: true });
  mkdirSync(nested);
  mkdirSync(other);
  const read = preferenceReader(agent);
  const grant = { baseline: "manual", state: "on-demand" } as const;
  projectPreferences(agent, first).save([{ name: "private", expected: undefined, preference: grant }]);
  const [file] = readdirSync(dir);
  const granted = new Map([["private", grant]]);
  assert.deepEqual(read(first).project, granted);
  write(join(dir, file), "{");
  projectPreferences(agent, other).save([add("alpha")]);
  const second = join(dir, readdirSync(dir).find(name => name !== file)!);
  write(second, "{");
  assert.equal(read(other).project, "paused");
  assert.deepEqual(read(nested).project, granted);
  assert.equal(read(join(home, "unavailable")).project, "paused");
  rmSync(join(dir, file));
  assert.deepEqual(read(first).project, new Map());
  write(join(dir, file), "{");
  assert.equal(read(first).project, "paused");
});

test("a busy project leaves only that scope pending and can be retried after lock recovery", t => {
  const { home, agent, dir } = setup(t);
  const user = globalPreferences(agent);
  const project = projectPreferences(agent, home);
  const manager = createManager([], user, project);
  const globalSave = t.mock.method(user, "save");
  for (const name of ["alpha", "beta"]) {
    manager.select({ name, scope: "user", disableModelInvocation: false }, "on-demand", false);
  }
  manager.select({ name: "gamma", scope: "project", disableModelInvocation: true }, "on-demand", false);
  write(dir, "not a directory");
  assert.throws(() => manager.save());
  assert.deepEqual(names(user), ["alpha", "beta"]);
  assert.deepEqual(names(project), []);
  assert.deepEqual(manager.changes.filter(change => change.pending).map(change => change.name), ["gamma"]);
  rmSync(dir);

  projectPreferences(agent, home).save([add("prior")]);
  const [file] = readdirSync(dir);
  const lock = join(dir, `${file}.lock`);
  const snapshot = project.entries;
  mkdirSync(lock);
  assert.throws(() => manager.save(), (error: unknown) => {
    assert.ok(error instanceof Error);
    assertBusy(error.message, lock);
    return true;
  });
  assert.deepEqual(names(user), ["alpha", "beta"]);
  assert.strictEqual(project.entries, snapshot);
  assert.deepEqual(names(project), []);
  assert.deepEqual(names(projectPreferences(agent, home)), ["prior"]);
  assert.deepEqual(readdirSync(lock), []);
  assert.deepEqual(manager.changes.filter(change => change.pending).map(change => change.name), ["gamma"]);
  rmdirSync(lock);
  manager.save();
  assert.equal(globalSave.mock.callCount(), 1);
  assert.deepEqual(names(project), ["gamma", "prior"]);
  assert.deepEqual(project.entries.get("gamma"), { baseline: "manual", state: "on-demand" });
  assert.ok(manager.changes.every(change => !change.pending));
  assert.deepEqual(readdirSync(dir), [file]);
});

test("without a Git worktree each Pi working directory has its own policy", t => {
  const { home, agent } = setup(t);
  const child = join(home, "nested");
  mkdirSync(child);
  projectPreferences(agent, home).save([add("demo")]);
  assert.deepEqual(names(projectPreferences(agent, child)), []);
  assert.deepEqual(names(projectPreferences(agent, home)), ["demo"]);
});
