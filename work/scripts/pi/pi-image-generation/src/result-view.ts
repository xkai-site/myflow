import path from "node:path";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Container, getCapabilities, Image, type ImageProtocol, Spacer, Text } from "@earendil-works/pi-tui";
import { isGeneratedImagePath } from "./image-files.ts";
import { checkImageLink, matchesResultType, readCheckedImage } from "./result-file.ts";
import { sanitizeError } from "./http.ts";
import { formatImageLink } from "./preview-link.ts";
import type { GeneratedImageEntryData } from "./types.ts";

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
// Persisted paths/model labels must not inject their own OSC 8 links or terminal controls.
const plain = (value: string) => value.replace(/[\u0000-\u001f\u007f-\u009f]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);

function text(content: () => string): Component {
	const label = new Text("", 0, 0);
	return {
		render(width) {
			label.setText(content());
			return label.render(width);
		},
		invalidate: () => label.invalidate(),
	};
}

function warning(theme: Theme, message: string): Component {
	const detail = plain(sanitizeError(message));
	return text(() => theme.fg("warning", `图片预览不可用：当前历史文件无法安全预览；${detail}`));
}

function loadPreview(filePath: string, mimeType: string, protocol: ImageProtocol, theme: Theme): Component {
	try {
		const checked = protocol ? readCheckedImage(filePath, mimeType) : checkImageLink(filePath, mimeType);
		const result = new Container();
		result.addChild(text(() => theme.fg("dim", "打开原图：Ctrl+点击链接，或复制 URL") + `\n${formatImageLink(filePath, theme)}`));
		if (checked.bytes) {
			result.addChild(new Spacer(1));
			result.addChild(new Image(checked.bytes.toString("base64"), mimeType,
				{ fallbackColor: value => theme.fg("dim", value) },
				{ filename: path.basename(filePath), maxWidthCells: 72, maxHeightCells: 28 }));
		} else if (mimeType === "image/svg+xml") {
			result.addChild(text(() => theme.fg("dim", "SVG 矢量文件：已通过静态 XML 白名单校验；终端不渲染，请手动打开原文件")));
		} else if (checked.gif) {
			const { frames, width, height } = checked.gif;
			result.addChild(text(() => theme.fg("dim", `GIF 动画：${frames} 帧，${width}x${height}；终端不播放动画，请手动打开原文件`)));
		} else {
			result.addChild(new Spacer(1));
			result.addChild(text(() => theme.fg("dim", "当前终端不支持图片预览")));
		}
		return result;
	} catch (error) {
		return warning(theme, error instanceof Error ? error.message : "stored image check failed");
	}
}

function preview(filePath: string, mimeType: string, theme: Theme): Component {
	const fileOnly = mimeType === "image/svg+xml" || mimeType === "image/gif";
	let protocol: ImageProtocol;
	let current: Component | undefined;
	return {
		render(width) {
			const images = fileOnly ? null : getCapabilities().images;
			// 链接和预览一起更新，重新校验失败时不能继续显示上次的链接。
			if (!current || protocol !== images) {
				protocol = images;
				current = loadPreview(filePath, mimeType, protocol, theme);
			}
			return current.render(width);
		},
		invalidate: () => current?.invalidate(),
	};
}

export function createResultView(data: GeneratedImageEntryData | undefined, theme: Theme, modelName?: string): Container {
	const container = new Container();
	// Capture primitives: later mutation of the entry must not redirect a validated link.
	const entry = data && typeof data === "object" && !Array.isArray(data) ? { ...data } : undefined;
	const savedPath = typeof entry?.path === "string" ? entry.path : undefined;
	const showPath = (value: string) => container.addChild(new Text(`保存路径：${plain(value)}`, 0, 0));
	const invalid = (message: string) => {
		if (savedPath !== undefined) showPath(savedPath);
		container.addChild(warning(theme, message));
		return container;
	};
	if (!entry || typeof entry.provider !== "string" || !IDENTIFIER.test(entry.provider) ||
		typeof entry.model !== "string" || !IDENTIFIER.test(entry.model) || typeof entry.prompt !== "string" ||
		typeof entry.mimeType !== "string" || !Number.isSafeInteger(entry.bytes) || entry.bytes < 1 ||
		!Number.isFinite(entry.createdAt) || entry.createdAt < 0 ||
		(entry.kind !== undefined && entry.kind !== "animation" && entry.kind !== "vector")) {
		return invalid("图片记录的数据结构无效");
	}
	if (savedPath === undefined || /[\u0000-\u001f\u007f-\u009f]/.test(savedPath) || !path.isAbsolute(savedPath) || !isGeneratedImagePath(savedPath)) {
		return invalid("图片记录的保存路径无效");
	}
	const { mimeType, kind, model } = entry;
	const label = plain(modelName ?? model);
	container.addChild(text(() => theme.fg("success", mimeType === "image/gif" ? "动画文件已生成" : "图片已生成") + "\n" + theme.fg("muted", label)));
	showPath(savedPath);
	const filePath = path.resolve(savedPath);
	container.addChild(matchesResultType(filePath, mimeType, kind)
		? preview(filePath, mimeType, theme)
		: warning(theme, "stored image metadata/type mismatch"));
	return container;
}
