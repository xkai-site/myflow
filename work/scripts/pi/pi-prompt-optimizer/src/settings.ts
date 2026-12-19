import { clampThinkingLevel, getSupportedThinkingLevels, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
  type ExtensionContext, getAgentDir, ModelRegistry, ModelRuntime, ModelSelectorComponent, ThinkingSelectorComponent,
} from "@earendil-works/pi-coding-agent";
import { readInstruction, repairSettings, saveInstruction, settingsForEdit, updateSetting } from "./config.ts";
import type { Draft } from "./draft.ts";
import { OptimizationError } from "./errors.ts";
import { resolveModel } from "./optimize.ts";
import { defaultShortcuts, keyLabel, parseShortcut, shortcuts } from "./shortcuts.ts";

function selectModel(ctx: ExtensionContext, current: ExtensionContext["model"]) {
  // 与 pi-usage-openai 一样，仅在需要宿主原生 runtime 时检查其身份。
  // Pi 1.10 的选择器要求完整的 ModelRuntime，而扩展上下文只公开 ModelRegistry。
  const registry = ctx.modelRegistry;
  const runtime: unknown = Reflect.get(registry, "runtime");
  if (!(registry instanceof ModelRegistry) || !(runtime instanceof ModelRuntime)) {
    throw new OptimizationError("Model picker unavailable in this Pi version. Set model in prompt-optimizer/settings.json.");
  }
  return ctx.ui.custom<string | undefined>((tui, _theme, _keys, done) =>
    new ModelSelectorComponent(tui, current, runtime, ctx.scopedModels,
      model => done(`${model.provider}/${model.id}`), () => done(undefined)),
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

      const config = snapshot.settings;
      const model = resolveModel(ctx, config.model);
      const requested = config.thinking ?? "off";
      const effective = model ? clampThinkingLevel(model, requested) : requested;
      const modelLabel = config.model ?? `Session${model ? ` (${model.id})` : ""}`;
      const { refineKey, undoKey } = shortcuts(config);
      const items = {
        model: `Model       ${modelLabel}${model ? "" : " (unavailable)"}`,
        thinking: `Thinking    ${requested}${requested === effective ? "" : ` (using ${effective})`}`,
        guidelines,
        refineKey: `Refine      ${keyLabel(refineKey)}`,
        undoKey: `Undo        ${keyLabel(undoKey)}`,
      };
      const resetModel = "Use session model";
      const choices = Object.values(items);
      if (config.model) choices.push(resetModel);
      const choice = await ui.select("Prompt optimizer", choices);
      if (choice === undefined) return;
      if (choice === items.model) {
        const selected = await selectModel(ctx, model);
        if (selected !== undefined) await updateSetting(dir, config, "model", selected);
      } else if (choice === resetModel) {
        await updateSetting(dir, config, "model", undefined);
      } else if (choice === items.thinking) {
        if (!model) {
          ui.notify("Select an available model first.", "warning");
          continue;
        }
        const levels = getSupportedThinkingLevels(model);
        const thinking = await ui.custom<ModelThinkingLevel | undefined>((_tui, _theme, _keys, done) =>
          new ThinkingSelectorComponent(effective, levels, done, () => done(undefined), done),
          { overlay: true },
        );
        if (thinking !== undefined) await updateSetting(dir, config, "thinking", thinking);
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
        draft.setShortcuts(await updateSetting(dir, config, field, key === fallback ? undefined : key));
      }
    } catch (error) {
      ui.notify(error instanceof OptimizationError ? error.message : "Cannot load or save optimizer settings.", "error");
      if (!(error instanceof OptimizationError)) return;
    }
  }
}
