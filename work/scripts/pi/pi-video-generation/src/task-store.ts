import { readFile } from "node:fs/promises";
import path from "node:path";
import type { StoredVideoTask, VideoTaskType } from "./types.ts";

const MAX_TASK_STORE_BYTES = 1024 * 1024;
const STATUSES = new Set(["PENDING", "RUNNING", "UNKNOWN"]);
const TASK_TYPES = new Set<VideoTaskType>(["t2v", "i2v", "r2v"]);

interface TaskStore {
	version: 1;
	tasks: StoredVideoTask[];
}

export function getTaskStorePath(cwd: string): string {
	return path.resolve(cwd, ".pi", "generated-videos", ".tasks.json");
}

export async function listStoredTasks(cwd: string): Promise<StoredVideoTask[]> {
	return (await readTaskStore(cwd)).tasks.sort((left, right) => right.createdAt - left.createdAt);
}

export async function findStoredTask(cwd: string, taskId: string): Promise<StoredVideoTask | undefined> {
	return (await readTaskStore(cwd)).tasks.find((task) => task.taskId === taskId);
}

// The pre-controller store is read-only. New ownership lives in the Profile task store.
async function readTaskStore(cwd: string): Promise<TaskStore> {
	const filePath = getTaskStorePath(cwd);
	let text: string;
	try {
		text = await readFile(filePath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, tasks: [] };
		throw error;
	}
	if (Buffer.byteLength(text) > MAX_TASK_STORE_BYTES) throw new Error("Video task store exceeds 1 MB");
	let raw: unknown;
	try {
		raw = JSON.parse(text) as unknown;
	} catch {
		throw new Error("Video task store contains invalid JSON");
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Video task store must be an object");
	const object = raw as Record<string, unknown>;
	if (object.version !== 1 || !Array.isArray(object.tasks)) throw new Error("Video task store has an unsupported schema");
	const tasks = object.tasks.map((value, index) => validateStoredTask(value, `tasks[${index}]`));
	const ids = new Set<string>();
	for (const task of tasks) {
		if (ids.has(task.taskId)) throw new Error(`Video task store contains duplicate task ${task.taskId}`);
		ids.add(task.taskId);
	}
	return { version: 1, tasks };
}

function validateStoredTask(value: unknown, location: string): StoredVideoTask {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${location} must be an object`);
	const object = value as Record<string, unknown>;
	const taskId = validateTaskId(object.taskId, `${location}.taskId`);
	const providerId = requiredId(object.providerId, `${location}.providerId`);
	const modelId = requiredId(object.modelId, `${location}.modelId`);
	const task = requiredString(object.task, `${location}.task`) as VideoTaskType;
	if (!TASK_TYPES.has(task)) throw new Error(`${location}.task is invalid`);
	if (!Number.isSafeInteger(object.createdAt) || (object.createdAt as number) <= 0) {
		throw new Error(`${location}.createdAt must be a positive integer`);
	}
	const status = requiredString(object.status, `${location}.status`) as StoredVideoTask["status"];
	if (!STATUSES.has(status)) throw new Error(`${location}.status is invalid`);
	if (!object.parameters || typeof object.parameters !== "object" || Array.isArray(object.parameters)) {
		throw new Error(`${location}.parameters must be an object`);
	}
	const parameters: Record<string, string | number | boolean> = {};
	for (const [key, parameter] of Object.entries(object.parameters as Record<string, unknown>)) {
		if (typeof parameter !== "string" && typeof parameter !== "number" && typeof parameter !== "boolean") {
			throw new Error(`${location}.parameters.${key} must be a scalar`);
		}
		parameters[key] = parameter;
	}
	return {
		taskId,
		providerId,
		modelId,
		task,
		createdAt: object.createdAt as number,
		status,
		parameters,
	};
}

function validateTaskId(value: unknown, location: string): string {
	const result = requiredString(value, location);
	if (result.length > 256 || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(result)) {
		throw new Error(`${location} is not a valid task identifier`);
	}
	return result;
}

function requiredString(value: unknown, location: string): string {
	if (typeof value !== "string" || !value.trim()) throw new Error(`${location} must be a non-empty string`);
	return value.trim();
}

function requiredId(value: unknown, location: string): string {
	const result = requiredString(value, location);
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(result)) throw new Error(`${location} contains invalid characters`);
	return result;
}
