/**
 * Offline smoke tests for the real Pi CLI, using fake providers/SMTP and loopback HTTP.
 * Covers command dispatch, run lifecycle and quit flushing, config display and persistence,
 * silence flags, and print/JSON stdout protocol. Piped local notifications must degrade to noop
 * with a diagnostic, never emit terminal escapes or raise a real system notification.
 *
 * Git Bash requires `MSYS_NO_PATHCONV=1` on every child process, otherwise `/probe-cmd` is
 * rewritten into a Windows path and silently degrades into an ordinary prompt.
 *
 * Skip with `PI_SKIP_CLI=1`. Choose the executable with `PI_BIN=/path/to/pi`.
 */

import "./fixtures/isolate-keyring.cjs";
import assert from "node:assert/strict";
import { spawn, spawnSync, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import type { MessageEnvelope } from "../src/types.ts";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readSdkVersion, resolvePiLaunch } from "./sdk-path.ts";

const PLUGIN_DIR = fileURLToPath(new URL("..", import.meta.url));
const PLUGIN_ENTRY = path.join(PLUGIN_DIR, "extensions", "index.ts");
const PROBE_ENTRY = path.join(PLUGIN_DIR, "test", "fixtures", "probe-ext.ts");
const HEADLESS_MAIL = path.join(PLUGIN_DIR, "test", "fixtures", "headless-mail.cjs").replace(/\\/g, "/");
const ISOLATE_KEYRING = path.join(PLUGIN_DIR, "test", "fixtures", "isolate-keyring.cjs").replace(/\\/g, "/");

if (process.env.PI_SKIP_CLI === "1") {
  console.log("已按 PI_SKIP_CLI=1 跳过真实 CLI 冒烟。");
  process.exit(0);
}

const resolvedLaunch = resolvePiLaunch();
if (!resolvedLaunch) {
  console.error(
    "找不到 `pi` 可执行文件。请把它装进 PATH，或用 PI_BIN 指定路径，"
    + "或设置 PI_SKIP_CLI=1 只跑 SDK 回归。",
  );
  process.exit(1);
}

const piLaunch = resolvedLaunch;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-notify-cli-"));
const AGENT_DIR = path.join(TMP, "agent");
// Real CLI launches can reuse their temp caches, but must not race the concurrent SDK loader.
const CLI_TEMP = path.join(TMP, "tmp");
fs.mkdirSync(CLI_TEMP);
fs.mkdirSync(AGENT_DIR, { recursive: true });
fs.writeFileSync(path.join(AGENT_DIR, "settings.json"), "{}\n");
fs.writeFileSync(path.join(AGENT_DIR, "models.json"), JSON.stringify({ providers: {} }));

const failures: { name: string; error: unknown }[] = [];

async function step(name: string, run: () => Promise<void>): Promise<void> {
  try {
    await run();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.log(`  ✗ ${name}`);
    console.log(`    ${error instanceof Error ? error.message : String(error)}`);
  }
}

interface PluginLogRow {
  event: string;
  level?: string;
  kind?: string;
  reason?: string;
  message?: string;
  mode?: string;
  providerId?: string;
  args?: string;
  status?: string;
  ok?: boolean;
  skipped?: boolean;
  enabled?: boolean;
  degraded?: boolean;
  silenced?: boolean;
  sources?: string[];
}

function readJsonl<T>(file: string): T[] {
  if (!fs.existsSync(file)) return [];
  const text = fs.readFileSync(file, "utf8");
  if (text.trim() === "") return [];
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
}

interface CliOptions {
  label: string;
  args: string[];
  userConfig?: object | string;
  preserveConfig?: boolean;
  asyncLaunch?: boolean;
  extraEnv?: NodeJS.ProcessEnv;
}

interface CliExit {
  status: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
  stdout: string | null;
  stderr: string | null;
}

type CliRun = CliExit & { stdout: string; stderr: string; probe: { ev: string }[]; plugin: PluginLogRow[] };

