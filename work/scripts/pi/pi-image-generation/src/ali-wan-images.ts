import { assertNoUnimplementedNativeOptions } from "./model-config.ts";
import { detectImage } from "./image-files.ts";
import { requireImageEndpoint } from "./credentials.ts";
import { downloadImage, mergeHeaders, requestImageJson } from "./http.ts";
import type { ImageTransportOptions, ImageTransportResult } from "./types.ts";

const MAX_JSON_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;

export interface AliWanRequest {
	url: string;
	headers: Headers;
	body: Record<string, unknown>;
}

export function buildAliWanRequest(options: ImageTransportOptions): AliWanRequest {
	assertNoUnimplementedNativeOptions(options);
	if (options.outputFormat === "gif" || options.frameCount !== undefined || options.frameDurationMs !== undefined) throw new Error("GIF is not supported by this adapter");
	if (options.outputFormat === "svg") throw new Error("SVG is not supported by this adapter");
	const content: Array<Record<string, string>> = options.images.map((image) => ({
		image: `data:${image.mimeType};base64,${image.data}`,
	}));
	content.push({ text: options.prompt });
	return {
		url: `${requireImageEndpoint(options.baseUrl, "ali-wan-images")}/services/aigc/multimodal-generation/generation`,
		headers: mergeHeaders(options.headers, {
			Authorization: `Bearer ${options.apiKey}`,
			Accept: "application/json",
			"Content-Type": "application/json",
			"User-Agent": "pi-image-generation/0.1.0",
		}),
		body: {
			model: options.model,
			input: {
				messages: [{ role: "user", content }],
			},
			parameters: {
				size: options.size,
				n: 1,
				watermark: false,
				enable_sequential: false,
			},
		},
	};
}

export async function generateAliWanImages(options: ImageTransportOptions): Promise<ImageTransportResult> {
	const request = buildAliWanRequest(options);
	const secrets = [options.apiKey, options.prompt, ...options.images.map((image) => image.data), ...Object.values(options.headers ?? {}).filter((value): value is string => value !== null)];
	const payload = await requestImageJson(request.url, {
		method: "POST",
		redirect: "error",
		headers: request.headers,
		body: JSON.stringify(request.body),
		signal: options.signal,
	}, MAX_JSON_RESPONSE_BYTES, {
		fetch: options.fetch, operation: options.images.length ? "edit" : "generate",
		secrets, onDiagnostic: options.onDiagnostic, model: options.model,
	});
	const { imageUrls, texts, responseId } = parseAliWanResponse(payload);
	if (imageUrls.length === 0) throw new Error("ALI Token Plan returned no image URLs");
	if (imageUrls.length !== 1) throw new Error("ALI Token Plan returned an unexpected image count; no automatic retry");

	options.signal?.throwIfAborted();
	const downloaded = await downloadImage(imageUrls[0], {
		signal: options.signal,
		fetch: options.fetch,
		maxBytes: MAX_IMAGE_BYTES,
		secrets, onDiagnostic: options.onDiagnostic, model: options.model,
	});
	const { bytes, contentType } = downloaded;
	const detected = detectImage(bytes);
	if (!detected) throw new Error("ALI Token Plan returned an unsupported image format");
	if (contentType && normalizeMimeType(contentType) !== detected.mimeType) {
		throw new Error("ALI Token Plan image MIME type does not match its file signature");
	}
	const image = { data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64"), mimeType: detected.mimeType };
	return { images: [image], texts, responseId };
}

export function parseAliWanResponse(payload: unknown): {
	imageUrls: string[];
	texts: string[];
	responseId?: string;
} {
	if (!payload || typeof payload !== "object") throw new Error("ALI Token Plan returned an invalid response");
	const root = payload as Record<string, unknown>;
	const output = root.output;
	if (!output || typeof output !== "object") throw new Error("ALI Token Plan response is missing output");
	const choices = (output as Record<string, unknown>).choices;
	if (!Array.isArray(choices)) throw new Error("ALI Token Plan response is missing choices");
	const imageUrls: string[] = [];
	const texts: string[] = [];

	for (const choice of choices) {
		if (!choice || typeof choice !== "object") continue;
		const message = (choice as Record<string, unknown>).message;
		if (!message || typeof message !== "object") continue;
		const content = (message as Record<string, unknown>).content;
		if (!Array.isArray(content)) continue;
		for (const item of content) {
			if (!item || typeof item !== "object") continue;
			const block = item as Record<string, unknown>;
			if (typeof block.image === "string" && block.image) imageUrls.push(block.image);
			if (typeof block.text === "string" && block.text.trim()) texts.push(block.text.trim());
		}
	}
	return {
		imageUrls,
		texts,
		responseId: typeof root.request_id === "string" ? root.request_id : undefined,
	};
}

function normalizeMimeType(mimeType: string): string {
	const normalized = mimeType.split(";", 1)[0].trim().toLowerCase();
	return normalized === "image/jpg" ? "image/jpeg" : normalized;
}
