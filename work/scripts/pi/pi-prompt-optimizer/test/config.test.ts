import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { loadConfig, loadSettings, readInstruction, repairSettings, saveInstruction, settingsForEdit, updateSettings } from "../src/config.ts";
import { shortcuts } from "../src/shortcuts.ts";

async function profile(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "pi-prompt-config-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "prompt-optimizer"));
  return dir;
}

describe("profile settings", { concurrency: true }, () => {
  test("concurrent upgrades move both v0.1.0 files without changing their contents", async t => {
    const dir = await profile(t);
    const target = join(dir, "prompt-optimizer");
    await rm(target, { recursive: true });
    const raw = '{ "refineKey": "F8", "thinking": "high" }\r\n';
    await writeFile(join(dir, "prompt-optimizer.json"), raw);
    await writeFile(join(dir, "Optimization.md"), "保留术语\r\n");
    for (const config of await Promise.all([loadConfig(dir), loadConfig(dir)])) {
      assert.deepEqual(config, { refineKey: "f8", thinking: "high", instruction: "保留术语" });
    }
    assert.deepEqual(await readdir(dir), ["prompt-optimizer"]);
    assert.equal(await readFile(join(target, "settings.json"), "utf8"), raw);
    assert.equal(await readFile(join(target, "Optimization.md"), "utf8"), "保留术语\r\n");
  });

  test("migrate each file independently and never replace an existing file", async t => {
    const dir = await profile(t);
    await writeFile(join(dir, "prompt-optimizer.json"), "{");
    await writeFile(join(dir, "Optimization.md"), "old");
    await writeFile(join(dir, "prompt-optimizer", "Optimization.md"), "new");
    assert.equal((await settingsForEdit(dir)).raw, "{");
    await repairSettings(dir, "{", "{}");
    await writeFile(join(dir, "prompt-optimizer.json"), '{"thinking":"high"}');
    assert.deepEqual(await loadConfig(dir), { instruction: "new" });
    assert.equal(await readFile(join(dir, "Optimization.md"), "utf8"), "old");
    assert.equal(await readFile(join(dir, "prompt-optimizer.json"), "utf8"), '{"thinking":"high"}');
  });

  test("an unreadable legacy path does not silently initialize default guidelines", async t => {
    const dir = await profile(t);
    await mkdir(join(dir, "Optimization.md"));
    await assert.rejects(readInstruction(dir), /Optimization\.md/);
    assert.deepEqual(await readdir(join(dir, "prompt-optimizer")), []);
  });

  test("initialize the profile once and never overwrite a personal instruction", async t => {
    const dir = await profile(t);
    await rm(join(dir, "prompt-optimizer"), { recursive: true });
    const config = await loadConfig(dir);
    const file = join(dir, "prompt-optimizer", "Optimization.md");
    assert.match(config.instruction, /Preserve facts, examples, and constraints/);
    assert.equal((await readFile(file, "utf8")).trim(), config.instruction);
    await writeFile(file, "个人指令\r\n");
    assert.equal((await loadConfig(dir)).instruction, "个人指令");
    assert.equal(await readFile(file, "utf8"), "个人指令\r\n");
  });

  test("persist settings and instructions separately and reject invalid edits before replacing files", async t => {
    const dir = await profile(t);
    const settings = { model: "local/org/model", thinking: "medium" } as const;
    await updateSettings(dir, {}, settings);
    await saveInstruction(dir, await readInstruction(dir), "第一行\n第二行");
    await assert.rejects(updateSettings(dir, settings, { model: "invalid" }), /provider/);
    await assert.rejects(saveInstruction(dir, await readInstruction(dir), " \n"), /cannot be empty/);
    assert.deepEqual(await loadConfig(dir), { ...settings, instruction: "第一行\n第二行" });
    await updateSettings(dir, settings, { model: undefined });
    assert.deepEqual(await loadConfig(dir), { thinking: "medium", instruction: "第一行\n第二行" });
  });

  test("load shortcut defaults without creating an instruction and validate all three keys together", async t => {
    const dir = await profile(t);
    const file = join(dir, "prompt-optimizer", "settings.json");
    assert.deepEqual(shortcuts(await loadSettings(dir)), { refineKey: "alt+o", undoKey: "alt+z", clearKey: "alt+c" });
    await assert.rejects(readFile(join(dir, "prompt-optimizer", "Optimization.md")), { code: "ENOENT" });
    await writeFile(file, '{"refineKey":" Alt+U ","undoKey":"F12"}');
    const previous = await loadSettings(dir);
    assert.deepEqual(shortcuts(previous), { refineKey: "alt+u", undoKey: "f12", clearKey: "alt+c" });
    await assert.rejects(updateSettings(dir, previous, { refineKey: "f12" }), /different shortcuts/);
    await assert.rejects(updateSettings(dir, previous, { clearKey: "alt+u" }), /Clear and Refine/);
    await assert.rejects(updateSettings(dir, previous, { clearKey: "f12" }), /Clear and Undo/);
    assert.deepEqual(await loadSettings(dir), previous);
    await writeFile(file, '{"clearKey":" F8 "}');
    assert.deepEqual(await loadSettings(dir), { clearKey: "f8" });
    await writeFile(file, '{"clearKey":"ctrl+j"}');
    await assert.rejects(loadSettings(dir), /terminal key/);
    for (const key of [null, 1, "", "a", "enter", "tab+enter", "ctrl+m", "ctrl+i", "f13", "Alt+O"]) {
      await writeFile(file, JSON.stringify({ undoKey: key }));
      await assert.rejects(loadSettings(dir), /Alt or Ctrl|terminal key|different shortcuts/);
    }
  });

  test("an existing Alt+C main shortcut stays valid when upgrading without clearKey", async t => {
    const dir = await profile(t);
    for (const field of ["refineKey", "undoKey"] as const) {
      await writeFile(join(dir, "prompt-optimizer", "settings.json"), JSON.stringify({ [field]: "alt+c" }));
      const saved = await updateSettings(dir, await loadSettings(dir), { thinking: "off" });
      assert.equal(shortcuts(saved)[field], "alt+c");
      assert.equal(shortcuts(saved).clearKey, "alt+c");
      assert.equal(saved.clearKey, undefined);
    }
  });

  test("concurrent settings edits merge different fields but reject conflicting changes", async t => {
    const dir = await profile(t);
    const first = await loadSettings(dir);
    const second = await loadSettings(dir);
    await Promise.all([
      updateSettings(dir, first, { model: "local/optimizer" }),
      updateSettings(dir, second, { undoKey: "alt+u" }),
    ]);
    assert.deepEqual(await loadSettings(dir), { model: "local/optimizer", undoKey: "alt+u" });
    await assert.rejects(updateSettings(dir, second, { model: "local/other" }), /changed elsewhere/);
    const current = await loadSettings(dir);
    const attempts = await Promise.allSettled([
      updateSettings(dir, current, { thinking: "off" }),
      updateSettings(dir, current, { thinking: "high" }),
    ]);
    assert.equal(attempts.filter(result => result.status === "fulfilled").length, 1);
    assert.ok(attempts.some(result => result.status === "rejected" && /changed elsewhere/.test(result.reason.message)));
    assert.equal((await loadSettings(dir)).model, "local/optimizer");
  });

  test("a stale repair never mixes two model and thinking pairs or loses a shortcut edit", async t => {
    const dir = await profile(t);
    const initial = await updateSettings(dir, {}, { model: "local/old", thinking: "high" });
    await updateSettings(dir, initial, { refineKey: "f8" });
    const saved = await updateSettings(dir, initial, { model: "local/new", thinking: "high" });
    assert.deepEqual(saved, { model: "local/new", thinking: "high", refineKey: "f8" });
    await assert.rejects(updateSettings(dir, initial, { model: "local/old", thinking: "off" }), /model changed elsewhere/);
    assert.deepEqual(await loadSettings(dir), saved);
  });

  test("repair malformed settings only from the latest snapshot, without falling back at runtime", async t => {
    const dir = await profile(t);
    const file = join(dir, "prompt-optimizer", "settings.json");
    await writeFile(file, "{");
    const broken = await settingsForEdit(dir);
    assert.equal(broken.raw, "{");
    assert.match(broken.error!, /Invalid JSON/);
    await assert.rejects(loadConfig(dir), /Invalid JSON/);
    await assert.rejects(updateSettings(dir, {}, { thinking: "off" }), /Invalid JSON/);
    await assert.rejects(repairSettings(dir, "{", '{"model":"bad"}'), /provider/);
    assert.equal(await readFile(file, "utf8"), "{");
    await writeFile(file, '{"thinking":"high"}');
    await assert.rejects(repairSettings(dir, "{", "{}"), /changed elsewhere/);
    assert.deepEqual(await loadSettings(dir), { thinking: "high" });
  });

  test("empty guidelines stay editable, and concurrent changes are not overwritten", async t => {
    const dir = await profile(t);
    await writeFile(join(dir, "prompt-optimizer", "Optimization.md"), "");
    const original = await readInstruction(dir);
    assert.equal(original, "");
    await assert.rejects(loadConfig(dir), /cannot be empty/);
    await updateSettings(dir, {}, { thinking: "low" });
    await saveInstruction(dir, original, "new text");
    await assert.rejects(saveInstruction(dir, original, "stale"), /changed elsewhere/);
    assert.deepEqual(await loadConfig(dir), { thinking: "low", instruction: "new text" });
  });

  test("read overrides afresh, independently of the current directory", async t => {
    const dir = await profile(t);
    const file = join(dir, "prompt-optimizer", "Optimization.md");
    await writeFile(join(dir, "prompt-optimizer", "settings.json"), '{"model":"local/org/name","thinking":"medium"}');
    for (const instruction of ["第一次", "第二次\n\n保留换行"]) {
      await writeFile(file, `${instruction}\n`);
      assert.deepEqual(await loadConfig(dir), { model: "local/org/name", thinking: "medium", instruction });
    }
  });

  test("never silently fall back from empty or unreadable user instructions", async t => {
    const dir = await profile(t);
    const file = join(dir, "prompt-optimizer", "Optimization.md");
    await mkdir(file);
    await assert.rejects(loadConfig(dir), /Optimization\.md/);
    await rm(file, { recursive: true });
    await writeFile(file, "  \n ");
    await assert.rejects(loadConfig(dir), /Optimization\.md/);
  });

  for (const input of ["{", "null", "[]", '{"model":"missing-provider"}', '{"thinking":"none"}', '{"instruction":"inline"}']) {
    test(`reject bad JSON or invalid option: ${input}`, async t => {
      const dir = await profile(t);
      await writeFile(join(dir, "prompt-optimizer", "settings.json"), input);
      await assert.rejects(loadConfig(dir), /settings\.json|model|thinking/);
      assert.deepEqual(await readdir(join(dir, "prompt-optimizer")), ["settings.json"]);
    });
  }
});
