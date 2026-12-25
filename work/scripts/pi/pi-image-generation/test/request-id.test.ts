import assert from "node:assert/strict";
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { issueImageTaskId } from "../src/background/client.ts";
import { newImageTaskId, RETENTION_MS } from "../src/background/protocol.ts";
import { consumeTaskId, stateDir, taskIds } from "../src/background/state.ts";

async function fixture(t: TestContext) {
	const root = await mkdtemp(join(await realpath(tmpdir()), "image-id-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const profile = join(root, "profile");
	const cwd = join(root, "project");
	await mkdir(profile);
	await mkdir(cwd);
	const id = await issueImageTaskId(profile, cwd);
	const reservation = (key: string) => join(stateDir(profile), "reservations", key);
	return { profile, cwd, id, reservation };
}

test("only the issued ID and canonical context can consume a reservation, exactly once", async t => {
	const { profile, cwd, id, reservation } = await fixture(t);
	const other = newImageTaskId();
	await copyFile(reservation(id), reservation(other));
	assert.equal(await consumeTaskId(profile, cwd, other), false);
	assert.equal(await consumeTaskId(profile, profile, id), false);
	const moved = `${profile}-moved`;
	await rename(profile, moved);
	assert.equal(await consumeTaskId(moved, cwd, id), false);
	await rename(moved, profile);
	assert.deepEqual(await taskIds(stateDir(profile)), []);
	const claims = await Promise.all([consumeTaskId(profile, cwd, id), consumeTaskId(profile, cwd, id)]);
	assert.equal(claims.filter(Boolean).length, 1);
	assert.equal(await consumeTaskId(profile, cwd, id), false);
});

test("a rolled-back unlink cannot authorize a replay; expired reservations are pruned on issue", async t => {
	const { profile, cwd, id, reservation } = await fixture(t);
	const expired = newImageTaskId(Date.now() - RETENTION_MS - 1000);
	await copyFile(reservation(id), reservation(expired));
	// 模拟 truncate + sync 之后、删除目录项之前崩溃。
	await writeFile(reservation(id), "");
	assert.equal(await consumeTaskId(profile, cwd, id), false);
	await issueImageTaskId(profile, cwd);
	await assert.rejects(readFile(reservation(expired)), { code: "ENOENT" });
});

test("exposed reservation files fail closed before being modified", { skip: !process.getuid }, async t => {
	const { profile, cwd, id, reservation } = await fixture(t);
	const file = reservation(id);
	assert.equal((await stat(file)).mode & 0o777, 0o600);
	const original = await readFile(file);
	await chmod(file, 0o644);
	await assert.rejects(consumeTaskId(profile, cwd, id), /Invalid image task file/);
	assert.deepEqual(await readFile(file), original);
});
