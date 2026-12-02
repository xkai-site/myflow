/** Linux filesystem and multiprocess contract; never uses the account's actual credential directory. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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

if (worker === "worker") {
  if (operation === "rotate") assert.ok(credentials.save(b, "file").ok);
  else if (operation === "delete") assert.ok(credentials.delete("file").ok);
  else if (operation === "read") assert.ok(credentials.read().value === a);
  else if (operation === "stress-read") {
    for (let i = 0; i < 180; i++) {
      const result = credentials.read();
      assert.ok(validRead(result.value));
      if (result.value === undefined) assert.equal(result.status.issue?.code, "missing");
    }
  } else {
    for (let i = 0; i < 55; i++) {
      const result = operation === "stress-delete" ? credentials.delete("file") : credentials.save(operation === "stress-a" ? a : b, "file");
      if (!result.ok) assert.equal(result.issue.code, "verification_failed");
    }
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

try {
  assert.deepEqual(storage(), { mode: "system" });
  assert.ok(credentials.read().value === systemValue);
  systemAvailable = false;
  assert.equal(credentials.managementIssue()?.code, "service_unavailable");
  assert.equal(credentials.save(a).ok, false);
  assert.equal(existsSync(dir), false);

  assert.ok(choose("file").ok);
  assert.equal(mode(dir), 0o700);
  assert.equal(mode(marker), 0o600);
  assert.equal(credentials.status().state, "missing");
  assert.ok(credentials.save(a, "file").ok);
  assert.equal(mode(file), 0o600);
  await child("read");
  await child("rotate");
  assert.ok(credentials.read().value === b);
  await child("delete");
  systemAvailable = true;
  assert.equal(credentials.status().state, "missing");
  assert.deepEqual(storage(), { mode: "file" });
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
  const other = join(home, "other-fake");
  linkSync(file, other);
  rejectsUnsafePath();
  unlinkSync(file);
  symlinkSync(other, file);
  rejectsUnsafePath();
  unlinkSync(file);
  assert.ok(readFileSync(other, "ascii") === a);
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
  symlinkSync(other, marker);
  rejectsUnsafePath();
  unlinkSync(marker);
  rmSync(join(home, ".local"), { recursive: true });
  mkdirSync(join(home, "elsewhere"), { mode: 0o700 });
  symlinkSync(join(home, "elsewhere"), join(home, ".local"));
  assert.equal(issueCode(choose("file")), "unsafe_path");
  assert.deepEqual(readdirSync(join(home, "elsewhere")), []);
  console.log("File credentials: Linux permissions, explicit selection, injection, corruption, no fallback and multiprocess updates passed");
} finally { rmSync(home, { recursive: true, force: true }); }
