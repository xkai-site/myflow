import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { zstdDecompressSync } from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { CreateModelRuntimeOptions, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { SDK } from "../src/pi-runtime.ts";
import { codexToken, duringHistoryRead } from "./fixtures.ts";
import { accountKey } from "../extensions/usage-service.ts";
import { approvedIdentity, authRevision, hostProfile, loadWorkerRuntime, stateDir } from "../src/pi-runtime.ts";
import { requestWarmup, WARMUP_MODEL } from "../src/requester.ts";
import { AccountChanged } from "../src/policy.ts";
import { backgroundState, changeStartTime, startBackground, stopBackground } from "../src/controller.ts";
import { AUTO_RELOAD_CONFIRMED, ensureState, load, readConfig, save, trackHistory, tryLock } from "../src/state.ts";
import { localZone } from "../src/schedule.ts";

const exec = promisify(execFile);
const temporary = process.env.PI_USAGE_OPENAI_HOST_TMP;
assert.ok(temporary, "Run the host tests with npm run test:host");
assert.ok(process.env.PI_SDK, "Set PI_SDK to the installed Pi dist/index.js");
const sdkEntry = realpathSync.native(process.env.PI_SDK);
const sdkUrl = pathToFileURL(sdkEntry).href;
const worker = fileURLToPath(new URL("../src/worker.ts", import.meta.url));

function timeOverOneHourAway(): string {
  return `${String((new Date().getHours() + 2) % 24).padStart(2, "0")}:00`;
}

async function until<T>(read: () => T | undefined, message: string): Promise<T> {
  const deadline = performance.now() + 12_000;
  do {
    const value = read();
    if (value !== undefined) return value;
    await sleep(75);
  } while (performance.now() < deadline);
  assert.fail(message);
}

const sourceUrl = "https://example.invalid/myflow/pi-usage-openai";
const usageUrl = "https://chatgpt.com/backend-api/wham/usage";
const oauthUrl = "https://auth.openai.com/oauth/token";
const responsesUrl = "https://chatgpt.com/backend-api/codex/responses";

function installGitPackage(root: string, agentDir: string, cwd: string, sdkEntry: string) {
  const repo = path.join(root, "source");
  mkdirSync(repo);
  const plugin = fileURLToPath(new URL("../", import.meta.url));
  for (const dir of ["extensions", "src"]) cpSync(path.join(plugin, dir), path.join(repo, dir), { recursive: true });
  const manifest = path.join(repo, "package.json");
  const lock = path.join(repo, "package-lock.json");
  const currentManifest = readFileSync(path.join(plugin, "package.json"), "utf8");
  const currentLock = readFileSync(path.join(plugin, "package-lock.json"), "utf8");
  writeFileSync(manifest, JSON.stringify({ ...JSON.parse(currentManifest), version: "0.2.99" }));
  const priorLock = JSON.parse(currentLock);
  priorLock.version = priorLock.packages[""].version = "0.2.99";
  writeFileSync(lock, JSON.stringify(priorLock));

  // 用 Git 的 URL 重写测试真实安装流程，不访问 GitHub，不修改全局配置。
  const env = {
    ...process.env,
    PI_OFFLINE: "",
    PI_CODING_AGENT_DIR: agentDir,
    GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.${repo}.insteadOf`,
    GIT_CONFIG_VALUE_0: sourceUrl,
    GIT_ALLOW_PROTOCOL: "file",
    npm_config_offline: "true",
  };
  const git = (args: string[], dir = repo) => execFileSync("git", args, { cwd: dir, env, timeout: 30_000, encoding: "utf8" }).trim();
  const commit = (message: string) => {
    git(["add", "."]);
    git(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", message]);
  };
  git(["init", "-q", "-b", "main"]);
  commit("Previous test package");
  const packageDir = path.dirname(path.dirname(sdkEntry));
  const { bin } = JSON.parse(readFileSync(path.join(packageDir, "package.json"), "utf8"));
  const runPi = (command: "install" | "update") => execFileSync(
    process.execPath, [path.join(packageDir, bin.pi), command, `git:${sourceUrl}`], { cwd, env, timeout: 60_000 },
  );
  const installed = path.join(agentDir, "git", "example.invalid", "myflow", "pi-usage-openai");
  runPi("install");
  const oldHead = git(["rev-parse", "HEAD"], installed);
  assert.equal(oldHead, git(["rev-parse", "HEAD"]));

  const update = () => {
    writeFileSync(manifest, currentManifest);
    writeFileSync(lock, currentLock);
    commit("Current test package");
    runPi("update");
    const newHead = git(["rev-parse", "HEAD"], installed);
    assert.notEqual(newHead, oldHead);
    assert.equal(newHead, git(["rev-parse", "HEAD"]));
  };
  return { installed, update };
}

test("Pi loads the Git package and owns Codex credential resolution and rotation", async (t) => {
  const root = mkdtempSync(path.join(temporary, "git-host-"));
  let disposeHost: (() => Promise<void>) | undefined;
  let stopWorker: (() => Promise<void>) | undefined;
  t.after(async () => {
    try {
      await stopWorker?.();
    } finally {
      await disposeHost?.();
    }
  });
  const cwd = path.join(root, "workspace");
  const agentDir = path.join(root, "profile");
  mkdirSync(cwd);
  const { installed, update } = installGitPackage(root, agentDir, cwd, sdkEntry);
  update();

  // 仅使用临时 Profile 和合成凭据。测试进程不联系模型或 OpenAI 服务。
  process.env.PI_OFFLINE = "1";
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.CODEX_HOME = path.join(root, "no-codex-cli");

  const account = "fixture-account";
  const oldToken = codexToken(account);
  const newToken = codexToken("rotated-account");
  const authPath = path.join(agentDir, "sdk-specific-auth.json");
  const credentials = {
    anthropic: { type: "api_key", key: "fixture-anthropic-key" },
    openai: { type: "oauth", access: codexToken("other-provider"), refresh: "fixture-openai-refresh", expires: Date.now() + 3_600_000 },
  };
  const codex = { type: "oauth", access: oldToken, refresh: "fixture-codex-refresh", expires: Date.now() + 3_600_000 };
  const seedCodex = (entry: typeof codex | { type: "api_key"; key: string }) => {
    writeFileSync(authPath, JSON.stringify({ ...credentials, "openai-codex": entry }));
  };
  writeFileSync(authPath, JSON.stringify(credentials));

  const requests: string[] = [];
  const usageAuth: [string | null, string | null][] = [];
  let rejectRefresh = false;
  let usageStatus = 200;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    requests.push(url);
    if (url === oauthUrl) {
      assert.equal(new URLSearchParams(String(init?.body)).get("refresh_token"), codex.refresh);
      return rejectRefresh
        ? new Response("private OAuth response", { status: 400 })
        : Response.json({ access_token: newToken, refresh_token: "rotated-refresh", expires_in: 3600 });
    }
    if (url === usageUrl) {
      const headers = new Headers(init?.headers);
      usageAuth.push([headers.get("authorization"), headers.get("chatgpt-account-id")]);
      return Response.json({ plan_type: "plus", ignored: oldToken }, { status: usageStatus });
    }
    if (url === responsesUrl) {
      assert.equal(init?.method, "POST");
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("authorization"), `Bearer ${newToken}`);
      assert.equal(headers.get("chatgpt-account-id"), "rotated-account");
      const item = { type: "message", id: "msg_fixture", role: "assistant" };
      const events = [
        { type: "response.output_item.added", item: { ...item, status: "in_progress", content: [] } },
        { type: "response.content_part.added", part: { type: "output_text", text: "" } },
        { type: "response.output_text.delta", delta: "Standalone response" },
        { type: "response.output_item.done", item: { ...item, status: "completed", content: [{ type: "output_text", text: "Standalone response" }] } },
        { type: "response.completed", response: { status: "completed", usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 } } },
      ];
      return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    }
    throw new Error("Unexpected fetch in offline host test");
  });

  const sdkApi = await import(sdkUrl) as SDK;
  const { VERSION, createAgentSession, SessionManager, ModelRuntime, ModelRegistry, readStoredCredential } = sdkApi;
  t.diagnostic(`Pi SDK ${VERSION}`);
  const modelRuntime = await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false });
  const model = modelRuntime.getModels("anthropic")[0];
  assert.ok(model);
  const { session, extensionsResult } = await createAgentSession({
    cwd, agentDir, modelRuntime, model, sessionManager: SessionManager.inMemory(), noTools: "all",
  });
  disposeHost = async () => {
    session.dispose();
    await modelRuntime.settleCredentialWrites();
  };
  assert.deepEqual(extensionsResult.errors, []);
  const loaded = extensionsResult.extensions.filter((extension) => extension.commands.has("usage-openai"));
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].path, path.join(installed, "extensions", "index.ts"));
  assert.ok(loaded[0].commands.has("usage-openai-warmup"));

  const notices: { message: string; level: string | undefined }[] = [];
  const extensionErrors: unknown[] = [];
  let select: ExtensionUIContext["select"] = async () => assert.fail("usage lookup must not open a menu");
  const ui: Pick<ExtensionUIContext, "setWidget" | "notify" | "select"> = {
    setWidget() {},
    select: (...args) => select(...args),
    notify(message, level) { notices.push({ message, level }); },
  };
  await session.bindExtensions({
    mode: "rpc",
    uiContext: ui as ExtensionUIContext,
    onError: (error) => extensionErrors.push(error),
  });
  const thinking = session.thinkingLevel;
  async function checkUsage(level: "info" | "error", expected: RegExp) {
    const before = notices.length;
    await session.prompt("/usage-openai");
    assert.equal(notices.length, before + 1);
    assert.equal(notices.at(-1)?.level, level);
    const message = notices.at(-1)!.message;
    assert.match(message, expected);
    assert.doesNotMatch(message, /header\.|fixture-account|fixture-.*refresh|private OAuth response|rotated-refresh/);
    assert.equal(session.model, model);
    assert.equal(session.thinkingLevel, thinking);
  }

  await checkUsage("error", /\/login.*openai-codex/);
  seedCodex({ type: "api_key", key: oldToken });
  await checkUsage("error", /订阅登录.*\/login/);
  assert.deepEqual(requests, []);

  seedCodex(codex);
  await checkUsage("info", /套餐：plus/);
  usageStatus = 401;
  await checkUsage("error", /401.*\/login.*openai-codex/);
  assert.deepEqual(requests, [usageUrl, usageUrl]);

  usageStatus = 200;
  const expiring = { ...codex, expires: Date.now() + 60_000 };
  seedCodex(expiring);
  rejectRefresh = true;
  await checkUsage("error", /Pi 无法续期.*\/login/);
  assert.deepEqual(readStoredCredential("openai-codex", authPath), expiring);
  rejectRefresh = false;
  await checkUsage("info", /套餐：plus/);
  await checkUsage("info", /套餐：plus/);

  const stored = readStoredCredential("openai-codex", authPath);
  assert.equal(stored?.type, "oauth");
  assert.deepEqual([stored.access, stored.refresh], [newToken, "rotated-refresh"]);
  assert.deepEqual(requests, [usageUrl, usageUrl, oauthUrl, oauthUrl, usageUrl, usageUrl]);
  assert.deepEqual(usageAuth, [
    [`Bearer ${oldToken}`, account], [`Bearer ${oldToken}`, account],
    [`Bearer ${newToken}`, "rotated-account"], [`Bearer ${newToken}`, "rotated-account"],
  ]);
  assert.deepEqual(extensionErrors, []);
  assert.deepEqual(session.messages, []);

  const nativeProvider = modelRuntime.getProvider("openai-codex");
  assert.ok(nativeProvider);
  modelRuntime.registerNativeProvider(nativeProvider);
  await checkUsage("error", /认证已被扩展替换/);
  modelRuntime.registerProvider("openai-codex", { oauth: {
    name: "Fixture override",
    async login() { assert.fail("The command must not log in"); },
    async refreshToken() { assert.fail("The command must not refresh overridden OAuth"); },
    getApiKey() { assert.fail("The command must not use overridden OAuth"); },
  } });
  await checkUsage("error", /认证已被扩展替换/);
  modelRuntime.unregisterProvider("openai-codex");
  assert.equal(requests.length, 6);

  // A separate runtime (no session or extension registration) owns resolution and writes.
  seedCodex(expiring);
  requests.length = 0;
  const standalone = await ModelRuntime.create({ authPath, modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  try {
    const auth = await standalone.getAuth("openai-codex");
    assert.equal(auth?.source, "OAuth");
    assert.equal(auth.auth.apiKey, newToken);
    const standaloneModel = standalone.getModels("openai-codex").find((candidate) => candidate.api === "openai-codex-responses");
    assert.ok(standaloneModel);
    const reply = await standalone.completeSimple(standaloneModel, {
      systemPrompt: "Offline fixture",
      messages: [{ role: "user", content: "Check standalone runtime", timestamp: Date.now() }],
    }, { transport: "sse" });
    assert.equal(reply.stopReason, "stop", reply.errorMessage);
    assert.deepEqual(reply.content.filter((block) => block.type === "text").map((block) => block.text), ["Standalone response"]);
    assert.deepEqual(requests, [oauthUrl, responsesUrl]);
    assert.equal(session.model, model);
    assert.deepEqual(session.messages, []);
    const bound = accountKey("rotated-account");
    let sends = 0;
    let receipts = 0;
    const guard = (send: () => Promise<Response>, credentialsCurrent: () => boolean) => {
      assert.ok(credentialsCurrent());
      receipts++;
      return send();
    };
    const opts = { runtime: standalone, authPath, account: bound, commitAndSend: guard };
    const guarded = await requestWarmup({ ...opts, transport: async (url, init) => {
      sends++;
      assert.equal(init?.redirect, "error");
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("authorization"), `Bearer ${newToken}`);
      assert.equal(headers.get("chatgpt-account-id"), "rotated-account");
      assert.equal(headers.has("session-id"), false);
      const decoded = headers.get("content-encoding") === "zstd"
        ? zstdDecompressSync(init?.body as Buffer).toString("utf8") : String(init?.body);
      const payload = JSON.parse(decoded);
      assert.equal(payload.model, "gpt-6-luna");
      assert.equal(payload.max_output_tokens, 16);
      assert.equal(payload.reasoning?.effort, "none");
      assert.equal(payload.service_tier, undefined);
      assert.equal(payload.tools, undefined);
      assert.equal(payload.prompt_cache_key, undefined);
      assert.match(decoded, /Reply only OK\./);
      assert.doesNotMatch(decoded, /Offline fixture|Check standalone runtime|AGENTS\.md/);
      return fetch(url, init);
    } });
    assert.equal(guarded?.stop, "stop");
    assert.deepEqual(guarded?.tokens, { input: 5, output: 3, cacheRead: undefined, cacheWrite: undefined, reasoning: undefined });
    assert.equal(sends, 1);
    assert.equal(receipts, 1);
    for (const [label, transport, status] of [
      ["421", async () => new Response("do not resend", { status: 421 }), 421],
      ["429", async () => new Response("private failure", { status: 429 }), 429],
      ["transmission uncertainty", async () => { throw new Error("private failure"); }, undefined],
    ] as const) {
      let attempts = 0;
      const result = await requestWarmup({ ...opts, transport: async () => { attempts++; return transport(); } });
      assert.equal(attempts, 1, label);
      assert.equal(result?.httpStatus, status);
      assert.equal(result?.stop, "error");
      assert.doesNotMatch(JSON.stringify(result), /private failure|do not resend/);
    }
    const unavailable = t.mock.method(standalone, "getPhysicalModel", (_provider: string, id: string) => {
      assert.equal(id, WARMUP_MODEL, "must not try a fallback model");
      return undefined;
    });
    try {
      assert.equal(await requestWarmup({ ...opts, transport: async () => assert.fail("unexpected send") }), undefined);
      assert.equal(unavailable.mock.callCount(), 1);
    } finally { unavailable.mock.restore(); }
    const getAuth = standalone.getAuth.bind(standalone);
    const swapped = t.mock.method(standalone, "getAuth", async (...args: Parameters<typeof standalone.getAuth>) => {
      const actual = await getAuth(...args);
      if (typeof args[0] !== "string") seedCodex(codex);
      return actual;
    });
    try {
      await assert.rejects(requestWarmup({ ...opts, transport: async () => assert.fail("sent using stale authorization") }), AccountChanged);
      assert.equal(receipts, 4);
    } finally {
      swapped.mock.restore();
      seedCodex({ ...codex, access: newToken, refresh: "rotated-refresh" });
    }
  } finally {
    await standalone.settleCredentialWrites();
  }
  const settled = readStoredCredential("openai-codex", authPath);
  assert.equal(settled?.type, "oauth");
  assert.deepEqual([settled.access, settled.refresh], [newToken, "rotated-refresh"]);

  const registry = new ModelRegistry(modelRuntime);
  const profile = await hostProfile(sdkApi, registry);
  assert.equal(profile.authPath, authPath);
  const custom = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false, credentials: {
    async read() { return undefined; }, async list() { return []; },
    async modify() { assert.fail("custom storage must not be granted background access"); }, async delete() {},
  } });
  await assert.rejects(hostProfile(sdkApi, new ModelRegistry(custom)), /不支持自定义/);
  await modelRuntime.setRuntimeApiKey("openai-codex", oldToken);
  await checkUsage("error", /订阅登录/);
  await assert.rejects(approvedIdentity(profile, sdkApi, registry, authRevision(authPath)), /订阅登录/);
  await modelRuntime.removeRuntimeApiKey("openai-codex");

  const modelsPath = path.join(agentDir, "models.json");
  const configure = (provider: object) => writeFileSync(modelsPath, JSON.stringify({ providers: { "openai-codex": provider } }));
  configure({ modelOverrides: { [WARMUP_MODEL]: { cost: { input: 0 } } } });
  const withCost = await ModelRuntime.create({ authPath, modelsPath, refreshOnCreate: false, allowModelNetwork: false });
  try {
    const costRegistry = new ModelRegistry(withCost);
    const costProfile = await hostProfile(sdkApi, costRegistry);
    const identity = await approvedIdentity(costProfile, sdkApi, costRegistry, authRevision(authPath));
    assert.equal(identity.account, accountKey("rotated-account"));
    assert.equal(identity.models?.path, modelsPath);
    configure({ modelOverrides: { [WARMUP_MODEL]: { headers: { "X-Fixture": "blocked" } } } });
    await assert.rejects(approvedIdentity(costProfile, sdkApi, costRegistry, authRevision(authPath)), /不支持自定义/);
  } finally { await withCost.settleCredentialWrites(); }

  const dir = stateDir(authPath);
  changeStartTime(dir, timeOverOneHourAway(), readConfig(dir).revision);
  stopWorker = async () => {
    stopBackground(dir);
    await until(() => backgroundState(dir).running ? undefined : true, "TUI worker did not stop");
  };
  const requestCount = requests.length;
  const rotatedCredential = { ...codex, access: newToken, refresh: "rotated-refresh" };
  const initialConfig = readConfig(dir);
  async function navigate(...steps: [headline: RegExp, action: string | undefined, check?: (title: string, options: string[]) => void | Promise<void>][]) {
    select = async (title, options) => {
      const step = steps.shift();
      assert.ok(step, `Unexpected screen: ${title}`);
      const [headline, action, check] = step;
      assert.match(title, headline);
      if (action !== undefined) assert.ok(options.includes(action), `Missing ${action} in ${options.join(", ")}`);
      await check?.(title, options);
      return action;
    };
    await session.prompt("/usage-openai-warmup");
    assert.equal(steps.length, 0, JSON.stringify(notices.slice(-3)));
  }
  const home = /^OpenAI 额度预热/;
  seedCodex(expiring);
  await navigate([home, "退出", (_title, options) => {
    assert.deepEqual(options, ["开启自动预热", "修改计划时间", "查看检查记录", "退出"]);
  }]);
  assert.deepEqual(readConfig(dir), initialConfig);
  assert.equal(backgroundState(dir).running, false);
  assert.equal(requests.length, requestCount, "opening warmup management must not query usage or generate");
  seedCodex(rotatedCredential);

  const historyPath = path.join(dir, "history.json");
  const journal = trackHistory(dir);
  journal.save({ executions: [] });
  let viewing = false;
  let reads = 0;
  const restore = duringHistoryRead(t, dir, () => {
    if (!viewing || ++reads > 2) return;
    journal.save({ executions: [{ day: "2026-07-10", key: "fixture", account: accountKey("rotated-account"),
      result: { outcome: "skipped", at: Date.now(), reason: `更新后的记录 ${reads}` } }] });
  });
  try {
    await navigate(
      [home, "查看检查记录", () => { viewing = true; }],
      [/^检查记录\n预热记录暂时无法读取/, "返回", (title, options) => {
        viewing = false;
        assert.deepEqual(options, ["返回"]);
        assert.doesNotMatch(title, /已损坏|已阻止|还没有计划检查记录/);
      }],
      [home, "查看检查记录"],
      [/^检查记录\n选择一条记录/, "返回", (_title, options) => {
        assert.match(options[0], /本次未预热/);
      }],
      [home, "退出"],
    );
    assert.equal(reads, 2);
    journal.assertCurrent();
    assert.equal(existsSync(path.join(dir, "history-blocked.json")), false);
  } finally {
    restore();
    unlinkSync(historyPath);
  }

  const [hour] = initialConfig.schedule.start.split(":");
  await navigate(
    [home, "修改计划时间"],
    [/^选择小时/, `${hour} 时`, (_title, options) => assert.equal(options[0], `${hour} 时`)],
    [/选择分钟/, undefined],
    [home, "退出"],
  );
  assert.deepEqual(readConfig(dir), initialConfig, "cancelling before the minute is picked does not save");
  await navigate(
    [home, "修改计划时间"],
    [/^选择小时/, `${hour} 时`],
    [/选择分钟/, "17 分"],
    [home, "退出", (title) => assert.ok(title.includes(`每天 ${hour}:17`))],
  );
  assert.equal(readConfig(dir).schedule.start, `${hour}:17`);

  // 模拟升级前已经启用的只读后台：打开新版不能把旧授权变成预热授权。
  const oldIdentity = await approvedIdentity(profile, sdkApi, registry, authRevision(authPath));
  assert.equal(await startBackground(profile, oldIdentity, readConfig(dir).revision), "ready");
  await navigate(
    [home, "关闭旧版后台检查", (title, options) => {
      assert.match(title, /自动预热未开启/);
      assert.deepEqual(options, ["关闭旧版后台检查", "退出"]);
      assert.equal(readConfig(dir).permission, "observe");
    }],
    [home, "退出"],
  );
  assert.equal(readConfig(dir).enabled, false);
  await until(() => backgroundState(dir).running ? undefined : true, "read-only worker did not stop");

  const approval = /^开启自动预热\n/;
  const confirm = "我已了解费用风险，继续开启";
  const checkConsent = (title: string, options: string[]) => {
    assert.equal(readConfig(dir).permission, "observe");
    assert.deepEqual(options, ["暂不开启", confirm]);
    assert.match(title, /退出 Pi 后仍会运行/);
    assert.match(title, /每日计划.*最多尝试一次预热请求/);
    assert.match(title, /费用风险/);
    assert.match(title, /无法检测或关闭 Codex 自动充值/);
    assert.match(title, /可能触发充值.*额外费用/);
    assert.match(title, /建议关闭 Codex 自动充值，Credits 余额非零时会跳过预热/);
  };
  const beforeConsent = readConfig(dir);
  const beforeLaunch = load(dir, "launch");
  seedCodex(expiring);
  await navigate(
    [home, "开启自动预热"],
    [approval, "暂不开启", checkConsent],
    [home, "退出"],
  );
  assert.deepEqual(readConfig(dir), beforeConsent);
  assert.deepEqual(load(dir, "launch"), beforeLaunch);
  assert.equal(backgroundState(dir).running, false);
  assert.equal(requests.length, requestCount, "cancelling consent must not make any network request");

  seedCodex(rotatedCredential);
  await navigate(
    [home, "开启自动预热"],
    [approval, confirm, () => {
      const replacement = `${authPath}.new`;
      writeFileSync(replacement, JSON.stringify({ ...credentials, "openai-codex": expiring }));
      renameSync(replacement, authPath);
    }],
    [home, "退出"],
  );
  assert.match(notices.at(-1)!.message, /认证文件已变更/);
  assert.deepEqual(readConfig(dir), beforeConsent);
  assert.deepEqual(load(dir, "launch"), beforeLaunch);
  assert.equal(requests.length, requestCount, "switching logins during consent must not trigger OAuth for the new account");

  const getAuth = ModelRuntime.prototype.getAuth;
  for (const switchBeforeHostRead of [true, false]) {
    seedCodex(rotatedCredential);
    const switchDuringAuth = t.mock.method(ModelRuntime.prototype, "getAuth", async function (
      this: typeof modelRuntime, ...args: Parameters<typeof modelRuntime.getAuth>
    ) {
      assert.equal(args[0], "openai-codex");
      if (switchBeforeHostRead && this === modelRuntime) seedCodex(codex);
      const auth = await getAuth.apply(this, args);
      // 两次原生解析都读到原账号，但独立运行时返回结果前，文件已经换号。
      if (!switchBeforeHostRead && this !== modelRuntime) seedCodex(codex);
      return auth;
    });
    try {
      await navigate([home, "开启自动预热"], [approval, confirm], [home, "退出"]);
      assert.equal(switchDuringAuth.mock.callCount(), switchBeforeHostRead ? 1 : 2);
      assert.match(notices.at(-1)!.message, /订阅账号已变更/);
      assert.deepEqual(readConfig(dir), beforeConsent);
      assert.deepEqual(load(dir, "launch"), beforeLaunch);
      assert.equal(requests.length, requestCount);
    } finally { switchDuringAuth.mock.restore(); }
  }
  seedCodex(rotatedCredential);

  await navigate(
    [home, "开启自动预热"],
    [approval, confirm, (title, options) => {
      checkConsent(title, options);
      changeStartTime(dir, beforeConsent.schedule.start, beforeConsent.revision); // Simulate another session updating the config during consent.
    }],
  );
  assert.notEqual(readConfig(dir).revision, beforeConsent.revision);
  assert.equal(readConfig(dir).permission, "observe", "a stale confirmation must not grant permission");
  assert.deepEqual(load(dir, "launch"), beforeLaunch);

  await navigate(
    [home, "开启自动预热"],
    [approval, confirm, checkConsent],
    [home, "退出", (title) => {
      assert.match(title, /自动预热已开启 · 每天/);
      assert.match(title, /Codex 还有 Credits 时，会跳过预热/);
      assert.equal(readConfig(dir).permission, AUTO_RELOAD_CONFIRMED);
    }],
  );
  assert.equal(backgroundState(dir).running, true);

  const { session: otherSession } = await createAgentSession({
    cwd, agentDir, modelRuntime, model, sessionManager: SessionManager.inMemory(), noTools: "all",
  });
  try {
    const selections = ["修改计划时间", `${hour} 时`, "26 分", "退出"];
    const otherErrors: unknown[] = [];
    const otherUI: typeof ui = {
      ...ui,
      async select(_title, options) {
        const selected = selections.shift();
        assert.ok(selected && options.includes(selected));
        return selected;
      },
    };
    await otherSession.bindExtensions({
      mode: "rpc", uiContext: otherUI as ExtensionUIContext, onError: (error) => otherErrors.push(error),
    });
    let updated: ReturnType<typeof readConfig> | undefined;
    await navigate(
      [home, "修改计划时间"],
      [/^选择小时/, `${hour} 时`],
      [/选择分钟/, "38 分", async () => {
        await otherSession.prompt("/usage-openai-warmup");
        assert.deepEqual(otherErrors, []);
        assert.deepEqual(selections, []);
        updated = readConfig(dir);
        assert.equal(updated.schedule.start, `${hour}:26`);
        assert.equal(updated.permission, AUTO_RELOAD_CONFIRMED);
      }],
    );
    assert.match(notices.at(-1)!.message, /另一会话修改/);
    assert.deepEqual(readConfig(dir), updated, "the stale editor must not overwrite the other session's authorized plan");
  } finally { otherSession.dispose(); }

  writeFileSync(path.join(dir, "status.json"), "");
  await navigate([home, "关闭自动预热"], [home, "退出"]);
  assert.equal(readConfig(dir).enabled, false);
  await until(() => backgroundState(dir).running ? undefined : true, "worker did not stop after a broken heartbeat");
  assert.equal(requests.length, requestCount);
  assert.equal(readConfig(dir).permission, "observe");

  // 通过真实命令确认同账号可以由 Pi 续期，然后在历史损坏的界面中撤权。
  seedCodex({ ...expiring, access: newToken.replace(/signature$/, "earlier-signature") });
  await navigate([home, "开启自动预热"], [approval, confirm], [home, "退出"]);
  assert.deepEqual(requests.slice(requestCount), [oauthUrl]);
  assert.equal(readConfig(dir).account, accountKey("rotated-account"));
  assert.equal(readConfig(dir).permission, AUTO_RELOAD_CONFIRMED);
  assert.equal(backgroundState(dir).running, true);
  const corrupt = '{"executions":null}';
  writeFileSync(historyPath, corrupt);
  const checkDamaged = (title: string, options: string[]) => {
    assert.match(title, /history\.json.*已损坏/);
    assert.deepEqual(options, ["关闭自动预热", "退出"]);
  };
  await navigate([home, "关闭自动预热", checkDamaged], [home, "退出", (title, options) => {
    assert.match(title, /history\.json.*已损坏/);
    assert.deepEqual(options, ["刷新状态", "退出"]);
  }]);
  await until(() => backgroundState(dir).running ? undefined : true, "worker did not stop after broken history");
  const revoked = readConfig(dir);
  assert.equal(revoked.enabled, false);
  assert.equal(revoked.permission, "observe");
  const launch = load(dir, "launch");
  await assert.rejects(startBackground(profile, oldIdentity, revoked.revision, { permission: AUTO_RELOAD_CONFIRMED }), /history\.json/);
  assert.deepEqual(readConfig(dir), revoked);
  assert.deepEqual(load(dir, "launch"), launch);
  assert.equal(readFileSync(historyPath, "utf8"), corrupt);
  assert.deepEqual(requests.slice(requestCount), [oauthUrl]);
  assert.deepEqual(session.messages, []);
  assert.deepEqual(extensionErrors, []);
});

test("SDK contract rejects missing versions and invalid SDK/auth paths", async () => {
  const sdk = await import(sdkUrl) as SDK;
  const root = mkdtempSync(path.join(temporary, "sdk-version-"));
  const authPath = path.join(root, "auth.json");
  writeFileSync(authPath, "{}");
  const runtime = await sdk.ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
  try {
    const registry = new sdk.ModelRegistry(runtime);
    for (const [index, VERSION] of [undefined, "", "0.0.0", "not-a-version"].entries()) {
      const invalidSdk = path.join(root, `invalid-sdk-${index}.mjs`);
      writeFileSync(invalidSdk, `export const VERSION = ${JSON.stringify(VERSION)};`);
      await assert.rejects(hostProfile({ ...sdk, VERSION: VERSION as string }, registry), /无法确认当前 Pi SDK 版本/);
      await assert.rejects(loadWorkerRuntime(authPath, invalidSdk, VERSION as string), /版本与宿主不一致或无效/);
    }
    const noVersion = path.join(root, "no-version.mjs");
    writeFileSync(noVersion, "export {};");
    await assert.rejects(loadWorkerRuntime(authPath, noVersion, sdk.VERSION), /版本与宿主不一致或无效/);
    await assert.rejects(hostProfile({ ...sdk, getPackageDir: () => "relative" }, registry), /SDK 路径/);
    await assert.rejects(hostProfile({ ...sdk, getPackageDir: () => root }, registry), /ENOENT/);
    await assert.rejects(loadWorkerRuntime(authPath, "dist/index.js", sdk.VERSION), /SDK 路径/);
    await assert.rejects(loadWorkerRuntime(authPath, root, sdk.VERSION), /SDK 路径/);
    await assert.rejects(loadWorkerRuntime("auth.json", sdkEntry, sdk.VERSION), /认证路径/);
    await assert.rejects(loadWorkerRuntime(root, sdkEntry, sdk.VERSION), /普通的 Pi 文件认证存储/);
    assert.equal(readFileSync(authPath, "utf8"), "{}");
  } finally {
    await runtime.settleCredentialWrites();
  }
});

test("bundled Pi accepts its own registry and native file storage, not a custom store with matching path fields", async () => {
  const root = mkdtempSync(path.join(temporary, "bundled-"));
  const bundle = path.join(path.dirname(sdkEntry), "bundle", "index.js");
  const sdk = await import(pathToFileURL(bundle).href) as SDK;
  const modular = await import(sdkUrl) as SDK;
  assert.notEqual(sdk.ModelRuntime, modular.ModelRuntime, "test must exercise the bundled CLI's class identity");
  assert.notEqual(sdk.ModelRegistry, modular.ModelRegistry);

  const authPath = path.join(root, "custom-auth.json");
  const contents = JSON.stringify({ anthropic: { type: "api_key", key: "fixture-key" } });
  writeFileSync(authPath, contents);
  const options = { modelsPath: null, refreshOnCreate: false, allowModelNetwork: false };
  const native = await sdk.ModelRuntime.create({ ...options, authPath });
  const credentials = {
    authPath, storage: { authPath },
    async read() { assert.fail("profile detection must not read the custom store"); },
    async list() { return []; },
    async modify() { assert.fail("profile detection must not write credentials"); },
    async delete() { assert.fail("profile detection must not delete credentials"); },
  };
  const custom = await sdk.ModelRuntime.create({ ...options, credentials });
  try {
    const profile = await hostProfile(sdk, new sdk.ModelRegistry(native));
    assert.equal(profile.authPath, authPath);
    assert.equal(profile.sdkEntry, sdkEntry);
    assert.equal(profile.sdkVersion, sdk.VERSION);
    assert.equal(profile.sdkVersion, modular.VERSION);
    assert.equal(profile.dir, stateDir(authPath));
    await assert.rejects(hostProfile(modular, new sdk.ModelRegistry(native)), /无法确认当前 Pi 的实际认证作用域/);
    await assert.rejects(hostProfile(sdk, new sdk.ModelRegistry(custom)), /不支持自定义/);
    assert.equal(readFileSync(authPath, "utf8"), contents);
  } finally {
    await Promise.all([native.settleCredentialWrites(), custom.settleCredentialWrites()]);
  }
});

test("authorization rechecks the live and independent runtimes' actual stores before reading OAuth", async (t) => {
  const sdk = await import(sdkUrl) as SDK;
  const root = mkdtempSync(path.join(temporary, "approve-auth-"));
  const authPath = path.join(root, "auth.json");
  const otherPath = path.join(root, "other.json");
  const options = { modelsPath: null, refreshOnCreate: false, allowModelNetwork: false };
  const create = sdk.ModelRuntime.create.bind(sdk.ModelRuntime);
  const native = await create({ ...options, authPath });
  const other = await create({ ...options, authPath: otherPath });
  const registry = new sdk.ModelRegistry(native);
  const profile = await hostProfile(sdk, registry);
  await assert.rejects(approvedIdentity(profile, sdk, new sdk.ModelRegistry(other), authRevision(authPath)), /认证存储已变更/);

  // 使用 Pi 本身的内存和只读实现作为负例，不只是缺少字段的替身。
  const storageModule = pathToFileURL(path.join(path.dirname(sdkEntry), "core", "auth-storage.js")).href;
  type Store = NonNullable<CreateModelRuntimeOptions["credentials"]>;
  const { AuthStorage, ReadOnlyAuthStorage } = await import(storageModule) as {
    AuthStorage: { inMemory(): Store }; ReadOnlyAuthStorage: new (authPath: string) => Store;
  };
  for (const credentials of [AuthStorage.inMemory(), new ReadOnlyAuthStorage(authPath)]) {
    const runtime = await create({ ...options, credentials });
    await assert.rejects(hostProfile(sdk, new sdk.ModelRegistry(runtime)), /不支持自定义、内存或只读认证存储/);
  }

  const auth = t.mock.method(registry, "getProviderAuth", () => assert.fail("must verify both stores before reading OAuth"));
  const changed = t.mock.method(sdk.ModelRuntime, "create", (opts?: CreateModelRuntimeOptions) =>
    opts?.authPath === authPath ? Promise.resolve(other) : create(opts));
  await assert.rejects(approvedIdentity(profile, sdk, registry, authRevision(authPath)), /认证存储已变更/);
  assert.equal(auth.mock.callCount(), 0);
  changed.mock.restore();
});

for (const mode of ["version-mismatch", "custom-store", "redirected-store", "different-account"] as const) {
  test(`standalone Worker rejects ${mode} before any request`, async (t) => {
    const root = mkdtempSync(path.join(temporary, "rejected-worker-"));
    const { VERSION: version } = await import(sdkUrl) as SDK;
    const authPath = path.join(root, "auth.json");
    const otherPath = path.join(root, "other.json");
    const dir = stateDir(authPath);
    const requests = path.join(root, "requests");
    const preload = path.join(root, "fixture.mjs");
    const contents = JSON.stringify({ "openai-codex": {
      type: "oauth", access: codexToken("worker-fixture-account"), refresh: "synthetic-refresh",
      expires: Date.now() + (mode === "different-account" ? 3_600_000 : -1000),
    } });
    writeFileSync(authPath, contents);
    writeFileSync(otherPath, contents);
    writeFileSync(preload, `
      import { appendFileSync } from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import https from 'node:https';
      import { ModelRuntime } from ${JSON.stringify(sdkUrl)};
      globalThis.fetch = https.request = () => {
        appendFileSync(${JSON.stringify(requests)}, 'unexpected request\\n');
        throw new Error('unexpected request');
      };
      syncBuiltinESMExports();
      const mode = ${JSON.stringify(mode)};
      const authPath = ${JSON.stringify(authPath)};
      const create = ModelRuntime.create.bind(ModelRuntime);
      ModelRuntime.create = opts => {
        if (opts.authPath !== authPath) return create(opts); // Let the empty native reference be created normally.
        if (mode === 'redirected-store') return create({ ...opts, authPath: ${JSON.stringify(otherPath)} });
        if (mode !== 'custom-store') return create(opts);
        return create({ ...opts, credentials: {
          authPath, storage: { authPath },
          async read() {
            appendFileSync(${JSON.stringify(requests)}, 'untrusted store read\\n');
            throw new Error('untrusted store');
          },
          async list() { return []; },
          async modify() { throw new Error('untrusted store'); }, async delete() {},
        } });
      };
    `);
    let childExit: Promise<unknown> | undefined;
    t.after(async () => {
      stopBackground(dir);
      await childExit;
    });
    changeStartTime(dir, timeOverOneHourAway(), readConfig(dir).revision);
    const sdkVersion = mode === "version-mismatch" ? "0.0.0-mismatched" : version;
    const account = accountKey(mode === "different-account" ? "authorized-account" : "worker-fixture-account");
    const result = await startBackground({ dir, authPath, sdkEntry, sdkVersion }, { account }, readConfig(dir).revision, {
      permission: AUTO_RELOAD_CONFIRMED,
      launchWorker(profile, launch, onError) {
        const child = spawn(process.execPath, ["--import", pathToFileURL(preload).href, worker, authPath, sdkEntry, profile.sdkVersion, launch.id], {
          cwd: root, stdio: "ignore", detached: true, windowsHide: true,
        });
        child.once("error", onError);
        childExit = new Promise((resolve) => { child.once("close", resolve); });
      },
    });
    assert.equal(result, "failed");
    assert.equal(await childExit, 0);
    assert.equal(backgroundState(dir).status?.phase, mode === "different-account" ? "paused" : "failed");
    assert.equal(backgroundState(dir).running, false);
    assert.equal(existsSync(requests), false);
    assert.equal(load(dir, "history"), undefined);
    assert.equal(readFileSync(authPath, "utf8"), contents);
    assert.equal(readFileSync(otherPath, "utf8"), contents);
  });
}

test("installed Worker survives its controller, owns a kernel lock across upgrades and recovers explicitly", async (t) => {
  const root = mkdtempSync(path.join(temporary, "git-worker-"));
  const { VERSION: sdkVersion } = await import(sdkUrl) as SDK;
  const agentDir = path.join(root, "profile");
  const cwd = path.join(root, "outside-repo");
  mkdirSync(cwd);
  mkdirSync(agentDir);
  const authPath = path.join(agentDir, "custom-auth.json");
  const dir = stateDir(authPath);
  const { installed, update } = installGitPackage(root, agentDir, cwd, sdkEntry);
  const profile = { authPath, sdkEntry, sdkVersion, dir };
  const identity = { account: accountKey("worker-account") };
  const seed = (account: string) => writeFileSync(authPath, JSON.stringify({ "openai-codex": {
    type: "oauth", access: codexToken(account), refresh: "fixture-refresh", expires: Date.now() + 3_600_000,
  } }));
  seed("worker-account");
  changeStartTime(dir, timeOverOneHourAway(), readConfig(dir).revision);
  t.after(async () => {
    stopBackground(dir);
    await until(() => backgroundState(dir).running ? undefined : true, "cleanup: Worker still owns its lock");
  });
  const controller = pathToFileURL(path.join(installed, "src", "controller.ts")).href;
  const launcher = path.join(root, "parent.mjs");
  writeFileSync(launcher, `
    import { backgroundState, startBackground } from ${JSON.stringify(controller)};
    const profile = ${JSON.stringify(profile)};
    const identity = ${JSON.stringify(identity)};
    try {
      console.log(await startBackground(profile, identity, backgroundState(profile.dir).config.revision));
    } catch { console.log('busy'); }
    if (process.argv[2] === 'hold-terminal') setInterval(() => {}, 1000);
  `);
  const run = async () => (await exec(process.execPath, [launcher], { cwd, timeout: 15_000 })).stdout.trim();
  const concurrent = await Promise.all([run(), run()]);
  assert.equal(concurrent.filter((result) => result === "ready").length, 1, concurrent.join(","));
  assert.ok(concurrent.includes("busy") || concurrent.includes("starting"));
  const old = backgroundState(dir);
  assert.equal(old.status?.version, "0.2.99");
  assert.equal(old.status?.phase, "waiting");
  assert.equal(old.running, true, "original controllers have already exited");
  assert.equal(tryLock(dir, "worker"), undefined);

  update();
  const fresh = await import(`${controller}?updated`) as typeof import("../src/controller.ts");
  assert.notEqual(fresh.VERSION, old.status?.version);
  assert.equal(fresh.backgroundState(dir).status?.id, old.status?.id);
  assert.equal(await run(), "busy");
  fresh.stopBackground(dir);
  await until(() => !backgroundState(dir).running && backgroundState(dir).status?.phase === "stopped" ? true : undefined, "old Worker did not gracefully stop");
  assert.equal(readConfig(dir).enabled, false);
  if (process.platform === "linux") {
    // 不能用单纯父进程退出代替关闭终端：给控制器分配实际 controlling PTY，再关闭 master。
    await exec("python3", ["-c", `
import os, pty, select, signal, sys
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], [sys.argv[1], sys.argv[2], 'hold-terminal'])
try:
    text = b''
    while b'\\r\\n' not in text:
        if not select.select([fd], [], [], 10)[0]:
            raise TimeoutError('controller did not report readiness')
        text += os.read(fd, 4096)
    assert b'ready' in text, text
finally:
    os.close(fd)
_, status = os.waitpid(pid, 0)
assert os.WIFSIGNALED(status) and os.WTERMSIG(status) == signal.SIGHUP, status
`, process.execPath, launcher], { cwd, timeout: 15_000 });
    assert.equal(backgroundState(dir).running, true, "Worker survives losing the original controlling terminal");
  } else {
    assert.equal(await run(), "ready");
  }
  const firstRun = backgroundState(dir);
  assert.equal(firstRun.status?.version, fresh.VERSION);
  assert.notEqual(firstRun.status?.id, old.status?.id);

  process.kill(firstRun.status!.pid, "SIGKILL");
  await until(() => backgroundState(dir).running ? undefined : true, "kernel did not release the crashed Worker's lock");
  assert.equal(backgroundState(dir).config.enabled, true);
  assert.equal(backgroundState(dir).status!.id, firstRun.status!.id, "status does not falsely declare a new worker");
  // 启动宽限期结束后，即使 status.json 是目录、实际写入失败，也可显式恢复和撤权。
  save(dir, "launch", { ...firstRun.launch!, at: 0 });
  const statusFile = path.join(dir, "status.json");
  unlinkSync(statusFile);
  mkdirSync(statusFile);
  assert.equal(await run(), "starting", "without a heartbeat the controller cannot confirm readiness");
  const recovered = backgroundState(dir);
  assert.notEqual(recovered.launch?.id, firstRun.launch?.id);
  assert.equal(recovered.status, undefined);
  assert.equal(recovered.running, true, "a failed status write must not release the recovered Worker's lock");
  fresh.stopBackground(dir);
  assert.equal(readConfig(dir).enabled, false);
  await until(() => backgroundState(dir).running ? undefined : true, "worker did not stop with an unwritable heartbeat");
  rmdirSync(statusFile);
  assert.equal(await run(), "ready");
  assert.notEqual(backgroundState(dir).status?.id, recovered.launch?.id);

  seed("another-account");
  const now = new Date();
  const start = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
  const release = tryLock(dir, "control")!;
  try {
    const config = readConfig(dir);
    save(dir, "config", { ...config, revision: "account-switch-fixture", notBefore: 0, schedule: { ...config.schedule, start, zone: localZone() } });
  } finally { release(); }
  const paused = await until(() => !backgroundState(dir).running && backgroundState(dir).status?.phase === "paused"
    ? backgroundState(dir) : undefined, "changed account did not pause the old authorization");
  assert.equal(paused.config.account, identity.account);
  assert.match(paused.status!.reason!, /账号已变更/);
});

test("real child processes use Pi's OAuth lock and finish a rotation even when stopped", async (t) => {
  const root = mkdtempSync(path.join(temporary, "rotation-"));
  const authPath = path.join(root, "auth.json");
  const { VERSION: sdkVersion } = await import(sdkUrl) as SDK;
  const dir = stateDir(authPath);
  const account = "same-worker-account";
  const oldToken = codexToken(account);
  const rotated = oldToken.replace(/signature$/, "rotated-signature");
  const marker = path.join(root, "oauth-count");
  const secondReading = path.join(root, "second-reading");
  const finishRotation = path.join(root, "finish-rotation");
  const preload = path.join(root, "fetch.mjs");
  writeFileSync(authPath, JSON.stringify({ "openai-codex": {
    type: "oauth", access: oldToken, refresh: "one-use", expires: Date.now() - 1000,
  } }));
  writeFileSync(preload, `
    import { appendFileSync, existsSync } from 'node:fs';
    import { setTimeout as sleep } from 'node:timers/promises';
    globalThis.fetch = async (url, init) => {
      if (String(url) !== ${JSON.stringify(oauthUrl)}) throw new Error('unexpected request');
      if (new URLSearchParams(String(init?.body)).get('refresh_token') !== 'one-use') throw new Error('unexpected refresh');
      appendFileSync(${JSON.stringify(marker)}, 'refresh\\n');
      const deadline = performance.now() + 15_000;
      while (!existsSync(${JSON.stringify(finishRotation)})) {
        if (performance.now() >= deadline) throw new Error('rotation fixture not released');
        await sleep(25);
      }
      return Response.json({ access_token: ${JSON.stringify(rotated)}, refresh_token: 'saved-once', expires_in: 3600 });
    };
  `);
  let childExit: Promise<unknown> | undefined;
  t.after(async () => {
    stopBackground(dir);
    writeFileSync(finishRotation, "");
    await childExit;
  });
  changeStartTime(dir, timeOverOneHourAway(), readConfig(dir).revision);
  const starting = startBackground({ dir, authPath, sdkEntry, sdkVersion }, { account: accountKey(account) }, readConfig(dir).revision, {
    launchWorker(profile, launch, onError) {
      const child = spawn(process.execPath, ["--import", pathToFileURL(preload).href, worker, authPath, sdkEntry, profile.sdkVersion, launch.id], {
        cwd: root, stdio: "ignore", detached: true, windowsHide: true,
      });
      child.once("error", onError);
      childExit = new Promise((resolve) => { child.once("close", resolve); });
    },
  });
  await until(() => {
    try { return readFileSync(marker, "utf8"); } catch { return undefined; }
  }, "worker never started OAuth");
  const second = exec(process.execPath, ["--import", pathToFileURL(preload).href, "--input-type=module", "-e", `
    import assert from 'node:assert/strict';
    import { writeFileSync } from 'node:fs';
    import { ModelRuntime } from ${JSON.stringify(sdkUrl)};
    const runtime = await ModelRuntime.create({ authPath: ${JSON.stringify(authPath)}, modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
    try {
      const pendingAuth = runtime.getAuth('openai-codex');
      writeFileSync(${JSON.stringify(secondReading)}, '');
      const auth = await pendingAuth;
      assert.equal(auth?.source, 'OAuth');
      assert.equal(auth?.auth.apiKey, ${JSON.stringify(rotated)});
    } finally { await runtime.settleCredentialWrites(); }
  `], { cwd: root, timeout: 15_000 });
  // 先发起第二次认证，再撤权和解开首个刷新响应，防止仅验证了串行读取。
  try {
    await Promise.race([until(() => existsSync(secondReading) ? true : undefined, "second process never attempted auth"), second]);
  } finally {
    stopBackground(dir);
    writeFileSync(finishRotation, "");
  }
  await starting;
  assert.equal(await childExit, 0);
  await second;
  assert.equal(readFileSync(marker, "utf8"), "refresh\n");
  const stored = JSON.parse(readFileSync(authPath, "utf8"))["openai-codex"];
  assert.equal(stored.access, rotated);
  assert.equal(stored.refresh, "saved-once");
  assert.ok(stored.expires > Date.now());
  assert.equal(backgroundState(dir).status?.phase, "stopped");
  assert.equal(backgroundState(dir).running, false);
});

const scheduledModes = ["observe", "authorized", "credits", "auth-changed", "auth-read-in-place", "auth-read-replaced",
  "history-idle", "history-deleted", "history-replaced", "history-preparing", "history-writing", "history-final"] as const;
for (const mode of scheduledModes) test(`scheduled Worker: ${mode}`, async (t) => {
  const root = mkdtempSync(path.join(temporary, "scheduled-"));
  const authPath = path.join(root, "auth.json");
  const { VERSION: sdkVersion } = await import(sdkUrl) as SDK;
  const dir = stateDir(authPath);
  const account = accountKey("read-only-worker");
  const preload = path.join(root, "clock-network.mjs");
  const events = path.join(root, "events");
  const clockGate = path.join(root, "advance-clock");
  const day = new Date(2026, 6, 10, 5).getTime();
  const changesHistory = mode.startsWith("history-");
  const deferred = mode === "authorized" || changesHistory;
  const changeDuringRead = mode === "auth-read-in-place" || mode === "auth-read-replaced" || mode === "history-final";
  const changesAuth = mode === "auth-changed" || (!changesHistory && changeDuringRead);
  const historyFile = path.join(dir, "history.json");
  const damaged = mode === "history-preparing" || mode === "history-replaced" ? '{ "executions": [] }' : '{"executions":null}';
  const historyChangedWhileIdle = mode === "history-idle" || mode === "history-deleted" || mode === "history-replaced";
  const safeAt = day + 240_000;
  const credentialFile = (name: string) => JSON.stringify({ "openai-codex": {
    type: "oauth", access: codexToken(name), refresh: "not-used", expires: day + 3_600_000,
  } });
  writeFileSync(authPath, credentialFile("read-only-worker"));
  writeFileSync(preload, `
    import assert from 'node:assert/strict';
    import { EventEmitter } from 'node:events';
    import fs, { appendFileSync, existsSync, renameSync, writeFileSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { Readable } from 'node:stream';
    import https from 'node:https';
    const { openSync, fsyncSync, readFileSync } = fs;
    const real = performance.now.bind(performance);
    const started = real();
    let released;
    const clock = () => {
      if (!${deferred}) return Math.round((real() - started) * 10);
      if (released === undefined && existsSync(${JSON.stringify(clockGate)})) released = real();
      return released === undefined ? 0 : 10_000 + Math.round((real() - released) * 10);
    };
    Date.now = () => ${deferred ? safeAt - 10_000 : day} + clock();
    Object.defineProperty(performance, 'now', { value: clock });
    const damageHistory = () => {
      const historyFile = ${JSON.stringify(historyFile)};
      const damaged = ${JSON.stringify(damaged)};
      if (${mode === "history-preparing"}) {
        writeFileSync(historyFile + '.new', damaged);
        renameSync(historyFile + '.new', historyFile);
      } else {
        writeFileSync(historyFile, damaged);
      }
      appendFileSync(${JSON.stringify(events)}, 'DAMAGE\\n');
    };
    if (${mode === "history-preparing"}) {
      // Pi SDK 的真实请求准备路径会异步重新解析模型凭据。
      const { ModelRuntime } = await import(${JSON.stringify(sdkUrl)});
      const getAuth = ModelRuntime.prototype.getAuth;
      ModelRuntime.prototype.getAuth = async function (...args) {
        const auth = await getAuth.apply(this, args);
        if (typeof args[0] !== 'string') damageHistory();
        return auth;
      };
    }
    if (${changesAuth || mode === "history-writing" || mode === "history-final"}) {
      const intentFile = ${JSON.stringify(`${historyFile}.tmp`)};
      const authPath = ${JSON.stringify(authPath)};
      const replacement = ${JSON.stringify(credentialFile("new-login-worker"))};
      let historyFd;
      let authFd;
      let finalReadPending = false;
      const switchLogin = () => {
        if (${mode === "auth-read-replaced"}) {
          const temp = authPath + '.new';
          writeFileSync(temp, replacement);
          // Windows 不能用 rename 覆盖仍打开的目标；先移开旧文件，再将新文件移入原路径。
          if (process.platform === 'win32') renameSync(authPath, authPath + '.old');
          renameSync(temp, authPath);
        } else {
          // 原位换号；仍是同一路径、同一文件，两个账号的凭据长度也相同。
          writeFileSync(authPath, replacement);
        }
        appendFileSync(${JSON.stringify(events)}, 'SWITCH\\n');
      };
      fs.openSync = (file, ...args) => {
        const fd = openSync(file, ...args);
        if (file === intentFile) historyFd = fd;
        if (finalReadPending && file === authPath) authFd = fd;
        return fd;
      };
      fs.fsyncSync = fd => {
        fsyncSync(fd);
        if (fd !== historyFd) return;
        historyFd = undefined;
        const { executions } = JSON.parse(readFileSync(intentFile, 'utf8'));
        if (executions.some(entry => entry.submittedAt !== undefined && !entry.result)) {
          if (${changeDuringRead}) finalReadPending = true;
          else if (${mode === "history-writing"}) damageHistory();
          else switchLogin();
        }
      };
      if (${changeDuringRead}) fs.readFileSync = (file, ...args) => {
        const bytes = readFileSync(file, ...args);
        // 只在落盘后的最终读取中换号：旧字节已读到，但还没有返回给快照比较。
        if (finalReadPending && (file === authPath || file === authFd)) {
          finalReadPending = false;
          if (${mode === "history-final"}) damageHistory();
          else switchLogin();
        }
        return bytes;
      };
    }
    let anchor;
    https.request = (url, options, onResponse) => {
      appendFileSync(${JSON.stringify(events)}, 'POST\\n');
      assert.equal(${JSON.stringify(mode)}, 'authorized');
      assert.equal(url, ${JSON.stringify(responsesUrl)});
      assert.equal(options.method, 'POST');
      const history = JSON.parse(readFileSync(${JSON.stringify(path.join(dir, "history.json"))}, 'utf8'));
      assert.equal(history.executions.filter(entry => entry.submittedAt !== undefined).length, 1);
      assert.equal(anchor, undefined);
      anchor = Math.round(Date.now() / 1000);
      const req = new EventEmitter();
      req.end = () => {
        const event = { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 16, output_tokens: 5 } } };
        const res = Readable.from([Buffer.from('data: ' + JSON.stringify(event) + '\\n\\n')]);
        res.statusCode = 200;
        res.rawHeaders = ['Content-Type', 'text/event-stream'];
        onResponse(res);
      };
      return req;
    };
    syncBuiltinESMExports();
    globalThis.fetch = async (url, init) => {
      if (String(url) !== ${JSON.stringify(usageUrl)} || init?.method !== 'GET') throw new Error('unexpected request');
      appendFileSync(${JSON.stringify(events)}, 'GET\\n');
      const now = Math.round(Date.now() / 1000);
      return Response.json({
        plan_type: 'plus',
        credits: { has_credits: ${mode === "credits"}, unlimited: false, balance: '${mode === "credits" ? "1.00" : "0.00"}' },
        rate_limit: {
          allowed: true, limit_reached: false,
          primary_window: { limit_window_seconds: 18000, used_percent: 0, reset_at: (anchor ?? now) + 18000, reset_after_seconds: (anchor ?? now) + 18000 - now },
          secondary_window: { limit_window_seconds: 604800, used_percent: 24, reset_at: now + 170000 },
        },
      });
    };
  `);
  let childExit: Promise<unknown> | undefined;
  t.after(async () => {
    stopBackground(dir);
    await childExit;
  });
  ensureState(dir);
  const permission = mode === "observe" ? "observe" : AUTO_RELOAD_CONFIRMED;
  save(dir, "config", { ...readConfig(dir), enabled: true, account, permission });
  save(dir, "history", { executions: [], anchor: { account, evidence: {
    id: "rate_limit.primary_window", used: 32, precisionMs: 1000, observedAt: day - 120_000,
    resetAt: deferred ? day + 180_000 : day - 60_000,
  } } });
  assert.equal(await startBackground({ authPath, sdkEntry, sdkVersion, dir }, { account }, "initial", {
    permission,
    launchWorker(profile, launch, onError) {
      const child = spawn(process.execPath, ["--import", pathToFileURL(preload).href, worker, authPath, sdkEntry, profile.sdkVersion, launch.id], {
        cwd: root, stdio: "ignore", detached: true, windowsHide: true,
      });
      child.once("error", onError);
      childExit = new Promise((resolve) => { child.once("close", resolve); });
    },
  }), "ready");
  if (deferred) {
    await until(() => {
      const status = load(dir, "status");
      return status?.phase === "waiting" && status.next === safeAt ? true : undefined;
    }, "worker did not wait until the old boundary's buffer ended");
    assert.equal(existsSync(events), false, "waiting must not trigger a scheduled check or POST");
    assert.deepEqual(load(dir, "history")?.executions, []);
    if (mode === "history-idle") writeFileSync(historyFile, damaged);
    if (mode === "history-deleted") unlinkSync(historyFile);
    if (mode === "history-replaced") {
      writeFileSync(`${historyFile}.new`, damaged);
      renameSync(`${historyFile}.new`, historyFile);
    }
    if (!historyChangedWhileIdle) writeFileSync(clockGate, "");
  }
  if (changesHistory) {
    const failed = await until(() => {
      const state = backgroundState(dir);
      return state.status?.phase === "failed" && !state.running ? state : undefined;
    }, "worker did not stop after its history changed");
    assert.match(failed.status!.reason!, /history\.json/);
    const checkHistory = () => {
      if (mode === "history-deleted") assert.equal(existsSync(historyFile), false);
      else assert.equal(readFileSync(historyFile, "utf8"), damaged);
    };
    checkHistory();
    if (historyChangedWhileIdle) assert.equal(existsSync(events), false);
    else assert.equal(readFileSync(events, "utf8"), "GET\nGET\nGET\nDAMAGE\n");
    assert.equal(await childExit, 0);
    unlinkSync(path.join(dir, "status.json")); // 展示心跳不能充当隔离标记。
    stopBackground(dir);
    const revoked = readConfig(dir);
    const originalLaunch = load(dir, "launch");
    assert.match(backgroundState(dir).historyError!, /history\.json/);
    assert.equal(revoked.permission, "observe");
    await assert.rejects(startBackground({ authPath, sdkEntry, sdkVersion, dir }, { account }, revoked.revision, {
      permission: AUTO_RELOAD_CONFIRMED,
      launchWorker() { assert.fail("history quarantine must prevent starting a worker"); },
    }), /history\.json/);
    assert.deepEqual(readConfig(dir), revoked);
    assert.deepEqual(load(dir, "launch"), originalLaunch);
    assert.equal(backgroundState(dir).running, false);
    checkHistory();
    return;
  }
  // 启动时也是 waiting；首个请求后再次进入 waiting，才表明本轮历史已写完。
  await until(() => {
    if (!existsSync(events)) return undefined;
    return load(dir, "status")?.phase === "waiting" ? true : undefined;
  }, "scheduled worker never finished checking observed windows");
  const history = load(dir, "history")!;
  const diagnostics = history.latest;
  assert.ok(diagnostics, "scheduled worker did not record a result");
  assert.equal(history.executions.length, 1);
  const samples = history.observation?.samples ?? [];
  assert.equal(samples.length, 3);
  assert.ok(samples.every((s) => s.id === "rate_limit.primary_window" && s.precisionMs === 1000));
  assert.ok(samples.every((s) => s.receivedAt !== undefined && s.receivedAt >= s.at));
  assert.equal(backgroundState(dir).observedAt, samples[2].at);
  assert.doesNotMatch(readFileSync(path.join(dir, "history.json"), "utf8"), /read-only-worker|not-used|header\./);
  if (mode === "authorized") {
    assert.equal(diagnostics.outcome, "confirmed");
    assert.equal(diagnostics.httpStatus, 200);
    assert.equal(diagnostics.stop, "stop");
    assert.equal(diagnostics.model, WARMUP_MODEL);
    assert.equal(diagnostics.tokens?.output, 5);
    assert.ok(history.executions[0].submittedAt);
    assert.equal(samples[2].resetAt, samples[0].resetAt);
    assert.equal(readFileSync(events, "utf8"), "GET\nGET\nGET\nPOST\nGET\nGET\nGET\n");
  } else if (changesAuth) {
    assert.equal(readFileSync(events, "utf8"), "GET\nGET\nGET\nSWITCH\n");
    assert.ok(history.executions[0].submittedAt, "the send intent was written before the switch");
    assert.equal(diagnostics.outcome, "skipped");
    assert.match(diagnostics.reason, /发送前.*未发送/);
  } else {
    assert.match(diagnostics.reason, mode === "observe" ? /仅允许只读/ : /Credits 非零/);
    assert.equal(history.executions[0].submittedAt, undefined);
    assert.ok(samples.every((s) => s.resetAfter === 18_000));
    assert.ok(samples[2].resetAt! > samples[0].resetAt!);
    assert.equal(readFileSync(events, "utf8"), "GET\nGET\nGET\n");
  }
  stopBackground(dir);
  assert.equal(await childExit, 0);
});
