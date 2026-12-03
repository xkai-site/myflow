import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import type { ExtensionUIContext, KeybindingsManager } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { resolveSdkUrl, siblingEntry } from "./sdk.ts";

const fixture = "fixture-task";
const baseUrl = "https://video.example.test";
const taskUrl = `${baseUrl}/api/v1/tasks/${fixture}`;
const downloadUrl = "https://cdn.example.test/result.mp4";
const video = Buffer.from("000000186674797069736f6d0000020069736f6d", "hex");

await test("real Pi wizard, cancel, replace session and resume a project video task", { timeout: 45_000 }, async (t) => {
	const root = await mkdtemp(path.join(tmpdir(), "pi-video-host-"));
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "workspace");
	const importedDir = path.join(root, "imported");
	const work = path.join(cwd, ".pi", "generated-videos");
	const store = path.join(work, ".tasks.json");
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	let dispose: (() => Promise<void>) | undefined;
	t.after(async () => {
		try { await dispose?.(); }
		finally {
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
			await rm(root, { recursive: true, force: true });
		}
	});

	const config = JSON.parse(await readFile(new URL("../model.json", import.meta.url), "utf8"));
	config.models = config.models.slice(0, 1);
	Object.assign(config.providers[0], { baseUrl, apiKey: "fixture-key" });
	await Promise.all([mkdir(cwd), mkdir(importedDir), mkdir(path.join(agentDir, "pi-video-generation"), { recursive: true })]);
	await writeFile(path.join(agentDir, "pi-video-generation", "model.json"), JSON.stringify(config));

	const requests: string[] = [];
	const polling = Promise.withResolvers<void>();
	let resumed = false;
	t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
		const url = String(input);
		const method = init?.method ?? "GET";
		requests.push(`${method} ${url}`);
		const auth = new Headers(init?.headers).get("authorization");
		if (url === downloadUrl) {
			assert.equal(auth, null);
			return new Response(video, { headers: { "content-type": "video/mp4" } });
		}
		assert.equal(auth, "Bearer fixture-key");
		const task = (state: string) => Response.json({ output: { task_id: fixture, task_status: state, video_url: downloadUrl } });
		if (url === `${baseUrl}/api/v1/services/aigc/video-generation/video-synthesis`) {
			assert.equal(method, "POST");
			const body = JSON.parse(String(init?.body));
			assert.equal(body.input.prompt, "prefill edited");
			assert.equal(body.parameters.duration, 6);
			assert.equal(body.parameters.seed, 7);
			return task("PENDING");
		}
		if (url === `${taskUrl}/cancel`) return new Response("{}", { status: 400 });
		assert.equal(url, taskUrl);
		if (resumed) return task("SUCCEEDED");
		const signal = init!.signal!;
		return new Promise<Response>((_resolve, reject) => {
			signal.addEventListener("abort", () => reject(signal.reason), { once: true });
			polling.resolve();
		});
	});

	const sdkUrl = resolveSdkUrl({ candidate: process.argv[2] });
	const sdk: typeof import("@earendil-works/pi-coding-agent") = await import(sdkUrl);
	sdk.initTheme("dark", false);
	const tui: typeof import("@earendil-works/pi-tui") = await import(pathToFileURL(siblingEntry(sdkUrl, "@earendil-works/pi-tui")).href);
	// This headless UI only needs TUI defaults; it never reads or reloads a keybindings file.
	const keybindings = tui.getKeybindings() as KeybindingsManager;
	const settingsManager = sdk.SettingsManager.inMemory({}, { projectTrusted: true });
	const resourceLoader = new sdk.DefaultResourceLoader({
		cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noContextFiles: true,
		additionalExtensionPaths: [fileURLToPath(new URL("../extensions/index.ts", import.meta.url))],
	});
	const modelRuntime = await sdk.ModelRuntime.create({ modelsPath: null, authPath: path.join(agentDir, "auth.json"), allowModelNetwork: false, refreshOnCreate: false });
	const services = { cwd, agentDir, settingsManager, resourceLoader, modelRuntime, diagnostics: [] };
	const imported = sdk.SessionManager.create(cwd, importedDir);
	const importedFile = imported.getSessionFile()!;
	await writeFile(importedFile, `${JSON.stringify(imported.getHeader())}\n`);
	const opened = sdk.SessionManager.open(importedFile);
	assert.equal(opened.getSessionFile(), importedFile);
	assert.equal(opened.getCustomSessionDir(), undefined);
	assert.equal(opened.usesDefaultSessionDir(), true);
	const explicitlyOpened = sdk.SessionManager.open(importedFile, importedDir);
	assert.equal(explicitlyOpened.getCustomSessionDir(), importedDir);
	assert.equal(explicitlyOpened.usesDefaultSessionDir(), false);

	await resourceLoader.reload();
	let { session, extensionsResult } = await sdk.createAgentSession({ ...services, noTools: "all", sessionManager: opened });
	assert.deepEqual(extensionsResult.errors, []);
	const host = new sdk.AgentSessionRuntime(session, services, async (options) => {
		await resourceLoader.reload();
		const next = await sdk.createAgentSession({ ...services, ...options, noTools: "all" });
		assert.deepEqual(next.extensionsResult.errors, []);
		return { ...next, services, diagnostics: [] };
	});
	dispose = () => host.dispose();
	const notices: string[] = [];
	const errors: unknown[] = [];
	let loader: Component | undefined;
	const display = { requestRender() {} } as unknown as Parameters<Parameters<ExtensionUIContext["custom"]>[0]>[0];
	const theme = { fg: (_color: string, text: string) => text } as ExtensionUIContext["theme"];
	const ui: Partial<ExtensionUIContext> = {
		async editor(title, prefill) { assert.equal(title, "Video prompt"); assert.equal(prefill, "prefill"); return `${prefill} edited`; },
		async select(title, options) { return title.includes("Duration") ? "6" : options[0]; },
		async input(title) { assert.match(title, /Seed/); return "7"; },
		async confirm() { return true; },
		notify(text) { notices.push(text); },
		custom: (factory) => new Promise((resolve, reject) => {
			Promise.resolve(factory(display, theme, keybindings, resolve))
				.then((component) => { loader = component; t.after(() => component.dispose?.()); }, reject);
		}),
	};
	const bind = (next: typeof session, mode: "tui" | "rpc") => next.bindExtensions({
		mode, uiContext: ui as ExtensionUIContext, onError: (error) => errors.push(error),
	});
	await bind(session, "tui");
	host.setRebindSession(async (next) => { session = next; await bind(next, "rpc"); });

	const command = session.prompt("/video prefill");
	await Promise.race([polling.promise, command.then(() => assert.fail(notices.join("\n")))]);
	const stored: { tasks: { taskId: string }[] } = JSON.parse(await readFile(store, "utf8"));
	assert.deepEqual(stored.tasks.map((task) => task.taskId), [fixture]);
	assert.ok(loader?.handleInput);
	loader.handleInput("\x1b");
	await command;
	assert.match(notices.at(-1)!, /Stopped waiting.*fixture-task/);

	assert.equal((await host.newSession()).cancelled, false);
	assert.notEqual(path.dirname(session.sessionFile!), importedDir);
	assert.equal(path.dirname(session.sessionFile!), opened.getSessionDir());
	assert.ok(path.relative(agentDir, session.sessionFile!).startsWith(`sessions${path.sep}`));
	await session.prompt("/video tasks", { expandPromptTemplates: false });
	assert.match(notices.at(-1)!, /fixture-task/);
	resumed = true;
	await session.prompt(`/video resume ${fixture}`);
	assert.match(notices.at(-1)!, /Saved video:.*file:\/\//s);
	assert.doesNotMatch(notices.at(-1)!, /\x1b/);
	const files = await readdir(work);
	assert.equal(files.length, 1);
	assert.deepEqual(await readFile(path.join(work, files[0])), video);
	assert.ok(session.sessionManager.getEntries().some((entry) => entry.type === "custom" && entry.customType === "pi-video-generation"));
	assert.deepEqual(await readdir(importedDir), [path.basename(importedFile)]);
	assert.deepEqual(requests, [
		`POST ${baseUrl}/api/v1/services/aigc/video-generation/video-synthesis`, `GET ${taskUrl}`, `POST ${taskUrl}/cancel`,
		`GET ${taskUrl}`, `GET ${downloadUrl}`,
	]);
	assert.deepEqual(errors, []);
});
