/** Offline credential contracts. No SDK, native binding, SMTP, DNS or user configuration. */
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { join } from "node:path";
import { credentialsFor, draftCredentials, reserveLegacyAccount } from "../src/infrastructure/mail-accounts.ts";
import { credentialEnv, credentialId } from "../src/mail/identity.ts";
import { resolveMailTarget } from "../src/mail/profiles.ts";
import { createQqCredentials, CredentialStoreError, QQ_AUTH_ENV, type CredentialResult, type CredentialStore } from "../src/mail/credentials.ts";
import { systemCredentialStore, QQ_VAULT_SERVICE, QQ_VAULT_ACCOUNT } from "../src/infrastructure/keyring.ts";
import { emailReadiness } from "../src/channels.ts";
import { defaultConfig } from "../src/config.ts";
let passed = 0;
function step(name: string, run: () => void): void {
  run();
  passed++;
  console.log(`  ✓ ${name}`);
}

type VaultOperation = "read" | "write" | "delete";
type LoadKeyring = NonNullable<Parameters<typeof systemCredentialStore>[0]>;
type NativeEntryArgs = ConstructorParameters<ReturnType<LoadKeyring>["Entry"]>;

function memory() {
  let value: string | undefined;
  let failure: VaultOperation | undefined;
  const calls: VaultOperation[] = [];
  const check = (operation: VaultOperation) => {
    calls.push(operation);
    if (failure === operation) throw new Error("fake-sensitive-raw-diagnostic");
  };
  const store: CredentialStore = {
    check() {},
    get() {
      check("read");
      return value;
    },
    set(next) {
      check("write");
      value = next;
    },
    delete() {
      check("delete");
      value = undefined;
    },
  };
  return { calls, store, fail: (operation?: VaultOperation) => { failure = operation; } };
}

