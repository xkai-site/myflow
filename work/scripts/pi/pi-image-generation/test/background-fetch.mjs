// Preloaded only by tests; all provider requests go to a loopback simulator.
import assert from "node:assert/strict";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
const original = globalThis.fetch;
const server = process.env.IMAGE_FIXTURE_ORIGIN;
assert.match(server, /^http:\/\/127\.0\.0\.1:\d+$/u);
globalThis.fetch = async (url, init) => {
	const provider = new URL(url);
	assert.ok(["chatgpt.com", "token-plan.cn-beijing.maas.aliyuncs.com", "image.example.test"].includes(provider.hostname), provider.hostname);
	const headers = new Headers(init?.headers);
	headers.set("x-fixture-original", provider.href);
	headers.set("x-fixture-pid", String(process.pid));
	const ignoreAbort = typeof init?.body === "string" && init.body.includes("fixture-ignore-abort");
	return original(`${server}${provider.pathname}`, { ...init, headers, ...(ignoreAbort ? { signal: undefined } : {}) });
};

const stateFailure = process.env.IMAGE_FIXTURE_STATE_FAILURE === "1";
const pauseDispatch = process.env.IMAGE_FIXTURE_PAUSE_DISPATCH === "1";
if (stateFailure || pauseDispatch) {
	const fs = createRequire(import.meta.url)("node:fs/promises");
	const move = fs.rename;
	fs.rename = async (source, destination) => {
		if (destination.endsWith(".json")) {
			const { phase } = JSON.parse(await fs.readFile(source, "utf8"));
			if (stateFailure && phase === "succeeded") throw Object.assign(new Error("Fixture failed to write final receipt"), { code: "EIO" });
			if (pauseDispatch && phase === "submitting") {
				await fs.writeFile(`${destination}.paused`, "");
				const deadline = AbortSignal.timeout(10_000);
				while (true) {
					try { await fs.access(`${destination}.resume`); break; }
					catch (error) { if (error.code !== "ENOENT") throw error; }
					await sleep(10, undefined, { signal: deadline });
				}
			}
		}
		return move(source, destination);
	};
	syncBuiltinESMExports();
}
