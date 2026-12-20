import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { videoTaskSnapshot } from "../src/background/client.ts";
import { newTaskId, type TaskRecord } from "../src/background/protocol.ts";
import { backgroundDir, readEndpoint, TaskStore } from "../src/background/state.ts";
import { resolveSdkUrl } from "./sdk.ts";

const exec = promisify(execFile);
const runner = fileURLToPath(new URL("./background-fixture.ts", import.meta.url));
const controller = fileURLToPath(new URL("./controller-fixture.ts", import.meta.url));

function videoController(agentDir: string, cwd: string) {
	const sdkUrl = resolveSdkUrl();
	return async (mode: "tui" | "rpc", ...commands: string[]) => {
		const { stdout } = await exec(process.execPath, [controller, agentDir, cwd, mode, ...commands], {
			timeout: 15_000, env: { ...process.env, PI_SDK: fileURLToPath(sdkUrl), PI_SKIP_VERSION_CHECK: "1" },
		});
		return JSON.parse(stdout.trim().split("\n").at(-1)!) as { pid: number; notices: string[]; taskLists: string[][]; entries: unknown[] };
	};
}

export async function until<T>(read: () => Promise<T | undefined | null | false>, deadlineMs = 8000): Promise<T> {
	const deadline = performance.now() + deadlineMs;
	while (performance.now() < deadline) {
		const value = await read();
		if (value) return value;
		await sleep(20);
	}
	throw new Error("Timed out waiting for video fixture");
}

