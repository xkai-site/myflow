import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { readSizedText } from "../json-file.ts";
import { isActive, isLocalId, MAX_MESSAGE_BYTES, RETENTION_MS, validNewId, type Endpoint, type TaskRecord } from "./protocol.ts";

const require = createRequire(import.meta.url);
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

export function backgroundDir(agentDir: string): string {
	return path.join(agentDir, "pi-video-background");
}

export async function privateDirectory(directory: string, create = false): Promise<boolean> {
	if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
	try {
		const stat = await lstat(directory);
		if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))) {
			throw new Error("Video background state requires a private, user-owned directory");
		}
		return true;
	} catch (error) {
		if (!create && missing(error)) return false;
		throw error;
	}
}

export function tryRunnerLock(dir: string): (() => void) | undefined {
	const { tryLock, unlock } = require("fs-native-extensions") as { tryLock(fd: number): boolean; unlock(fd: number): void };
	const fd = openSync(path.join(dir, "runner.lock"), constants.O_CREAT | constants.O_RDWR | (constants.O_NOFOLLOW ?? 0), 0o600);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))) {
			throw new Error("Invalid video execution lock file");
		}
		if (tryLock(fd)) return () => { try { unlock(fd); } finally { closeSync(fd); } };
	} catch (error) {
		closeSync(fd);
		throw error;
	}
	closeSync(fd);
	return undefined;
}

async function readPrivateJson<T>(name: string): Promise<T | undefined> {
	try {
		const file = await open(name, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		try {
			const stat = await file.stat();
			// An atomic replace may unlink the inode while this descriptor still reads it.
			if (!stat.isFile() || stat.nlink > 1 || stat.size > MAX_MESSAGE_BYTES ||
				(process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))) throw new Error("Invalid video task state file");
			return JSON.parse(await readSizedText(file, stat.size, "Video task state")) as T;
		} finally {
			await file.close();
		}
	} catch (error) {
		if (missing(error)) return undefined;
		throw error;
	}
}

export async function replaceStateFile(temp: string, destination: string, platform = process.platform, move = rename): Promise<void> {
	const delays = [10, 25, 50, 100, 200];
	for (let attempt = 0; ; attempt++) {
		try {
			await move(temp, destination);
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			const delay = delays[attempt];
			// Another process can briefly hold a Windows handle to the destination. Retry only the rename,
			// never a provider request or a non-atomic replacement of the previous state.
			if (platform !== "win32" || delay === undefined || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) throw error;
			await sleep(delay);
		}
	}
}

async function writePrivateJson(name: string, value: unknown): Promise<void> {
	const temp = `${name}.${randomUUID()}.tmp`;
	const data = JSON.stringify(value);
	if (Buffer.byteLength(data) > MAX_MESSAGE_BYTES) throw new Error("Video state record exceeds size limit");
	try {
		const file = await open(temp, "wx", 0o600);
		try {
			await file.writeFile(data);
			await file.sync();
		} finally {
			await file.close();
		}
		await replaceStateFile(temp, name);
	} finally {
		await rm(temp, { force: true });
	}
}

const endpointPath = (dir: string) => path.join(dir, "endpoint.json");
export async function readEndpoint(dir: string): Promise<Endpoint | undefined> {
	if (!await privateDirectory(dir)) return undefined;
	const endpoint = await readPrivateJson<Endpoint>(endpointPath(dir));
	if (endpoint && (!Number.isSafeInteger(endpoint.protocol) || !/^[0-9a-f-]{36}$/u.test(endpoint.instance) ||
		!/^[0-9a-f]{64}$/u.test(endpoint.token) || !Number.isSafeInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535)) {
		throw new Error("Invalid video controller endpoint");
	}
	return endpoint;
}
export const publishEndpoint = (dir: string, endpoint: Endpoint) => writePrivateJson(endpointPath(dir), endpoint);
export const clearEndpoint = (dir: string) => rm(endpointPath(dir), { force: true });

export class TaskStore {
	readonly dir: string;
	constructor(root: string) { this.dir = path.join(root, "tasks"); }

	async initialize(): Promise<void> {
		await privateDirectory(this.dir, true);
		for (const name of await readdir(this.dir)) {
			if (name.endsWith(".tmp") && isLocalId(name.split(".json.")[0])) await rm(path.join(this.dir, name), { force: true });
		}
	}

	private async hasDirectory(): Promise<boolean> {
		return await privateDirectory(path.dirname(this.dir)) && await privateDirectory(this.dir);
	}

	private async readRecord(id: string): Promise<TaskRecord | undefined> {
		const record = await readPrivateJson<TaskRecord>(path.join(this.dir, `${id}.json`));
		if (record === undefined) return undefined;
		if (!record || record.id !== id || typeof record.cwd !== "string" || !path.isAbsolute(record.cwd) ||
			!Number.isSafeInteger(record.createdAt) || typeof record.phase !== "string") {
			throw new Error("Invalid saved video task");
		}
		return record;
	}

	async findLocal(id: string): Promise<TaskRecord | undefined> {
		if (!isLocalId(id) || !await this.hasDirectory()) return undefined;
		return this.readRecord(id);
	}

	async list(): Promise<TaskRecord[]> {
		if (!await this.hasDirectory()) return [];
		const records: TaskRecord[] = [];
		for (const name of await readdir(this.dir)) {
			const id = name.slice(0, -5);
			if (!name.endsWith(".json") || !isLocalId(id)) continue;
			const record = await this.readRecord(id);
			if (record) records.push(record);
		}
		return records;
	}

	write(record: TaskRecord): Promise<void> {
		return writePrivateJson(path.join(this.dir, `${record.id}.json`), record);
	}

	async prune(records: Map<string, TaskRecord>, epoch: string, now: number): Promise<void> {
		for (const [id, record] of records) {
			// A controller timestamp can be ahead of the worker. Keep the receipt until its ID can no longer submit.
			if (now - record.updatedAt <= RETENTION_MS || validNewId(id, now) || (epoch === record.instance && isActive(record.phase))) continue;
			await rm(path.join(this.dir, `${id}.json`), { force: true });
			records.delete(id);
		}
	}
}

export function locateTask(records: Iterable<TaskRecord>, cwd: string, id: string): { record: TaskRecord; ambiguous: boolean } | undefined {
	let newest: TaskRecord | undefined;
	let ambiguous = false;
	for (const record of records) {
		if (record.cwd !== cwd) continue;
		if (record.id === id) return { record, ambiguous: false };
		if (record.remoteId !== id) continue;
		ambiguous ||= newest !== undefined;
		if (!newest || record.createdAt > newest.createdAt || (record.createdAt === newest.createdAt && record.id < newest.id)) {
			newest = record;
		}
	}
	if (newest) return { record: newest, ambiguous };
}

export function projected(record: TaskRecord, instance?: string): TaskRecord {
	if (!isActive(record.phase)) return record;
	if (instance === record.instance) return record.cancelRequested ? { ...record, phase: "cancel_requested" } : record;
	return { ...record, phase: record.phase === "submitting" ? "submission_unknown" : "interrupted",
		detail: record.phase === "submitting" ? "Remote submission could not be confirmed; do not submit again" : "Execution stopped; use resume only if a remote ID is known" };
}
