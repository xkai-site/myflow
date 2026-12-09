import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { request } from "node:http";
import { lstat, opendir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ResolvedImageAuth } from "../credentials.ts";
import { matchesResultType, readCheckedImage } from "../result-file.ts";
import type { InputImage, ResolvedImageCommand, SavedImage } from "../types.ts";
import { active, configDigest, digest, isImageTaskId, MAX_PACKET_BYTES, MAX_TASK_REFERENCE_BYTES, MAX_TASKS, newImageTaskId, PROTOCOL, RETENTION_MS, START_TIMEOUT_MS,
	timestampOf, type ChildMessage, type Endpoint, type ParentMessage, type Submission, type TaskRecord, type TaskStatus } from "./protocol.ts";
import { attachmentPath, missing, readEndpoint, readTask, stateDir, taskIds, tryLock } from "./state.ts";

const entry = fileURLToPath(new URL("./entry.ts", import.meta.url));
const ENV = /^(path|systemroot|windir|temp|tmp|tmpdir|home|userprofile|appdata|localappdata|tz|node_extra_ca_certs|ssl_cert_file|ssl_cert_dir)$/iu;
// Pi applies httpProxy settings before loading extensions and captures proxy addresses
// when configuring its dispatcher. NO_PROXY is live; hand off its value at submission.
const proxyAddresses = {
	HTTP_PROXY: process.env.http_proxy ?? process.env.HTTP_PROXY,
	HTTPS_PROXY: process.env.https_proxy ?? process.env.HTTPS_PROXY,
};
const issued = new Map<string, { profile: string; cwd: string }>();

export async function issueImageTaskId(agent: string, cwd: string): Promise<string> {
	const [profile, project] = await Promise.all([realpath(agent), realpath(cwd)]);
	const now = Date.now();
	for (const id of issued.keys()) if (now - timestampOf(id) > RETENTION_MS) issued.delete(id);
	if (issued.size >= MAX_TASKS) throw new Error("Too many unused image request IDs");
	const id = newImageTaskId(now);
	issued.set(id, { profile, cwd: project });
	return id;
}