await test("Pi processes exit while two real video tasks share one simulator-backed executor", { timeout: 45_000 }, async t => {
	const root = await mkdtemp(path.join(tmpdir(), "pi-video-host-"));
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "workspace");
	const configDir = path.join(agentDir, "pi-video-generation");
	await Promise.all([mkdir(cwd), mkdir(configDir, { recursive: true })]);
	const config = JSON.parse(await readFile(new URL("../model.json", import.meta.url), "utf8"));
	config.models = config.models.slice(0, 1);
	Object.assign(config.providers[0], { baseUrl: "https://video.example.test", apiKey: "fixture-key", pollIntervalMs: 1000 });
	await writeFile(path.join(configDir, "model.json"), JSON.stringify(config));
	const child = spawn(process.execPath, [runner, agentDir, root], { stdio: ["ignore", "ignore", "inherit"] });
	const done = once(child, "exit");
	t.after(async () => {
		if (child.exitCode === null && child.signalCode === null) child.kill();
		await done;
		await rm(root, { recursive: true, force: true });
	});
	await until(() => readEndpoint(backgroundDir(agentDir)));
	const runPi = videoController(agentDir, cwd);
	const accepted = (text: string) => {
		const id = /Video task accepted: (\S+)/u.exec(text)?.[1];
		assert.ok(id, text);
		return id;
	};
	const automatedId = newTaskId();
	const secondCommand = `/video t2v --request-id ${automatedId} -- second-from-first-pi`;
	const first = await runPi("tui", "/video prefill", secondCommand);
	const firstId = accepted(first.notices[0]);
	const secondId = accepted(first.notices[1]);
	assert.notEqual(firstId, secondId);
	assert.equal(secondId, automatedId);
	const third = await runPi("rpc", secondCommand, "/video t2v -- cancel-me");
	assert.equal(accepted(third.notices[0]), secondId, "RPC replay of the same intent must return the original task");
	const thirdId = accepted(third.notices[1]);
	assert.notEqual(first.pid, third.pid);
	const tasks = () => videoTaskSnapshot(agentDir, cwd).then(snapshot => snapshot.tasks);
	await until(async () => {
		const items = await tasks();
		return items.filter(item => item.phase === "running" || item.phase === "pending").length === 3;
	}).catch(async error => assert.fail(`${error.message}: ${JSON.stringify(await tasks())}`));
	const requests = (await readFile(path.join(root, "requests.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
	const submissions = requests.filter(item => item.event === "submit");
	assert.equal(submissions.length, 3);
	assert.equal(submissions[0].payload.input.prompt, "prefill edited");
	assert.equal(submissions[0].payload.parameters.duration, 6);
	assert.equal(submissions[0].payload.parameters.seed, 7);
	assert.ok(requests.every(item => item.pid === child.pid));
	assert.notEqual(first.pid, child.pid);
	const canceller = await runPi("rpc", `/video cancel ${thirdId}`);
	assert.match(canceller.notices.at(-1)!, /cancel_requested|cancelled/u);
	await until(async () => (await tasks()).find(item => item.id === thirdId)?.phase === "cancelled");
	assert.equal((await tasks()).filter(task => task.phase === "running").length, 2);
	const draining = await runPi("rpc", "/video drain", "/video t2v -- refused during drain");
	assert.match(draining.notices[0], /will stop after its accepted tasks finish/u);
	assert.match(draining.notices[1], /draining; no new tasks accepted/u);
	await Promise.all(["fixture-1", "fixture-2"].map(id => writeFile(path.join(root, `${id}.state`), "SUCCEEDED")));
	await until(async () => (await tasks()).filter(item => item.phase === "succeeded").length === 2);
	assert.deepEqual(await done, [0, null]);
	assert.equal(await readEndpoint(backgroundDir(agentDir)), undefined);
	const record = (await tasks()).find(task => task.id === firstId);
	// A local status command must not read an unrelated broken receipt, even when publishing history.
	await writeFile(path.join(backgroundDir(agentDir), "tasks", `${newTaskId()}.json`), "{", { mode: 0o600 });
	const reconnected = await runPi("rpc", `/video status ${firstId}`, `/video status ${firstId}`);
	assert.equal(reconnected.entries.length, 1);
	assert.equal(reconnected.notices.length, 2);
	for (const notice of reconnected.notices) assert.match(notice, /Saved video:.*file:\/\//s);
	assert.deepEqual(await readFile(record!.entry!.path), Buffer.from("000000186674797069736f6d0000020069736f6d", "hex"));
});

await test("video TUI task list distinguishes failed, uncertain and recoverable tasks without resuming them", { timeout: 20_000 }, async t => {
	const root = await mkdtemp(path.join(tmpdir(), "pi-video-task-list-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const agentDir = path.join(root, "agent");
	const cwd = await realpath(root);
	const dir = backgroundDir(agentDir);
	const store = new TaskStore(dir);
	await store.initialize();
	const modelId = "happyhorse-1.1-t2v";
	const now = Date.now();
	const states: Pick<TaskRecord, "phase" | "remoteId" | "detail">[] = [
		{ phase: "needs_resume", remoteId: "provider-1", detail: "离线下载失败，可恢复查询" },
		{ phase: "submitting" }, // The old executor is gone; the list must show submission_unknown.
		{ phase: "running", remoteId: "provider-3" },
		{ phase: "failed" },
		{ phase: "cancel_unconfirmed", remoteId: "provider-5" },
	];
	const records: TaskRecord[] = states.map((state, index) => ({
		id: newTaskId(now - index), instance: "old", intent: "test", cwd, createdAt: now - index, updatedAt: now,
		providerId: "qwen-token-plan", modelId, task: "t2v", parameters: {}, ...state,
	}));
	await Promise.all(records.map(record => store.write(record)));

	const result = await videoController(agentDir, cwd)("tui", "/video tasks");
	const [resume, unknown, interrupted, failed, unconfirmed] = records;
	const resumeLabel = `${resume.id} · ${modelId} · needs_resume · provider task provider-1`;
	assert.deepEqual(result.taskLists, [[
		resumeLabel,
		`${unknown.id} · ${modelId} · submission_unknown`,
		`${interrupted.id} · ${modelId} · interrupted · provider task provider-3`,
		`${failed.id} · ${modelId} · failed`,
		`${unconfirmed.id} · ${modelId} · cancel_unconfirmed · provider task provider-5`,
	]]);
	assert.deepEqual(result.notices, [`${resumeLabel}\n离线下载失败，可恢复查询`]);
	assert.deepEqual(result.entries, []);
	assert.equal(await readEndpoint(dir), undefined);

	await store.write({ ...failed, remoteId: resume.remoteId });
	const status = await videoController(agentDir, cwd)("rpc", `/video status ${resume.remoteId}`, `/video status ${resume.id}`);
	assert.equal(status.notices.length, 3);
	assert.match(status.notices[0], /matches multiple video tasks.*use a local task ID/u);
	assert.deepEqual(status.notices.slice(1), Array(2).fill(`${resumeLabel}\n离线下载失败，可恢复查询`));
	assert.equal(await readEndpoint(dir), undefined);
});
