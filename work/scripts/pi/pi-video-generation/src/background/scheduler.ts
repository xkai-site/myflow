import { realpath, stat } from "node:fs/promises";
import { cancelVideoTask, pollVideoTask, submitVideoTask } from "../adapters.ts";
import { resolveParameters, validateImageCount, validatePrompt } from "../command.ts";
import { getVideoConfigPath, isProviderConfigured, readVideoConfig } from "../config.ts";
import { sanitizeError } from "../http.ts";
import { findStoredTask } from "../task-store.ts";
import type { SavedVideo, VideoProviderConfig } from "../types.ts";
import { downloadAndSaveVideo, ensureSafeOutputDirectory, findPublishedVideo, loadInputImages } from "../video-files.ts";
import path from "node:path";
import {
	digest, isActive, MAX_ACTIVE_TASKS, MAX_QUEUE_AGE_MS, MAX_QUEUED_TASKS, MAX_REFERENCE_BYTES, MAX_RETAINED_TASKS,
	newTaskId, REMOTE_ID, RequestError, validNewId, type SubmitVideo, type TaskRecord, type VideoAction,
} from "./protocol.ts";
import { projected, TaskStore } from "./state.ts";

interface Job {
	id: string;
	acceptedAt: number;
	stop: AbortController;
	request?: SubmitVideo;
	configuration?: string;
}

// Each lane has a single slot; remote polling waits do not hold either lane.
function lane() {
	let tail = Promise.resolve();
	return <T>(work: () => Promise<T>): Promise<T> => {
		const running = tail.then(work);
		tail = running.then(() => undefined, () => undefined);
		return running;
	};
}

function endpointOf(provider: VideoProviderConfig): string {
	return digest([provider.adapter, provider.baseUrl]);
}

function finishedEntry(record: TaskRecord, saved: SavedVideo): NonNullable<TaskRecord["entry"]> {
	return { ...saved, provider: record.providerId, model: record.modelId, task: record.task,
		taskId: record.remoteId!, parameters: record.parameters, createdAt: Date.now() };
}

