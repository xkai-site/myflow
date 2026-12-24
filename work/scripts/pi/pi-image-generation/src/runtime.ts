import {
	createModels, createProvider,
	type AssistantImages, type ImageContent, type ImageApi, type ImagesContext,
	type ImageModel, type ImagesOptions, type TextContent,
} from "@earendil-works/pi-ai";
import { executeImage } from "./execution.ts";
import { generateOpenAICodexImages } from "./openai-codex-images.ts";
import { sanitizeError } from "./http.ts";
import type { DiagnosticWriter } from "./diagnostics.ts";
import { assertNoUnimplementedNativeOptions, normalizeImageOutput, type ImageConfig, type ImageModelConfig, type ImageProviderConfig } from "./model-config.ts";
import type { ResolvedImageAuth } from "./credentials.ts";
import type { GenerationOutcome, ResolvedImageCommand } from "./types.ts";

export function createRuntimeImagesModels(config: ImageConfig, provider: ImageProviderConfig, baseUrl: string, onDiagnostic?: DiagnosticWriter) {
	// Keep this image-only collection local; account settings still resolve auth per request.
	const models = createModels();
	models.setProvider(createProvider({
		id: provider.id,
		name: provider.name,
		auth: { apiKey: { name: "Credentials resolved by image account settings", resolve: async () => ({ auth: {} }) } },
		models: config.models.filter((model) => model.provider === provider.id && model.enabled !== false).map((model): ImageModel<ImageApi> => ({
			type: "image",
			id: model.id, name: model.name, provider: provider.id, api: provider.adapter, baseUrl,
			input: model.tasks.includes("edit") ? ["text", "image"] : ["text"],
			output: ["image", "text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		})),
		images: {
			[provider.adapter]: {
				generateImages: (model, context, options) => generateRuntimeImages(model, context, options, config.models.find((item) => item.provider === model.provider && item.id === model.id)!, onDiagnostic),
			},
		},
	}));
	return models;
}

export async function generateAndSave(
	_config: ImageConfig,
	command: ResolvedImageCommand,
	inputImages: readonly ImageContent[],
	cwd: string,
	resolveAuth: () => Promise<ResolvedImageAuth>,
	signal: AbortSignal,
	fetch?: typeof globalThis.fetch,
): Promise<GenerationOutcome> {
	return executeImage(command, inputImages, cwd, () => resolveAuthUnlessAborted(resolveAuth, signal), signal, fetch);
}

/** Only the SDK helper can abandon a pending authorization; the worker awaits its state write. */
async function resolveAuthUnlessAborted(resolve: () => Promise<ResolvedImageAuth>, signal: AbortSignal): Promise<ResolvedImageAuth> {
	signal.throwIfAborted();
	let onAbort!: () => void;
	const aborted = new Promise<never>((_resolve, reject) => {
		onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
	});
	try {
		return await Promise.race([Promise.resolve().then(() => { signal.throwIfAborted(); return resolve(); }), aborted]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

async function generateRuntimeImages(
	model: ImageModel<ImageApi>, context: ImagesContext, options: ImagesOptions | undefined, modelConfig: ImageModelConfig, onDiagnostic?: DiagnosticWriter,
): Promise<AssistantImages> {
	const output: AssistantImages = { api: model.api, provider: model.provider, model: model.id, output: [], stopReason: "stop", timestamp: Date.now() };
	try {
		if (!options?.apiKey) throw new Error("No credential for image provider");
		assertNoUnimplementedNativeOptions(options.metadata ?? {});
		if (options.metadata?.outputFormat === "gif" || options.metadata?.frameCount !== undefined || options.metadata?.frameDurationMs !== undefined) throw new Error("GIF is a file-only output; use generateAndSave, not Pi ImageContent");
		if (options.metadata?.outputFormat === "svg") throw new Error("SVG is a file-only output; use generateAndSave, not Pi ImageContent");
		const size = options.metadata?.size;
		if (typeof size !== "string") throw new Error("Image size must be resolved from model configuration");
		const quality = options.metadata?.quality;
		const complexity = options.metadata?.complexity;
		const imageOutput = normalizeImageOutput(modelConfig, {
			background: metadataString(options.metadata?.background, "--background"),
			outputFormat: metadataString(options.metadata?.outputFormat, "--format"),
		});
		const result = await generateOpenAICodexImages({
			apiKey: options.apiKey, baseUrl: model.baseUrl, model: model.id,
			prompt: context.input.filter((block): block is TextContent => block.type === "text").map((block) => block.text).join("\n").trim(),
			images: context.input.filter((block): block is ImageContent => block.type === "image"),
			size, quality: typeof quality === "string" ? quality : undefined,
			complexity: typeof complexity === "string" ? complexity : undefined,
			modelConfig, ...imageOutput,
			headers: options.headers, signal: options.signal, fetch: options.fetch, onDiagnostic,
		});
		output.output.push(...result.texts.map((text) => ({ type: "text" as const, text })), ...result.images.map((image) => ({ type: "image" as const, ...image })));
		if (result.responseId !== undefined) output.responseId = result.responseId;
	} catch (error) {
		output.stopReason = options?.signal?.aborted ? "aborted" : "error";
		output.errorMessage = sanitizeError(error instanceof Error ? error.message : "Image generation failed", options?.apiKey ? [options.apiKey] : []);
	}
	return output;
}

function metadataString(value: unknown, flag: string): string | undefined {
	if (value !== undefined && typeof value !== "string") throw new Error(`${flag} must be a configured string value`);
	return value as string | undefined;
}
