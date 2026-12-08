import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { GeneratedImage, InputImage, SavedImage } from "./types.ts";
import type { ImageLimits } from "./model-config.ts";
import { validateAnimatedGif } from "./gif.ts";
import { SVG_MAX_BYTES, validateStaticSvg } from "./svg.ts";
export const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
const ALLOWED_INPUT_MIME = new Set(["image/png", "image/jpeg", "image/webp", "image/bmp"]);

export interface DecodedImage {
	bytes: Buffer;
	mimeType: string;
	extension: "png" | "jpg" | "webp" | "bmp";
}

export function parseReferenceImagePaths(input: string): string[] {
	return input
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0)
		.map((line) => {
			const withoutAt = line.startsWith("@") ? line.slice(1).trim() : line;
			if (
				withoutAt.length >= 2 &&
				((withoutAt.startsWith('"') && withoutAt.endsWith('"')) ||
					(withoutAt.startsWith("'") && withoutAt.endsWith("'")))
			) {
				return withoutAt.slice(1, -1);
			}
			return withoutAt;
		});
}

export async function loadInputImages(
	cwd: string,
	filePaths: readonly string[],
	limits: ImageLimits,
	maxTotalBytes = Infinity,
): Promise<InputImage[]> {
	if (filePaths.length > limits.maximum) throw new Error(`Model accepts at most ${limits.maximum} reference images`);
	const images: InputImage[] = [];
	let totalBytes = 0;
	for (const [index, filePath] of filePaths.entries()) {
		const absolutePath = path.isAbsolute(filePath) ? path.normalize(filePath) : path.resolve(cwd, filePath);
		const file = await open(absolutePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)).catch(error => {
			if (error.code === "ENOENT") throw new Error(`Reference image ${index + 1} does not exist: ${filePath}`);
			if (error.code === "EISDIR") throw new Error(`Reference image ${index + 1} is not a file: ${filePath}`);
			throw error;
		});
		try {
			const stats = await file.stat();
			if (!stats.isFile()) throw new Error(`Reference image ${index + 1} is not a file: ${filePath}`);
			const maxBytes = limits.maxBytes;
			if (stats.size > maxBytes) throw new Error(`Reference image ${index + 1} exceeds the ${maxBytes} byte limit`);
			totalBytes += stats.size;
			if (totalBytes > maxTotalBytes) throw new Error(`Reference images exceed the ${maxTotalBytes} byte task budget`);
			// Read from the checked descriptor and detect growth instead of following a replaced path.
			const buffer = Buffer.alloc(stats.size + 1);
			let count = 0;
			while (count < buffer.length) {
				const { bytesRead } = await file.read(buffer, count, buffer.length - count, null);
				if (!bytesRead) break;
				count += bytesRead;
			}
			if (count !== stats.size) throw new Error(`Reference image ${index + 1} changed while reading`);
			const bytes = buffer.subarray(0, count);
			const detected = detectImage(bytes);
			if (!detected) throw new Error(`Reference image ${index + 1} has an unsupported file signature`);
			images.push({ data: bytes.toString("base64"), mimeType: detected.mimeType });
		} finally {
			await file.close();
		}
	}
	validateInputImages(images, limits);
	return images;
}

export function validateInputImages(images: readonly InputImage[], limits: ImageLimits): void {
	if (images.length > limits.maximum) throw new Error(`Model accepts at most ${limits.maximum} reference images`);
	const maxBytes = limits.maxBytes;
	for (const [index, image] of images.entries()) {
		if (!ALLOWED_INPUT_MIME.has(normalizeMimeType(image.mimeType)) || !limits.mimeTypes.includes(normalizeMimeType(image.mimeType))) {
			throw new Error(`Reference image ${index + 1} has unsupported MIME type: ${image.mimeType}`);
		}
		if (limits.maxDataUrlLength !== undefined && `data:${image.mimeType};base64,`.length + image.data.length > limits.maxDataUrlLength) {
			throw new Error(`Reference image ${index + 1} data URL exceeds the ${limits.maxDataUrlLength} character limit`);
		}
		const decoded = decodeImage(image.data, maxBytes);
		if (normalizeMimeType(image.mimeType) !== decoded.mimeType) {
			throw new Error(`Reference image ${index + 1} MIME type does not match its file signature`);
		}
	}
}

export function inputImageDataUrl(image: InputImage): string {
	return `data:${image.mimeType};base64,${image.data}`;
}

