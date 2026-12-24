import { getSupportedThinkingLevels, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
  type ExtensionContext, getAgentDir, ModelRegistry, ModelRuntime, ModelSelectorComponent, ThinkingSelectorComponent,
} from "@earendil-works/pi-coding-agent";
import { readInstruction, repairSettings, saveInstruction, settingsForEdit, updateSettings } from "./config.ts";
import type { Draft } from "./draft.ts";
import { OptimizationError } from "./errors.ts";
import { resolveOptimizerModel, saveModel } from "./model.ts";
import { defaultShortcuts, keyLabel, parseShortcut, shortcuts } from "./shortcuts.ts";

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

async function editGuidelines(ctx: ExtensionContext, dir: string) {
  const original = await readInstruction(dir);
  const text = await ctx.ui.editor("Editing guidelines · Optimization.md", original.trim());
  if (text !== undefined && text !== original.trim()) await saveInstruction(dir, original, text);
}

export async function optimizerSettings(ctx: ExtensionContext, draft: Pick<Draft, "shortcuts" | "setShortcuts">) {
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
          await editGuidelines(ctx, dir);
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
      const { refineKey, undoKey } = shortcuts(config);
      const items = {
        model: `Model       ${config.model ?? "unset"}`,
        thinking: `Thinking    ${config.thinking ?? "unset"}`,
        guidelines,
        refineKey: `Refine      ${keyLabel(refineKey)}`,
        undoKey: `Undo        ${keyLabel(undoKey)}`,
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
        await editGuidelines(ctx, dir);
      } else if (choice === items.refineKey || choice === items.undoKey) {
        const field = choice === items.refineKey ? "refineKey" : "undoKey";
        const fallback = defaultShortcuts[field];
        const input = await ui.input(`${choice} · Type a key (Alt+U, Ctrl+R, F8) or leave blank for ${keyLabel(fallback)}`);
        if (input === undefined) continue;
        const key = input.trim() ? parseShortcut(input) : fallback;
        const conflict = draft.shortcuts.conflict(field, key);
        if (conflict) throw new OptimizationError(conflict);
        draft.setShortcuts(await updateSettings(dir, config, { [field]: key === fallback ? undefined : key }));
      }
    } catch (error) {
      ui.notify(error instanceof OptimizationError ? error.message : "Cannot load or save optimizer settings.", "error");
      if (!(error instanceof OptimizationError)) return;
    }
  }
}
