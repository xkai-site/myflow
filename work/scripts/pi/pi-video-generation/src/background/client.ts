import { spawn } from "node:child_process";
import { request as httpRequest } from "node:http";
import { realpath } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { findStoredTask, listStoredTasks } from "../task-store.ts";
import type { StoredVideoTask } from "../types.ts";
import { MAX_MESSAGE_BYTES, PROTOCOL, RequestError, type ControlRequest, type Endpoint, type TaskRecord, type VideoAction } from "./protocol.ts";
import { backgroundDir, locateTask, projected, readEndpoint, TaskStore } from "./state.ts";

const ENTRY = fileURLToPath(new URL("./entry.ts", import.meta.url));
const startups = new Map<string, Promise<Endpoint>>();
const LAUNCH_TIMEOUT_MS = 6000;

function exchange<T>(endpoint: Endpoint, action?: ControlRequest): Promise<T> {
	const body = action && JSON.stringify(action);
	const size = body ? Buffer.byteLength(body) : 0;
	if (size > MAX_MESSAGE_BYTES) throw new RequestError("Video command exceeds the local request size limit", 413);
	return new Promise<T>((resolve, reject) => {
		const req = httpRequest({
			hostname: "127.0.0.1", port: endpoint.port, path: action ? "/tasks" : "/ready", method: action ? "POST" : "GET",
			agent: false, signal: AbortSignal.timeout(action ? 6000 : 500),
			headers: action ? { authorization: `Bearer ${endpoint.token}`, "x-myflow-instance": endpoint.instance,
				"content-type": "application/json", "content-length": size } : undefined,
		}, async res => {
			try {
				const chunks: Buffer[] = [];
				let total = 0;
				for await (const chunk of res) {
					total += chunk.length;
					if (total > MAX_MESSAGE_BYTES) throw new Error("Video controller response exceeds size limit");
					chunks.push(chunk);
				}
				const response = JSON.parse(Buffer.concat(chunks, total).toString("utf8"));
				if (res.statusCode !== 200) {
					if ([400, 404, 409, 413, 429, 503].includes(res.statusCode ?? 0) && typeof response.error === "string") {
						throw new RequestError(response.error, res.statusCode);
					}
					throw new Error("Video executor did not return a valid response");
				}
				resolve(response as T);
			} catch (error) {
				reject(error);
			}
		});
		req.once("error", reject);
		req.end(body);
	});
}

async function discover(dir: string): Promise<Endpoint | undefined> {
	const endpoint = await readEndpoint(dir);
	if (!endpoint) return undefined;
	const ready = await exchange<{ instance: string; protocol: number }>(endpoint).catch(() => undefined);
	if (!ready || ready.instance !== endpoint.instance) return undefined;
	if (ready.protocol !== PROTOCOL || endpoint.protocol !== PROTOCOL) throw new RequestError("Video executor version differs; wait for it to finish before switching versions", 409);
	return endpoint;
}

async function launch(agentDir: string, dir: string): Promise<Endpoint> {
	const connected = await discover(dir);
	if (connected) return connected;
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
		/^(path|systemroot|windir|temp|tmp|tmpdir|home|userprofile|appdata|localappdata|tz|https_proxy|no_proxy|node_use_env_proxy|node_extra_ca_certs|ssl_cert_file|ssl_cert_dir)$/iu.test(key)));
	const child = spawn(process.execPath, [ENTRY, agentDir], { cwd: agentDir, detached: true, stdio: "ignore", windowsHide: true, env });
	let failed = false;
	child.once("error", () => { failed = true; });
	child.once("exit", code => { if (code !== 0) failed = true; });
	child.unref();
	const deadline = performance.now() + LAUNCH_TIMEOUT_MS;
	while (!failed && performance.now() < deadline) {
		const endpoint = await discover(dir);
		if (endpoint) return endpoint;
		await sleep(50);
	}
	throw new Error("Video executor did not become ready");
}

async function connect(profile: string): Promise<Endpoint> {
	const agentDir = await realpath(profile);
	const dir = backgroundDir(agentDir);
	let startup = startups.get(dir);
	if (!startup) {
		startup = launch(agentDir, dir).finally(() => { startups.delete(dir); });
		startups.set(dir, startup);
	}
	return startup;
}

export async function sendVideoAction(profile: string, action: VideoAction): Promise<TaskRecord> {
	try {
		const endpoint = action.action === "cancel" ? await discover(backgroundDir(profile)) : await connect(profile);
		if (!endpoint) throw new RequestError("No live video executor; check the task state or provider console", 409);
		return await exchange<TaskRecord>(endpoint, action);
	} catch (error) {
		if (error instanceof RequestError) throw error;
		throw new Error(`No confirmed receipt for ${action.id}. Check /video tasks before sending a new request.`);
	}
}

export async function drainVideoExecutor(profile: string): Promise<boolean> {
	const endpoint = await discover(backgroundDir(profile));
	if (!endpoint) return false;
	const result = await exchange<{ draining: boolean }>(endpoint, { action: "drain" });
	return result.draining;
}

async function taskReader(profile: string, project: string) {
	const cwd = await realpath(project);
	const dir = backgroundDir(profile);
	const instance = (await discover(dir))?.instance;
	return { cwd, instance, store: new TaskStore(dir) };
}

export async function lookupVideoTaskStatus(profile: string, project: string, id: string): Promise<{
	record: TaskRecord | StoredVideoTask | undefined;
	ambiguous: boolean;
}> {
	const { cwd, instance, store } = await taskReader(profile, project);
	const local = await store.findLocal(id);
	// A direct local hit must not read unrelated receipts or legacy history.
	const match = (local && locateTask([local], cwd, id)) ?? locateTask(await store.list(), cwd, id);
	if (match) return { record: projected(match.record, instance), ambiguous: match.ambiguous };
	return { record: await findStoredTask(cwd, id), ambiguous: false };
}

export async function videoTaskStatus(profile: string, project: string, id: string): Promise<TaskRecord | StoredVideoTask | undefined> {
	return (await lookupVideoTaskStatus(profile, project, id)).record;
}

export async function videoTaskSnapshot(profile: string, project: string): Promise<{ tasks: TaskRecord[]; legacy: StoredVideoTask[] }> {
	const { cwd, instance, store } = await taskReader(profile, project);
	const tasks = (await store.list()).filter(record => record.cwd === cwd)
		.map(record => projected(record, instance)).sort((a, b) => b.createdAt - a.createdAt);
	const tracked = new Set(tasks.map(record => record.remoteId));
	const legacy = (await listStoredTasks(cwd)).filter(record => !tracked.has(record.taskId));
	return { tasks, legacy };
}
