import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveSdkUrl, siblingEntry } from "./sdk.ts";
import { interceptWorker } from "./worker-fixture.mjs";

const [agentDir, cwd, mode, origin, ...commands] = process.argv.slice(2);
process.env.PI_CODING_AGENT_DIR = agentDir;
if (process.env.IMAGE_FIXTURE_IN_PROCESS === "1") {
	// The matched benchmark runs the original implementation with the same offline receiver.
	process.env.IMAGE_FIXTURE_ORIGIN = origin;
	await import("./background-fetch.mjs");
} else {
	interceptWorker(origin);
	globalThis.fetch = async () => assert.fail("The Pi controller must not fetch image resources");
}

const sdkUrl = resolveSdkUrl();
if (origin === "loopback-only") {
	const { applyHttpProxySettings, configureHttpDispatcher } = await import(new URL("./core/http-dispatcher.js", sdkUrl));
	applyHttpProxySettings(process.env.IMAGE_FIXTURE_HTTP_PROXY_SETTING);
	configureHttpDispatcher();
	globalThis.fetch = async () => assert.fail("The Pi controller must not fetch image resources");
}
const sdk = await import(sdkUrl);
const themeModule = await import(new URL("./modes/interactive/theme/theme.js", sdkUrl));
sdk.initTheme("dark", false);
const tui = await import(pathToFileURL(siblingEntry(sdkUrl, "@earendil-works/pi-tui")).href);
const settingsManager = sdk.SettingsManager.inMemory({}, { projectTrusted: true });
const resourceLoader = new sdk.DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noSkills: true,
	noContextFiles: true, additionalExtensionPaths: [fileURLToPath(new URL("../extensions/index.ts", import.meta.url))] });
const modelRuntime = await sdk.ModelRuntime.create({ modelsPath: null, authPath: path.join(agentDir, "auth.json"), allowModelNetwork: false });
await resourceLoader.reload();
const { session, extensionsResult } = await sdk.createAgentSession({ cwd, agentDir, settingsManager, resourceLoader, modelRuntime,
	noTools: "all", sessionManager: sdk.SessionManager.inMemory(cwd) });
assert.deepEqual(extensionsResult.errors, []);
const notices = [], errors = [];
const ui = {
	async editor(_title, prefill) { assert.equal(prefill, "fixture-held"); return prefill; },
	async select(_title, options) { return options[0]; },
	custom(factory) {
		assert.equal(mode, "tui", "RPC must not open a wait-for-result loader");
		return new Promise(resolve => {
			const display = { terminal: { columns: 80, rows: 24 }, requestRender() {} };
			const component = factory(display, themeModule.theme, tui.getKeybindings(), value => {
				component.dispose();
				resolve(value);
			});
			assert.ok(component instanceof sdk.BorderedLoader);
		});
	},
	notify(text) { notices.push(text); },
};
try {
	tui.getKeybindings();
	await session.bindExtensions({ mode, uiContext: ui, onError: error => errors.push(error) });
	if (origin === "loopback-only" && process.env.IMAGE_FIXTURE_NO_PROXY_AFTER_LOAD !== undefined) {
		// Pi's configured proxy addresses are fixed; its NO_PROXY is read at dispatch.
		for (const name of ["http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY"]) delete process.env[name];
		process.env.no_proxy = process.env.IMAGE_FIXTURE_NO_PROXY_AFTER_LOAD;
	}
	let requestId;
	for (const command of commands) {
		await session.prompt(command.replaceAll("{issued-id}", () => {
			assert.ok(requestId, "Fixture did not receive a request ID before submitting");
			return requestId;
		}), { expandPromptTemplates: false });
		if (command === "/image request-id") requestId = /^Image request ID: (\S+)$/u.exec(notices.at(-1))?.[1];
	}
	assert.deepEqual(errors, []);
	console.log(JSON.stringify({ pid: process.pid, notices, entries: session.sessionManager.getEntries().filter(entry => entry.type === "custom") }));
} finally { await session.dispose(); }
