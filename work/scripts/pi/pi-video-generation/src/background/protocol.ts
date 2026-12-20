import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import type { GeneratedVideoEntryData, VideoPublication, VideoTaskType } from "../types.ts";

export const PROTOCOL = 1;
export const MAX_MESSAGE_BYTES = 128 * 1024;
export const MAX_RETAINED_TASKS = 512;
export const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_QUEUE_AGE_MS = 15 * 60_000;
export const MAX_REFERENCE_BYTES = 180 * 1024 * 1024;
export const MAX_ACTIVE_TASKS = 4;
export const MAX_QUEUED_TASKS = 16;

export type TaskPhase = "queued" | "submitting" | "pending" | "running" | "downloading" | "cancel_requested" |
	"succeeded" | "failed" | "cancelled" | "submission_unknown" | "interrupted" | "needs_resume" | "cancel_unconfirmed";
export interface TaskRecord {
	id: string;
	instance: string;
	cwd: string;
	intent: string;
	createdAt: number;
	updatedAt: number;
	phase: TaskPhase;
	providerId: string;
	modelId: string;
	task: VideoTaskType;
	parameters: Record<string, string | number | boolean>;
	remoteId?: string;
	cancelRequested?: boolean;
	endpoint?: string;
	maxOutputBytes?: number;
	publication?: VideoPublication;
	detail?: string;
	entry?: GeneratedVideoEntryData;
}
export interface SubmitVideo {
	action: "submit";
	id: string;
	cwd: string;
	providerId: string;
	modelId: string;
	task: VideoTaskType;
	prompt: string;
	images: string[];
	parameters: Record<string, string>;
}
export type VideoAction = SubmitVideo | { action: "resume" | "cancel"; cwd: string; id: string };
export type ControlRequest = VideoAction | { action: "drain" };
export interface Endpoint { protocol: number; instance: string; token: string; port: number }

export class RequestError extends Error {
	readonly status: number;
	constructor(message: string, status = 400) {
		super(message);
		this.status = status;
	}
}

const LOCAL_ID = /^([a-z0-9]{8,10})\.([0-9a-f]{32})$/u;
export const REMOTE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u;
const TASKS = new Set(["t2v", "i2v", "r2v"]);
const ACTIVE = new Set<TaskPhase>(["queued", "submitting", "pending", "running", "downloading", "cancel_requested"]);
export const isActive = (phase: TaskPhase): boolean => ACTIVE.has(phase);
export const isLocalId = (id: string): boolean => LOCAL_ID.test(id);

export function newTaskId(now = Date.now()): string {
	return `${now.toString(36)}.${randomUUID().replaceAll("-", "")}`;
}

export function validNewId(id: string, now = Date.now()): boolean {
	const stamp = LOCAL_ID.exec(id)?.[1];
	if (!stamp) return false;
	const created = Number.parseInt(stamp, 36);
	return created <= now + 60_000 && created >= now - RETENTION_MS;
}

export function digest(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function parseAction(raw: unknown): ControlRequest {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new RequestError("Invalid video task request");
	const { action, id, cwd, providerId, modelId, task, prompt, images, parameters } = raw as Record<string, unknown>;
	if (action === "drain") return { action };
	if (typeof id !== "string" || !REMOTE_ID.test(id) || typeof cwd !== "string" || cwd.length > 4096 || !path.isAbsolute(cwd) || cwd.includes("\0")) {
		throw new RequestError("Invalid task ID or project directory");
	}
	if (action === "resume" || action === "cancel") return { action, id, cwd };
	if (action !== "submit" || !isLocalId(id) || typeof providerId !== "string" || !MODEL_ID.test(providerId) ||
		typeof modelId !== "string" || !MODEL_ID.test(modelId) || typeof task !== "string" || !TASKS.has(task) ||
		typeof prompt !== "string" || !prompt.trim() || !Array.isArray(images) || images.length > 16 ||
		images.some(value => typeof value !== "string" || !value.length || value.length > 4096 || value.includes("\0")) ||
		!parameters || typeof parameters !== "object" || Array.isArray(parameters)) throw new RequestError("Invalid video generation parameters");
	const entries = Object.entries(parameters);
	if (entries.length > 64 || entries.some(([name, value]) => !MODEL_ID.test(name) || typeof value !== "string" || value.length > 4096)) {
		throw new RequestError("Invalid video model parameters");
	}
	return { action, id, cwd, providerId, modelId, task: task as VideoTaskType, prompt, images,
		parameters: Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b))) };
}
