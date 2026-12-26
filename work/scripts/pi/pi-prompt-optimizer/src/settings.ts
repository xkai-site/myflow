import { getSupportedThinkingLevels, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
  type ExtensionContext, ExtensionEditorComponent, getAgentDir, keyHint, ModelRegistry, ModelRuntime,
  ModelSelectorComponent, rawKeyHint, ThinkingSelectorComponent,
} from "@earendil-works/pi-coding-agent";
import { Editor, isKeyRelease, isKeyRepeat, type KeyId, matchesKey, Text } from "@earendil-works/pi-tui";
import { readInstruction, repairSettings, saveInstruction, settingsForEdit, updateSettings } from "./config.ts";
import type { Draft } from "./draft.ts";
import { OptimizationError } from "./errors.ts";
import { resolveOptimizerModel, saveModel } from "./model.ts";
import { defaultShortcuts, keyLabel, parseShortcut, shortcutFields, shortcuts } from "./shortcuts.ts";

type SettingsDraft = Pick<Draft, "shortcuts" | "setShortcuts" | "tui">;

function selectModel(ctx: ExtensionContext, current: ExtensionContext["model"]) {
  // 与 pi-usage-openai 一样，仅在需要宿主原生 runtime 时检查其身份。
  // Pi 1.10 的选择器要求完整的 ModelRuntime，而扩展上下文只公开 ModelRegistry。
  const registry = ctx.modelRegistry;
  const runtime: unknown = Reflect.get(registry, "runtime");
  if (!(registry instanceof ModelRegistry) || !(runtime instanceof ModelRuntime)) {
    throw new OptimizationError("Model picker unavailable in this Pi version. Set model in prompt-optimizer/settings.json.");
  }
  return ctx.ui.custom<ExtensionContext["model"]>((tui, _theme, _keys, done) =>
    new ModelSelectorComponent(tui, current, runtime, ctx.scopedModels, done, () => done(undefined)),
    { overlay: true },
  );
}

function enableGuidelineClear(draft: SettingsDraft, clearKey: KeyId) {
  // Pi 的交互渲染器提供焦点查询，但公共 TUI 接口不保证所有宿主都有此方法。
  const { tui } = draft;
  if (!("getFocusedComponent" in tui) || typeof tui.getFocusedComponent !== "function") return;
  const dialog: unknown = tui.getFocusedComponent();
  if (!(dialog instanceof ExtensionEditorComponent) || draft.shortcuts.conflict("clearKey", clearKey)) return;

  const editor = dialog.children.find(child => child instanceof Editor);
  if (!editor) return;
  const hint = `${rawKeyHint(clearKey, "clear")}  ${keyHint("tui.editor.undo", "undo")}`;
  dialog.children.splice(dialog.children.indexOf(editor) + 1, 0, new Text(hint, 1, 0));
  const native = dialog.handleInput.bind(dialog);
  dialog.handleInput = data => {
    if (!matchesKey(data, clearKey)) return native(data);
    if (!isKeyRelease(data) && !isKeyRepeat(data)) editor.setText("");
  };
}

async function editGuidelines(ctx: ExtensionContext, dir: string, draft: SettingsDraft, clearKey: KeyId = defaultShortcuts.clearKey) {
  const original = await readInstruction(dir);
  // ui.editor 同步打开原生对话框。只增强这一次编辑，保留 Pi 的外部编辑器设置和主草稿。
  const editing = ctx.ui.editor("Editing guidelines · Optimization.md", original.trim());
  enableGuidelineClear(draft, clearKey);
  const text = await editing;
  if (text !== undefined && text !== original.trim()) await saveInstruction(dir, original, text);
}

export async function optimizerSettings(ctx: ExtensionContext, draft: SettingsDraft) {
  const { ui } = ctx;
  const dir = getAgentDir();
  const guidelines = "Guidelines  Optimization.md";
  while (true) {
    try {
      const snapshot = await settingsForEdit(dir);
      if (!snapshot.settings) {
        const repair = "Repair prompt-optimizer/settings.json";
        const options = snapshot.raw === undefined ? [guidelines] : [repair, guidelines];
        const choice = await ui.select(snapshot.error, options);
        if (choice === undefined) return;
        if (choice === guidelines) {
          await editGuidelines(ctx, dir, draft);
        } else if (snapshot.raw !== undefined) {
          const text = await ui.editor(repair, snapshot.raw);
          if (text !== undefined && text !== snapshot.raw) {
            draft.setShortcuts(await repairSettings(dir, snapshot.raw, text));
          }
        }
        continue;
      }

      let config = snapshot.settings;
      let title = "Prompt optimizer";
      let model: ExtensionContext["model"];
      try {
        const resolved = await resolveOptimizerModel(ctx, config);
        config = resolved.settings;
        model = resolved.model;
      } catch (error) {
        // 主会话也没有可用模型时，仍允许用户手动选择模型或编辑其他设置。
        if (!(error instanceof OptimizationError)) throw error;
        title = error.message;
      }
      const keys = shortcuts(config);
      const items = {
        model: `Model       ${config.model ?? "unset"}`,
        thinking: `Thinking    ${config.thinking ?? "unset"}`,
        guidelines,
        refineKey: `Refine      ${keyLabel(keys.refineKey)}`,
        undoKey: `Undo        ${keyLabel(keys.undoKey)}`,
        clearKey: `Clear       ${keyLabel(keys.clearKey)}`,
      };
      const choice = await ui.select(title, Object.values(items));
      if (choice === undefined) return;
      if (choice === items.model) {
        const selected = await selectModel(ctx, model);
        if (selected) await saveModel(ctx, config, selected, config.thinking ?? ctx.thinkingLevel);
      } else if (choice === items.thinking) {
        const current = config.thinking;
        if (!model || !current) {
          ui.notify("Select an available model first.", "warning");
          continue;
        }
        const levels = getSupportedThinkingLevels(model);
        const thinking = await ui.custom<ModelThinkingLevel | undefined>((_tui, _theme, _keys, done) =>
          new ThinkingSelectorComponent(current, levels, done, () => done(undefined), done),
          { overlay: true },
        );
        if (thinking !== undefined) await updateSettings(dir, config, { model: config.model, thinking });
      } else if (choice === guidelines) {
        await editGuidelines(ctx, dir, draft, keys.clearKey);
      } else {
        const field = shortcutFields.find(field => items[field] === choice);
        if (!field) continue;
        const fallback = defaultShortcuts[field];
        const input = await ui.input(`${choice} · Type a key (Alt+U, Ctrl+R, F8) or leave blank for ${keyLabel(fallback)}`);
        if (input === undefined) continue;
        const key = input.trim() ? parseShortcut(input) : fallback;
        const conflict = draft.shortcuts.conflict(field, key);
        if (conflict) throw new OptimizationError(conflict);
        // 新绑定也不能占用其他操作的默认键，即使该默认值没有写入配置文件。
        shortcuts({ ...keys, [field]: key });
        draft.setShortcuts(await updateSettings(dir, config, { [field]: key === fallback ? undefined : key }));
      }
    } catch (error) {
      ui.notify(error instanceof OptimizationError ? error.message : "Cannot load or save optimizer settings.", "error");
      if (!(error instanceof OptimizationError)) return;
    }
  }
}