function failureIssue(result: CredentialResult) {
  assert.ok(!result.ok, "Expected the credential operation to fail");
  return result.issue;
}
step("Windows/macOS/Linux use native entries through the same contract; Linux requires persistent Secret Service", () => {
  for (const platform of ["win32", "darwin", "linux"]) {
    let value: string | undefined;
    let constructions = 0;
    const store = systemCredentialStore(() => ({ Entry: class {
      constructor(...[service, account, options]: NativeEntryArgs) {
        constructions++;
        assert.equal(service, QQ_VAULT_SERVICE);
        assert.equal(account, QQ_VAULT_ACCOUNT);
        assert.deepEqual(options, { linux: { store: "secret-service" } });
        // Represents the native binding selecting its trusted OS backend, not application dispatch.
        assert.ok(["win32", "darwin", "linux"].includes(platform));
      }
      getPassword() { return value ?? null; }
      setPassword(next: string) { value = next; }
      deletePassword() { value = undefined; }
    } }));
    assert.equal(constructions, 0, "native binding must be lazy");
    const core = createQqCredentials(store, () => undefined);
    assert.equal(core.status().state, "missing");
    assert.equal(core.save("fake-native-code").ok, true);
    assert.equal(core.read().value, "fake-native-code");
    assert.equal(core.delete().ok, true);
    assert.equal(core.status().state, "missing");
    assert.equal(constructions, 1);
  }
});
step("No system service/native module: explicit unavailable result, safe injection, no file fallback", () => {
  let unavailable = true;
  const fake = memory();
  const store = systemCredentialStore(() => {
    if (unavailable) throw new Error("fake-sensitive-raw-diagnostic");
    return { Entry: class {
      getPassword() { return fake.store.get() ?? null; }
      setPassword(value: string) { fake.store.set(value); }
      deletePassword() { fake.store.delete(); }
    } };
  });
  const core = createQqCredentials(store, () => undefined);
  for (const issue of [core.status().issue, core.managementIssue(), failureIssue(core.save("fake-code")), failureIssue(core.delete())]) {
    assert.ok(issue);
    assert.equal(issue.code, "native_load_failed");
    assert.equal(issue.stage, "load");
    assert.match(issue.message, new RegExp(QQ_AUTH_ENV));
    assert.doesNotMatch(issue.message, /fake-sensitive/);
  }
  unavailable = false;
  assert.equal(core.save("fake-recovered").ok, true, "service availability can recover without restart");
});
step("Connection plans never recommend a file for ambiguous preflight or write failures", () => {
  let readError: unknown, writeError: unknown, fileOffers = 0, systemWrites = 0;
  const system: CredentialStore = {
    check() {},
    get() { if (readError) throw readError; return undefined; },
    set() { systemWrites++; throw writeError; },
    delete() { assert.fail("unexpected delete"); },
  };
  let injected: string | undefined;
  const core = createQqCredentials(system, () => injected, {
    current: () => ({ mode: "system", store: system }),
    select: () => assert.fail("unexpected selection"),
    prepareFileSave() { fileOffers++; assert.fail("file confirmation should not be recommended"); },
  });
  for (const code of ["native_load_failed", "locked", "access_denied", "unknown"] as const) {
    readError = new CredentialStoreError(code);
    const plan = core.prepareSave();
    assert.equal(plan.kind, "blocked");
    assert.equal(plan.issue.code, code);
  }
  readError = undefined;
  const plan = core.prepareSave();
  assert.equal(plan.kind, "direct");
  writeError = new CredentialStoreError("service_unavailable");
  assert.equal(failureIssue(plan.save("fixture-no-fallback")).stage, "write");
  assert.equal(systemWrites, 1);
  for (const [value, issue] of [["valid-injection", "environment_override"], ["invalid injection", "invalid_environment"]]) {
    injected = value;
    const blocked = core.prepareSave();
    assert.equal(blocked.kind, "blocked");
    assert.equal(blocked.issue.code, issue);
    assert.equal(failureIssue(plan.save("fixture-no-fallback")).code, issue);
  }
  assert.equal(systemWrites, 1);
  assert.equal(fileOffers, 0);
});
step("Explicit environment wins; deleting/updating vault never mutates injection and never reads the vault for delivery", () => {
  const fake = memory();
  let injected: string | undefined = "fake-env";
  const core = createQqCredentials(fake.store, () => injected);
  assert.equal(core.save("fake-vault").ok, true);
  fake.calls.length = 0;
  assert.equal(core.read().value, "fake-env"); assert.deepEqual(fake.calls, []);
  fake.fail("read"); assert.equal(core.read().value, "fake-env");
  fake.fail(undefined);
  assert.match(core.delete().message, /启动环境中的授权码不变/);
  assert.equal(core.read().value, "fake-env");
  injected = undefined;
  assert.equal(core.status().state, "missing");
  assert.equal(core.save("fake-new-vault").ok, true);
  assert.equal(core.read().value, "fake-new-vault");
  assert.equal(core.status().source, "vault");
});
step("Valid and malformed explicit injection never load the binding; whitespace falls through", () => {
  let injected = "fake-env", loads = 0, entries = 0, reads = 0;
  const core = createQqCredentials(systemCredentialStore(() => {
    loads++;
    return { Entry: class {
      constructor() { entries++; }
      getPassword() { reads++; return "fake-stored"; }
      setPassword() { assert.fail("Unexpected credential write"); }
      deletePassword() { assert.fail("Unexpected credential delete"); }
    } };
  }), () => injected);
  assert.equal(core.status().source, "environment");
  assert.equal(core.read().value, "fake-env");
  injected = "fake invalid\n";
  assert.equal(core.status().issue?.code, "invalid_environment");
  assert.equal(core.read().value, undefined);
  assert.doesNotMatch(JSON.stringify(core.status()), /fake invalid|fake-stored/);
  assert.deepEqual([loads, entries, reads], [0, 0, 0]);
  assert.equal(core.managementIssue(), undefined, "only the explicit management action prepares the store");
  assert.deepEqual([loads, entries, reads], [1, 1, 0]);
  injected = " \t";
  assert.equal(core.read().value, "fake-stored");
  assert.deepEqual([loads, entries, reads], [1, 1, 1]);
});
step("Recognizable native signals are classified at the correct phase, without retaining raw errors", () => {
  const fake = new Error("raw-fake-address");
  for (const [error, expected] of [
    [new Error("Platform failure: No DBus session or Secret Service provider found"), "service_unavailable"],
    [new Error("Platform failure: DBus error: Using X11 for dbus-daemon autolaunch was disabled at compile time, set your DBUS_SESSION_BUS_ADDRESS instead"), "service_unavailable"],
    [new Error("Platform failure: DBus error: Failed to connect to socket /raw-fake-address: No such file or directory"), "service_unavailable"],
    [new Error("Couldn't access platform storage: Secret Service: object locked"), "locked"],
    [Object.assign(fake, { code: "org.freedesktop.Secret.Error.IsLocked" }), "locked"],
    [Object.assign(new Error("raw-fake-address"), { code: "org.freedesktop.DBus.Error.AccessDenied" }), "access_denied"],
    [new Error("Couldn't access platform storage: Secret Service: unlock prompt was dismissed"), "unknown"],
    [new Error("A generic failure with lock in its message: raw-fake-address"), "unknown"],
  ]) {
    for (const stage of ["connect", "read", "write", "delete", "verify"]) {
      const core = createQqCredentials(systemCredentialStore(() => ({ Entry: class {
        constructor() { if (stage === "connect") throw error; }
        getPassword() { if (stage === "read" || stage === "verify") throw error; return null; }
        setPassword() { if (stage === "write") throw error; }
        deletePassword() { if (stage === "delete") throw error; }
      } })), () => undefined);
      const issue = stage === "connect" ? core.managementIssue() : stage === "read" ? core.status().issue
        : stage === "delete" ? failureIssue(core.delete()) : failureIssue(core.save("fake-not-to-be-logged"));
      assert.ok(issue);
      assert.equal(issue.code, expected);
      assert.equal(issue.stage, stage);
      assert.doesNotMatch(JSON.stringify(issue), /raw-fake-address|fake-not-to-be-logged/);
    }
  }
});
step("A lost service connection can be re-established; an accessible empty store is not an error", () => {
  let entries = 0;
  const core = createQqCredentials(systemCredentialStore(() => ({ Entry: class {
    constructor() { entries++; }
    getPassword() {
      if (entries === 1) throw Object.assign(new Error("fake disconnected"), { code: "org.freedesktop.DBus.Error.Disconnected" });
      return null;
    }
    setPassword() { assert.fail("Unexpected credential write"); }
    deletePassword() { assert.fail("Unexpected credential delete"); }
  } })), () => undefined);
  assert.equal(core.status().issue?.code, "service_unavailable");
  assert.equal(core.status().issue?.code, "missing");
  assert.equal(entries, 2);
});
step("Read/write/delete failures stay distinct and never expose native diagnostics or secrets", () => {
  const fake = memory(), core = createQqCredentials(fake.store, () => undefined);
  assert.equal(core.save("fake-old").ok, true);
  for (const [operation, run, expected] of [
    ["read", () => core.status(), /读取失败/],
    ["write", () => core.save("fake-new"), /保存.*失败/],
    ["delete", () => core.delete(), /删除.*失败/],
  ] as const) {
    fake.fail(operation);
    const result = run();
    assert.match(result.message, expected);
    assert.doesNotMatch(JSON.stringify(result), /fake-sensitive|fake-old|fake-new/);
  }
  fake.fail(undefined);
  assert.equal(core.read().value, "fake-old", "failed writes/deletes do not pretend success");
  fake.fail("read");
  const failedVerification = core.save("fake-verification");
  assert.equal(failedVerification.ok, false);
  assert.doesNotMatch(JSON.stringify(failedVerification), /fake-verification|fake-sensitive/);
});
step("Silent failed write/delete is detected by fresh reads; mutation attempts invalidate prior test state", () => {
  const store = { check() {}, get: () => "fake-unchanged", set() {}, delete() {} };
  const core = createQqCredentials(store, () => undefined), before = core.status().revision;
  assert.equal(core.save("fake-replacement").ok, false);
  assert.ok(core.status().revision > before);
  assert.equal(core.delete().ok, false);
  assert.ok(core.status().revision > before + 1);
  for (const value of ["", "has space", "line\nbreak", "x".repeat(129)]) assert.equal(core.save(value).ok, false);
});
step("Readiness distinguishes addresses, code, unavailable store, off, unused, and in-use", () => {
  const config = defaultConfig(), fake = memory(), core = createQqCredentials(fake.store, () => undefined);
  const email = config.providers.find((p) => p.id === "email");
  assert.ok(email);
  assert.match(emailReadiness(config, core.status()).label, /发件地址/);
  email.options.from = "fake@qq.com";
  assert.match(emailReadiness(config, core.status()).label, /收件地址/);
  email.options.to = ["reader@example.com"];
  assert.match(emailReadiness(config, core.status()).label, /缺授权码/);
  fake.fail("read"); assert.match(emailReadiness(config, core.status()).label, /凭据读取失败/);
  fake.fail(undefined); core.save("fake-ready");
  assert.match(emailReadiness(config, core.status()).label, /配置就绪但渠道关闭/);
  email.enabled = true; assert.match(emailReadiness(config, core.status()).label, /渠道开启但未被规则使用/);
  config.channels = ["email"]; assert.match(emailReadiness(config, core.status()).label, /已就绪且正在被规则使用/);
});
step("Core and native boundary cannot import Pi or dispatch by platform; no home-grown encryption", () => {
  const core = fs.readFileSync(new URL("../src/mail/credentials.ts", import.meta.url), "utf8");
  const native = fs.readFileSync(new URL("../src/infrastructure/keyring.ts", import.meta.url), "utf8");
  assert.doesNotMatch(core, /\bprocess\s*\.|["'`](?:node:|(?:@earendil-works\/)?pi-(?:coding-agent|tui)\b|@napi-rs\/keyring\b)/);
  assert.doesNotMatch(native, /\bprocess\s*\.\s*platform\b|["'`](?:win32|explorer(?:\.exe)?)["'`]/i);
  for (const source of [core, native]) {
    // Match module names and calls, not prose such as "unencrypted".
    assert.doesNotMatch(source, /["'`](?:node:)?(?:fs|crypto)(?:\/[^"'`]+)?["'`]|\b(?:writeFile|encrypt)\w*\s*\(/);
  }
});
step("A legacy QQ code binds once; each authorization target has its own system entry and injection", () => {
  const require = createRequire(import.meta.url);
  const moduleId = require.resolve("@napi-rs/keyring");
  const previousBinding = require.cache[moduleId];
  const entries = new Map<string, string>();
  let reads = 0;
  const legacy = `${QQ_VAULT_SERVICE}:${QQ_VAULT_ACCOUNT}`;
  const home = fs.mkdtempSync(join(os.tmpdir(), "pi-notify-target-"));
  const { userInfo } = os;
  os.userInfo = (() => ({ ...userInfo(), homedir: home })) as typeof userInfo;
  syncBuiltinESMExports();
  require.cache[moduleId] = { loaded: true, exports: { Entry: class {
    key: string;
    constructor(service: string, account: string) { this.key = `${service}:${account}`; }
    getPassword() { reads++; return entries.get(this.key) ?? null; }
    setPassword(value: string) { entries.set(this.key, value); }
    deletePassword() { entries.delete(this.key); }
  } } } as NodeModule;
  const first = resolveMailTarget({ transport: { type: "smtp", profile: "qq" }, from: "first@qq.com" });
  const second = { ...first, username: "second@qq.com", from: "second@qq.com" };
  const other = resolveMailTarget({ transport: { type: "smtp", profile: "163" }, from: "other@163.com" });
  const custom = { ...first, profile: "custom" };
  const targets = [first, second, other, custom, { ...first, host: "smtp.invalid" }, { ...first, port: 587 },
    { ...first, security: "starttls" as const }, { ...first, username: "other-user" }, { ...first, from: "alias@qq.com" }];
  const env = credentialEnv(custom);
  try {
    for (const target of targets) delete process.env[credentialEnv(target)];
    delete process.env[QQ_AUTH_ENV];
    assert.equal(new Set(targets.map(credentialId)).size, targets.length);
    assert.match(env, /^PI_NOTIFY_SMTP_AUTH_[0-9A-F]{64}$/);
    assert.equal(credentialsFor(first).status().state, "missing");
    assert.deepEqual(fs.readdirSync(home), [], "no legacy secret or user write: no binding yet");
    const stale = credentialsFor(second).prepareSave();
    assert.equal(stale.kind, "direct");
    entries.set(legacy, "fixture-old");
    process.env[QQ_AUTH_ENV] = "fixture-legacy-injection";
    reads = 0;
    assert.equal(draftCredentials().status().source, "environment");
    assert.equal(draftCredentials().read().value, undefined, "an incomplete draft has no authority to deliver");
    assert.ok(credentialsFor(first).read().value === process.env[QQ_AUTH_ENV]);
    assert.equal(reads, 0);
    assert.equal(fs.readFileSync(join(home, ".pi-notification-qq-account"), "utf8"), credentialId(first));
    assert.equal(stale.save("fixture-stale").ok, false);
    for (const [index, target] of targets.entries()) {
      if (index === 0) continue;
      assert.equal(credentialsFor(target).status().state, "missing", "changed targets must not receive QQ credentials");
      assert.equal(credentialsFor(target).save(`fixture-${index}`).ok, true);
    }
    delete process.env[QQ_AUTH_ENV];
    assert.ok(credentialsFor(first).read().value === "fixture-old");
    for (const [index, target] of targets.entries()) {
      if (index > 0) assert.ok(credentialsFor(target).read().value === `fixture-${index}`);
    }
    process.env[env] = "fixture-scoped";
    reads = 0;
    assert.ok(credentialsFor(custom).read().value === process.env[env]);
    process.env[env] = "invalid fixture";
    assert.equal(credentialsFor(custom).read().value, undefined);
    assert.match(credentialsFor(custom).status().message, new RegExp(env));
    assert.equal(reads, 0);
    delete process.env[env];
    assert.equal(credentialsFor(second).delete().ok, true);
    assert.equal(credentialsFor(second).status().state, "missing");
    assert.ok(credentialsFor(first).read().value === "fixture-old");
    assert.ok(credentialsFor(other).read().value === "fixture-2");
    const pin = join(home, ".pi-notification-qq-account");
    fs.unlinkSync(pin);
    assert.ok(credentialsFor(first).read().value === "fixture-old", "legacy vault-only upgrade");
    assert.equal(credentialsFor(second).status().state, "missing");
    fs.unlinkSync(pin);
    const transport = { type: "smtp", profile: "qq" };
    assert.equal(reserveLegacyAccount([
      { type: "email", id: "other", enabled: true, options: { transport, from: second.from } },
      { type: "email", id: "email", enabled: false, options: { transport, from: first.from } },
    ]), undefined);
    assert.equal(credentialsFor(second).status().state, "missing", "disabled primary must bind before an overlay or additional account");
    assert.ok(credentialsFor(first).read().value === "fixture-old");
    fs.writeFileSync(pin, "broken");
    assert.equal(credentialsFor(first).read().value, undefined, "a corrupted binding must fail closed");
    assert.equal(credentialsFor(first).save("fixture-not-written").ok, false);
    assert.ok(entries.get(legacy) === "fixture-old");
  } finally {
    delete process.env[env];
    delete process.env[QQ_AUTH_ENV];
    os.userInfo = userInfo;
    syncBuiltinESMExports();
    if (previousBinding) require.cache[moduleId] = previousBinding;
    else delete require.cache[moduleId];
    fs.rmSync(home, { recursive: true, force: true });
  }
});
console.log(`Credentials: ${passed} passed`);
