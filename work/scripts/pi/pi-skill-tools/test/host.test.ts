import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import type { Component } from "@earendil-works/pi-tui";
import { globalPreferences, projectPreferences } from "../src/preferences.ts";
import { packageRoot, setupHost, write } from "./host.ts";

function addSkill(root: string, name: string, description = `Fixture ${name}`, extra = "") {
  const file = join(root, "skills", name, "SKILL.md");
  write(file, `---\nname: ${name}\ndescription: ${description}\n${extra}---\nBody of ${name}\n`);
  return file;
}

function listedSkills(prompt: string) {
  return [...prompt.matchAll(/<name>([^<]+)<\/name>/g)].map(match => match[1]).sort();
}

// 这些场景依次修改同一个 Profile 和 Session；只与其他文件并行，不并发执行 reload 或 prompt。
test("Pi: registered skills, prompt visibility and native invocation", async t => {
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

  const bin = join(packageRoot, "bin");
  const hostBin = join(dirname(process.env.PI_SDK!), "../../../.bin");
  assert.ok(existsSync(join(hostBin, "pi")));
  const inheritedPath = process.env.PATH!;
  t.after(() => { process.env.PATH = inheritedPath; });
  const originalPath = [hostBin, ...inheritedPath.split(delimiter).filter(dir => dir !== bin)].join(delimiter);
  process.env.PATH = originalPath;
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
  await session.bindExtensions({ onError: (error: unknown) => errors.push(error) });
  t.after(() => session.dispose());

  async function search(args: { query?: string; limit?: number }, total = catalog.length) {
    const tool = session.getToolDefinition("skill_select");
    const params = ai.validateToolArguments(tool, { name: tool.name, arguments: args });
    const result = await tool.execute("check", params, undefined, undefined, session.extensionRunner.createContext());
    const text: string = result.content[0].text;
    const names = [...text.matchAll(/^([\w-]+) — /gm)].map(match => match[1]);
    assert.deepEqual(result.details, {
      total, matched: names.length, candidates: names,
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
  let lastMessage = "";
  session.agent.streamFunction = (model: { api: string; provider: string; id: string }, context: { messages: unknown[] }) => {
    prompt = ai.getCurrentSystemPrompt(context.messages);
    // 同一 Skill 可能已在历史中展开过，只验证本次发给模型的输入。
    lastMessage = JSON.stringify(context.messages.at(-1));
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
      assert.doesNotMatch(text, /package-demo|local-demo|native-hidden|dual-blocked|skill-manager/);
    }
  });

  await t.test("native invocation expands hidden and manual skills without changing retrieval", async () => {
    for (const name of ["package-demo", ...manual]) {
      await session.prompt(`/skill:${name} example`);
      assert.ok(lastMessage.includes(`Body of ${name}`));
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

  await t.test("keep management out of the Agent prompt, tools and PATH across reloads", () => {
    assert.match(session.extensionRunner.getCommand("skill-manager").description, /Manual Only/);
    assert.match(session.getToolDefinition("skill_select").description, /Manual Only/);
    assert.ok(session.extensionRunner.getFlags().has("skill-manager"));
    assert.equal(session.getToolDefinition("skill-manager"), undefined);
    assert.equal(session.extensionRunner.getCommand("skill-visibility"), undefined);
    assert.equal(session.extensionRunner.getFlags().has("skill-visibility"), false);
    assert.equal(session.getToolDefinition("skill-visibility"), undefined);
    assert.equal(process.env.PATH, originalPath);
    assert.doesNotMatch(prompt, /skill-manager/);
    assert.doesNotMatch(session.getToolDefinition("skill_select").description, /skill-manager/);
  });

  await t.test("Bash CLI and print flag use Pi's registry, share live preferences and never submit stdin", async t => {
    const previousSettings = readFileSync(settings, "utf8");
    const before = session.messages.slice();
    const projectDir = join(agentDir, "config", "skill-visibility");
    process.env.PATH = [bin, originalPath].join(delimiter);
    t.after(async () => {
      process.env.PATH = originalPath;
      write(settings, previousSettings);
      rmSync(projectDir, { recursive: true, force: true });
      write(config, JSON.stringify({ denylist: [] }));
      addSkill(agentDir, "default-demo");
      addSkill(join(cwd, ".agents"), "project-demo");
      await session.reload();
    });
    const plugin = { source: packageRoot, extensions: ["extensions/management.ts"] };
    write(settings, JSON.stringify({ packages: [plugin, fixture], defaultProjectTrust: "always" }));
    // Windows 下也通过 Pi 使用的 Bash 启动无扩展名的包装脚本。
    function run(args: string[], status = 0, executable = "skill-manager") {
      const result = spawnSync(sdk.getShellConfig().shell, ["-c", 'exec "$@"', "test", executable, ...args], {
        cwd, encoding: "utf8", timeout: 30000, input: executable === "pi" ? "" : "not a prompt\n",
      });
      assert.equal(result.status, status, `${result.error ?? ""} ${result.stderr} ${result.stdout}`);
      return JSON.parse(result.stdout);
    }
    const bash = sdk.createBashTool(cwd);
    const help = await bash.execute("help", { command: "skill-manager --help" });
    assert.match(help.content[0].text, /skill-manager list .*--conflicts/);
    assert.match(help.content[0].text, /skill-manager list --manual-only[\s\S]*skill-manager apply --on-demand alpha beta[\s\S]*skill-manager list alpha beta/);
    const listing = await bash.execute("list", { command: "skill-manager list project-demo default-demo" });
    const global = { name: "default-demo", scope: "global" };
    const project = { name: "project-demo", scope: "project" };
    const native = { name: "native-hidden", scope: "global" };
    const resident = { upstream: "resident", effective: "resident", preference: null, baseline: null,
      conflict: false, editable: true, unloaded: false };
    assert.deepEqual(JSON.parse(listing.content[0].text), [{ ...global, ...resident }, { ...project, ...resident }]);
    const details = run(["-p", "--no-session", "--offline", "--skill-manager", "list package-demo --resident --descriptions"], 0, "pi");
    assert.deepEqual(details, [{ name: "package-demo", scope: "global", ...resident, description }]);
    assert.match(run(["apply", "--manual-only", "default-demo project-demo"], 2).error, /whitespace/);
    assert.match(run(["apply", "--manual-only"], 2).error, /Expected a name/);
    const invalid = run(["apply", "--manual-only", project.name, "--resident", native.name, "missing"], 1);
    assert.deepEqual(invalid.applied, []);
    assert.deepEqual(invalid.rejected.map((item: { name: string }) => item.name), [native.name, "missing"]);
    assert.equal(existsSync(projectDir), false);
    assert.deepEqual(run(["apply", "--manual-only", global.name, project.name]).applied, [global, project]);
    assert.deepEqual(run(["list", "--manual-only", global.name]), [{
      ...global, ...resident, effective: "manual-only", preference: "manual-only", baseline: "resident",
    }]);
    const names = run(["list", "--manual-only"]).map((row: { name: string }) => row.name);
    const dual = { name: "dual-blocked", scope: "global" };
    assert.deepEqual(names, [global.name, dual.name, native.name, project.name]);
    const applied = run(["apply", "--on-demand", ...names]);
    assert.deepEqual(applied, { applied: [global, dual, native, project], unchanged: [], rejected: [] });
    const verified = run(["list", ...names]);
    assert.deepEqual(verified.map((row: { name: string }) => row.name), names);
    assert.ok(verified.every((row: { effective: string }) => row.effective === "on-demand"));
    assert.deepEqual(run(["apply", "--default", dual.name]).applied, [dual]);
    assert.deepEqual(session.messages, before);
    const candidates = async () => (await session.getToolDefinition("skill_select").execute("check", { limit: 20 })).details.candidates;
    assert.deepEqual(await candidates(), [...catalog, native.name].sort());
    await session.prompt("After CLI changes");
    assert.deepEqual(listedSkills(prompt), catalog.filter(name => ![global.name, project.name].includes(name)));

    for (const [root, name] of [[agentDir, global.name], [join(cwd, ".agents"), project.name]]) {
      addSkill(root, name, "Updated", "disable-model-invocation: true\n");
    }
    const unchanged = readFileSync(config, "utf8");
    const conflicts = run(["list", "--conflicts"]);
    assert.deepEqual(conflicts, [global, project].map(target => ({ ...target, ...resident,
      upstream: "manual-only", effective: "manual-only", preference: "on-demand", baseline: "resident", conflict: true,
    })));
    assert.equal(readFileSync(config, "utf8"), unchanged, "CLI must not consume a TUI notice");
    assert.deepEqual(run(["apply", "--on-demand", global.name]).applied, [global]);
    assert.deepEqual(run(["accept", "--all"]), { applied: [project], unchanged: [], rejected: [] });
    assert.deepEqual(readdirSync(projectDir), []);
    assert.deepEqual(run(["list", "--conflicts"]), []);
    assert.deepEqual(run(["apply", "--default", native.name, "--on-demand", global.name]), {
      applied: [native], unchanged: [global], rejected: [],
    });
    write(settings, JSON.stringify({ packages: [packageRoot, fixture], defaultProjectTrust: "always" }));
    await session.reload();
    assert.deepEqual(await candidates(), catalog.filter(name => name !== project.name));
    await session.prompt("After accepting upstream");
    assert.deepEqual(listedSkills(prompt), catalog.filter(name => ![global.name, project.name].includes(name)));
    write(config, "{");
    assert.ok(run(["apply", "--default", global.name], 1).error);
    assert.equal(readFileSync(config, "utf8"), "{");
    write(config, unchanged);
    plugin.extensions = ["extensions/visibility.ts"];
    write(settings, JSON.stringify({ packages: [plugin, fixture], defaultProjectTrust: "always" }));
    assert.match(run(["list"], 1).error, /extensions\/management\.ts/);
    assert.deepEqual(errors, []);
  });

  await t.test("/skill-manager keeps independent cursors and saves changes to the skill's scope", async t => {
    const onDemand = { baseline: "resident", state: "on-demand" };
    const projectPolicy = {
      root: realpathSync.native(cwd),
      hidden: { "project:project-demo": true },
      discovery: { "project-demo": onDemand },
    };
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
      const count = notifications.length;
      await session.prompt("/skill-manager");
      assert.deepEqual(notifications.slice(count), []);
      assert.equal(frames.length, steps.length + 1);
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
    const tab = "\t";
    const before = session.messages.slice();
    rmSync(config);
    const [empty, last, restricted, unchanged, back] = await open(up, "r", enter, esc);
    assert.match(empty, /Resident \(5\).*On Demand \(0\).*Manual Only \(2\)/);
    assert.match(empty, /R Read-only: 1/);
    assert.match(empty, /enabled-demo \[Global\]/);
    assert.doesNotMatch(empty, /not-a-skill|temporary-demo/);
    assert.match(empty, /› project-demo \[Project\].*│.*│\s+dual-blocked \[Global\]/);
    assert.match(empty, /│.*│\s+native-hidden \[Global\]/);
    assert.match(empty, /C Changes: 0/);
    assert.doesNotMatch(empty, /saved|Review & save/i);
    assert.match(last, /› package-demo \[Global\]/);
    assert.match(restricted, /Temporary \(1\)\n› temporary-demo \[Resident\]/);
    assert.doesNotMatch(restricted, /D Default|Enter Move/);
    assert.equal(unchanged, restricted);
    assert.equal(back, last);
    assert.equal(existsSync(policies), false);
    assert.equal(existsSync(config), false);

    assert.match(empty, /Enter Move/);
    assert.match(empty, /Auto-save: ON/);
    assert.match(empty, /1 Resident\s+2 On Demand\s+3 Manual Only\s+D Default/);
    assert.doesNotMatch(empty, /Enter: Hide|Enter: Restore/);
    await t.test("all three columns sort by source then name and use distinct source colors", async t => {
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
        checkTags, esc, "d");
      const rows = frames[10].split("\n").slice(2, 6);
      assert.deepEqual(rows.map(row => row.match(/[\w-]+-(?:project|demo|blocked|hidden)/g)), [
        ["y-project", "project-demo", "manual-project"], ["z-project", "x-project", "dual-blocked"],
        ["local-demo", "default-demo", "native-hidden"], ["package-demo", "enabled-demo"],
      ]);
    });

    await t.test("Enter cycles through all states; skills marked Manual Only upstream can opt into On Demand", async () => {
      const frames = await open("a", enter, enter, enter, "3", "1", left, "2", "d", "a");
      assert.match(frames[2], /│\s+\* › project-demo \[Project\].*│/);
      assert.match(frames[3], /│.*│\s+\* › project-demo \[Project\]/);
      assert.equal(frames[4], frames[1]);
      assert.equal(frames[5], frames[3]);
      assert.equal(frames[6], frames[1]);
      assert.match(frames[7], /› dual-blocked \[Global\]/);
      assert.doesNotMatch(frames[7], /Upstream:|Preference:|1 Resident/);
      assert.match(frames[7], /2 On Demand\s+3 Manual Only\s+D Default/);
      assert.match(frames[8], /│\s+\* › dual-blocked \[Global\].*│/);
      assert.equal(frames[9], frames[7]);
      assert.match(frames[10], /Auto-save: ON.*Changes: 0/);
      assert.equal(existsSync(config), false);
      assert.equal(existsSync(policies), false);
    });

    await t.test("manual changes stay in the UI until confirmed; exit offers discard", async () => {
      const frames = await open("a", enter, left, enter, left, down, down, enter, "s", esc, esc, "d");
      assert.match(frames[1], /Auto-save: OFF/);
      assert.match(frames[8], /C Changes: 3\s+R Read-only: 1\s+S Review & save \(3\)/);
      assert.doesNotMatch(frames[8], /\+\d+\/-\d+|All changes saved/);
      assert.match(frames[9], /Discovery changes \| 3 pending, 0 saved/);
      assert.match(frames[9], /Pending\s+On Demand\s+\[Global\] default-demo/);
      assert.match(frames[9], /Pending\s+On Demand\s+\[Project\] project-demo/);
      assert.match(frames[11], /D Discard pending and close/);
      assert.equal(existsSync(config), false);
      assert.equal(existsSync(policies), false);
    });

    await t.test("undo clears the marker and save hint; confirming exit saves only the remaining change", async t => {
      t.after(() => rmSync(config, { force: true }));
      const frames = await open(enter, "d", down, enter, esc, enter);
      assert.match(frames[1], /\* › project-demo \[Project\]/);
      assert.equal(frames[2], frames[0]);
      assert.match(frames[5], /Enter Save and close/);
      assert.deepEqual(JSON.parse(readFileSync(config, "utf8")), {
        denylist: ["default-demo"], discovery: { "default-demo": onDemand },
      });
      assert.equal(existsSync(policies), false);
    });

    await t.test("long reviews scroll, and reversing a move removes it from the review", async () => {
      terminal.terminal.rows = 13;
      const frames = await open(enter, left, enter, left, enter, "c", down, esc, "d", "c", esc, esc, "d");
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
      assert.deepEqual(JSON.parse(readFileSync(config, "utf8")), {
        denylist: ["default-demo"], discovery: { "default-demo": onDemand },
      });
      const projectFile = join(policies, readdirSync(policies)[0]);
      const policy = readFileSync(projectFile, "utf8");
      assert.deepEqual(JSON.parse(policy), projectPolicy);
      const restore = await open(right, "d", right, "d", "s", screen => {
        assert.match(stripVTControlCharacters(screen.render(40).join("\n")), /Default project-demo \[Project\] Pending/);
        write(projectFile, "{");
      }, enter, esc, () => write(projectFile, policy), "a", esc, "a", enter);
      assert.match(restore[2], /\* › project-demo \[Project\]/);
      assert.match(restore[7], /Save failed/);
      assert.match(restore[7], /Pending\s+Default\s+\[Project\] project-demo/);
      assert.match(restore[7], /Saved\s+Default\s+\[Global\] default-demo/);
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
      assert.match(stripVTControlCharacters(screen.render(23).join("\n")), /On Demand enabled-demo…/);
    }, esc, screen => {
      const frame = screen.render(90).join("\n");
      assert.ok(frame.includes(theme.fg("success", "All changes saved")));
      assert.ok(frame.includes(theme.fg("accent", "› enabled-demo") + " " + theme.fg("muted", "[Global]")));
      const narrow = screen.render(45);
      assert.ok(narrow.every(line => tui.visibleWidth(line) <= 45));
      assert.equal(stripVTControlCharacters(narrow[2]), "* › enabled-demo [Global]");
    });
    assert.match(added, /│\s+\* › enabled-demo \[Global\]/);
    assert.match(added, /Changes: 1 .*All changes saved/);
    assert.match(review, /Saved\s+On Demand\s+\[Global\] enabled-demo/);
    assert.match(returned, /› local-demo \[Global\]/);
    assert.equal(again, added);
    assert.deepEqual(JSON.parse(readFileSync(config, "utf8")), {
      denylist: ["enabled-demo"], discovery: { "enabled-demo": onDemand },
    });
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

    // 上游改为仅手动时暂时停止检索；恢复声明后重新使用原来的 On Demand 偏好。
    addSkill(agentDir, "enabled-demo", "Fixture enabled", "disable-model-invocation: true\n");
    await session.reload();
    const preference = readFileSync(config, "utf8");
    const [main, record, backToMain] = await open("r", esc);
    assert.match(main, /Resident \(4\).*On Demand \(0\).*Manual Only \(3\)/);
    assert.match(main, /│.*│\s+\* › enabled-demo \[Global\]/);
    assert.match(main, /Accept All\? \[B\].*On Demand → Manual Only \(1\)\n› enabled-demo \[Global\]/);
    assert.doesNotMatch(main, /Upstream:|Preference:|! Restore/);
    assert.doesNotMatch(record, /enabled-demo/);
    assert.equal(backToMain, main);
    assert.equal(readFileSync(config, "utf8"), preference);
    const result = await session.getToolDefinition("skill_select").execute("check", { query: "enabled-demo" });
    assert.equal(result.details.total, catalog.length - 1);
    assert.ok(!result.details.candidates.includes("enabled-demo"));
    addSkill(agentDir, "enabled-demo", "Fixture enabled", "disable-model-invocation: false\n");
    await session.reload();
    await session.prompt("After metadata change");
    assert.deepEqual(listedSkills(prompt), visible);
    await checkRetrievalScope();
    const [restored] = await open(tab, "d");
    assert.match(restored, /│\s+enabled-demo \[Global\]/);
    assert.deepEqual(JSON.parse(readFileSync(config, "utf8")), { denylist: [] });

    await t.test("returning to the original column clears the star even before a saved move is reversed on disk", async () => {
      const [, original, moved, , back, review, , saved] = await open(down, "2", "a", "1", "s", enter, "a");
      assert.match(moved, /\* › default-demo \[Global\]/);
      assert.match(back, /› default-demo \[Global\]\s+│/);
      assert.doesNotMatch(back, /\*/);
      assert.match(back, /Review & save \(1\)/);
      assert.match(review, /Pending\s+Default\s+\[Global\] default-demo/);
      assert.equal(saved, original);
    });

    await t.test("changing the stored preference without changing the column does not leave a star", async () => {
      write(config, JSON.stringify({ denylist: ["default-demo"] }));
      const [, , moved, back, review] = await open(tab, "3", "2", "c", esc);
      assert.match(moved, /\* › default-demo/);
      assert.match(back, /│\s+› default-demo \[Global\].*│/);
      assert.doesNotMatch(back, /\*/);
      assert.match(review, /Saved\s+On Demand\s+\[Global\] default-demo/);
    });

    // 在三栏都浏览过，再在排序靠前的位置插入条目。切回时仍选中原来的条目。
    write(config, JSON.stringify({ denylist: ["default-demo", "local-demo", "package-demo"], extra: true }));
    terminal.terminal.rows = 10;
    const frames = await open(right, down, down, right, down, tab, down, enter, left, right, "1", right, tab, tab);
    assert.match(frames[5], /│.*│\s+› native-hidden/);
    assert.match(frames[8], /│\s+\* › enabled-demo/);
    assert.match(frames[9], /› project-demo/);
    assert.match(frames[10], /│\s+› package-demo/);
    assert.match(frames[11], /› package-demo/);
    assert.match(frames[12], /│\s+› local-demo/);
    assert.match(frames[13], /│.*│\s+› native-hidden/);
    assert.match(frames[14], /› project-demo/);
    terminal.terminal.rows = 24;
    assert.equal(existsSync(policies), false);

    write(config, JSON.stringify({ denylist: ["default-demo", "project-demo"], extra: true }));
    const [, selected, removed] = await open(tab, "d");
    assert.match(selected, /│\s+› default-demo \[Global\]/);
    assert.match(removed, /\* › default-demo \[Global\]\s+│/);
    const global = readFileSync(config, "utf8");
    assert.deepEqual(JSON.parse(global), { denylist: ["project-demo"], extra: true });
    const moved = (await open(enter)).at(-1)!;
    assert.match(moved, /│\s+\* › project-demo \[Project\]/);
    const file = join(policies, readdirSync(policies)[0]);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), projectPolicy);
    assert.equal(readFileSync(config, "utf8"), global);
    await session.reload();
    await session.prompt("After project change");
    const expected = catalog.filter(name => name !== "project-demo");
    assert.deepEqual(listedSkills(prompt), expected);
    await checkRetrievalScope();
    await session.prompt("/skill:project-demo example");
    assert.ok(lastMessage.includes("Body of project-demo"));

    // 其他项目改动全局名单后，本会话下一轮即可看到，当前项目清单仍生效。
    write(config, JSON.stringify({ denylist: ["local-demo"] }));
    await session.prompt("After a global edit from another session");
    assert.deepEqual(listedSkills(prompt), expected.filter(name => name !== "local-demo"));
    write(config, global);
    await session.prompt("After a global restore");
    assert.deepEqual(listedSkills(prompt), expected);

    await t.test("read-only entries scroll without moving or changing any column", async () => {
      const policy = JSON.stringify({ hidden: { ...projectPolicy.hidden, "project:missing": true, "project:other": true } });
      write(file, policy);
      terminal.terminal.rows = 13;
      const frames = await open(down, "r", "\x1b[6~", "x", "r");
      terminal.terminal.rows = 24;
      assert.match(frames[2], /Read-only skills \(1\/3\)/);
      assert.match(frames[3], /Read-only skills \(3\/3\)/);
      assert.match(frames[3], /› other \[Project\] \[Preference saved\]/);
      assert.equal(frames[3], frames[4]);
      assert.equal(frames[1], frames[5]);
      assert.equal(readFileSync(file, "utf8"), policy);
      assert.equal(readFileSync(config, "utf8"), global);
    });

    await t.test("unloaded project records are informational only, even with auto-save off", async () => {
      const policy = JSON.stringify({ hidden: { "project:project-demo": true, "project:missing": true } });
      write(file, policy);
      const frames = await open("a", "r", down, "x", enter, "d", screen => {
        assert.ok(screen.render(90).join("\n").includes(theme.fg("mdLink", "[Project]")));
      }, esc, "a");
      assert.match(frames[3], /Unloaded \(1\)\n› missing \[Project\] \[Preference saved\]/);
      assert.equal(frames[4], frames[3]);
      assert.equal(frames[5], frames[3]);
      assert.equal(frames[6], frames[3]);
      assert.equal(frames[8], frames[1]);
      assert.match(frames[9], /Auto-save: ON.*Changes: 0/);
      assert.equal(readFileSync(file, "utf8"), policy);
    });

    const [, saved, , , failed] = await open(enter, up, () => write(file, "{"), "d");
    assert.match(saved, /All changes saved/);
    assert.match(failed, /Save failed/);
    assert.doesNotMatch(failed, /All changes saved/);
    write(config, global);
    assert.match(failed, /│\s+› project-demo \[Project\]/);
    assert.equal(readFileSync(file, "utf8"), "{");
    const length = session.messages.length;
    await session.prompt("After failed save");
    assert.match(notifications.at(-1)!, /Using the last valid project preferences/);
    assert.deepEqual(listedSkills(prompt), expected);
    assert.equal(session.messages[length].role, "user");
  });

  await t.test("corrupt global preferences never leave the default package without a prompt filter", async () => {
    for (const invalid of ["{", JSON.stringify({ denylist: [1] })]) {
      write(config, invalid);
      await session.reload();
      await session.prompt("Invalid policy");
      assert.deepEqual(listedSkills(prompt), ["project-demo", "temporary-demo"]);
      assert.deepEqual(loader.getExtensions().errors, []);
      assert.doesNotMatch(prompt, /native-hidden|skill-manager --help/);
      assert.deepEqual((await search({}, 2)).names, ["project-demo", "temporary-demo"]);
      assert.deepEqual((await search({ query: "native-hidden" }, 2)).names, []);
      assert.ok(!(await search({ query: "local-demo" }, 2)).names.includes("local-demo"));
      assert.equal(readFileSync(config, "utf8"), invalid);
      assert.equal(process.env.PATH, originalPath);
    }
  });

  await t.test("a dangling preference link is a read failure, not a deleted policy", async t => {
    write(config, JSON.stringify({ denylist: ["local-demo"] }));
    const opened = globalPreferences(agentDir);
    await session.reload();
    await session.prompt("Read the global policy");
    const visible = catalog.filter(name => name !== "local-demo");
    assert.deepEqual(listedSkills(prompt), visible);

    rmSync(config);
    // Windows 用目录联接模拟失效链接，不要求创建文件符号链接的权限。
    symlinkSync(join(home, "missing"), config, process.platform === "win32" ? "junction" : "file");
    t.after(() => unlinkSync(config));
    await session.prompt("Keep the last valid visibility snapshot");
    assert.deepEqual(listedSkills(prompt), visible);
    assert.deepEqual((await search({}, 2)).names, ["project-demo", "temporary-demo"]);
    assert.throws(() => opened.save([{ name: "local-demo", expected: "hidden", preference: undefined }]), /Cannot read/);
    assert.ok(lstatSync(config).isSymbolicLink());
  });

  await t.test("each consumer pauses only unreadable scopes, reuses real snapshots and recovers without reload", async t => {
    const previous = readFileSync(settings, "utf8");
    const dir = join(agentDir, "config", "skill-visibility");
    const extra = addSkill(join(cwd, ".agents"), "project-open");
    t.after(() => {
      write(settings, previous);
      rmSync(extra);
      rmSync(dir, { recursive: true, force: true });
    });
    const manual = { baseline: "resident", state: "manual" } as const;
    projectPreferences(agentDir, cwd).save([{ name: "project-demo", expected: undefined, preference: manual }]);
    const project = join(dir, readdirSync(dir)[0]);
    const validProject = readFileSync(project, "utf8");
    const validGlobal = JSON.stringify({ denylist: ["local-demo"], discovery: { "local-demo": manual } });
    const notices: string[] = [];
    await session.bindExtensions({ mode: "tui", uiContext: {
      notify(message: string, type: string) { if (type === "error") notices.push(message); },
    } });
    const globals = ["default-demo", "enabled-demo", "package-demo"];
    const projects = ["project-open"];
    for (const entry of ["visibility", "retrieval"]) {
      const plugin = { source: packageRoot, extensions: [`extensions/${entry}.ts`] };
      write(settings, JSON.stringify({ packages: [plugin, fixture] }));
      async function check(expected: string[], failed?: string, snapshot = false) {
        notices.length = 0;
        const names = [...expected, "temporary-demo"].sort();
        if (entry === "visibility") {
          await session.prompt("Check effective skills");
          assert.deepEqual(listedSkills(prompt), names);
        } else {
          assert.deepEqual((await search({ limit: 20 }, names.length)).names, names);
        }
        if (failed) {
          assert.equal(notices.length, 1);
          assert.ok(notices[0].includes(failed), notices[0]);
          assert.match(notices[0], snapshot ? /Using the last valid/ : /discovery paused/);
          assert.equal(readFileSync(failed, "utf8"), "{");
        } else assert.deepEqual(notices, []);
      }
      for (const failed of [config, project]) {
        write(config, validGlobal);
        write(project, validProject);
        write(failed, "{");
        await session.reload();
        await check(failed === config ? projects : globals, failed);
        assert.deepEqual(loader.getExtensions().errors, []);
        const name = failed === config ? "local-demo" : "project-demo";
        await session.prompt(`/skill:${name} test`);
        assert.ok(lastMessage.includes(`Body of ${name}`));
        if (entry === "visibility") assert.ok(!listedSkills(prompt).includes(name));
        write(failed, failed === config ? validGlobal : validProject);
        await check([...globals, ...projects]);
        write(failed, "{");
        await check([...globals, ...projects], failed, true);
        rmSync(failed);
        await check([...globals, ...projects, name]);
        write(failed, "{");
        await check(failed === config ? projects : globals, failed);
      }
    }
    assert.deepEqual(errors, []);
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
      assert.equal(process.env.PATH, originalPath);
      assert.doesNotMatch(prompt, /skill-manager/);
      assert.equal(session.extensionRunner.getCommand("skill-visibility"), undefined);
      assert.equal(session.extensionRunner.getFlags().has("skill-visibility"), false);
      assert.equal(session.extensionRunner.getFlags().has("skill-manager"), false);
      assert.equal(session.extensionRunner.getCommand("skill-manager"), undefined);
      if (entry === "visibility") {
        assert.equal(session.getToolDefinition("skill_select"), undefined);
        assert.doesNotMatch(prompt, /default-demo/);
      } else {
        assert.match(prompt, /<name>default-demo<\/name>/);
        assert.deepEqual((await search({ query: "default-demo" })).names, ["default-demo"]);
        assert.deepEqual((await search({ query: "native-hidden" })).names, []);
      }
    }
  });
});
