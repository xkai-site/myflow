import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm, writeFile, type FileHandle } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { SavedImage } from "../types.ts";
import { digest, isImageTaskId, MAX_PACKET_BYTES, MAX_TASKS, newImageTaskId, RETENTION_MS, timestampOf, type Endpoint, type TaskRecord } from "./protocol.ts";

const require = createRequire(import.meta.url);
export const stateDir = (agent: string) => path.join(agent, "pi-image-background");
export const stagingDir = (root: string) => path.join(root, "references");
export const attachmentDir = (root: string, slot: string) => path.join(stagingDir(root), slot);
export const attachmentPath = (root: string, slot: string, index: number) => path.join(attachmentDir(root, slot), `${index}.base64`);
export const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

export async function privateDir(dir: string, create = false): Promise<boolean> {
	if (create) await mkdir(dir, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
	try {
		const info = await lstat(dir);
		if (!info.isDirectory() || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))) {
			throw new Error("Image task state requires a private user-owned directory");
		}
		return true;
	} catch (error) {
		if (!create && missing(error)) return false;
		throw error;
	}
}

export async function tryLock(root: string): Promise<(() => Promise<void>) | undefined> {
	const locking = require("fs-native-extensions") as { tryLock(fd: number): boolean; unlock(fd: number): void };
	const file = await open(path.join(root, "executor.lock"), constants.O_RDWR | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o600);
	try {
		const info = await file.stat();
		if (!info.isFile() || info.nlink !== 1 || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))) {
			throw new Error("Invalid image executor lock");
		}
		if (locking.tryLock(file.fd)) return async () => { try { locking.unlock(file.fd); } finally { await file.close(); } };
	} catch (error) {
		await file.close();
		throw error;
	}
	await file.close();
}

const privateFlags = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/** Read through the same checked descriptor and permit one byte to detect growth. */
async function readChecked(file: FileHandle, limit: number): Promise<Buffer> {
	const info = await file.stat();
	if (!info.isFile() || info.nlink > 1 || info.size > limit ||
		(process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))) throw new Error("Invalid image task file");
	const buffer = Buffer.alloc(info.size + 1);
	let count = 0;
	while (count < buffer.length) {
		const { bytesRead } = await file.read(buffer, count, buffer.length - count, null);
		if (!bytesRead) break;
		count += bytesRead;
	}
	if (count !== info.size) throw new Error("Image task file changed while reading");
	return buffer.subarray(0, count);
}

export async function readPrivate(name: string, limit: number): Promise<Buffer | undefined> {
	try {
		const file = await open(name, constants.O_RDONLY | privateFlags);
		try { return await readChecked(file, limit); }
		finally { await file.close(); }
	} catch (error) { if (!missing(error)) throw error; }
}

// 签发和首次领取只占用短锁，不与执行中的任务争用 Profile 执行锁。
async function withReservations<T>(profile: string, run: (dir: string) => Promise<T>): Promise<T> {
	const root = stateDir(profile);
	const dir = path.join(root, "reservations");
	await privateDir(root, true);
	await privateDir(dir, true);
	for (let attempt = 0; attempt < 50; attempt++) {
		const release = await tryLock(dir);
		if (release) {
			try { return await run(dir); }
			finally { await release(); }
		}
		await sleep(20);
	}
	throw new Error("Image request ID store is busy; check task status before retrying with the same ID");
}

export function reserveTaskId(profile: string, cwd: string): Promise<string> {
	return withReservations(profile, async dir => {
		const now = Date.now();
		let retained = 0;
		for (const id of await readdir(dir)) {
			if (!isImageTaskId(id)) continue;
			if (now - timestampOf(id) > RETENTION_MS) await rm(path.join(dir, id));
			else retained++;
		}
		if (retained >= MAX_TASKS) throw new Error("Too many unused image request IDs");
		const id = newImageTaskId(now);
		await writeFile(path.join(dir, id), digest([id, profile, cwd]), { flag: "wx", mode: 0o600, flush: true });
		return id;
	});
}

export function consumeTaskId(profile: string, cwd: string, id: string): Promise<boolean> {
	if (!isImageTaskId(id)) throw new Error("Invalid image task ID");
	return withReservations(profile, async dir => {
		const name = path.join(dir, id);
		const file = await open(name, constants.O_RDWR | privateFlags).catch(error => {
			if (!missing(error)) throw error;
		});
		if (!file) return false;
		try {
			const expected = digest([id, profile, cwd]);
			if ((await readChecked(file, expected.length)).toString() !== expected) return false;
			// 必须先在原文件上持久化失效，再启动 Worker。即使断电回滚了目录删除、
			// 且任务回执丢失，恢复出来的空文件也不能授权第二次提交。
			await file.truncate(0);
			await file.sync();
		} finally { await file.close(); }
		await rm(name);
		return true;
	});
}