export function decodeGeneratedImage(image: GeneratedImage): DecodedImage {
	const decoded = decodeImage(image.data, MAX_OUTPUT_BYTES);
	const declaredMime = normalizeMimeType(image.mimeType);
	if (declaredMime && declaredMime !== decoded.mimeType) {
		throw new Error("Generated image MIME type does not match its file signature");
	}
	return decoded;
}

/** File-only vectors/animations never enter the raster input or SDK decoder. */
export function decodeGeneratedArtifact(image: GeneratedImage): { bytes: Buffer; mimeType: string; extension: string; kind?: "animation" | "vector" } {
	const bytes = decodePayload(image.data, normalizeMimeType(image.mimeType) === "image/svg+xml" ? SVG_MAX_BYTES : MAX_OUTPUT_BYTES);
	if (bytes.subarray(0, 6).toString("latin1") === "GIF87a" || bytes.subarray(0, 6).toString("latin1") === "GIF89a") {
		if (image.mimeType && normalizeMimeType(image.mimeType) !== "image/gif") throw new Error("Generated image MIME type does not match its file signature");
		validateAnimatedGif(bytes);
		return { bytes, mimeType: "image/gif", extension: "gif", kind: "animation" };
	}
	const detected = detectImage(bytes);
	if (!detected) {
		try { validateStaticSvg(bytes); }
		catch (error) { throw new Error(`Unsupported file signature or invalid SVG: ${(error as Error).message}`); }
		if (image.mimeType && normalizeMimeType(image.mimeType) !== "image/svg+xml") throw new Error("Generated image MIME type does not match SVG XML");
		return { bytes, mimeType: "image/svg+xml", extension: "svg", kind: "vector" };
	}
	if (image.mimeType && normalizeMimeType(image.mimeType) !== detected.mimeType) throw new Error("Generated image MIME type does not match its file signature");
	return { bytes, ...detected };
}

export function detectImage(bytes: Uint8Array): Omit<DecodedImage, "bytes"> | undefined {
	if (
		bytes.length >= 8 &&
		bytes[0] === 0x89 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x4e &&
		bytes[3] === 0x47 &&
		bytes[4] === 0x0d &&
		bytes[5] === 0x0a &&
		bytes[6] === 0x1a &&
		bytes[7] === 0x0a
	) {
		return { mimeType: "image/png", extension: "png" };
	}
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		return { mimeType: "image/jpeg", extension: "jpg" };
	}
	if (
		bytes.length >= 12 &&
		ascii(bytes, 0, 4) === "RIFF" &&
		ascii(bytes, 8, 12) === "WEBP"
	) {
		return { mimeType: "image/webp", extension: "webp" };
	}
	if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
		return { mimeType: "image/bmp", extension: "bmp" };
	}
	return undefined;
}

/** Container metadata only, NOT a decoded-pixel transparency test. Unknown/truncated => undefined. */
export function imageAlphaChannel(image: Pick<DecodedImage, "bytes" | "mimeType">): boolean | undefined {
	const bytes = image.bytes;
	if (image.mimeType === "image/jpeg" || image.mimeType === "image/bmp") return false;
	if (image.mimeType === "image/png") {
		if (bytes.length < 33 || ascii(bytes, 12, 16) !== "IHDR" || bytes.readUInt32BE(8) !== 13) return undefined;
		const colorType = bytes[25];
		if (colorType === 4 || colorType === 6) return true;
		if (![0, 2, 3].includes(colorType)) return undefined;
		for (let offset = 33; offset + 12 <= bytes.length;) {
			const length = bytes.readUInt32BE(offset);
			if (length > bytes.length - offset - 12) return undefined;
			const type = ascii(bytes, offset + 4, offset + 8);
			if (type === "tRNS" && length > 0) return true;
			if (type === "IEND" && length === 0) return false;
			offset += length + 12;
		}
	}
	if (image.mimeType === "image/webp") {
		if (bytes.length < 20 || bytes.readUInt32LE(4) + 8 !== bytes.length) return undefined;
		const type = ascii(bytes, 12, 16);
		const length = bytes.readUInt32LE(16);
		if (length > bytes.length - 20) return undefined;
		if (type === "VP8X" && length === 10) return (bytes[20] & 0x10) !== 0;
		if (type === "VP8L" && length >= 5 && bytes[20] === 0x2f) return (bytes[24] & 0x10) !== 0;
		if (type === "VP8 " && length >= 10) return false;
	}
	return undefined;
}

