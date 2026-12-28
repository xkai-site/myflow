import { newAccount } from "./fixtures/isolate-keyring.cjs";
import { credentialEnv } from "../src/mail/identity.ts";
import { resolveMailTarget } from "../src/mail/profiles.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire, syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { readSdkVersion, resolveSdkEntry, sdkUrl } from "./sdk-path.ts";

const PLUGIN_DIR = fileURLToPath(new URL("..", import.meta.url));
const PLUGIN_ENTRY = path.join(PLUGIN_DIR, "extensions", "index.ts");
const PROBE_ENTRY = path.join(PLUGIN_DIR, "test", "fixtures", "probe-ext.ts");
const BLOCKING_ENTRY = path.join(PLUGIN_DIR, "test", "fixtures", "blocking-ext.ts");
const DELIVERY_WORKER = path.join(PLUGIN_DIR, "src", "delivery-worker.ts");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-notify-host-"));
const BLOCK_MS = 1500;

// Process-wide fixed environment (the three per-host variables are set inside makeHost).
process.env.PI_OFFLINE = "1";
process.env.PI_SKIP_VERSION_CHECK = "1";
process.env.PROBE_BLOCK_MS = String(BLOCK_MS);
// Capture OSC output instead of allowing a real Windows toast.
process.env.PI_NOTIFY_CHANNEL = "osc777";
delete process.env.PI_NOTIFY_DISABLE;

// Network trap: any **external** access fails the regression, so being offline is enforced rather
// than assumed. Loopback is the exception: the webhook end-to-end assertion needs a local HTTP
// server, which uses no external network.
const requireForTest = createRequire(import.meta.url);
const { guardWorkerFork } = requireForTest("./fixtures/loopback-delivery.cjs");
const workerNetworkLog = path.join(TMP, "worker-network.jsonl");
const workerGuard = guardWorkerFork(workerNetworkLog);
const parentNetworkAttempts = [];
const networkAttempts = () => [...parentNetworkAttempts, ...readJsonl(workerNetworkLog)];
// Pi snapshots proxy addresses on import. ALL_PROXY rejects delivery even with NO_PROXY=*.
// The proxy contract below runs in a separate process with its own loopback proxy.
for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
  delete process.env[name];
}
process.env.NO_PROXY = process.env.no_proxy = "*";
const realFetch = globalThis.fetch;
const LOOPBACK_RE = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/;
globalThis.fetch = (input, init) => {
  const url = typeof input === "string" ? input : input?.url ?? String(input);
  if (LOOPBACK_RE.test(url)) return realFetch(input, init);
  parentNetworkAttempts.push(url);
  throw new Error(`回归脚本禁止外部网络访问: ${url}`);
};

// ---------------------------------------------------------------------------
// stdout: capture the notification sequences and keep them off the developer's screen
// ---------------------------------------------------------------------------

const stdoutChunks = [];
const realStdoutWrite = process.stdout.write.bind(process.stdout);
// Escapes are built with the RegExp constructor so no raw ESC/BEL control byte appears in this
// source file, where it would be invisible and easily damaged by an editor.
const OSC777_RE = new RegExp("\\u001b\\]777;notify;[^\\u0007]*\\u0007", "g");
const OSC99_RE = new RegExp("\\u001b\\]99;[^\\u0007]*\\u001b\\\\", "g");

process.stdout.write = (chunk, encoding, callback) => {
  if (typeof chunk !== "string") return realStdoutWrite(chunk, encoding, callback);
  stdoutChunks.push(chunk);
  const forwarded = chunk.replace(OSC777_RE, "").replace(OSC99_RE, "");
  if (forwarded.length === 0) {
    if (typeof encoding === "function") encoding();
    else if (typeof callback === "function") callback();
    return true;
  }
  return realStdoutWrite(forwarded, encoding, callback);
};

function setStdoutTTY(value) {
  Object.defineProperty(process.stdout, "isTTY", { value, configurable: true, writable: true });
}

let stdoutCursor = 0;
/** OSC notifications written since the previous call (777 and 99). */
function nextOscNotifications() {
  const text = stdoutChunks.join("");
  const delta = text.slice(stdoutCursor);
  stdoutCursor = text.length;
  return {
    osc777: delta.match(OSC777_RE) ?? [],
    osc99: delta.match(OSC99_RE) ?? [],
  };
}

setStdoutTTY(true);

const sdkEntry = resolveSdkEntry();
console.log(`Pi SDK ${readSdkVersion(sdkEntry)}: ${sdkEntry}`);
const sdk = await import(sdkUrl(sdkEntry));
const configModule = await import(pathToFileURL(path.join(PLUGIN_DIR, "src", "config.ts")).href);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  const text = fs.readFileSync(file, "utf8");
  if (text.trim() === "") return [];
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        throw new Error(`日志不是合法 JSONL: ${line.slice(0, 200)}`);
      }
    });
}

function cursor(reader) {
  let index = 0;
  return () => {
    const all = reader();
    const delta = all.slice(index);
    index = all.length;
    return delta;
  };
}

const events = (list) => list.map((row) => row.ev);
const deliveries = (list) => list.filter((row) => row.event === "delivery");

/** Extracts the body from a raw OSC 777 sequence, used to assert on body content. */
const OSC777_HEAD = new RegExp("^\\u001b\\]777;notify;");
const OSC777_TAIL = new RegExp("\\u0007$");
function oscTitle(sequence) {
  const inner = sequence.replace(OSC777_HEAD, "").replace(OSC777_TAIL, "");
  return inner.includes(";") ? inner.slice(0, inner.indexOf(";")) : inner;
}
function oscBody(sequence) {
  const inner = sequence.replace(OSC777_HEAD, "").replace(OSC777_TAIL, "");
  return inner.includes(";") ? inner.slice(inner.indexOf(";") + 1) : "";
}

/**
 * Waits for asynchronous delivery to land.
 *
 * This is not a lazy sleep: the `agent_settled` handler only enqueues, and delivery happens in a
 * separate task afterwards, so the log has to be given time to settle. The criterion is "the log
 * file has not grown for 100ms", with a 3s ceiling.
 */
async function waitForFileQuiet(file) {
  let size = fs.existsSync(file) ? fs.statSync(file).size : 0;
  let stableSince = Date.now();
  const deadline = Date.now() + 3000;
  for (;;) {
    await sleep(25);
    const next = fs.existsSync(file) ? fs.statSync(file).size : 0;
    if (next !== size) {
      size = next;
      stableSince = Date.now();
      continue;
    }
    if (Date.now() - stableSince >= 100) return;
    if (Date.now() > deadline) return;
  }
}

/**
 * Waits for a probe event to appear.
 *
 * A tool failure has to happen while the run is still going: `PROBE_DELAY_MS` makes the fake provider
 * answer later, then `agent_start` is awaited and `tool_execution_end` is fed to the plugin while the
 * run is still active. Timing comes from the probe file, never from a sleep.
 */
async function waitForProbeEvent(host, ev, timeoutMs = 3000) {
  const count = () => readJsonl(host.probeFile).filter((row) => row.ev === ev).length;
  const before = count();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (count() > before) return;
    if (Date.now() > deadline) throw new Error(`等待探针事件超时: ${ev}`);
    await sleep(5);
  }
}

// A quiet log is not a delivery acknowledgement: DNS/transport startup can outlast
// the quiet interval. Wait for this run's receipts where the test asserts external IO.
async function promptForReceipts(host, count) {
  return host.during(async () => {
    const before = readJsonl(host.pluginFile).length;
    await host.session.prompt("offline delivery");
    const records = () => readJsonl(host.pluginFile).slice(before);
    // 预期静默却发生了提交时，等独立 Worker 完成，再检查 SMTP 并撤销测试环境。
    if (count === 0) {
      await host.drain();
      count = records().find(row => row.event === "submit")?.channels.length ?? 0;
    }
    const deadline = Date.now() + 5000;
    while (deliveries(records()).length < count && Date.now() < deadline) await sleep(25);
  });
}

function findBy(list, predicate, describe) {
  const found = list.find(predicate);
  assert.ok(found, `未找到期望的记录: ${describe}`);
  return found;
}

/** Time the real hook dispatch, not the SDK work or fixture drains around it. */
async function measureHook(host, type, run) {
  const runner = host.session.extensionRunner;
  const emit = runner.emit;
  const spans = [];
  runner.emit = (event) => {
    if (event.type !== type) return emit.call(runner, event);
    const start = performance.now();
    return emit.call(runner, event).finally(() => { spans.push({ start, end: performance.now() }); });
  };
  try {
    return { delta: await run(), spans };
  } finally {
    runner.emit = emit;
  }
}

let failures = 0;
async function step(name, run) {
  try {
    await run();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`  ✗ ${name}`);
    console.log(`    ${error?.message ?? error}`);
  }
}

/** Minimal `ExtensionUIContext` stub: the plugin only uses `notify`, but binding a UI is what triggers session_start. */
function stubUiContext(notices) {
  return {
    select: async () => undefined,
    confirm: async () => false,
    input: async () => undefined,
    editor: async () => undefined,
    notify: (message, type) => notices.push({ message: String(message), type: type ?? "info" }),
    onTerminalInput: () => () => {},
    setStatus: () => {},
    setWorkingMessage: () => {},
    setWorkingVisible: () => {},
    setWorkingIndicator: () => {},
    setHiddenThinkingLabel: () => {},
    setWidget: () => {},
    setFooter: () => {},
    setHeader: () => {},
    setTitle: () => {},
    // Default: nobody waits for the component unless a test drives it through `ui.custom`.
    custom: async () => undefined,
    pasteToEditor: () => {},
    getEditorText: () => "",
    setEditorText: () => {},
    getEditorComponent: () => undefined,
    setEditorComponent: () => {},
    getTheme: () => undefined,
    getAllThemes: () => [],
    setTheme: () => {},
    getToolsExpanded: () => false,
    setToolsExpanded: () => {},
    addAutocompleteProvider: () => {},
  };
}

/**
 * Drives `ctx.ui.custom()` headlessly: the settings UI is treated as an ordinary component fed with
 * real terminal bytes.
 *
 * The command layer hands `custom()` the focusable component; only the rendered result is observed
 * here. Key matching uses a minimal
 * stub; the real `matchesKey` behaviour is covered with the actual library in test/settings-ui.integration.mjs.
 */
const KEY_SEQUENCES = {
  "tui.select.up": ["\x1b[A", "\x1bOA"],
  "tui.select.down": ["\x1b[B", "\x1bOB"],
  "tui.select.confirm": ["\r", "\n"],
  "tui.select.cancel": ["\x1b"],
  "tui.select.pageUp": ["\x1b[5~"],
  "tui.select.pageDown": ["\x1b[6~"],
};

function createUiDriver() {
  const driver = {
    keys: [],
    renders: [],
    opened: false,
    setKeys(keys) { driver.keys = [...keys]; driver.renders = []; },
    get lastLines() { return driver.renders.at(-1) ?? []; },
    custom(factory) {
      driver.opened = true;
      const tui = { requestRender: () => {} };
      const theme = { fg: (_color, text) => text, bold: (text) => text };
      const keybindings = {
        matches: (data, id) => (KEY_SEQUENCES[id] ?? []).includes(data),
      };
      let result;
      const component = factory(tui, theme, keybindings, (value) => { result = value; });
      for (const key of driver.keys) {
        if (typeof key === "object") {
          const focused = () => component.render(80).find((line) => line.startsWith("→ "))?.slice(2).trim();
          for (let n = 0; n < 24; n++) component.handleInput(K.up);
          for (let n = 0; n < 24; n++) {
            const label = focused();
            if (label === key.row || label?.startsWith(key.row + "  ") || label?.startsWith(key.row + " ›")) break;
            component.handleInput(K.down);
          }
          assert.ok(focused()?.startsWith(key.row), `未找到 ${key.row}: ${component.render(80).join("\n")}`);
        } else component.handleInput(key);
        driver.renders.push(component.render(80));
      }
      return Promise.resolve(result);
    },
  };
  return driver;
}

async function makeHost({ label, extensions, projectTrusted = true, userConfig, mode = "print", ui = {}, driver, retry, compaction, persisted = false, noTools = "all" }) {
  const root = path.join(TMP, label);
  const agentDir = path.join(root, "agent");
  const probeFile = path.join(root, "probe.jsonl");
  const pluginFile = path.join(root, "plugin.jsonl");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, "models.json"), JSON.stringify({ providers: {} }));
  fs.writeFileSync(probeFile, "");
  fs.writeFileSync(pluginFile, "");

  /** User-level config must be written **before** the session starts: the plugin reads it twice, in the factory and at session_start. */
  const userConfigFile = configModule.userConfigPath(agentDir);
  const userConfigRaw = userConfig === undefined
    ? undefined
    : (typeof userConfig === "string" ? userConfig : JSON.stringify(userConfig, null, 2));
  if (userConfigRaw !== undefined) {
    fs.mkdirSync(path.dirname(userConfigFile), { recursive: true });
    fs.writeFileSync(userConfigFile, userConfigRaw);
  }

  // Per host: its own user config directory plus two log files, so cursors cannot drift between hosts.
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_CODING_AGENT_SESSION_DIR = path.join(root, "sessions");
  process.env.PROBE_LOG = probeFile;
  process.env.PI_NOTIFY_LOG_FILE = pluginFile;

  const settingsManager = sdk.SettingsManager.inMemory(
    { retry: retry ?? { enabled: false, maxRetries: 0 }, ...(compaction ? { compaction } : {}) },
    { projectTrusted },
  );
  const loader = new sdk.DefaultResourceLoader({
    cwd: root,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    additionalExtensionPaths: extensions,
  });
  await loader.reload();
  const loadErrors = loader.getExtensions().errors;

  const modelRuntime = await sdk.ModelRuntime.create({
    authPath: path.join(agentDir, "auth.json"),
    modelsPath: path.join(agentDir, "models.json"),
    modelsStorePath: path.join(agentDir, "models-store.json"),
    allowModelNetwork: false,
  });

  const common = { cwd: root, agentDir, resourceLoader: loader, settingsManager, modelRuntime, noTools };
  const initial = await sdk.createAgentSession({ ...common,
    sessionManager: persisted ? sdk.SessionManager.create(root, path.join(root, "sessions")) : sdk.SessionManager.inMemory(root) });
  let session = initial.session;
  const services = { cwd: root, agentDir, resourceLoader: loader, settingsManager, modelRuntime };
  const sessionRuntime = new sdk.AgentSessionRuntime(session, services, async (options) => {
    // Replacement must create fresh ExtensionAPI closures, not reuse the invalidated loader cache.
    await loader.reload();
    return { ...await sdk.createAgentSession({ ...common, ...options }),
      services: { ...services, cwd: options.cwd }, diagnostics: [] };
  });
  const runtimeErrors = [];
  const notices = [];
  const bindings = {
    mode,
    uiContext: { ...stubUiContext(notices), ...(driver ? { custom: (factory) => driver.custom(factory) } : {}), ...ui },
    onError: (error) => runtimeErrors.push(error),
  };
  sessionRuntime.setRebindSession(async (next) => { session = next; await next.bindExtensions(bindings); });
  await session.bindExtensions(bindings);

  const probe = cursor(() => readJsonl(probeFile));
  const plugin = cursor(() => readJsonl(pluginFile));

  const host = {
    label,
    root,
    agentDir,
    probeFile,
    pluginFile,
    get session() { return session; },
    sessionRuntime,
    modelRuntime,
    loadErrors,
    runtimeErrors,
    notices,
    probe,
    plugin,
    userConfigPath: configModule.userConfigPath(agentDir),
    /** Raw user-level config written by the test, used to assert the plugin did not rewrite it. */
    userConfigRaw,
    /** Resolves the project-level config path so a test can prove the plugin never reads it. */
    projectConfigPath(...segments) {
      return path.join(root, ".pi", "pi-notification", ...segments);
    },
    driver,

    /** Feeds an event straight into the real extension runner; used by the hook regressions. */
    emit(event) {
      return session.extensionRunner.emit(event);
    },

    /** Delays the fake provider's next reply, opening a window in which the run is still active. */
    setModelDelay(ms) {
      if (ms === undefined) delete process.env.PROBE_DELAY_MS;
      else process.env.PROBE_DELAY_MS = String(ms);
    },

    async drain() {
      await waitForFileQuiet(pluginFile);
    },

    /** Clears every cursor so the next read contains only what happens from now on. */
    resetCursors() {
      probe();
      plugin();
      nextOscNotifications();
    },

    /** Runs a block and returns the probe, plugin and OSC deltas it produced. */
    async during(run) {
      await host.drain();
      host.resetCursors();
      await run();
      await host.drain();
      const osc = nextOscNotifications();
      const pluginRecords = plugin();
      const probeRecords = probe();
      return {
        probe: probeRecords,
        plugin: pluginRecords,
        osc,
        notifies: osc.osc777.length + osc.osc99.length,
        deliveries: deliveries(pluginRecords),
      };
    },

    async useModel(provider, id) {
      const model = modelRuntime.getModel(provider, id);
      assert.ok(model, `假 provider 未注册成功: ${provider}/${id}`);
      await session.setModel(model);
      return model;
    },

    /** Sends a prompt and returns that run's delta, deliveries and OSC included. */
    async prompt(text = "hi") {
      return host.during(() => session.prompt(text));
    },

    /**
     * Sends a prompt and injects one tool failure while the run is still going, through a real
     * `tool_execution_end`. The injection point is located by the probe's `agent_start` event, not
     * by a guessed sleep.
     */
    async promptWithToolFailures(toolNames = ["bash"], text = "hi") {
      return host.during(async () => {
        const started = session.prompt(text);
        await waitForProbeEvent(host, "agent_start");
        let index = 0;
        for (const toolName of toolNames) {
          index += 1;
          await host.emit({
            type: "tool_execution_end",
            toolCallId: `call_${label}_${index}`,
            toolName,
            result: { content: [{ type: "text", text: "boom" }], isError: true },
            isError: true,
          });
        }
        await started;
      });
    },

    /** Goes through Pi's real command dispatch; a pure command produces no agent lifecycle. */
    async command(text) {
      const delta = await host.during(() => session.prompt(text));
      return { ...delta, notice: notices.at(-1) };
    },

    writeUserConfig(raw) {
      fs.mkdirSync(path.dirname(host.userConfigPath), { recursive: true });
      fs.writeFileSync(host.userConfigPath, typeof raw === "string" ? raw : JSON.stringify(raw, null, 2));
    },

    /** Reads back the user-level default file, used for the sparse-write assertions. */
    readUserConfigRaw() {
      const raw = configModule.readUserConfigRaw(host.agentDir);
      return raw.ok ? raw.raw : undefined;
    },

    /** Writes the project-level config file to prove it is ignored: the layer was removed but the file still gets created. */
    writeProjectConfig(raw) {
      const file = path.join(host.root, ".pi", "pi-notification", "config.json");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, typeof raw === "string" ? raw : JSON.stringify(raw, null, 2));
      return file;
    },

    removeUserConfig() {
      try {
        fs.unlinkSync(host.userConfigPath);
      } catch {
        // A missing file counts as already cleaned up.
      }
    },

    async dispose() {
      await host.drain();
      await sessionRuntime.dispose();
    },
  };

  return host;
}

