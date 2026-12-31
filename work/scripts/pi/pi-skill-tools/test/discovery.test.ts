import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import type { Component } from "@earendil-works/pi-tui";
import { globalPreferences, projectPreferences } from "../src/preferences.ts";
import { packageRoot, setupHost, write } from "./host.ts";

const enter = "\r";
const esc = "\x1b";
const tab = "\t";

test("Pi: discovery, update consent and management outside the conversation", async t => {
  const { sdk, ai, agentDir, cwd, respond } = await setupHost(t);
  const config = join(agentDir, "config", "skill-visibility.json");
  const tui = await import(pathToFileURL(join(sdk.getPackageDir(), "../pi-tui/dist/index.js")).href);
  const themes = await import(pathToFileURL(join(sdk.getPackageDir(), "dist/modes/interactive/theme/theme.js")).href);
  const theme = themes.getThemeByName("dark");
  const runtime = await sdk.ModelRuntime.create({ allowModelNetwork: false, refreshOnCreate: false });
  const notifications: { message: string; type: string }[] = [];
  const warnings = () => notifications.filter(item => item.type === "warning").map(item => item.message);
  const errors: unknown[] = [];
  let interact: ((screen: Component) => void) | undefined;
  let dialogs = 0;
  let inputHooks = 0;
  const blocked: string[] = [];
  const block = (kind: string) => () => { blocked.push(kind); };
  let requests = 0;
  let prompt = "";
  let messages = "";
  function skill(name: string, manual: boolean, description = "Fixture") {
    const root = name === "private" || name.startsWith("project-") ? join(cwd, ".agents") : agentDir;
    const file = join(root, "skills", name, "SKILL.md");
    write(file, `---\nname: ${name}\ndescription: ${description}\ndisable-model-invocation: ${manual}\n---\nBody of ${name}`);
  }
  skill("correct", false);
  skill("private", true);
  skill("quiet", false);
  skill("standard", false);

  async function start(entries: string[]) {
    const settingsManager = sdk.SettingsManager.create(cwd, agentDir, { projectTrusted: true });
    const loader = new sdk.DefaultResourceLoader({
      cwd, agentDir, settingsManager, noContextFiles: true, noExtensions: true,
      additionalExtensionPaths: entries.map(name => join(packageRoot, "extensions", `${name}.ts`)),
    });
    await loader.reload();
    assert.deepEqual(loader.getExtensions().errors, []);
    const sessionManager = sdk.SessionManager.inMemory(cwd);
    const { session } = await sdk.createAgentSession({
      cwd, agentDir, settingsManager, sessionManager, resourceLoader: loader, modelRuntime: runtime,
      model: runtime.getModel("openai", "gpt-4o"),
    });
    session.agent.streamFunction = (model: Parameters<typeof respond>[0], context: { messages: unknown[] }) => {
      requests++;
      prompt = ai.getCurrentSystemPrompt(context.messages);
      messages = JSON.stringify(context.messages);
      assert.doesNotMatch(messages, /upstream policy changed|Accept All\?|Restore On Demand|skill-manager [yn] |applied!/);
      return respond(model);
    };
    await session.bindExtensions({
      mode: "tui", onError: (error: unknown) => errors.push(error),
      uiContext: {
        theme,
        notify(message: string, type: string) { notifications.push({ message, type }); },
        onTerminalInput() { inputHooks++; },
        select: block("select"),
        confirm: block("confirm"),
        input: block("input"),
        editor: block("editor"),
        async custom(factory: (...args: unknown[]) => Component, options?: { blocked?: object }) {
          dialogs++;
          assert.equal(options?.blocked, undefined);
          assert.ok(interact, "no unsolicited UI");
          let result: boolean | undefined;
          const terminal = { terminal: { rows: 24 }, requestRender() {} };
          const screen = factory(terminal, theme, tui.getKeybindings(), (value: boolean) => { result = value; });
          interact(screen);
          if (result === undefined) screen.handleInput!(esc);
          assert.notEqual(result, undefined);
          return result;
        },
      },
    });
    return session;
  }

  // 刻意让 Visibility 先运行。Retrieval 不应因前面的过滤丢失已加载的标记。
  let session = await start(["visibility", "feedback", "retrieval", "management"]);
  t.after(() => session.dispose());
  async function manage(...keys: string[]) {
    const frames: string[] = [];
    interact = screen => {
      for (const key of ["", ...keys]) {
        if (key) screen.handleInput!(key);
        const raw = screen.render(120).join("\n");
        const frame = stripVTControlCharacters(raw);
        const applied = frame.match(/(?:On Demand|Manual Only|Upstream defaults) applied!/);
        if (applied) assert.ok(raw.includes(theme.fg("success", applied[0])));
        frames.push(frame);
        assert.ok(screen.render(35).every(line => tui.visibleWidth(line) <= 35));
      }
    };
    await command("/skill-manager");
    interact = undefined;
    assert.equal(frames.length, keys.length + 1);
    return frames;
  }
  async function command(text: string) {
    const before = session.sessionManager.getEntries().slice();
    const count = requests;
    await session.prompt(text);
    assert.deepEqual(session.sessionManager.getEntries(), before);
    assert.equal(requests, count);
    assert.deepEqual(errors, []);
  }
  async function candidates() {
    const result = await session.getToolDefinition("skill_select").execute("browse", {});
    return result.details.candidates;
  }
  async function visible(text: string, names: string[]) {
    await session.prompt(text);
    assert.deepEqual([...prompt.matchAll(/<name>([^<]+)<\/name>/g)].map(match => match[1]).sort(), names);
    assert.deepEqual(errors, []);
  }

  await t.test("three regions, preview, review, legal choices and explicit invocation", async () => {
    await visible("Before", ["correct", "quiet", "standard"]);
    assert.deepEqual(await candidates(), ["correct", "quiet", "standard"]);
    const frames = await manage("a", "2", tab, "1", enter, "\x1b[D", "3", "s", enter, "a");
    assert.match(frames[0], /Resident \(3\).*On Demand \(0\).*Manual Only \(1\)/);
    assert.match(frames[2], /› correct \[Global\]/);
    assert.match(frames[3], /› private \[Project\]/);
    assert.doesNotMatch(frames[3], /Upstream:|Preference:|1 Resident/);
    assert.match(frames[4], /cannot be Resident/);
    assert.match(frames[5], /› private \[Project\]/);
    assert.match(frames[7], /S Review & save \(3\)/);
    assert.match(frames[8], /Pending\s+Manual Only\s+\[Global\] quiet/);
    assert.match(frames[8], /Pending\s+On Demand\s+\[Project\] private/);
    assert.match(frames[10], /Auto-save: ON.*All changes saved/);
    assert.deepEqual(await candidates(), ["correct", "private", "standard"]);
    for (const name of ["correct", "private", "quiet", "standard"]) {
      await visible(`/skill:${name} demo`, ["standard"]);
      assert.ok(messages.includes(`Body of ${name}`));
    }
    assert.deepEqual(warnings(), []);
  });

  await t.test("changed description, Manual Only preference and more permissive upstream need no consent", async () => {
    skill("correct", false, "Revised");
    skill("quiet", true);
    skill("private", false);
    await session.reload();
    await visible("Updated", ["standard"]);
    assert.deepEqual(await candidates(), ["correct", "private", "standard"]);
    assert.deepEqual(warnings(), []);
    skill("quiet", false);
    skill("private", true);
    await session.reload();
    // 磁盘尚未 reload 的变动不能改变已加载的处理结果。
    skill("quiet", true);
    skill("correct", true);
    await visible("Still loaded", ["standard"]);
    assert.deepEqual(await candidates(), ["correct", "private", "standard"]);
  });

  await t.test("ignore safely, deduplicate across reload and new session, rearm after upstream returns", async () => {
    const before = dialogs;
    await session.reload();
    assert.equal(warnings().length, 1);
    assert.equal(warnings()[0], "correct is now Manual Only because its upstream policy changed. Review in /skill-manager.");
    assert.equal(inputHooks, 0);
    assert.deepEqual(blocked, []);
    for (const text of ["y", "n"]) {
      const previous = requests;
      await visible(text, ["standard"]);
      assert.equal(requests, previous + 1);
      assert.equal(session.messages.at(-2).content[0].text, text);
    }
    assert.deepEqual(await candidates(), ["private", "standard"]);
    const pending = readFileSync(config, "utf8");
    assert.ok(JSON.parse(pending).discovery.correct.notice);
    skill("correct", true, "Unrelated changes");
    await session.reload();
    session.dispose();
    session = await start(["management", "retrieval", "visibility", "feedback"]);
    assert.equal(dialogs, before);
    assert.equal(warnings().length, 1);
    assert.equal(readFileSync(config, "utf8"), pending);
    const [ignored, , draft, review] = await manage("a", "N", "c", esc, esc, "d");
    assert.match(review, /Pending\s+Default\s+\[Global\] correct/);
    assert.match(draft, /Review & save \(1\)/);
    assert.doesNotMatch(draft, /applied!|All changes saved/);
    assert.match((await manage("a"))[1], /Auto-save: ON/);
    assert.match(ignored, /\* › correct \[Global\]/);
    assert.match(ignored, /Accept All\? \[B\].*On Demand → Manual Only \(1\)\n› correct \[Global\]/);
    assert.doesNotMatch(ignored, /Upstream:|Preference:|! Restore/);
    assert.doesNotMatch(draft, /Accept All\?/);
    assert.equal(readFileSync(config, "utf8"), pending);
    skill("correct", false);
    await session.reload();
    await visible("Back", ["standard"]);
    assert.deepEqual(await candidates(), ["correct", "private", "standard"]);
    assert.doesNotMatch((await manage())[0], /Accept All\?|\*/);
    skill("correct", true);
    await session.reload();
    assert.equal(warnings().length, 2);
  });

  await t.test("old command arguments cannot resolve a pending conflict", async () => {
    const pending = readFileSync(config, "utf8");
    for (const answer of ["y", "n"]) {
      await command(`/skill-manager ${answer} correct`);
      assert.equal(readFileSync(config, "utf8"), pending);
      assert.deepEqual(await candidates(), ["private", "standard"]);
      assert.match((await manage())[0], /Accept All\? \[B\].*\(1\)\n› correct \[Global\]/);
    }
  });

  await t.test("only successful saves acknowledge Y; grant survives restart and never promotes to Resident", async () => {
    const lock = `${config}.lock`;
    mkdirSync(lock);
    const [, failed] = await manage("Y");
    assert.match(failed, /Save failed: .*busy/);
    assert.match(failed, /Accept All\?/);
    assert.doesNotMatch(failed, /applied!|All changes saved/);
    assert.deepEqual(await candidates(), ["private", "standard"]);
    rmdirSync(lock);
    const [, saved] = await manage("Y");
    assert.match(saved, /On Demand applied!/);
    await session.reload();
    assert.equal(warnings().length, 2);
    assert.deepEqual(await candidates(), ["correct", "private", "standard"]);
    await visible("Allowed", ["standard"]);
    skill("correct", false);
    await session.reload();
    await visible("Relaxed", ["standard"]);
    assert.equal(warnings().length, 2);
  });

  await t.test("reset, n and delayed manager decisions follow future defaults", async () => {
    const reset = await manage(tab, "\x1b[B", "d");
    assert.match(reset[3], /\* › correct \[Global\]\s+│/);
    assert.ok(!globalPreferences(agentDir).entries.has("correct"));
    await visible("Reset", ["correct", "standard"]);
    await manage("2");
    skill("correct", true);
    await session.reload();
    assert.equal(warnings().length, 3);
    const [, accepted] = await manage(enter);
    assert.match(accepted, /Manual Only applied!/);
    assert.ok(!globalPreferences(agentDir).entries.has("correct"));
    await session.reload();
    assert.deepEqual(await candidates(), ["private", "standard"]);
    assert.doesNotMatch((await manage())[0], /Accept All\?|\*/);
    skill("correct", false);
    await session.reload();
    await visible("Following", ["correct", "standard"]);
    await manage("2");
    skill("correct", true);
    await session.reload();
    await session.reload();
    assert.equal(warnings().length, 4);
    const [, restored] = await manage("Y");
    assert.match(restored, /On Demand applied!/);
    assert.match(restored, /All changes saved/);
    assert.doesNotMatch(restored, /Accept All\?|\*/);
    assert.deepEqual(await candidates(), ["correct", "private", "standard"]);
  });

  await t.test("manager accepts n without a name, then follows upstream again", async () => {
    skill("correct", false);
    await session.reload();
    await manage(tab, "\x1b[B", "2");
    skill("correct", true);
    await session.reload();
    const [selected, applied] = await manage("n");
    assert.match(selected, /\* › correct \[Global\]/);
    assert.match(applied, /Manual Only applied!/);
    assert.doesNotMatch(applied, /Accept All\?/);
    assert.match(applied, /\* › correct \[Global\]/);
    assert.deepEqual(await candidates(), ["private", "standard"]);
    skill("correct", false);
    await session.reload();
    await visible("Following after n", ["correct", "standard"]);
    skill("correct", true);
    await session.reload();
    const [, current, unchanged] = await manage("\x1b[D", "y", "2");
    assert.match(current, /› correct \[Global\]/);
    assert.equal(unchanged, current, "Y must not grant retrieval without a pending conflict");
    assert.deepEqual(await candidates(), ["correct", "private", "standard"]);
  });

  await t.test("Retrieval alone consumes project grants and global restrictions; Visibility alone filters only the prompt", async () => {
    skill("quiet", false);
    session.dispose();
    session = await start(["retrieval"]);
    await visible("Just retrieval", ["quiet", "standard"]);
    assert.deepEqual(await candidates(), ["correct", "private", "standard"]);
    session.dispose();
    session = await start(["visibility"]);
    assert.equal(session.getToolDefinition("skill_select"), undefined);
    await visible("Just visibility", ["standard"]);
  });

  await t.test("management, filtering and retrieval are independent across load orders and reloads", async () => {
    skill("pending", true);
    globalPreferences(agentDir).save([{
      name: "pending", expected: undefined, preference: { baseline: "resident", state: "on-demand" },
    }]);
    const pending = readFileSync(config, "utf8");
    const before = warnings().length;
    for (const entries of [
      ["visibility"], ["retrieval"], ["visibility", "retrieval"], ["retrieval", "visibility"],
      ["management"], ["management", "retrieval"], ["visibility", "management"],
      ["management", "retrieval", "visibility", "feedback"], ["feedback", "visibility", "retrieval", "management"],
    ]) {
      session.dispose();
      session = await start(entries);
      const manages = entries.includes("management");
      const filters = entries.includes("visibility");
      const searches = entries.includes("retrieval");
      await session.reload();
      const commands = session.extensionRunner.getRegisteredCommands();
      assert.equal(commands.filter(({ name }: { name: string }) => name === "skill-manager").length, manages ? 1 : 0);
      assert.equal(session.extensionRunner.getFlags().has("skill-manager"), manages);
      assert.equal(warnings().length, before + Number(manages));
      if (manages) assert.match((await manage())[0], /Accept All\? \[B\].*\(1\)\n› pending \[Global\]/);
      else assert.equal(readFileSync(config, "utf8"), pending);
      await visible(`Enabled: ${entries.join(", ")}`, filters ? ["standard"] : ["quiet", "standard"]);
      if (searches) assert.deepEqual(await candidates(), ["correct", "private", "standard"]);
      else assert.equal(session.getToolDefinition("skill_select"), undefined);
    }
    session.dispose();
    session = await start(["management"]);
    const [, saved] = await manage("N");
    assert.match(saved, /Manual Only applied!/);
    assert.ok(!globalPreferences(agentDir).entries.has("pending"));
    assert.equal(warnings().length, before + 1);
  });

  await t.test("the list and Accept All exclude individual decisions even before saving", async () => {
    const names = ["delta", "echo", "foxtrot", "golf"];
    const project = "project-update";
    const onDemand = (name: string) => ({
      name, expected: undefined, preference: { baseline: "resident", state: "on-demand" } as const,
    });
    for (const name of [project, ...names]) skill(name, true);
    globalPreferences(agentDir).save(names.map(onDemand));
    projectPreferences(agentDir, cwd).save([onDemand(project)]);
    const previous = warnings().length;
    session.dispose();
    session = await start(["visibility", "feedback", "retrieval", "management"]);
    await session.reload();
    assert.equal(warnings().length, previous + 5);
    const before = readFileSync(config, "utf8");
    const projectBefore = projectPreferences(agentDir, cwd).entries;
    const frames = await manage("a", "Y", enter, "B", "c", esc, esc, "d");
    assert.match(frames[0], /Accept All\? \[B\].*\(1-4\/5\)\n› project-update \[Project\]/);
    assert.match(frames[2], /Accept All\? \[B\].*\(4\)\n› delta \[Global\]/);
    assert.doesNotMatch(frames[2].split("Accept All?")[1], /project-update/);
    assert.match(frames[3], /Accept All\? \[B\].*\(3\)\n› echo \[Global\]/);
    assert.doesNotMatch(frames[3].split("Accept All?")[1], /project-update|delta/);
    assert.doesNotMatch(frames[4], /Accept All\?|applied!|All changes saved/);
    assert.match(frames[4], /Review & save \(5\)/);
    assert.match(frames[5], /Pending\s+On Demand\s+\[Project\] project-update/);
    for (const name of names) assert.ok(frames[5].includes(`[Global] ${name}`));
    assert.equal(readFileSync(config, "utf8"), before);
    assert.deepEqual(projectPreferences(agentDir, cwd).entries, projectBefore);

    const lock = `${config}.lock`;
    mkdirSync(lock);
    const [, , partial] = await manage("a", "b");
    rmdirSync(lock);
    assert.match(partial, /Save failed: .*busy/);
    assert.doesNotMatch(partial, /applied!|All changes saved/);
    assert.match(partial, /Accept All\? \[B\].*\(4\)\n› delta \[Global\]/);
    assert.ok(!projectPreferences(agentDir, cwd).entries.has(project));
    assert.equal(readFileSync(config, "utf8"), before);
    const [, restored, accepted, repeated] = await manage("y", "b", "B");
    assert.match(restored, /On Demand applied!/);
    assert.doesNotMatch(restored.split("Accept All?")[1], /delta/);
    assert.match(accepted, /Upstream defaults applied!/);
    assert.doesNotMatch(accepted, /Accept All\?/);
    assert.doesNotMatch(repeated, /applied!|Accept All\?/);
    await session.reload();
    assert.equal(warnings().length, previous + 5);
    assert.deepEqual(await candidates(), ["correct", "delta", "private", "standard"]);
    const saved = globalPreferences(agentDir).entries;
    assert.deepEqual(saved.get("delta"), { baseline: "manual", state: "on-demand" });
    for (const name of names.slice(1)) assert.ok(!saved.has(name));
    assert.doesNotMatch((await manage())[0], /Accept All\?|\*/);
    assert.equal(inputHooks, 0);
    assert.deepEqual(blocked, []);
  });
});
