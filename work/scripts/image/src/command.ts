import { assertModelEnabled, isRetiredSelector, normalizeNativeOutput, normalizeModelSize, sizeForOutput, type ImageConfig, type ImageModelConfig, type ImageProviderConfig } from "./model-config.ts";
import type { ParsedImageCommand, ResolvedImageCommand } from "./types.ts";

// CLI 的 argv 已经由 shell 分词，不要再次解释路径、引号或反斜杠。
export function parseImageArgs(tokens: readonly string[], config: ImageConfig): ParsedImageCommand {
	// An unknown first word is normally a prompt for the default model. Never reroute an old selector.
	if (tokens.length && isRetiredSelector(tokens[0], config)) {
		throw new Error("This image model has been retired. Choose a model from image generate --help, or use image generate -- <prompt> for literal text. No request sent.");
	}
	let modelKey: string | undefined;
	let requestId: string | undefined;
	let size: string | undefined;
	let quality: string | undefined;
	let complexity: string | undefined;
	let outputFormat: string | undefined;
	let background: string | undefined;
	let markupPath: string | undefined;
	const referencePaths: string[] = [];
	const animation: { frameCount?: number; frameDurationMs?: number } = {};
	let help = false;
	const prompt: string[] = [];
	let parseOptions = true;

	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index];
		if (index === 0 && config.models.some((model) => model.key === token)) {
			modelKey = token;
			continue;
		}
		if (parseOptions && token === "--") {
			parseOptions = false;
			continue;
		}
		if (parseOptions && (token === "--help" || token === "-h")) {
			help = true;
			continue;
		}
		if (!parseOptions || !token.startsWith("--")) {
			prompt.push(token);
			continue;
		}

		const flag = token.split("=", 1)[0];
		const takeValue = (requirement = "a value"): string => {
			const separate = token === flag;
			const value = separate ? tokens[index + 1] : token.slice(flag.length + 1);
			if (!value?.trim() || value.startsWith("--") || (separate && value === "-h")) {
				throw new Error(`${flag} requires ${requirement}`);
			}
			if (separate) index++;
			return value;
		};
		switch (flag) {
			case "--request-id":
				if (requestId !== undefined) throw new Error(`${flag} must not be repeated`);
				requestId = takeValue();
				break;
			case "--size":
				if (size !== undefined) throw new Error(`${flag} must not be repeated`);
				size = takeValue();
				break;
			case "--quality":
				if (quality !== undefined) throw new Error(`${flag} must not be repeated`);
				quality = takeValue();
				break;
			case "--complexity":
				if (complexity !== undefined) throw new Error(`${flag} must not be repeated`);
				complexity = takeValue();
				break;
			case "--format":
				if (outputFormat !== undefined) throw new Error(`${flag} must not be repeated`);
				outputFormat = takeValue();
				break;
			case "--background":
				if (background !== undefined) throw new Error(`${flag} must not be repeated`);
				background = takeValue();
				break;
			case "--frame-count":
			case "--frame-duration-ms": {
				const key = flag === "--frame-count" ? "frameCount" : "frameDurationMs";
				if (animation[key] !== undefined) throw new Error(`${flag} must not be repeated`);
				const value = takeValue("an integer value");
				if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error(`${flag} requires an integer value`);
				animation[key] = Number(value);
				break;
			}
			case "--markup":
				if (markupPath !== undefined) throw new Error(`${flag} must not be repeated`);
				markupPath = takeValue("a file path");
				break;
			case "--image":
				if (referencePaths.length >= 100) throw new Error("Too many reference image paths");
				referencePaths.push(takeValue("a file path"));
				break;
			default:
				throw new Error("Unknown image generate option; use image generate --help");
		}
	}

	return { modelKey, ...(requestId !== undefined ? { requestId } : {}), prompt: prompt.join(" ").trim(), size, quality, complexity, outputFormat, background, ...animation,
		...(referencePaths.length ? { referencePaths } : {}), ...(markupPath !== undefined ? { markupPath } : {}), help };
}

export function resolveImageCommand(
	command: ParsedImageCommand,
	model: ImageModelConfig,
	imageCount: number,
	config: ImageConfig,
): ResolvedImageCommand {
	if (command.help) throw new Error("Handle help before command resolution");
	assertModelEnabled(model);
	if (!command.prompt.trim()) throw new Error("Image prompt must not be empty");
	if (command.prompt.length > model.prompt.maxChars) throw new Error(`Prompt exceeds ${model.prompt.maxChars} characters`);
	if (imageCount && command.referencePaths?.length) throw new Error("Do not combine image attachments with --image paths");
	imageCount += command.referencePaths?.length ?? 0;
	if (!Number.isSafeInteger(imageCount) || imageCount < 0 || imageCount > model.inputImages.maximum) {
		throw new Error(`Model accepts at most ${model.inputImages.maximum} reference images`);
	}
	const task = imageCount > 0 ? "edit" : "generate";
	if (!model.tasks.includes(task)) throw new Error(`Model does not support ${task}`);
	const providerConfig = config.providers.find((provider) => provider.id === model.provider);
	if (!providerConfig) throw new Error("Model provider is not configured");
	if (!model.quality && command.quality !== undefined) throw new Error("--quality is not supported by this model");
	const quality = command.quality ?? model.quality?.default;
	if (quality !== undefined && !model.quality?.options.some((option) => option.value === quality)) {
		throw new Error("Quality must be one of the configured model options");
	}
	if (!model.complexity && command.complexity !== undefined) throw new Error("--complexity is not supported by this model");
	const complexity = command.complexity ?? model.complexity?.default;
	if (complexity !== undefined && !model.complexity?.options.some((option) => option.value === complexity)) {
		throw new Error("Complexity must be one of the configured model options");
	}
	const imageOutput = normalizeNativeOutput(model, command, task);
	return { ...command, modelKey: model.key, provider: providerConfig.id, model: model.id, modelConfig: model, providerConfig,
		size: normalizeModelSize(sizeForOutput(model, task, imageOutput.outputFormat), command.size), quality, complexity, ...imageOutput };
}

export function defaultModelKey(available: readonly ImageProviderConfig[]): string {
	if (!available.length) throw new Error("No image account configured");
	if (available.length > 1) throw new Error("Multiple image accounts configured; specify a model key from image generate --help");
	const key = available[0].defaultModel;
	if (!key) throw new Error("The default image model has been retired. Specify a model key from image generate --help or update models.jsonc.");
	return key;
}