function assertNoPluginErrors(host) {
  const errors = readJsonl(host.pluginFile).filter((row) => row.event === "log" && row.level === "error");
  assert.deepEqual(errors, [], "插件自身记录了 error");
}

// ---------------------------------------------------------------------------
// Phase 0: sanitizing and redaction (pure functions)
// ---------------------------------------------------------------------------

console.log("S1.5 / S3 / S5 / M3 回归：pi-notification");

const { sanitize, redact } = await import(pathToFileURL(path.join(PLUGIN_DIR, "src", "log.ts")).href);

await step("P0 控制字符清洗 / 脱敏", () => {
  // Whole OSC sequences are deleted, payload included: removing only the control bytes would leave
  // `]777;notify;...` behind as visible text.
  assert.equal(sanitize("\u001b]777;notify;a\u0007b"), "b");
  assert.equal(sanitize("done\u001b[31m!\u001b[0m"), "done!");
  assert.equal(sanitize("a\r\nb"), "a\nb");
  assert.equal(sanitize("  a   b  "), "a b");
  assert.equal(sanitize("\u202eevil"), "evil");
  assert.ok(!sanitize("a\u0007\u001b\u0008b").includes("\u0007"));
  assert.ok([...sanitize("z".repeat(400))].length <= 300);
  assert.doesNotMatch(redact("apiKey=sk-abcdefgh12345678"), /sk-abcdefgh12345678/);
  assert.doesNotMatch(redact("Authorization: Bearer supersecretvalue"), /supersecretvalue/);
  // The target is the home directory itself; the file name is useful diagnostic information and stays.
  assert.equal(redact(`open ${os.homedir()}/.pi/agent/auth.json`), "open ~/.pi/agent/auth.json");
});

// ---------------------------------------------------------------------------
// Host 1: judgement, dedupe, blocking and reload
// ---------------------------------------------------------------------------

/**
 * These four groups are about judgement semantics, not cooldown policy: coalescing and cooldown are
 * switched off (both zero), otherwise "two runs, two notifications" would be eaten by the cooldown.
 * Cooldown behaviour itself is covered by the `coalesce` host below and by test/service-coalesce.test.mjs.
 */
const NO_COALESCE = { version: 1, coalesce: { windowMs: 0, cooldownMs: 0 } };

const host = await makeHost({ label: "main", extensions: [PROBE_ENTRY, PLUGIN_ENTRY], userConfig: NO_COALESCE });

await step("P1 加载无错误，且 session_start 被绑定触发", () => {
  assert.deepEqual(host.loadErrors, []);
  const startup = findBy(readJsonl(host.pluginFile), (row) => row.event === "plugin_session_start", "plugin_session_start");
  assert.equal(startup.reason, "startup");
  assert.equal(startup.enabled, true);
  assert.deepEqual(startup.providers, ["terminal"]);
});

await step("A 纯 /probe-cmd 不产生 agent 生命周期，也不产生通知", async () => {
  const delta = await host.prompt("/probe-cmd");
  assert.ok(events(delta.probe).includes("CMD_HANDLER_ENTER"), "命令未被派发");
  for (const forbidden of ["agent_start", "agent_end", "assistant_stop", "settled_enter"]) {
    assert.ok(!events(delta.probe).includes(forbidden), `纯命令却出现了 ${forbidden}`);
  }
  assert.equal(delta.deliveries.length, 0, "纯命令不应产生投递");
  assert.equal(delta.notifies, 0, "纯命令不应产生通知");
});

let firstDedupeKey;
await step("B 一次成功运行恰好投递 1 条 run_completed（并真的写出 1 条 OSC）", async () => {
  await host.useModel("probe-fake", "fake-model");
  const delta = await host.prompt("hi");
  assert.deepEqual(
    events(delta.probe).filter((ev) => ev !== "assistant_stop"),
    ["agent_start", "settled_enter", "settled_exit"],
  );
  assert.equal(findBy(delta.probe, (row) => row.ev === "assistant_stop", "assistant_stop").stopReason, "stop");
  assert.equal(findBy(delta.probe, (row) => row.ev === "settled_enter", "settled_enter").isIdle, true);

  assert.equal(delta.deliveries.length, 1, `期望 1 条投递，实际 ${delta.deliveries.length} 条`);
  assert.equal(delta.deliveries[0].kind, "run_completed");
  assert.equal(delta.deliveries[0].level, "info");
  assert.equal(delta.deliveries[0].ok, true);
  assert.equal(delta.deliveries[0].providerId, "terminal");
  assert.match(delta.deliveries[0].dedupeKey, /:run_completed$/);
  assert.equal(delta.notifies, 1, "应恰好写出 1 条终端通知");
  assert.match(oscTitle(delta.osc.osc777[0]), /已完成/);
  firstDedupeKey = delta.deliveries[0].dedupeKey;
});

await step("C settled 钩子不阻塞：连续三轮各小于 250ms、各投递一次", async () => {
  const { delta, spans } = await measureHook(host, "agent_settled", () => host.during(async () => {
    for (let i = 0; i < 3; i += 1) await host.session.prompt("hi");
  }));
  assert.equal(spans.length, 3, "应派发三次 agent_settled");
  const samples = spans.map(({ start, end }) => end - start);
  const measured = samples.map((ms) => ms.toFixed(1)).join(", ");
  assert.ok(samples.every((ms) => ms < 250), `agent_settled 派发超时：[${measured}] ms`);
  console.log(`    agent_settled 派发：[${measured}] ms`);

  assert.equal(delta.deliveries.length, 3, "每次运行都应恰好投递 1 条");
  assert.equal(delta.osc.osc777.length, 3, "每次运行都应恰好写出 1 条终端通知");
  const settled = delta.plugin.filter((row) => row.event === "run_settled");
  assert.deepEqual(delta.deliveries.map((row) => row.dedupeKey),
    settled.map((row) => `${row.sessionId}:${row.runId}:run_completed`));
  const keys = deliveries(readJsonl(host.pluginFile)).map((row) => row.dedupeKey);
  assert.equal(new Set(keys).size, keys.length, "每次运行的去重键必须不同");
});

await step("D /reload 后不重复投递（旧实例失效、新实例不叠加）", async () => {
  const reloaded = await host.during(() => host.session.reload());
  const shutdowns = reloaded.plugin.filter((row) => row.event === "plugin_shutdown" && row.reason === "reload");
  const starts = reloaded.plugin.filter((row) => row.event === "plugin_session_start" && row.reason === "reload");
  assert.equal(shutdowns.length, 1, "reload 应恰好产生 1 次 shutdown(reload)");
  assert.equal(starts.length, 1, "reload 应恰好产生 1 次 session_start(reload)");
  assert.notEqual(shutdowns[0].instance, starts[0].instance, "reload 必须重建实例");

  const delta = await host.prompt("hi");
  assert.equal(delta.deliveries.length, 1, `reload 后一次运行应只投递 1 条，实际 ${delta.deliveries.length} 条`);
  assert.equal(delta.notifies, 1, "reload 后应恰好写出 1 条终端通知");

  const all = deliveries(readJsonl(host.pluginFile));
  assert.equal(new Set(all.map((row) => row.dedupeKey)).size, all.length, "出现重复 dedupeKey（重复投递）");
  assert.ok(all.length >= 3, "至少应有 3 次投递（成功×2 + reload 后×1）");
});

await step("F 失败运行投递 1 条 run_failed(error)，保留已入账成本", async () => {
  await host.useModel("probe-fail", "fail-model");
  const delta = await withEnv({ PROBE_COST_USD: "0.25" }, () => host.prompt("hi"));
  assert.equal(delta.deliveries.length, 1, `期望 1 条投递，实际 ${delta.deliveries.length} 条`);
  assert.equal(delta.deliveries[0].kind, "run_failed");
  assert.match(oscTitle(delta.osc.osc777[0]), /运行失败/);
  assert.equal(delta.deliveries[0].level, "error");
  assert.equal(delta.deliveries[0].ok, true);
  assert.equal(delta.notifies, 1, "失败运行也应恰好写出 1 条终端通知");

  const settled = findBy(
    readJsonl(host.pluginFile),
    (row) => row.event === "run_settled" && row.status === "failed",
    "run_settled(status=failed)",
  );
  assert.equal(settled.stopReason, "error");
  assert.equal(settled.costUsd, 0.25);
  assert.equal(settled.sessionCostUsd, host.session.getSessionStats().cost);
  await host.useModel("probe-fake", "fake-model");
});

await step("H 非终端模式（stdout 非 TTY）不得写入任何字节，只记 channel_skipped", async () => {
  setStdoutTTY(false);
  try {
    const delta = await host.prompt("hi");
    assert.equal(delta.notifies, 0, "非 TTY 下写入转义序列会污染调用方输出");
    assert.equal(delta.deliveries.length, 1, "判定链路仍应记录一次投递（跳过不算失败）");
    assert.equal(
      delta.plugin.filter((row) => row.event === "channel_skipped").length,
      1,
      "跳过必须留下可审计的记录，而不是静默消失",
    );
  } finally {
    setStdoutTTY(true);
  }
});

await step("E 无扩展异常、无网络访问、未改写配置文件", async () => {
  await host.dispose();
  assert.deepEqual(host.runtimeErrors, [], "扩展运行期出现异常");
  assertNoPluginErrors(host);
  assert.deepEqual(networkAttempts(), [], "出现了外部网络访问");
  // The SDK writes auth.json and models-store.json itself; what is asserted here is that the
  // **plugin** wrote nothing. The `pi-notification/` directory is the config directory this test
  // pre-seeded, so it is no longer a sign of a plugin write.
  const sdkOwned = new Set(["models.json", "auth.json", "models-store.json", "pi-notification"]);
  const unexpected = fs.readdirSync(host.agentDir).filter((name) => !sdkOwned.has(name));
  assert.deepEqual(unexpected, [], "插件在 agentDir 里留下了文件");
  if (host.userConfigRaw !== undefined) {
    assert.equal(
      fs.readFileSync(host.userConfigPath, "utf8"),
      host.userConfigRaw,
      "插件改写了配置文件（本轮不应写盘）",
    );
  }
});

// ---------------------------------------------------------------------------
// Host 2: blocking control group, proving the measurement in C can detect blocking
// ---------------------------------------------------------------------------

const control = await makeHost({
  label: "control",
  extensions: [PROBE_ENTRY, PLUGIN_ENTRY, BLOCKING_ENTRY],
  userConfig: NO_COALESCE,
});

await step(`对照：计时能检出 settled 钩子内的 ${BLOCK_MS}ms 等待`, async () => {
  await control.useModel("probe-fake", "fake-model");
  const { delta, spans } = await measureHook(control, "agent_settled", () => control.prompt("hi"));
  assert.equal(spans.length, 1);
  const [{ start, end }] = spans;
  const elapsed = end - start;
  assert.ok(elapsed > 1000, `对照组未体现钩子内的等待（${elapsed.toFixed(1)}ms）`);
  console.log(`    agent_settled 派发（阻塞对照）：${elapsed.toFixed(1)} ms`);
  assert.equal(delta.deliveries.length, 1, "对照组的一次运行仍应只投递 1 条（阻塞发生在插件之后）");
  assert.equal(delta.notifies, 1, "对照组也应恰好写出 1 条终端通知");
});
await control.dispose();

// ---------------------------------------------------------------------------
// Host 3: config loading - the file is really read, and a broken config degrades instead of
// silently disabling everything
// ---------------------------------------------------------------------------

const configured = await makeHost({ label: "config", extensions: [PROBE_ENTRY, PLUGIN_ENTRY] });
await configured.useModel("probe-fake", "fake-model");

/** Rewrites the config, reloads (which re-emits session_start where the plugin re-reads) and runs one successful run. */
async function runWithConfig(raw) {
  if (raw === null) configured.removeUserConfig();
  else configured.writeUserConfig(raw);
  const reloaded = await configured.during(() => configured.session.reload());
  const delta = await configured.prompt("hi");
  return { ...delta, configRecords: reloaded.plugin.filter((row) => row.event === "config_loaded") };
}

async function runFailingOn(host) {
  await host.useModel("probe-fail", "fail-model");
  const delta = await host.prompt("hi");
  await host.useModel("probe-fake", "fake-model");
  return delta;
}

await step("I1 无配置文件 → 内置默认值生效", async () => {
  const run = await runWithConfig(null);
  assert.equal(run.deliveries.length, 1, "默认配置应投递 1 条");
  assert.equal(run.notifies, 1, "默认配置应写出 1 条 OSC");
  assert.equal(run.configRecords.length, 1);
  assert.deepEqual(run.configRecords[0].sources, ["defaults"], `意外的配置来源: ${JSON.stringify(run.configRecords[0].sources)}`);
  assert.equal(run.configRecords[0].degraded, false);
});

await step("I2 enabled=false → 一条都不发", async () => {
  const run = await runWithConfig({ version: 1, enabled: false });
  assert.equal(run.deliveries.length, 0, "已关闭却仍在投递");
  assert.equal(run.notifies, 0, "已关闭却仍在写 OSC");
  assert.ok(run.configRecords[0].sources.includes(configured.userConfigPath), "未记录用户级配置来源");
});

await step("I3 minLevel=error → info 级成功通知被门槛拦下", async () => {
  const run = await runWithConfig({ version: 1, minLevel: "error" });
  assert.equal(run.deliveries.length, 0, "minLevel 门槛未生效");
});

await step("I4 rules.runCompleted.enabled=false → 成功不通知，失败仍通知", async () => {
  const run = await runWithConfig({ version: 1, rules: { runCompleted: { enabled: false } } });
  assert.equal(run.deliveries.length, 0, "规则已关却仍在投递");
  const failed = await runFailingOn(configured);
  assert.equal(failed.deliveries.length, 1, "失败通知不应被 runCompleted 开关影响");
  assert.equal(failed.deliveries[0].kind, "run_failed");
});

await step("I5 配置损坏 → 降级为「仅失败/仅 error」，但绝不静默全关", async () => {
  const run = await runWithConfig('{ "version": 1, "enabled": true, ');
  assert.equal(run.configRecords.length, 1);
  assert.equal(run.configRecords[0].degraded, true, "非法配置必须标记为降级");
  assert.ok(run.configRecords[0].errors.length >= 1, "降级必须留下可查的原因");
  assert.match(JSON.stringify(run.configRecords[0].errors), /解析失败/);
  assert.equal(run.deliveries.length, 0, "降级后成功通知应关闭（只留失败）");

  const failed = await runFailingOn(configured);
  assert.equal(failed.deliveries.length, 1, "配置损坏后失败通知丢失了（等于静默全关）");
  assert.equal(failed.deliveries[0].kind, "run_failed");
  assert.equal(failed.deliveries[0].level, "error");
});

await step("I6 非法字段值 → 同样降级（不是只认 JSON 语法错误）", async () => {
  const run = await runWithConfig({ version: 1, minLevel: "loud", delivery: { timeoutMs: -5 } });
  assert.equal(run.configRecords[0].degraded, true);
  assert.match(JSON.stringify(run.configRecords[0].errors), /minLevel|timeoutMs/);
  assert.equal(run.deliveries.length, 0);
});

await step("I7 渠道可切换：配置换成 debug 渠道后不再写终端", async () => {
  const run = await runWithConfig({
    version: 1,
    providers: [{ id: "debug", type: "debug", enabled: true }],
    rules: { runCompleted: { enabled: true, level: "info", channels: ["debug"] } },
  });
  assert.equal(run.deliveries.length, 1, "换渠道后应仍投递 1 条");
  assert.equal(run.deliveries[0].providerId, "debug", "service 的渠道表没有跟上配置刷新");
  assert.equal(run.notifies, 0, "已切到 debug 却仍在写 OSC");
});

await step("I8 配置里引用未定义渠道 → 保留记录，不伪装成功", async () => {
  const run = await runWithConfig({
    version: 1,
    rules: { runCompleted: { enabled: true, level: "info", channels: ["nope"] } },
  });
  assert.equal(run.deliveries.length, 1);
  assert.equal(run.deliveries[0].providerId, "nope");
  assert.equal(run.notifies, 0);
});

await configured.dispose();

// ---------------------------------------------------------------------------
// Host 4: the project-level config layer was removed, so an existing file is still not read
// ---------------------------------------------------------------------------

/** Every config_loaded record of the plugin, including those from session_start rather than just one run. */
function configLoads(host) {
  return readJsonl(host.pluginFile).filter((row) => row.event === "config_loaded");
}

await step("I9 项目级配置已删除：即使项目被信任、文件就在那里，也不读它", async () => {
  const label = "project-ignored";
  const host = await makeHost({ label, extensions: [PROBE_ENTRY, PLUGIN_ENTRY], projectTrusted: true });
  await host.useModel("probe-fake", "fake-model");
  // First write a project-level config that ought to change behaviour: minLevel=error would make a
  // successful notification disappear.
  const file = host.writeProjectConfig({ version: 1, minLevel: "error", enabled: false });
  const delta = await host.during(() => host.session.reload());
  assert.ok(configLoads(host).length >= 1, "缺少 config_loaded 记录");
  assert.ok(
    configLoads(host).every((row) => !JSON.stringify(row.sources).includes(".pi")),
    "配置来源里出现了项目级路径，说明该层没被删掉",
  );
  // The project file exists on disk but the plugin never reads it, so the success notification still
  // follows the user-level and factory defaults.
  assert.equal(fs.existsSync(file), true);
  const run = await host.prompt("hi");
  assert.equal(run.deliveries.length, 1, "项目级配置被读了（成功通知应该还在）");
  assert.equal(delta.runtimeErrors ?? 0, 0);
  await host.dispose();
});

// ---------------------------------------------------------------------------
// Host 5: single entry point and the three value layers - `/notify` only opens the settings UI,
// Enter only changes this conversation, Ctrl+S writes one sparse field
// ---------------------------------------------------------------------------

/** Real terminal bytes, used to drive the component inside `ui.custom`. */
const K = {
  up: "\x1b[A",
  down: "\x1b[B",
  enter: "\r",
  esc: "\x1b",
  ctrlS: "\x13",
  ctrlT: "\x14",
  ctrlR: "\x12",
  ctrlO: "\x0f",
};

/** Keys pressed in order; the trailing Escapes close the component, one level per page. */
const CLOSE = [K.esc, K.esc, K.esc, K.esc, K.esc, K.esc];

