import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect } from "node:net";
import { access, cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { cancelImageTask, findImageArtifact, imageStatus, issueImageTaskId, submitImageTask } from "../src/background/client.ts";
import { newImageTaskId, RETENTION_MS } from "../src/background/protocol.ts";
import { privateDir, readEndpoint, stateDir, taskIds, tryLock, writeTask } from "../src/background/state.ts";
import { resolveImageCommand } from "../src/command.ts";
import { getCredentialPath, saveImageKey } from "../src/credentials.ts";
import { saveGeneratedImages } from "../src/image-files.ts";
import { readImageConfig } from "../src/model-config.ts";
import { interceptWorker } from "./worker-fixture.mjs";

const exec = promisify(execFile);
const controller = fileURLToPath(new URL("./controller-fixture.mjs", import.meta.url));
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jh9kAAAAASUVORK5CYII=", "base64");
const codex = `header.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" } })).toString("base64url")}.signature`;
const openaiAuth = async () => ({ apiKey: codex, baseUrl: "https://chatgpt.com/backend-api" });

async function until(check, explain = async () => "") {
	const deadline = performance.now() + 10_000;
	while (performance.now() < deadline) {
		const value = await check();
		if (value) return value;
		await sleep(15);
	}
	assert.fail(`Image fixture timed out: ${await explain()}`);
}

async function exists(file) {
	try { await access(file); return true; }
	catch (error) { if (error.code !== "ENOENT") throw error; return false; }
}

async function fixture(t) {
	const root = await mkdtemp(path.join(await realpath(tmpdir()), "image-task-host-"));
	const profile = path.join(root, "agent");
	const cwd = path.join(root, "project");
	await Promise.all([mkdir(profile), mkdir(cwd)]);
	await writeFile(path.join(profile, "auth.json"), JSON.stringify({ "openai-codex": { type: "oauth", access: codex, refresh: "never-handoff-refresh", expires: Date.now() + 3_600_000 } }));
	const calls = [];
	const held = new Map();
	const children = [];
	const server = createServer(async (req, res) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
		const prompt = body?.prompt ?? body?.input?.messages[0].content.at(-1).text;
		const call = { method: req.method, prompt, body, pid: Number(req.headers["x-fixture-pid"]), url: req.headers["x-fixture-original"], auth: req.headers.authorization };
		calls.push(call);
		if (prompt?.startsWith("fixture-held") || prompt?.startsWith("fixture-ignore-abort")) await new Promise(resolve => { held.set(prompt, resolve); res.once("close", resolve); });
		const download = req.method === "GET";
		const wan = new URL(call.url).hostname.endsWith("aliyuncs.com");
		const downloadPath = prompt?.startsWith("fixture-download") ? "held-download" : "output";
		const payload = download ? png : Buffer.from(JSON.stringify(wan
			? { output: { choices: [{ message: { content: [{ image: `https://image.example.test/${downloadPath}` }] } }] } }
			: { data: [{ b64_json: png.toString("base64") }] }));
		res.writeHead(200, { "content-type": download ? "image/png" : "application/json" });
		if (prompt?.startsWith("fixture-body") || req.url === "/held-download") {
			res.write(payload.subarray(0, 1));
			held.set(download ? "download" : "body", fail => {
				if (res.writableEnded || res.destroyed) return;
				if (fail) res.destroy();
				else res.end(payload.subarray(1));
			});
		} else res.end(payload);
	});
	await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
	const origin = `http://127.0.0.1:${server.address().port}`;
	t.after(async () => {
		for (const resolve of held.values()) resolve();
		for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		server.closeAllConnections();
		await new Promise(resolve => server.close(resolve));
		await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	});
	const config = await readImageConfig();
	const command = (prompt, model = "openai-flare-26", n = 0) => resolveImageCommand({ prompt, help: false }, config.models.find(item => item.key === model), n, config);
	const runPi = async (endpoint, env, mode, ...commands) => {
		const result = await exec(process.execPath, [controller, profile, cwd, mode, endpoint, ...commands], { timeout: 20_000, env: { ...env, PI_SKIP_VERSION_CHECK: "1" } });
		return JSON.parse(result.stdout.trim().split("\n").at(-1));
	};
	const pi = (mode, ...commands) => runPi(origin, process.env, mode, ...commands);
	const state = (id, matches) => until(async () => {
		const record = await imageStatus(profile, cwd, id);
		return matches(record.phase) ? record : undefined;
	}, () => imageStatus(profile, cwd, id).then(JSON.stringify));
	const phase = (id, expected) => state(id, phase => phase === expected);
	const finished = id => state(id, phase => ["succeeded", "failed", "submission_unknown"].includes(phase));
	const idle = () => until(async () => !await readEndpoint(stateDir(profile)));
	return { profile, cwd, root, origin, children, calls, held, config, command, pi, runPi, status: id => imageStatus(profile, cwd, id), phase, finished, idle };
}

