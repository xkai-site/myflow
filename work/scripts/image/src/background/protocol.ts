import { createHash, randomUUID } from "node:crypto";
import type { ResolvedImageAuth } from "../credentials.ts";
import type { ParsedImageCommand, ResolvedImageCommand, SavedImage } from "../types.ts";

export const PROTOCOL = 1;
export const RETENTION_MS = 7 * 86_400_000;
export const MAX_TASKS = 512;
export const MAX_TASK_REFERENCE_BYTES = 48 * 1024 * 1024;
export const MAX_PACKET_BYTES = 128 * 1024;
export const START_TIMEOUT_MS = 45_000;
export const EXECUTION_TIMEOUT_MS = 300_000;
export const newImageTaskId = (now = Date.now()) => `${now.toString(36)}.${randomUUID().replaceAll("-", "")}`;
export const isImageTaskId = (id: unknown): id is string => typeof id === "string" && /^[0-9a-z]{8,10}\.[0-9a-f]{32}$/u.test(id);
export const timestampOf = (id: string) => Number.parseInt(id.split(".", 1)[0], 36);
export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const configDigest = (command: ResolvedImageCommand) => digest([command.providerConfig, command.modelConfig]);

export interface Attachment { mimeType: string; chars: number; hash: string }
export interface Submission {
	id: string;
	cwd: string;
	version: string;
	command: Omit<ParsedImageCommand, "markup"> & { modelKey: string };
	attachments: Attachment[];
}
export type Phase = "accepted" | "submitting" | "succeeded" | "failed" | "cancel_requested" | "cancelled" | "submission_unknown" | "interrupted";
interface TaskFields {
	id: string;
	cwd: string;
	intent: string;
	createdAt: number;
	provider: string;
	model: string;
	detail?: string;
}
type TaskWithoutOutput<P extends Exclude<Phase, "succeeded"> | "unreachable"> = TaskFields & { phase: P; output?: never };
export type TaskRecord = (TaskFields & { phase: "succeeded"; output: SavedImage }) | TaskWithoutOutput<Exclude<Phase, "succeeded">>;
export type TaskStatus = TaskRecord | TaskWithoutOutput<"unreachable">;

type ActivePhase = "accepted" | "submitting" | "cancel_requested" | "unreachable";
export function isActiveTask(task: TaskStatus): task is TaskWithoutOutput<ActivePhase> {
	const { phase } = task;
	return phase === "accepted" || phase === "submitting" || phase === "cancel_requested" || phase === "unreachable";
}
export interface Endpoint { protocol: number; taskId: string; token: string; port: number }
export type ParentMessage = { type: "init"; submission: Submission } | { type: "staged" } | { type: "authorize"; auth: ResolvedImageAuth } | { type: "reject" };
export type ChildMessage = { type: "ready" } | { type: "stage"; slot: string } | { type: "authorization" } |
	{ type: "receipt"; record: TaskRecord } | { type: "error"; message: string };