/** Search opens the expert candidate view; ordinary home controls have separate navigation tests. */
function keysAlongRoute(settingsModule, items, id, { open, after, close = true, config = configModule.defaultConfig() }) {
  // Expert candidate/save contract; daily navigation is exercised separately below.
  assert.ok(items.some((item) => item.id === id));
  const keys = ["/", id, K.enter, ...after];
  if (close) keys.push(...CLOSE);
  return keys;
}

/** Navigates to one setting and opens its detail view. */
async function keysToItem(id, after = []) {
  const settingsModule = await import(pathToFileURL(path.join(PLUGIN_DIR, "src", "settings.ts")).href);
  const items = settingsModule.buildSettingItems(configModule.defaultConfig());
  return keysAlongRoute(settingsModule, items, id, { open: true, after });
}

/** Moves the focus to one page row without opening it (Ctrl+S applies to the focused field there). */
async function keysToList(id, after = []) {
  const settingsModule = await import(pathToFileURL(path.join(PLUGIN_DIR, "src", "settings.ts")).href);
  const items = settingsModule.buildSettingItems(configModule.defaultConfig());
  return keysAlongRoute(settingsModule, items, id, { open: false, after });
}

/**
 * Reads the sparse content of the user default file, stripping the NO_COALESCE fields the tests
 * pre-seeded, so an assertion can simply state "Ctrl+S wrote only this one item".
 */
function readSparse(host) {
  const raw = host.readUserConfigRaw();
  if (!raw) return raw;
  const clone = structuredClone(raw);
  delete clone.version;
  if (clone.coalesce) {
    delete clone.coalesce.windowMs;
    delete clone.coalesce.cooldownMs;
    if (Object.keys(clone.coalesce).length === 0) delete clone.coalesce;
  }
  return clone;
}

/**
 * The two actions folded into the settings UI, formerly `/notify reload` and `/notify status`.
 * They are driven with the real Ctrl+R and Ctrl+O to keep the "exercise the real path" constraint.
 */
async function reloadViaUi(host) {
  host.driver.setKeys([K.ctrlR, K.esc]);
  return host.during(() => host.session.prompt("/notify"));
}

async function statusViaUi(host) {
  host.driver.setKeys([K.ctrlO, ...Array(20).fill(K.down), K.esc, K.esc]);
  await host.during(() => host.session.prompt("/notify"));
  return host.driver.renders.map((frame) => frame.join("\n")).join("\n");
}

const commandDriver = createUiDriver();
const commander = await makeHost({
  label: "command",
  extensions: [PROBE_ENTRY, PLUGIN_ENTRY],
  driver: commandDriver,
});
await commander.useModel("probe-fake", "fake-model");

await step("J1 非 TUI：/notify 只打印状态与配置路径（凭据隐藏），不写盘不投递", async () => {
  const before = fs.existsSync(commander.userConfigPath) ? fs.readFileSync(commander.userConfigPath, "utf8") : undefined;
  const delta = await commander.command("/notify");
  assert.ok(delta.notice, "命令没有回显");
  assert.match(delta.notice.message, /pi-notification: 通知已开启/);
  assert.match(delta.notice.message, /用户默认: /, "状态里应给出用户默认文件路径");
  assert.match(delta.notice.message, /设置界面仅 TUI 可用/);
  assert.match(delta.notice.message, /当前生效值/);
  assert.equal(delta.deliveries.length, 0, "/notify 不应产生投递");
  assert.equal(delta.notifies, 0);
  assert.ok(delta.plugin.some((row) => row.event === "notify_settings_view"));
  const after = fs.existsSync(commander.userConfigPath) ? fs.readFileSync(commander.userConfigPath, "utf8") : undefined;
  assert.equal(after, before, "非 TUI 的 /notify 不该写盘");
  // A pure command must not produce an agent lifecycle; same invariant as assertion A.
  for (const forbidden of ["agent_start", "settled_enter"]) {
    assert.ok(!events(delta.probe).includes(forbidden), `/notify 却出现了 ${forbidden}`);
  }
});

await step("J2 旧子命令已移除：/notify status 只给单一入口指路，不执行动作", async () => {
  for (const args of ["status", "test", "on", "off", "config", "reload"]) {
    const delta = await commander.command(`/notify ${args}`);
    assert.equal(delta.notice.type, "warning", `${args} 应给 warning 指路`);
    assert.match(delta.notice.message, /请输入 \/notify 打开通知设置/);
    assert.equal(delta.deliveries.length, 0, `${args} 不该产生投递`);
    assert.ok(delta.plugin.some((row) => row.event === "notify_usage" && row.args === args));
  }
  assert.deepEqual(commander.runtimeErrors, []);
  await commander.dispose();
});

const settingsDriver = createUiDriver();
const settings = await makeHost({
  label: "settings",
  extensions: [PROBE_ENTRY, PLUGIN_ENTRY],
  mode: "tui",
  userConfig: NO_COALESCE,
  driver: settingsDriver,
});
await settings.useModel("probe-fake", "fake-model");

/** Opens the settings UI with a key sequence, through real command dispatch and the real component. */
async function driveSettings(keys) {
  settingsDriver.setKeys(keys);
  settingsDriver.opened = false;
  const delta = await settings.command("/notify");
  assert.equal(settingsDriver.opened, true, "TUI 下 /notify 应打开设置组件");
  return delta;
}

await step("J3 TUI：/notify 打开设置；Esc 关闭不改磁盘与内存", async () => {
  const before = fs.readFileSync(settings.userConfigPath, "utf8");
  const delta = await driveSettings([K.esc]);
  assert.equal(delta.deliveries.length, 0);
  assert.equal(fs.readFileSync(settings.userConfigPath, "utf8"), before, "取消/关闭不得写盘");
  assert.equal((await settings.prompt()).deliveries.length, 1, "关闭设置后行为应回到原样");
  assert.ok(delta.plugin.some((row) => row.event === "notify_settings_closed"));
  assert.deepEqual(settings.runtimeErrors, []);
});

await step("J4 普通列表没有动态快捷键提示，移动焦点高度稳定", async () => {
  const delta = await driveSettings([K.down, K.down, K.down, K.down, K.esc]);
  const frames = settingsDriver.renders;
  assert.equal(new Set(frames.map((frame) => frame.length)).size, 1);
  for (const frame of frames) assert.doesNotMatch(frame.join(""), /Ctrl\+|Enter|↑↓|仅本对话/);
  assert.match(frames.at(-1).join(""), /接收方式.*本机通知.*邮箱通知.*发送测试通知/);
  assert.equal(delta.deliveries.length, 0);
});

await step("J5 Enter 只改本对话：立即生效，但用户文件一个字节都不写", async () => {
  const before = fs.readFileSync(settings.userConfigPath, "utf8");
  // runCompleted enabled: true to false; entering the detail view focuses the current-value row, so one
  // press of down reaches false.
  const keys = await keysToItem("rules.runCompleted.enabled", [K.down, K.enter]);
  const delta = await driveSettings(keys);
  const applied = settingsDriver.renders.map((frame) => frame.join("\n")).findLast((frame) => frame.startsWith("运行完成：开关\n"));
  assert.match(applied, /运行完成：开关/);
  assert.match(applied, /✓ 关闭/);
  assert.doesNotMatch(applied, /已应用|Ctrl\+S|仅本对话/);
  assert.equal(fs.readFileSync(settings.userConfigPath, "utf8"), before, "Enter 不得写用户文件");
  const run = await settings.prompt();
  assert.equal(run.deliveries.length, 0, "本对话选择未立即生效");
  assert.ok(
    delta.plugin.some((row) => row.event === "config_loaded" && row.overlay === true),
    `未记录本对话覆盖已生效: ${JSON.stringify(delta.plugin.map((row) => [row.event, row.overlay]))}`,
  );
  assert.equal(delta.runtimeErrors ?? 0, 0);
});

await step("J6 本对话覆盖跨 /reload 保留（同一 sessionId 恢复）", async () => {
  const reloaded = await settings.during(() => settings.session.reload());
  assert.ok(reloaded.plugin.some((row) => row.event === "config_loaded"), "reload 应重新读盘");
  const run = await settings.prompt();
  assert.equal(run.deliveries.length, 0, "reload 后本对话选择丢了");
  assert.deepEqual(settings.runtimeErrors, []);
});

await step("J7 Ctrl+S：只写这一项到用户默认文件，且标记与状态行同时给出反馈", async () => {
  // Ctrl+S on the list applies to the focused item; the current value in this conversation is already
  // false, which is what should be frozen.
  const saved = await driveSettings(await keysToList("rules.runCompleted.enabled", [K.ctrlS]));
  assert.ok(
    saved.plugin.some((row) => row.event === "notify_default_saved" && row.item === "rules.runCompleted.enabled"),
    "缺少 notify_default_saved 记录",
  );
  const frame = settingsDriver.renders.map((frame) => frame.join("\n")).findLast((frame) => frame.startsWith("运行完成：开关\n"));
  assert.match(frame, /运行完成：开关/);
  assert.match(frame, /✓ 关闭.*默认/);
  assert.doesNotMatch(frame, /已保存为默认|仅本对话/);
  assert.deepEqual(
    readSparse(settings),
    { rules: { runCompleted: { enabled: false } } },
    `用户文件应只多出这一项: ${JSON.stringify(settings.readUserConfigRaw())}`,
  );
  assert.equal((await settings.prompt()).deliveries.length, 0);
});

await step("J8 Ctrl+S 再保存另一项：两项并存，其余字段不出现", async () => {
  const delta = await driveSettings(await keysToList("content.mode", [K.ctrlS]));
  assert.equal(delta.deliveries.length, 0);
  assert.deepEqual(readSparse(settings), {
    rules: { runCompleted: { enabled: false } },
    content: { mode: "brief" },
  });
});

await step("J9 Ctrl+R 重读配置、Ctrl+O 状态与诊断可用且不产生副作用", async () => {
  const reload = await driveSettings([K.ctrlR, K.esc]);
  assert.ok(reload.plugin.some((row) => row.event === "notify_reload"));
  assert.doesNotMatch(settingsDriver.renders[0].join("\n"), /已重新读取配置/);
  assert.equal(reload.deliveries.length, 0);

  const status = await driveSettings([K.ctrlO, ...Array(20).fill(K.down), K.esc, K.esc]);
  const frame = settingsDriver.renders.map((frame) => frame.join("\n")).join("\n");
  assert.match(frame, /配置来源/, `状态页应显示状态文本:\n${frame}`);
  assert.match(frame, /投递统计/);
  assert.match(frame, /送达前提/, `状态页应说明送达前提:\n${frame}`);
  assert.match(frame, /服务接受不代表实际送达/, `状态页应区分“已提交”与“实际送达”:\n${frame}`);
  assert.equal(status.deliveries.length, 0, "状态页只读，不得产生投递");
  assert.equal(status.notifies, 0);
  assert.deepEqual(settings.runtimeErrors, []);
});

await step("J9b 状态与诊断：可见“重新读取配置”动作触发真实重读", async () => {
  const delta = await driveSettings([K.ctrlO, K.enter, K.esc, K.esc]);
  assert.ok(delta.plugin.some((row) => row.event === "notify_reload"), "状态页 Enter 应触发重读");
  assert.match(settingsDriver.renders[1].join("\n"), /重新读取配置/, "状态页应显示可见的重读入口");
  assert.deepEqual(settings.runtimeErrors, []);
});

await step("J10 Ctrl+T 真的走一遍投递链路（折叠的旧 /notify test）", async () => {
  const delta = await driveSettings([K.ctrlT, K.esc]);
  assert.match(settingsDriver.renders[0].join("\n"), /发送中|等待发送/);
  assert.equal(delta.deliveries.length, 1, `自检通知未投递: ${JSON.stringify(delta.deliveries)}`);
  assert.equal(delta.deliveries[0].kind, "run_completed");
  assert.equal(delta.notifies, 1, "自检通知应真的写出 OSC");
  assert.ok(delta.plugin.some((row) => row.event === "notify_test"));
});

await step("J11 渠道开关：Ctrl+S 写整个 providers 数组，下一次运行零投递", async () => {
  const before = fs.readFileSync(settings.userConfigPath, "utf8");
  // Turn the channel off with Enter first, then freeze it with Ctrl+S from the list.
  const delta = await driveSettings(await keysToItem("provider:terminal", [K.down, K.enter, K.ctrlS]));
  assert.equal(delta.deliveries.length, 0);
  const raw = settings.readUserConfigRaw();
  assert.equal(Array.isArray(raw.providers), true, `providers 应落盘为数组: ${JSON.stringify(raw.providers)}`);
  assert.equal(raw.providers[0].id, "terminal");
  assert.equal(raw.providers[0].enabled, false);
  assert.equal((await settings.prompt()).deliveries.length, 0, "渠道已关却仍在投递");
  assert.deepEqual(settings.runtimeErrors, []);
  // Restore the file so later assertions are unaffected, and clear the key queue so no leftover key
  // is replayed when the UI is opened again.
  fs.writeFileSync(settings.userConfigPath, before);
  settingsDriver.setKeys([]);
});

await step("J12 写盘失败：状态行报错、标记不迁移、内存里当前值不回滚", async () => {
  const before = fs.readFileSync(settings.userConfigPath, "utf8");
  fs.writeFileSync(settings.userConfigPath, "{ 坏掉的 JSON");
  const delta = await driveSettings([K.ctrlS, K.esc]);
  const frame = settingsDriver.renders.at(-1).join("\n");
  assert.match(frame, /保存失败/, `状态行应报错:\n${frame}`);
  assert.match(frame, /通知总开关/);
  assert.match(frame, /默认设置未改动/);
  assert.match(frame, /查看问题详情/);
  assert.doesNotMatch(frame, /JSON|notification\.json|SyntaxError/);
  assert.ok(!frame.includes("（默认）") || !frame.includes("已保存为默认"));
  assert.deepEqual(settings.runtimeErrors, []);
  fs.writeFileSync(settings.userConfigPath, before);
  // After the broken file is repaired the behaviour is normal again.
  assert.equal((await settings.prompt()).deliveries.length, 0);
});

await step("J13 强制静默不可被界面绕过：不允许把 enabled 打开，也不写盘", async () => {
  process.env.PI_NOTIFY_DISABLE = "1";
  try {
    const keys = await keysToItem("enabled", [K.up, K.enter, K.ctrlS, K.esc]);
    const delta = await driveSettings(keys);
    assert.equal(delta.deliveries.length, 0);
    const frames = settingsDriver.renders.map((frame) => frame.join("\n"));
    assert.ok(
      frames.some((frame) => /强制静默/.test(frame)),
      `应给出被强制静默的原因:\n${frames.at(-2)}`,
    );
    const raw = settings.readUserConfigRaw();
    assert.equal(raw?.enabled, undefined, "强制关闭不得被写成用户默认");

    // Restoring the master switch's built-in default confirms the default is back to on, yet the
    // session-level silence still wins; the surface must say so instead of implying it is live.
    const settingsModule = await import(pathToFileURL(path.join(PLUGIN_DIR, "src", "settings.ts")).href);
    const items = settingsModule.buildSettingItems(configModule.defaultConfig());
    await driveSettings(keysAlongRoute(settingsModule, items, "enabled", { open: false, after: ["?", "d", K.down, K.enter] }));
    const restoreFrames = settingsDriver.renders.map((frame) => frame.join("\n"));
    assert.ok(
      restoreFrames.some((frame) => /仍被强制静默|仍强制静默/.test(frame)),
      `恢复总开关默认后应说明仍被强制静默:\n${restoreFrames.at(-2)}`,
    );
    assert.equal(settings.readUserConfigRaw()?.enabled, undefined, "恢复不得把强制关闭写成用户默认");
  } finally {
    delete process.env.PI_NOTIFY_DISABLE;
  }
  assert.deepEqual(settings.runtimeErrors, []);
});

const channelsDriver = createUiDriver();
const channels = await makeHost({
  label: "channels",
  extensions: [PROBE_ENTRY, PLUGIN_ENTRY],
  mode: "tui",
  userConfig: {
    version: 1,
    coalesce: { windowMs: 0, cooldownMs: 0 },
    providers: [
      { id: "terminal", type: "terminal", enabled: true, options: {} },
      { id: "debug", type: "debug", enabled: true, options: { url: "https://example.invalid/hook" }, note: "keep-me" },
    ],
  },
  driver: channelsDriver,
});
await channels.useModel("probe-fake", "fake-model");

/** Opens the settings UI on the two-channel host with a key sequence and the real command dispatch. */
async function driveChannels(keys) {
  channelsDriver.setKeys(keys);
  channelsDriver.opened = false;
  const delta = await channels.command("/notify");
  assert.equal(channelsDriver.opened, true, "TUI 下 /notify 应打开设置组件");
  return delta;
}

await step("J13b 渠道保存隔离：Ctrl+S 只改目标渠道，不固化其他渠道的本对话选择/options/未知字段", async () => {
  const settingsModule = await import(pathToFileURL(path.join(PLUGIN_DIR, "src", "settings.ts")).href);
  const items = settingsModule.buildSettingItems(configModule.loadConfig({ agentDir: channels.agentDir }).config);
  const route = (id, options) => keysAlongRoute(settingsModule, items, id, options);

  // 1) 本对话把 debug 关掉（只写会话 overlay，不碰用户文件）。
  await driveChannels(route("provider:debug", { open: true, after: [K.down, K.enter] }));
  const toggled = channelsDriver.renders.map((frame) => frame.join("\n"));
  assert.ok(
    toggled.some((frame) => /调试渠道/.test(frame) && /✓ 关闭/.test(frame)),
    `debug 的本对话选择未生效:\n${toggled.at(-1)}`,
  );

  // 2) 本对话把 terminal 也关掉，再 Ctrl+S 固化它（此时已生效值是关闭）。
  await driveChannels(route("provider:terminal", { open: true, after: [K.down, K.enter] }));
  await driveChannels(route("provider:terminal", { open: false, after: [K.ctrlS] }));
  const savedFrame = channelsDriver.renders.map((frame) => frame.join("\n")).findLast((frame) => /✓ 关闭.*默认/.test(frame));
  assert.match(savedFrame, /本机通知/, savedFrame);
  assert.match(savedFrame, /✓ 关闭.*默认/, savedFrame);
  assert.doesNotMatch(savedFrame, /已保存为默认/);

  const raw = channels.readUserConfigRaw();
  assert.equal(Array.isArray(raw.providers), true, `providers 应保留为数组: ${JSON.stringify(raw.providers)}`);
  assert.equal(raw.providers.length, 2, `其他渠道不得被删除或新增: ${JSON.stringify(raw.providers)}`);
  const terminal = raw.providers.find((provider) => provider.id === "terminal");
  const debug = raw.providers.find((provider) => provider.id === "debug");
  assert.equal(terminal.enabled, false, "目标渠道未按已生效值写入");
  assert.deepEqual(terminal.options, {}, "目标渠道的定义（options）不得被改写");
  assert.deepEqual(debug, {
    id: "debug",
    type: "debug",
    enabled: true,
    options: { url: "https://example.invalid/hook" },
    note: "keep-me",
  }, `其他渠道的本对话选择/options/未知字段被写进了用户文件: ${JSON.stringify(debug)}`);
  assert.deepEqual(channels.runtimeErrors, []);
});