function accepted(notice) {
	const id = /^Image task accepted: (\S+)/u.exec(notice)?.[1];
	assert.ok(id, notice);
	return id;
}

await test("Pi TUI waits for the standalone worker and publishes once; RPC replay does not send again", { timeout: 50_000 }, async t => {
	const f = await fixture(t);
	assert.deepEqual(await taskIds(stateDir(f.profile)), []);
	const waiting = f.pi("tui", "/image fixture-held");
	void waiting.catch(() => {});
	await until(() => f.held.has("fixture-held"));
	const [id] = await taskIds(stateDir(f.profile));
	assert.ok(id);
	assert.equal(f.calls.length, 1);
	assert.match(f.calls[0].url, /^https:\/\/chatgpt\.com\/backend-api\/codex\/images\/generations$/u);
	assert.equal(f.calls[0].auth, `Bearer ${codex}`);
	const rpc = await f.pi("rpc", `/image status ${id}`, "/image openai-flare-26 busy-fixture");
	assert.match(rpc.notices[0], /submitting/u);
	assert.match(rpc.notices[1], /已有图片任务/u);
	assert.equal(f.calls.length, 1);
	f.held.get("fixture-held")();
	const finished = await f.phase(id, "succeeded");
	const tui = await waiting;
	assert.notEqual(tui.pid, f.calls[0].pid);
	assert.deepEqual(tui.notices, ["已保存 1 张图片"]);
	assert.equal(tui.entries.length, 1);
	assert.equal(tui.entries[0].data.path, finished.output.path);
	assert.equal(tui.entries[0].data.prompt, "fixture-held");
	await f.idle();
	const reopened = await f.pi("rpc", `/image status ${id}`, `/image status ${id}`);
	assert.match(reopened.notices[0], /Saved 1 image\(s\):[\s\S]*file:\/\//u);
	assert.equal(reopened.entries.length, 1);
	assert.deepEqual(await readFile(finished.output.path), png);
	const recordText = await readFile(path.join(stateDir(f.profile), `${id}.json`), "utf8");
	assert.doesNotMatch(recordText, /fixture-held|never-handoff-refresh|signature/u);
	for (const replacement of ["changed fixture result", Buffer.alloc(png.length)]) {
		await writeFile(finished.output.path, replacement);
		const changed = await f.pi("rpc", `/image status ${id}`);
		assert.match(changed.notices[0], /结果文件已丢失或变更/u);
		assert.doesNotMatch(changed.notices[0], /file:\/\//u);
		assert.equal(changed.entries.length, 0);
	}

	const first = await f.pi("rpc", "/image request-id",
		"/image openai --quality --request-id {issued-id} --quality high -- replay-fixture",
		"/image openai --request-id {issued-id} --quality high -- replay-fixture");
	assert.match(first.notices[1], /--quality requires a value/u);
	const stable = accepted(first.notices[2]);
	assert.equal(first.notices[0], `Image request ID: ${stable}`);
	await f.phase(stable, "succeeded");
	const retry = await f.pi("rpc", `/image openai --request-id ${stable} --quality high -- replay-fixture`,
		`/image openai --request-id ${stable} --quality high -- another-intent`);
	assert.equal(accepted(retry.notices[0]), stable);
	assert.match(retry.notices[1], /conflicts/u);
	assert.equal(f.calls.filter(call => call.prompt === "replay-fixture").length, 1);
});

await test("RPC validates an SVG snapshot before publishing the link, even after same-size replacement", { timeout: 20_000 }, async t => {
	const f = await fixture(t);
	const root = stateDir(f.profile);
	await privateDir(root, true);
	const id = newImageTaskId();
	const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#000"/></svg>';
	const [output] = await saveGeneratedImages(f.cwd, "openai", "gpt-image-2.6-flare", [
		{ data: Buffer.from(svg).toString("base64"), mimeType: "image/svg+xml" },
	], undefined, id);
	await writeTask(root, { id, cwd: f.cwd, intent: "fixture", createdAt: Date.now(), provider: "openai", model: "gpt-image-2.6-flare", phase: "succeeded", output });
	const valid = await f.pi("rpc", `/image status ${id}`);
	assert.match(valid.notices[0], /Saved 1 image\(s\):[\s\S]*file:\/\//u);
	assert.equal(valid.entries.length, 1);
	const tampered = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><script/></svg>'.padEnd(output.bytes);
	assert.equal(Buffer.byteLength(tampered), output.bytes);
	await writeFile(output.path, tampered);
	const invalid = await f.pi("rpc", `/image status ${id}`);
	assert.match(invalid.notices[0], /结果文件已丢失或变更/u);
	assert.doesNotMatch(invalid.notices[0], /file:\/\//u);
	assert.deepEqual(invalid.entries, []);
});

await test("a timed-out control probe cannot classify a locked task as interrupted", { timeout: 25_000 }, async t => {
	const f = await fixture(t);
	t.after(interceptWorker(f.origin, f.children, { pauseDispatch: true, pauseProbe: true }));
	const cmd = f.command("paused before POST");
	const submit = (command, id, authorize = openaiAuth) => submitImageTask(f.profile, f.cwd, command, [], authorize, id);
	const task = await submit(cmd);
	const receiptPath = path.join(stateDir(f.profile), `${task.id}.json`);
	await until(() => exists(`${receiptPath}.paused`));
	assert.equal((await f.status(task.id)).phase, "unreachable");
	const rpc = await f.pi("rpc", `/image status ${task.id}`, "/image tasks", `/image cancel ${task.id}`);
	assert.match(rpc.notices[0], /unreachable[\s\S]*不要换 ID/u);
	assert.match(rpc.notices[1], /unreachable/u);
	assert.match(rpc.notices[2], /暂不可达，未确认取消/u);
	assert.equal((await submit(cmd, task.id, () => assert.fail("Replay acquired authorization"))).phase, "unreachable");
	await assert.rejects(submit(f.command("must not submit while probe is held")), /已有图片任务/u);
	assert.deepEqual(f.calls, []);
	await writeFile(`${receiptPath}.resume`, "");
	await f.phase(task.id, "succeeded");
	await f.idle();
	assert.deepEqual(f.calls.map(call => call.prompt), [cmd.prompt]);
});

await test("cancel keeps the lock until actual fetch settles; a killed executor never replays", { timeout: 35_000 }, async t => {
	const f = await fixture(t);
	const restore = interceptWorker(f.origin, f.children);
	t.after(restore);
	const submit = (command, id) => submitImageTask(f.profile, f.cwd, command, [], openaiAuth, id);
	const held = await submit(f.command("fixture-ignore-abort"));
	await until(() => f.held.has("fixture-ignore-abort"));
	await cancelImageTask(f.profile, f.cwd, held.id);
	assert.equal((await f.status(held.id)).phase, "cancel_requested");
	await assert.rejects(submit(f.command("must not submit")), /已有图片任务/u);
	f.held.get("fixture-ignore-abort")();
	assert.equal((await f.phase(held.id, "submission_unknown")).output, undefined);
	await f.idle();
	assert.equal(f.calls.length, 1);

	const cmd = f.command("fixture-held-kill");
	const task = await submit(cmd);
	await until(() => f.held.has("fixture-held-kill"));
	assert.equal(f.children.at(-1).kill("SIGKILL"), true);
	await f.phase(task.id, "submission_unknown");
	assert.equal((await submit(cmd, task.id)).phase, "submission_unknown");
	assert.equal(f.calls.length, 2);
	await assert.rejects(submit(f.command("expired"), newImageTaskId(Date.now() - RETENTION_MS - 1000)), /expired/u);
});

await test("Escape racing acceptance can cancel the worker without releasing its dispatch lock", { timeout: 20_000 }, async t => {
	const f = await fixture(t);
	t.after(interceptWorker(f.origin, f.children, { pauseDispatch: true }));
	const escape = new AbortController();
	const authorization = Promise.withResolvers();
	const pending = submitImageTask(f.profile, f.cwd, f.command("cancel before dispatch"), [], () => {
		authorization.resolve();
		return openaiAuth();
	}, undefined, undefined, escape.signal);
	await authorization.promise;
	// Deliver Escape just before the submitter's IPC handler receives the accepted receipt.
	f.children[0].prependListener("message", message => { if (message.type === "receipt") escape.abort(); });
	const task = await pending;
	assert.ok(escape.signal.aborted);
	const receiptPath = path.join(stateDir(f.profile), `${task.id}.json`);
	await until(() => exists(`${receiptPath}.paused`));
	await cancelImageTask(f.profile, f.cwd, task.id);
	// Give a faulty worker time to report cancellation and release the lock before resuming its write.
	await sleep(150);
	assert.equal((await f.status(task.id)).phase, "cancel_requested");
	await assert.rejects(submitImageTask(f.profile, f.cwd, f.command("must not submit while receipt is held"), [], openaiAuth), /已有图片任务/u);
	await writeFile(`${receiptPath}.resume`, "");
	await f.phase(task.id, "cancelled");
	await f.idle();
	assert.equal(f.calls.length, 0);
});

for (const stage of ["body", "download"]) for (const lateError of [false, true]) {
	await test(`cancel holds the lock during ${stage}; late ${lateError ? "error" : "data"} publishes nothing`, { timeout: 25_000 }, async t => {
		const f = await fixture(t);
		t.after(interceptWorker(f.origin, f.children));
		await saveImageKey(f.profile, "qwen", "fixture-wan");
		const submit = (prompt, model) => submitImageTask(f.profile, f.cwd, f.command(prompt, model), [], openaiAuth);
		const task = await submit(`fixture-${stage}`, stage === "download" ? "wan" : "openai-flare-26");
		await until(() => f.held.has(stage) && exists(path.join(f.profile, "fixture-reading-body")));
		await cancelImageTask(f.profile, f.cwd, task.id);
		assert.equal((await f.status(task.id)).phase, "cancel_requested");
		const busy = await f.pi("rpc", "/image openai-flare-26 must not run while the body is held");
		assert.match(busy.notices[0], /已有图片任务/u);
		assert.deepEqual(busy.entries, []);
		f.held.get(stage)(lateError);
		assert.equal((await f.phase(task.id, "submission_unknown")).output, undefined);
		await f.idle();
		assert.deepEqual(f.calls.map(call => call.method), stage === "download" ? ["POST", "GET"] : ["POST"]);
		assert.equal(await exists(path.join(f.cwd, ".pi", "generated-images")), false);
	});
}

await test("a credential FIFO is rejected before acceptance and the worker releases its lock", { timeout: 15_000, skip: process.platform === "win32" }, async t => {
	const f = await fixture(t);
	t.after(interceptWorker(f.origin, f.children));
	const credentials = getCredentialPath(f.profile);
	await mkdir(path.dirname(credentials), { mode: 0o700 });
	await exec("mkfifo", ["-m", "600", credentials], { timeout: 3000 });
	let authorizations = 0;
	await assert.rejects(submitImageTask(f.profile, f.cwd, f.command("invalid local credentials", "wan"), [], async () => {
		authorizations++;
		return { apiKey: "fixture-fallback", baseUrl: "https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1" };
	}, undefined, AbortSignal.timeout(5000)), /Cannot read image credential file.*no fallback or overwrite/u);
	const release = await until(() => tryLock(stateDir(f.profile)));
	await release();
	assert.ok((await lstat(credentials)).isFIFO());
	assert.deepEqual(await taskIds(stateDir(f.profile)), []);
	assert.equal(authorizations, 0);
	assert.deepEqual(f.calls, []);
});

await test("file > environment > registry; attachment is handed off by file with a bounded receipt", { timeout: 30_000 }, async t => {
	const f = await fixture(t);
	const restore = interceptWorker(f.origin, f.children);
	t.after(restore);
	const envName = "PI_IMAGE_QWEN_API_KEY";
	const old = process.env[envName];
	t.after(() => { if (old === undefined) delete process.env[envName]; else process.env[envName] = old; });
	process.env[envName] = "fixture-env";
	await saveImageKey(f.profile, "qwen", "fixture-file");
	let registry = 0;
	const authorize = async () => { registry++; return { apiKey: "fixture-registry", baseUrl: "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1" }; };
	for (const source of ["file", "env", "registry"]) {
		const images = [{ mimeType: "image/png", data: png.toString("base64") }];
		const task = await submitImageTask(f.profile, f.cwd, f.command(source, "wan", 1), images, authorize);
		await f.phase(task.id, "succeeded");
		await f.idle();
		const post = f.calls.find(call => call.prompt === source);
		assert.equal(post.auth, `Bearer fixture-${source}`);
		assert.match(post.url, /^https:\/\/token-plan\.cn-beijing\.maas\.aliyuncs\.com\/api\/v1\//u);
		assert.equal(post.body.input.messages[0].content[0].image, `data:image/png;base64,${images[0].data}`);
		assert.equal(registry, source === "registry" ? 1 : 0);
		assert.ok(!(await readdir(stateDir(f.profile))).includes("references"));
		if (source === "file") await rm(getCredentialPath(f.profile));
		if (source === "env") delete process.env[envName];
	}
	assert.ok(f.calls.filter(call => call.method === "GET").every(call => call.auth === undefined));
});

await test("detached Wan POST and HTTPS download follow Pi's loopback CONNECT policy", { timeout: 45_000 }, async t => {
	const f = await fixture(t);
	await saveImageKey(f.profile, "qwen", "fixture-proxy-key");
	const certPath = fileURLToPath(new URL("./fixtures/loopback-cert.pem", import.meta.url));
	// Public test-only key and certificate. Neither fixture accepts non-loopback peers.
	const [cert, key] = await Promise.all([readFile(certPath), readFile(new URL("./fixtures/loopback-key.pem", import.meta.url))]);
	const sockets = new Set();
	const servers = [];
	const track = socket => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		socket.on("error", () => {});
	};
	const listen = async server => {
		servers.push(server);
		server.on("connection", track);
		await new Promise((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", resolve);
		});
		return server.address().port;
	};
	t.after(async () => {
		for (const socket of sockets) socket.destroy();
		await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
	});
	const calls = [], tunnels = [], rejected = [];
	const originPort = await listen(createHttpsServer({ cert, key }, async (req, res) => {
		for await (const _ of req) { /* Consume the actual request. */ }
		calls.push({ method: req.method, auth: req.headers.authorization });
		if (req.method === "POST") {
			res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
				output: { choices: [{ message: { content: [{ image: `https://127.0.0.1:${originPort}/output` }] } }] },
			}));
		} else res.writeHead(200, { "content-type": "image/png" }).end(png);
	}));
	const provider = "token-plan.cn-beijing.maas.aliyuncs.com:443";
	const download = `127.0.0.1:${originPort}`;
	const proxy = createServer((_req, res) => res.writeHead(405).end());
	proxy.on("connect", (req, client, head) => {
		tunnels.push(req.url);
		if (![provider, download].includes(req.url)) return client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
		const upstream = connect(originPort, "127.0.0.1");
		track(upstream);
		client.on("close", () => upstream.destroy());
		upstream.on("error", () => client.destroy());
		upstream.on("connect", () => {
			client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			if (head.length) upstream.write(head);
			upstream.pipe(client).pipe(upstream);
		});
	});
	const rejectProxy = createServer((_req, res) => res.writeHead(405).end());
	rejectProxy.on("connect", (req, client) => {
		rejected.push(req.url);
		client.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
	});
	const good = `http://127.0.0.1:${await listen(proxy)}`;
	const unavailable = `http://127.0.0.1:${await listen(rejectProxy)}`;
	const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(https?_proxy|no_proxy|node_use_env_proxy|node_extra_ca_certs)$/iu.test(name)));
	const cases = [
		{ name: "HTTPS_PROXY only", proxyEnv: { HTTPS_PROXY: good }, expected: [provider, download] },
		{ name: "Pi httpProxy setting", proxyEnv: { IMAGE_FIXTURE_HTTP_PROXY_SETTING: good }, expected: [provider, download] },
		{ name: "HTTP fallback and live NO_PROXY", proxyEnv: {
			...(process.platform === "win32" ? { HTTP_PROXY: good } : { HTTP_PROXY: unavailable, http_proxy: good, HTTPS_PROXY: unavailable, https_proxy: "" }),
			NO_PROXY: "*", IMAGE_FIXTURE_NO_PROXY_AFTER_LOAD: download,
		}, expected: [provider] },
		{ name: "unavailable route", proxyEnv: { HTTPS_PROXY: unavailable }, expected: null },
	];
	if (process.platform !== "win32") {
		cases.push({ name: "lowercase HTTPS proxy wins", proxyEnv: { HTTPS_PROXY: unavailable, https_proxy: good }, expected: [provider, download] });
	}
	for (const { name, proxyEnv, expected } of cases) {
		calls.length = tunnels.length = rejected.length = 0;
		const rpc = await f.runPi("loopback-only", { ...env, ...proxyEnv, NODE_EXTRA_CA_CERTS: certPath }, "rpc",
			"/image request-id", "/image wan --request-id {issued-id} -- loopback proxy test");
		const id = accepted(rpc.notices[1]);
		const record = await f.finished(id);
		await f.idle();
		assert.equal(await exists(path.join(f.profile, "fixture-blocked-dns")), false, `${name}: attempted direct DNS`);
		if (expected === null) {
			assert.equal(record.phase, "submission_unknown");
			assert.deepEqual(tunnels, []);
			assert.deepEqual(calls, []);
			assert.deepEqual(rejected, [provider]);
		} else {
			assert.equal(record.phase, "succeeded", `${name}: ${record.detail}`);
			assert.deepEqual(rejected, []);
			assert.deepEqual(tunnels, expected, name);
			assert.deepEqual(calls, [{ method: "POST", auth: "Bearer fixture-proxy-key" }, { method: "GET", auth: undefined }], name);
			assert.deepEqual(await readFile(record.output.path), png);
		}
	}
});

