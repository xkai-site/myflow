import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, link, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { lookupVideoTaskStatus, videoTaskSnapshot, videoTaskStatus } from "../src/background/client.ts";
import { MAX_MESSAGE_BYTES, newTaskId, PROTOCOL, RETENTION_MS, type TaskRecord } from "../src/background/protocol.ts";
import { backgroundDir, publishEndpoint, TaskStore } from "../src/background/state.ts";
import { getTaskStorePath } from "../src/task-store.ts";

async function fixture(t: TestContext) {
	const cwd = await realpath(await mkdtemp(path.join(tmpdir(), "video-status-")));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const dir = backgroundDir(cwd);
	const store = new TaskStore(dir);
	await store.initialize();
	const now = Date.now();
	const record: TaskRecord = { id: newTaskId(), cwd, instance: randomUUID(), intent: "fixture", createdAt: now,
		updatedAt: now, phase: "failed", providerId: "provider", modelId: "model", task: "t2v", parameters: {} };
	const legacy = getTaskStorePath(cwd);
	await mkdir(path.dirname(legacy), { recursive: true });
	return { cwd, dir, store, record, legacy, status: (id: string) => videoTaskStatus(cwd, cwd, id) };
}

test("local status reads a retained receipt without scanning other tasks or legacy history and projects executor state", async t => {
	const { dir, store, record, legacy, status } = await fixture(t);
	const id = newTaskId(Date.now() - RETENTION_MS - 1000);
	const running: TaskRecord = { ...record, id, phase: "running", remoteId: "remote" };
	await store.write(running);
	await writeFile(path.join(store.dir, `${newTaskId()}.json`), "{", { mode: 0o600 });
	await writeFile(legacy, "{");
	const offline = await status(id);
	assert.ok(offline && "phase" in offline);
	assert.equal(offline.phase, "interrupted");
	let probes = 0;
	const { instance } = running;
	const server = createServer((req, res) => {
		assert.equal(req.url, "/ready");
		probes++;
		res.end(JSON.stringify({ protocol: PROTOCOL, instance }));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => { server.close(); });
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	await publishEndpoint(dir, { protocol: PROTOCOL, instance, token: "a".repeat(64), port: address.port });
	assert.deepEqual(await status(id), running);
	await store.write({ ...running, cancelRequested: true });
	assert.deepEqual(await status(id), { ...running, cancelRequested: true, phase: "cancel_requested" });
	await store.write({ ...record, id, instance: randomUUID(), phase: "submitting" });
	const stale = await status(id);
	assert.ok(stale && "phase" in stale);
	assert.equal(stale.phase, "submission_unknown");
	assert.equal(probes, 3);
});

test("project-local ID wins a collision; misses fall back to newest remote match then read-only legacy IDs", async t => {
	const { cwd, store, record, legacy, status } = await fixture(t);
	const other = path.join(cwd, "other");
	await mkdir(other);
	const remote = { ...record, id: newTaskId(), remoteId: record.id, createdAt: record.createdAt + 1 };
	const foreign = { ...record, id: newTaskId(), cwd: other };
	const alias = { ...record, id: newTaskId(), remoteId: foreign.id };
	const older = { ...record, id: newTaskId(), remoteId: "duplicate" };
	const newer = { ...older, id: newTaskId(), createdAt: older.createdAt + 1 };
	for (const item of [record, remote, foreign, alias, older, newer]) await store.write(item);
	const old = { taskId: newTaskId(), providerId: "provider", modelId: "model", task: "t2v", status: "RUNNING", createdAt: 1, parameters: {} };
	await writeFile(legacy, JSON.stringify({ version: 1, tasks: [old, { ...old, taskId: "duplicate" }] }));
	assert.deepEqual(await status(record.id), record);
	assert.deepEqual(await status(remote.id), remote);
	assert.deepEqual(await status(foreign.id), alias);
	assert.equal(await videoTaskStatus(cwd, other, record.id), undefined);
	assert.deepEqual(await status("duplicate"), newer);
	assert.deepEqual(await lookupVideoTaskStatus(cwd, cwd, "duplicate"), { record: newer, ambiguous: true });
	assert.deepEqual(await lookupVideoTaskStatus(cwd, cwd, record.id), { record, ambiguous: false });
	assert.deepEqual(await status(old.taskId), old);
	assert.equal(await status(newTaskId()), undefined);
	assert.deepEqual((await videoTaskSnapshot(cwd, cwd)).legacy, [old]);
});

test("a malformed or unsafe local receipt is not a miss, even with a matching remote ID", async t => {
	const { cwd, store, record, status } = await fixture(t);
	await store.write({ ...record, id: newTaskId(), remoteId: record.id });
	const file = path.join(store.dir, `${record.id}.json`);
	await writeFile(path.join(cwd, "outside.json"), "{", { mode: 0o600 });
	assert.equal(await store.findLocal("../../outside"), undefined);
	for (const invalid of ["{", "null", JSON.stringify({ ...record, id: newTaskId() }), JSON.stringify({ ...record, cwd: "." })]) {
		await writeFile(file, invalid, { mode: 0o600 });
		await assert.rejects(status(record.id), /Invalid saved video task|JSON/u);
	}
	await writeFile(file, Buffer.alloc(MAX_MESSAGE_BYTES + 1));
	await assert.rejects(status(record.id), /Invalid video task state file/u);
	await store.write(record);
	await link(file, path.join(cwd, "duplicate.json"));
	await assert.rejects(status(record.id), /Invalid video task state file/u);
	if (process.getuid) {
		await chmod(store.dir, 0o755);
		await assert.rejects(status(record.id), /private, user-owned directory/u);
	}
});

test("concurrent atomic replacements yield a complete old or new receipt", async t => {
	const { store, record, status } = await fixture(t);
	const next = { ...record, detail: "new receipt" };
	await store.write(record);
	const [, ...reads] = await Promise.all([store.write(next), ...Array.from({ length: 8 }, () => status(record.id))]);
	for (const observed of reads) assert.deepEqual(observed, observed && "detail" in observed ? next : record);
	assert.deepEqual(await status(record.id), next);
});