/** Runs the real CLI once; returns stdout/stderr/exit code plus both JSONL logs. */
function runPi(options: CliOptions & { asyncLaunch: true }): Promise<CliRun>;
function runPi(options: CliOptions & { asyncLaunch?: false }): CliRun;
function runPi({ label, args, userConfig, preserveConfig = false, asyncLaunch = false, extraEnv = {} }: CliOptions): CliRun | Promise<CliRun> {
  const configDir = path.join(AGENT_DIR, "pi-notification");
  const configFile = path.join(configDir, "config.json");
  if (preserveConfig) {
    // Cross-process persistence: keep the file the previous process actually wrote.
  } else if (userConfig === undefined) {
    fs.rmSync(configDir, { recursive: true, force: true });
  } else {
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(configFile, JSON.stringify(userConfig, null, 2));
  }
  const probeLog = path.join(TMP, `${label}-probe.jsonl`);
  const pluginLog = path.join(TMP, `${label}-plugin.jsonl`);
  fs.writeFileSync(probeLog, "");
  fs.writeFileSync(pluginLog, "");
  const env = {
    ...process.env,
    // Git Bash requirement: stop MSYS from rewriting `/cmd` as a Windows path.
    MSYS_NO_PATHCONV: "1",
    TMPDIR: CLI_TEMP,
    TEMP: CLI_TEMP,
    TMP: CLI_TEMP,
    PI_CODING_AGENT_DIR: AGENT_DIR,
    PI_CODING_AGENT_SESSION_DIR: path.join(TMP, "sessions"),
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    // Explicit fixtures rather than inheriting developer startup code or proxy addresses.
    NODE_OPTIONS: `--require ${JSON.stringify(ISOLATE_KEYRING)}`,
    NOTIFY_TEST_NETWORK_LOG: path.join(TMP, "worker-network.jsonl"),
    HTTP_PROXY: "", http_proxy: "", HTTPS_PROXY: "", https_proxy: "", NO_PROXY: "*", no_proxy: "*",
    ALL_PROXY: "", all_proxy: "",
    PROBE_LOG: probeLog,
    PI_NOTIFY_LOG_FILE: pluginLog,
    ...extraEnv,
  };
  const options: SpawnSyncOptionsWithStringEncoding = { cwd: TMP, env, encoding: "utf8", timeout: 120_000, windowsHide: true, shell: piLaunch.shell };
  const collect = (result: CliExit): CliRun => ({
    status: result.status,
    signal: result.signal,
    error: result.error,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    probe: readJsonl(probeLog),
    plugin: readJsonl(pluginLog),
  });
  if (asyncLaunch) {
    // Keep the parent event loop alive to serve loopback HTTP while the real CLI runs.
    return new Promise<CliRun>((resolve) => {
      const child = spawn(piLaunch.command, [...piLaunch.args, ...args], { ...options, stdio: "pipe" });
      let stdout = "";
      let stderr = "";
      let error: Error | undefined;
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.on("error", (err) => { error = err; });
      child.on("close", (status, signal) => resolve(collect({ status, signal, error, stdout, stderr })));
      child.stdin.end();
    });
  }
  return collect(spawnSync(piLaunch.command, [...piLaunch.args, ...args], options));
}

const EXTENSIONS = ["-e", PROBE_ENTRY, "-e", PLUGIN_ENTRY];

/**
 * When the provider fails, print mode exits 1 by itself and writes the error to stderr. That is
 * not a plugin problem, so the assertions are kept separate: exit code 1 is allowed, but the
 * plugin must not log an error or crash.
 */
function assertFailedRunExit(label: string, run: CliRun): void {
  assert.equal(run.error, undefined, `${label}: 启动失败 ${run.error?.message ?? ""}`);
  assert.equal(run.status, 1, `${label}: provider 失败时 print 模式应以 1 退出，实际 ${run.status}`);
  assert.doesNotMatch(run.stderr, /(TypeError|RangeError|AssertionError|Unhandled)/, `${label}: stderr 出现崩溃
${run.stderr}`);
  // A broken config **should** be logged as an error; what must not appear is a plugin fault
  // such as a failed delivery.
  const pluginErrors = run.plugin.filter((row) => row.event === "log" && row.level === "error");
  assert.ok(pluginErrors.length >= 1, `${label}: 降级必须留下可查的错误记录`);
  const deliveryErrors = pluginErrors.filter((row) => /投递/.test(String(row.message)));
  assert.deepEqual(deliveryErrors, [], `${label}: 投递失败被记为插件错误`);
}

function assertCleanExit(label: string, run: CliRun): void {
  assert.equal(run.error, undefined, `${label}: 启动失败 ${run.error?.message ?? ""}`);
  assert.equal(run.status, 0, `${label}: exit=${run.status} signal=${run.signal}\n${run.stderr}`);
  assert.doesNotMatch(
    run.stderr,
    /(^|\n)\s*(Error|TypeError|RangeError|AssertionError)\b/,
    `${label}: stderr 出现错误\n${run.stderr}`,
  );
  const pluginErrors = run.plugin.filter((row) => row.event === "log" && row.level === "error");
  assert.deepEqual(pluginErrors, [], `${label}: 插件自身记录了错误`);
}