await step("J13c 无启用渠道：首页与状态页都直说是送达前提问题", async () => {
  const noChannelDriver = createUiDriver();
  const noChannel = await makeHost({
    label: "no-channel",
    extensions: [PROBE_ENTRY, PLUGIN_ENTRY],
    mode: "tui",
    userConfig: { providers: [{ id: "terminal", type: "terminal", enabled: false, options: {} }] },
    driver: noChannelDriver,
  });
  noChannelDriver.setKeys([K.esc]);
  await noChannel.command("/notify");
  assert.match(noChannelDriver.renders[0].join("\n"), /暂无可用接收方式/);

  noChannelDriver.setKeys([K.ctrlO, K.esc, K.esc]);
  await noChannel.command("/notify");
  assert.match(noChannelDriver.renders[0].join("\n"), /没有启用的渠道/, "状态页应解释送达前提");
  assert.deepEqual(noChannel.runtimeErrors, []);
});

await step("J13c2 无效 Webhook 与未知类型不产生虚假的开启结论，详情保留诊断", async () => {
  for (const type of ["webhook", "fake-unknown"]) {
    const driver = createUiDriver();
    const host = await makeHost({ label: `unusable-${type}`, extensions: [PROBE_ENTRY, PLUGIN_ENTRY], mode: "tui", driver,
      userConfig: { channels: ["hook"], providers: [{ id: "hook", type, enabled: true, options: {} }] } });
    try {
      driver.setKeys([K.esc]); const delta = await host.command("/notify");
      assert.match(driver.renders[0].join(""), /暂无可用接收方式.*Webhook  开启（不可用）/);
      assert.doesNotMatch(driver.renders[0].join(""), /url|provider|fake-unknown/);
      assert.equal(delta.deliveries.length, 0);
      driver.setKeys([K.ctrlO, K.esc, K.esc]); await host.command("/notify");
      assert.match(driver.renders.map((frame) => frame.join("")).join(""), type === "webhook" ? /缺少 url/ : /未注册的接收方式类型/);
      assert.deepEqual(host.runtimeErrors, []);
    } finally { await host.dispose(); }
  }
});

await step("J13d 清空最后一个覆盖后 /reload 不复活旧值", async () => {
  const overlayDriver = createUiDriver();
  const overlayHost = await makeHost({
    label: "overlay-clear",
    extensions: [PROBE_ENTRY, PLUGIN_ENTRY],
    mode: "tui",
    userConfig: NO_COALESCE,
    driver: overlayDriver,
  });
  await overlayHost.useModel("probe-fake", "fake-model");
  const driveOverlay = async (keys) => {
    overlayDriver.setKeys(keys);
    overlayDriver.opened = false;
    const delta = await overlayHost.command("/notify");
    assert.equal(overlayDriver.opened, true, "TUI 下 /notify 应打开设置组件");
    return delta;
  };
  const settingsModule = await import(pathToFileURL(path.join(PLUGIN_DIR, "src", "settings.ts")).href);
  const items = settingsModule.buildSettingItems(configModule.loadConfig({ agentDir: overlayHost.agentDir }).config);

  // 1) Conversation override: runCompleted off, so the run stops being delivered.
  await driveOverlay(keysAlongRoute(settingsModule, items, "rules.runCompleted.enabled", { open: true, after: [K.down, K.enter] }));
  assert.equal((await overlayHost.prompt()).deliveries.length, 0, "本对话覆盖未生效");

  // 2) “沿用以后默认” from the field-detail action area clears the override.
  await driveOverlay(keysAlongRoute(settingsModule, items, "rules.runCompleted.enabled", { open: false, after: ["?", "a"] }));
  assert.equal((await overlayHost.prompt()).deliveries.length, 1, "沿用以后默认后应恢复送达");

  // 3) A reload must not resurrect the cleared override: the empty snapshot is the last entry.
  const reloaded = await overlayHost.during(() => overlayHost.session.reload());
  assert.ok(reloaded.plugin.some((row) => row.event === "config_loaded"), "reload 应重读配置");
  assert.equal((await overlayHost.prompt()).deliveries.length, 1, "reload 后旧覆盖不得复活");
  assert.deepEqual(overlayHost.runtimeErrors, []);
});

await step("J13e 控制中心批量保存：真实命令事务、范围取消、损坏保护与零外发", async () => {
  const driver = createUiDriver();
  const host = await makeHost({ label: "batch-defaults", extensions: [PROBE_ENTRY, PLUGIN_ENTRY], mode: "tui", userConfig: NO_COALESCE, driver });
  const drive = async (keys) => { driver.setKeys(keys); return host.command("/notify"); };
  const saveRow = [{ row: "保存为默认设置" }];
  const module = await import(pathToFileURL(path.join(PLUGIN_DIR, "src", "settings.ts")).href);
  const items = module.buildSettingItems(configModule.loadConfig({ agentDir: host.agentDir }).config);
  try {
    const before = fs.readFileSync(host.userConfigPath, "utf8");
    await drive(keysAlongRoute(module, items, "content.mode", { open: true, after: [K.down, K.enter] }));
    await drive([...saveRow, K.enter, K.enter, K.esc]);
    assert.equal(fs.readFileSync(host.userConfigPath, "utf8"), before, "默认确认必须取消");
    const saved = await drive([...saveRow, K.enter, K.down, K.enter, K.esc]);
    assert.equal(host.readUserConfigRaw().content.mode, "full");
    assert.ok(saved.plugin.some((entry) => entry.event === "notify_defaults_saved"));
    assert.equal(saved.deliveries.length, 0);
    assert.doesNotMatch(driver.renders.at(-1).join(""), /项更改|保存为默认设置/);
    await drive(keysAlongRoute(module, items, "enabled", { open: true, after: [K.down, K.enter] }));
    const savedFile = fs.readFileSync(host.userConfigPath, "utf8");
    const previousSilence = process.env.PI_NOTIFY_DISABLE;
    process.env.PI_NOTIFY_DISABLE = "1";
    try {
      const silenced = await drive([...saveRow, K.enter, K.down, K.enter, K.esc]);
      assert.equal(silenced.deliveries.length, 0);
      assert.equal(fs.readFileSync(host.userConfigPath, "utf8"), savedFile);
      assert.match(driver.renders.map((frame) => frame.join("")).join(""), /强制静默期间不能保存/);
    } finally {
      if (previousSilence === undefined) delete process.env.PI_NOTIFY_DISABLE; else process.env.PI_NOTIFY_DISABLE = previousSilence;
    }
    await drive(keysAlongRoute(module, items, "rules.runCompleted.enabled", { open: true, after: [K.down, K.enter] }));
    fs.writeFileSync(host.userConfigPath, "{broken-config");
    await drive([...saveRow, K.enter, K.down, K.enter, K.esc]);
    assert.equal(fs.readFileSync(host.userConfigPath, "utf8"), "{broken-config");
    assert.match(driver.renders.map((frame) => frame.join("")).join(""), /保存失败/);
    assert.deepEqual(host.runtimeErrors, []);
  } finally { await host.dispose(); }
});

await step("J13f 首页渠道开关直接操作并约束逐规则投递，单项保存不改路由", async () => {
  const driver = createUiDriver();
  const host = await makeHost({ label: "home-channel-gate", extensions: [PROBE_ENTRY, PLUGIN_ENTRY], mode: "tui", driver,
    userConfig: { ...NO_COALESCE, channels: [], rules: { runCompleted: { channels: ["terminal"] } } } });
  const drive = async (keys) => { driver.setKeys(keys); return host.command("/notify"); };
  const channel = [K.down, K.down];
  try {
    await host.useModel("probe-fake", "fake-model");
    assert.equal((await host.prompt()).deliveries.length, 1);
    const before = fs.readFileSync(host.userConfigPath, "utf8");
    await drive([...channel, K.enter, K.esc]);
    const stopped = await host.prompt();
    assert.equal(stopped.deliveries.filter((entry) => entry.ok && !entry.skipped).length, 0, "逐规则显式渠道必须同样停止");
    assert.ok(stopped.deliveries.every((entry) => entry.skipped)); assert.equal(stopped.notifies, 0);
    assert.match(driver.renders.at(-1).join(""), /暂无可用接收方式/);
    assert.doesNotMatch(driver.renders.at(-1).join(""), /已应用|仅本对话|Ctrl\+/);
    await drive([...channel, K.enter, K.esc]);
    assert.equal((await host.prompt()).deliveries.length, 1);
    assert.equal(fs.readFileSync(host.userConfigPath, "utf8"), before);
    assert.ok(!driver.renders.some((frame) => frame[0].startsWith("确认应用")), "已有路由的普通开关无需确认");
    await drive([...channel, K.enter, K.ctrlS, K.esc]);
    assert.equal(host.readUserConfigRaw().providers.find((p) => p.id === "terminal").enabled, false);
    assert.deepEqual(host.readUserConfigRaw().channels, []);
    assert.deepEqual(host.readUserConfigRaw().rules.runCompleted.channels, ["terminal"]);
    assert.equal((await host.prompt()).notifies, 0);
    assert.deepEqual(host.runtimeErrors, []);
  } finally { await host.dispose(); }
});

await step("J13g 真实 Pi 宿主复用凭据核心，缺码/写入失败/重新加载不绕过启用检查", async () => {
  const driver = createUiDriver();
  const raw = { ...NO_COALESCE, channels: [], providers: [{ id: "email", type: "email", enabled: false,
    options: { from: "fake@qq.com", to: ["reader@example.com"] } }], rules: { runFailed: { channels: ["email"] } } };
  const host = await makeHost({ label: "email-credential-host", extensions: [PROBE_ENTRY, PLUGIN_ENTRY], mode: "tui", driver, userConfig: raw });
  const drive = async (keys) => { driver.setKeys(keys); const result = await host.command("/notify"); assert.equal(result.deliveries.length, 0); return result; };
  const email = [K.down, K.down];
  try {
    const before = fs.readFileSync(host.userConfigPath, "utf8");
    await drive([...email, K.enter]);
    assert.match(driver.lastLines.join(""), /连接 QQ 邮箱.*发件 QQ 邮箱.*授权码/);
    const failed = await drive([...email, K.enter, "fake-host-private-code", K.enter]);
    assert.match(driver.lastLines.join(""), /保存.*失败/);
    assert.doesNotMatch(JSON.stringify(driver.renders) + JSON.stringify(failed.plugin), /fake-host-private-code/);
    assert.equal(fs.readFileSync(host.userConfigPath, "utf8"), before);
    process.env.PI_NOTIFY_QQ_SMTP_AUTH_CODE = "fake-host-injection";
    await drive([...email, K.enter]);
    assert.match(driver.lastLines.join(""), /邮箱通知  开启/);
    delete process.env.PI_NOTIFY_QQ_SMTP_AUTH_CODE;
    await drive([...email, K.enter]);
    assert.match(driver.lastLines.join(""), /邮箱通知  关闭/);
    fs.writeFileSync(host.userConfigPath, JSON.stringify({ ...raw, providers: [{ ...raw.providers[0], enabled: true }] }));
    await drive([K.ctrlR]);
    assert.match(driver.lastLines.join(""), /邮箱通知  关闭/, "会话关闭覆盖优先于文件启用，不应误报一次启用");
    const freshDriver = createUiDriver();
    const fresh = await makeHost({ label: "email-reload-preflight", extensions: [PROBE_ENTRY, PLUGIN_ENTRY], mode: "tui", driver: freshDriver, userConfig: raw });
    try {
      fs.writeFileSync(fresh.userConfigPath, JSON.stringify({ ...raw, providers: [{ ...raw.providers[0], enabled: true }] }));
      freshDriver.setKeys([K.ctrlR]);
      assert.equal((await fresh.command("/notify")).deliveries.length, 0);
      assert.match(freshDriver.lastLines.join(""), /未配置授权码/);
      assert.match(freshDriver.lastLines.join(""), /邮箱通知  关闭/);
      const reloaded = await fresh.during(() => fresh.session.reload());
      assert.equal(reloaded.deliveries.length, 0);
      freshDriver.setKeys([K.esc]); await fresh.command("/notify");
      assert.match(freshDriver.lastLines.join(""), /邮箱通知  声明开启（运行时已关闭）/, "重新创建插件的 /reload 也不能绕过前置检查");
      assert.equal(fresh.readUserConfigRaw().providers[0].enabled, true, "只阻止本次启用，不改用户文件");
      assert.deepEqual(fresh.runtimeErrors, []);
    } finally { await fresh.dispose(); }
    assert.deepEqual(host.readUserConfigRaw().channels, []);
    assert.deepEqual(host.readUserConfigRaw().rules.runFailed.channels, ["email"]);
    assert.deepEqual(host.runtimeErrors, []);
  } finally { delete process.env.PI_NOTIFY_QQ_SMTP_AUTH_CODE; await host.dispose(); }
});

await step("J13h 邮箱被运行时关闭后，恢复无关字段不被邮箱不可用牵连", async () => {
  const driver = createUiDriver();
  // The file declares email on, but there is no credential: startup must close only the runtime copy.
  const raw = { ...NO_COALESCE, channels: [], providers: [{ id: "email", type: "email", enabled: true,
    options: { from: "fake@qq.com", to: ["reader@example.com"] } }], content: { mode: "full" } };
  const host = await makeHost({ label: "email-runtime-downgrade", extensions: [PROBE_ENTRY, PLUGIN_ENTRY], mode: "tui", driver, userConfig: raw });
  const module = await import(pathToFileURL(path.join(PLUGIN_DIR, "src", "settings.ts")).href);
  const items = module.buildSettingItems(configModule.loadConfig({ agentDir: host.agentDir }).config);
  const drive = async (keys) => { driver.setKeys(keys); const delta = await host.command("/notify"); assert.equal(delta.deliveries.length, 0); return delta; };
  try {
    assert.equal(host.readUserConfigRaw().providers[0].enabled, true, "文件仍是用户的邮箱声明");
    await drive([K.esc]);
    assert.match(driver.lastLines.join("\n"), /邮箱通知  声明开启（运行时已关闭）/, "缺少授权码时运行时邮箱必须关闭");
    // Enter changes an unrelated field for this conversation only.
    await drive(keysAlongRoute(module, items, "content.mode", { open: true, after: [K.up, K.enter] }));
    // “a” follows the disk default again; the untouched email declaration must not be read as an activation.
    const followed = await drive(keysAlongRoute(module, items, "content.mode", { open: false, after: ["?", "a"] }));
    assert.ok(followed.plugin.some((row) => row.event === "notify_override_cleared" && row.item === "content.mode"),
      `恢复无关默认被邮箱牵连: ${JSON.stringify(followed.plugin.filter((row) => row.event === "log"))}`);
    assert.equal(host.readUserConfigRaw().providers[0].enabled, true, "恢复无关默认不得改写邮箱声明");
    await drive([K.esc]);
    assert.match(driver.lastLines.join("\n"), /邮箱通知  声明开启（运行时已关闭）/, "恢复无关默认后邮箱仍必须不可用");
    // “d” restores an unrelated built-in default through the file transaction, with the same guard.
    const restored = await drive(keysAlongRoute(module, items, "content.mode", { open: false, after: ["?", "d", K.down, K.enter] }));
    assert.ok(restored.plugin.some((row) => row.event === "notify_default_removed" && row.item === "content.mode"),
      `恢复无关内置默认被邮箱牵连: ${JSON.stringify(restored.plugin.filter((row) => row.event === "log"))}`);
    assert.equal(host.readUserConfigRaw().content?.mode, undefined, "无关字段的用户默认应被移除");
    assert.equal(host.readUserConfigRaw().providers[0].enabled, true, "恢复无关默认不得改写邮箱声明");
    await drive([K.esc]);
    assert.match(driver.lastLines.join("\n"), /邮箱通知  声明开启（运行时已关闭）/, "恢复无关内置默认后邮箱仍必须不可用");
    assert.deepEqual(host.runtimeErrors, []);
  } finally { await host.dispose(); }
});

await step("J14 非 TUI 模式守卫：print/json/rpc 都不打开组件、不写盘、凭据不外泄", async () => {
  for (const mode of ["print", "json", "rpc"]) {
    const host = await makeHost({
      label: `settings-${mode}`,
      extensions: [PROBE_ENTRY, PLUGIN_ENTRY],
      mode,
      userConfig: { providers: [{ id: "debug", type: "debug", options: { headers: { "X-Private": "private-value-123" } } }] },
      ui: {
        custom: () => { throw new Error("非 TUI 不得打开 ctx.ui.custom"); },
        select: () => { throw new Error("非 TUI 不得 select"); },
        confirm: () => { throw new Error("非 TUI 不得 confirm"); },
      },
    });
    const before = fs.readFileSync(host.userConfigPath, "utf8");
    const result = await host.command("/notify");
    assert.ok(result.notice.message.includes(host.userConfigPath), `${mode}: 应打印用户默认文件路径`);
    assert.match(result.notice.message, /当前生效值/);
    assert.doesNotMatch(result.notice.message, /private-value-123/, `${mode}: 不得输出渠道凭据`);
    assert.equal(fs.readFileSync(host.userConfigPath, "utf8"), before, `${mode}: 非 TUI 不得写盘`);
    assert.deepEqual(host.runtimeErrors, []);
    await host.dispose();
  }
});

await settings.dispose();


// ---------------------------------------------------------------------------
// Host: final reply from real Pi hooks, offline SMTP capture and terminal projection
// ---------------------------------------------------------------------------

