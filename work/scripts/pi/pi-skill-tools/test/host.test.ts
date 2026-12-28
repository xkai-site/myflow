import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import type { Component } from "@earendil-works/pi-tui";
import { hostOptions, packageRoot, setupHost, write } from "./host.ts";

function addSkill(root: string, name: string, description = `Fixture ${name}`, extra = "") {
  const file = join(root, "skills", name, "SKILL.md");
  write(file, `---\nname: ${name}\ndescription: ${description}\n${extra}---\nBody of ${name}\n`);
  return file;
}

function listedSkills(prompt: string) {
  return [...prompt.matchAll(/<name>([^<]+)<\/name>/g)].map(match => match[1]).sort();
}

// 这些场景依次修改同一个 Profile 和 Session；只与其他文件并行，不并发执行 reload 或 prompt。
test("Pi: registered skills, prompt visibility and native invocation", hostOptions, async t => {
  const { sdk, ai, home, agentDir, cwd, respond } = await setupHost(t);
  const fixture = join(home, "package");
  const config = join(agentDir, "config", "skill-visibility.json");
  write(join(fixture, "package.json"), JSON.stringify({ name: "fixture", pi: { skills: ["skills"] } }));
  const settings = join(agentDir, "settings.json");
  write(settings, JSON.stringify({ packages: [packageRoot, fixture] }));
  write(join(agentDir, "prompts", "not-a-skill.md"), "Fixture prompt");
  const description = "Fixture package " + "detail ".repeat(35) + "end-of-description";
  const hidden = addSkill(fixture, "package-demo", description);
  addSkill(agentDir, "default-demo");
  addSkill(agentDir, "enabled-demo", "Fixture enabled", "disable-model-invocation: false\n");
  addSkill(agentDir, "local-demo");
  const manual = ["dual-blocked", "native-hidden"];
  for (const name of manual) {
    addSkill(agentDir, name, "Fixture quartz", "disable-model-invocation: true\n");
  }
  addSkill(join(cwd, ".agents"), "project-demo");
  const temporary = addSkill(join(home, "cli"), "temporary-demo");
  write(config, JSON.stringify({ denylist: ["dual-blocked", "local-demo", "package-demo", "project-demo", "temporary-demo"] }));

  const settingsManager = sdk.SettingsManager.create(cwd, agentDir, { projectTrusted: true });
  const loader = new sdk.DefaultResourceLoader({
    cwd, agentDir, settingsManager, additionalSkillPaths: [temporary], noContextFiles: true,
  });
  const [modelRuntime] = await Promise.all([
    sdk.ModelRuntime.create({ allowModelNetwork: false, refreshOnCreate: false }),
    loader.reload(),
  ]);
  assert.deepEqual(loader.getExtensions().errors, []);
  const catalog = ["default-demo", "enabled-demo", "local-demo", "package-demo", "project-demo", "temporary-demo"];
  assert.deepEqual(loader.getSkills().skills.map((skill: { name: string }) => skill.name).sort(), [...catalog, ...manual].sort());
  assert.ok(loader.getPrompts().prompts.some((prompt: { name: string }) => prompt.name === "not-a-skill"));

  const sessionManager = sdk.SessionManager.inMemory(cwd);
  const { session } = await sdk.createAgentSession({
    cwd, agentDir, settingsManager, sessionManager, modelRuntime, resourceLoader: loader,
    model: modelRuntime.getModel("openai", "gpt-4o"),
  });
  const errors: unknown[] = [];
  const bin = join(packageRoot, "bin");
  const pathEntries = () => process.env.PATH!.split(delimiter).filter(entry => entry === bin);
  const originalEntries = pathEntries();
  await session.bindExtensions({ onError: (error: unknown) => errors.push(error) });
  t.after(() => session.dispose());

  async function search(args: { query?: string; limit?: number }) {
    const tool = session.getToolDefinition("skill_select");
    const params = ai.validateToolArguments(tool, { name: tool.name, arguments: args });
    const result = await tool.execute("check", params);
    const text: string = result.content[0].text;
    const names = [...text.matchAll(/^([\w-]+) — /gm)].map(match => match[1]);
    assert.deepEqual(result.details, {
      total: catalog.length, matched: names.length, candidates: names,
      limit: args.limit ?? 5, algorithmVersion: "myflow:skill-select:v2",
    });
    return { text, names };
  }

  async function checkRetrievalScope() {
    assert.deepEqual((await search({ limit: 20 })).names, catalog);
    for (const query of [...manual, "quartz"]) {
      assert.deepEqual((await search({ query })).names, []);
    }
  }

  await t.test("before the first prompt, exclude manual skills and honor query and limit", async () => {
    await checkRetrievalScope();
    assert.deepEqual((await search({})).names, catalog.slice(0, 5));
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
    return respond(model);
  };

  await t.test("filter user skills in both the model prompt and the stored system message", async () => {
    await session.prompt("Hello");
    const visible = ["default-demo", "enabled-demo", "project-demo", "temporary-demo"];
    assert.deepEqual(listedSkills(prompt), visible);
    const saved = sessionManager.getBranch()
      .filter((entry: { type: string }) => entry.type === "message")
      .map((entry: { message: unknown }) => entry.message);
    assert.deepEqual(listedSkills(ai.getCurrentSystemPrompt(saved)), visible);
    for (const text of [prompt, JSON.stringify(saved)]) {
      assert.doesNotMatch(text, /package-demo|local-demo|native-hidden|dual-blocked/);
    }
  });

  await t.test("native invocation expands hidden and manual skills without changing retrieval", async () => {
    for (const name of ["package-demo", ...manual]) {
      await session.prompt(`/skill:${name} example`);
      assert.ok(messages.includes(`Body of ${name}`));
      assert.ok(!prompt.includes(name));
    }
    await checkRetrievalScope();
  });

  await t.test("use Pi's loaded metadata even for denylisted skills until reload", async t => {
    t.after(() => {
      addSkill(agentDir, "dual-blocked", "Fixture quartz", "disable-model-invocation: true\n");
      addSkill(agentDir, "local-demo");
    });
    await session.reload();
    addSkill(agentDir, "dual-blocked");
    addSkill(agentDir, "local-demo", "Fixture local", "disable-model-invocation: true\n");
    await session.prompt("Before reload");
    await checkRetrievalScope();
    await session.reload();
    await session.prompt("After reload");
    assert.deepEqual((await search({ query: "dual-blocked" })).names, ["dual-blocked"]);
    // 排除精确名称后，其他名称仍可命中 demo 关键词。
    const matches = await search({ query: "local-demo" });
    assert.ok(matches.names.includes("default-demo"));
    assert.ok(!matches.names.includes("local-demo"));
  });

  await t.test("missing or empty policies leave the native visibility rules intact", async () => {
    for (const policy of [undefined, { denylist: [] }]) {
      if (policy) write(config, JSON.stringify(policy));
      else rmSync(config);
      await session.reload();
      assert.deepEqual(loader.getExtensions().errors, []);
      await session.prompt("No extra filtering");
      assert.deepEqual(listedSkills(prompt), catalog);
    }
  });

  await t.test("the Bash wrapper and print flag use the registry without adding a tool or prompting", async t => {
    const previousPath = process.env.PATH;
    const previousSettings = readFileSync(settings, "utf8");
    const before = session.messages.slice();
    t.after(() => {
      process.env.PATH = previousPath;
      write(settings, previousSettings);
      rmSync(join(agentDir, "config", "skill-visibility"), { recursive: true, force: true });
      write(config, JSON.stringify({ denylist: [] }));
    });
    assert.deepEqual(pathEntries(), [bin]);
    assert.equal(session.getToolDefinition("skill-visibility"), undefined);
    // 子进程使用被测宿主的 pi，不依赖开发机安装，也不跳过真实的项目授权检查。
    const hostBin = join(dirname(process.env.PI_SDK!), "../../../.bin");
    assert.ok(existsSync(join(hostBin, "pi")));
    process.env.PATH = `${hostBin}${delimiter}${previousPath}`;
    write(settings, JSON.stringify({ packages: [packageRoot, fixture], defaultProjectTrust: "always" }));
    const bash = sdk.createBashTool(cwd);
    const help = await bash.execute("help", { command: "skill-visibility --help" });
    assert.match(help.content[0].text, /skill-visibility list .*--visible\|--hidden\|--read-only.*--descriptions/);
    assert.match(help.content[0].text, /skill-visibility apply .*--hide .*--restore/);
    const response = await bash.execute("list", { command: "skill-visibility list project-demo default-demo" });
    assert.deepEqual(JSON.parse(response.content[0].text), [
      { name: "default-demo", scope: "global", visibility: "visible", denied: false, editable: true },
      { name: "project-demo", scope: "project", visibility: "visible", denied: false, editable: true },
    ]);
    assert.deepEqual(session.messages, before);

    function run(command: string, args: string[], status = 0) {
      // Windows 不能用 CreateProcess 直接启动无扩展名的 Shell 脚本。
      const result = spawnSync(sdk.getShellConfig().shell, ["-c", 'exec "$@"', "test", command, ...args], {
        cwd, encoding: "utf8", timeout: 30000,
      });
      assert.equal(result.status, status, `${result.error ?? ""} ${result.stderr} ${result.stdout}`);
      return JSON.parse(result.stdout);
    }
    const details = run("pi", ["-p", "--no-session", "--skill-visibility", "list package-demo --visible --descriptions"]);
    assert.deepEqual(details, [{ name: "package-demo", scope: "global", visibility: "visible", denied: false, editable: true, description }]);
    const failed = run("skill-visibility", ["apply", "--hide", "project-demo", "native-hidden", "unknown"], 1);
    assert.deepEqual(failed.rejected, [
      { name: "native-hidden", reason: "read-only" }, { name: "unknown", reason: "unknown skill" },
    ]);
    assert.equal(existsSync(join(agentDir, "config", "skill-visibility")), false);
    const applied = run("skill-visibility", ["apply", "--hide", "default-demo", "project-demo"]);
    assert.deepEqual(applied.hidden, [
      { name: "default-demo", scope: "global" }, { name: "project-demo", scope: "project" },
    ]);
    await session.prompt("After CLI changes");
    assert.deepEqual(listedSkills(prompt), catalog.filter(name => !["default-demo", "project-demo"].includes(name)));
    const restored = run("skill-visibility", ["apply", "--restore", "project-demo", "--hide", "default-demo"]);
    assert.deepEqual(restored.unchanged, [{ name: "default-demo", scope: "global" }]);
    assert.deepEqual(restored.restored, [{ name: "project-demo", scope: "project" }]);
    await session.prompt("After CLI restore");
    assert.deepEqual(listedSkills(prompt), catalog.filter(name => name !== "default-demo"));
  });

  await t.test("/skill-visibility keeps independent cursors and saves changes to the skill's scope", async t => {
    const policies = join(agentDir, "config", "skill-visibility");
    t.after(() => {
      rmSync(policies, { recursive: true, force: true });
      addSkill(agentDir, "enabled-demo", "Fixture enabled", "disable-model-invocation: false\n");
    });
    const tui = await import(pathToFileURL(join(sdk.getPackageDir(), "../pi-tui/dist/index.js")).href);
    const themes = await import(pathToFileURL(join(sdk.getPackageDir(), "dist/modes/interactive/theme/theme.js")).href);
    const theme = themes.getThemeByName("dark");
    const terminal = { terminal: { rows: 24 }, requestRender() {} };
    let interact: (screen: Component) => void;
    const notifications: string[] = [];
    await session.bindExtensions({
      mode: "tui",
      uiContext: {
        notify(message: string) { notifications.push(message); },
        async custom(factory: (...args: unknown[]) => Component) {
          let result: boolean | undefined;
          const screen = factory(terminal, theme, tui.getKeybindings(), (value: boolean) => { result = value; });
          interact(screen);
          if (result === undefined) screen.handleInput!("\x1b");
          assert.notEqual(result, undefined);
          return result;
        },
      },
    });

    async function open(...steps: (string | ((screen: Component) => void))[]) {
      const frames: string[] = [];
      interact = screen => {
        const capture = () => {
          frames.push(stripVTControlCharacters(screen.render(90).join("\n")));
          assert.ok(screen.render(23).every(line => tui.visibleWidth(line) <= 23));
        };
        capture();
        for (const step of steps) {
          if (typeof step === "string") screen.handleInput!(step);
          else step(screen);
          capture();
        }
      };
      await session.prompt("/skill-visibility");
      assert.deepEqual(errors, []);
      for (const frame of frames) assert.doesNotMatch(frame, /[\u00b7\p{Script=Han}]/u);
      return frames;
    }

    const up = "\x1b[A";
    const down = "\x1b[B";
    const enter = "\r";
    const left = "\x1b[D";
    const right = "\x1b[C";
    const esc = "\x1b";
    const before = session.messages.slice();
    rmSync(config);
    const [empty, last, restricted, , , temporary, back] = await open(up, "r", enter, down, down, esc);
    assert.match(empty, /Visible \(5\).*Hidden \(0\)/);
    assert.match(empty, /R Read-only: 3/);
    assert.match(empty, /enabled-demo \[Global\]/);
    assert.doesNotMatch(empty, /not-a-skill|temporary-demo|native-hidden|dual-blocked/);
    assert.match(empty, /› project-demo \[Project\]/);
    assert.match(empty, /C Changes: 0/);
    assert.doesNotMatch(empty, /saved|Review & save/i);
    assert.match(last, /› package-demo \[Global\]/);
    assert.match(restricted, /Manual only \(2\)\n› dual-blocked \[Global\]\n  native-hidden \[Global\]/);
    assert.match(temporary, /Temporary \(1\)\n› temporary-demo \[Visible\]/);
    assert.doesNotMatch(temporary, /Clear denylist|Enter Move/);
    assert.equal(back, last);
    assert.equal(existsSync(policies), false);
    assert.equal(existsSync(config), false);

    assert.match(empty, /Enter Move/);
    assert.match(empty, /Auto-save: ON/);
    assert.doesNotMatch(empty, /Enter: Hide|Enter: Restore/);
    await t.test("read-only entries scroll without moving or changing either column", async () => {
      terminal.terminal.rows = 10;
      const frames = await open(down, "r", "\x1b[6~", "x", "r");
      terminal.terminal.rows = 24;
      assert.match(frames[2], /Read-only skills \(1\/3\)/);
      assert.match(frames[3], /Read-only skills \(3\/3\)/);
      assert.match(frames[3], /› temporary-demo/);
      assert.equal(frames[3], frames[4]);
      assert.equal(frames[1], frames[5]);
      assert.equal(existsSync(config), false);
    });

    await t.test("both columns sort by source then name; read-only skills use the same source colors", async t => {
      const root = join(cwd, ".agents");
      const files = ["z-project", "y-project", "x-project"].map(name => addSkill(root, name));
      files.push(addSkill(root, "manual-project", "Manual", "disable-model-invocation: true\n"));
      t.after(async () => {
        for (const file of files) rmSync(file);
        await session.reload();
      });
      await session.reload();
      const project = theme.fg("mdLink", "[Project]");
      const global = theme.fg("muted", "[Global]");
      assert.notEqual(theme.getFgAnsi("mdLink"), theme.getFgAnsi("muted"));
      function checkTags(screen: Component) {
        const frame = screen.render(90).join("\n");
        assert.ok(frame.includes(project));
        assert.ok(frame.includes(global));
      }
      const frames = await open("a", enter, left, enter, left, down, down, enter, left, enter,
        checkTags, "r", checkTags, esc, esc, "d");
      const rows = frames[10].split("\n").slice(2, 6);
      assert.deepEqual(rows.map(row => row.match(/[\w-]+-(?:project|demo)/g)), [
        ["y-project", "project-demo"], ["z-project", "x-project"],
        ["local-demo", "default-demo"], ["package-demo", "enabled-demo"],
      ]);
    });

    await t.test("manual changes stay in the UI until confirmed; exit offers discard", async () => {
      const frames = await open("a", enter, left, enter, left, down, down, enter, "s", esc, esc, "d");
      assert.match(frames[1], /Auto-save: OFF/);
      assert.match(frames[8], /C Changes: 3\s+R Read-only: 3\s+S Review & save \(3\)/);
      assert.doesNotMatch(frames[8], /\+\d+\/-\d+|All changes saved/);
      assert.match(frames[9], /Visibility changes \| 3 pending, 0 saved/);
      assert.match(frames[9], /Pending\s+Hide\s+\[Global\] default-demo/);
      assert.match(frames[9], /Pending\s+Hide\s+\[Project\] project-demo/);
      assert.match(frames[11], /D Discard pending and close/);
      assert.equal(existsSync(config), false);
      assert.equal(existsSync(policies), false);
    });

    await t.test("undo clears the marker and save hint; confirming exit saves only the remaining change", async t => {
      t.after(() => rmSync(config, { force: true }));
      const frames = await open(enter, enter, down, enter, esc, enter);
      assert.match(frames[1], /\* › project-demo \[Project\]/);
      assert.equal(frames[2], frames[0]);
      assert.match(frames[5], /Enter Save and close/);
      assert.deepEqual(JSON.parse(readFileSync(config, "utf8")), { denylist: ["default-demo"] });
      assert.equal(existsSync(policies), false);
    });

    await t.test("long reviews scroll, and reversing a move removes it from the review", async () => {
      terminal.terminal.rows = 10;
      const frames = await open(enter, left, enter, left, enter, "c", down, esc, enter, "c", esc, esc, "d");
      terminal.terminal.rows = 24;
      assert.match(frames[6], /1-2 of 3/);
      assert.match(frames[7], /2-3 of 3/);
      assert.match(frames[7], /enabled-demo/);
      assert.match(frames[10], /2 pending, 0 saved/);
      assert.doesNotMatch(frames[10], /enabled-demo/);
      assert.equal(existsSync(config), false);
    });

    await t.test("review saves both scopes, tracks net changes and confirms enabling auto-save", async () => {
      const checkDraft = () => {
        assert.equal(existsSync(config), false);
        assert.equal(existsSync(policies), false);
      };
      const frames = await open(enter, left, enter, "s", checkDraft, enter, "c", esc);
      assert.match(frames[0], /Auto-save: OFF/);
      assert.match(frames[6], /Changes: 2 .*All changes saved/);
      assert.match(frames[7], /0 pending, 2 saved/);
      assert.equal(frames[8], frames[6]);
      assert.deepEqual(JSON.parse(readFileSync(config, "utf8")), { denylist: ["default-demo"] });
      const projectFile = join(policies, readdirSync(policies)[0]);
      const policy = readFileSync(projectFile, "utf8");
      assert.deepEqual(JSON.parse(policy).hidden, { "project:project-demo": true });
      const restore = await open(right, enter, right, enter, "s", screen => {
        assert.match(stripVTControlCharacters(screen.render(40).join("\n")), /Show project-demo \[Project\] Pending/);
        write(projectFile, "{");
      }, enter, esc, () => write(projectFile, policy), "a", esc, "a", enter);
      assert.match(restore[2], /\* › project-demo \[Project\]/);
      assert.match(restore[7], /Save failed/);
      assert.match(restore[7], /Pending\s+Show\s+\[Project\] project-demo/);
      assert.match(restore[7], /Saved\s+Show\s+\[Global\] default-demo/);
      assert.match(restore[8], /Changes: 2 .*S Review & save \(1\)/);
      assert.doesNotMatch(restore[8], /All changes saved/);
      assert.match(restore[10], /Enter Save and enable auto-save/);
      assert.match(restore[11], /Auto-save: OFF/);
      assert.match(restore[13], /Auto-save: ON.*All changes saved/);
      assert.deepEqual(JSON.parse(readFileSync(config, "utf8")), { denylist: [] });
      assert.equal(existsSync(projectFile), false);
      rmSync(policies, { recursive: true });
      rmSync(config);
    });

    const [, , , added, returned, again, review] = await open(down, down, enter, left, right, "c", screen => {
      assert.match(stripVTControlCharacters(screen.render(23).join("\n")), /Hide enabled-demo \[Glo…/);
    }, esc, screen => {
      const frame = screen.render(90).join("\n");
      assert.ok(frame.includes(theme.fg("success", "All changes saved")));
      assert.ok(frame.includes(theme.fg("accent", "› enabled-demo") + " " + theme.fg("muted", "[Global]")));
      const narrow = screen.render(45);
      assert.ok(narrow.every(line => tui.visibleWidth(line) <= 45));
      assert.equal(stripVTControlCharacters(narrow[2]), "    project-demo [Pr… │ * › enabled-demo [Gl…");
    });
    assert.match(added, /│\s+\* › enabled-demo \[Global\]/);
    assert.match(added, /Changes: 1 .*All changes saved/);
    assert.match(review, /Saved\s+Hide\s+\[Global\] enabled-demo/);
    assert.match(returned, /› local-demo \[Global\]/);
    assert.equal(again, added);
    assert.deepEqual(JSON.parse(readFileSync(config, "utf8")), { denylist: ["enabled-demo"] });
    assert.equal(existsSync(policies), false);
    assert.deepEqual(session.messages, before);
    await session.prompt("After adding");
    const visible = catalog.filter(name => name !== "enabled-demo");
    assert.deepEqual(listedSkills(prompt), visible);
    const [patch, user] = session.messages.slice(before.length);
    assert.equal(patch.role, "system");
    assert.equal(patch.content, "");
    assert.deepEqual(listedSkills(patch.sections.skills), visible);
    assert.equal(user.role, "user");
    assert.equal(user.content[0].text, "After adding");
    assert.deepEqual(session.messages.slice(0, before.length), before);
    await checkRetrievalScope();

    // 上游改为仅手动再恢复时，先前的隐藏选择仍在，检索独立跟随 metadata。
    addSkill(agentDir, "enabled-demo", "Fixture enabled", "disable-model-invocation: true\n");
    await session.reload();
    const [main, , record, unchanged, afterX, backToMain] = await open("r", down, enter, "x", esc);
    assert.match(main, /Visible \(4\).*Hidden \(0\)/);
    assert.doesNotMatch(main, /enabled-demo/);
    assert.match(record, /› enabled-demo \[Global\] \[Denylisted\]/);
    assert.doesNotMatch(record, /Clear denylist|Removal pending/);
    assert.equal(record, unchanged);
    assert.equal(afterX, record);
    assert.equal(backToMain, main);
    assert.deepEqual(JSON.parse(readFileSync(config, "utf8")).denylist, ["enabled-demo"]);
    const result = await session.getToolDefinition("skill_select").execute("check", { query: "enabled-demo" });
    assert.equal(result.details.total, catalog.length - 1);
    assert.ok(!result.details.candidates.includes("enabled-demo"));
    addSkill(agentDir, "enabled-demo", "Fixture enabled", "disable-model-invocation: false\n");
    await session.reload();
    await session.prompt("After metadata change");
    assert.deepEqual(listedSkills(prompt), visible);
    await checkRetrievalScope();
    const [restored] = await open("\t", enter);
    assert.match(restored, /│\s+enabled-demo \[Global\]/);
    assert.deepEqual(JSON.parse(readFileSync(config, "utf8")), { denylist: [] });

    // 在两边都浏览过，再在排序靠前的位置插入条目。切回时仍选中原来的条目。
    write(config, JSON.stringify({ denylist: ["default-demo", "local-demo", "package-demo"], extra: true }));
    terminal.terminal.rows = 10;
    const frames = await open(right, down, down, left, down, enter, left, right, enter, right, "\t");
    assert.match(frames[6], /│\s+\* › enabled-demo/);
    assert.match(frames[7], /› project-demo/);
    assert.match(frames[8], /│\s+› package-demo/);
    assert.match(frames[9], /› package-demo/);
    assert.match(frames[10], /│\s+› local-demo/);
    assert.match(frames[11], /› project-demo/);
    terminal.terminal.rows = 24;
    assert.equal(existsSync(policies), false);

    write(config, JSON.stringify({ denylist: ["default-demo", "project-demo"], extra: true }));
    const [, selected, removed] = await open("\t", enter);
    assert.match(selected, /│\s+› default-demo \[Global\]/);
    assert.match(removed, /\* › default-demo \[Global\]\s+│/);
    const global = readFileSync(config, "utf8");
    assert.deepEqual(JSON.parse(global), { denylist: ["project-demo"], extra: true });
    const moved = (await open(enter)).at(-1)!;
    assert.match(moved, /│\s+\* › project-demo \[Project\]/);
    const file = join(policies, readdirSync(policies)[0]);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).hidden, { "project:project-demo": true });
    assert.equal(readFileSync(config, "utf8"), global);
    await session.reload();
    await session.prompt("After project change");
    const expected = catalog.filter(name => name !== "project-demo");
    assert.deepEqual(listedSkills(prompt), expected);
    await checkRetrievalScope();
    await session.prompt("/skill:project-demo example");
    assert.ok(messages.includes("Body of project-demo"));

    // 其他项目改动全局名单后，本会话下一轮即可看到，当前项目清单仍生效。
    write(config, JSON.stringify({ denylist: ["local-demo"] }));
    await session.prompt("After a global edit from another session");
    assert.deepEqual(listedSkills(prompt), expected.filter(name => name !== "local-demo"));
    write(config, global);
    await session.prompt("After a global restore");
    assert.deepEqual(listedSkills(prompt), expected);

    await t.test("unloaded project records are informational only, even with auto-save off", async () => {
      const policy = JSON.stringify({ hidden: { "project:project-demo": true, "project:missing": true } });
      write(file, policy);
      const frames = await open("a", "r", down, down, down, "x", enter, esc, "a");
      assert.match(frames[5], /Unloaded \(1\)\n› missing \[Project\] \[Denylisted\]/);
      assert.equal(frames[6], frames[5]);
      assert.equal(frames[7], frames[5]);
      assert.equal(frames[8], frames[1]);
      assert.match(frames[9], /Auto-save: ON.*Changes: 0/);
      assert.equal(readFileSync(file, "utf8"), policy);
    });

    const [, saved, , , failed] = await open(enter, up, () => write(file, "{"), enter);
    assert.match(saved, /All changes saved/);
    assert.match(failed, /Save failed/);
    assert.doesNotMatch(failed, /All changes saved/);
    write(config, global);
    assert.match(failed, /│\s+› project-demo \[Project\]/);
    assert.equal(readFileSync(file, "utf8"), "{");
    const length = session.messages.length;
    await session.prompt("After failed save");
    assert.match(notifications.at(-1)!, /Using the last valid project denylist/);
    assert.deepEqual(listedSkills(prompt), expected);
    assert.equal(session.messages[length].role, "user");
  });

  await t.test("invalid JSON or denylist fails only Visibility; Retrieval still works", async () => {
    for (const invalid of ["{", JSON.stringify({ denylist: [1] })]) {
      write(config, invalid);
      await session.reload();
      const loadErrors = loader.getExtensions().errors;
      assert.equal(loadErrors.length, 1);
      assert.match(loadErrors[0].error, /skill-visibility\.json/);
      assert.deepEqual((await search({ query: "native-hidden" })).names, []);
      assert.deepEqual((await search({ query: "local-demo" })).names, ["local-demo"]);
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
    assert.deepEqual(listedSkills(prompt), ["enabled-demo", "local-demo", "new-demo", "project-demo", "temporary-demo"]);
    assert.deepEqual(errors, []);
  });

  await t.test("Visibility and Retrieval each work as the only enabled entry", async () => {
    write(config, JSON.stringify({ denylist: ["default-demo"] }));
    for (const entry of ["visibility", "retrieval"]) {
      const plugin = { source: packageRoot, extensions: [`extensions/${entry}.ts`] };
      write(settings, JSON.stringify({ packages: [plugin, fixture] }));
      await session.reload();
      assert.deepEqual(loader.getExtensions().errors, []);
      await session.prompt(`Only ${entry}`);
      if (entry === "visibility") {
        assert.deepEqual(pathEntries(), [bin]);
        assert.equal(session.getToolDefinition("skill_select"), undefined);
        assert.doesNotMatch(prompt, /default-demo/);
      } else {
        assert.deepEqual(pathEntries(), originalEntries);
        assert.match(prompt, /<name>default-demo<\/name>/);
        assert.deepEqual((await search({ query: "default-demo" })).names, ["default-demo"]);
        assert.deepEqual((await search({ query: "native-hidden" })).names, []);
      }
    }
  });
});
