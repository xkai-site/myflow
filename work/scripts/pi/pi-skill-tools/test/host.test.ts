import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const sdkPath = process.env.PI_SDK;
const packageRoot = fileURLToPath(new URL("../", import.meta.url));

function write(file: string, text: string) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function addSkill(root: string, name: string, description = `Fixture ${name}`, extra = "") {
  const file = join(root, "skills", name, "SKILL.md");
  write(file, `---\nname: ${name}\ndescription: ${description}\n${extra}---\nBody of ${name}\n`);
  return file;
}

function listedSkills(prompt: string) {
  return [...prompt.matchAll(/<name>([^<]+)<\/name>/g)].map(match => match[1]).sort();
}

// 这些场景依次修改同一个 Profile 和 Session；只与其他文件并行，不并发执行 reload 或 prompt。
test("Pi: registered skills, prompt visibility and native invocation", {
  skip: sdkPath ? false : "set PI_SDK to Pi's dist/index.js",
}, async t => {
  const home = mkdtempSync(join(tmpdir(), "pi-skill-tools-"));
  const agentDir = join(home, ".pi", "agent");
  const cwd = join(home, "project");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1",
    OPENAI_API_KEY: "offline-fixture",
  });
  t.mock.method(globalThis, "fetch", async () => { throw new Error("Network disabled"); });
  const aiPath = resolve(dirname(sdkPath!), "../../pi-ai/dist/compat.js");
  const [sdk, ai] = await Promise.all([
    import(pathToFileURL(sdkPath!).href),
    import(pathToFileURL(aiPath).href),
  ]);
  assert.equal(sdk.getAgentDir(), agentDir);

  // 仅改 HOME 不能阻止 Pi 向上查找真实用户目录下的 .agents/skills。
  mkdirSync(join(cwd, ".git"), { recursive: true });
  const fixture = join(home, "package");
  const config = join(agentDir, "config", "skill-visibility.json");
  write(join(fixture, "package.json"), JSON.stringify({ name: "fixture", pi: { skills: ["skills"] } }));
  const settings = join(agentDir, "settings.json");
  write(settings, JSON.stringify({ packages: [packageRoot, fixture] }));
  write(join(agentDir, "prompts", "not-a-skill.md"), "Fixture prompt");
  const description = "Fixture package " + "detail ".repeat(35) + "end-of-description";
  const hidden = addSkill(fixture, "package-demo", description);
  addSkill(agentDir, "default-demo");
  addSkill(agentDir, "local-demo");
  addSkill(agentDir, "native-hidden", "Fixture native", "disable-model-invocation: true\n");
  addSkill(join(cwd, ".agents"), "project-demo");
  const temporary = addSkill(join(home, "cli"), "temporary-demo");
  write(config, JSON.stringify({ denylist: ["local-demo", "package-demo", "project-demo", "temporary-demo"] }));

  const settingsManager = sdk.SettingsManager.create(cwd, agentDir, { projectTrusted: true });
  const loader = new sdk.DefaultResourceLoader({
    cwd, agentDir, settingsManager, additionalSkillPaths: [temporary], noContextFiles: true,
  });
  const [modelRuntime] = await Promise.all([
    sdk.ModelRuntime.create({ allowModelNetwork: false, refreshOnCreate: false }),
    loader.reload(),
  ]);
  assert.deepEqual(loader.getExtensions().errors, []);
  const catalog = ["default-demo", "local-demo", "native-hidden", "package-demo", "project-demo", "temporary-demo"];
  assert.deepEqual(loader.getSkills().skills.map((skill: { name: string }) => skill.name).sort(), catalog);
  assert.ok(loader.getPrompts().prompts.some((prompt: { name: string }) => prompt.name === "not-a-skill"));

  const sessionManager = sdk.SessionManager.inMemory(cwd);
  const { session } = await sdk.createAgentSession({
    cwd, agentDir, settingsManager, sessionManager, modelRuntime, resourceLoader: loader,
    model: modelRuntime.getModel("openai", "gpt-4o"),
  });
  const errors: unknown[] = [];
  await session.bindExtensions({ onError: (error: unknown) => errors.push(error) });
  t.after(() => session.dispose());

  async function search(args: { query?: string; limit?: number }) {
    const tool = session.getToolDefinition("skill_select");
    const params = ai.validateToolArguments(tool, { name: tool.name, arguments: args });
    const result = await tool.execute("check", params);
    const text: string = result.content[0].text;
    const names = [...text.matchAll(/^([\w-]+) — /gm)].map(match => match[1]);
    assert.equal(result.details.total, catalog.length);
    assert.equal(result.details.matched, names.length);
    return { text, names };
  }

  await t.test("before the first prompt, browse only registered skills and honor query and limit", async () => {
    assert.deepEqual((await search({})).names, catalog.slice(0, 5));
    assert.deepEqual((await search({ limit: 20 })).names, catalog);
    assert.deepEqual((await search({ query: "fixture", limit: 1 })).names, ["default-demo"]);
    for (const name of catalog) {
      assert.deepEqual((await search({ query: name })).names, [name]);
    }
    const missing = await search({ query: "quasar" });
    assert.deepEqual(missing.names, []);
    assert.match(missing.text, /no match/i);
  });

  await t.test("declare an integer limit and enforce both bounds through Pi", () => {
    const tool = session.getToolDefinition("skill_select");
    // Pi 可在校验前转换参数；这里只约束工具声明和有效区间，不规定宿主的转换规则。
    assert.equal(tool.parameters.properties.limit.type, "integer");
    for (const limit of [0, 21]) {
      assert.throws(() => ai.validateToolArguments(tool, { name: tool.name, arguments: { limit } }), /limit/i);
    }
  });

  await t.test("return the original path and a description excerpt, never the skill body", async () => {
    const { text } = await search({ query: "package-demo" });
    assert.ok(text.includes(hidden));
    assert.ok(text.includes(description.slice(0, 199)));
    assert.ok(!text.includes(description.slice(0, 201)));
    assert.doesNotMatch(text, /end-of-description|Body of/);
  });

  let prompt = "";
  let messages = "";
  session.agent.streamFunction = (model: { api: string; provider: string; id: string }, context: { messages: unknown[] }) => {
    prompt = ai.getCurrentSystemPrompt(context.messages);
    messages = JSON.stringify(context.messages);
    const stream = ai.createAssistantMessageEventStream();
    const message = {
      role: "assistant", content: [{ type: "text", text: "OK" }], stopReason: "stop",
      api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    stream.push({ type: "done", reason: "stop", message });
    stream.end();
    return stream;
  };

  await t.test("filter user skills in both the model prompt and the stored system message", async () => {
    await session.prompt("Hello");
    const visible = ["default-demo", "project-demo", "temporary-demo"];
    assert.deepEqual(listedSkills(prompt), visible);
    const saved = sessionManager.getBranch()
      .filter((entry: { type: string }) => entry.type === "message")
      .map((entry: { message: unknown }) => entry.message);
    assert.deepEqual(listedSkills(ai.getCurrentSystemPrompt(saved)), visible);
    for (const text of [prompt, JSON.stringify(saved)]) {
      assert.doesNotMatch(text, /package-demo|local-demo|native-hidden/);
    }
  });

  await t.test("native invocation expands a hidden skill without making it resident", async () => {
    await session.prompt("/skill:package-demo example");
    assert.match(messages, /Body of package-demo/);
    assert.doesNotMatch(prompt, /package-demo/);
  });

  await t.test("missing or empty policies leave the native visibility rules intact", async () => {
    for (const policy of [undefined, { denylist: [] }]) {
      if (policy) write(config, JSON.stringify(policy));
      else rmSync(config);
      await session.reload();
      assert.deepEqual(loader.getExtensions().errors, []);
      await session.prompt("No extra filtering");
      assert.deepEqual(listedSkills(prompt), ["default-demo", "local-demo", "package-demo", "project-demo", "temporary-demo"]);
    }
  });

  await t.test("invalid JSON or denylist fails only Visibility; Retrieval still works", async () => {
    for (const invalid of ["{", JSON.stringify({ denylist: [1] })]) {
      write(config, invalid);
      await session.reload();
      const loadErrors = loader.getExtensions().errors;
      assert.equal(loadErrors.length, 1);
      assert.match(loadErrors[0].error, /skill-visibility\.json/);
      assert.deepEqual((await search({ query: "native-hidden" })).names, ["native-hidden"]);
      await session.prompt("Invalid policy");
      assert.match(prompt, /<name>default-demo<\/name>/);
      assert.doesNotMatch(prompt, /native-hidden/);
    }
  });

  await t.test("reload refreshes additions, removals, descriptions and the denylist", async () => {
    const added = addSkill(fixture, "new-demo");
    rmSync(hidden);
    addSkill(agentDir, "local-demo", "Revised handbook");
    write(config, JSON.stringify({ denylist: ["default-demo"] }));
    await session.reload();
    assert.ok((await search({ query: "new-demo" })).text.includes(added));
    assert.doesNotMatch((await search({ limit: 20 })).text, /package-demo/);
    assert.deepEqual((await search({ query: "handbook" })).names, ["local-demo"]);
    await session.prompt("After reload");
    assert.deepEqual(listedSkills(prompt), ["local-demo", "new-demo", "project-demo", "temporary-demo"]);
    assert.deepEqual(errors, []);
  });

  await t.test("each extension also works as the only enabled entry", async () => {
    write(config, JSON.stringify({ denylist: ["default-demo"] }));
    for (const entry of ["visibility", "retrieval"]) {
      const plugin = { source: packageRoot, extensions: [`extensions/${entry}.ts`] };
      write(settings, JSON.stringify({ packages: [plugin, fixture] }));
      await session.reload();
      assert.deepEqual(loader.getExtensions().errors, []);
      await session.prompt(`Only ${entry}`);
      if (entry === "visibility") {
        assert.equal(session.getToolDefinition("skill_select"), undefined);
        assert.doesNotMatch(prompt, /default-demo/);
      } else {
        assert.match(prompt, /<name>default-demo<\/name>/);
        assert.deepEqual((await search({ query: "default-demo" })).names, ["default-demo"]);
      }
    }
  });
});