/** Keep fake provider and SMTP overrides local to the host content checks. */
async function withEnv(values, run) {
  const saved = new Map();
  for (const [key, value] of Object.entries(values)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

await step("Ctrl+R 改同 id 的地址、类型或开关后，旧内容不重试也不转投", async () => {
  const posts = [];
  let first = Promise.withResolvers();
  const receiver = http.createServer((req, res) => {
    req.resume();
    posts.push(req.url);
    if (posts.length === 1) first.resolve(res);
    else res.writeHead(204).end();
  });
  await new Promise(resolve => receiver.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${receiver.address().port}`;
  const cp = requireForTest("node:child_process");
  const { fork } = cp;
  let workerClosed;
  cp.fork = (entry, args, options) => {
    const child = fork(entry, args, options);
    if (entry === DELIVERY_WORKER) child.once("close", workerClosed.resolve);
    return child;
  };
  syncBuiltinESMExports();
  const channel = { id: "hook", type: "webhook", enabled: true, options: { url: `${base}/old` } };
  try {
    for (const [label, updated] of [
      ["url", { ...channel, options: { url: `${base}/new` } }],
      ["type", { ...channel, type: "debug", options: {} }],
      ["off", { ...channel, enabled: false }],
      ["reopen", { ...channel, enabled: false }],
    ]) {
      posts.length = 0;
      first = Promise.withResolvers();
      workerClosed = Promise.withResolvers();
      const driver = createUiDriver();
      const raw = { ...NO_COALESCE, channels: ["hook"], providers: [channel], delivery: { concurrency: 1, timeoutMs: 6000, maxRetries: 1 } };
      const host = await makeHost({ label: `rebind-${label}`, extensions: [PROBE_ENTRY, PLUGIN_ENTRY], mode: "tui", driver, userConfig: raw });
      try {
        await host.useModel("probe-fake", "fake-model");
        await host.session.prompt("first offline run");
        const res = await Promise.race([first.promise, sleep(2000).then(() => null)]);
        assert.ok(res, "第一个请求应已抵达旧 Webhook");
        await host.session.prompt("queued offline run");
        res.writeHead(503).end("fixture response");
        await workerClosed.promise;
        await nextTurn(); // 让首轮失败进入退避，再重读设置。
        host.writeUserConfig({ ...raw, providers: [updated] });
        driver.setKeys([K.ctrlR]);
        await host.session.prompt("/notify");
        if (label === "reopen") {
          host.writeUserConfig(raw);
          await host.session.prompt("/notify");
        }
        const receipts = () => deliveries(readJsonl(host.pluginFile));
        const deadline = Date.now() + 3000;
        while (receipts().length < 2 && Date.now() < deadline) await sleep(20);
        assert.deepEqual(posts, ["/old"]);
        assert.deepEqual(receipts().map(row => [row.ok, row.skipped, row.attempts]), [[false, false, 1], [false, true, 0]]);
        assert.match(receipts()[0].error, /HTTP 503/);
        assert.equal(readJsonl(host.pluginFile).filter(row => row.event === "delivery_retry").length, 0);
        if (label !== "off") {
          const fresh = await promptForReceipts(host, 1);
          assert.deepEqual(fresh.deliveries.map(row => [row.ok, row.attempts]), [[true, 1]]);
          const expected = { url: ["/old", "/new"], type: ["/old"], reopen: ["/old", "/old"] };
          assert.deepEqual(posts, expected[label]);
        }
        assert.deepEqual(host.runtimeErrors, []);
      } finally { await host.dispose(); }
    }
  } finally {
    cp.fork = fork;
    syncBuiltinESMExports();
    receiver.closeAllConnections();
    receiver.close();
  }
});

// The plugin always launches the real worker. Intercept only its Node preload in these tests.
function captureMail(label, expectedAuth, readVault = () => undefined) {
  const cp = requireForTest("node:child_process");
  const { fork } = cp;
  const file = path.join(TMP, `${label}-smtp.jsonl`);
  cp.fork = function(modulePath, args, options) {
    if (modulePath !== DELIVERY_WORKER) return fork(modulePath, args, options);
    const vault = readVault();
    return fork(modulePath, args, { ...options,
      execArgv: [...options.execArgv, "--require", path.join(PLUGIN_DIR, "test", "fixtures", "offline-smtp.cjs")],
      env: { ...options.env, NOTIFY_TEST_SMTP_LOG: file, NOTIFY_TEST_EXPECTED_AUTH: expectedAuth,
        NOTIFY_TEST_ACCOUNT_HOME: os.userInfo().homedir, ...(vault ? { NOTIFY_TEST_VAULT: vault } : {}) },
    });
  };
  syncBuiltinESMExports();
  return {
    messages: () => readJsonl(file),
    restore() { cp.fork = fork; syncBuiltinESMExports(); },
  };
}
for (const builtin of [true, false]) await step(`旧配置：缺少 transport 的邮箱不外发、不抢占${builtin ? "内置" : "显式"} QQ 凭据`, async () => {
  newAccount();
  const label = `legacy-transport-${builtin}`;
  const code = "fixture-legacy-only";
  const capture = captureMail(label, code);
  const owner = builtin ? "email" : "explicit";
  const providers = [
    { id: "work", type: "email", enabled: true, options: { from: builtin ? "sender@qq.com" : "another@qq.com", to: ["other@example.org"] } },
    { id: owner, type: "email", enabled: true, options: { from: "sender@qq.com", to: ["local@example.org"],
      ...(!builtin ? { transport: { type: "smtp", profile: "qq" } } : {}) } },
  ];
  try {
    await withEnv({ PI_NOTIFY_QQ_SMTP_AUTH_CODE: code }, async () => {
      const driver = createUiDriver();
      const host = await makeHost({ label, extensions: [PROBE_ENTRY, PLUGIN_ENTRY], mode: "tui", driver,
        userConfig: { ...NO_COALESCE, channels: ["work", owner], content: { mode: "full" }, providers } });
      try {
        await host.useModel("probe-fake", "fake-model");
        const delta = await promptForReceipts(host, 2);
        assert.deepEqual(capture.messages().map(row => row.to), ["local@example.org"]);
        assert.deepEqual(delta.deliveries.filter(row => row.skipped).map(row => [row.providerId, row.attempts]), [["work", 0]]);
        driver.setKeys([{ row: "邮箱管理：work" }, K.enter]);
        await host.command("/notify");
        assert.match(driver.lastLines.join("\n"), /请选择邮件服务商/);
        assert.deepEqual(host.readUserConfigRaw().providers, providers);
      } finally { await host.dispose(); }
    });
  } finally { capture.restore(); }
});

await step("切换已有凭据的服务商并单项保存：新会话须重新开启才投递", async () => {
  newAccount();
  const code = "fixture-next-profile";
  const capture = captureMail("switch-profile", code);
  const from = "sender@qq.com";
  const transport = { type: "smtp", profile: "163" };
  const target = resolveMailTarget({ from, transport });
  const options = { from, to: ["reader@example.org"] };
  try {
    await withEnv({ PI_NOTIFY_QQ_SMTP_AUTH_CODE: "fixture-original", [credentialEnv(target)]: code,
      NOTIFY_TEST_TARGET: JSON.stringify(target) }, async () => {
      const driver = createUiDriver();
      const host = await makeHost({ label: "switch-profile", extensions: [PROBE_ENTRY, PLUGIN_ENTRY], mode: "tui", driver, persisted: true,
        userConfig: { ...NO_COALESCE, channels: ["terminal", "email"], providers: [{ id: "email", type: "email", enabled: true, options }] } });
      const run = async () => {
        await host.useModel("probe-fake", "fake-model");
        const delta = await promptForReceipts(host, 2);
        return delta.deliveries.find(row => row.providerId === "email");
      };
      try {
        driver.setKeys([{ row: "邮箱管理" }, K.enter, { row: "邮件服务商" }, K.enter, K.down, K.enter, { row: "邮件服务商" }, K.ctrlS]);
        await host.command("/notify");
        assert.equal((await run()).skipped, true);
        await host.during(() => host.sessionRuntime.newSession());
        const fresh = await run();
        assert.deepEqual(capture.messages(), []);
        assert.equal(fresh.skipped, true);
        assert.deepEqual(host.readUserConfigRaw().providers, [{ id: "email", type: "email", enabled: false, options: { ...options, transport } }]);
        driver.setKeys([{ row: "邮箱通知" }, K.enter]);
        await host.command("/notify");
        assert.equal((await run()).ok, true);
        assert.deepEqual(capture.messages().map(row => row.to), options.to);
      } finally { await host.dispose(); }
    });
  } finally { capture.restore(); }
});

// 两个目标都能认证。即使预期跳过，也给 Worker 配好对应的离线传输，避免把认证失败误判为未授权。
async function withSessionMail(label, exercise) {
  newAccount();
  const from = "sender@163.com";
  const relay = { type: "smtp", profile: "custom", host: "relay.example.org", port: 587, security: "starttls", username: "service" };
  const preset = { type: "smtp", profile: "163" };
  const target = transport => resolveMailTarget({ from, transport });
  const defaults = (transport, enabled = false, to = "reader@example.org") => ({ ...NO_COALESCE, channels: ["terminal", "email"],
    providers: [{ id: "email", type: "email", enabled, options: { from, to: [to], transport } }] });
  const capture = captureMail(label, "unused");
  try {
    await withEnv({ [credentialEnv(target(relay))]: "fixture-relay", [credentialEnv(target(preset))]: "fixture-163" }, async () => {
      const driver = createUiDriver();
      const host = await makeHost({ label, extensions: [PROBE_ENTRY, PLUGIN_ENTRY], mode: "tui", driver, persisted: true, userConfig: defaults(relay) });
      const drive = async (...keys) => {
        driver.setKeys(keys);
        await host.command("/notify");
      };
      const toggle = () => drive({ row: "邮箱通知" }, K.enter);
      const resume = async file => {
        await host.during(() => host.sessionRuntime.newSession());
        await host.during(() => host.sessionRuntime.switchSession(file));
      };
      const complete = async (transport, count) => {
        await host.useModel("probe-fake", "fake-model");
        const account = target(transport);
        const accounts = { [from]: { ...account, environment: credentialEnv(account) } };
        return withEnv({ NOTIFY_TEST_TARGET: JSON.stringify(account), NOTIFY_TEST_ACCOUNTS: JSON.stringify(accounts) },
          () => promptForReceipts(host, count));
      };
      const run = async (transport, enabled, recipient = "reader@example.org", id = "email") => {
        const before = capture.messages().length;
        const result = await complete(transport, 2);
        const receipt = result.deliveries.find(row => row.providerId === id);
        assert.ok(result.deliveries.some(row => row.providerId === "terminal" && row.ok));
        assert.deepEqual(capture.messages().slice(before).map(row => row.to), enabled ? [recipient] : [], target(transport).host);
        assert.deepEqual([receipt.ok, receipt.skipped, receipt.attempts], enabled ? [true, false, 1] : [false, true, 0]);
        if (!enabled) assert.match(receipt.error, /已关闭/);
      };
      const runSilent = async transport => {
        const before = capture.messages().length;
        const result = await complete(transport, 0);
        assert.ok(result.probe.some(row => row.ev === "assistant_stop" && row.stopReason === "stop"));
        assert.ok(result.probe.some(row => row.ev === "settled_exit"));
        assert.deepEqual(capture.messages().slice(before).map(row => row.to), []);
        assert.deepEqual(result.deliveries, []);
        assert.equal(result.notifies, 0);
        assert.ok(!result.plugin.some(row => row.event === "submit"));
      };
      try {
        await exercise({ host, relay, preset, defaults, run, runSilent, drive, toggle, resume });
      } finally { await host.dispose(); }
    });
  } finally { capture.restore(); }
}

for (const id of ["work", "secretary"]) {
  await step(`动态渠道 ID ${id}：默认开启，明确关闭后恢复会话不重新投递`, () =>
    withSessionMail(`mail-id-${id}`, async ({ host, relay, defaults, run, drive, resume }) => {
      const raw = defaults(relay, true);
      raw.channels = ["terminal", id];
      raw.providers[0].id = id;
      raw.providers.push({ id: "terminal", type: "terminal" });
      host.writeUserConfig(raw);
      await reloadViaUi(host);
      await run(relay, true, "reader@example.org", id);
      await drive({ row: `邮箱管理：${id}` }, K.enter, { row: id }, K.enter);
      await run(relay, false, "reader@example.org", id);
      await resume(host.session.sessionFile);
      await run(relay, false, "reader@example.org", id);
    }));
}

for (const path of ["Ctrl+R", "resume"]) {
  await step(`${path}：新增同名异类渠道时隔离冲突，保留另一邮箱的关闭决定`, () =>
    withSessionMail(`mail-conflict-${path}`, async ({ host, relay, defaults, run, drive, toggle, resume }) => {
      const raw = defaults(relay, true);
      raw.providers.push({ id: "terminal", type: "terminal" });
      host.writeUserConfig(raw);
      await reloadViaUi(host);
      await run(relay, true);
      await toggle();
      await drive({ row: "邮箱管理" }, K.enter, { row: "添加邮箱账号" }, K.enter, { row: "163 邮箱" }, K.enter, "work", K.enter);
      const file = host.session.sessionFile;
      const reload = () => path === "resume" ? resume(file) : reloadViaUi(host);
      const change = id => host.writeUserConfig({ ...raw, providers: [...raw.providers, { id, type: "debug" }] });
      change("other");
      await reload();
      await run(relay, false);
      change("work");
      await reload();
      await run(relay, false);
      assert.match(await statusViaUi(host), /冲突/);
      await toggle();
      await run(relay, true);
    }));
}

await step("最新快照含凭据字段时保留关闭，不复活上一份已授权的会话快照", () =>
  withSessionMail("mail-invalid-latest", async ({ host, relay, run, toggle, resume }) => {
    await toggle();
    await run(relay, true);
    host.session.sessionManager.appendCustomEntry("notify-session-overlay", {
      sessionId: host.session.sessionId, patch: {}, providers: { email: false },
      providerOptions: { work: { nested: [{ password: "fixture-do-not-echo" }] } },
    });
    await resume(host.session.sessionFile);
    await run(relay, false);
    const status = await statusViaUi(host);
    assert.match(status, /快照/);
    assert.doesNotMatch(status + fs.readFileSync(host.pluginFile, "utf8"), /fixture-do-not-echo/);
  }));

await step("历史失败规则损坏不妨碍关闭通知总开关，重读和恢复后仍静默并保留诊断", () =>
  withSessionMail("mail-invalid-rule", async ({ host, relay, defaults, run, runSilent, drive, resume }) => {
    const raw = defaults(relay, true);
    host.writeUserConfig(raw);
    await reloadViaUi(host);
    await run(relay, true);
    const file = host.session.sessionFile;
    host.session.sessionManager.appendCustomEntry("notify-session-overlay", {
      sessionId: host.session.sessionId, patch: { rules: { runFailed: { channels: null } } }, providers: {}, providerOptions: {},
    });
    await resume(file);
    assert.match(await statusViaUi(host), /rules\.runFailed\.channels/);
    await run(relay, true);
    await drive({ row: "通知总开关" }, K.enter);
    await runSilent(relay);
    assert.doesNotMatch(host.driver.lastLines.join("\n"), /未应用通知总开关/);
    await reloadViaUi(host);
    await runSilent(relay);
    await resume(file);
    await runSilent(relay);
    assert.match(await statusViaUi(host), /rules\.runFailed\.channels/);
    await drive({ row: "通知总开关" }, K.enter);
    assert.match(host.driver.lastLines.join("\n"), /未应用通知总开关/, "重新开启仍须通过配置校验");
    await runSilent(relay);
    assert.deepEqual(host.readUserConfigRaw(), raw);
  }));

await step("局部选项校验失败不恢复默认投递；有效的会话授权仍按会话收件人发送", () =>
  withSessionMail("mail-invalid-options", async ({ host, relay, defaults, run, toggle, resume }) => {
    const raw = defaults(relay, true);
    raw.providers.push({ id: "terminal", type: "terminal" }, { ...raw.providers[0], id: "backup" });
    host.writeUserConfig(raw);
    await reloadViaUi(host);
    await run(relay, true);
    const file = host.session.sessionFile;
    const append = data => host.session.sessionManager.appendCustomEntry("notify-session-overlay", {
      sessionId: host.session.sessionId, patch: {}, ...data,
    });
    append({ providers: {}, providerOptions: { email: { to: ["invalid"] } } });
    await resume(file);
    await run(relay, false);
    assert.match(await statusViaUi(host), /渠道已关闭/);
    append({ providers: {}, providerOptions: {} });
    await resume(file);
    await toggle();
    await run(relay, false);
    await toggle();
    const confirmed = host.session.sessionManager.getEntries().findLast(entry => entry.customType === "notify-session-overlay").data.providers;
    append({ providers: confirmed, providerOptions: { backup: { transport: {} }, email: { to: ["new@example.org"] } } });
    await resume(file);
    await run(relay, true, "new@example.org");
    await toggle();
    await run(relay, false);
  }));

await step("会话 A 的开启不能授权会话 B 单项保存的新邮箱；重新开启与明确关闭均可跨会话恢复", () =>
  withSessionMail("mail-session-switch", async ({ host, relay, preset, defaults, run, drive, toggle, resume }) => {
    await toggle();
    await run(relay, true);
    const sessionA = host.session.sessionFile;
    await host.during(() => host.sessionRuntime.newSession());
    await drive({ row: "邮箱管理" }, K.enter, { row: "邮件服务商" }, K.enter, K.up, K.enter, { row: "邮件服务商" }, K.ctrlS);
    assert.deepEqual(host.readUserConfigRaw().providers, defaults(preset).providers);
    await run(preset, false);
    await host.during(() => host.sessionRuntime.switchSession(sessionA));
    await run(preset, false);
    await toggle();
    await run(preset, true);
    await drive({ row: "邮箱通知" }, K.ctrlS);
    assert.deepEqual(host.readUserConfigRaw().providers, defaults(preset, true).providers);
    await toggle();
    await run(preset, false);
    host.writeUserConfig(defaults(relay, true));
    await reloadViaUi(host);
    await run(relay, false);
    await resume(sessionA);
    await run(relay, false);
  }));

await step("同目标恢复保留开启和新收件人；Ctrl+R 切换授权目标后须重新开启", () =>
  withSessionMail("mail-session-reload", async ({ host, relay, preset, defaults, run, toggle, resume }) => {
    await toggle();
    await run(relay, true);
    const sessionA = host.session.sessionFile;
    const updated = defaults({ ...relay, host: relay.host.toUpperCase() }, false, "updated@example.org");
    updated.providers[0].options.subjectPrefix = "[Updated]";
    host.writeUserConfig(updated);
    await resume(sessionA);
    await run(relay, true, "updated@example.org");
    host.writeUserConfig(defaults(preset));
    await reloadViaUi(host);
    await run(preset, false);
    await toggle();
    await resume(sessionA);
    await run(preset, true);
  }));

await step("旧会话只有邮箱开启布尔值时不猜测目标，重新确认后才投递", () =>
  withSessionMail("mail-session-legacy", async ({ host, relay, run, toggle, resume }) => {
    await run(relay, false);
    const sessionA = host.session.sessionFile;
    host.session.sessionManager.appendCustomEntry("notify-session-overlay", {
      sessionId: host.session.sessionId, patch: {}, providers: { email: true }, providerOptions: {},
    });
    await resume(sessionA);
    await run(relay, false);
    await toggle();
    await run(relay, true);
  }));

await step("多账号：真实结算按独立规则并发投递，同服务商凭据互不通用，缺码只关闭该实例", async () => {
  newAccount();
  const capture = captureMail("multiple-accounts", "never-used");
  const accounts = {};
  const env = { PI_NOTIFY_QQ_SMTP_AUTH_CODE: "fixture-legacy-only" };
  const providers = ["primary", "backup", "relay", "missing", "other-route"].map(id => {
    const transport = id === "relay" ? { type: "smtp", profile: "custom", host: "mail.example.org", port: 587, security: "starttls", username: "service" }
      : { type: "smtp", profile: "163" };
    const options = { transport, from: `${id}@163.com`, to: [`${id}@example.org`] };
    const target = resolveMailTarget(options);
    const environment = credentialEnv(target);
    accounts[options.from] = { environment, host: target.host, username: target.username };
    if (id !== "missing") env[environment] = `fixture-${id}-only`;
    return { id, type: "email", enabled: true, options };
  });
  const channels = ["primary", "backup", "relay", "missing"];
  try {
    await withEnv({ ...env, NOTIFY_TEST_ACCOUNTS: JSON.stringify(accounts) }, async () => {
      const host = await makeHost({ label: "multiple-accounts", extensions: [PROBE_ENTRY, PLUGIN_ENTRY],
        userConfig: { ...NO_COALESCE, channels: ["other-route"], providers, rules: { runCompleted: { channels } } } });
      try {
        await host.useModel("probe-fake", "fake-model");
        const result = await promptForReceipts(host, channels.length);
        assert.deepEqual(result.deliveries.filter(row => row.ok).map(row => row.providerId).sort(), ["backup", "primary", "relay"]);
        assert.deepEqual(result.deliveries.filter(row => row.skipped).map(row => [row.providerId, row.attempts]), [["missing", 0]]);
        assert.deepEqual(capture.messages().map(row => row.to).sort(), ["backup@example.org", "primary@example.org", "relay@example.org"]);
        for (const code of Object.values(env)) assert.ok(!JSON.stringify(result.plugin).includes(code));
      } finally { await host.dispose(); }
    });
  } finally { capture.restore(); }
});

await step("投递邮箱不在 Pi 读取凭据：缺码产生不可用回执，挂起的凭据读取受子进程时限控制", async () => {
  newAccount();
  const binding = requireForTest("@napi-rs/keyring");
  const original = binding.Entry;
  let parentReads = 0;
  binding.Entry = class {
    getPassword() { parentReads += 1; return null; }
  };
  const code = "fixture-startup-only";
  const readLog = path.join(TMP, "delivery-credential-read.jsonl");
  const capture = captureMail("delivery-credential", code);
  let host;
  try {
    await withEnv({ PI_NOTIFY_QQ_SMTP_AUTH_CODE: code }, async () => {
      host = await makeHost({ label: "delivery-credential", extensions: [PROBE_ENTRY, PLUGIN_ENTRY],
        // The budget covers two attempts. Allow the worker to start and reach the fake vault
        // before the stalled read times out, still within promptForReceipts' five-second wait.
        userConfig: { ...NO_COALESCE, channels: ["email"], delivery: { timeoutMs: 6000, maxRetries: 1 },
          providers: [{ id: "email", type: "email", enabled: true, options: { from: "sender@qq.com", to: ["reader@example.com"] } }] } });
    });
    await host.useModel("probe-fake", "fake-model");
    for (const mode of ["missing", "stall"]) {
      const delta = await withEnv({ NOTIFY_TEST_VAULT_READ_LOG: readLog, NOTIFY_TEST_VAULT_MODE: mode }, () => promptForReceipts(host, 1));
      assert.equal(parentReads, 0, "投递中的凭据读取不得进入 Pi 进程");
      assert.equal(delta.deliveries.length, 1);
      const [receipt] = delta.deliveries;
      assert.equal(receipt.ok, false);
      assert.equal(receipt.attempts, 1);
      assert.equal(receipt.skipped, mode === "missing", `${mode}: ${receipt.error}`);
      assert.match(receipt.error, mode === "missing" ? /未配置授权码/ : /投递超时.*结果未知/);
      assert.equal(delta.plugin.filter(row => row.event === "delivery_retry").length, 0);
      assert.deepEqual(capture.messages(), []);
      const reads = readJsonl(readLog);
      assert.deepEqual(reads.map(row => row.mode), mode === "missing" ? ["missing"] : ["missing", "stall"]);
      assert.ok(reads.every(row => row.pid !== process.pid));
    }
  } finally {
    await host?.dispose();
    binding.Entry = original;
    capture.restore();
  }
});

// Both journeys enter through /notify and settle a real offline Agent session. Only the
// external vault, DNS and SMTP edges are fixtures; no manual submission or route patch.
for (const existing of [true, false]) await step(existing ? "邮箱旅程：修复 v0.2.3 未使用渠道" : "邮箱旅程：从空 Profile 连接并启用", async () => {
  newAccount();
  const binding = requireForTest("@napi-rs/keyring"); // isolate-keyring preloaded before the plugin
  const original = binding.Entry;
  const code = "fixture-journey-only";
  let saved = existing ? code : null;
  const fileConfirmation = process.platform === "linux" && !existing;
  binding.Entry = class {
    constructor() { if (fileConfirmation) throw new Error("No DBus session or Secret Service provider found"); }
    getPassword() { return saved; }
    setPassword(value) { saved = value; }
  };
  const driver = createUiDriver();
  const label = existing ? "email-repair" : "email-first";
  const capture = captureMail(label, code, () => saved);
  let host;
  try {
    host = await makeHost({ label, extensions: [PROBE_ENTRY, PLUGIN_ENTRY], mode: "tui", persisted: true, driver,
      userConfig: existing ? { ...NO_COALESCE, channels: ["terminal"], providers: [{ id: "email", type: "email", enabled: true,
        options: { from: "sender@qq.com", to: ["reader@example.com"] } }] } : undefined });
    const drive = async (keys) => {
      driver.setKeys(keys);
      const result = await host.command("/notify");
      assert.equal(result.deliveries.length, 0);
      assert.ok(!JSON.stringify(driver.renders).includes(code));
      return driver.lastLines.join("\n");
    };
    const open = (row) => [{ row }, K.enter];
    const run = async (expectEmail, routed = expectEmail) => {
      await host.useModel("probe-fake", "fake-model");
      const before = capture.messages().length;
      const delta = await promptForReceipts(host, expectEmail ? 2 : 1);
      const accepted = capture.messages();
      const submit = delta.plugin.find((entry) => entry.event === "submit");
      assert.equal(submit?.kind, "run_completed");
      assert.deepEqual(submit.channels, routed ? ["terminal", "email"] : ["terminal"]);
      assert.ok(delta.probe.some((row) => row.ev === "settled_enter" && row.isIdle));
      const results = delta.deliveries.filter((row) => row.kind === "run_completed" && row.ok && !row.skipped);
      assert.deepEqual(results.map((row) => row.providerId).sort(), expectEmail ? ["email", "terminal"] : ["terminal"]);
      assert.equal(accepted.length - before, expectEmail ? 1 : 0);
      if (expectEmail) {
        assert.notEqual(accepted.at(-1).pid, process.pid);
        assert.equal(accepted.at(-1).to, "reader@example.com");
        assert.match(accepted.at(-1).subject, /^\[Pi\]已完成/);
        console.log(`    ${label}: agent_settled → run_completed → ${results.map((row) => row.providerId).join(", ")}；模拟 SMTP 已接受 ${accepted.at(-1).to}`);
      }
    };
    let previous;
    if (existing) {
      // Another existing session has explicitly opted out. Saving the repair must not reopen it.
      await drive(open("邮箱通知"));
      await run(false);
      previous = host.session.sessionFile;
      await host.during(() => host.sessionRuntime.newSession());
      await run(false);
      const unused = await drive(open("邮箱管理"));
      assert.match(unused, /当前没有提醒通过邮箱发送/);
      assert.match(unused, /→ 设置接收方式/);
      if (process.env.PI_NOTIFY_ACCEPTANCE_FRAMES === "1") console.log(unused);
      await drive([...open("邮箱管理"), ...open("设置接收方式"), K.down, K.enter]);
    } else {
      assert.match(await drive(open("邮箱通知")), /发件 QQ 邮箱[\s\S]*粘贴授权码/);
      const keys = [...open("邮箱通知"), "sender@qq.com", "\t", code, K.enter];
      if (fileConfirmation) keys.push(K.up, K.enter);
      keys.push("reader@example.com", K.enter, K.down, K.enter);
      assert.match(await drive(keys), /邮箱通知  开启/);
      assert.equal(host.readUserConfigRaw(), undefined);
    }
    await run(true);
    await host.during(() => host.session.reload());
    assert.match(await drive(open("邮箱管理")), /接收提醒：运行完成/);
    const unsaved = host.session.sessionFile;
    await host.during(() => host.sessionRuntime.newSession());
    assert.match(await drive(open("邮箱管理")), existing ? /当前没有提醒通过邮箱发送/ : /下一步：填写发件/);
    await host.during(() => host.sessionRuntime.switchSession(unsaved));
    const review = await drive(open("保存为默认设置"));
    assert.match(review, /统一接收选择/);
    if (!existing) assert.match(review, /邮箱通知：开启/);
    await drive([...open("保存为默认设置"), K.down, K.enter]);
    assert.deepEqual(host.readUserConfigRaw().channels, ["terminal", "email"]);
    assert.equal(host.readUserConfigRaw().rules, undefined);
    await host.during(() => host.sessionRuntime.newSession());
    await run(true);
    if (previous) {
      await host.during(() => host.sessionRuntime.switchSession(previous));
      await run(false, true);
    }
    assert.ok(!fs.readFileSync(host.pluginFile, "utf8").includes(code));
    assert.deepEqual(host.runtimeErrors, []);
  } finally {
    await host?.dispose();
    binding.Entry = original;
    capture.restore();
  }
});

await step("R 实际宿主：旧配置简要，显式完整仅邮件发送多轮工具后的最终回复", async () => {
  newAccount();
  const capture = captureMail("content", "test-only");
  const finalReply = "\n# PRIVATE FINAL\n\n- list\n  - nested\n\n```js\n\tconst a = '<tag>';\n```\n\n" + "long paragraph\n".repeat(200) + "final tail\n";
  const config = {
    ...NO_COALESCE,
    channels: ["terminal", "email"],
    providers: [{ id: "email", type: "email", enabled: true, options: { from: "fake@qq.com", to: ["reader@example.com"] } }],
    content: { includeAssistantExcerpt: true },
  };
  try {
    await withEnv({ PI_NOTIFY_QQ_SMTP_AUTH_CODE: "test-only", PROBE_ASSISTANT_TEXT: finalReply,
      PROBE_COST_USD: "0.0246", PROBE_CONTEXT_TOKENS: "42000",
      PROBE_REASONING_STATE: JSON.stringify({ reasoning_opaque: "PRIVATE REASONING STATE" }) }, async () => {
      const host = await makeHost({ label: "content", extensions: [PROBE_ENTRY, PLUGIN_ENTRY], noTools: "builtin",
        mode: "tui", userConfig: config, driver: createUiDriver() });
      try {
        await host.useModel("probe-fake", "fake-model");
        async function run(name, totalCost) {
          const before = capture.messages().length;
          const delta = await promptForReceipts(host, 2);
          const messages = capture.messages();
          assert.equal(messages.length, before + 1);
          assert.notEqual(messages.at(-1).pid, process.pid);
          assert.equal(delta.osc.osc777.length, 1);
          const [osc] = delta.osc.osc777;
          const title = oscTitle(osc);
          assert.ok(title.startsWith("已完成 ["));
          assert.ok(title.endsWith(`，${totalCost}] - ${name}`));
          assert.equal(oscBody(osc), "");
          assert.doesNotMatch(osc, /PRIVATE|上下文|final tail/);
          const message = messages.at(-1);
          assert.equal(message.subject, `[Pi]${title}`);
          assert.ok(!message.html?.includes(title));
          return message;
        }
        const brief = await run("content", "$0.0246");
        assert.equal(brief.text, "");
        host.session.setSessionName("重构登录");
        await host.drain();
        host.writeUserConfig({ ...config, content: { mode: "full" } });
        await reloadViaUi(host);
        const full = await withEnv({ PROBE_TOOL_TURNS: "2" }, () => run("重构登录", "$0.0738"));
        const final = host.session.messages.findLast((message) => message.role === "assistant");
        assert.ok(final.content.some((block) => block.type === "thinking" && block.thinking === ""
          && block.thinkingSignature === process.env.PROBE_REASONING_STATE));
        assert.equal(full.text, `当前上下文已使用 42%\n\nAgent回复\n\n${finalReply}`);
        assert.match(full.html, /<h1>PRIVATE FINAL<\/h1>[\s\S]*<code>\tconst a = &#39;&lt;tag&gt;&#39;;<\/code>/);
        assert.doesNotMatch(full.html, /PRIVATE REASONING STATE/);
        const empty = await withEnv({ PROBE_TOOL_TURNS: "2", PROBE_ASSISTANT_TEXT: "" }, () => run("重构登录", "$0.0738"));
        assert.equal(empty.text, "当前上下文已使用 42%\n\nAgent回复\n\n没有最终回复。");
        const log = readJsonl(host.pluginFile);
        assert.doesNotMatch(JSON.stringify(log), /PRIVATE|final tail|重构登录/);
        assert.deepEqual(host.runtimeErrors, []);
      } finally { await host.dispose(); }
    });
  } finally {
    capture.restore();
  }
});

// ---------------------------------------------------------------------------
// Host 8: coalescing window and cooldown - the defaults really take effect under a real host
// ---------------------------------------------------------------------------

await step("L0 默认参数的合并/冷却与出厂默认一致", () => {
  const config = configModule.defaultConfig();
  assert.equal(config.coalesce.windowMs, 1500);
  assert.equal(config.coalesce.cooldownMs, 3000);
  assert.equal(config.coalesce.toolFailureWindowMs, 10000);
  assert.equal(config.rules.toolFailed.mode, "aggregate");
  assert.deepEqual(config.rules.waitingForUser.kinds, ["select", "confirm", "input", "editor"]);
  assert.equal(config.delivery.circuitBreakerFailures, 3);
});

const coalesceHost = await makeHost({ label: "coalesce", extensions: [PROBE_ENTRY, PLUGIN_ENTRY] });
await coalesceHost.useModel("probe-fake", "fake-model");

await step("L1 默认配置：极短时间内的两次运行只发一条（同 kind 冷却）", async () => {
  const first = await coalesceHost.prompt("hi");
  assert.equal(first.deliveries.length, 1, "第一次运行应当投递");
  assert.equal(first.notifies, 1);

  const second = await coalesceHost.prompt("hi");
  assert.equal(second.deliveries.length, 0, "冷却窗口内的第二次运行不应再发一条");
  assert.equal(second.notifies, 0, "冷却窗口内不得再写 OSC");
  assert.equal(second.plugin.filter((row) => row.event === "cooldown_drop").length, 1, "被拦下必须留痕（否则等于静默丢失）");
});

await step("L2 cooldownMs=0 后恢复「每次运行各发一条」（参数真的被读取）", async () => {
  coalesceHost.writeUserConfig({ version: 1, coalesce: { windowMs: 0, cooldownMs: 0 } });
  await coalesceHost.during(() => coalesceHost.session.reload());
  const first = await coalesceHost.prompt("hi");
  const second = await coalesceHost.prompt("hi");
  assert.equal(first.deliveries.length, 1);
  assert.equal(second.deliveries.length, 1, "冷却已关闭却仍被拦下");
  assert.notEqual(first.deliveries[0].dedupeKey, second.deliveries[0].dedupeKey);
});

await coalesceHost.dispose();

// ---------------------------------------------------------------------------
// Host 9: tool failures, compaction failure and waiting for user input
//
// A tool failure is injected as a real `tool_execution_end` **while the run is still active** (located
// by the probe's `agent_start`, not by a guessed sleep): `PROBE_DELAY_MS` makes the fake provider
// answer 250ms later, which leaves a wide enough window.
// ---------------------------------------------------------------------------

const S6_BASE = {
  version: 1,
  // Cooldown and coalescing off, so hook behaviour itself is what gets pinned down; cooldown is covered
  // by L1/L2 and K3.
  coalesce: { windowMs: 0, cooldownMs: 0 },
  rules: {
    toolFailed: { enabled: true, level: "warning", channels: ["terminal"] },
    compactFailed: { enabled: true, level: "error", channels: ["terminal"] },
    waitingForUser: { enabled: true, level: "info", channels: ["terminal"] },
  },
};

const s6 = await makeHost({
  label: "s6",
  extensions: [PROBE_ENTRY, PLUGIN_ENTRY],
  mode: "tui",
  userConfig: S6_BASE,
  driver: createUiDriver(),
});
await s6.useModel("probe-fake", "fake-model");
s6.setModelDelay(250);

/** Rewrites the config, reloads (re-reading from disk) and returns the plugin delta produced by the reload. */
async function reconfigure(host, raw) {
  host.writeUserConfig(raw);
  return host.during(() => host.session.reload());
}

await step("K1 聚合模式：工具失败并入运行结果，一次运行仍然只发一条", async () => {
  const delta = await s6.promptWithToolFailures(["bash"]);
  assert.equal(delta.deliveries.length, 1, `期望 1 条投递，实际 ${delta.deliveries.length} 条`);
  assert.equal(delta.deliveries[0].kind, "run_completed");
  assert.equal(delta.notifies, 1, "工具失败不得另发一条");
  assert.equal(oscBody(delta.osc.osc777[0]), "工具执行失败 1 次");
  const settled = findBy(readJsonl(s6.pluginFile), (row) => row.event === "run_settled", "run_settled");
  assert.equal(settled.toolFailures, 1, "lifecycle 未累积工具失败");
});

await step("K2 运行结果不通知时，聚合的工具失败仍提醒失败次数", async () => {
  await reconfigure(s6, { ...S6_BASE, rules: { ...S6_BASE.rules, runCompleted: { enabled: false } } });
  const delta = await s6.promptWithToolFailures(["bash", "read"]);
  assert.equal(delta.deliveries.length, 1);
  assert.equal(delta.deliveries[0].kind, "tool_failed");
  assert.equal(delta.deliveries[0].level, "warning");
  assert.match(oscTitle(delta.osc.osc777[0]), /工具执行失败/);
  assert.equal(oscBody(delta.osc.osc777[0]), "累计失败 2 次");
});

await step("K3 immediate 模式：工具一失败就提醒，同 run 的后续事件被合并窗口吸收", async () => {
  await reconfigure(s6, {
    ...S6_BASE,
    // Later events of the same run, a second tool and the run result, are absorbed by the default
    // 1500ms window.
    coalesce: { windowMs: 1500, cooldownMs: 0 },
    rules: {
      ...S6_BASE.rules,
      runCompleted: { enabled: true },
      toolFailed: { enabled: true, level: "warning", channels: ["terminal"], mode: "immediate", threshold: 1 },
    },
  });
  const delta = await s6.promptWithToolFailures(["bash", "read"]);
  assert.equal(delta.deliveries.length, 1, `immediate 模式下只应有一条（后续被合并），实际 ${delta.deliveries.length}`);
  assert.equal(delta.deliveries[0].kind, "tool_failed");
  assert.match(delta.deliveries[0].dedupeKey, /:tool_failed:bash$/);
  assert.ok(
    delta.plugin.filter((row) => row.event === "coalesce_drop").length >= 1,
    "同一 run 的后续事件应被合并窗口拦下并留痕",
  );
  assert.equal(delta.notifies, 1);
});

await step("K4 压缩失败立即提醒（error）；用户自己取消（aborted）不发", async () => {
  const failed = await s6.during(() =>
    s6.emit({
      type: "session_compact_failed",
      reason: "overflow",
      errorMessage: "context overflow recovery failed",
      aborted: false,
      willRetry: true,
      fromExtension: false,
    }));
  assert.equal(failed.deliveries.length, 1, "压缩失败必须能发出去（手工 /compact 没有 settled 可等）");
  assert.equal(failed.deliveries[0].kind, "compact_failed");
  assert.match(oscTitle(failed.osc.osc777[0]), /上下文压缩失败/);
  assert.equal(failed.deliveries[0].level, "error");
  assert.equal(failed.notifies, 1);

  const aborted = await s6.during(() =>
    s6.emit({
      type: "session_compact_failed",
      reason: "manual",
      aborted: true,
      willRetry: false,
      fromExtension: false,
    }));
  assert.equal(aborted.deliveries.length, 0, "用户自己取消的压缩不应发通知");
  assert.equal(aborted.notifies, 0);
});

await step("K5 等待输入：真 select 触发一条；custom 永久排除；end 能复位", async () => {
  const delta = await s6.command("/probe-prompt");
  assert.equal(delta.deliveries.length, 1, `等待输入未通知: ${JSON.stringify(delta.deliveries)}`);
  assert.equal(delta.deliveries[0].kind, "waiting_for_user");
  assert.match(oscTitle(delta.osc.osc777[0]), /等待输入/);
  assert.equal(delta.deliveries[0].level, "info");
  assert.ok(delta.osc.osc777[0].includes("选择 A"), `标题应带过来: ${delta.osc.osc777[0]}`);

  const starts = delta.plugin.filter((row) => row.event === "lifecycle_prompt_start");
  const ends = delta.plugin.filter((row) => row.event === "lifecycle_prompt_end");
  assert.equal(starts.length, 1, "真实 select 应产生 1 个 start span");
  assert.equal(starts[0].kind, "select");
  assert.equal(ends.length, 1, "select 返回后应产生 1 个 end span");
  assert.equal(ends[0].depth, 0, "end 应把等待计数复位");

  // `custom` says nothing about user input because the loader and progress UI emit it too, so it is
  // excluded permanently.
  const custom = await s6.during(() => s6.emit({ type: "ui_prompt_start", reason: "ui_prompt", kind: "custom" }));
  assert.equal(custom.deliveries.length, 0, "custom 提示不得产生通知");
  assert.equal(custom.notifies, 0);

  // A nested prompt produces no inner span and the end reports the outer kind, so the two cannot be
  // paired by kind.
  await s6.emit({ type: "ui_prompt_start", reason: "ui_prompt", kind: "confirm", title: "确认 X" });
  const waiting = await statusViaUi(s6);
  assert.match(waiting, /等待用户输入/, "status 应反映 waiting 状态");
  await s6.emit({ type: "ui_prompt_end", reason: "ui_prompt", kind: "confirm", title: "确认 X" });
  const afterEnd = await statusViaUi(s6);
  assert.doesNotMatch(afterEnd, /等待用户输入/, "end 之后应复位");
});

await step("K6 shutdown/reload 兜底复位 waiting（强杀时可能收不到 end）", async () => {
  await s6.emit({ type: "ui_prompt_start", reason: "ui_prompt", kind: "input", title: "输入 Y" });
  const before = await statusViaUi(s6);
  assert.match(before, /等待用户输入/);

  await s6.during(() => s6.session.reload());
  const after = await statusViaUi(s6);
  assert.doesNotMatch(after, /等待用户输入/, "reload 后不得还挂着等待状态");
});

s6.setModelDelay(undefined);
await s6.dispose();

// ---------------------------------------------------------------------------
// Host 10: webhook end to end - adding a channel means one new file, one registry line and one config entry
// ---------------------------------------------------------------------------

await step("真实 Pi Webhook 代理：环境删除或替换后仍用原 CONNECT；NO_PROXY 仍可跳过", async () => {
  const posts = [];
  const connects = [];
  const sink = http.createServer((req, res) => {
    posts.push(req.method);
    req.resume();
    res.writeHead(204).end();
  });
  sink.on("connect", (_req, socket) => {
    posts.push("unexpected CONNECT");
    socket.destroy();
  });
  const proxy = http.createServer();
  proxy.on("connect", (req, socket) => {
    connects.push(req.headers["proxy-authorization"]);
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  });
  const listen = server => new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
  const networkLog = path.join(TMP, "proxy-worker-network.jsonl");
  try {
    const sinkPort = await listen(sink);
    const proxyPort = await listen(proxy);
    const fixture = path.join(PLUGIN_DIR, "test", "fixtures", "proxy-host.mjs");
    await promisify(execFile)(process.execPath, [fixture, `http://127.0.0.1:${sinkPort}/hook?token=synthetic-query`, "pi", networkLog], {
      timeout: 12_000, cwd: TMP, env: { ...process.env, HOME: TMP, USERPROFILE: TMP, PI_CODING_AGENT_DIR: TMP,
        NODE_OPTIONS: "", NODE_USE_ENV_PROXY: "", NODE_EXTRA_CA_CERTS: "", NO_PROXY: "", no_proxy: "", ALL_PROXY: "", all_proxy: "",
        NOTIFY_TEST_PI_DISPATCHER: new URL("./core/http-dispatcher.js", sdkUrl(sdkEntry)).href,
        NOTIFY_TEST_PI_PROXY: `http://fixture-proxy-user:fixture-proxy-password@127.0.0.1:${proxyPort}` },
    });
    const auth = `Basic ${Buffer.from("fixture-proxy-user:fixture-proxy-password").toString("base64")}`;
    assert.deepEqual(connects, Array(6).fill(auth));
    assert.deepEqual(posts, ["POST", "POST"], "only the two explicit NO_PROXY sends bypass CONNECT");
    assert.equal(fs.existsSync(networkLog), false);
  } finally {
    for (const server of [proxy, sink]) {
      server.closeAllConnections();
      server.close();
    }
  }
});