await test("invalid auxiliary registry headers never reach provider POST or leak through receipt and status", { timeout: 30_000 }, async t => {
	const f = await fixture(t);
	t.after(interceptWorker(f.origin, f.children));
	const marker = "fixture-private-aux-value";
	for (const headers of [
		{ "x-auxiliary": `${marker}\r\ninvalid` },
		{ "x-auxiliary": `${marker}🐈` },
		{ "x-auxiliary": `${marker}\x01` },
		{ [`invalid name ${marker}`]: "invalid" },
		{ "x-auxiliary": { invalid: marker } },
	]) {
		const task = await submitImageTask(f.profile, f.cwd, f.command("invalid auxiliary header"), [], async () => ({ ...await openaiAuth(), headers }));
		await f.finished(task.id);
		await f.idle();
		const receipt = await readFile(path.join(stateDir(f.profile), `${task.id}.json`), "utf8");
		const rpc = await f.pi("rpc", `/image status ${task.id}`);
		for (const text of [receipt, rpc.notices[0]]) {
			assert.doesNotMatch(text, new RegExp(marker));
			assert.match(text, /Invalid image authorization headers/u);
		}
		assert.deepEqual(f.calls, []);
	}
});

await test("a POSIX markup FIFO is rejected without provider POST and releases the Profile lock", { timeout: 20_000, skip: process.platform === "win32" }, async t => {
	const f = await fixture(t);
	const local = path.join(f.root, "markup-package");
	await mkdir(local);
	await cp(new URL("../src", import.meta.url), path.join(local, "src"), { recursive: true });
	await symlink(fileURLToPath(new URL("../node_modules", import.meta.url)), path.join(local, "node_modules"), "dir");
	const model = f.config.models.find(item => item.key === "openai-flare-26");
	model.nativeCapabilities.markup.enabled = true;
	await writeFile(path.join(local, "package.json"), '{"type":"module"}');
	await writeFile(path.join(local, "models.jsonc"), JSON.stringify(f.config));
	await writeFile(path.join(f.cwd, "source.png"), png);
	await exec("mkfifo", [path.join(f.cwd, "overlay.png")], { timeout: 2000 });
	t.after(interceptWorker(f.origin, f.children, { workerEntry: path.join(local, "src", "background", "entry.ts") }));
	const command = resolveImageCommand({ prompt: "reject FIFO", help: false, referencePaths: ["source.png"], markupPath: "overlay.png" }, model, 0, f.config);
	const task = await submitImageTask(f.profile, f.cwd, command, [], openaiAuth);
	const record = await f.finished(task.id);
	assert.equal(record.phase, "failed");
	assert.equal(record.detail, "Markup PNG is not a file");
	const release = await until(() => tryLock(stateDir(f.profile)));
	await release();
	assert.deepEqual(f.calls, []);
});

