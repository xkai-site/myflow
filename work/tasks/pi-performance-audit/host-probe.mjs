// 在同一个 Pi 会话中验证五个插件，并测量完整的 /video status 命令（不含启动）。
// 用临时 HOME 和空环境运行，PI_SDK 指向锁定宿主的 dist/index.js。
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const plugins = resolve(process.argv[2]);
const load = file => import(pathToFileURL(join(plugins, file)));
await load("pi-notification/test/fixtures/isolate-keyring.cjs");
const { TaskStore, backgroundDir, publishEndpoint } = await load("pi-video-generation/src/background/state.ts");
const { PROTOCOL, newTaskId } = await load("pi-video-generation/src/background/protocol.ts");
const cwd = await mkdtemp(join(await realpath(tmpdir()), "pi-five-"));
const agentDir = join(cwd, "agent");
process.env.PI_CODING_AGENT_DIR = agentDir;
const instance = "01234567-89ab-cdef-0123-456789abcdef";
const server = createServer((req, res) => {
  assert.equal(req.url, "/ready");
  res.end(JSON.stringify({ instance, protocol: PROTOCOL }));
});
const errors = [];
let runtime;

async function exercise(session) {
  let notice;
  await session.bindExtensions({
    mode: "print",
    uiContext: { notify(message) { notice = message; }, setWidget() {} },
    onError: error => errors.push(error),
  });
  async function command(text, expected) {
    notice = undefined;
    const start = performance.now();
    await session.prompt(text);
    const elapsed = performance.now() - start;
    assert.match(notice, expected, text);
    return elapsed;
  }
  await command("/notify", /pi-notification:/);
  await command("/image tasks", /没有图片任务/);
  await command("/usage-openai", /未找到 Pi 的 openai-codex 订阅登录/);
  const event = { type: "tool_result", toolName: "edit", toolCallId: "fixture", input: {}, isError: true,
    content: [{ type: "text", text: "Found 2 occurrences of the text" }] };
  const enhanced = await session.extensionRunner.emitToolResult(event);
  assert.match(enhanced.content.at(-1).text, /^Edit recovery:/);
  assert.equal(await session.extensionRunner.emitToolResult({ ...event, ...enhanced }), undefined);

  const dir = backgroundDir(agentDir);
  const store = new TaskStore(dir);
  await store.initialize();
  const now = Date.now();
  const target = { id: newTaskId(), cwd, instance, phase: "failed", intent: "a".repeat(64), task: "t2v",
    providerId: "fixture", modelId: "fixture", createdAt: now, updatedAt: now, parameters: {} };
  await store.write(target);
  for (let i = 1; i < 512; i++) {
    await store.write({ ...target, id: newTaskId(), cwd: i % 2 ? agentDir : cwd, createdAt: now - i });
  }
  for (const live of [false, true]) {
    if (live) {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      await publishEndpoint(dir, { instance, protocol: PROTOCOL, port: server.address().port, token: "a".repeat(64) });
      await store.write({ ...target, phase: "running", remoteId: "fixture-remote" });
    }
    const expected = new RegExp(`^${target.id} · fixture · ${live ? "running" : "failed"}`);
    const times = [];
    for (let i = 0; i < 22; i++) {
      const ms = await command(`/video status ${target.id}`, expected);
      if (i >= 2) times.push(ms);
    }
    times.sort((a, b) => a - b);
    console.log(JSON.stringify({ live, size: 512, medianMs: (times[9] + times[10]) / 2, p95Ms: times[18] }));
  }
}

try {
  await mkdir(agentDir);
  const sdk = await import(pathToFileURL(process.env.PI_SDK));
  const names = ["edit-fallback", "image-generation", "notification", "usage-openai", "video-generation"];
  const settingsManager = sdk.SettingsManager.inMemory({}, { projectTrusted: false });
  const resourceLoader = new sdk.DefaultResourceLoader({
    cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noThemes: true,
    noPromptTemplates: true, noContextFiles: true,
    additionalExtensionPaths: names.map(name => join(plugins, `pi-${name}`, "extensions/index.ts")),
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  assert.equal(resourceLoader.getExtensions().extensions.length, names.length);
  const modelRuntime = await sdk.ModelRuntime.create({
    authPath: join(agentDir, "auth.json"), modelsPath: null, modelsStorePath: join(agentDir, "models-store.json"),
    allowModelNetwork: false, refreshOnCreate: false,
  });
  const services = { cwd, agentDir, resourceLoader, settingsManager, modelRuntime };
  const { session } = await sdk.createAgentSession({ ...services, sessionManager: sdk.SessionManager.inMemory(cwd) });
  runtime = new sdk.AgentSessionRuntime(session, services, () => assert.fail("unexpected session change"));
  await exercise(session);
} finally {
  if (server.listening) server.close();
  await runtime?.dispose();
  await rm(cwd, { recursive: true, force: true });
}
assert.deepEqual(errors, []);