const hookRequests = [];
const heldMachineRequest = Promise.withResolvers();
let machineRequestHeld = false;
let hookStatus = 202;
const hookServer = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => {
    body += chunk;
  });
  req.on("end", () => {
    hookRequests.push({ url: req.url, method: req.method, headers: req.headers, body });
    if (req.url === "/machine-hang" && !machineRequestHeld) {
      machineRequestHeld = true;
      heldMachineRequest.resolve(res);
      return; // Hold only the old stream's first request; do not stall the new stream's teardown.
    }
    res.writeHead(hookStatus, { "content-type": "text/plain" });
    res.end(hookStatus === 202 ? "accepted" : "unauthorized");
  });
});
await new Promise((resolve) => hookServer.listen(0, "127.0.0.1", resolve));
const hookPort = hookServer.address().port;
const WEBHOOK_SECRET = "regression-secret-do-not-log";
process.env.PI_NOTIFY_TEST_WEBHOOK_SECRET = WEBHOOK_SECRET;

const webhookHost = await makeHost({
  label: "webhook",
  extensions: [PROBE_ENTRY, PLUGIN_ENTRY],
  userConfig: {
    version: 1,
    coalesce: { windowMs: 0, cooldownMs: 0 },
    providers: [
      { id: "terminal", type: "terminal", enabled: true },
      {
        id: "hook",
        type: "webhook",
        enabled: true,
        options: {
          url: `http://127.0.0.1:${hookPort}/hook?token=in-query`,
          secretEnv: "PI_NOTIFY_TEST_WEBHOOK_SECRET",
        },
      },
    ],
    rules: { runFailed: { enabled: true, level: "error", channels: ["hook"] } },
  },
});
await webhookHost.useModel("probe-fail", "fail-model");