await test("late native auth is not sent after controller cancellation; an expired token cannot generate", { timeout: 25_000 }, async t => {
	const f = await fixture(t);
	t.after(interceptWorker(f.origin, f.children));
	for (const event of ["shutdown", "Escape"]) {
		const controller = new AbortController();
		const entered = Promise.withResolvers();
		const auth = Promise.withResolvers();
		const cmd = f.command("late authorization must not generate");
		const id = await issueImageTaskId(f.profile, f.cwd);
		const lifetime = event === "shutdown" ? controller.signal : undefined;
		const escape = event === "Escape" ? controller.signal : undefined;
		const pending = submitImageTask(f.profile, f.cwd, cmd, [], () => { entered.resolve(); return auth.promise; }, id, lifetime, escape);
		const rejected = assert.rejects(pending, event === "shutdown" ? /No confirmed image receipt/u : { name: "AbortError" });
		await entered.promise;
		controller.abort();
		await rejected;
		auth.resolve(await openaiAuth());
		const child = f.children.at(-1);
		await until(() => child.exitCode !== null || child.signalCode !== null);
		await assert.rejects(f.status(id), /找不到/u);
		assert.equal(f.calls.length, 0);
	}
	const expired = `header.${Buffer.from(JSON.stringify({ exp: 1 })).toString("base64url")}.signature`;
	const acceptedTask = await submitImageTask(f.profile, f.cwd, f.command("expired token"), [], async () => ({ apiKey: expired, baseUrl: "https://chatgpt.com/backend-api" }));
	assert.match((await f.phase(acceptedTask.id, "failed")).detail, /expired before dispatch/u);
	assert.equal(f.calls.length, 0);
});