console.log(`S1.5 真实 CLI 冒烟（launcher = ${piLaunch.launcher}）`);
const sdkVersion = piLaunch.sdkEntry && readSdkVersion(piLaunch.sdkEntry);
console.log(sdkVersion ? `Pi SDK ${sdkVersion}: ${piLaunch.sdkEntry}` : "未关联 Pi SDK（仅验证 CLI）");
console.log(`Pi CLI 入口: ${piLaunch.cliEntry}`);
const versionRun = runPi({ label: "version", args: ["--version"] });
assertCleanExit("--version", versionRun);
const cliVersion = versionRun.stdout.trim();
assert.ok(cliVersion, "Pi --version 未返回版本号");
console.log(`Pi CLI 版本: ${cliVersion}`);
if (sdkVersion) assert.equal(cliVersion, sdkVersion, "Pi CLI 与 SDK 版本不一致");

await step("G 纯 /probe-cmd：可加载、零 agent 生命周期、零投递", async () => {
  const run = runPi({
    label: "pure-command",
    args: ["--no-session", "--approve", ...EXTENSIONS, "-p", "/probe-cmd"],
  });
  assertCleanExit("G", run);

  const probeEvents = run.probe.map((row) => row.ev);
  assert.ok(probeEvents.includes("CMD_HANDLER_ENTER"), `G: 命令未派发（MSYS 路径改写？）[${probeEvents}]`);
  for (const forbidden of ["agent_start", "agent_end", "assistant_stop", "settled_enter"]) {
    assert.ok(!probeEvents.includes(forbidden), `G: 纯命令却出现了 ${forbidden}`);
  }

  const pluginEvents = run.plugin.map((row) => row.event);
  assert.ok(pluginEvents.includes("plugin_session_start"), "G: 插件未被加载");
  assert.ok(
    run.plugin.some((row) => row.event === "plugin_shutdown" && row.reason === "quit"),
    "G: 未走 quit 收尾",
  );
  assert.equal(run.plugin.filter((row) => row.event === "delivery").length, 0, "G: 纯命令不应投递");
  // Hard rule: with stdout piped, no OSC or escape sequence may be written into it.
  assert.ok(!run.stdout.includes("\u001b"), "G: stdout 被转义序列污染");
  assert.ok(!run.stdout.includes("]777"), "G: stdout 出现了 OSC 777");
});

await step("启动环境授权码：真实 CLI 加载、状态和规则投递均不探测本机凭据库", async () => {
  const fakeCode = "fake-cli-headless-test-only";
  const userConfig = { shutdownFlushMs: 2000, channels: ["email"], providers: [{ id: "email", type: "email", enabled: true,
    options: { from: "sender@qq.com", to: ["reader@example.com"] } }] };
  const extraEnv = { NODE_OPTIONS: `--require ${JSON.stringify(HEADLESS_MAIL)}`,
    PI_NOTIFY_QQ_SMTP_AUTH_CODE: fakeCode, DBUS_SESSION_BUS_ADDRESS: "", DISPLAY: "", WAYLAND_DISPLAY: "" };
  const run = runPi({ label: "headless-email", userConfig, extraEnv, args: ["--no-session", "--approve", "--no-tools",
    "--model", "probe-fake/fake-model", ...EXTENSIONS, "-p", "只回复 OK"] });
  assertCleanExit("Headless send", run);
  assert.match(run.stderr, /headless-mail: fixture accepted message/);
  const deliveries = run.plugin.filter((row) => row.event === "delivery");
  assert.deepEqual(deliveries.map((row) => [row.providerId, row.ok]), [["email", true]]);
  const status = runPi({ label: "headless-status", userConfig, extraEnv, args: ["--no-session", "--approve", ...EXTENSIONS, "-p", "/notify"] });
  assertCleanExit("Headless status", status);
  assert.match(status.stderr, /由启动环境提供/);
  assert.doesNotMatch(JSON.stringify([run, status]), /unexpected native vault access|fake-cli-headless-test-only/);
});

