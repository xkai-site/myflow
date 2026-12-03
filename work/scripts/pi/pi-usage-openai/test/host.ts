import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { codexToken } from "./fixtures.ts";

const sourceUrl = "https://example.invalid/myflow/pi-usage-openai";
const usageUrl = "https://chatgpt.com/backend-api/wham/usage";
const oauthUrl = "https://auth.openai.com/oauth/token";
const responsesUrl = "https://chatgpt.com/backend-api/codex/responses";

function installGitPackage(root: string, agentDir: string, cwd: string, sdkEntry: string) {
  const repo = path.join(root, "source");
  mkdirSync(repo);
  const plugin = fileURLToPath(new URL("../", import.meta.url));
  cpSync(path.join(plugin, "extensions"), path.join(repo, "extensions"), { recursive: true });
  const manifest = path.join(repo, "package.json");
  const currentManifest = readFileSync(path.join(plugin, "package.json"), "utf8");
  writeFileSync(manifest, JSON.stringify({ ...JSON.parse(currentManifest), version: "0.0.0" }));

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
    npm_config_cache: path.join(root, "npm-cache"),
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

  writeFileSync(manifest, currentManifest);
  commit("Current test package");
  runPi("update");
  const newHead = git(["rev-parse", "HEAD"], installed);
  assert.notEqual(newHead, oldHead);
  assert.equal(newHead, git(["rev-parse", "HEAD"]));
  return installed;
}

test("Pi 1.8.0 loads the Git package and owns Codex credential resolution and rotation", async (t) => {
  const sdk = process.env.PI_SDK;
  assert.ok(sdk, "Set PI_SDK to the installed Pi 1.8.0 dist/index.js");
  const sdkEntry = realpathSync(sdk);
  const root = mkdtempSync(path.join(realpathSync.native(tmpdir()), "pi-usage-openai-host-"));
  let disposeHost: (() => Promise<void>) | undefined;
  t.after(async () => {
    try {
      await disposeHost?.();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  const cwd = path.join(root, "workspace");
  const agentDir = path.join(root, "profile");
  mkdirSync(cwd);
  const installed = installGitPackage(root, agentDir, cwd, sdkEntry);

  // 仅使用临时 Profile 和合成凭据。测试进程不联系模型或 OpenAI 服务。
  process.env.PI_OFFLINE = "1";
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.CODEX_HOME = path.join(root, "no-codex-cli");

  const account = "fixture-account";
  const oldToken = codexToken(account);
  const newToken = codexToken("rotated-account");
  const authPath = path.join(agentDir, "auth.json");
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

  const sdkUrl = pathToFileURL(sdkEntry).href;
  const {
    VERSION, createAgentSession, SessionManager, ModelRuntime, readStoredCredential,
  } = await import(sdkUrl) as typeof import("@earendil-works/pi-coding-agent");
  assert.equal(VERSION, "1.8.0");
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

  const notices: { message: string; level: string | undefined }[] = [];
  const extensionErrors: unknown[] = [];
  const ui: Pick<ExtensionUIContext, "setWidget" | "notify"> = {
    setWidget() {},
    notify(message, level) { notices.push({ message, level }); },
  };
  await session.bindExtensions({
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
  } finally {
    await standalone.settleCredentialWrites();
  }
  const settled = readStoredCredential("openai-codex", authPath);
  assert.equal(settled?.type, "oauth");
  assert.deepEqual([settled.access, settled.refresh], [newToken, "rotated-refresh"]);
});
