// Preloaded only by tests; all provider requests go to a loopback simulator.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
const require = createRequire(import.meta.url);
const original = globalThis.fetch;
const server = process.env.IMAGE_FIXTURE_ORIGIN;
assert.match(server, /^http:\/\/127\.0\.0\.1:\d+$/u);
globalThis.fetch = async (url, init) => {
	const provider = new URL(url);
	assert.ok(["chatgpt.com", "token-plan.cn-beijing.maas.aliyuncs.com", "image.example.test"].includes(provider.hostname), provider.hostname);
	const headers = new Headers(init?.headers);
	headers.set("x-fixture-original", provider.href);
	headers.set("x-fixture-pid", String(process.pid));
	const holdBody = provider.pathname === "/held-download" || typeof init?.body === "string" && init.body.includes("fixture-body");
	const ignoreAbort = holdBody || typeof init?.body === "string" && init.body.includes("fixture-ignore-abort");
	const response = await original(`${server}${provider.pathname}`, { ...init, headers, ...(ignoreAbort ? { signal: undefined } : {}) });
	if (holdBody) {
		const getReader = response.body.getReader.bind(response.body);
		response.body.getReader = () => {
			writeFileSync(path.join(process.argv[2], "fixture-reading-body"), "");
			return getReader();
		};
	}
	return response;
};

const stateFailure = process.env.IMAGE_FIXTURE_STATE_FAILURE === "1";
const pauseDispatch = process.env.IMAGE_FIXTURE_PAUSE_DISPATCH === "1";
let dispatchPaused = false;
if (process.env.IMAGE_FIXTURE_PAUSE_PROBE === "1") {
	const http = require("node:http");
	const createServer = http.createServer;
	http.createServer = (options, listener) => createServer(options, (req, res) => {
		if (dispatchPaused && req.url === "/ready") return;
		listener(req, res);
	});
}
if (stateFailure || pauseDispatch) {
	const fs = require("node:fs/promises");
	const move = fs.rename;
	fs.rename = async (source, destination) => {
		if (destination.endsWith(".json")) {
			const { phase } = JSON.parse(await fs.readFile(source, "utf8"));
			if (stateFailure && phase === "succeeded") throw Object.assign(new Error("Fixture failed to write final receipt"), { code: "EIO" });
			if (pauseDispatch && phase === "submitting") {
				dispatchPaused = true;
				try {
					await fs.writeFile(`${destination}.paused`, "");
					const deadline = AbortSignal.timeout(15_000);
					while (true) {
						try { await fs.access(`${destination}.resume`); break; }
						catch (error) { if (error.code !== "ENOENT") throw error; }
						await sleep(10, undefined, { signal: deadline });
					}
				} finally { dispatchPaused = false; }
			}
		}
		return move(source, destination);
	};
}
syncBuiltinESMExports();