await step("M1 webhook 端到端：真实 POST + HMAC 签名 + 日志不复现 query/密钥", async () => {
  const delta = await promptForReceipts(webhookHost, 1);
  assert.equal(delta.deliveries.length, 1, `期望 1 条投递，实际 ${JSON.stringify(delta.deliveries)}`);
  assert.equal(delta.deliveries[0].providerId, "hook");
  assert.equal(delta.deliveries[0].ok, true);
  assert.equal(hookRequests.length, 1, "本机服务未收到 webhook 请求");

  const sent = hookRequests[0];
  assert.equal(sent.method, "POST");
  assert.equal(sent.url, "/hook?token=in-query");
  assert.equal(sent.headers["content-type"], "application/json; charset=utf-8");
  assert.equal(sent.headers["x-pi-notify-event"], "run_failed");
  const expected = `sha256=${createHmac("sha256", WEBHOOK_SECRET).update(sent.body, "utf8").digest("hex")}`;
  assert.equal(sent.headers["x-pi-notify-signature"], expected, "HMAC 签名必须能被子方重现");

  const payload = JSON.parse(sent.body);
  assert.equal(payload.source, "pi-notification");
  assert.equal(payload.event, "run_failed");
  assert.equal(payload.level, "error");
  assert.ok(payload.sessionId, "载荷应带会话标识（跨会话防御需要）");
  assert.ok(!sent.body.includes(WEBHOOK_SECRET), "载荷里不得出现密钥明文");

  const record = findBy(readJsonl(webhookHost.pluginFile), (row) => row.event === "webhook_sent", "webhook_sent");
  assert.equal(record.signed, true);
  assert.equal(record.url, `http://127.0.0.1:${hookPort}/hook`, "日志应丢弃 query（常被用来传 token）");
  assert.ok(!JSON.stringify(readJsonl(webhookHost.pluginFile)).includes(WEBHOOK_SECRET), "日志里出现了密钥明文");
});

await step("M1.1 宿主加载器和投递进程之间保留 401 分类，不重复 POST", async () => {
  const before = hookRequests.length;
  hookStatus = 401;
  try {
    const { deliveries } = await promptForReceipts(webhookHost, 1);
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0].ok, false);
    assert.match(deliveries[0].error, /401/);
    assert.equal(deliveries[0].attempts, 1);
    assert.equal(hookRequests.length - before, 1);
  } finally {
    hookStatus = 202;
    await webhookHost.useModel("probe-fake", "fake-model");
  }
});

await step("M2 非法 webhook 配置降级为 noop，绝不发到错地方", async () => {
  webhookHost.writeUserConfig({
    version: 1,
    coalesce: { windowMs: 0, cooldownMs: 0 },
    providers: [
      { id: "bad", type: "webhook", enabled: true, options: { url: "ftp://example.invalid/x" } },
      {
        id: "nosecret",
        type: "webhook",
        enabled: true,
        options: { url: "https://example.invalid/hook", secretEnv: "PI_NOTIFY_TEST_MISSING_SECRET" },
      },
    ],
    rules: { runCompleted: { enabled: true, level: "info", channels: ["bad", "nosecret"] } },
  });
  await webhookHost.during(() => webhookHost.session.reload());

  const requestsBefore = hookRequests.length;
  const workersBefore = workerGuard.starts();
  const delta = await promptForReceipts(webhookHost, 2);
  const degraded = delta.plugin.filter((row) => row.event === "channel_degraded");
  assert.equal(degraded.length, 2, `期望 2 条降级记录，实际 ${JSON.stringify(degraded)}`);
  const reasons = JSON.stringify(degraded.map((row) => row.reason));
  assert.match(reasons, /协议/);
  assert.match(reasons, /环境变量/);
  assert.equal(delta.deliveries.length, 2, "降级渠道仍应记录投递（noop 成功），不能静默消失");
  assert.equal(hookRequests.length, requestsBefore, "降级渠道不得真的发出去");
  assert.equal(workerGuard.starts(), workersBefore, "降级渠道不得启动投递进程");
  assert.deepEqual(networkAttempts(), [], "出现了外部网络访问");
});