export async function createScheduler({ agentDir, instance, store, onIdle, onStoreError, fetch }: {
	agentDir: string; instance: string; store: TaskStore; onIdle(): void; onStoreError(error: unknown): void; fetch?: typeof globalThis.fetch;
}) {
	await store.initialize();
	const records = new Map((await store.list()).map(record => [record.id, record]));
	await store.prune(records, instance, Date.now());
	const jobs = new Map<string, Job>();
	const waiting: Job[] = [];
	let active = 0;
	let failedStore = false;
	let draining = false;
	const submitLane = lane();
	const downloadLane = lane();
	const mutate = lane();

	async function write(record: TaskRecord): Promise<TaskRecord> {
		try {
			await store.write(record);
		} catch (error) {
			failedStore = true;
			onStoreError(error);
			throw error;
		}
		records.set(record.id, record);
		return record;
	}

	function change(id: string, patch: Partial<TaskRecord>): Promise<TaskRecord> {
		return mutate(async () => {
			const record = records.get(id)!;
			if (Object.entries(patch).every(([key, value]) => record[key as keyof TaskRecord] === value)) return record;
			return write({ ...record, ...patch, updatedAt: Date.now() });
		});
	}

	async function configuration(record: Pick<TaskRecord, "providerId" | "modelId" | "task">) {
		const config = await readVideoConfig(getVideoConfigPath(agentDir));
		const provider = config?.providers.find(item => item.id === record.providerId);
		const model = config?.models.find(item => item.provider === record.providerId && item.id === record.modelId && item.task === record.task);
		if (!provider || !model || !isProviderConfigured(provider)) throw new RequestError("Video provider/model is not configured in this Profile", 409);
		// Keep the credential fingerprint in memory only; a queued job must not charge a newly selected account.
		return { provider, model, version: digest([provider, model]) };
	}

	async function run(job: Job): Promise<void> {
		const started = records.get(job.id)!;
		const stop = job.stop.signal;
		let provider: VideoProviderConfig | undefined;
		let remoteId = started.remoteId;
		let submitted = false;
		let pendingRemote = false;
		try {
			if (job.request) {
				await submitLane(async () => {
					stop.throwIfAborted();
					if (failedStore) throw new Error("Video task store is not writable");
					if (Date.now() - job.acceptedAt > MAX_QUEUE_AGE_MS) throw new Error("Video request expired in the queue");
					const config = await configuration(started);
					if (config.version !== job.configuration) throw new Error("Video model configuration changed after acceptance");
					provider = config.provider;
					const images = await loadInputImages(started.cwd, job.request!.images, config.model, MAX_REFERENCE_BYTES, stop);
					await ensureSafeOutputDirectory(started.cwd, path.resolve(started.cwd, ".pi", "generated-videos"));
					stop.throwIfAborted();
					await change(job.id, { phase: "submitting", endpoint: endpointOf(provider), maxOutputBytes: provider.maxOutputBytes });
					stop.throwIfAborted();
					submitted = true;
					// Do not cut off a submitted request just because a controller asked to cancel.
					const result = await submitVideoTask({ provider, model: config.model, images, prompt: job.request!.prompt,
						parameters: started.parameters }, { signal: AbortSignal.timeout(Math.min(60_000, provider.taskTimeoutMs)), fetch });
					if (!REMOTE_ID.test(result.taskId)) throw new Error("Provider returned an invalid task ID");
					remoteId = result.taskId;
					pendingRemote = result.status === "PENDING";
					await change(job.id, { phase: pendingRemote ? "pending" : "running", remoteId });
				});
			} else {
				provider = (await configuration(started)).provider;
				if (started.endpoint && endpointOf(provider) !== started.endpoint) throw new Error("Original video provider endpoint changed");
			}
			stop.throwIfAborted();
			const completed = await pollVideoTask(provider!, remoteId!, { signal: stop, fetch, onStatus: async status => {
				pendingRemote = status === "PENDING";
				if (status === "FAILED" || status === "CANCELED") {
					await change(job.id, { phase: status === "FAILED" ? "failed" : "cancelled", detail: `Provider reported ${status}` });
				} else if (status === "RUNNING" || status === "PENDING") {
					await change(job.id, { phase: pendingRemote ? "pending" : "running" });
				}
			} });
			await change(job.id, { phase: "downloading", maxOutputBytes: provider!.maxOutputBytes });
			const saved = await downloadLane(() => downloadAndSaveVideo(completed.videoUrl, {
				cwd: started.cwd, provider: started.providerId, model: started.modelId, maxBytes: provider!.maxOutputBytes,
				artifactId: job.id, signal: AbortSignal.any([stop, AbortSignal.timeout(120_000)]), fetch,
			}));
			await change(job.id, { phase: "succeeded", entry: finishedEntry(records.get(job.id)!, saved), detail: undefined });
		} catch (error) {
			const current = records.get(job.id)!;
			if (!isActive(current.phase)) return;
			if (remoteId && provider && pendingRemote && (stop.aborted || (submitted && !current.remoteId))) {
				const result = await cancelVideoTask(provider, remoteId, { signal: AbortSignal.timeout(10_000), fetch }).catch(() => "unknown");
				if (result === "cancelled") {
					await change(job.id, { phase: "cancelled", remoteId, detail: "Provider confirmed cancellation" });
					return;
				}
			}
			if (!remoteId && submitted) {
				await change(job.id, { phase: "submission_unknown", detail: "Provider receipt unknown; do not submit again" });
			} else if (remoteId) {
				await change(job.id, { phase: stop.aborted ? "cancel_unconfirmed" : "needs_resume", remoteId,
					detail: stop.aborted ? "Stopped local execution; provider may still run or charge" : "Use resume to query or download without a new submission" });
			} else {
				await change(job.id, { phase: stop.aborted ? "cancelled" : "failed",
					detail: stop.aborted ? "Cancelled before submitting" : sanitizeError(error instanceof Error ? error.message : "Video preparation failed") });
			}
		}
	}

	// Only pump inside mutate: a finishing job must not claim a waiter while its cancellation is being saved.
	function pump(): void {
		while (active < MAX_ACTIVE_TASKS && waiting.length) {
			const job = waiting.shift()!;
			active++;
			void run(job).catch(onStoreError).finally(() => mutate(async () => {
				active--;
				jobs.delete(job.id);
				pump();
			}));
		}
		if (!jobs.size) onIdle();
	}

	function enqueue(record: TaskRecord, request?: SubmitVideo, configuration?: string): void {
		const job: Job = { id: record.id, acceptedAt: Date.now(), stop: new AbortController(), request, configuration };
		jobs.set(job.id, job);
		waiting.push(job);
		pump();
	}

	async function cancel(record: TaskRecord): Promise<TaskRecord> {
		const job = jobs.get(record.id);
		if (!job || !isActive(record.phase) || record.cancelRequested) return projected(record, instance);
		const requested = { ...record, cancelRequested: true, updatedAt: Date.now() };
		// An active job waiting for the submission lane and a resumed remote task can both be "queued".
		const index = waiting.indexOf(job);
		if (index >= 0 && job.request && !record.remoteId) {
			const cancelled = await write({ ...requested, phase: "cancelled", detail: "Cancelled before submitting" });
			waiting.splice(index, 1);
			jobs.delete(job.id);
			return cancelled;
		}
		await write(requested);
		job.stop.abort(new Error("Cancelled by controller"));
		return projected(requested, instance);
	}

	function checkAdmission(): void {
		if (draining) throw new RequestError("Video executor is draining; no new tasks accepted", 503);
		if (failedStore) throw new RequestError("Video task store is not writable; no new tasks accepted", 503);
		if (jobs.size >= MAX_ACTIVE_TASKS + MAX_QUEUED_TASKS) throw new RequestError("Video queue is full", 429);
	}

	async function checkRetention(): Promise<void> {
		await store.prune(records, instance, Date.now());
		if (records.size >= MAX_RETAINED_TASKS) throw new RequestError("Video task retention limit reached", 429);
	}

	async function dispatch(input: VideoAction): Promise<TaskRecord> {
		const cwd = await realpath(input.cwd);
		if (!(await stat(cwd)).isDirectory()) throw new RequestError("Project path must be a directory");
		const byId = records.get(input.id);
		const owned = byId?.cwd === cwd ? byId : undefined;
		if (input.action === "submit") {
			const request = { ...input, cwd };
			const intent = digest(request);
			if (byId) {
				if (byId.intent !== intent || !owned) throw new RequestError("This request ID already belongs to a different intent", 409);
				return projected(byId, instance);
			}
			if (!validNewId(input.id)) throw new RequestError("The request ID expired; check the task list before starting another request", 409);
			checkAdmission();
			await checkRetention();
			const { model, version } = await configuration(input);
			validatePrompt(input.prompt, model);
			validateImageCount(input.images.length, model);
			const parameters = resolveParameters(model.parameters, input.parameters);
			const createdAt = Date.now();
			const { providerId, modelId, task } = input;
			const record = await write({ id: input.id, instance, cwd, intent, createdAt, updatedAt: createdAt, phase: "queued",
				providerId, modelId, task, parameters });
			enqueue(record, request, version);
			return record;
		}
		const selected = owned ?? Array.from(records.values()).find(record => record.cwd === cwd && record.remoteId === input.id);
		if (input.action === "cancel") {
			if (!selected) throw new RequestError("No such video task in this project", 404);
			return cancel(selected);
		}
		if (selected && (jobs.has(selected.id) || ["succeeded", "cancelled", "failed"].includes(selected.phase))) return projected(selected, instance);
		checkAdmission();
		let record = selected;
		if (!record) {
			await checkRetention();
			const legacy = await findStoredTask(cwd, input.id);
			if (!legacy) throw new RequestError("No such video task in this project", 404);
			const { taskId: remoteId, providerId, modelId, task, parameters, createdAt } = legacy;
			record = { id: newTaskId(), instance, cwd, intent: digest([cwd, remoteId]), phase: "queued", createdAt,
				updatedAt: Date.now(), remoteId, providerId, modelId, task, parameters };
		}
		if (!record.remoteId) throw new RequestError("No remote task ID is known; verify the provider console", 409);
		// A rename can complete before the final state write fails. Reconcile without credentials or provider I/O.
		if (record.maxOutputBytes) {
			const published = await findPublishedVideo(cwd, record.id, record.maxOutputBytes);
			if (published) return write({ ...record, instance, phase: "succeeded", cancelRequested: undefined,
				detail: undefined, updatedAt: Date.now(), entry: finishedEntry(record, published) });
		}
		const { provider } = await configuration(record);
		if (record.endpoint && record.endpoint !== endpointOf(provider)) throw new RequestError("Original video provider endpoint changed", 409);
		const resumed = await write({ ...record, instance, phase: "queued", cancelRequested: undefined, detail: undefined, updatedAt: Date.now(), endpoint: endpointOf(provider) });
		enqueue(resumed);
		return resumed;
	}

	return { dispatch: (input: VideoAction) => mutate(() => dispatch(input)), isIdle: () => jobs.size === 0,
		isDraining: () => draining, drain: () => mutate(async () => { draining = true; }) };
}
