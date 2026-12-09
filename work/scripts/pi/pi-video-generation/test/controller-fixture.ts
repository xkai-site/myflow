import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { resolveSdkUrl, siblingEntry } from "./sdk.ts";

const [agentDir, cwd, mode, ...commands] = process.argv.slice(2);
process.env.PI_CODING_AGENT_DIR = agentDir;
globalThis.fetch = async () => assert.fail("The Pi controller must not fetch provider resources");
const sdkUrl = resolveSdkUrl();
const sdk: typeof import("@earendil-works/pi-coding-agent") = await import(sdkUrl);
sdk.initTheme("dark", false);
const tui: typeof import("@earendil-works/pi-tui") = await import(pathToFileURL(siblingEntry(sdkUrl, "@earendil-works/pi-tui")).href);
const settingsManager = sdk.SettingsManager.inMemory({}, { projectTrusted: true });
const resourceLoader = new sdk.DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noSkills: true,
	noContextFiles: true, additionalExtensionPaths: [fileURLToPath(new URL("../extensions/index.ts", import.meta.url))] });
const modelRuntime = await sdk.ModelRuntime.create({ modelsPath: null, authPath: path.join(agentDir, "auth.json"), allowModelNetwork: false, refreshOnCreate: false });
await resourceLoader.reload();
const { session, extensionsResult } = await sdk.createAgentSession({ cwd, agentDir, settingsManager, resourceLoader,
	modelRuntime, noTools: "all", sessionManager: sdk.SessionManager.inMemory(cwd) });
assert.deepEqual(extensionsResult.errors, []);
const notices: string[] = [];
const taskLists: string[][] = [];
const errors: unknown[] = [];
const ui: Partial<ExtensionUIContext> = {
	async editor(title, prefill) { assert.equal(title, "Video prompt"); assert.equal(prefill, "prefill"); return `${prefill} edited`; },
	async select(title, options) {
		if (title === "Video tasks — select to view") taskLists.push(options);
		return title.includes("Duration") ? "6" : options[0];
	},
	async input(title) { assert.match(title, /Seed/); return "7"; },
	async confirm() { return true; },
	notify(text) { notices.push(text); },
};
try {
	tui.getKeybindings();
	await session.bindExtensions({ mode: mode === "tui" ? "tui" : "rpc", uiContext: ui as ExtensionUIContext,
		onError: error => errors.push(error) });
	for (const command of commands) await session.prompt(command, { expandPromptTemplates: false });
	assert.deepEqual(errors, []);
	console.log(JSON.stringify({ pid: process.pid, notices, taskLists, entries: session.sessionManager.getEntries().filter(entry => entry.type === "custom") }));
} finally {
	await session.dispose();
}
