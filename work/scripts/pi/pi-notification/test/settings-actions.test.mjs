/** Application contracts without a TUI. Temp defaults, isolated vault, no notifier or network. */
import "./fixtures/isolate-keyring.cjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { channelActivation, controlStatus } from "../src/channels.ts";
import { validateEmailOptions } from "../src/providers/email.ts";
import { defaultConfig } from "../src/config.ts";
import { createSettingsHost } from "../src/settings-actions.ts";
import { createQqCredentials, CredentialStoreError, QQ_AUTH_ENV } from "../src/mail/credentials.ts";
import { loadConfig, readUserConfigRaw, userConfigPath } from "../src/config.ts";
import { buildSettingItems } from "../src/settings.ts";
import { applyOverlay, emptyOverlay, overlayEntryData, overlayFromEntry } from "../src/settings-state.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "notify-actions-"));
let serial = 0, passed = 0;
function harness(raw, credentials = createQqCredentials({ check() {}, get: () => undefined, set() {}, delete() {} }, () => process.env[QQ_AUTH_ENV]), openUrl, runtimeGuard, diagnosticService, credentialsFor) {
  const dir = path.join(tmp, String(++serial));
  const file = userConfigPath(dir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(raw));
  let overlay = emptyOverlay(), commits = 0, silenced = false;
  const declared = () => applyOverlay(loadConfig({ agentDir: dir }).config, overlay).config;
  // The declaration is snapshotted at load time, like the host: an external file edit only becomes
  // visible after a successful reload. `runtimeGuard` models a host downgrade that never touches it.
  let declaration = structuredClone(declared());
  const current = () => { const config = declared(); return runtimeGuard ? runtimeGuard(config) : config; };
  const host = createSettingsHost({
    credentials, credentialsFor, openUrl,
    config: current, configLoad: () => loadConfig({ agentDir: dir }), agentDir: () => dir, declared: () => declaration,
    log: { log() {}, record() {} }, sessionId: () => "test", isSilenced: () => silenced,
    service: () => {
      if (!diagnosticService) throw new Error("Configuration operations must not access delivery service");
      return diagnosticService;
    },
    reload() { declaration = structuredClone(declared()); }, overlay: () => overlay,
    setOverlay(next) { overlay = next; commits++; declaration = structuredClone(declared()); },
    userRaw: () => readUserConfigRaw(dir).raw,
  });
  return { host, file, current, overlay: () => structuredClone(overlay), commits: () => commits,
    silence: () => { silenced = true; }, item: (id) => buildSettingItems(current()).find((item) => item.id === id) };
}
function step(name, run) { run(); passed++; console.log(`  ✓ ${name}`); }
try {
  step("An invalid custom mailbox is unavailable before activation and at delivery", () => {
    const options = { from: "sender@qq.com", to: ["valid@example.org", "bad"], transport: { type: "smtp", profile: "qq" } };
    const config = { ...defaultConfig(), channels: ["work"], providers: [{ id: "work", type: "email", enabled: true, options }] };
    assert.ok(validateEmailOptions(options));
    assert.equal(channelActivation(config, "work", true).kind, "blocked");
    assert.equal(controlStatus(config, { restrictions: [], hasCredential: true }).tone, "error");
  });
  step("Account targets replace rather than merge; a pending connection cannot cross a host change", () => {
    const vault = new Map();
    const creds = target => createQqCredentials({
      get: () => vault.get(target.host), set: value => vault.set(target.host, value),
    }, () => undefined);
    const h = harness({}, undefined, undefined, undefined, undefined, creds);
    const relay = { type: "smtp", profile: "custom", host: "smtp.example.org", port: 587, security: "starttls", username: "service" };
    assert.equal(h.host.configureEmail("work", { ...relay, pass: "private-test" }, true).ok, false);
    assert.equal(h.host.configureEmail("work", relay, true).ok, true);
    assert.equal(h.host.configureEmail("work", relay, true).ok, false);
    const draft = h.host.prepareCredentialSave("work", "sender@example.com");
    assert.equal(draft.kind, "direct");
    const moved = { ...relay, host: "moved.example.org" };
    assert.ok(h.host.configureEmail("work", moved, false).ok);
    assert.equal(h.host.completeConnection(draft, "private-test", "sender@example.com", "work").ok, false);
    assert.equal(vault.size, 0);
    const plan = h.host.prepareCredentialSave("work", "sender@example.com");
    assert.ok(h.host.completeConnection(plan, "private-test", "sender@example.com", "work").ok);
    assert.equal(h.host.credentialState("work").state, "configured");
    const restored = overlayFromEntry(overlayEntryData("test", h.overlay(), 0));
    assert.deepEqual(applyOverlay(defaultConfig(), restored).config, h.current());
    assert.ok(h.host.saveChanges([h.item("provider:work:transport"), h.item("provider:work:from")]).ok);
    assert.equal(loadConfig({ agentDir: path.dirname(path.dirname(h.file)) }).config.providers.find(p => p.id === "terminal").enabled, true);
    assert.ok(h.host.configureEmail("work", { type: "smtp", profile: "163" }, false).ok);
    assert.deepEqual(h.item("provider:work:transport").read(h.current()), { type: "smtp", profile: "163" });
    assert.equal(h.host.credentialState("work").state, "missing");
    assert.doesNotMatch(JSON.stringify([h.host.userRaw(), h.overlay(), restored]), /private-test/);
  });
  for (const behavior of ["absent", "opens", "unavailable", "throws"]) {
    const opened = [];
    const h = harness({}, undefined, behavior === "absent" ? undefined : async (url) => {
      opened.push(url);
      if (behavior === "throws") throw new Error("fake-url-private");
      return behavior === "opens";
    });
    const results = [await h.host.openQqSettings(), await h.host.openQqSettings("help")];
    assert.deepEqual(opened, behavior === "absent" ? [] : ["https://mail.qq.com/", "https://help.mail.qq.com/detail/106/985"]);
    for (const result of results) {
      assert.equal(result.ok, behavior === "absent" || behavior === "opens");
      assert.match(result.message, behavior === "opens" ? /已请求打开官方链接/ : /请复制页面上的官方链接/);
      assert.doesNotMatch(JSON.stringify(result), /fake-url-private/);
    }
    assert.equal(h.commits(), 0);
  }
  passed++; console.log("  ✓ Optional host browser receives only the two official URLs; copy-only and failed hosts retain manual input");
  step("Environment status and diagnostics never read a local selection unless explicitly requested", () => {
    let injected;
    const credentials = createQqCredentials({}, () => injected, {
      current: () => assert.fail("must not inspect local selection"),
      select: () => assert.fail("must not change local selection"),
    });
    const diagnosticService = { isQuietHours: () => false, snapshot: () => ({ byProvider: {} }) };
    for (const [value, expected] of [["fixture-code", /由启动环境提供/], ["fixture invalid", /环境注入授权码无效/]]) {
      injected = value;
      const h = harness({}, credentials, undefined, undefined, diagnosticService);
      const lines = h.host.statusLines().join("\n");
      assert.match(lines, expected);
      assert.doesNotMatch(lines, /fixture|凭据存储方式/);
      assert.equal(h.host.prepareCredentialSave().kind, "blocked");
      assert.equal(h.commits(), 0);
    }
  });
  step("Unused channel activation is one session transaction, with explicit unified-selection impact", () => {
    const h = harness({ channels: [], providers: [{ id: "terminal", type: "terminal", enabled: false }], rules: { runFailed: { channels: [] } } });
    const before = fs.readFileSync(h.file, "utf8"), rules = structuredClone(h.current().rules);
    assert.deepEqual(h.host.channelActivation("terminal"), { kind: "ready", addUnified: true });
    assert.equal(h.commits(), 0);
    assert.equal(h.host.enableChannel("terminal").ok, false);
    assert.equal(h.host.enableChannel("terminal", true).ok, true);
    assert.equal(h.commits(), 1);
    assert.deepEqual(h.current().channels, ["terminal"]);
    assert.equal(h.current().providers.find((provider) => provider.id === "terminal").enabled, true);
    assert.deepEqual(h.current().rules, rules);
    assert.equal(fs.readFileSync(h.file, "utf8"), before);
  });
  step("Even a disabled rule reference prevents silently joining unified destinations", () => {
    const h = harness({ channels: [], providers: [{ id: "terminal", type: "terminal", enabled: false }],
      rules: { runFailed: { enabled: false, channels: ["terminal"] } } });
    assert.deepEqual(h.host.channelActivation("terminal"), { kind: "ready", addUnified: false });
    assert.equal(h.host.enableChannel("terminal").ok, true);
    assert.deepEqual(h.current().channels, []);
    assert.deepEqual(h.current().rules.runFailed.channels, ["terminal"]);
    assert.equal(h.current().rules.runFailed.enabled, false);
    h.host.saveDefault(h.item("provider:terminal"));
    assert.equal(h.host.userRaw().providers[0].enabled, true);
    assert.deepEqual(h.host.userRaw().channels, []);
  });
  step("Commit rechecks forced silence and unavailable channels, leaving the overlay untouched", () => {
    const h = harness({ channels: [], providers: [{ id: "terminal", type: "terminal", enabled: false }] });
    assert.equal(h.host.channelActivation("terminal").kind, "ready");
    h.silence();
    assert.equal(h.host.enableChannel("terminal").ok, false);
    assert.equal(h.commits(), 0);
    assert.deepEqual(h.overlay(), emptyOverlay());
    const invalid = harness({ providers: [{ id: "hook", type: "webhook", enabled: false }] });
    assert.equal(invalid.host.channelActivation("hook").kind, "blocked");
    assert.equal(invalid.host.enableChannel("hook").ok, false);
    assert.equal(invalid.host.enableChannel("missing").ok, false);
    assert.equal(invalid.commits(), 0);
  });
  step("Email prerequisite changes between planning and commit cannot open a channel", () => {
    const h = harness({ channels: [], providers: [{ id: "email", type: "email", enabled: false,
      options: { from: "fake@qq.com", to: ["reader@example.com"] } }] });
    process.env.PI_NOTIFY_QQ_SMTP_AUTH_CODE = "fake-test-only";
    assert.deepEqual(h.host.channelActivation("email"), { kind: "ready", addUnified: true });
    delete process.env.PI_NOTIFY_QQ_SMTP_AUTH_CODE;
    assert.deepEqual(h.host.channelActivation("email"), { kind: "email", field: "credential" });
    const result = h.host.enableChannel("email");
    assert.equal(result.ok, false);
    assert.equal(result.feedback.next, "email");
    assert.equal(h.commits(), 0);
    assert.doesNotMatch(JSON.stringify(h.overlay()) + JSON.stringify(h.host.userRaw()), /fake-test-only/);
  });
  step("Disabling an incomplete email channel needs no activation prerequisites and preserves routing", () => {
    const h = harness({ channels: ["email"], providers: [{ id: "email", type: "email", enabled: true }],
      rules: { runFailed: { channels: ["email"] } } });
    const before = fs.readFileSync(h.file, "utf8"), rules = structuredClone(h.current().rules);
    assert.equal(h.host.setValue(h.item("provider:email"), false).ok, true);
    assert.equal(h.commits(), 1);
    assert.equal(h.current().providers.find((provider) => provider.id === "email").enabled, false);
    assert.deepEqual(h.current().channels, ["email"]);
    assert.deepEqual(h.current().rules, rules);
    assert.equal(fs.readFileSync(h.file, "utf8"), before);
    assert.deepEqual(h.host.channelActivation("email"), { kind: "email", field: "from" });
    assert.equal(h.host.enableChannel("email").ok, false);
    assert.equal(h.commits(), 1);
  });
  step("Email confirmation uses live rules, destinations, credentials and silence rather than replaying an old patch", () => {
    const credentials = createQqCredentials({ get: () => "test-code" }, () => undefined);
    const raw = { channels: ["terminal"], providers: [{ id: "email", type: "email", enabled: false,
      options: { from: "sender@qq.com", to: ["reader@example.com"] } }], rules: { runAborted: { enabled: false, channels: ["email"] } } };
    for (const change of ["custom", "disabled", "used", "destinations", "silenced"]) {
      const h = harness(raw, credentials);
      assert.deepEqual(h.host.channelActivation("email"), { kind: "ready", addUnified: true });
      const rules = Object.keys(h.current().rules);
      if (change === "custom") {
        for (const key of rules) h.host.setValue(h.item(`rules.${key}.channels`), []);
      } else if (change === "disabled") {
        for (const key of rules) h.host.setValue(h.item(`rules.${key}.enabled`), false);
      } else if (change === "used") h.host.setValue(h.item("rules.runFailed.channels"), ["email"]);
      else if (change === "destinations") h.host.setValue(h.item("channels"), []);
      else h.silence();
      const before = h.overlay();
      const result = h.host.enableChannel("email", true);
      if (change === "used" || change === "destinations") {
        assert.equal(result.ok, true);
        assert.deepEqual(h.current().channels, change === "used" ? ["terminal"] : ["email"]);
      } else {
        assert.equal(result.ok, false);
        assert.deepEqual(h.overlay(), before);
      }
    }
  });
  step("Every email enable entry checks prerequisites; destination edits never open gates", () => {
    const options = { from: "fake@qq.com", to: ["reader@example.com"] };
    for (const state of ["missing", "unavailable", "read-failed"]) {
      const credentials = createQqCredentials({ check() {}, get() {
        if (state === "unavailable") throw new CredentialStoreError("service_unavailable", "connect");
        if (state === "read-failed") throw new Error("fake-private");
      }, set() {}, delete() {} }, () => undefined);
      const h = harness({ channels: [], providers: [{ id: "email", type: "email", enabled: false, options }] }, credentials);
      for (const result of [h.host.enableChannel("email"), h.host.setValue(h.item("provider:email"), true)]) {
        assert.equal(result.ok, false); assert.equal(result.feedback.next, "email");
        assert.match(result.message, state === "missing" ? /未配置授权码/ : state === "unavailable" ? /系统凭据服务不可用/ : /读取失败/);
        assert.doesNotMatch(JSON.stringify(result), /fake-private/);
      }
      assert.equal(h.commits(), 0);
      assert.equal(h.host.setValue(h.item("channels"), ["email"]).ok, true);
      assert.equal(h.host.setValue(h.item("rules.runFailed.channels"), ["email"]).ok, true);
      assert.equal(h.current().providers.find((p) => p.id === "email").enabled, false);
      assert.deepEqual(h.current().rules.runFailed.channels, ["email"]);
      const raw = { channels: [], providers: [{ id: "email", type: "email", enabled: true, options }] };
      fs.writeFileSync(h.file, JSON.stringify(raw));
      // Explicitly pin the old off gate before following a newly-enabled user default.
      h.host.setValue(h.item("provider:email"), false);
      assert.equal(h.host.followUserDefault(h.item("provider:email")).ok, false);
      assert.equal(h.current().providers.find((p) => p.id === "email").enabled, false);
      const paused = harness({ ...raw, enabled: false }, credentials);
      assert.equal(paused.host.restoreBuiltinDefault(paused.item("enabled")).ok, false);
      assert.equal(paused.current().enabled, false);
      assert.equal(paused.host.restoreBuiltinDefault(paused.item("provider:email")).ok, true, "restoring built-in email gate always closes it");
      assert.deepEqual(paused.current().channels, []);
    }
  });
  step("Enable/disable/restore defaults preserve all email routes and do not access delivery service", () => {
    let value;
    const credentials = createQqCredentials({ status: () => ({ available: true }), get: () => value, set: (next) => { value = next; }, delete: () => { value = undefined; } }, () => undefined);
    const h = harness({ channels: [], providers: [{ id: "email", type: "email", enabled: false,
      options: { from: "fake@qq.com", to: ["reader@example.com"] } }], rules: { runFailed: { channels: ["email"], enabled: false } } }, credentials);
    const routes = structuredClone(h.current().rules);
    assert.equal(h.host.saveCredential("fake-new").ok, true);
    assert.equal(h.current().providers.find((p) => p.id === "email").enabled, false);
    assert.equal(h.host.enableChannel("email").ok, false);
    assert.equal(h.host.enableChannel("email", true).ok, true);
    assert.deepEqual(h.current().channels, ["email"]);
    for (let i = 0; i < 2; i++) {
      assert.equal(h.host.enableChannel("email").ok, true);
      assert.equal(h.host.setValue(h.item("provider:email"), false).ok, true);
    }
    assert.equal(h.host.deleteCredential().ok, true);
    assert.equal(h.host.enableChannel("email").ok, false);
    assert.equal(h.host.restoreBuiltinDefault(h.item("channels")).ok, true);
    assert.deepEqual(h.current().rules, routes);
    assert.doesNotMatch(JSON.stringify(h.overlay()) + fs.readFileSync(h.file, "utf8"), /fake-new/);
  });
  step("Following email defaults rejects missing addresses and invalid credentials without changing either layer", () => {
    for (const missing of ["from", "to", "credential"]) {
      const options = { from: "fake@qq.com", to: ["reader@example.com"] };
      if (missing === "from") options.from = "";
      if (missing === "to") options.to = [];
      const credentials = createQqCredentials({ check() {}, get: () => "fake-only", set() {}, delete() {} },
        () => missing === "credential" ? "invalid\ncode" : undefined);
      const h = harness({ channels: [], providers: [{ id: "email", type: "email", enabled: true, options }],
        rules: { runFailed: { channels: ["email"], enabled: false } } }, credentials);
      const item = h.item("provider:email");
      assert.equal(h.host.setValue(item, false).ok, true);
      const before = h.overlay(), file = fs.readFileSync(h.file, "utf8"), commits = h.commits();
      const result = h.host.followUserDefault(item);
      assert.equal(result.ok, false);
      assert.equal(result.feedback.next, "email");
      assert.match(result.message, missing === "from" ? /发件/ : missing === "to" ? /收件/ : /授权码无效/);
      assert.deepEqual(h.overlay(), before);
      assert.equal(h.commits(), commits);
      assert.equal(fs.readFileSync(h.file, "utf8"), file);
      assert.doesNotMatch(JSON.stringify(result), /invalid|code/);
    }
  });
  step("All channel writes share availability checks; a/d rejection leaves defaults, overlay and routes intact", () => {
    for (const provider of [{ id: "hook", type: "webhook", options: {} }, { id: "custom", type: "unregistered", options: {} }]) {
      const h = harness({ channels: [], providers: [{ ...provider, enabled: true }], rules: { runFailed: { channels: [provider.id] } } });
      const item = h.item(`provider:${provider.id}`);
      assert.equal(h.host.setValue(item, false).ok, true);
      const before = h.overlay(), file = fs.readFileSync(h.file, "utf8"), commits = h.commits();
      assert.equal(h.host.channelActivation(provider.id).kind, "blocked");
      for (const result of [h.host.setValue(item, true), h.host.followUserDefault(item), h.host.restoreBuiltinDefault(item)]) {
        assert.equal(result.ok, false); assert.match(result.message, /不可用/);
      }
      assert.deepEqual(h.overlay(), before); assert.equal(h.commits(), commits);
      assert.equal(fs.readFileSync(h.file, "utf8"), file);
      assert.deepEqual(h.current().channels, []);
      assert.deepEqual(h.current().rules.runFailed.channels, [provider.id]);
    }
  });
  step("a follows the latest target, rechecks changed prerequisites and clears only the selected gate", () => {
    let code = "fake-only";
    const credentials = createQqCredentials({ check() {}, get: () => code, set() {}, delete() {} }, () => undefined);
    const raw = { channels: [], providers: [{ id: "email", type: "email", enabled: true,
      options: { from: "fake@qq.com", to: ["reader@example.com"] } }], rules: { runFailed: { channels: ["email"], enabled: false } } };
    const h = harness(raw, credentials), item = h.item("provider:email");
    h.host.setValue(h.item("content.mode"), "full");
    h.host.setValue(item, false);
    const before = h.overlay(), file = fs.readFileSync(h.file, "utf8");
    assert.equal(h.host.channelActivation("email").kind, "ready");
    code = undefined;
    assert.equal(h.host.followUserDefault(item).ok, false);
    assert.deepEqual(h.overlay(), before);
    code = "fake-only";
    raw.providers[0].options.to = [];
    fs.writeFileSync(h.file, JSON.stringify(raw));
    assert.match(h.host.followUserDefault(item).message, /收件/);
    assert.deepEqual(h.overlay(), before);
    fs.writeFileSync(h.file, file);
    assert.equal(h.host.followUserDefault(item).ok, true);
    const expected = structuredClone(before); delete expected.providers.email;
    assert.deepEqual(h.overlay(), expected);
    assert.deepEqual(h.current().channels, []); assert.deepEqual(h.current().rules.runFailed.channels, ["email"]);
    assert.equal(h.current().rules.runFailed.enabled, false);
    assert.equal(fs.readFileSync(h.file, "utf8"), file);
    // An already-open gate is not an activation, even if credentials have disappeared.
    code = undefined;
    assert.equal(h.host.followUserDefault(item).ok, true);
    // A changed default now closes the gate. No credential lookup is needed.
    code = "fake-only";
    assert.equal(h.host.setValue(item, true).ok, true);
    code = undefined;
    raw.providers[0].enabled = false;
    fs.writeFileSync(h.file, JSON.stringify(raw));
    credentials.status = () => { throw new Error("Closing must not inspect credentials"); };
    assert.equal(h.host.followUserDefault(item).ok, true);
    assert.equal(h.current().providers.find((p) => p.id === "email").enabled, false);
  });
  step("Runtime email downgrade never blocks an unrelated restore, reload or setting change", () => {
    const options = { from: "fake@qq.com", to: ["reader@example.com"] };
    const credentials = createQqCredentials({ check() {}, get: () => undefined, set() {}, delete() {} }, () => undefined);
    // The host guard only closes the runtime copy when the credential is missing; the file keeps declaring it on.
    const guard = (config) => ({ ...config, providers: config.providers.map((provider) =>
      provider.id === "email" ? { ...provider, enabled: false } : provider) });
    const raw = { channels: [], providers: [{ id: "email", type: "email", enabled: true, options }], content: { mode: "full" } };
    const h = harness(raw, credentials, undefined, guard);
    const emailEnabled = () => h.current().providers.find((provider) => provider.id === "email").enabled;
    assert.equal(emailEnabled(), false, "runtime email must start closed");
    assert.equal(h.host.reload().ok, true, "reloading the same declaration must not look like an activation");
    // Enter on an unrelated field, then “a”: drop only this conversation's value.
    assert.equal(h.host.setValue(h.item("content.mode"), "brief").ok, true);
    assert.equal(h.host.followUserDefault(h.item("content.mode")).ok, true);
    assert.equal(h.current().content.mode, "full");
    assert.equal(emailEnabled(), false, "email must stay unavailable after following an unrelated default");
    // “d”: restore the built-in default of another unrelated field.
    assert.equal(h.host.setValue(h.item("content.mode"), "brief").ok, true);
    assert.equal(h.host.setValue(h.item("quietHours.enabled"), true).ok, true);
    assert.equal(h.host.restoreBuiltinDefault(h.item("content.mode")).ok, true);
    assert.equal(h.host.userRaw().content?.mode, undefined);
    assert.equal(h.current().content.mode, "brief");
    assert.equal(h.current().quietHours.enabled, true);
    assert.equal(emailEnabled(), false, "email must stay unavailable after restoring an unrelated built-in default");
    // A real activation still asks for the credential, and a changed declaration still guards a reload.
    assert.equal(h.host.setValue(h.item("provider:email"), false).ok, true);
    assert.equal(h.host.followUserDefault(h.item("provider:email")).ok, false);
    const reopened = harness({ ...raw, providers: [{ ...raw.providers[0], enabled: false }] }, credentials);
    fs.writeFileSync(reopened.file, JSON.stringify(raw));
    const blocked = reopened.host.reload();
    assert.equal(blocked.ok, false, "a file edit that opens email still needs a credential");
    assert.match(blocked.message, /授权码/);
    assert.equal(reopened.host.userRaw().providers[0].enabled, true, "only the activation is blocked, never the file");
  });
  step("d validates the real post-delete gate and keeps sparse persistence and unrelated overlay semantics", () => {
    const h = harness({ channels: [], providers: [{ id: "custom", type: "debug", enabled: false, options: { label: "keep" } }],
      content: { mode: "full" }, rules: { runFailed: { channels: [], enabled: false } } });
    const item = h.item("provider:custom");
    h.host.setValue(item, false);
    h.host.setValue(h.item("content.mode"), "brief");
    const before = h.overlay();
    assert.equal(h.host.restoreBuiltinDefault(item).ok, true);
    const expected = structuredClone(before); delete expected.providers.custom;
    assert.deepEqual(h.overlay(), expected);
    assert.deepEqual(h.host.userRaw(), { channels: [], providers: [{ id: "custom", type: "debug", options: { label: "keep" } }],
      content: { mode: "full" }, rules: { runFailed: { channels: [], enabled: false } } });
    assert.equal(h.current().providers[0].enabled, true);
    assert.deepEqual(h.current().channels, []); assert.deepEqual(h.current().rules.runFailed.channels, []);
    const silenced = harness({ providers: [{ id: "terminal", type: "terminal", enabled: false }] });
    silenced.host.setValue(silenced.item("provider:terminal"), false); silenced.silence();
    const file = fs.readFileSync(silenced.file, "utf8");
    assert.equal(silenced.host.followUserDefault(silenced.item("provider:terminal")).ok, true, "default remains off");
    const overlay = silenced.overlay();
    assert.equal(silenced.host.restoreBuiltinDefault(silenced.item("provider:terminal")).ok, false);
    assert.deepEqual(silenced.overlay(), overlay);
    assert.equal(fs.readFileSync(silenced.file, "utf8"), file);
    assert.equal(silenced.current().providers[0].enabled, false);
    // Restoring the master default keeps its existing persistence semantics under silence.
    const master = harness({ enabled: false }); master.silence();
    assert.equal(master.host.restoreBuiltinDefault(master.item("enabled")).ok, true);
    assert.equal(master.host.userRaw().enabled, undefined);
  });
  step("Restoration checks only opening gates, even when d would leave the sparse file unchanged", () => {
    const credentials = createQqCredentials({ status() { throw new Error("Unrelated or closing gates must not inspect credentials"); },
      get() {}, set() {}, delete() {} }, () => undefined);
    const h = harness({ providers: [{ id: "custom", type: "unregistered" }] }, credentials), item = h.item("provider:custom");
    assert.equal(h.host.followUserDefault(item).ok, true, "already-open gate needs no activation check");
    assert.equal(h.host.restoreBuiltinDefault(item).ok, true, "same state, no disk write needed");
    assert.equal(h.host.setValue(item, false).ok, true);
    const overlay = h.overlay(), file = fs.readFileSync(h.file, "utf8");
    assert.equal(h.host.restoreBuiltinDefault(item).ok, false, "preflight still runs if the default is already absent");
    assert.deepEqual(h.overlay(), overlay); assert.equal(fs.readFileSync(h.file, "utf8"), file);
    const email = harness({ providers: [{ id: "email", type: "email", enabled: true }] }, credentials);
    assert.equal(email.host.restoreBuiltinDefault(email.item("provider:email")).ok, true, "built-in email default closes the gate");
    assert.equal(email.current().providers.find((p) => p.id === "email").enabled, false);
    const terminal = harness({ providers: [{ id: "terminal", type: "terminal", enabled: false }] }, credentials);
    assert.equal(terminal.host.restoreBuiltinDefault(terminal.item("provider:terminal")).ok, true, "other channels do not read email credentials");
  });
  step("授权身份变更关闭当前和默认开关，单项保存不夹带其他字段，重新确认仅适用于完整目标", () => {
    const credentials = createQqCredentials({ check() {}, get: () => "fake-only", set() {}, delete() {} }, () => undefined);
    const transport = { type: "smtp", profile: "custom", host: "smtp.example.org", port: 465, security: "tls", username: "bot" };
    const options = { from: "a@example.org", to: ["reader@example.org"], transport };
    const raw = { channels: ["work"], providers: [{ id: "work", type: "email", options }] };
    for (const change of [{ from: "b@example.org" }, { host: "other.example.org" }, { port: 587 }, { security: "starttls" }, { username: "other" }]) {
      const h = harness(raw, credentials);
      const field = h.item(change.from ? "provider:work:from" : "provider:work:transport");
      const changed = change.from ? change : { transport: { ...transport, ...change } };
      assert.ok(h.host.setValue(h.item("provider:work:to"), ["other@example.org"]).ok);
      assert.ok(h.host.emailDeclaredEnabled("work"));
      const edit = change.from ? h.host.setValue(field, change.from) : h.host.configureEmail("work", changed.transport, false);
      assert.ok(edit.ok);
      assert.equal(h.host.emailDeclaredEnabled("work"), false);
      assert.ok(h.host.saveDefault(field).ok);
      assert.deepEqual(h.host.userRaw().providers, [{ ...raw.providers[0], enabled: false, options: { ...options, ...changed } }]);
      assert.equal(harness(h.host.userRaw(), credentials).host.emailDeclaredEnabled("work"), false);
    }
    const h = harness(raw, credentials);
    assert.ok(h.host.configureEmail("work", { ...transport, host: "SMTP.EXAMPLE.ORG" }, false).ok);
    assert.ok(h.host.emailDeclaredEnabled("work"), "仅规范化主机名不改变身份");
    const sender = h.item("provider:work:from");
    const server = h.item("provider:work:transport");
    assert.ok(h.host.setValue(sender, "b@example.org").ok);
    assert.ok(h.host.configureEmail("work", { ...transport, username: "other" }, false).ok);
    assert.ok(h.host.enableChannel("work").ok);
    assert.ok(h.host.saveDefault(server).ok);
    assert.equal(h.host.userRaw().providers[0].enabled, false, "磁盘上的混合目标未经确认");
    assert.equal(h.host.saveDefault(h.item("provider:work")).ok, false, "只保存开关不能启用混合目标");
    assert.equal(h.host.userRaw().providers[0].enabled, false);
    assert.ok(h.host.saveChanges([h.item("provider:work"), sender]).ok);
    assert.ok(harness(h.host.userRaw(), credentials).host.emailDeclaredEnabled("work"));
  });
  step("会话开启按最终授权身份逐邮箱生效，重读和无关保存不能把旧确认绑定给新账号", () => {
    const credentials = createQqCredentials({ check() {}, get: () => "fixture-only", set() {}, delete() {} }, () => undefined);
    const transport = { type: "smtp", profile: "custom", host: "relay.example.org", port: 465, security: "tls" };
    const options = { from: "sender@example.org", to: ["reader@example.org"], transport };
    const raw = { channels: ["work", "backup"], providers: ["work", "backup"].map(id => ({ id, type: "email", enabled: false, options })) };
    const h = harness(raw, credentials);
    assert.ok(h.host.enableChannel("work").ok);
    assert.ok(h.host.setValue(h.item("provider:backup"), true).ok);
    for (const changed of [{ from: "another@example.org" }, ...[{ host: "other.example.org" }, { port: 587 }, { security: "starttls" }, { username: "bot" }]
      .map(fields => ({ transport: { ...transport, ...fields } }))]) {
      const disk = structuredClone(raw);
      disk.providers[0].options = { ...options, ...changed };
      fs.writeFileSync(h.file, JSON.stringify(disk));
      assert.ok(h.host.reload().ok);
      assert.equal(h.host.emailDeclaredEnabled("work"), false);
      assert.equal(h.host.emailDeclaredEnabled("backup"), true);
      assert.ok(h.host.setValue(h.item("content.mode"), "full").ok);
      assert.ok(h.host.saveDefault(h.item("content.mode")).ok);
      assert.equal(h.host.emailDeclaredEnabled("work"), false);
      assert.deepEqual(h.host.userRaw().providers, disk.providers);
    }
    const equivalent = structuredClone(raw);
    equivalent.providers[0].options = { ...options, transport: { ...transport, username: options.from } };
    fs.writeFileSync(h.file, JSON.stringify(equivalent));
    assert.ok(h.host.reload().ok);
    assert.equal(h.host.emailDeclaredEnabled("work"), true);
    assert.ok(h.host.followUserDefault(h.item("provider:work")).ok);
    assert.equal(h.host.emailDeclaredEnabled("work"), false);
    assert.equal(h.overlay().providers.work, undefined);
  });
  step("恢复或保存开关不能把会话邮箱的授权转交给磁盘上的另一账号", () => {
    const credentials = createQqCredentials({ check() {}, get: () => "fixture-only", set() {}, delete() {} }, () => undefined);
    const options = { from: "a@example.org", to: ["reader@example.org"], transport: { type: "smtp", profile: "163" } };
    const raw = { channels: ["work"], providers: [{ id: "work", type: "email", enabled: false, options }] };
    const h = harness(raw, credentials);
    const gate = h.item("provider:work");
    assert.ok(h.host.setValue(h.item("provider:work:from"), "b@example.org").ok);
    assert.ok(h.host.enableChannel("work").ok);
    assert.equal(h.host.saveDefault(gate).ok, false);
    assert.equal(h.host.restoreBuiltinDefault(gate).ok, false);
    assert.deepEqual(h.host.userRaw(), raw);
    assert.equal(h.host.emailDeclaredEnabled("work"), true);
    assert.ok(h.host.followUserDefault(gate).ok);
    raw.providers[0].enabled = true;
    fs.writeFileSync(h.file, JSON.stringify(raw));
    assert.ok(h.host.reload().ok);
    assert.equal(h.host.emailDeclaredEnabled("work"), false, "磁盘开启的是 a，会话覆盖为 b，不能借用默认开关");
  });
  step("恢复默认发件人或内置服务商不能沿用另一目标的启用确认", () => {
    const options = { from: "a@example.org", to: ["reader@example.org"], transport: { type: "smtp", profile: "163" } };
    const credentials = createQqCredentials({ check() {}, get: () => "fake-only", set() {}, delete() {} }, () => undefined);
    const h = harness({ channels: ["email"], providers: [{ id: "email", type: "email", enabled: true, options }] }, credentials);
    const sender = h.item("provider:email:from");
    assert.ok(h.host.setValue(sender, "b@example.org").ok);
    assert.ok(h.host.enableChannel("email").ok);
    assert.ok(h.host.followUserDefault(sender).ok);
    assert.equal(h.host.emailDeclaredEnabled(), false);
    assert.ok(h.host.enableChannel("email").ok);
    assert.ok(h.host.restoreBuiltinDefault(h.item("provider:email:transport")).ok);
    assert.equal(h.host.emailDeclaredEnabled(), false);
    assert.equal(h.host.userRaw().providers[0].enabled, false);
    assert.equal(h.host.userRaw().providers[0].options.transport, undefined);
    const sparse = harness({ providers: [{ id: "email", type: "email", enabled: true, options: { transport: options.transport } }] }, credentials);
    assert.ok(sparse.host.restoreBuiltinDefault(sparse.item("provider:email:transport")).ok);
    assert.deepEqual(sparse.host.userRaw().providers, [{ id: "email", type: "email", enabled: false }]);
  });
  step("单项路由保存不引用只在会话中新增的账号，保留原有未知渠道", () => {
    const h = harness({ channels: ["legacy", "terminal"] });
    assert.ok(h.host.configureEmail("work", { type: "smtp", profile: "163" }, true).ok);
    for (const id of ["channels", "rules.runCompleted.channels"]) {
      const item = h.item(id);
      assert.ok(h.host.setValue(item, ["terminal", "work"]).ok);
      assert.equal(h.host.saveDefault(item).ok, false);
      assert.deepEqual(h.host.userRaw(), { channels: ["legacy", "terminal"] });
    }
    assert.ok(h.host.setValue(h.item("channels"), ["legacy", "email"]).ok);
    assert.ok(h.host.saveDefault(h.item("channels")).ok);
    assert.deepEqual(h.host.userRaw().channels, ["legacy", "email"]);
  });
  step("Email gate single-save snapshots no addresses, credentials, routing or unrelated session values", () => {
    const credentials = createQqCredentials({ check() {}, get: () => "fake-save-only", set() {}, delete() {} }, () => undefined);
    const h = harness({}, credentials);
    for (const [id, value] of [["provider:email:from", "fake@qq.com"], ["provider:email:to", ["reader@example.com"]],
      ["provider:email", true], ["channels", ["email"]], ["rules.runFailed.channels", []], ["content.mode", "full"]]) {
      assert.equal(h.host.setValue(h.item(id), value).ok, true);
    }
    const overlay = h.overlay();
    assert.equal(h.host.saveDefault(h.item("provider:email")).ok, true);
    assert.deepEqual(h.host.userRaw(), { providers: [{ id: "email", type: "email", enabled: true }] });
    assert.deepEqual(h.overlay(), overlay);
    assert.doesNotMatch(fs.readFileSync(h.file, "utf8"), /fake-save-only|fake@qq|reader|channels|content/);
  });
  step("Content preview follows the active mode; saving full is explicit and reversible", () => {
    const h = harness({ content: { includeAssistantExcerpt: true } });
    const item = h.item("content.mode");
    const brief = h.host.preview().lines.join("\n");
    assert.match(brief, /已完成 \[2分35秒，\$0\.0246\] - 示例会话/);
    assert.doesNotMatch(brief, /已添加回归测试|当前上下文|Agent回复/);
    assert.equal(h.host.setValue(item, "full").ok, true);
    assert.equal(h.host.userRaw().content.mode, undefined);
    const full = h.host.preview().lines.join("\n");
    assert.match(full, /仅邮箱追加以下内容：\n当前上下文已使用 42%\n\nAgent回复\n\n已修复登录问题。\n\n- 已添加回归测试。/);
    assert.equal(h.host.saveDefault(item).ok, true);
    assert.deepEqual(h.host.userRaw().content, { mode: "full" });
    assert.equal(h.host.restoreBuiltinDefault(item).ok, true);
    assert.equal(h.current().content.mode, "brief");
  });
  step("The same credential core serves a settings host and a plain non-Pi host", () => {
    let value;
    const credentials = createQqCredentials({ status: () => ({ available: true }), get: () => value, set: (next) => { value = next; }, delete: () => { value = undefined; } }, () => undefined);
    const h = harness({}, credentials);
    const plainHost = { save: (text) => credentials.save(text), status: () => credentials.status(), remove: () => credentials.delete() };
    assert.equal(plainHost.save("fake-other-host").ok, true);
    assert.equal(h.host.credentialState().source, "vault");
    assert.equal(h.host.deleteCredential().ok, true);
    assert.equal(plainHost.status().state, "missing");
  });
  step("Failed atomic save/restore preserves session choices and malformed file bytes", () => {
    const h = harness({});
    const item = h.item("enabled");
    assert.equal(h.host.setValue(item, false).ok, true);
    const overlay = h.overlay();
    fs.writeFileSync(h.file, "{broken");
    assert.equal(h.host.saveDefault(item).ok, false);
    assert.equal(h.host.saveChanges([item]).ok, false);
    assert.equal(h.host.followUserDefault(item).ok, false);
    assert.equal(h.host.restoreBuiltinDefault(item).ok, false);
    assert.equal(fs.readFileSync(h.file, "utf8"), "{broken");
    assert.deepEqual(h.overlay(), overlay);
    fs.writeFileSync(h.file, "{}");
    assert.equal(h.host.saveDefault(item).ok, true);
    assert.deepEqual(h.host.userRaw(), { enabled: false });
    assert.equal(h.host.restoreBuiltinDefault(item).ok, true);
    assert.deepEqual(h.host.userRaw(), {});
    assert.deepEqual(h.overlay(), emptyOverlay());
  });
} finally {
  delete process.env.PI_NOTIFY_QQ_SMTP_AUTH_CODE;
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(`Settings actions: ${passed} passed`);