async function writeJson(name: string, value: unknown): Promise<void> {
	const temporary = `${name}.${randomUUID()}.tmp`;
	const data = JSON.stringify(value);
	if (Buffer.byteLength(data) > MAX_PACKET_BYTES) throw new Error("Image task state exceeds size limit");
	try {
		const file = await open(temporary, "wx", 0o600);
		try { await file.writeFile(data); await file.sync(); } finally { await file.close(); }
		const delays = [10, 25, 50, 100, 200];
		for (let attempt = 0; ; attempt++) {
			try { await rename(temporary, name); break; }
			catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				const delay = delays[attempt];
				// Retry only a local atomic replacement briefly blocked by a Windows reader.
				if (process.platform !== "win32" || delay === undefined || !["EPERM", "EACCES", "EBUSY"].includes(code ?? "")) throw error;
				await sleep(delay);
			}
		}
	} finally { await rm(temporary, { force: true }); }
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSavedImage(value: unknown): value is SavedImage {
	if (!isJsonObject(value)) return false;
	const { path, mimeType, bytes, kind, sha256 } = value;
	return typeof path === "string" && typeof mimeType === "string" && typeof bytes === "number" &&
		(kind === undefined || kind === "animation" || kind === "vector") &&
		(sha256 === undefined || typeof sha256 === "string");
}

function parseTask(json: string, id: string): TaskRecord {
	const invalid = () => new Error("Invalid saved image task");
	let value: unknown;
	try { value = JSON.parse(json); }
	catch { throw invalid(); }
	if (!isJsonObject(value)) throw invalid();
	const { id: savedId, cwd, intent, createdAt, provider, model, phase, output, detail } = value;
	if (savedId !== id || typeof cwd !== "string" || !path.isAbsolute(cwd) ||
		typeof createdAt !== "number" || !Number.isFinite(createdAt) || typeof intent !== "string" ||
		typeof provider !== "string" || typeof model !== "string" || (detail !== undefined && typeof detail !== "string")) {
		throw invalid();
	}
	const fields = { id, cwd, intent, createdAt, provider, model, detail };
	switch (phase) {
		case "succeeded":
			if (isSavedImage(output)) return { ...fields, phase, output };
			break;
		case "accepted":
		case "submitting":
		case "failed":
		case "cancel_requested":
		case "cancelled":
		case "submission_unknown":
		case "interrupted":
			if (output === undefined) return { ...fields, phase };
			break;
	}
	throw invalid();
}

export async function readTask(root: string, id: string): Promise<TaskRecord | undefined> {
	if (!isImageTaskId(id)) throw new Error("Invalid image task ID");
	if (!await privateDir(root)) return undefined;
	const data = await readPrivate(path.join(root, `${id}.json`), MAX_PACKET_BYTES);
	if (!data) return undefined;
	return parseTask(data.toString("utf8"), id);
}
export const writeTask = (root: string, record: TaskRecord) => writeJson(path.join(root, `${record.id}.json`), record);
export async function taskIds(root: string): Promise<string[]> {
	return await privateDir(root) ? (await readdir(root)).filter(name => name.endsWith(".json") && isImageTaskId(name.slice(0, -5))).map(name => name.slice(0, -5)) : [];
}
export async function pruneTasks(root: string, now: number): Promise<number> {
	let retained = 0;
	for (const name of await readdir(root)) {
		const id = name.split(".json", 1)[0];
		if (!isImageTaskId(id)) continue;
		if (name.endsWith(".tmp") || (name === `${id}.json` && now - timestampOf(id) > RETENTION_MS)) await rm(path.join(root, name), { force: true });
		else if (name === `${id}.json`) retained++;
	}
	return retained;
}

export async function readEndpoint(root: string): Promise<Endpoint | undefined> {
	if (!await privateDir(root)) return undefined;
	const data = await readPrivate(path.join(root, "active.json"), 2048);
	if (!data) return undefined;
	const endpoint = JSON.parse(data.toString("utf8")) as Endpoint;
	if (!isImageTaskId(endpoint.taskId) || !/^[a-f0-9]{64}$/u.test(endpoint.token) || !Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535) {
		throw new Error("Invalid image executor endpoint");
	}
	return endpoint;
}
export const writeEndpoint = (root: string, endpoint: Endpoint) => writeJson(path.join(root, "active.json"), endpoint);
export const clearEndpoint = (root: string) => rm(path.join(root, "active.json"), { force: true });