await step("H 假 provider + 真实 prompt：投递 1 条 run_completed", async () => {
  const run = runPi({
    label: "full-run",
    args: [
      "--no-session", "--approve", "--no-tools",
      "--model", "probe-fake/fake-model",
      ...EXTENSIONS,
      "-p", "只回复 OK",
    ],
  });
  assertCleanExit("H", run);
  assert.match(run.stdout, /OK/, `H: stdout 未出现模型输出\n${run.stdout}`);

  const probeEvents = run.probe.map((row) => row.ev);
  assert.ok(probeEvents.includes("settled_enter"), `H: 未出现 agent_settled [${probeEvents}]`);

  const sent = run.plugin.filter((row) => row.event === "delivery");
  assert.equal(sent.length, 1, `H: 期望 1 条投递，实际 ${sent.length} 条`);
  assert.equal(sent[0].kind, "run_completed");
  assert.equal(sent[0].ok, false, "noop 不得伪装为已送达成功");
  assert.equal(sent[0].skipped, true, "非 TTY 本地渠道应统计为跳过");
  assert.equal(sent[0].level, "info");

  // stdout belongs to the caller (here a pipe), so no terminal control sequence may enter it.
  assert.ok(!run.stdout.includes("\u001b"), "H: stdout 被转义序列污染");
  assert.ok(!run.stdout.includes("]777"), "H: stdout 出现了 OSC 777");
  assert.ok(run.stdout.includes("OK"), "H: stdout 应保持干净的模型输出");

  // The local channel must degrade to noop and say why in the log, without reporting an error.
  const degraded = run.plugin.filter((row) => row.event === "channel_degraded");
  assert.equal(degraded.length, 1, "H: 非 TTY 下应记录一次渠道降级");
  assert.match(degraded[0].reason ?? "", /TTY/);
});

await step("I /notify：纯命令派发一次，配置仅展示在 stderr，stdout 干净且不写盘", async () => {
  const configFile = path.join(AGENT_DIR, "pi-notification", "config.json");
  const run = runPi({
    label: "notify-settings",
    args: ["--no-session", "--approve", ...EXTENSIONS, "-p", "/notify"],
  });
  const configExists = fs.existsSync(configFile);
  assertCleanExit("I", run);
  assert.ok(!configExists, `I: 非 TUI 的 /notify 不得创建配置文件 ${configFile}`);

  const viewRecords = run.plugin.filter((row) => row.event === "notify_settings_view");
  assert.equal(viewRecords.length, 1, `I: /notify 应派发一次，实际 ${viewRecords.length} 次 [${run.plugin.map((r) => r.event)}]`);
  assert.equal(viewRecords[0].mode, "print", "I: 非 TUI 应记录 print 模式而不是打开组件");
  // Status and config paths go to stderr; stdout stays with the caller.
  assert.match(run.stderr, /投递统计/, "I: stderr 缺少投递统计");
  assert.match(run.stderr, /配置来源/, "I: stderr 缺少配置来源");
  assert.match(run.stderr, /用户默认: /, "I: stderr 缺少用户默认说明");
  assert.match(run.stderr, /设置界面仅 TUI 可用/, "I: stderr 缺少仅 TUI 可用的提示");
  assert.ok(run.stderr.includes(configFile), `I: stderr 未展示用户配置路径 ${configFile}`);
  assert.match(run.stderr, /当前生效值/, "I: stderr 缺少当前生效值说明");
  assert.match(run.stderr, /"quietHours"\s*:/, "I: stderr 的配置展示缺少 quietHours");

  // A pure command enters no agent lifecycle: same invariant as G, for the plugin's own command.
  const probeEvents = run.probe.map((row) => row.ev);
  assert.ok(probeEvents.includes("session_start"), "I: 探针未记录 session_start");
  for (const forbidden of ["agent_start", "settled_enter"]) {
    assert.ok(!probeEvents.includes(forbidden), `I: 纯命令却出现了 ${forbidden}`);
  }
  assert.equal(run.plugin.filter((row) => row.event === "delivery").length, 0, "I: 纯命令不应投递");
  assert.doesNotMatch(run.stdout, /用户级配置|quietHours/, "I: stdout 混入了配置展示");
  assert.doesNotMatch(run.stdout, /\u001b/, "I: stdout 被转义序列污染");
});

