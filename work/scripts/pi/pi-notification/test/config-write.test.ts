import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { deleteUserDefault, readUserConfigRaw, userConfigPath, writeUserConfig, writeUserDefault } from "../src/config.ts";

function createAgent(t: TestContext): string {
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-notify-write-"));
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));
  return agentDir;
}

function readRaw(agentDir: string) {
  const result = readUserConfigRaw(agentDir);
  assert.ok(result.ok);
  return result.raw;
}

// Run B to completion before A leaves its callback, without relying on sleeps or process timing.
function disableInChild(agentDir: string): unknown {
  const moduleUrl = new URL("../src/config.ts", import.meta.url).href;
  const script = `
    import { writeUserDefault } from ${JSON.stringify(moduleUrl)};
    const { ok, problems } = writeUserDefault(process.argv[1], { enabled: false });
    console.log(JSON.stringify({ ok, problems }));
  `;
  const output = execFileSync(process.execPath, ["--input-type=module", "--eval", script, agentDir], {
    encoding: "utf8",
    timeout: 10_000,
  });
  return JSON.parse(output);
}

function assertBusy(result: unknown, lock: string): void {
  assert.ok(result && typeof result === "object" && "ok" in result && "problems" in result);
  assert.equal(result.ok, false, "the concurrent writer must not report success");
  assert.ok(Array.isArray(result.problems) && result.problems.length === 1);
  const [problem] = result.problems;
  assert.equal(problem.path, "userConfig");
  assert.match(problem.message, /正在写入.*重试/);
  assert.ok(problem.message.includes(lock));
}

test("concurrent sparse save reports busy; retry preserves both changes", (t) => {
  const agentDir = createAgent(t);
  assert.ok(writeUserDefault(agentDir, { enabled: true }).ok);
  let contender: unknown;
  const saved = writeUserDefault(agentDir, () => {
    contender = disableInChild(agentDir);
    return { minLevel: "warning" };
  });

  assert.ok(saved.ok, JSON.stringify(saved.problems));
  const raw = readRaw(agentDir);
  assert.deepEqual(raw, { enabled: true, minLevel: "warning" });
  assertBusy(contender, `${userConfigPath(agentDir)}.lock`);
  assert.deepEqual(disableInChild(agentDir), { ok: true, problems: [] });
  assert.deepEqual(readRaw(agentDir), { enabled: false, minLevel: "warning" });
});

test("delete holds the same lock through validation", (t) => {
  const agentDir = createAgent(t);
  assert.ok(writeUserDefault(agentDir, { enabled: true, minLevel: "warning" }).ok);
  let contender: unknown;
  const deleted = deleteUserDefault(agentDir, { kind: "path", path: "minLevel" }, (config) => {
    assert.equal(config.minLevel, "info");
    contender = disableInChild(agentDir);
    return [];
  });

  assert.ok(deleted.ok);
  assertBusy(contender, `${userConfigPath(agentDir)}.lock`);
  assert.deepEqual(readRaw(agentDir), { enabled: true });
  assert.deepEqual(disableInChild(agentDir), { ok: true, problems: [] });
  assert.deepEqual(readRaw(agentDir), { enabled: false });
});

test("full snapshot holds the same lock before validation", (t) => {
  const agentDir = createAgent(t);
  let contender: unknown;
  const saved = writeUserConfig(agentDir, {
    get minLevel() {
      contender = disableInChild(agentDir);
      return "warning";
    },
  });

  assert.ok(saved.ok);
  assertBusy(contender, `${userConfigPath(agentDir)}.lock`);
  assert.deepEqual(readRaw(agentDir), saved.config);
  assert.deepEqual(disableInChild(agentDir), { ok: true, problems: [] });
  assert.deepEqual(readRaw(agentDir), { ...saved.config, enabled: false });
});

test("failed validation preserves the file and releases the lock", (t) => {
  const agentDir = createAgent(t);
  assert.ok(writeUserDefault(agentDir, { minLevel: "warning" }).ok);
  const problem = { path: "minLevel", message: "preflight rejected the change" };
  assert.deepEqual(writeUserDefault(agentDir, { minLevel: "error" }, () => [problem]), {
    ok: false,
    problems: [problem],
  });
  assert.deepEqual(disableInChild(agentDir), { ok: true, problems: [] });
  assert.deepEqual(readRaw(agentDir), { enabled: false, minLevel: "warning" });

  const error = new Error("preflight threw");
  assert.throws(() => writeUserDefault(agentDir, { minLevel: "error" }, () => { throw error; }), error);
  assert.deepEqual(readRaw(agentDir), { enabled: false, minLevel: "warning" });
  assert.ok(writeUserDefault(agentDir, { minLevel: "error" }).ok);
});

test("a failed rename cleans up the temporary file and releases the lock", (t) => {
  const agentDir = createAgent(t);
  const file = userConfigPath(agentDir);
  mkdirSync(file, { recursive: true });

  const failed = writeUserConfig(agentDir, { minLevel: "warning" });
  assert.equal(failed.ok, false);
  assert.equal(failed.problems[0].path, "userConfig");
  assert.deepEqual(readdirSync(path.dirname(file)), ["config.json"]);

  rmdirSync(file);
  assert.ok(writeUserConfig(agentDir, { minLevel: "warning" }).ok);
  assert.equal(readRaw(agentDir)?.minLevel, "warning");
});

test("a leftover lock blocks only its own config file until explicitly removed", (t) => {
  const agentDir = createAgent(t);
  assert.ok(writeUserDefault(agentDir, { minLevel: "warning" }).ok);
  const file = userConfigPath(agentDir);
  const lock = `${file}.lock`;
  const before = readFileSync(file, "utf8");
  mkdirSync(lock);

  assertBusy(disableInChild(agentDir), lock);
  assertBusy(deleteUserDefault(agentDir, { kind: "path", path: "missing" }), lock);
  assertBusy(writeUserConfig(agentDir, { enabled: false }), lock);
  assert.deepEqual(readdirSync(lock), []);
  assert.equal(readFileSync(file, "utf8"), before);
  assert.ok(writeUserDefault(createAgent(t), { enabled: false }).ok);

  // The child has exited and no other writer uses this fixture.
  rmdirSync(lock);
  assert.deepEqual(disableInChild(agentDir), { ok: true, problems: [] });
  assert.deepEqual(readRaw(agentDir), { enabled: false, minLevel: "warning" });
  assert.deepEqual(readdirSync(path.dirname(file)), ["config.json"]);
});