await step("通知状态与规则通过通用投递接口连接渠道", () => {
  const read = (rel) => fs.readFileSync(path.join(PLUGIN_DIR, rel), "utf8");
  // Only real import statements are inspected: a comment mentioning `providers/*` documents this
  // constraint and is not a violation.
  const importsProviders = /from\s+"[^"]*providers\//;
  for (const rel of ["src/lifecycle.ts", "src/rules.ts"]) {
    const source = read(rel);
    assert.doesNotMatch(source, importsProviders, `${rel} 不得 import providers/*`);
  }
  assert.doesNotMatch(read("src/service.ts"), /from\s+"[^\"]*providers\/(?!noop\.ts)/, "service 通过 registry 解析实际投递渠道");
  assert.doesNotMatch(read("extensions/index.ts"), /pi\.on\(\s*"agent_end"/, "不得注册 agent_end（硬约束 1）");
  assert.doesNotMatch(
    read("src/providers/webhook.ts"),
    /from "\.\.\/(lifecycle|rules|config)\.ts"/,
    "渠道不得 import 判定/配置层",
  );
});

await webhookHost.dispose();

await step("Ctrl+R 重读等价配置：恢复缺密钥的 Webhook，保留另一渠道的熔断", async () => {
  const base = `http://127.0.0.1:${hookPort}`;
  const secretEnv = "PI_NOTIFY_TEST_RECOVER_SECRET";
  const driver = createUiDriver();
  const host = await makeHost({ label: "recover-hook", extensions: [PROBE_ENTRY, PLUGIN_ENTRY], mode: "tui", driver,
    userConfig: { ...NO_COALESCE, channels: ["recover"], rules: { runCompleted: { channels: ["recover", "breaker"] } },
      delivery: { maxRetries: 0, circuitBreakerFailures: 1 }, providers: [
        { id: "recover", type: "webhook", options: { url: `${base}/recover`, secretEnv } },
        { id: "breaker", type: "webhook", options: { url: `${base}/breaker` } },
      ] } });
  const start = hookRequests.length;
  try {
    await host.useModel("probe-fake", "fake-model");
    hookStatus = 503;
    const first = await promptForReceipts(host, 2);
    assert.match(first.deliveries.find(row => row.providerId === "recover").error, /环境变量/);
    assert.deepEqual(hookRequests.slice(start).map(row => row.url), ["/breaker"]);
    hookStatus = 202;
    await withEnv({ [secretEnv]: WEBHOOK_SECRET }, async () => {
      await reloadViaUi(host);
      const next = await promptForReceipts(host, 2);
      assert.equal(next.deliveries.find(row => row.providerId === "breaker").attempts, 0);
      driver.setKeys([K.ctrlT, K.esc]);
      await host.command("/notify");
      const deadline = Date.now() + 5000;
      while (deliveries(readJsonl(host.pluginFile)).length < 5 && Date.now() < deadline) await sleep(25);
      const posts = hookRequests.slice(start + 1);
      assert.deepEqual(posts.map(row => row.url), ["/recover", "/recover"]);
      assert.match(JSON.parse(posts[1].body).dedupeKey, /^manual:/);
      for (const post of posts) {
        assert.equal(post.headers["x-pi-notify-signature"], `sha256=${createHmac("sha256", WEBHOOK_SECRET).update(post.body).digest("hex")}`);
      }
    });
  } finally {
    hookStatus = 202;
    await host.dispose();
  }
});

// Machine API: real public hooks and real HTTP, independent of notification filtering.
const machineConfig = {
  version: 1, enabled: false, content: { mode: "full" },
  api: { enabled: true, url: `http://127.0.0.1:${hookPort}/machine`, secretEnv: "PI_NOTIFY_TEST_WEBHOOK_SECRET", maxRetries: 0 },
};
const machineRows = () => hookRequests.filter((row) => row.url === "/machine").map((row) => ({ ...row, message: JSON.parse(row.body) }));
const machineMessagesSince = (index) => machineRows().slice(index).map((row) => row.message);
function assertCosts(host, since, costUsd, sessionCostUsd, status = "completed") {
  // This is the SDK method the interactive /session command actually calls.
  assert.equal(host.session.getSessionStats().cost, sessionCostUsd, "Pi 原生会话成本");
  const messages = machineMessagesSince(since);
  const final = messages.filter((message) => message.type === "run.settled");
  assert.equal(final.length, 1);
  assert.equal(final[0].data.status, status);
  assert.equal(final[0].data.costUsd, costUsd);
  assert.equal(final[0].snapshot.lastRun.costUsd, costUsd);
  assert.equal(final[0].snapshot.sessionCostUsd, sessionCostUsd);
  return messages;
}
const machineHost = await makeHost({ label: "machine", extensions: [PROBE_ENTRY, PLUGIN_ENTRY], userConfig: machineConfig, mode: "tui", driver: createUiDriver(), persisted: true });
await machineHost.useModel("probe-fake", "fake-model");

await step("N1 通知关闭仍发送完整事实；HMAC/隐私/工具失败快照", async () => {
  machineHost.setModelDelay(250);
  process.env.PROBE_ASSISTANT_TEXT = "PRIVATE_ASSISTANT_CONTENT";
  const delta = await machineHost.promptWithToolFailures(["bash"], "PRIVATE_USER_CONTENT");
  delete process.env.PROBE_ASSISTANT_TEXT; machineHost.setModelDelay(undefined);
  assert.equal(delta.deliveries.length, 0);
  const rows = machineRows();
  const settled = rows.filter((row) => row.message.type === "run.settled");
  assert.equal(settled.length, 1);
  assert.equal(settled[0].message.data.status, "completed");
  assert.deepEqual(settled[0].message.data.toolFailures, [{ toolName: "bash", count: 1 }]);
  assert.ok(rows.some((row) => row.message.type === "session.started"));
  assert.ok(rows.some((row) => row.message.type === "run.started"));
  assert.ok(rows.some((row) => row.message.type === "tool.failed"));
  assert.doesNotMatch(JSON.stringify(rows.map((row) => row.message)), /PRIVATE_USER_CONTENT|PRIVATE_ASSISTANT_CONTENT|finalReply|labels|cwd/);
  for (const row of rows) assert.equal(row.headers["x-pi-message-signature"], `sha256=${createHmac("sha256", WEBHOOK_SECRET).update(row.body).digest("hex")}`);
});

await step("N2 真实对话与压缩公开 hooks：独立 ID、before 只观察", async () => {
  const before = machineRows().length;
  await machineHost.command("/probe-prompt");
  await machineHost.emit({ type: "session_before_compact", reason: "manual", willRetry: false, preparation: {}, branchEntries: [], signal: new AbortController().signal });
  await machineHost.during(() => machineHost.emit({ type: "session_compact_failed", reason: "manual", aborted: true, willRetry: false, fromExtension: false }));
  const messages = machineRows().slice(before).map((row) => row.message);
  const opened = messages.find((row) => row.type === "prompt.opened");
  const closed = messages.find((row) => row.type === "prompt.closed");
  assert.ok(opened.promptId); assert.equal(opened.promptId, closed.promptId);
  assert.equal(opened.snapshot.state, "blocked");
  assert.equal(opened.runId, undefined);
  const start = messages.find((row) => row.type === "compaction.started");
  const end = messages.find((row) => row.type === "compaction.settled");
  assert.equal(start.operationId, end.operationId);
  assert.equal(end.data.status, "aborted"); assert.equal(end.runId, undefined);
});

await step("N3 reload/new/resume/fork 新 stream，旧实例不再发送结论", async () => {
  const first = machineRows().find((row) => row.message.type === "session.started").message;
  await machineHost.during(() => machineHost.session.reload());
  await machineHost.prompt();
  const starts = machineRows().filter((row) => row.message.type === "session.started").map((row) => row.message);
  assert.equal(starts.length, 2); assert.equal(starts[0].sessionId, starts[1].sessionId);
  assert.notEqual(starts[0].streamId, starts[1].streamId);
  assert.equal(starts[1].seq, 1);
  const latest = starts[1];
  assert.equal(machineRows().filter((row) => row.message.type === "run.settled" && row.message.streamId === latest.streamId).length, 1);
  const saved = machineHost.session.sessionFile;
  const forkEntry = machineHost.session.getUserMessagesForForking()[0].entryId;
  await machineHost.during(() => machineHost.sessionRuntime.fork(forkEntry));
  const forked = machineRows().filter((row) => row.message.type === "session.started").at(-1).message;
  assert.equal(forked.data.reason, "fork"); assert.notEqual(forked.streamId, latest.streamId);
  await machineHost.during(() => machineHost.sessionRuntime.switchSession(saved));
  const resumed = machineRows().filter((row) => row.message.type === "session.started").at(-1).message;
  assert.equal(resumed.data.reason, "resume"); assert.equal(resumed.sessionId, first.sessionId);
  assert.notEqual(resumed.streamId, forked.streamId);
  await machineHost.during(() => machineHost.sessionRuntime.newSession());
  const next = machineRows().filter((row) => row.message.type === "session.started").at(-1).message;
  assert.notEqual(next.sessionId, first.sessionId); assert.notEqual(next.streamId, resumed.streamId);
});
await machineHost.dispose();

const retryHost = await makeHost({ label: "machine-retry", extensions: [PROBE_ENTRY, PLUGIN_ENTRY], userConfig: machineConfig,
  retry: { enabled: true, maxRetries: 1, baseDelayMs: 10 } });
await retryHost.useModel("probe-retry", "retry-model");
await step("N4 宿主真实重试：多个 agent_start、只一次 run.started/settled、完整成本", async () => {
  const before = machineRows().length;
  const delta = await withEnv({ PROBE_COST_USD: "0.25" }, () => retryHost.prompt());
  assert.equal(events(delta.probe).filter((event) => event === "agent_start").length, 2);
  const messages = assertCosts(retryHost, before, 0.5, 0.5);
  assert.equal(messages.filter((row) => row.type === "run.started").length, 1);
});
await retryHost.dispose();

await step("原生成本：$0.25 助手 + $0.50 独立 Usage = $0.75；工具、晚到成本和分支历史不重复计费", async () => {
  const usageHost = await makeHost({
    label: "machine-usage-entry", extensions: [PROBE_ENTRY, PLUGIN_ENTRY], noTools: "builtin", persisted: true,
    userConfig: { ...machineConfig, ...NO_COALESCE, enabled: true },
  });
  try {
    await usageHost.useModel("probe-fake", "fake-model");
    let before = machineRows().length;
    const delta = await withEnv({ PROBE_COST_USD: "0.25", PROBE_APPEND_USAGE: "1" }, () => usageHost.prompt());
    assertCosts(usageHost, before, 0.75, 0.75);
    assert.equal(delta.plugin.find((row) => row.event === "run_settled").sessionCostUsd, 0.75);
    assert.match(oscTitle(delta.osc.osc777[0]), /\$0\.7500\]/);

    const sessionFile = usageHost.session.sessionFile;
    const manager = usageHost.session.sessionManager;
    const usageEntries = manager.getEntries().filter((entry) => entry.type === "usage");
    assert.equal(usageEntries.length, 1);
    assert.equal(usageEntries[0].kind, "offline-child");
    const reopened = sdk.SessionManager.open(sessionFile);
    assert.deepEqual(reopened.getEntries().filter((entry) => entry.type === "usage"), usageEntries);
    assert.deepEqual(reopened.buildSessionContext().messages.map((message) => message.role), ["system", "user", "assistant"]);

    // An independent charge booked after the previous settlement but before the next start.
    const lateUsage = { ...usageEntries[0].usage, cost: { input: 0.125, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.125 } };
    manager.appendUsage("offline-late", "probe-fake", "fake-model", lateUsage);
    const firstAssistantId = manager.getEntries().find((entry) => entry.type === "message" && entry.message.role === "assistant").id;
    before = machineRows().length;
    await withEnv({ PROBE_COST_USD: "0.25", PROBE_TOOL_TURNS: "2", PROBE_TOOL_COST_USD: "0.125" }, () => usageHost.prompt());
    const toolRun = assertCosts(usageHost, before, 1, 1.875); // 3 × assistant + 2 × tool, excluding the late charge.
    assert.equal(toolRun.find((message) => message.type === "run.started").snapshot.sessionCostUsd, 0.875);
    assert.equal(manager.getEntries().filter((entry) => entry.type === "message" && entry.message.role === "toolResult" && entry.message.usage?.cost.total === 0.125).length, 2);

    before = machineRows().length;
    const branch = await withEnv({ PROBE_COST_USD: "0.5" }, () => usageHost.during(async () => {
      const { summaryEntry } = await usageHost.session.navigateTree(firstAssistantId, { summarize: true });
      assert.equal(summaryEntry?.usage?.cost.total, 0.5);
    }));
    assert.equal(branch.deliveries.length, 0);
    assert.ok(!machineMessagesSince(before).some((message) => message.type === "run.settled"));
    assert.equal(usageHost.session.getSessionStats().cost, 2.375); // Includes the now-inactive branch.

    async function assertRestored(reason, transition) {
      const before = machineRows().length;
      await usageHost.during(transition);
      const started = machineMessagesSince(before).find((message) => message.type === "session.started");
      assert.equal(started?.data.reason, reason);
      assert.equal(started.snapshot.sessionCostUsd, 2.375);
      assert.equal(started.snapshot.sessionCostUsd, usageHost.session.getSessionStats().cost);
    }
    await assertRestored("reload", () => usageHost.session.reload());
    await usageHost.during(() => usageHost.sessionRuntime.newSession());
    await assertRestored("resume", () => usageHost.sessionRuntime.switchSession(sessionFile));
    before = machineRows().length;
    await withEnv({ PROBE_COST_USD: "0.25" }, () => usageHost.prompt());
    assertCosts(usageHost, before, 0.25, 2.625);
    assert.deepEqual(usageHost.runtimeErrors, []);
  } finally {
    await usageHost.dispose();
  }
});

await step("宿主真实溢出压缩重试与 agent_before_settle 继续：共用起始基线", async () => {
  const compactHost = await makeHost({
    label: "machine-compact-cost", extensions: [PROBE_ENTRY, PLUGIN_ENTRY], userConfig: machineConfig,
    compaction: { enabled: true, keepRecentTokens: 1 },
  });
  try {
    await compactHost.useModel("probe-fake", "fake-model");
    await withEnv({ PROBE_COST_USD: "0.5" }, () => compactHost.prompt("history for compaction"));
    const before = machineRows().length;
    const delta = await withEnv({ PROBE_COST_USD: "0.25", PROBE_OVERFLOW_ONCE: "1", PROBE_CONTINUE_ONCE: "1" },
      () => compactHost.prompt("compact and retry"));
    assert.equal(events(delta.probe).filter((event) => event === "agent_start").length, 3);
    const messages = assertCosts(compactHost, before, 1.25, 1.75); // attempt, two summary calls, retry, continuation
    assert.equal(messages.filter((message) => message.type === "run.started").length, 1);
    const compaction = messages.find((message) => message.type === "compaction.settled");
    assert.equal(compaction?.data.reason, "overflow");
    assert.equal(compaction.data.status, "completed");
    assert.equal(compaction.snapshot.sessionCostUsd, 1.25);
    assert.equal(compactHost.session.sessionManager.getEntries().find((entry) => entry.type === "compaction")?.usage?.cost.total, 0.5);
    assert.deepEqual(compactHost.runtimeErrors, []);
  } finally { await compactHost.dispose(); }
});

const cancelHost = await makeHost({ label: "machine-cancel", extensions: [PROBE_ENTRY, PLUGIN_ENTRY], userConfig: machineConfig });
await cancelHost.useModel("probe-fake", "fake-model");
await step("N5 宿主实际取消：run.settled aborted，保留最近取消结果", async () => {
  const before = machineRows().length;
  cancelHost.setModelDelay(250);
  await cancelHost.during(async () => {
    const prompt = cancelHost.session.prompt("cancel me");
    await waitForProbeEvent(cancelHost, "agent_start");
    await cancelHost.session.abort(); await prompt;
  });
  cancelHost.setModelDelay(undefined);
  const messages = assertCosts(cancelHost, before, 0, 0, "aborted");
  assert.equal(messages.find((row) => row.type === "run.settled").snapshot.lastRun.status, "aborted");

  const beforeCharged = machineRows().length;
  await withEnv({ PROBE_COST_USD: "0.25", PROBE_ABORT_BEFORE_SETTLE: "1" }, () => cancelHost.prompt());
  assertCosts(cancelHost, beforeCharged, 0.25, 0.25, "aborted");
});
await step("原生 Usage 含无效成本：省略两项成本，仍完成结算并发出 API 结果", async () => {
  cancelHost.session.sessionManager.appendUsage("invalid-fixture", "probe-fake", "fake-model", {
    input: 1, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: NaN },
  });
  const before = machineRows().length;
  await cancelHost.prompt();
  const final = machineMessagesSince(before).find((row) => row.type === "run.settled");
  assert.equal(final?.data.status, "completed");
  assert.ok(!("costUsd" in final.data));
  assert.ok(!("sessionCostUsd" in final.snapshot));
  assert.deepEqual(cancelHost.runtimeErrors, []);
});
await cancelHost.dispose();

process.env.PI_NOTIFY_DISABLE = "1";
const silentMachineHost = await makeHost({ label: "machine-silent", extensions: [PROBE_ENTRY, PLUGIN_ENTRY], userConfig: machineConfig, mode: "tui", driver: createUiDriver() });
await step("N6 强制静默零外发，但观察 waiting 仍更新", async () => {
  const before = machineRows().length;
  await silentMachineHost.emit({ type: "ui_prompt_start", reason: "ui_prompt", kind: "input", title: "PRIVATE_PROMPT_TITLE" });
  const status = await statusViaUi(silentMachineHost);
  assert.match(status, /等待用户输入/);
  assert.match(status, /机器 API/);
  assert.equal(machineRows().length, before);
});
await silentMachineHost.dispose(); delete process.env.PI_NOTIFY_DISABLE;

await step("N7 在途 HTTP 不阻塞后续运行，reload 的关闭钩子取消旧请求", async () => {
  const url = `http://127.0.0.1:${hookPort}/machine-hang`;
  const timeoutMs = 5000;
  const fetch = globalThis.fetch;
  let signal;
  globalThis.fetch = (input, init) => {
    if (input === url) signal ??= init.signal;
    return fetch(input, init);
  };
  let slowMachineHost;
  try {
    slowMachineHost = await makeHost({ label: "machine-slow", extensions: [PROBE_ENTRY, PLUGIN_ENTRY], userConfig: {
      ...machineConfig, api: { ...machineConfig.api, url, timeoutMs },
      // A reload incorrectly taking the quit/flush path must exceed the hook budget.
      shutdownFlushMs: timeoutMs,
    } });
    await slowMachineHost.useModel("probe-fake", "fake-model");
    const receiptTimer = setTimeout(() => heldMachineRequest.reject(new Error("慢 HTTP 请求未到达回环服务")), timeoutMs);
    const response = await heldMachineRequest.promise.finally(() => clearTimeout(receiptTimer));
    assert.ok(signal && !signal.aborted && !response.destroyed, "必须先有真实在途请求");
    let abortedAt;
    signal.addEventListener("abort", () => { abortedAt = performance.now(); }, { once: true });

    const started = performance.now();
    await slowMachineHost.session.prompt("one");
    await slowMachineHost.session.prompt("two");
    const promptMs = performance.now() - started;
    assert.equal(events(slowMachineHost.probe()).filter((event) => event === "settled_enter").length, 2);
    assert.ok(!signal.aborted && !response.destroyed, "两轮必须在首个 HTTP 请求仍挂起时完成");
    assert.ok(promptMs < 1500, `两轮运行共 ${promptMs.toFixed(1)}ms`);

    const reloadStart = performance.now();
    const { spans } = await measureHook(slowMachineHost, "session_shutdown", () => slowMachineHost.session.reload());
    const reloadMs = performance.now() - reloadStart;
    assert.equal(spans.length, 1, "reload 应恰好派发一次 session_shutdown");
    const [{ start, end }] = spans;
    const shutdownMs = end - start;
    console.log(`    两轮运行 ${promptMs.toFixed(1)} ms；session_shutdown ${shutdownMs.toFixed(1)} ms；reload 总计 ${reloadMs.toFixed(1)} ms`);
    assert.ok(shutdownMs < 1500, `关闭钩子不应等待 HTTP（${shutdownMs.toFixed(1)}ms）`);
    assert.ok(abortedAt >= start && abortedAt <= end, "旧请求必须在关闭钩子内取消，而不是稍后超时");
  } finally {
    globalThis.fetch = fetch;
    await slowMachineHost?.dispose();
  }
});
await step("N8 print/json/rpc 宿主模式：HTTP 可用，不写额外 stdout", async () => {
  setStdoutTTY(false);
  try {
    for (const mode of ["print", "json", "rpc"]) {
      const modeHost = await makeHost({ label: `machine-mode-${mode}`, extensions: [PROBE_ENTRY, PLUGIN_ENTRY], userConfig: machineConfig, mode });
      try {
        await modeHost.useModel("probe-fake", "fake-model");
        const before = machineRows().length;
        const outputCursor = stdoutChunks.length;
        const settled = () => machineRows().slice(before).filter((row) => row.message.type === "run.settled");
        await modeHost.during(async () => {
          await modeHost.session.prompt("hi");
          // Log silence does not acknowledge HTTP. Observe the receiver before draining.
          const deadline = performance.now() + 3000;
          while (!settled().length && performance.now() < deadline) await sleep(25);
        });
        const receipts = settled();
        assert.equal(receipts.length, 1, `${mode}: 预期回环服务收到一条 run.settled`);
        assert.equal(receipts[0].message.sessionId, modeHost.session.sessionId);
        assert.equal(stdoutChunks.slice(outputCursor).join(""), "", `${mode} API 不可写 stdout`);
      } finally {
        await modeHost.dispose();
      }
    }
  } finally { setStdoutTTY(true); }
});
await step("运行中启用通知并热重读 API：保留首次 agent_start 的费用基线", async () => {
  const driver = createUiDriver();
  const hotHost = await makeHost({ label: "hot-enable-cost", extensions: [PROBE_ENTRY, PLUGIN_ENTRY],
    userConfig: { ...NO_COALESCE, enabled: false }, mode: "tui", driver });
  try {
    await hotHost.useModel("probe-fake", "fake-model");
    const before = machineRows().length;
    const history = await withEnv({ PROBE_COST_USD: "1" }, () => hotHost.prompt());
    assert.equal(history.notifies, 0);
    assert.equal(hotHost.session.getSessionStats().cost, 1);
    assert.equal(machineRows().length, before);

    const delta = await withEnv({ PROBE_COST_USD: "0.25", PROBE_DELAY_MS: "1500" }, () => hotHost.during(async () => {
      const started = waitForProbeEvent(hotHost, "agent_start");
      const prompt = hotHost.session.prompt("enable notifications while streaming");
      try {
        await started;
        assert.equal(hotHost.session.isStreaming, true);
        // Ctrl+R updates the API without rebuilding the lifecycle; Enter enables human notifications.
        hotHost.writeUserConfig({ ...machineConfig, ...NO_COALESCE });
        driver.setKeys([K.ctrlR, { row: "通知总开关" }, K.enter, K.esc]);
        await hotHost.session.prompt("/notify");
        assert.equal(hotHost.session.isStreaming, true);
        assert.equal(driver.opened, true);
      } finally {
        await prompt;
      }
    }));
    assert.equal(delta.notifies, 1);
    const messages = assertCosts(hotHost, before, 0.25, 1.25);
    assert.equal(messages.find((message) => message.type === "state.snapshot")?.snapshot.sessionCostUsd, 1);
    assert.match(oscTitle(delta.osc.osc777[0]), /\$0\.2500\]/);
    assert.deepEqual(hotHost.runtimeErrors, []);
  } finally {
    await hotHost.dispose();
  }
});

hookServer.closeAllConnections();
await new Promise((resolve) => hookServer.close(resolve));
delete process.env.PI_NOTIFY_TEST_WEBHOOK_SECRET;

// ---------------------------------------------------------------------------
// Teardown
// ---------------------------------------------------------------------------

await step("真实投递进程与宿主都没有尝试外部访问", () => {
  assert.deepEqual(networkAttempts(), []);
});
workerGuard.restore();
globalThis.fetch = realFetch;

if (failures === 0) {
  console.log(
    "\n通过：判定/去重/阻塞/reload（A–F,H）+ 配置读盘（I1–I9）+ 单一入口与三层值（J1–J14）"
    + " + 合并/冷却（L0–L2）+ 工具失败/压缩失败/等待输入（K1–K6）+ Webhook（M1–M3）+ 机器 API（N1–N8）全部成立。",
  );
  fs.rmSync(TMP, { recursive: true, force: true });
  process.exit(0);
} else {
  console.error(`\n失败：${failures} 项断言未通过。临时目录保留：${TMP}`);
  process.exit(1);
}