await step("I2 旧子命令在真实 CLI 下已移除：只给指路，不执行、不写盘", async () => {
  const run = runPi({
    label: "notify-old-subcommand",
    args: ["--no-session", "--approve", ...EXTENSIONS, "-p", "/notify status"],
  });
  assertCleanExit("I2", run);
  const usage = run.plugin.filter((row) => row.event === "notify_usage");
  assert.equal(usage.length, 1, "I2: /notify status 未被识别为旧子命令");
  assert.equal(usage[0].args, "status");
  assert.match(run.stderr, /请输入 \/notify 打开通知设置/);
  assert.equal(run.plugin.filter((row) => row.event === "delivery").length, 0);
  assert.ok(!fs.existsSync(path.join(AGENT_DIR, "pi-notification", "config.json")), "I2: 旧子命令不得写盘");
});

await step("J 用户级配置 enabled=false 在真实 CLI 下生效（一条通知都不发）", async () => {
  const run = runPi({
    label: "config-disabled",
    userConfig: { version: 1, enabled: false },
    args: [
      "--no-session", "--approve", "--no-tools",
      "--model", "probe-fake/fake-model",
      ...EXTENSIONS,
      "-p", "只回复 OK",
    ],
  });
  assertCleanExit("J", run);
  assert.ok(run.probe.map((row) => row.ev).includes("settled_enter"), "J: 这轮根本没跑起来");
  assert.equal(
    run.plugin.filter((row) => row.event === "delivery").length,
    0,
    "J: 配置已关闭却仍在投递（配置没被读到？）",
  );
  const loaded = run.plugin.filter((row) => row.event === "config_loaded").at(-1);
  assert.ok(loaded, "J: 缺少 config_loaded 记录");
  assert.equal(loaded.enabled, false);
  assert.ok(loaded.sources?.some((item) => item.endsWith("config.json")), `J: 未记录配置来源 ${JSON.stringify(loaded.sources)}`);
});

await step("K 配置损坏时降级，但失败通知仍能发出（不静默全关）", async () => {
  const run = runPi({
    label: "config-broken",
    userConfig: "这不是 JSON",
    args: [
      "--no-session", "--approve", "--no-tools",
      "--model", "probe-fail/fail-model",
      ...EXTENSIONS,
      "-p", "只回复 OK",
    ],
  });
  assertFailedRunExit("K", run);
  const loaded = run.plugin.filter((row) => row.event === "config_loaded").at(-1);
  assert.equal(loaded?.degraded, true, "K: 非法配置未标记降级");
  const sent = run.plugin.filter((row) => row.event === "delivery");
  assert.equal(sent.length, 1, `K: 降级后失败通知丢失: ${JSON.stringify(sent)}`);
  assert.equal(sent[0].kind, "run_failed");
  assert.equal(sent[0].level, "error");
});

await step("L --no-notify：本会话静默，一条都不发（且不改写配置文件）", async () => {
  const run = runPi({
    label: "no-notify",
    userConfig: { version: 1 },
    args: [
      "--no-session", "--approve", "--no-tools", "--no-notify",
      "--model", "probe-fake/fake-model",
      ...EXTENSIONS,
      "-p", "只回复 OK",
    ],
  });
  assertCleanExit("L", run);
  assert.ok(run.probe.map((row) => row.ev).includes("settled_enter"), "L: 这轮根本没跑起来");
  assert.equal(
    run.plugin.filter((row) => row.event === "delivery").length,
    0,
    "L: --no-notify 下仍在投递",
  );
  const startup = run.plugin.filter((row) => row.event === "plugin_session_start").at(-1);
  assert.equal(startup?.silenced, true, "L: 插件未记录静默标志");
});

await step("M 旧 /notify off 不再写盘（写盘只发生在设置界面的 Ctrl+S）", async () => {
  const seeded = { version: 1, coalesce: { windowMs: 0, cooldownMs: 0 } };
  const off = runPi({ label: "off-removed", userConfig: seeded, args: ["--no-session", "--approve", ...EXTENSIONS, "-p", "/notify off"] });
  assertCleanExit("M off", off);
  assert.match(off.stderr, /请输入 \/notify 打开通知设置/);
  assert.ok(!off.probe.some((r) => r.ev === "agent_start"));
  const file = path.join(AGENT_DIR, "pi-notification", "config.json");
  assert.equal(fs.readFileSync(file, "utf8"), JSON.stringify(seeded, null, 2), "M: 旧子命令改写了用户文件");
});

