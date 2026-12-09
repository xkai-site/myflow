import assert from "node:assert/strict";
import { createRequire } from "node:module";
import type { ExtensionAPI, ExtensionCommandContext, RegisteredCommand, Theme } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import type { GeneratedVideoEntryData } from "../src/types.ts";
import { resolveSdkUrl, siblingEntry } from "./sdk.ts";
import { fileURLToPath, pathToFileURL } from "node:url";
import { mkdtemp, mkdir, readdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const sdk = resolveSdkUrl({ candidate: process.argv[2], from: import.meta.url });
const hostRequire = createRequire(sdk);
const { createJiti }: typeof import("jiti") = hostRequire("jiti");
const jiti = createJiti(import.meta.url, { moduleCache: false, fsCache: false, alias: {
	"@earendil-works/pi-coding-agent": fileURLToPath(sdk),
	"@earendil-works/pi-tui": siblingEntry(sdk, "@earendil-works/pi-tui"),
} });
const dir = await mkdtemp(path.join(tmpdir(), "video-preview-"));
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => assert.fail("Unexpected network request");
type EntryData = Omit<GeneratedVideoEntryData, "path"> & { path: unknown };
type RenderTheme = Pick<Theme, "fg" | "underline">;
type Renderer = (entry: { data: EntryData }, options: object, theme: RenderTheme) => Component;

try {
	const { default: extension, publishOutcome } = await jiti.import<typeof import("../extensions/index.ts")>("../extensions/index.ts");
	const { formatVideoLink } = await jiti.import<typeof import("../src/preview-link.ts")>("../src/preview-link.ts");
	const { getCapabilities, setCapabilities, Text, visibleWidth, stripTerminalSequences, getOsc8LinkAtColumn } =
		await jiti.import<typeof import("@earendil-works/pi-tui")>("@earendil-works/pi-tui");
	const originalCapabilities = getCapabilities();
	try {
		const outputDir = path.join(dir, ".pi", "generated-videos");
		await mkdir(outputDir, { recursive: true });
		const videoPath = path.join(outputDir, "视频 space # %.mp4");
		const bytes = Buffer.from("synthetic MP4 fixture; rendering must not read/decode this");
		await writeFile(videoPath, bytes);
		const filesBefore = await readdir(outputDir);
		const data: GeneratedVideoEntryData = { provider: "test", model: "test-model", task: "t2v", taskId: "test-task", parameters: {}, path: videoPath, mimeType: "video/mp4", bytes: bytes.length, createdAt: 1 };
		const url = pathToFileURL(videoPath).href;
		const entries: { type: string; data: GeneratedVideoEntryData }[] = [];
		const notices: string[] = [];
		let renderer!: Renderer;
		let handler!: RegisteredCommand["handler"];
		const pi = {
			registerEntryRenderer(type: string, fn: Renderer) {
				assert.equal(type, "pi-video-generation");
				renderer = fn;
			},
			registerCommand(name: string, command: RegisteredCommand) {
				assert.equal(name, "video");
				handler = command.handler;
			},
			on() {},
			appendEntry(type: string, entry: GeneratedVideoEntryData) { entries.push({ type, data: structuredClone(entry) }); },
		};
		const theme: RenderTheme = {
			fg: (color, text) => color === "mdLink" ? `\x1b[94m${text}\x1b[39m` : text,
			underline: (text) => `\x1b[4m${text}\x1b[24m`,
		};
		const ctx = {
			cwd: dir,
			mode: "rpc" as const,
			isIdle: () => true,
			ui: { notify: (text: string) => { notices.push(text); } },
		};
		// Exercise the registered methods without opening a session. The doubles implement only the hooks called here.
		const extensionApi = pi as unknown as ExtensionAPI;
		const commandContext = ctx as ExtensionCommandContext;
		extension(extensionApi);
		await handler("--help", commandContext);
		const help = notices.at(-1);
		assert.ok(help);
		assert.match(help, /video/);
		for (const hyperlinks of [true, false]) {
			setCapabilities({ images: null, trueColor: true, hyperlinks });
			publishOutcome(extensionApi, { ...commandContext, mode: "tui" }, { entry: data });
			const entry = entries.at(-1);
			assert.ok(entry);
			assert.deepEqual(entry.data, data);
			const savedNotice = notices.at(-1);
			assert.equal(savedNotice, `Saved video: ${videoPath}`);
			const lines = renderer(entry, {}, theme).render(1000);
			const visible = [...lines, savedNotice].map(stripTerminalSequences).join("\n");
			assert.equal(visible.split(url).length - 1, 1);
			assert.match(visible, /Open original video/);
			const linkLine = lines.find(line => stripTerminalSequences(line).startsWith("file:///"));
			assert.ok(linkLine);
			assert.equal(getOsc8LinkAtColumn(linkLine, 0), hyperlinks ? url : undefined);
			assert.ok(linkLine.includes("\x1b[4m"));
			publishOutcome(extensionApi, commandContext, { entry: data });
			const rpcNotice = notices.at(-1);
			assert.ok(rpcNotice);
			assert.equal(rpcNotice.split(url).length - 1, 1);
			assert.doesNotMatch(rpcNotice, /\x1b/);
			assert.doesNotMatch(JSON.stringify(entries), /\\u001b/);
		}
		// Fresh extension and JSON-roundtripped old metadata need no migration or extra files.
		const oldRenderer = renderer;
		extension(extensionApi);
		assert.notEqual(renderer, oldRenderer);
		for (const filePath of [videoPath, path.join(outputDir, "missing.mp4")]) {
			const historical: { data: GeneratedVideoEntryData } = JSON.parse(JSON.stringify({ data: { ...data, path: filePath } }));
			assert.ok(renderer(historical, {}, theme).render(1000).join("\n").includes(pathToFileURL(filePath).href));
		}
		for (const invalid of [undefined, null, 42, ".pi/generated-videos/relative.mp4", path.join(dir, "outside.mp4"), path.join(outputDir, "not-video.html")]) {
			const text = renderer({ data: { ...data, path: invalid } }, {}, theme).render(1000).join("\n");
			assert.match(text, /invalid path/);
			assert.doesNotMatch(text, /file:\/\//);
		}
		setCapabilities({ images: null, trueColor: true, hyperlinks: true });
		const specialPath = path.join(outputDir, '原片 # % "\x1b.mp4');
		const specialUrl = pathToFileURL(specialPath).href;
		assert.equal(fileURLToPath(specialUrl), specialPath);
		assert.match(specialUrl, /%1B/i);
		const formatted = formatVideoLink(specialPath, theme);
		assert.equal(formatVideoLink(specialPath), specialUrl);
		assert.equal(stripTerminalSequences(formatted), specialUrl);
		assert.equal(getOsc8LinkAtColumn(formatted + " AFTER", specialUrl.length), undefined);
		for (const width of [24, 60]) {
			const lines = new Text(formatted, 0, 0).render(width);
			assert.ok(lines.length > 1);
			assert.equal(lines.map(line => stripTerminalSequences(line).trimEnd()).join(""), specialUrl);
			for (const line of lines) {
				assert.ok(visibleWidth(line) <= width);
				for (let col = 0; col < stripTerminalSequences(line).trimEnd().length; col++) assert.equal(getOsc8LinkAtColumn(line, col), specialUrl);
				assert.equal(getOsc8LinkAtColumn(line + " AFTER", width), undefined);
			}
		}
		const changingTheme = { ...theme };
		const component = renderer({ data }, {}, changingTheme);
		component.render(1000);
		changingTheme.fg = (color, text) => color === "mdLink" ? `\x1b[96m${text}\x1b[39m` : text;
		component.invalidate();
		assert.ok(component.render(1000).join("\n").includes("\x1b[96m"));
		for (const width of [24, 60]) {
			const lines = component.render(width);
			assert.ok(lines.every(line => visibleWidth(line) <= width));
			// Soft wrapping can consume spaces; the CJK path and encoded URL must survive.
			const plain = lines.map(stripTerminalSequences).join("").replace(/\s/gu, "");
			assert.ok(plain.includes(videoPath.replace(/\s/gu, "")));
			assert.equal(plain.split(url).length - 1, 1);
		}
		setCapabilities({ images: null, trueColor: true, hyperlinks: false });
		component.invalidate();
		assert.doesNotMatch(component.render(1000).join("\n"), /\x1b\]8;/);
		assert.deepEqual(await readdir(outputDir), filesBefore);
		assert.deepEqual(await readFile(videoPath), bytes);
		console.log("Video output checks passed: persistent TUI link, RPC fallback, historical entries, invalid paths, OSC 8 targets/wrapping, theme/capability refresh, no file writes or network.");
	} finally { setCapabilities(originalCapabilities); }
} finally {
	globalThis.fetch = originalFetch;
	await rm(dir, { recursive: true, force: true });
}
