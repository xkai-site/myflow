import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs, { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { request } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { drainVideoExecutor, sendVideoAction, videoTaskSnapshot, videoTaskStatus } from "../src/background/client.ts";
import { MAX_ACTIVE_TASKS, MAX_QUEUED_TASKS, RETENTION_MS, newTaskId, type SubmitVideo, type TaskRecord } from "../src/background/protocol.ts";
import { createScheduler } from "../src/background/scheduler.ts";
import { backgroundDir, publishEndpoint, readEndpoint, replaceStateFile, TaskStore } from "../src/background/state.ts";
import { getTaskStorePath } from "../src/task-store.ts";
import type { VideoGenerationConfig, VideoPublication } from "../src/types.ts";
import { downloadAndSaveVideo, writeVideoChunk } from "../src/video-files.ts";

const worker = fileURLToPath(new URL("./background-fixture.ts", import.meta.url));
const MP4 = Buffer.from("000000186674797069736f6d0000020069736f6d", "hex");

async function waitFor<T>(read: () => Promise<T | undefined | false>): Promise<T> {
	const deadline = performance.now() + 8000;
	while (performance.now() < deadline) {
		const value = await read();
		if (value) return value;
		await sleep(25);
	}
	throw new Error("Video fixture timed out");
}

async function fixture(t: TestContext) {
	const root = await mkdtemp(path.join(tmpdir(), "video-executor-fixture-"));
	const agent = path.join(root, "agent");
	const cwd = path.join(root, "workspace");
	const configDir = path.join(agent, "pi-video-generation");
	await Promise.all([mkdir(cwd), mkdir(configDir, { recursive: true })]);
	const config = JSON.parse(await readFile(new URL("../model.json", import.meta.url), "utf8")) as VideoGenerationConfig;
	Object.assign(config.providers[0], { baseUrl: "https://video.example.test", apiKey: "fixture-key", pollIntervalMs: 1000 });
	await writeFile(path.join(configDir, "model.json"), JSON.stringify(config));
	const dir = backgroundDir(agent);
	const actions = (prompt: string): SubmitVideo => ({ action: "submit", cwd, id: newTaskId(), providerId: config.providers[0].id,
		modelId: config.models[0].id, task: "t2v", prompt, parameters: {}, images: [] });
	const records = () => videoTaskSnapshot(agent, cwd).then(snapshot => snapshot.tasks);
	const children: (() => Promise<void>)[] = [];
	t.after(async () => {
		for (const close of children) await close();
		// On Windows the detached executor can still hold its cwd briefly after removing the endpoint.
		await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
	});
	async function start(idle = 4000) {
		const child = spawn(process.execPath, [worker, agent, root], { stdio: ["ignore", "ignore", "inherit"],
			env: { ...process.env, VIDEO_TEST_IDLE_MS: String(idle) } });
		const done = once(child, "exit");
		const stop = async (signal: NodeJS.Signals = "SIGTERM") => {
			if (child.exitCode === null && child.signalCode === null) child.kill(signal);
			await done;
		};
		children.push(stop);
		const endpoint = await waitFor(() => readEndpoint(dir));
		return { child, endpoint, done, stop };
	}
	return { root, agent, cwd, dir, config, actions, records, start };
}

await test("one writer, missing controller receipt, conflict and unknown remote receipt never resubmit", { timeout: 25_000 }, async t => {
	const { root, agent, dir, actions, records, start } = await fixture(t);
	const internal = await start();
	const contender = await start();
	assert.equal((await contender.done)[0], 0);
	assert.deepEqual(await readEndpoint(dir), internal.endpoint);
	const forbidden = await new Promise<number | undefined>((resolve, reject) => {
		const req = request({ hostname: "127.0.0.1", port: internal.endpoint.port, method: "POST", path: "/tasks" }, response => {
			response.resume();
			resolve(response.statusCode);
		});
		req.on("error", reject);
		req.end();
	});
	assert.equal(forbidden, 403);
	if (process.platform !== "win32") assert.equal((await stat(path.join(dir, "endpoint.json"))).mode & 0o777, 0o600);
	const original = actions("lost-provider-receipt");
	const body = JSON.stringify(original);
	await new Promise<void>((resolve, reject) => {
		const req = request({ hostname: "127.0.0.1", port: internal.endpoint.port, method: "POST", path: "/tasks",
			headers: { authorization: `Bearer ${internal.endpoint.token}`, "x-myflow-instance": internal.endpoint.instance,
				"content-length": Buffer.byteLength(body) } }, response => {
			response.destroy(); // The controller never reads the accepted response.
			resolve();
		});
		req.on("error", reject);
		req.end(body);
	});
	await waitFor(async () => (await records()).find(record => record.id === original.id && record.phase === "submission_unknown"));
	assert.equal((await sendVideoAction(agent, original)).phase, "submission_unknown");
	await assert.rejects(sendVideoAction(agent, { ...original, prompt: "new intent" }), /different intent/);
	await assert.rejects(sendVideoAction(agent, { action: "resume", cwd: original.cwd, id: original.id }), /No remote task ID/);
	const requests = (await readFile(path.join(root, "requests.jsonl"), "utf8")).trim().split("\n");
	assert.equal(requests.length, 1);
	assert.match(requests[0], /"event":"submit"/u);
	const state = await readFile(path.join(dir, "tasks", `${original.id}.json`), "utf8");
	assert.doesNotMatch(state, /fixture-key|lost-provider-receipt|video.example.test/u);
	await publishEndpoint(dir, { ...internal.endpoint, protocol: 999 });
	await assert.rejects(sendVideoAction(agent, actions("must not submit")), /version differs/u);
	await publishEndpoint(dir, internal.endpoint);
	assert.equal((await internal.done)[0], 0);
	assert.equal(await readEndpoint(dir), undefined);
});

await test("forced exit does not replay; legacy and interrupted task IDs are recovered only by user request", { timeout: 25_000 }, async t => {
	const { root, agent, cwd, dir, actions, records, start } = await fixture(t);
	const first = await start();
	const payload = actions("interrupted");
	const accepted = await sendVideoAction(agent, payload);
	const running = await waitFor(async () => {
		const record = (await records()).find(item => item.id === accepted.id);
		if (record?.phase === "running") return record;
		if (record && !["queued", "submitting", "pending"].includes(record.phase)) {
			assert.fail(`Expected running before forced exit; got ${record.phase}: ${record.detail ?? "no detail"}`);
		}
		return undefined;
	});
	const held = actions("hold-provider-receipt");
	await sendVideoAction(agent, held);
	await waitFor(async () => (await readFile(path.join(root, "requests.jsonl"), "utf8")).includes("hold-provider-receipt"));
	await first.stop("SIGKILL");
	assert.equal((await records()).find(item => item.id === accepted.id)?.phase, "interrupted");
	assert.equal((await records()).find(item => item.id === held.id)?.phase, "submission_unknown");
	await rm(path.join(dir, "endpoint.json"), { force: true });
	const legacy = getTaskStorePath(cwd);
	await mkdir(path.dirname(legacy), { recursive: true });
	const legacyText = JSON.stringify({ version: 1, tasks: [{ taskId: "legacy-task", providerId: payload.providerId,
		modelId: payload.modelId, task: "t2v", createdAt: 1, status: "RUNNING", parameters: {} }] });
	await writeFile(legacy, legacyText);
	const occupied = path.join(path.dirname(legacy), `${accepted.id}.mp4`);
	const unrelated = Buffer.concat([MP4, Buffer.from("unrelated")]);
	await writeFile(occupied, unrelated);
	await Promise.all([running.remoteId, "legacy-task"].map(id => writeFile(path.join(root, `${id}.state`), "SUCCEEDED")));
	await start();
	assert.equal((await records()).find(item => item.id === accepted.id)?.phase, "interrupted");
	assert.equal((await sendVideoAction(agent, payload)).phase, "interrupted");
	assert.equal((await sendVideoAction(agent, held)).phase, "submission_unknown");
	const resume = { action: "resume", cwd, id: accepted.id } as const;
	const requestsBeforeResume = await readFile(path.join(root, "requests.jsonl"), "utf8");
	await assert.rejects(sendVideoAction(agent, resume), { status: 409, message: /Cannot verify ownership/u });
	assert.equal((await records()).find(item => item.id === accepted.id)?.phase, "interrupted");
	assert.deepEqual(await readFile(occupied), unrelated);
	assert.equal(await readFile(path.join(root, "requests.jsonl"), "utf8"), requestsBeforeResume);
	await rename(occupied, `${occupied}.saved`);
	await sendVideoAction(agent, resume);
	await sendVideoAction(agent, { action: "resume", cwd, id: "legacy-task" });
	await waitFor(async () => (await records()).filter(item => item.phase === "succeeded").length === 2);
	assert.equal(await readFile(legacy, "utf8"), legacyText);
	assert.deepEqual((await videoTaskSnapshot(agent, cwd)).legacy, []);
	assert.equal((await readFile(path.join(root, "requests.jsonl"), "utf8")).match(/"event":"submit"/gu)?.length, 2);
});

await test("duplicate provider IDs are read-only aliases; mutations use project-local IDs across executor restarts", async t => {
	const { cwd, root, dir, agent, actions, start } = await fixture(t);
	const other = path.join(root, "other");
	await mkdir(other);
	const store = new TaskStore(dir);
	await store.initialize();
	const { id, providerId, modelId, task } = actions("unused");
	const now = Date.now();
	const older: TaskRecord = { id, providerId, modelId, task, cwd: await realpath(cwd), instance: "previous", intent: "fixture",
		createdAt: now - 1, updatedAt: now, phase: "failed", remoteId: "shared", parameters: {} };
	const newer: TaskRecord = { ...older, id: newTaskId(), phase: "cancelled", createdAt: now };
	const alias = { ...newer, id: newTaskId(), remoteId: older.id };
	const foreign = { ...newer, cwd: await realpath(other), id: newTaskId() };
	for (const item of [older, newer, alias, foreign]) await store.write(item);

	for (let restart = 0; restart < 2; restart++) {
		const worker = await start();
		assert.deepEqual(await videoTaskStatus(agent, cwd, "shared"), newer);
		assert.deepEqual(await videoTaskStatus(agent, cwd, older.id), older);
		for (const action of ["cancel", "resume"] as const) {
			await assert.rejects(sendVideoAction(agent, { action, cwd, id: "shared" }), { status: 409, message: /use a local task ID/u });
			assert.deepEqual(await sendVideoAction(agent, { action, cwd, id: older.id }), older);
			assert.deepEqual(await sendVideoAction(agent, { action, cwd, id: newer.id }), newer);
			assert.deepEqual(await sendVideoAction(agent, { action, cwd: other, id: "shared" }), foreign);
			await assert.rejects(sendVideoAction(agent, { action, cwd: other, id: older.id }), { status: 404 });
		}
		assert.equal(await drainVideoExecutor(agent), true);
		assert.deepEqual(await worker.done, [0, null]);
	}
	await assert.rejects(stat(path.join(root, "requests.jsonl")), { code: "ENOENT" });
});

await test("persistent acceptance is required; an already published file survives a final state write failure", async t => {
	const { cwd, dir, agent, actions } = await fixture(t);
	await mkdir(dir, { mode: 0o700 });
	const store = new TaskStore(dir);
	const originalWrite = store.write.bind(store);
	let failFirstWrite = true;
	let failCompletion = true;
	t.mock.method(store, "write", async (record: TaskRecord) => {
		if (failFirstWrite || (record.phase === "succeeded" && failCompletion)) {
			failCompletion = false;
			throw new Error("synthetic disk-full");
		}
		await originalWrite(record);
	});
	let posts = 0;
	let downloads = 0;
	let polls = 0;
	const fetch: typeof globalThis.fetch = async (input, options) => {
		if (options?.method === "POST") {
			posts++;
			return Response.json({ output: { task_id: "test", task_status: "PENDING" } });
		}
		if (String(input).endsWith(".mp4")) {
			downloads++;
			return new Response(MP4);
		}
		polls++;
		return Response.json({ output: { task_id: "test", task_status: "SUCCEEDED", video_url: "https://video.example.test/output.mp4" } });
	};
	const create = (instance: string) => createScheduler({ agentDir: agent, instance, store, fetch, onIdle() {}, onStoreError() {} });
	const rejected = await create("rejected");
	await assert.rejects(rejected.dispatch(actions("must not go out")), /disk-full/u);
	assert.equal(posts, 0);
	failFirstWrite = false;
	failCompletion = true;
	const first = await create("first");
	const accepted = await first.dispatch(actions("durable artifact"));
	await waitFor(async () => first.isIdle());
	const interrupted = await store.findLocal(accepted.id);
	assert.equal(interrupted?.phase, "needs_resume");
	assert.equal(interrupted.publication?.bytes, MP4.length);
	await rm(path.join(agent, "pi-video-generation", "model.json"));
	const resumed = await create("resumed");
	const resume = () => resumed.dispatch({ action: "resume", cwd, id: accepted.id });
	const artifact = path.join(path.dirname(getTaskStorePath(cwd)), `${accepted.id}.mp4`);
	await rename(artifact, `${artifact}.original`);
	await writeFile(artifact, MP4);
	await assert.rejects(resume(), { status: 409, message: /Cannot verify ownership/u });
	await rm(artifact);
	await rename(`${artifact}.original`, artifact);
	const modified = Buffer.from(MP4);
	modified[modified.length - 1] ^= 1;
	await writeFile(artifact, modified);
	await assert.rejects(resume(), { status: 409, message: /Cannot verify ownership/u });
	await writeFile(artifact, MP4);
	assert.equal((await resume()).phase, "succeeded");
	assert.equal(resumed.isIdle(), true);
	const completed = (await store.list()).find(record => record.id === accepted.id);
	assert.equal(completed?.phase, "succeeded");
	assert.deepEqual(await readFile(completed!.entry!.path), MP4);
	assert.equal(posts, 1);
	assert.equal(polls, 1);
	assert.equal(downloads, 1);
	assert.equal((await resumed.dispatch({ action: "cancel", cwd, id: accepted.id })).phase, "succeeded");
});

await test("a publication receipt written before a conflicting link cannot claim or replace the existing file", async t => {
	const { cwd, dir, agent, actions } = await fixture(t);
	await mkdir(dir, { mode: 0o700 });
	const store = new TaskStore(dir);
	const request = actions("publication conflict");
	const output = path.dirname(getTaskStorePath(cwd));
	const artifact = path.join(output, `${request.id}.mp4`);
	const unrelated = Buffer.concat([MP4, Buffer.from("unrelated")]);
	const originalWrite = store.write.bind(store);
	let injectConflict = true;
	t.mock.method(store, "write", async (record: TaskRecord) => {
		await originalWrite(record);
		if (injectConflict && record.phase === "downloading" && record.publication) {
			injectConflict = false;
			await writeFile(artifact, unrelated, { flag: "wx" });
		}
	});
	const calls: string[] = [];
	const fetch: typeof globalThis.fetch = async (input, options) => {
		const url = String(input);
		assert.equal(new URL(url).hostname, "video.example.test");
		if (options?.method === "POST") {
			calls.push("submit");
			return Response.json({ output: { task_id: "test", task_status: "RUNNING" } });
		}
		if (url.endsWith(".mp4")) {
			calls.push("download");
			return new Response(MP4);
		}
		calls.push("poll");
		return Response.json({ output: { task_id: "test", task_status: "SUCCEEDED", video_url: "https://video.example.test/output.mp4" } });
	};
	const create = (instance: string) => createScheduler({ agentDir: agent, instance, store, fetch, onIdle() {}, onStoreError(error) { assert.fail(String(error)); } });
	const first = await create("before-link");
	await first.dispatch(request);
	await waitFor(async () => first.isIdle());
	const interrupted = await store.findLocal(request.id);
	assert.equal(interrupted?.phase, "needs_resume");
	assert.ok(interrupted.publication);
	assert.deepEqual(await readFile(artifact), unrelated);
	assert.deepEqual(await readdir(output), [path.basename(artifact)]);

	const resumed = await create("after-restart");
	const resume = () => resumed.dispatch({ action: "resume", cwd, id: request.id });
	await assert.rejects(resume(), { status: 409, message: /Cannot verify ownership/u });
	assert.deepEqual(calls, ["submit", "poll", "download"]);
	await rm(artifact);
	assert.equal((await resume()).phase, "queued");
	await waitFor(async () => resumed.isIdle());
	assert.equal((await store.findLocal(request.id))?.phase, "succeeded");
	assert.deepEqual(await readFile(artifact), MP4);
	assert.deepEqual(calls, ["submit", "poll", "download", "poll", "download"]);
});

await test("an output filesystem without hard links fails before the paid POST", async t => {
	const { cwd, dir, agent, actions } = await fixture(t);
	const link = t.mock.method(fs, "link", async () => { throw Object.assign(new Error("unsupported"), { code: "ENOTSUP" }); });
	syncBuiltinESMExports();
	try {
		const store = new TaskStore(dir);
		const scheduler = await createScheduler({ agentDir: agent, instance: "no-link", store,
			onIdle() {}, onStoreError(error) { assert.fail(String(error)); }, fetch: async () => {
				assert.fail("provider must not be called before the publication preflight succeeds");
			},
		});
		const accepted = await scheduler.dispatch(actions("must not charge"));
		await waitFor(async () => scheduler.isIdle());
		const receipt = await store.findLocal(accepted.id);
		assert.equal(receipt?.phase, "failed");
		assert.match(receipt!.detail!, /hard links.*ENOTSUP/u);
		assert.equal(link.mock.callCount(), 1);
		assert.deepEqual(await readdir(path.dirname(getTaskStorePath(cwd))), []);
	} finally {
		link.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("replacement of the temporary file after proof is persisted cannot become the output", async t => {
	const { cwd, dir, agent, actions } = await fixture(t);
	const store = new TaskStore(dir);
	const request = actions("changed temporary artifact");
	const output = path.dirname(getTaskStorePath(cwd));
	const artifact = path.join(output, `${request.id}.mp4`);
	// Windows 不允许替换仍打开的目标。等写入句柄关闭，在发布前核验路径时替换。
	const realLstat = fs.lstat;
	let replaced = false;
	const check = t.mock.method(fs, "lstat", async (...args: Parameters<typeof fs.lstat>) => {
		const [file] = args;
		if (!replaced && typeof file === "string" && path.basename(file).startsWith(`.${request.id}.mp4.`)) {
			assert.ok((await store.findLocal(request.id))?.publication);
			const other = path.join(output, "replacement");
			await writeFile(other, MP4); // 相同内容也不是已记录的文件身份。
			await rename(other, file);
			replaced = true;
		}
		return realLstat(...args);
	});
	syncBuiltinESMExports();
	t.after(() => {
		check.mock.restore();
		syncBuiltinESMExports();
	});
	const calls: string[] = [];
	const scheduler = await createScheduler({ agentDir: agent, instance: "replaced-temp", store,
		onIdle() {}, onStoreError(error) { assert.fail(String(error)); }, fetch: async (input, options) => {
			if (options?.method === "POST") {
				calls.push("submit");
				return Response.json({ output: { task_id: "test", task_status: "RUNNING" } });
			}
			if (String(input).endsWith(".mp4")) {
				calls.push("download");
				return new Response(MP4);
			}
			calls.push("poll");
			return Response.json({ output: { task_id: "test", task_status: "SUCCEEDED", video_url: "https://video.example.test/output.mp4" } });
		},
	});
	await scheduler.dispatch(request);
	await waitFor(async () => scheduler.isIdle());
	assert.equal(replaced, true);
	assert.equal((await store.findLocal(request.id))?.phase, "needs_resume");
	await assert.rejects(stat(artifact), { code: "ENOENT" });
	assert.deepEqual(calls, ["submit", "poll", "download"]);
});

await test("slow artifact verification is deduplicated and does not block another task's cancel", { timeout: 8000 }, async t => {
	const { cwd, dir, agent, actions } = await fixture(t);
	const store = new TaskStore(dir);
	await store.initialize();
	const interrupted = actions("already published");
	// 调度器按真实项目路径恢复，临时目录可能包含符号链接或 Windows 短路径。
	const project = await realpath(cwd);
	let publication: VideoPublication | undefined;
	const artifact = await downloadAndSaveVideo("https://video.example.test/output.mp4", {
		cwd: project, provider: interrupted.providerId, model: interrupted.modelId, maxBytes: MP4.length,
		artifact: { id: interrupted.id, async persist(proof) { publication = proof; } },
		fetch: async () => new Response(MP4),
	});
	const now = Date.now();
	await store.write({ ...interrupted, cwd: project, intent: "0".repeat(64), instance: "previous",
		remoteId: "published", phase: "needs_resume", createdAt: now, updatedAt: now, maxOutputBytes: MP4.length, publication });
	const realOpen = fs.open;
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let reads = 0;
	const open = t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
		if (args[0] === artifact.path) {
			reads++;
			entered.resolve();
			await release.promise;
		}
		return realOpen(...args);
	});
	syncBuiltinESMExports();
	try {
		const calls: string[] = [];
		const scheduler = await createScheduler({ agentDir: agent, instance: "slow-read", store,
			onIdle() {}, onStoreError(error) { assert.fail(String(error)); }, fetch: async (input, options) => {
				assert.ok(!String(input).includes("published"), "locally published result must not access the provider");
				if (options?.method === "POST") {
					calls.push("submit");
					return Response.json({ output: { task_id: "another", task_status: "RUNNING" } });
				}
				assert.ok(String(input).endsWith("/another"));
				return new Promise((_, reject) => options!.signal!.addEventListener("abort", () => reject(options!.signal!.reason), { once: true }));
			},
		});
		const recover = { action: "resume", cwd, id: interrupted.id } as const;
		const first = scheduler.dispatch(recover);
		void first.catch(() => {});
		await entered.promise;
		const duplicate = scheduler.dispatch(recover);
		void duplicate.catch(() => {});
		try {
			const other = await scheduler.dispatch(actions("another task"));
			await waitFor(async () => (await store.findLocal(other.id))?.phase === "running");
			const cancelled = await scheduler.dispatch({ action: "cancel", cwd, id: other.id });
			assert.equal(cancelled.cancelRequested, true);
			assert.equal((await store.findLocal(interrupted.id))?.phase, "needs_resume");
			assert.equal(reads, 1);
			assert.deepEqual(calls, ["submit"]);
		} finally { release.resolve(); }
		for (const receipt of await Promise.all([first, duplicate])) assert.equal(receipt.phase, "succeeded");
		assert.equal(reads, 1);
		await waitFor(async () => scheduler.isIdle());
	} finally {
		release.resolve();
		open.mock.restore();
		syncBuiltinESMExports();
	}
});

await test("Windows task state replacement retries only the local rename and preserves permanent failures", async () => {
	const locked = Object.assign(new Error("fixture target busy"), { code: "EPERM" });
	const full = Object.assign(new Error("fixture disk full"), { code: "ENOSPC" });
	const paths: [unknown, unknown][] = [];
	await replaceStateFile("temporary", "destination", "win32", async (source, destination) => {
		paths.push([source, destination]);
		if (paths.length < 3) throw locked;
	});
	assert.deepEqual(paths, Array.from({ length: 3 }, () => ["temporary", "destination"]));
	let failures = 0;
	await assert.rejects(replaceStateFile("temporary", "destination", "win32", async () => {
		failures++;
		throw full;
	}), { code: "ENOSPC" });
	assert.equal(failures, 1);
});

await test("retention keeps an accepted ID while its submission timestamp is still valid", async t => {
	const { cwd, dir, actions } = await fixture(t);
	await mkdir(dir, { mode: 0o700 });
	const store = new TaskStore(dir);
	await store.initialize();
	const now = Date.now();
	const createdAt = now - RETENTION_MS - 1;
	const request = actions("clock skew");
	const id = newTaskId(createdAt + 1000);
	const record: TaskRecord = { id, cwd, instance: "old", intent: "fixture", createdAt, updatedAt: createdAt, phase: "submission_unknown",
		providerId: request.providerId, modelId: request.modelId, task: request.task, parameters: {} };
	await store.write(record);
	const records = new Map([[id, record]]);
	await store.prune(records, "new", now);
	assert.equal(records.has(id), true);
	await store.prune(records, "new", now + 1000);
	assert.equal(records.has(id), false);
});

await test("a queued job does not submit with a different API key", async t => {
	const { dir, agent, config, actions } = await fixture(t);
	await mkdir(dir, { mode: 0o700 });
	const store = new TaskStore(dir);
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const posts: string[] = [];
	const scheduler = await createScheduler({ agentDir: agent, instance: "rotation", store, onIdle() {}, onStoreError() {}, fetch: async (input, options) => {
		if (options?.method === "POST") {
			posts.push(new Headers(options.headers).get("authorization")!);
			entered.resolve();
			await release.promise;
			return Response.json({ output: { task_id: "first", task_status: "RUNNING" } });
		}
		assert.match(String(input), /tasks\/first$/u);
		return Response.json({ output: { task_id: "first", task_status: "FAILED" } });
	} });
	let secondId: string | undefined;
	try {
		await scheduler.dispatch(actions("first"));
		await entered.promise;
		secondId = (await scheduler.dispatch(actions("second"))).id;
		config.providers[0].apiKey = "fixture-key-replacement";
		await writeFile(path.join(agent, "pi-video-generation", "model.json"), JSON.stringify(config));
	} finally {
		release.resolve();
		await waitFor(async () => scheduler.isIdle());
	}
	assert.deepEqual(posts, ["Bearer fixture-key"]);
	const second = (await store.list()).find(item => item.id === secondId);
	assert.equal(second?.phase, "failed");
	assert.match(second!.detail!, /configuration changed/u);
});

await test("an independent installation starts its bundled executor on demand and rejects a missing reference locally", { timeout: 15_000 }, async t => {
	const { cwd, dir, agent, config, actions, records } = await fixture(t);
	assert.deepEqual(await records(), []);
	assert.equal(await readEndpoint(dir), undefined);
	const model = config.models.find(item => item.task === "i2v");
	assert.ok(model);
	const action = { ...actions("never submitted"), modelId: model.id, task: model.task, images: [path.join(cwd, "missing.png")] };
	try {
		const queued = await sendVideoAction(agent, action);
		assert.ok(await readEndpoint(dir));
		const failed = await waitFor(async () => (await records()).find(item => item.id === queued.id && item.phase === "failed"));
		assert.match(failed.detail!, /does not exist/u);
		assert.equal(failed.remoteId, undefined);
	} finally {
		await drainVideoExecutor(agent);
		await waitFor(async () => !await readEndpoint(dir));
	}
});

await test("submission lane is single-slot and queue saturation rejects without an extra POST", async t => {
	const { dir, agent, actions } = await fixture(t);
	await mkdir(dir, { mode: 0o700 });
	const store = new TaskStore(dir);
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let posts = 0;
	const scheduler = await createScheduler({ agentDir: agent, instance: "queue", store, onIdle() {}, onStoreError() {}, fetch: async (input, options) => {
		if (String(input).endsWith("/cancel")) return Response.json({});
		assert.equal(options?.method, "POST");
		posts++;
		entered.resolve();
		await release.promise;
		return Response.json({ output: { task_id: "only-one", task_status: "PENDING" } });
	} });
	try {
		const intents = Array.from({ length: MAX_ACTIVE_TASKS + MAX_QUEUED_TASKS }, (_, index) => actions(`queue-${index}`));
		await Promise.all(intents.map(intent => scheduler.dispatch(intent)));
		await entered.promise;
		await assert.rejects(scheduler.dispatch(actions("must not queue")), /queue is full/u);
		assert.equal(posts, 1);
		const results = await Promise.all(intents.map(intent => scheduler.dispatch({ action: "cancel", cwd: intent.cwd, id: intent.id })));
		assert.ok(results.slice(0, MAX_ACTIVE_TASKS).every(record => record.phase === "cancel_requested"));
		assert.ok(results.slice(MAX_ACTIVE_TASKS).every(record => record.phase === "cancelled"));
	} finally {
		release.resolve();
		await waitFor(async () => scheduler.isIdle());
	}
	assert.equal(posts, 1);
	assert.ok((await store.list()).every(record => record.phase === "cancelled"));
});

async function fullQueue(t: TestContext) {
	const { agent, cwd, dir, actions } = await fixture(t);
	const store = new TaskStore(dir);
	const release = Promise.withResolvers<void>();
	const posts: string[] = [];
	let polls = 0;
	const scheduler = await createScheduler({ agentDir: agent, instance: "full", store, onIdle() {}, onStoreError() {}, fetch: async (_, options) => {
		if (options?.method === "POST") {
			posts.push(JSON.parse(String(options.body)).input.prompt);
			return Response.json({ output: { task_id: `remote-${posts.length}`, task_status: "RUNNING" } });
		}
		polls++;
		await release.promise;
		return Response.json({ output: { task_status: "FAILED" } });
	} });
	const intents = Array.from({ length: MAX_ACTIVE_TASKS + MAX_QUEUED_TASKS }, (_, index) => actions(`job-${index}`));
	await Promise.all(intents.map(intent => scheduler.dispatch(intent)));
	await waitFor(async () => polls === MAX_ACTIVE_TASKS);
	const cancel = (id: string) => scheduler.dispatch({ action: "cancel", cwd, id });
	async function finish() {
		release.resolve();
		await waitFor(async () => scheduler.isIdle());
	}
	return { cwd, store, scheduler, actions, cancel, finish, posts, waiting: intents.slice(MAX_ACTIVE_TASKS) };
}

await test("each cancelled new waiter frees exactly one slot; a queued resume still has a remote task", async t => {
	const { cwd, store, scheduler, actions, cancel, finish, posts, waiting } = await fullQueue(t);
	const target = waiting[7];
	const replacement = actions("replacement");
	let resumed: TaskRecord;
	try {
		await assert.rejects(scheduler.dispatch(replacement), { status: 429 });
		const [cancelled, next] = await Promise.all([cancel(target.id), scheduler.dispatch(replacement)]);
		assert.equal(cancelled.phase, "cancelled");
		assert.deepEqual(await store.findLocal(target.id), cancelled);
		assert.equal(next.phase, "queued");
		assert.deepEqual(await cancel(target.id), cancelled);
		assert.deepEqual(await scheduler.dispatch(target), cancelled);
		await assert.rejects(scheduler.dispatch(actions("still full")), { status: 429 });
		await Promise.all(waiting.map(intent => cancel(intent.id)));
		assert.equal(posts.length, MAX_ACTIVE_TASKS);

		const legacy = getTaskStorePath(cwd);
		const { providerId, modelId, task } = target;
		await mkdir(path.dirname(legacy), { recursive: true });
		await writeFile(legacy, JSON.stringify({ version: 1, tasks: [{ taskId: "old", providerId, modelId, task,
			createdAt: 1, status: "RUNNING", parameters: {} }] }));
		resumed = await scheduler.dispatch({ action: "resume", cwd, id: "old" });
		assert.equal((await cancel("old")).phase, "cancel_requested");
	} finally {
		await finish();
	}
	assert.deepEqual(posts.slice(MAX_ACTIVE_TASKS), [replacement.prompt]);
	assert.equal((await store.findLocal(resumed.id))?.phase, "cancel_unconfirmed");
	assert.equal((await store.list()).filter(record => record.phase === "cancelled").length, MAX_QUEUED_TASKS);
});

await test("finishing jobs cannot take a waiter ahead of a cancellation queued during their final write", async t => {
	const { store, cancel, finish, posts, waiting } = await fullQueue(t);
	const write = store.write.bind(store);
	let cancellation: Promise<TaskRecord> | undefined;
	t.mock.method(store, "write", async (record: TaskRecord) => {
		if (record.phase === "failed") cancellation ??= cancel(waiting[0].id);
		await write(record);
	});
	await finish();
	assert.equal((await cancellation)?.phase, "cancelled");
	assert.equal((await store.findLocal(waiting[0].id))?.phase, "cancelled");
	assert.deepEqual(posts.slice(MAX_ACTIVE_TASKS), waiting.slice(1).map(intent => intent.prompt));
});

await test("a failed cancellation write neither confirms cancellation nor permits another submission", async t => {
	const { store, scheduler, actions, cancel, finish, posts, waiting } = await fullQueue(t);
	const target = waiting[0];
	const write = store.write.bind(store);
	t.mock.method(store, "write", async (record: TaskRecord) => {
		if (record.id === target.id && record.phase === "cancelled") throw new Error("synthetic disk-full");
		await write(record);
	});
	try {
		await assert.rejects(cancel(target.id), /disk-full/u);
		assert.equal((await store.findLocal(target.id))?.phase, "queued");
		assert.equal((await scheduler.dispatch(target)).phase, "queued");
		await assert.rejects(scheduler.dispatch(actions("blocked")), { status: 503 });
	} finally {
		await finish();
	}
	assert.equal((await store.findLocal(target.id))?.phase, "failed");
	assert.equal(posts.length, MAX_ACTIVE_TASKS);
});

await test("short writes are drained or fail; oversize video bodies are cancelled and not published", async t => {
	const { cwd } = await fixture(t);
	const chunks: Uint8Array[] = [];
	await writeVideoChunk({ async write(bytes) {
		chunks.push(bytes.subarray(0, 2));
		return { bytesWritten: Math.min(2, bytes.length) };
	} }, MP4);
	assert.deepEqual(Buffer.concat(chunks), MP4);
	await assert.rejects(writeVideoChunk({ async write() { return { bytesWritten: 0 }; } }, MP4), /No progress/u);
	let canceled = false;
	const body = new ReadableStream({ start: controller => controller.enqueue(Buffer.alloc(2048)), cancel() { canceled = true; } });
	await assert.rejects(downloadAndSaveVideo("https://video.example.test/output.mp4", {
		cwd, provider: "fixture", model: "fixture", maxBytes: 1024, fetch: async () => new Response(body),
	}), /size limit/u);
	assert.ok(canceled);
	assert.equal(body.locked, false);
	await assert.rejects(downloadAndSaveVideo("https://video.example.test/output.mp4", {
		cwd, provider: "fixture", model: "fixture", maxBytes: 1024, fetch: async () => new Response(MP4, { status: 206 }),
	}), /only part/u);
	assert.deepEqual(await readdir(path.dirname(getTaskStorePath(cwd))), []);
});