await step("M2 稀疏用户默认跨进程生效：预置的单项默认决定下一个进程的行为", async () => {
  const run = runPi({
    label: "sparse-default",
    // This is the shape Ctrl+S writes: only the fields the user froze.
    userConfig: { rules: { runCompleted: { enabled: false } } },
    args: ["--no-session", "--approve", "--no-tools", "--model", "probe-fake/fake-model", ...EXTENSIONS, "-p", "只回复 OK"],
  });
  assertCleanExit("M2", run);
  assert.ok(run.probe.map((row) => row.ev).includes("settled_enter"), "M2: 这轮根本没跑起来");
  assert.equal(run.plugin.filter((row) => row.event === "delivery").length, 0, "M2: 稀疏用户默认未生效");
  const loaded = run.plugin.filter((row) => row.event === "config_loaded").at(-1);
  assert.equal(loaded?.enabled, true, "M2: 未保存的字段应继续跟随出厂默认");
  assert.ok(loaded?.sources?.some((item) => item.endsWith("config.json")), `M2: 未记录配置来源 ${JSON.stringify(loaded.sources)}`);
});

// Real print/json CLI pushes, with stdout remaining the host protocol rather than our API.
const apiRequests: MessageEnvelope[] = [];
const apiServer = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => { body += chunk; });
  req.on("end", () => {
    apiRequests.push(JSON.parse(body));
    res.writeHead(202);
    res.end();
  });
});
await new Promise<void>((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
try {
  const bound = apiServer.address();
  assert.ok(bound && typeof bound === "object");
  const userConfig = { enabled: false, api: { enabled: true, url: `http://127.0.0.1:${bound.port}/messages`, maxRetries: 0 }, shutdownFlushMs: 1000 };
  for (const mode of ["print", "json"]) {
    await step(`O ${mode} CLI：HTTP 可工作，stdout 无额外消息/OSC`, async () => {
      const before = apiRequests.length;
      const run = await runPi({ label: `api-${mode}`, asyncLaunch: true, userConfig,
        args: ["--no-session", "--approve", "--no-tools", "--model", "probe-fake/fake-model", ...EXTENSIONS,
          ...(mode === "json" ? ["--mode", "json"] : []), "-p", "只回复 OK"] });
      assertCleanExit(`O ${mode}`, run);
      assert.equal(run.plugin.filter((row) => row.event === "delivery").length, 0);
      const messages = apiRequests.slice(before);
      assert.equal(messages.filter((item) => item.type === "run.settled").length, 1);
      assert.equal(messages.find((item) => item.type === "run.settled")?.data.status, "completed");
      assert.doesNotMatch(run.stdout, /pi-notification|schemaVersion|\u001b|7501/);
      if (mode === "json") for (const line of run.stdout.split("\n").filter(Boolean)) assert.doesNotThrow(() => JSON.parse(line));
    });
  }
  await step("O2 --no-notify / PI_NOTIFY_DISABLE：真实 CLI 零 API 外发，状态仍结算", async () => {
    for (const envDisabled of [false, true]) {
      const before = apiRequests.length;
      const run = await runPi({ label: `api-silent-${envDisabled}`, asyncLaunch: true, userConfig,
        extraEnv: { PI_NOTIFY_DISABLE: envDisabled ? "1" : "0" },
        args: ["--no-session", "--approve", "--no-tools", ...(envDisabled ? [] : ["--no-notify"]), "--model", "probe-fake/fake-model", ...EXTENSIONS, "-p", "只回复 OK"] });
      assertCleanExit("O2", run);
      assert.equal(apiRequests.length, before);
      assert.ok(run.plugin.some((row) => row.event === "run_settled" && row.status === "completed"));
    }
  });
} finally {
  apiServer.closeAllConnections();
  await new Promise<void>((resolve, reject) => apiServer.close((error) => error ? reject(error) : resolve()));
}

// ---------------------------------------------------------------------------

await step("真实 CLI 的投递进程未尝试访问外网或使用真实 SMTP", async () => {
  assert.deepEqual(readJsonl(path.join(TMP, "worker-network.jsonl")), []);
});
for (const item of failures) {
  console.error(`\n[FAIL] ${item.name}\n${item.error instanceof Error ? item.error.stack ?? item.error.message : String(item.error)}`);
}

if (failures.length === 0) {
  console.log("\n通过：真实 CLI 的命令派发、生命周期与退出刷新、凭据隔离、配置与持久化、静默和 print/JSON 输出契约全部成立。");
  fs.rmSync(TMP, { recursive: true, force: true });
  process.exit(0);
} else {
  console.error(`\n失败：${failures.length} 项断言未通过。临时目录保留：${TMP}`);
  process.exit(1);
}
