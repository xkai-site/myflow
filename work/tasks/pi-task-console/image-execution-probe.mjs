// Linux, real Pi 1.8.0 controller, same offline HTTP receiver and image on both revisions.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const plugin = resolve(process.argv[2]);
const before = process.argv[3] === "before";
assert.ok(before || process.argv[3] === "after");
assert.ok(process.env.PI_SDK);
const count = Number(process.argv[4] ?? 3);
assert.ok(Number.isInteger(count) && count >= 0 && count <= 9);
const sharp = createRequire(join(plugin, "package.json"))("sharp");
const pixels = Buffer.alloc(2048 ** 2);
let seed = 123456789;
for (let i = 0; i < pixels.length; i++) {
	seed ^= seed << 13;
	seed ^= seed >>> 17;
	seed ^= seed << 5;
	pixels[i] = seed;
}
const png = await sharp(pixels, { raw: { width: 2048, height: 2048, channels: 1 } }).toColourspace("b-w").png().toBuffer();
const encoded = JSON.stringify({ data: [{ b64_json: png.toString("base64") }] });
const root = await mkdtemp(join(await realpath(tmpdir()), "image-execution-probe-"));
const workspace = join(root, "workspace");
const profile = join(root, "agent");
await Promise.all([mkdir(workspace), mkdir(profile)]);
const token = `header.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } })).toString("base64url")}.signature`;
await writeFile(join(profile, "auth.json"), JSON.stringify({ "openai-codex": { type: "oauth", access: token, refresh: "fixture", expires: Date.now() + 3_600_000 } }));
const paths = Array.from({ length: count }, (_, i) => `input-${i}.png`);
await Promise.all(paths.map(path => writeFile(join(workspace, path), png)));
const workers = new Set();
let posts = 0, requestBytes = 0;
const server = createServer(async (req, res) => {
	if (req.url !== `/backend-api/codex/images/${count ? "edits" : "generations"}` || req.method !== "POST") {
		res.writeHead(404).end();
		return;
	}
	posts++;
	workers.add(Number(req.headers["x-fixture-pid"]));
	for await (const chunk of req) requestBytes += chunk.length;
	await sleep(100);
	res.writeHead(200, { "content-type": "application/json" }).end(encoded);
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const env = { ...process.env, PI_SKIP_VERSION_CHECK: "1", IMAGE_FIXTURE_IN_PROCESS: before ? "1" : "0" };
const origin = `http://127.0.0.1:${server.address().port}`;
const started = performance.now();
let child;
const exit = new Promise((done, fail) => {
	child = execFile(process.execPath, [join(plugin, "test", "controller-fixture.mjs"), profile, workspace, "rpc", origin,
		`/image openai ${paths.map(path => `--image ${path}`).join(" ")} -- fixture image task`], { env, timeout: 15_000 },
	(error, stdout) => error ? fail(error) : done(JSON.parse(stdout.trim().split("\n").at(-1))));
});
let sumPeakKiB = 0, piPeakKiB = 0, running = true, samples = 0;
const proc = file => readFile(`/proc/${file}`, "utf8").catch(error => {
	if (!["ENOENT", "ESRCH"].includes(error.code)) throw error;
	return "";
});
const sampler = (async () => {
	const observed = new Set([child.pid]);
	while (running) {
		for (const pid of (await proc(`${child.pid}/task/${child.pid}/children`)).trim().split(/\s+/u).filter(Boolean)) observed.add(Number(pid));
		for (const pid of workers) observed.add(pid);
		const rss = await Promise.all([...observed].map(async pid => Number(/^VmRSS:\s+(\d+)/mu.exec(await proc(`${pid}/status`))?.[1] ?? 0)));
		piPeakKiB = Math.max(piPeakKiB, rss[0]);
		sumPeakKiB = Math.max(sumPeakKiB, rss.reduce((a, b) => a + b));
		samples++;
		await sleep(5);
	}
})();
try {
	const response = await exit;
	const controllerExitMs = performance.now() - started;
	let output;
	if (before) {
		assert.match(response.notices.at(-1), /^Saved 1 image/u);
		const dir = join(workspace, ".pi", "generated-images");
		const [file] = await readdir(dir);
		output = join(dir, file);
	} else {
		const id = /^Image task accepted: (\S+)/u.exec(response.notices.at(-1))?.[1];
		assert.ok(id, JSON.stringify(response.notices));
		const recordPath = join(profile, "pi-image-background", `${id}.json`);
		const deadline = performance.now() + 10_000;
		while (performance.now() < deadline) {
			const record = JSON.parse(await readFile(recordPath, "utf8"));
			if (record.phase === "succeeded") { output = record.output.path; break; }
			assert.ok(["accepted", "submitting"].includes(record.phase), JSON.stringify(record));
			await sleep(10);
		}
		assert.ok(output, "Image task never completed");
	}
	const completionMs = performance.now() - started;
	assert.equal(posts, 1);
	assert.deepEqual([...workers].map(pid => pid === response.pid), [before]);
	assert.deepEqual(await readFile(output), png);
	console.log(JSON.stringify({ refs: count, pngBytes: png.length, requestBytes, controllerExitMs, completionMs, piPeakKiB, sumPeakKiB, samples,
		sha256: createHash("sha256").update(png).digest("hex") }));
} finally {
	running = false;
	await sampler;
	server.closeAllConnections();
	await new Promise(resolve => server.close(resolve));
	await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
}