export async function submitImageTask(agent: string, cwd: string, command: ResolvedImageCommand, images: readonly InputImage[],
	authorize: () => Promise<ResolvedImageAuth>, requestId?: string, signal?: AbortSignal, cancel?: AbortSignal): Promise<TaskStatus> {
	const handoff = signal && cancel ? AbortSignal.any([signal, cancel]) : signal ?? cancel;
	handoff?.throwIfAborted();
	const id = requestId ?? newImageTaskId();
	if (!isImageTaskId(id)) throw new Error("Invalid --request-id; use /image request-id to obtain one");
	const { modelConfig, providerConfig, provider: _provider, model: _model, markup, requestId: _requestId, ...parameters } = command;
	if (markup !== undefined) throw new Error("Submit an overlay by path, not in the control message");
	const attachments = images.map(image => {
		const chars = image.data.length;
		const limit = modelConfig.inputImages;
		if (chars > Math.ceil(limit.maxBytes / 3) * 4 || (limit.maxDataUrlLength !== undefined && `data:${image.mimeType};base64,`.length + chars > limit.maxDataUrlLength)) {
			throw new Error("Image attachment exceeds the configured byte limit");
		}
		return { chars, mimeType: image.mimeType, hash: createHash("sha256").update(image.data).digest("hex") };
	});
	if (attachments.reduce((sum, item) => sum + item.chars, 0) > MAX_TASK_REFERENCE_BYTES / 3 * 4) throw new Error("Image attachments exceed the 48 MiB task budget");
	const submission: Submission = { id, cwd: await realpath(cwd), version: configDigest(command), command: parameters, attachments };
	if (Buffer.byteLength(JSON.stringify(submission)) > MAX_PACKET_BYTES) throw new Error("Image command exceeds the local request size limit");
	const profile = await realpath(agent);
	const root = stateDir(profile);
	const previous = await readTask(root, id);
	if (previous) {
		if (previous.intent !== digest(submission)) throw new Error("Image request ID conflicts with a previous submission");
		return await project(root, previous);
	}
	handoff?.throwIfAborted();
	if (requestId !== undefined) {
		if (Date.now() - timestampOf(id) > RETENTION_MS) throw new Error("Image request ID is expired");
		const reservation = issued.get(id);
		if (reservation?.profile !== profile || reservation.cwd !== submission.cwd) throw missingReceipt(id);
	}
	if (await ready(root)) throw new Error("此 Profile 已有图片任务，底层执行完全结束前不会接受新任务。请用 /image tasks 查询。");
	handoff?.throwIfAborted();
	// An atomic rename need not survive power loss. Only a fresh, single-use reservation
	// from this process can start an explicit ID without a receipt, even across restarts.
	if (requestId !== undefined && !issued.delete(id)) throw missingReceipt(id);
	const credentialEnv = providerConfig.auth.type === "api-key" ? providerConfig.auth.env : undefined;
	const env = {
		...Object.fromEntries(Object.entries(process.env).filter(([key]) => ENV.test(key) || key === credentialEnv)),
		...proxyAddresses,
		NO_PROXY: process.env.no_proxy ?? process.env.NO_PROXY,
	};
	const child = fork(entry, [profile], { detached: true, cwd: profile, env, stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true, execArgv: [] });
	const deadline = AbortSignal.timeout(START_TIMEOUT_MS + 1000);
	const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
	const transfer = cancel ? AbortSignal.any([stop, cancel]) : stop;
	let onAbort: (() => void) | undefined;
	let onCancel: (() => void) | undefined;
	try {
		return await new Promise<TaskRecord>((resolve, reject) => {
			const uncertain = () => missingReceipt(id);
			onAbort = () => reject(uncertain());
			stop.addEventListener("abort", onAbort, { once: true });
			if (stop.aborted) onAbort();
			// After a reply the worker may already be recording acceptance. Keep listening
			// for the receipt so the TUI can cancel that exact task, rather than lose its ID.
			let waitingForWorker = false;
			onCancel = () => { if (!waitingForWorker) reject(cancel?.reason); };
			cancel?.addEventListener("abort", onCancel, { once: true });
			if (cancel?.aborted) onCancel();
			child.once("exit", () => reject(uncertain()));
			child.once("disconnect", () => reject(uncertain()));
			child.once("error", () => reject(uncertain()));
			const send = (message: ParentMessage) => {
				stop.throwIfAborted();
				cancel?.throwIfAborted();
				if (!child.connected) throw uncertain();
				waitingForWorker = true;
				child.send(message, error => { if (error) reject(uncertain()); });
			};
			child.on("message", (message: ChildMessage) => {
				void (async () => {
					if (message.type === "ready") send({ type: "init", submission });
					else if (message.type === "stage") {
						waitingForWorker = false;
						if (!/^[0-9a-f]{32}$/u.test(message.slot)) throw new Error("Invalid image attachment slot");
						for (const [index, image] of images.entries()) {
							transfer.throwIfAborted();
							await writeFile(attachmentPath(root, message.slot, index), image.data, { flag: "wx", mode: 0o600, signal: transfer });
						}
						send({ type: "staged" });
					} else if (message.type === "authorization") {
						waitingForWorker = false;
						transfer.throwIfAborted();
						const auth = await authorize();
						if (Buffer.byteLength(JSON.stringify(auth)) > MAX_PACKET_BYTES) throw new Error("Image request authorization exceeds local message limit");
						send({ type: "authorize", auth });
					} else if (message.type === "receipt") {
						if (message.record.id !== id || message.record.intent !== digest(submission)) throw uncertain();
						resolve(message.record);
					} else reject(new Error(message.message));
				})().catch(reject);
			});
		});
	} finally {
		if (onAbort) stop.removeEventListener("abort", onAbort);
		if (onCancel) cancel?.removeEventListener("abort", onCancel);
		child.removeAllListeners("message");
		// Acknowledged work is independent now. Before that point disconnect invalidates the handoff.
		if (child.connected) child.disconnect();
		child.unref();
	}
}

function missingReceipt(id: string): Error {
	return new Error(`No confirmed image receipt for ${id}; check /image status ${id} and the provider. Do not retry with a new ID.`);
}

function exchange(endpoint: Endpoint, cancel = false): Promise<{ protocol: number; id: string; cancelRequested: boolean }> {
	return new Promise((resolve, reject) => {
		const req = request({ host: "127.0.0.1", port: endpoint.port, path: cancel ? "/cancel" : "/ready", method: cancel ? "POST" : "GET",
			agent: false, signal: AbortSignal.timeout(1000), headers: { authorization: `Bearer ${endpoint.token}`, "x-image-task": endpoint.taskId } }, async res => {
			try {
				if (res.statusCode !== 200) throw new Error("Image executor refused the request");
				let text = "";
				res.setEncoding("utf8");
				for await (const chunk of res) {
					text += chunk;
					if (text.length > 2048) throw new Error("Invalid image executor response");
				}
				const reply = JSON.parse(text);
				if (reply.id !== endpoint.taskId || reply.protocol !== endpoint.protocol) throw new Error("Image executor response does not match its endpoint");
				resolve(reply);
			} catch (error) { reject(error); }
		});
		req.once("error", reject);
		req.end();
	});
}

