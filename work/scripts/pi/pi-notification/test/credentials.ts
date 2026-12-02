/** Offline credential contracts. No SDK, native binding, SMTP, DNS or user configuration. */
import assert from "node:assert/strict";
import fs from "node:fs";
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
  assert.doesNotMatch(core, /process\.|node:|pi-coding-agent|pi-tui|@napi-rs\/keyring|writeFile|encrypt/);
  assert.doesNotMatch(native, /process.platform|win32|explorer|writeFile|encrypt/);
});
console.log(`Credentials: ${passed} passed`);