await test("lost IPC receipt still accepts exactly once and same-ID retries do no provider work", { timeout: 25_000 }, async t => {
	const f = await fixture(t);
	t.after(interceptWorker(f.origin, f.children, { loseReceipt: true }));
	const cmd = f.command("fixture-held-lost-receipt");
	const id = await issueImageTaskId(f.profile, f.cwd);
	await assert.rejects(submitImageTask(f.profile, f.cwd, cmd, [], openaiAuth, id), new RegExp(id));
	await until(() => f.held.has("fixture-held-lost-receipt"));
	const replay = await submitImageTask(f.profile, f.cwd, cmd, [], async () => assert.fail("Replay acquired authorization"), id);
	assert.equal(replay.id, id);
	assert.equal(f.calls.length, 1);
	f.held.get("fixture-held-lost-receipt")();
	await f.phase(id, "succeeded");
	await f.idle();
});

await test("a missing receipt does not permit the same ID to send again, including after Pi restarts", { timeout: 25_000 }, async t => {
	const f = await fixture(t);
	t.after(interceptWorker(f.origin, f.children));
	const cmd = f.command("fixture-lost-on-disk", "openai");
	const id = await issueImageTaskId(f.profile, f.cwd);
	const submit = (authorize = openaiAuth) => submitImageTask(f.profile, f.cwd, cmd, [], authorize, id);
	await submit();
	await f.phase(id, "succeeded");
	await f.idle();
	// Simulate the task receipt not surviving a crash after one billable POST.
	await rm(path.join(stateDir(f.profile), `${id}.json`));
	await assert.rejects(submit(() => assert.fail("Replay acquired authorization")), /No confirmed image receipt/u);
	const fresh = await f.pi("rpc", `/image openai --request-id ${id} -- ${cmd.prompt}`);
	assert.match(fresh.notices[0], /No confirmed image receipt.+Do not retry with a new ID/u);
	assert.equal(f.children.length, 1);
	assert.equal(f.calls.length, 1);
});

await test("published image survives final receipt failure without replay", { timeout: 20_000 }, async t => {
	const f = await fixture(t);
	t.after(interceptWorker(f.origin, f.children, { stateFailure: true }));
	const cmd = f.command("fixture-publication");
	const task = await submitImageTask(f.profile, f.cwd, cmd, [], openaiAuth);
	const record = await f.phase(task.id, "submission_unknown");
	await f.idle();
	const file = await findImageArtifact(record);
	assert.ok(file);
	assert.deepEqual(await readFile(file), png);
	assert.equal((await submitImageTask(f.profile, f.cwd, cmd, [], openaiAuth, task.id)).phase, "submission_unknown");
	assert.equal(f.calls.length, 1);
});
