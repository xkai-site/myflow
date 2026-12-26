/** Linux filesystem and multiprocess contract; never uses the account's actual credential directory. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs, { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { credentialsFor } from "../src/infrastructure/mail-accounts.ts";
import { credentialId, credentialEnv } from "../src/mail/identity.ts";
import { resolveMailTarget } from "../src/mail/profiles.ts";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { linuxCredentialSelection } from "../src/infrastructure/file-credentials.ts";
import { createQqCredentials, CredentialStoreError, type CredentialResult, type CredentialStore } from "../src/mail/credentials.ts";

if (process.platform !== "linux") {
  console.log("File credentials: Linux filesystem contract skipped on this platform");
  process.exit(0);
}

const a = "fixture-a-only";
const b = "fixture-b-only";
const systemValue = "fixture-system-only";
const [worker, operation, homeArg] = process.argv.slice(2);
const home = worker === "worker" ? homeArg : mkdtempSync(join(tmpdir(), "pi-notify-credentials-"));
const dir = join(home, ".local", "share", "pi-notification", "credentials");
const file = join(dir, "qq-smtp"), marker = join(dir, "store");
let systemAvailable = true, injected: string | undefined;
const system: CredentialStore = {
  check() { if (!systemAvailable) throw new CredentialStoreError("service_unavailable"); },
  get() { this.check(); return systemValue; },
  set() { assert.fail("unexpected system write"); },
  delete() { assert.fail("unexpected system delete"); },
};
const selection = linuxCredentialSelection(system, () => ({ uid: process.getuid!(), homedir: home }));
const credentials = createQqCredentials(system, () => injected, selection);
const storage = () => credentials.storage!();
const choose = credentials.selectStorage!;
const mode = (path: string) => statSync(path).mode & 0o7777;
const issueCode = (result: CredentialResult) => result.ok ? undefined : result.issue.code;
const validRead = (value: string | undefined) => value === a || value === b || value === undefined;

// Also exercise the production resolver in fresh processes. Never open the native keyring.
const { userInfo } = os;
os.userInfo = (() => ({ ...userInfo(), homedir: home })) as typeof userInfo;
syncBuiltinESMExports();
const require = createRequire(import.meta.url);
require.cache[require.resolve("@napi-rs/keyring")] = { loaded: true, exports: { Entry: class {
  getPassword() { return null; }
  setPassword() { throw new Error("unexpected native write"); }
  deletePassword() { throw new Error("unexpected native delete"); }
} } } as NodeModule;
const target = (name: string, profile = "qq") => resolveMailTarget({ transport: { type: "smtp", profile }, from: `${name}@${profile}.com` });
const first = target("first");
const second = target("second");
const other = target("other", "163");
for (const account of [first, second, other]) delete process.env[credentialEnv(account)];
delete process.env.PI_NOTIFY_QQ_SMTP_AUTH_CODE;
if (worker === "worker") {
  if (operation === "pin-a" || operation === "pin-b") {
    process.env.PI_NOTIFY_QQ_SMTP_AUTH_CODE = "fixture-env-only";
    const account = operation === "pin-a" ? first : second;
    const result = credentialsFor(account).read();
    if (result.value) writeFileSync(join(home, operation), credentialId(account));
  } else if (operation === "check-accounts") {
    assert.ok(credentialsFor(first).read().value === a);
    assert.ok(credentialsFor(second).read().value === b);
    assert.ok(credentialsFor(other).read().value === systemValue);
  } else if (operation === "rotate") assert.ok(credentials.save(b, "file").ok);
  else if (operation === "delete") assert.ok(credentials.delete("file").ok);
  else if (operation === "read") assert.ok(credentials.read().value === a);
  else if (operation === "select-file" || operation === "select-system") assert.ok(choose(operation === "select-file" ? "file" : "system").ok);
  else if (operation === "stress-read") {
    for (let i = 0; i < 180; i++) {
      const result = credentials.read();
      assert.ok(validRead(result.value));
      if (result.value === undefined) assert.equal(result.status.issue?.code, "missing");
    }
  } else {
    const delay = new Int32Array(new SharedArrayBuffer(4));
    let completed = 0, verified = 0;
    const deadline = Date.now() + 15_000;
    while (completed < 55 && Date.now() < deadline) {
      const result = operation === "stress-delete" ? credentials.delete("file") : credentials.save(operation === "stress-a" ? a : b, "file");
      if (!result.ok && result.issue.code === "store_busy") { Atomics.wait(delay, 0, 0, 2); continue; }
      if (!result.ok) assert.equal(result.issue.code, "verification_failed");
      else verified++;
      completed++;
    }
    assert.equal(completed, 55);
    assert.ok(verified > 0);
  }
  process.exit(0);
}

function child(command: string): Promise<void> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "worker", command, home], { stdio: "inherit" });
    child.once("error", fail);
    child.once("close", (code) => code === 0 ? done() : fail(new Error(`worker ${command} exited ${code}`)));
  });
}

function confirmedPlan() {
  const plan = credentials.prepareSave();
  assert.equal(plan.kind, "confirm-file");
  assert.equal(plan.path, file);
  return plan;
}

function failFileWrite(target: "credential" | "selector" | "after-selector", run: () => CredentialResult) {
  const { renameSync, fsyncSync } = fs;
  const ioError = () => Object.assign(new Error("private native detail"), { code: "EIO" });
  fs.renameSync = (from, to) => {
    const selectingFile = to === marker && readFileSync(from, "ascii") === "file";
    if ((target === "credential" && to === file) || (target === "selector" && selectingFile)) throw ioError();
    renameSync(from, to);
  };
  if (target === "after-selector") fs.fsyncSync = (fd) => {
    if (fs.fstatSync(fd).isDirectory() && readFileSync(marker, "ascii") === "file") throw ioError();
    fsyncSync(fd);
  };
  syncBuiltinESMExports();
  try { return run(); }
  finally { fs.renameSync = renameSync; fs.fsyncSync = fsyncSync; syncBuiltinESMExports(); }
}

try {
  assert.deepEqual(storage(), { mode: "system", filePath: file });
  assert.ok(credentials.read().value === systemValue);
  systemAvailable = false;
  assert.equal(credentials.managementIssue()?.code, "service_unavailable");
  assert.equal(credentials.save(a).ok, false);
  assert.equal(existsSync(dir), false);

  const cancelled = confirmedPlan();
  assert.equal(existsSync(dir), false, "planning and cancelling aren't persistent operations");
  systemAvailable = true;
  assert.equal(issueCode(cancelled.save(a)), "store_changed", "recovered service invalidates the recommendation");
  assert.equal(existsSync(dir), false);
  systemAvailable = false;
  assert.ok(confirmedPlan().save(a).ok, "first confirmation publishes a file result starting with no marker or directory");
  assert.equal(readFileSync(marker, "ascii"), "file");
  await child("read");
  rmSync(dir, { recursive: true });
  const stale = confirmedPlan();
  await child("select-file");
  assert.equal(issueCode(stale.save(a)), "store_changed");
  assert.deepEqual(storage(), { mode: "file", filePath: file });
  await child("select-system");
  assert.equal(issueCode(stale.save(a)), "store_changed", "system → file → system still invalidates the confirmation");
  assert.equal(existsSync(file), false);

  const failedWrite = failFileWrite("credential", () => confirmedPlan().save(a));
  assert.ok(!failedWrite.ok && failedWrite.issue.stage === "write");
  assert.match(failedWrite.message, /当前选择：系统凭据库.*未能确认/);
  assert.equal(existsSync(file), false);
  assert.deepEqual(readdirSync(dir), ["store"]);

  const failedSelect = failFileWrite("selector", () => confirmedPlan().save(a));
  assert.ok(!failedSelect.ok && failedSelect.issue.stage === "select");
  assert.match(failedSelect.message, /当前选择：系统凭据库.*未能确认/);
  assert.ok(readFileSync(file, "ascii") === a, "a verified inactive copy may remain");
  assert.equal(credentials.read().value, undefined, "never fall back to the inactive copy");
  assert.doesNotMatch(JSON.stringify(failedSelect), /private native detail|fixture-a-only/);

  const uncertainSelect = failFileWrite("after-selector", () => confirmedPlan().save(a));
  assert.ok(!uncertainSelect.ok && uncertainSelect.issue.stage === "select");
  assert.match(uncertainSelect.message, /当前选择：本机文件.*未能确认/);
  assert.ok(credentials.read().value === a, "do not claim rollback when the selector was actually replaced");
  await child("select-system");
  const ready = confirmedPlan();
  mkdirSync(join(dir, ".store-lock"), { mode: 0o700 });
  assert.equal(issueCode(ready.save(b)), "store_busy");
  assert.equal(issueCode(choose("file")), "store_busy");
  assert.ok(readFileSync(file, "ascii") === a);
  rmSync(join(dir, ".store-lock"), { recursive: true });
  assert.ok(ready.save(a).ok);
  assert.equal(mode(dir), 0o700);
  assert.equal(mode(marker), 0o600);
  assert.equal(mode(file), 0o600);
  assert.equal(credentials.prepareSave().kind, "direct");
  await child("read");
  await child("rotate");
  assert.ok(credentials.read().value === b);
  await child("delete");
  systemAvailable = true;
  assert.equal(credentials.status().state, "missing");
  assert.deepEqual(storage(), { mode: "file", filePath: file });
  assert.ok(credentials.delete("file").ok);
  assert.ok(choose("system").ok);
  assert.ok(credentials.read().value === systemValue);
  assert.equal(issueCode(credentials.save(a, "file")), "store_changed");
  assert.equal(issueCode(credentials.delete("file")), "store_changed");
  assert.ok(choose("file").ok);
  assert.ok(credentials.save(a).ok);

  for (const outcome of await Promise.allSettled(["stress-a", "stress-b", "stress-read", "stress-delete"].map(child))) {
    if (outcome.status === "rejected") throw outcome.reason;
  }
  assert.ok(validRead(credentials.read().value));
  assert.deepEqual(readdirSync(dir).sort(), existsSync(file) ? ["qq-smtp", "store"] : ["store"]);
  assert.ok(credentials.save(a).ok);
  unlinkSync(marker);
  assert.equal(credentials.status().issue?.code, "invalid_file");
  writeFileSync(marker, "file", { mode: 0o600 });

  function rejectsUnsafePath() {
    assert.equal(credentials.status().issue?.code, "unsafe_path");
    assert.equal(issueCode(credentials.save(b)), "unsafe_path");
    assert.equal(issueCode(credentials.delete()), "unsafe_path");
  }
  chmodSync(dir, 0o755);
  rejectsUnsafePath();
  chmodSync(dir, 0o700);
  chmodSync(join(dir, ".."), 0o770);
  rejectsUnsafePath();
  chmodSync(join(dir, ".."), 0o700);
  chmodSync(file, 0o640);
  rejectsUnsafePath();
  injected = "fixture-env-only";
  assert.equal(credentials.status().source, "environment");
  injected = "invalid fixture";
  assert.equal(credentials.status().issue?.code, "invalid_environment");
  injected = undefined;
  chmodSync(file, 0o600);
  const otherFile = join(home, "other-fake");
  linkSync(file, otherFile);
  rejectsUnsafePath();
  unlinkSync(file);
  symlinkSync(otherFile, file);
  rejectsUnsafePath();
  unlinkSync(file);
  assert.ok(readFileSync(otherFile, "ascii") === a);
  mkdirSync(file, { mode: 0o700 });
  rejectsUnsafePath();
  rmSync(file, { recursive: true });
  for (const invalid of ["", "x\n", "x".repeat(129), Buffer.from([0xff])]) {
    writeFileSync(file, invalid, { mode: 0o600 });
    assert.equal(credentials.status().issue?.code, "invalid_file");
    assert.equal(issueCode(credentials.save(b)), "invalid_file");
    assert.equal(issueCode(credentials.delete()), "invalid_file");
  }
  unlinkSync(file);
  writeFileSync(marker, "broken");
  assert.equal(credentials.status().issue?.code, "invalid_file");
  assert.equal(issueCode(choose("system")), "invalid_file");
  unlinkSync(marker);
  symlinkSync(otherFile, marker);
  rejectsUnsafePath();
  unlinkSync(marker);
  rmSync(join(home, ".local"), { recursive: true });
  mkdirSync(join(home, "elsewhere"), { mode: 0o700 });
  symlinkSync(join(home, "elsewhere"), join(home, ".local"));
  const unsafe = credentials.prepareSave();
  assert.equal(unsafe.kind, "blocked");
  assert.equal(unsafe.issue.code, "unsafe_path");
  assert.equal(issueCode(choose("file")), "unsafe_path");
  assert.deepEqual(readdirSync(join(home, "elsewhere")), []);
  unlinkSync(join(home, ".local"));
  assert.ok(choose("file").ok);
  assert.ok(credentials.save(a, "file").ok);
  assert.ok(credentialsFor(first).read().value === a, "existing QQ file must continue working without a copy");
  assert.equal(credentialsFor(second).status().state, "missing");
  assert.ok(credentialsFor(second).selectStorage!("file").ok);
  assert.ok(credentialsFor(second).save(b, "file").ok);
  assert.ok(credentialsFor(other).selectStorage!("file").ok);
  assert.ok(credentialsFor(other).save(systemValue, "file").ok);
  await child("check-accounts");
  assert.ok(credentialsFor(second).selectStorage!("system").ok);
  assert.equal(credentialsFor(second).status().state, "missing");
  assert.ok(credentialsFor(first).read().value === a);
  assert.ok(credentialsFor(other).read().value === systemValue);
  assert.ok(credentialsFor(second).selectStorage!("file").ok);
  assert.ok(credentialsFor(second).delete("file").ok);
  assert.equal(credentialsFor(second).status().state, "missing");
  assert.ok(readFileSync(file, "ascii") === a);
  rmSync(join(home, ".local"), { recursive: true });
  const owner = join(home, ".pi-notification-qq-account");
  unlinkSync(owner);
  symlinkSync(otherFile, owner);
  assert.equal(credentialsFor(first).status().issue?.code, "unsafe_path");
  unlinkSync(owner);
  await Promise.all([child("pin-a"), child("pin-b")]);
  const winners = readdirSync(home).filter(path => path.startsWith("pin-"));
  assert.equal(winners.length, 1, "only one concurrent process may consume the legacy injection");
  assert.equal(readFileSync(join(home, winners[0]), "ascii"), readFileSync(owner, "ascii"));
  assert.equal(mode(owner), 0o600);
  console.log("File credentials: Linux permissions, confirmed save and failure stages, injection, corruption, multiprocess account binding and updates passed");
} finally { rmSync(home, { recursive: true, force: true }); }