export async function saveGeneratedImages(
	cwd: string,
	provider: string,
	model: string,
	images: readonly GeneratedImage[],
	signal?: AbortSignal,
	taskId?: string,
): Promise<SavedImage[]> {
	signal?.throwIfAborted();
	if (images.length === 0) throw new Error("Provider returned no images");
	const outputDirectory = path.resolve(cwd, ".pi", "generated-images");
	await ensureSafeOutputDirectory(cwd, outputDirectory);
	const saved: SavedImage[] = [];

	try {
		for (const image of images) {
			signal?.throwIfAborted();
			const decoded = decodeGeneratedArtifact(image);
			const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
			const suffix = randomUUID().slice(0, 8);
			const filename = `${taskId ? `${taskId}-` : ""}${timestamp}-${safeSlug(provider)}-${safeSlug(model)}-${suffix}.${decoded.extension}`;
			const finalPath = path.join(outputDirectory, filename);
			const temporaryPath = path.join(outputDirectory, `.${filename}.${randomUUID()}.tmp`);
			try {
				await writeFile(temporaryPath, decoded.bytes, { flag: "wx", signal });
				signal?.throwIfAborted();
				await rename(temporaryPath, finalPath);
			} catch (error) {
				await rm(temporaryPath, { force: true }).catch(() => undefined);
				throw error;
			}
			saved.push({ path: finalPath, mimeType: decoded.mimeType, bytes: decoded.bytes.length, ...(decoded.kind ? { kind: decoded.kind } : {}) });
			// Cancellation can arrive while rename is in flight, including on the last image.
			signal?.throwIfAborted();
		}
		return saved;
	} catch (error) {
		for (const file of saved) await rm(file.path, { force: true }).catch(() => undefined);
		throw error;
	}
}

export async function readGeneratedImage(filePath: string, mimeType: string): Promise<GeneratedImage> {
	const bytes = await readFile(filePath);
	if (bytes.length > MAX_OUTPUT_BYTES) throw new Error("Generated image is too large to render");
	const detected = detectImage(bytes);
	if (!detected || detected.mimeType !== normalizeMimeType(mimeType)) {
		throw new Error("Stored image format is invalid");
	}
	return { data: bytes.toString("base64"), mimeType: detected.mimeType };
}

export function isGeneratedImagePath(filePath: string): boolean {
	const normalized = path.normalize(filePath);
	return path.basename(path.dirname(normalized)).toLowerCase() === "generated-images" &&
		path.basename(path.dirname(path.dirname(normalized))).toLowerCase() === ".pi";
}

function decodePayload(data: string, maxBytes: number): Buffer {
	if (data.length > Math.ceil(maxBytes / 3) * 4) throw new Error("Image payload exceeds the size limit");
	if (!isCanonicalBase64(data)) throw new Error("Image payload is not valid base64");
	const bytes = Buffer.from(data, "base64");
	if (bytes.length === 0) throw new Error("Image payload is empty");
	if (bytes.length > maxBytes) throw new Error(`Image exceeds the ${maxBytes} byte limit`);
	return bytes;
}

function decodeImage(data: string, maxBytes: number): DecodedImage {
	const bytes = decodePayload(data, maxBytes);
	const detected = detectImage(bytes);
	if (!detected) throw new Error("Image payload has an unsupported file signature");
	return { bytes, ...detected };
}

function isCanonicalBase64(data: string): boolean {
	if (data.length === 0 || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) return false;
	const paddingIndex = data.indexOf("=");
	return paddingIndex === -1 || paddingIndex >= data.length - 2;
}

function normalizeMimeType(mimeType: string): string {
	const normalized = mimeType.split(";", 1)[0].trim().toLowerCase();
	return normalized === "image/jpg" ? "image/jpeg" : normalized;
}

function ascii(bytes: Uint8Array, start: number, end: number): string {
	return String.fromCharCode(...bytes.slice(start, end));
}

function safeSlug(value: string): string {
	const slug = value.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
	return slug || "image";
}

export async function ensureSafeOutputDirectory(cwd: string, outputDirectory: string): Promise<void> {
	const projectRoot = path.resolve(cwd);
	const relative = path.relative(projectRoot, outputDirectory);
	if (relative.startsWith("..") || path.isAbsolute(relative)) {
		throw new Error("Image output directory escapes the current project");
	}
	const configDirectory = path.join(projectRoot, ".pi");
	for (const candidate of [configDirectory, outputDirectory]) {
		try {
			const stats = await lstat(candidate);
			if (stats.isSymbolicLink()) throw new Error(`Refusing to write through symbolic link: ${candidate}`);
			if (!stats.isDirectory()) throw new Error(`Image output path is not a directory: ${candidate}`);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	await mkdir(outputDirectory, { recursive: true });
}
