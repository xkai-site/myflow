import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect } from "node:net";
import { access, cp, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { cancelImageTask, checkImageResult, findImageArtifact, imageStatus, imageTasks, issueImageTaskId, submitImageTask } from "../src/background/client.ts";
import { newImageTaskId, RETENTION_MS } from "../src/background/protocol.ts";
import { consumeTaskId, privateDir, readEndpoint, stateDir, tryLock, writeTask } from "../src/background/state.ts";
import { resolveImageCommand } from "../src/command.ts";
import { saveGeneratedImages } from "../src/image-files.ts";
import { readImageConfig } from "../src/model-config.ts";
import { interceptWorker } from "./worker-fixture.mjs";

const exec = promisify(execFile);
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
	const root = await mkdtemp(path.join(await realpath(tmpdir()), "image-task-"));
	const profile = path.join(root, ".image");
	const cwd = path.join(root, "project");
	await Promise.all([mkdir(profile, { mode: 0o700 }), mkdir(cwd)]);
	const calls = [];
	const held = new Map();
	const children = [];
	const server = createServer(async (req, res) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
		const prompt = body?.prompt;
		const call = { method: req.method, prompt, body, pid: Number(req.headers["x-fixture-pid"]), url: req.headers["x-fixture-original"], auth: req.headers.authorization };
		calls.push(call);
		if (prompt?.startsWith("fixture-held") || prompt?.startsWith("fixture-ignore-abort")) await new Promise(resolve => { held.set(prompt, resolve); res.once("close", resolve); });
		const payload = Buffer.from(JSON.stringify({ data: [{ b64_json: png.toString("base64") }] }));
		res.writeHead(200, { "content-type": "application/json" });
		if (prompt?.startsWith("fixture-body")) {
			res.write(payload.subarray(0, 1));
			held.set("body", fail => {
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
	const state = (id, matches) => until(async () => {
		const record = await imageStatus(profile, cwd, id);
		return matches(record.phase) ? record : undefined;
	}, () => imageStatus(profile, cwd, id).then(JSON.stringify));
	const phase = (id, expected) => state(id, phase => phase === expected);
	const finished = id => state(id, phase => ["succeeded", "failed", "submission_unknown"].includes(phase));
	const idle = () => until(async () => !await readEndpoint(stateDir(profile)));
	return { profile, cwd, root, origin, children, calls, held, config, command, status: id => imageStatus(profile, cwd, id), phase, finished, idle };
}

await test("CLI status and same-ID replay reject malformed on-disk receipts", { timeout: 20_000 }, async t => {
	const f = await fixture(t);
	t.after(interceptWorker(f.origin, f.children));
	const id = await issueImageTaskId(f.profile, f.cwd);
	const name = path.join(stateDir(f.profile), `${id}.json`);
	const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
	const status = () => exec(process.execPath, [cli, "status", id], {
		cwd: f.cwd, env: { HOME: f.root, USERPROFILE: f.root, SystemRoot: process.env.SystemRoot }, timeout: 5_000,
	});
	const cmd = f.command("must not dispatch with a malformed receipt");
	const receipt = { id, cwd: f.cwd, intent: "fixture", createdAt: Date.now(), provider: cmd.provider, model: cmd.model, phase: "succeeded" };
	const persist = change => writeFile(name, JSON.stringify({ ...receipt, ...change }), { mode: 0o600 });
	const [{ sha256: _sha256, ...legacyOutput }] = await saveGeneratedImages(f.cwd, cmd.provider, cmd.model, [
		{ data: png.toString("base64"), mimeType: "image/png" },
	], undefined, id);
	await persist({ output: legacyOutput });
	assert.equal((await status()).stdout, `${id} succeeded\n${legacyOutput.path}\n`);

	for (const [label, change] of [
		["missing output", {}],
		["null output", { output: null }],
		["empty output", { output: {} }],
		["invalid output metadata", { output: { ...legacyOutput, bytes: String(legacyOutput.bytes) } }],
		["null digest", { output: { ...legacyOutput, sha256: null } }],
		["non-success with output", { phase: "failed", output: legacyOutput }],
		["non-success with null output", { phase: "accepted", output: null }],
	]) {
		await t.test(label, async () => {
			await persist(change);
			await assert.rejects(status(), { code: 1, stdout: "", stderr: "Invalid saved image task\n" });
			await assert.rejects(submitImageTask(f.profile, f.cwd, cmd, [], () => assert.fail("Replay acquired authorization"), id),
				/Invalid saved image task/u);
		});
	}
	assert.equal(f.children.length, 0);
	assert.deepEqual(f.calls, []);
});

await test("status validates the SVG artifact even after same-size replacement", { timeout: 20_000 }, async t => {
	const f = await fixture(t);
	const root = stateDir(f.profile);
	await privateDir(root, true);
	const id = newImageTaskId();
	const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#000"/></svg>';
	const [output] = await saveGeneratedImages(f.cwd, "openai", "gpt-image-2.6-flare", [
		{ data: Buffer.from(svg).toString("base64"), mimeType: "image/svg+xml" },
	], undefined, id);
	await writeTask(root, { id, cwd: f.cwd, intent: "fixture", createdAt: Date.now(), provider: "openai", model: "gpt-image-2.6-flare", phase: "succeeded", output });
	const record = await f.status(id);
	checkImageResult(record, record.output);
	assert.throws(() => checkImageResult(record, { ...output, path: path.join(f.root, `${id}-escape.svg`) }), /Invalid image result path/);
	const tampered = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><script/></svg>'.padEnd(output.bytes);
	assert.equal(Buffer.byteLength(tampered), output.bytes);
	await writeFile(output.path, tampered);
	assert.throws(() => checkImageResult(record, record.output), /结果文件已丢失或变更/u);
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
	assert.equal((await imageTasks(f.profile, f.cwd))[0].phase, "unreachable");
	await assert.rejects(cancelImageTask(f.profile, f.cwd, task.id), /暂不可达，未确认取消/u);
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

await test("cancellation racing acceptance can cancel the worker without releasing its dispatch lock", { timeout: 20_000 }, async t => {
	const f = await fixture(t);
	t.after(interceptWorker(f.origin, f.children, { pauseDispatch: true }));
	const cancel = new AbortController();
	const authorization = Promise.withResolvers();
	const pending = submitImageTask(f.profile, f.cwd, f.command("cancel before dispatch"), [], () => {
		authorization.resolve();
		return openaiAuth();
	}, undefined, undefined, cancel.signal);
	await authorization.promise;
	// Request cancellation just before the submitter's IPC handler receives the accepted receipt.
	f.children[0].prependListener("message", message => { if (message.type === "receipt") cancel.abort(); });
	const task = await pending;
	assert.ok(cancel.signal.aborted);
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

for (const lateError of [false, true]) {
	await test(`cancel holds the lock during response body; late ${lateError ? "error" : "data"} publishes nothing`, { timeout: 25_000 }, async t => {
		const f = await fixture(t);
		t.after(interceptWorker(f.origin, f.children));
		const task = await submitImageTask(f.profile, f.cwd, f.command("fixture-body"), [], openaiAuth);
		await until(() => f.held.has("body") && exists(path.join(f.profile, "fixture-reading-body")));
		await cancelImageTask(f.profile, f.cwd, task.id);
		assert.equal((await f.status(task.id)).phase, "cancel_requested");
		await assert.rejects(submitImageTask(f.profile, f.cwd, f.command("busy"), [], () => assert.fail("Busy profile requested authorization")), /已有图片任务/u);
		f.held.get("body")(lateError);
		assert.equal((await f.phase(task.id, "submission_unknown")).output, undefined);
		await f.idle();
		assert.deepEqual(f.calls.map(call => call.method), ["POST"]);
		assert.equal(await exists(path.join(f.cwd, ".pi", "generated-images")), false);
	});
}

await test("attachment is handed off by file for a single authorized edit", { timeout: 30_000 }, async t => {
	const f = await fixture(t);
	t.after(interceptWorker(f.origin, f.children));
	const images = [{ mimeType: "image/png", data: png.toString("base64") }];
	const task = await submitImageTask(f.profile, f.cwd, f.command("edit", "openai", 1), images, openaiAuth);
	await f.phase(task.id, "succeeded");
	await f.idle();
	assert.equal(f.calls.length, 1);
	const [post] = f.calls;
	assert.equal(post.auth, `Bearer ${codex}`);
	assert.equal(post.url, "https://chatgpt.com/backend-api/codex/images/edits");
	assert.equal(post.body.images[0].image_url, `data:image/png;base64,${images[0].data}`);
	assert.ok(!(await readdir(stateDir(f.profile))).includes("references"));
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
		const record = await f.status(task.id);
		for (const text of [receipt, record.detail]) {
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

await test("late authorization is not sent after controller cancellation; an expired token cannot generate", { timeout: 25_000 }, async t => {
	const f = await fixture(t);
	t.after(interceptWorker(f.origin, f.children));
	for (const event of ["shutdown", "cancel"]) {
		const controller = new AbortController();
		const entered = Promise.withResolvers();
		const auth = Promise.withResolvers();
		const cmd = f.command("late authorization must not generate");
		const id = await issueImageTaskId(f.profile, f.cwd);
		const lifetime = event === "shutdown" ? controller.signal : undefined;
		const cancel = event === "cancel" ? controller.signal : undefined;
		const pending = submitImageTask(f.profile, f.cwd, cmd, [], () => { entered.resolve(); return auth.promise; }, id, lifetime, cancel);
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

// 只观测已签发的原文件；锁、领取、删除及其他文件的同步仍走真实文件系统。
async function interceptReservationSync(t, name, onSync) {
	const file = await open(name);
	const prototype = Object.getPrototypeOf(file);
	const original = await file.stat({ bigint: true }).finally(() => file.close());
	assert.ok(original.size > 0n);
	const sync = prototype.sync;
	t.mock.method(prototype, "sync", async function() {
		const info = await this.stat({ bigint: true });
		if (info.dev !== original.dev || info.ino !== original.ino) return sync.call(this);
		return onSync(info, () => sync.call(this));
	});
}

await test("claim syncs the empty original reservation before unlink", async t => {
	const f = await fixture(t);
	const id = await issueImageTaskId(f.profile, f.cwd);
	const name = path.join(stateDir(f.profile), "reservations", id);
	let syncedSize;
	await interceptReservationSync(t, name, async (info, sync) => {
		await sync();
		const linked = await stat(name, { bigint: true });
		assert.equal(linked.dev, info.dev);
		assert.equal(linked.ino, info.ino);
		syncedSize = info.size;
	});
	assert.equal(await consumeTaskId(f.profile, f.cwd, id), true);
	assert.equal(syncedSize, 0n, "the original reservation must be empty at sync");
	assert.equal(await exists(name), false);
});

await test("reservation sync failure blocks the worker and image request", async t => {
	const f = await fixture(t);
	t.after(interceptWorker(f.origin, f.children));
	const id = await issueImageTaskId(f.profile, f.cwd);
	const name = path.join(stateDir(f.profile), "reservations", id);
	const failure = new Error("reservation sync failed");
	await interceptReservationSync(t, name, () => { throw failure; });
	const submit = () => submitImageTask(f.profile, f.cwd, f.command("must not dispatch"), [], openaiAuth, id);
	await assert.rejects(submit(), error => error === failure);
	assert.equal(f.children.length, 0);
	assert.deepEqual(f.calls, []);
	assert.equal((await readFile(name)).length, 0);
	await assert.rejects(submit(), /No confirmed image receipt/u);
	assert.equal(f.children.length, 0);
	assert.deepEqual(f.calls, []);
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

await test("a missing receipt does not permit the same ID to authorize or send again", { timeout: 25_000 }, async t => {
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

await test("detached Codex POST respects proxy selection and never falls back to direct", { timeout: 45_000 }, async t => {
	const f = await fixture(t);
	const cli = fileURLToPath(new URL("./proxy-cli.mjs", import.meta.url));
	const credential = { type: "oauth", access: codex, refresh: "fixture-refresh", expires: Date.now() + 3_600_000 };
	await writeFile(path.join(f.profile, "auth.json"), JSON.stringify({ "openai-codex": credential }), { mode: 0o600 });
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
		res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ b64_json: png.toString("base64") }] }));
	}));
	const provider = "chatgpt.com:443";
	const proxy = createServer((_req, res) => res.writeHead(405).end());
	proxy.on("connect", (req, client, head) => {
		tunnels.push(req.url);
		if (req.url !== provider) return client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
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
	const env = { HOME: f.root, USERPROFILE: f.root, SystemRoot: process.env.SystemRoot, NODE_EXTRA_CA_CERTS: certPath };
	const cases = [
		{ name: "HTTPS_PROXY only", proxyEnv: { HTTPS_PROXY: good }, expected: [provider] },
		{ name: "HTTP fallback and NO_PROXY", proxyEnv: {
			...(process.platform === "win32" ? { HTTP_PROXY: good } : { HTTP_PROXY: unavailable, http_proxy: good, HTTPS_PROXY: unavailable, https_proxy: "" }),
			NO_PROXY: "localhost",
		}, expected: [provider] },
		{ name: "unavailable route", proxyEnv: { HTTPS_PROXY: unavailable }, expected: null },
	];
	if (process.platform !== "win32") {
		cases.push({ name: "lowercase HTTPS proxy wins", proxyEnv: { HTTPS_PROXY: unavailable, https_proxy: good }, expected: [provider] });
	}
	for (const { name, proxyEnv, expected } of cases) {
		calls.length = tunnels.length = rejected.length = 0;
		const id = await issueImageTaskId(f.profile, f.cwd);
		const { stdout } = await exec(process.execPath, [cli, "generate", "openai", "--request-id", id, "--", name], {
			cwd: f.cwd, env: { ...env, ...proxyEnv }, timeout: 20_000,
		});
		assert.equal(stdout, `${id} accepted\n`);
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
			assert.deepEqual(calls, [{ method: "POST", auth: `Bearer ${codex}` }], name);
			assert.deepEqual(await readFile(record.output.path), png);
		}
	}
});
