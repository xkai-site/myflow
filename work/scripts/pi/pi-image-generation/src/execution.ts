import { MAX_TASK_REFERENCE_BYTES } from "./background/protocol.ts";
import { generateAliWanImages } from "./ali-wan-images.ts";
import { generateOpenAICodexImages } from "./openai-codex-images.ts";
import { loadInputImages, saveGeneratedImages, validateInputImages } from "./image-files.ts";
import { loadMarkupImage, prepareMarkupEdit } from "./markup.ts";
import { sanitizeError } from "./http.ts";
import { createDiagnosticWriter } from "./diagnostics.ts";
import { assertModelEnabled, normalizeModelSize, normalizeNativeOutput, sizeForOutput, type ImageProviderConfig } from "./model-config.ts";
import type { ResolvedImageAuth } from "./credentials.ts";
import type { GenerationOutcome, ImageTransportOptions, ImageTransportResult, InputImage, ResolvedImageCommand } from "./types.ts";

export type Transport = (options: ImageTransportOptions) => Promise<ImageTransportResult>;
export const TRANSPORTS: Record<ImageProviderConfig["adapter"], Transport> = {
	"openai-codex-images": generateOpenAICodexImages,
	"ali-wan-images": generateAliWanImages,
};

/** The executor does not load Pi, the model registry, or the user's Pi OAuth store. */
export async function executeImage(
	command: ResolvedImageCommand, inputImages: readonly InputImage[], cwd: string,
	resolveAuth: () => Promise<ResolvedImageAuth>, signal: AbortSignal, fetch?: typeof globalThis.fetch, taskId?: string,
): Promise<GenerationOutcome> {
	assertModelEnabled(command.modelConfig);
	if (command.model !== command.modelConfig.id || command.provider !== command.modelConfig.provider || command.provider !== command.providerConfig.id) {
		throw new Error("Image model/provider configuration mismatch");
	}
	signal.throwIfAborted();
	if (inputImages.length && command.referencePaths?.length) throw new Error("Do not combine image attachments with --image paths");
	const task = inputImages.length || command.referencePaths?.length ? "edit" : "generate";
	const imageOutput = normalizeNativeOutput(command.modelConfig, command, task);
	const size = normalizeModelSize(sizeForOutput(command.modelConfig, task, imageOutput.outputFormat), command.size);
	if (command.referencePaths?.length) inputImages = await loadInputImages(cwd, command.referencePaths, command.modelConfig.inputImages,
		taskId ? MAX_TASK_REFERENCE_BYTES : Infinity);
	validateInputImages(inputImages, command.modelConfig.inputImages);
	const { markupPath, referencePaths: _references, markup: inlineMarkup, ...transportCommand } = command;
	let markup = inlineMarkup;
	let images = inputImages;
	if (markup !== undefined || markupPath !== undefined) {
		markup ??= await loadMarkupImage(cwd, markupPath!, signal);
		({ images, markup } = await prepareMarkupEdit(command.modelConfig, images, markup, signal));
	}
	signal.throwIfAborted();
	// The worker persists its dispatch intent here. Await the write even when cancelled
	// so it can never race final state or continue after releasing the profile lock.
	const auth = await resolveAuth();
	signal.throwIfAborted();
	try {
		const result = await TRANSPORTS[command.providerConfig.adapter]({ ...transportCommand, ...imageOutput, ...auth,
			size, images, markup, signal, fetch, onDiagnostic: createDiagnosticWriter(cwd) });
		signal.throwIfAborted();
		if (taskId && result.images.length !== 1) throw new Error("Provider returned an unexpected image count; no automatic retry");
		const saved = await saveGeneratedImages(cwd, command.provider, command.model, result.images, signal, taskId);
		const createdAt = Date.now();
		return { entries: saved.map(image => ({ ...image, provider: command.provider, model: command.model, prompt: command.prompt, createdAt })), texts: result.texts };
	} catch (error) {
		throw new Error(sanitizeError(error instanceof Error ? error.message : "Image generation failed", [auth.apiKey]));
	}
}
