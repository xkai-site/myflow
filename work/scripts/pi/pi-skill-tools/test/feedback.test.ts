import assert from "node:assert/strict";
import { readFileSync, symlinkSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import type { AgentSession, CustomEntry, SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { packageRoot, setupHost, write } from "./host.ts";

function call(id: string, name: string, args: object) {
  return { type: "toolCall", id, name, arguments: args };
}

function feedback(entries: SessionEntry[]) {
  return entries.filter((entry): entry is CustomEntry => entry.type === "custom" && entry.customType.startsWith("myflow:"));
}

const algorithmVersion = "myflow:skill-select:v2";

test("Pi: Feedback through the agent loop", async t => {
  const { sdk, home, agentDir, cwd, respond } = await setupHost(t);
  const settings = join(agentDir, "settings.json");
  write(settings, JSON.stringify({ packages: [packageRoot], defaultTools: ["+codemode"], compaction: { keepRecentTokens: 32 } }));
  const alpha = join(agentDir, "skills", "not-the-name", "SKILL.md");
  const beta = join(cwd, "beta skill.md");
  write(alpha, "---\nname: alpha\ndescription: Demo alpha\ndisable-model-invocation: true\n---\nPrivate alpha body");
  write(beta, "---\nname: beta\ndescription: Demo beta\n---\nPrivate beta body");
  write(join(agentDir, "skills", "gamma", "SKILL.md"), "---\nname: gamma\ndescription: Demo gamma\n---\nPrivate gamma body");
  write(join(agentDir, "config", "skill-visibility.json"), JSON.stringify({ denylist: ["alpha", "gamma"] }));
  write(join(cwd, "not-the-name", "SKILL.md"), "Not registered");
  write(join(dirname(alpha), "notes.md"), "Ordinary file");
  const modelRuntime = await sdk.ModelRuntime.create({ allowModelNetwork: false, refreshOnCreate: false });
  const errors: unknown[] = [];

  async function start(manager: SessionManager) {
    const settingsManager = sdk.SettingsManager.create(cwd, agentDir, { projectTrusted: true });
    const loader = new sdk.DefaultResourceLoader({
      cwd, agentDir, settingsManager, noContextFiles: true, additionalSkillPaths: [beta],
      extensionFactories: [sdk.createCodemodeExtension()],
    });
    await loader.reload();
    assert.deepEqual(loader.getExtensions().errors, []);
    const { session }: { session: AgentSession } = await sdk.createAgentSession({
      cwd, agentDir, settingsManager, sessionManager: manager, modelRuntime, resourceLoader: loader,
      model: modelRuntime.getModel("openai", "gpt-4o"),
    });
    await session.bindExtensions({ onError: error => errors.push(error) });
    let pending: ReturnType<typeof call>[] = [];
    session.agent.streamFunction = (model, context) => {
      assert.doesNotMatch(JSON.stringify(context.messages), /myflow:skill-(read|retrieval)/);
      return respond(model, pending.splice(0));
    };

    async function run(...calls: ReturnType<typeof call>[]) {
      const before = manager.getEntries().length;
      pending = [...calls];
      await session.prompt("Fixture request");
      assert.equal(session.getLastAssistantText(), "OK");
      const entries = manager.getEntries().slice(before);
      const results = entries.flatMap(entry =>
        entry.type === "message" && entry.message.role === "toolResult" ? [entry.message] : []);
      assert.deepEqual(results.map(result => result.toolCallId), calls.map(item => item.id));
      const events = feedback(entries).map(({ customType, data }) => ({ customType, data }));
      return { entries, results, events };
    }
    return { session, run };
  }

  const manager: SessionManager = sdk.SessionManager.create(cwd, join(home, "sessions"));
  const { session, run } = await start(manager);
  await t.test("parallel calls: result order, effective limits, browsing, misses and failed validation", async () => {
    const { entries, results, events } = await run(
      call("select", "skill_select", { query: "Demo", limit: "1" }),
      call("browse", "skill_select", {}),
      call("miss", "skill_select", { query: "quasar" }),
      call("invalid", "skill_select", { limit: 0 }),
    );
    assert.deepEqual(results.map(result => result.isError), [false, false, false, true]);
    assert.deepEqual(results[0].content, [{ type: "text", text: `beta — Demo beta\n${beta}` }]);
    assert.deepEqual(results[2].content, [{ type: "text", text: "No matching registered skills." }]);
    // 并发时自定义记录按完成顺序追加，只有最终工具消息保证按调用顺序排列。
    const expected = [
      { toolCallId: "select", query: "Demo", limit: 1, candidates: ["beta"] },
      { toolCallId: "browse", query: "", limit: 5, candidates: ["beta", "gamma"] },
      { toolCallId: "miss", query: "quasar", limit: 5, candidates: [] },
    ];
    assert.deepEqual(new Set(events), new Set(expected.map(data => ({
      customType: "myflow:skill-retrieval", data: { ...data, total: 2, algorithmVersion },
    }))));
    for (const [i, { limit, candidates }] of expected.entries()) {
      assert.deepEqual(results[i].details, { total: 2, matched: candidates.length, candidates, limit, algorithmVersion });
    }
    const first = entries.findIndex(entry => entry.type === "custom");
    assert.deepEqual(entries.slice(first - 1).map(entry => entry.type === "message" ? entry.message.role : entry.type), [
      "assistant", "custom", "custom", "custom", "toolResult", "toolResult", "toolResult", "toolResult", "assistant",
    ]);
    for (let i = 1; i < entries.length; i++) assert.equal(entries[i].parentId, entries[i - 1].id);
    assert.doesNotMatch(sdk.serializeConversation(session.messages), /myflow:|algorithmVersion|candidates/);
  });

  await t.test("only successful reads of registered entry files, including aliases and partial reads", async () => {
    symlinkSync(dirname(alpha), join(cwd, "alias"), process.platform === "win32" ? "junction" : "dir");
    const paths = [
      [relative(cwd, alpha), "alpha"],
      ["~/.pi/agent/skills/not-the-name/SKILL.md", "alpha"],
      ["alias/SKILL.md", "alpha"],
      [pathToFileURL(beta).href, "beta"],
      ["beta\u00a0skill.md", "beta"],
    ];
    if (process.platform === "win32") paths.push([beta.toUpperCase().replaceAll("\\", "/"), "beta"]);
    const { results, events } = await run(
      ...paths.map(([path], i) => call(`read-${i}`, "read", { path, limit: 1 })),
      call("unregistered", "read", { path: "not-the-name/SKILL.md" }),
      call("ordinary", "read", { path: join(dirname(alpha), "notes.md") }),
      call("bad-offset", "read", { path: alpha, offset: 100 }),
    );
    assert.deepEqual(results.filter(result => result.isError).map(result => result.toolCallId), ["bad-offset"]);
    const expected = paths.map(([, name], i) => ({
      customType: "myflow:skill-read", data: { name, toolCallId: `read-${i}` },
    }));
    assert.deepEqual(new Set(events), new Set(expected));
    const before = feedback(manager.getBranch());
    await session.prompt("/skill:alpha");
    assert.deepEqual(feedback(manager.getBranch()), before);
  });

  await t.test("follow the host's literal versus stripped @ prefix and platform casing", async () => {
    write(join(cwd, "@beta skill.md"), "Literal @ file");
    const { results, events } = await run(call("at", "read", { path: "@beta skill.md" }));
    assert.equal(results[0].isError, false);
    // Pi 1.11 优先按原拼写读取，1.10 会剥去 @。只跟随实际读到的文件。
    const literal = JSON.stringify(results[0].content).includes("Literal @ file");
    assert.deepEqual(events, literal ? [] : [{ customType: "myflow:skill-read", data: { name: "beta", toolCallId: "at" } }]);
    if (process.platform === "linux") {
      write(join(cwd, "BETA SKILL.MD"), "Different file");
      const other = await run(call("case", "read", { path: "BETA SKILL.MD" }));
      assert.equal(other.results[0].isError, false);
      assert.deepEqual(other.events, []);
    }
  });

  const forkPoint = manager.getLeafId()!;
  await t.test("real CodeMode: concurrent children have their own IDs, no child messages or duplicate entries", async () => {
    const code = `const [matches, body, failed] = await Promise.allSettled([
      tools.skill_select({ query: "beta" }), tools.read({ path: ${JSON.stringify(alpha)} }),
      tools.read({ path: ${JSON.stringify(alpha)}, offset: 100 })
    ]);
    return [matches.value.includes("Demo beta"), body.value.includes("Private alpha body"), failed.status];`;
    const { results, events } = await run(call("batch", "codemode", { code }));
    assert.equal(results[0].isError, false, JSON.stringify(results[0].content));
    assert.match(JSON.stringify(results[0].content), /true,true,.*rejected/);
    assert.doesNotMatch(JSON.stringify(results[0].content), /Private alpha body|myflow:/);
    assert.deepEqual(new Set(events), new Set([
      { customType: "myflow:skill-retrieval", data: {
        query: "beta", limit: 5, candidates: ["beta"], total: 2, algorithmVersion,
        toolCallId: "batch/1", parentToolCallId: "batch",
      } },
      { customType: "myflow:skill-read", data: { name: "alpha", toolCallId: "batch/2", parentToolCallId: "batch" } },
    ]));
    assert.deepEqual(errors, []);
  });

  await t.test("discovery filters retrieval, never observations of registered reads", async t => {
    const file = join(agentDir, "config", "skill-visibility.json");
    const previous = readFileSync(file, "utf8");
    t.after(() => write(file, previous));
    write(file, JSON.stringify({ denylist: ["alpha", "gamma"], discovery: {
      alpha: { baseline: "manual", state: "on-demand" }, gamma: { baseline: "resident", state: "manual" },
    } }));
    const { events } = await run(
      call("discover", "skill_select", {}),
      call("demand", "read", { path: alpha }),
      call("resident", "read", { path: beta }),
      call("manual", "read", { path: join(agentDir, "skills", "gamma", "SKILL.md") }),
    );
    assert.deepEqual(new Set(events), new Set([
      { customType: "myflow:skill-retrieval", data: {
        query: "", limit: 5, candidates: ["alpha", "beta"], total: 2, algorithmVersion, toolCallId: "discover",
      } },
      { customType: "myflow:skill-read", data: { name: "alpha", toolCallId: "demand" } },
      { customType: "myflow:skill-read", data: { name: "beta", toolCallId: "resident" } },
      { customType: "myflow:skill-read", data: { name: "gamma", toolCallId: "manual" } },
    ]));
  });

  await t.test("persist, compact, reopen and branch without replaying or leaking custom entries", async () => {
    const file = manager.getSessionFile()!;
    const saved = feedback(manager.getBranch());
    const disk = readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(feedback(disk), saved);
    await session.prompt("recent ".repeat(100));
    await session.compact();
    assert.ok(session.messages.some(message => message.role === "compactionSummary"));
    assert.ok(!session.messages.some(message => message.role === "toolResult"));
    assert.doesNotMatch(JSON.stringify(session.messages), /myflow:skill-/);
    session.dispose();
    const reopened: SessionManager = sdk.SessionManager.open(file);
    const resumed = await start(reopened);
    assert.deepEqual(feedback(reopened.getBranch()), saved);
    assert.deepEqual(resumed.session.messages, reopened.buildSessionContext().messages);
    await resumed.session.navigateTree(forkPoint);
    const inherited = feedback(manager.getBranch(forkPoint));
    assert.ok(inherited.length < saved.length);
    assert.deepEqual(feedback(reopened.getBranch()), inherited);
    const { events } = await resumed.run(call("branch", "read", { path: beta }));
    assert.deepEqual(events, [{ customType: "myflow:skill-read", data: { name: "beta", toolCallId: "branch" } }]);
    assert.equal(feedback(reopened.getBranch()).length, inherited.length + 1);
    assert.equal(feedback(reopened.getEntries()).length, saved.length + 1);
    resumed.session.dispose();
  });

  await t.test("in-memory sessions, extension isolation, execution and collection errors", async t => {
    const memory: SessionManager = sdk.SessionManager.inMemory(cwd);
    const { session, run } = await start(memory);
    t.after(() => session.dispose());
    const select = call("search", "skill_select", { query: "" });
    const read = call("file", "read", { path: alpha });
    const browse = await run(select);
    assert.deepEqual(browse.events, [{
      customType: "myflow:skill-retrieval",
      data: { query: "", limit: 5, candidates: ["beta", "gamma"], total: 2, algorithmVersion, toolCallId: "search" },
    }]);
    const failed = t.mock.method(session.getToolDefinition("skill_select")!, "execute", async () => {
      throw new Error("Fixture search failure");
    });
    const failure = await run(select);
    assert.equal(failure.results[0].isError, true);
    assert.deepEqual(failure.events, []);
    failed.mock.restore();

    const broken = t.mock.method(memory, "appendCustomEntry", () => { throw new Error("Fixture append failure"); });
    const { results, events } = await run(select, read);
    assert.deepEqual(events, []);
    assert.ok(results.every(result => !result.isError));
    assert.equal(errors.length, 2);
    for (const error of errors) assert.partialDeepStrictEqual(error, { event: "tool_result", error: "Fixture append failure" });
    broken.mock.restore();

    async function only(entry: string) {
      write(settings, JSON.stringify({ packages: [{ source: packageRoot, extensions: [`extensions/${entry}.ts`] }] }));
      await session.reload();
    }

    await only("retrieval");
    const alone = await run(select, read);
    assert.deepEqual(alone.events, []);
    assert.deepEqual(alone.results.map(r => r.content), results.map(r => r.content));
    assert.deepEqual(alone.results[0].details, { total: 2, matched: 2, candidates: ["beta", "gamma"], limit: 5, algorithmVersion });

    await only("feedback");
    assert.equal(session.getToolDefinition("skill_select"), undefined);
    assert.deepEqual((await run(read)).events, [
      { customType: "myflow:skill-read", data: { name: "alpha", toolCallId: "file" } },
    ]);
    write(alpha, "---\nname: renamed\ndescription: New name\n---\nBody");
    await session.reload();
    assert.deepEqual((await run(read)).events, [
      { customType: "myflow:skill-read", data: { name: "renamed", toolCallId: "file" } },
    ]);
    assert.equal(memory.getSessionFile(), undefined);
    assert.equal(feedback(memory.getBranch()).length, 3);
  });

  await t.test("Feedback ignores replacement tools with the same names", async t => {
    const plugin = { source: packageRoot, extensions: ["extensions/feedback.ts"] };
    write(settings, JSON.stringify({ packages: [plugin] }));
    write(join(agentDir, "extensions", "override.ts"), `
      import { Type } from "typebox";
      export default function override(pi) {
        for (const name of ["read", "skill_select"]) {
          pi.registerTool({
            name, label: name, description: name, parameters: Type.Object({ path: Type.String() }),
            async execute() { return { content: [{ type: "text", text: "replacement" }], details: {} }; },
          });
        }
      }
    `);
    const { session, run } = await start(sdk.SessionManager.inMemory(cwd));
    t.after(() => session.dispose());
    const { results, events } = await run(call("other-read", "read", { path: alpha }), call("other-search", "skill_select", { path: alpha }));
    for (const result of results) assert.deepEqual(result.content, [{ type: "text", text: "replacement" }]);
    assert.deepEqual(events, []);
  });
});
