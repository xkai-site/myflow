import { clampThinkingLevel, getSupportedThinkingLevels, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import { type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { type Settings, updateSettings } from "./config.ts";
import { OptimizationError } from "./errors.ts";

type Model = NonNullable<ExtensionContext["model"]>;

function modelId(model: Model) {
  return `${model.provider}/${model.id}`;
}

// find 也会返回缺少凭据的模型。按 provider 查可用列表，查询失败不等于模型失效。
async function availableModel(ctx: ExtensionContext, id: string, signal?: AbortSignal) {
  const registry = ctx.modelRegistry;
  const provider = id.slice(0, id.indexOf("/"));
  try {
    const models = await registry.getAvailableOfType("chat", provider, { signal });
    const model = models.find(candidate => modelId(candidate) === id);
    if (model || !registry.getError()) return model;
  } catch {
    signal?.throwIfAborted();
  }
  throw new OptimizationError(`Cannot verify availability of ${id}. Check Pi's model registry and retry.`);
}

export async function saveModel(
  ctx: ExtensionContext,
  base: Settings,
  model: Model,
  requested: ModelThinkingLevel | undefined,
  replacing = false,
) {
  const id = modelId(model);
  if (requested === undefined) throw new OptimizationError("No session thinking level available. Set Thinking in Pi first.");
  const thinking = clampThinkingLevel(model, requested);
  if (!getSupportedThinkingLevels(model).includes(thinking)) {
    throw new OptimizationError(`No supported thinking level for ${id}. Select another model in /optimizer-settings.`);
  }
  if (base.model === id && base.thinking === thinking) return { model, thinking, settings: base };

  const settings = await updateSettings(getAgentDir(), base, { model: id, thinking });
  if (replacing) {
    ctx.ui.notify(`Optimizer model unavailable: ${base.model} → ${id}. Thinking: ${base.thinking ?? "unset"} → ${thinking}.`, "warning");
  } else if (base.thinking && base.thinking !== thinking) {
    ctx.ui.notify(`Unsupported optimizer thinking for ${id}: ${base.thinking} → ${thinking}.`, "warning");
  }
  return { model, thinking, settings };
}

export async function resolveOptimizerModel(
  ctx: ExtensionContext,
  base: Settings,
  session: Pick<ExtensionContext, "model" | "thinkingLevel"> = ctx,
  signal?: AbortSignal,
) {
  const { model, thinkingLevel } = session;
  if (base.model) {
    const configured = await availableModel(ctx, base.model, signal);
    if (configured) return saveModel(ctx, base, configured, base.thinking ?? thinkingLevel);
  }

  const sessionModelId = model && modelId(model);
  const replacement = sessionModelId && sessionModelId !== base.model
    ? await availableModel(ctx, sessionModelId, signal)
    : undefined;
  if (!replacement) {
    const reason = base.model ? `Optimizer model ${base.model} is unavailable. ` : "";
    throw new OptimizationError(`${reason}No available session model. Select one in /optimizer-settings or /model.`);
  }
  // 仅缺模型时保留已有强度；模型失效时整对替换，不能沿用失效模型的强度。
  const replacing = base.model !== undefined;
  const requested = replacing ? thinkingLevel : base.thinking ?? thinkingLevel;
  return saveModel(ctx, base, replacement, requested, replacing);
}