async function ready(root: string) {
	const endpoint = await readEndpoint(root);
	if (!endpoint) return undefined;
	const response = await exchange(endpoint).catch(() => undefined);
	if (!response) return undefined;
	if (response.protocol !== PROTOCOL) throw new Error("Image executor protocol differs; wait for it to exit before upgrading");
	return { endpoint, cancelRequested: response.cancelRequested };
}

async function project(root: string, record: TaskRecord, live?: Awaited<ReturnType<typeof ready>> | null): Promise<TaskStatus> {
	if (!active(record.phase)) return record;
	if (live === undefined) live = await ready(root);
	if (live?.endpoint.taskId === record.id) return live.cancelRequested ? { ...record, phase: "cancel_requested" } : record;
	// A probe can time out while the worker still owns the lock, including before POST.
	const release = await tryLock(root);
	if (!release) return { ...record, phase: "unreachable" };
	try {
		const latest = await readTask(root, record.id);
		if (latest && !active(latest.phase)) return latest;
		// After a crash even an "accepted" receipt can be a rollback of "submitting".
		return { ...(latest ?? record), phase: "submission_unknown" };
	} finally { await release(); }
}

export async function imageTasks(agent: string, projectDir: string): Promise<TaskStatus[]> {
	const cwd = await realpath(projectDir);
	const root = stateDir(agent);
	const live = await ready(root);
	const records: TaskStatus[] = [];
	for (const id of await taskIds(root)) {
		const record = await readTask(root, id);
		if (record?.cwd === cwd) records.push(await project(root, record, live ?? null));
	}
	return records.sort((a, b) => b.createdAt - a.createdAt);
}

export async function imageStatus(agent: string, projectDir: string, id: string): Promise<TaskStatus> {
	const root = stateDir(agent);
	const record = await readTask(root, id);
	if (!record || record.cwd !== await realpath(projectDir)) throw new Error("当前项目找不到该图片任务；若已尝试提交，请核对供应商状态，不要换 ID 重发。");
	return project(root, record);
}

export async function cancelImageTask(agent: string, cwd: string, id: string): Promise<void> {
	const record = await imageStatus(agent, cwd, id);
	if (!active(record.phase)) throw new Error("该任务不在运行；取消不会撤回服务商已收到的请求");
	const endpoint = record.phase === "unreachable" ? undefined : (await ready(stateDir(agent)))?.endpoint;
	if (endpoint?.taskId !== id) throw new Error("图片执行端暂不可达，未确认取消；请查询任务状态，不要换 ID 重发。");
	await exchange(endpoint, true);
}

/** Explicit status may publish a link only after validating a bounded snapshot. */
export function checkImageResult(record: Pick<TaskRecord, "cwd" | "id">, output: SavedImage): void {
	const dir = path.join(record.cwd, ".pi", "generated-images");
	if (!path.isAbsolute(output.path) || path.relative(dir, path.dirname(output.path)) || !path.basename(output.path).startsWith(`${record.id}-`) ||
		/[\u0000-\u001f\u007f-\u009f]/u.test(output.path)) throw new Error("Invalid image result path");
	try {
		if (!Number.isSafeInteger(output.bytes) || !matchesResultType(output.path, output.mimeType, output.kind)) throw new Error("stored image metadata mismatch");
		readCheckedImage(output.path, output.mimeType, output.bytes);
	} catch {
		throw new Error("图片结果文件已丢失或变更；不要自动重发任务。");
	}
}

/** A crash can occur after publication but before the success receipt; do not generate again. */
export async function findImageArtifact(record: Pick<TaskRecord, "cwd" | "id">): Promise<string | undefined> {
	const dir = path.join(record.cwd, ".pi", "generated-images");
	try {
		if (!(await lstat(path.dirname(dir))).isDirectory() || !(await lstat(dir)).isDirectory()) return undefined;
		const listing = await opendir(dir);
		for await (const entry of listing) {
			if (entry.isFile() && entry.name.startsWith(`${record.id}-`) && /\.(png|jpe?g|webp|bmp|svg|gif)$/iu.test(entry.name)) return path.join(dir, entry.name);
		}
	} catch (error) { if (!missing(error)) throw error; }
}
