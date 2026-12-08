import path from "node:path";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { Container, getCapabilities, Image, Spacer, Text } from "@earendil-works/pi-tui";
import { isGeneratedImagePath } from "./image-files.ts";
import { matchesResultType, readCheckedImage } from "./result-file.ts";
import { sanitizeError } from "./http.ts";
import { formatImageLink } from "./preview-link.ts";
import type { GeneratedImageEntryData } from "./types.ts";

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
// Persisted paths/model labels must not inject their own OSC 8 links or terminal controls.
const plain = (value: string) => value.replace(/[\u0000-\u001f\u007f-\u009f]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);

/** Session history is metadata-only. Only an explicit preview may read the file. */
export function createResultView(data: GeneratedImageEntryData | undefined, theme: Theme, modelName?: string): Container {
	return resultView(data, theme, modelName, false);
}

/** Validate a fresh snapshot before exposing a link. The pathname/content may still change afterward. */
export function createPreviewView(data: GeneratedImageEntryData | undefined, theme: Theme, modelName?: string): Container {
	return resultView(data, theme, modelName, true);
}

function resultView(data: GeneratedImageEntryData | undefined, theme: Theme, modelName: string | undefined, previewRequested: boolean): Container {
	const container = new Container();
	const text = (content: () => string) => ({
		render: (width: number) => new Text(content(), 0, 0).render(width),
		invalidate() {},
	});
	// Capture primitives: later mutation of the entry must not redirect a validated link.
	const entry = data && typeof data === "object" && !Array.isArray(data) ? { ...data } : undefined;
	const savedPath = typeof entry?.path === "string" ? entry.path : undefined;
	const warning = (message: string) => container.addChild(text(() => theme.fg("warning", `图片预览不可用：当前历史文件无法安全预览；${plain(sanitizeError(message))}`)));
	if (!entry || typeof entry.provider !== "string" || !IDENTIFIER.test(entry.provider) ||
		typeof entry.model !== "string" || !IDENTIFIER.test(entry.model) || typeof entry.prompt !== "string" ||
		typeof entry.mimeType !== "string" || !Number.isSafeInteger(entry.bytes) || entry.bytes < 1 ||
		!Number.isFinite(entry.createdAt) || entry.createdAt < 0 ||
		(entry.kind !== undefined && entry.kind !== "animation" && entry.kind !== "vector")) {
		if (savedPath !== undefined) container.addChild(text(() => `保存路径：${plain(savedPath)}`));
		warning("图片记录的数据结构无效");
		return container;
	}
	if (savedPath === undefined || /[\u0000-\u001f\u007f-\u009f]/.test(savedPath) || !path.isAbsolute(savedPath) || !isGeneratedImagePath(savedPath)) {
		if (savedPath !== undefined) container.addChild(text(() => `保存路径：${plain(savedPath)}`));
		warning("图片记录的保存路径无效");
		return container;
	}
	container.addChild(text(() => theme.fg("success", entry.mimeType === "image/gif" ? "动画文件已生成" : "图片已生成") + "\n" + theme.fg("muted", plain(modelName ?? entry.model))));
	container.addChild(text(() => `保存路径：${plain(savedPath)}`));
	try {
		const filePath = path.resolve(savedPath);
		if (!matchesResultType(filePath, entry.mimeType, entry.kind)) {
			throw new Error("stored image metadata/type mismatch");
		}
		if (!previewRequested) {
			container.addChild(text(() => theme.fg("dim", "使用 /image --preview 校验并打开历史图片")));
			return container;
		}
		const { bytes, gif } = readCheckedImage(filePath, entry.mimeType);
		// No URI/OSC 8 entry is created until filesystem and actual-content checks pass.
		container.addChild(text(() => theme.fg("dim", "打开原图：Ctrl+点击链接，或复制 URL") + `\n${formatImageLink(filePath, theme)}`));
		if (entry.mimeType === "image/svg+xml") {
			container.addChild(text(() => theme.fg("dim", "SVG 矢量文件：已通过静态 XML 白名单校验；终端不渲染，请手动打开原文件")));
			return container;
		}
		if (gif) {
			container.addChild(text(() => theme.fg("dim", `GIF 动画：${gif.frames} 帧，${gif.width}x${gif.height}；终端不播放动画，请手动打开原文件`)));
			return container;
		}
		const mimeType = entry.mimeType;
		let preview: Image | undefined;
		container.addChild(new Spacer(1));
		container.addChild({
			render(width) {
				if (!getCapabilities().images) return new Text(theme.fg("dim", "当前终端不支持图片预览"), 0, 0).render(width);
				preview ??= new Image(bytes.toString("base64"), mimeType,
					{ fallbackColor: (value) => theme.fg("dim", value) },
					{ filename: path.basename(filePath), maxWidthCells: 72, maxHeightCells: 28 });
				return preview.render(width);
			},
			invalidate: () => preview?.invalidate(),
		});
	} catch (error) {
		warning(error instanceof Error ? error.message : "stored image check failed");
	}
	return container;
}
