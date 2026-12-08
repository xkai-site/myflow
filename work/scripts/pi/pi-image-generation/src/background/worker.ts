import { createHash, randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { resolveImageCommand } from "../command.ts";
import { requireImageEndpoint, resolveLocalImageAuth, type ResolvedImageAuth } from "../credentials.ts";
import { sanitizeError } from "../errors.ts";
import { readImageConfig } from "../model-config.ts";
import type { InputImage } from "../types.ts";
import { configDigest, digest, EXECUTION_TIMEOUT_MS, isImageTaskId, MAX_PACKET_BYTES, MAX_TASK_REFERENCE_BYTES, MAX_TASKS, PROTOCOL, RETENTION_MS,
	START_TIMEOUT_MS, timestampOf, type ChildMessage, type ParentMessage, type TaskRecord } from "./protocol.ts";
import { attachmentDir, attachmentPath, clearEndpoint, privateDir, pruneTasks, readPrivate, readTask, stagingDir, stateDir, tryLock, writeEndpoint, writeTask } from "./state.ts";

const send = (message: ChildMessage) => new Promise<void>((resolve, reject) => {
	process.send!(message, error => error ? reject(error) : resolve());
});

function receive(signal: AbortSignal): Promise<ParentMessage> {
	signal.throwIfAborted();
	return new Promise((resolve, reject) => {
		const cleanup = () => {
			process.removeListener("message", onMessage);
			signal.removeEventListener("abort", onAbort);
		};
		const onMessage = (message: ParentMessage) => { cleanup(); resolve(message); };
		const onAbort = () => { cleanup(); reject(signal.reason); };
		process.once("message", onMessage);
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

async function control(root: string, id: string, stop: AbortController) {
	const token = randomBytes(32).toString("hex");
	const server = createServer({ requestTimeout: 2000, headersTimeout: 1000, keepAliveTimeout: 50 }, (req, res) => {
		res.setHeader("connection", "close");
		if (req.headers.authorization !== `Bearer ${token}` || req.headers["x-image-task"] !== id) {
			res.writeHead(403).end();
			return;
		}
		if (req.method === "POST" && req.url === "/cancel") stop.abort(new Error("Image cancellation requested"));
		else if (req.method !== "GET" || req.url !== "/ready") { res.writeHead(404).end(); return; }
		res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ protocol: PROTOCOL, id, cancelRequested: stop.signal.aborted }));
	});
	server.maxConnections = 8;
	try {
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", resolve);
		});
		await writeEndpoint(root, { protocol: PROTOCOL, taskId: id, token, port: (server.address() as { port: number }).port });
		return server;
	} catch (error) {
		server.close();
		throw error;
	}
}

export async function runImageWorker(agentDir: string, fetch?: typeof globalThis.fetch): Promise<void> {
	const root = stateDir(agentDir);
	const beforeAcceptance = new AbortController();
	const startup = AbortSignal.any([beforeAcceptance.signal, AbortSignal.timeout(START_TIMEOUT_MS)]);
	const stop = new AbortController();
	let accepted = false;
	let release: (() => Promise<void>) | undefined;
	let server: Awaited<ReturnType<typeof control>> | undefined;
	let closeProxy: (() => Promise<void>) | undefined;
	let auth: ResolvedImageAuth | undefined;
	let record: TaskRecord | undefined;
	const disconnected = () => { if (!accepted) beforeAcceptance.abort(new Error("Image controller disconnected before acceptance")); };
	process.once("disconnect", disconnected);
	try {
		await privateDir(root, true);
		release = await tryLock(root);
		if (!release) throw new Error("此 Profile 已有图片任务，底层执行完全结束前不会接受新任务。请用 /image tasks 查询。");
		await clearEndpoint(root);
		await rm(stagingDir(root), { recursive: true, force: true });
		const initial = receive(startup);
		// Observe the receive promise even if sending the invitation loses the controller.
		void initial.catch(() => {});
		await send({ type: "ready" });
		const init = await initial;
		if (init.type !== "init") throw new Error("Invalid image executor handshake");
		const submission = init.submission;
		if (!isImageTaskId(submission.id) || !path.isAbsolute(submission.cwd) || Buffer.byteLength(JSON.stringify(submission)) > MAX_PACKET_BYTES) {
			throw new Error("Invalid image submission");
		}
		const intent = digest(submission);
		const existing = await readTask(root, submission.id);
		if (existing) {
			if (existing.intent !== intent) throw new Error("Image request ID conflicts with a previous submission");
			await send({ type: "receipt", record: existing });
			return;
		}
		const now = Date.now();
		if (timestampOf(submission.id) - now > 60_000 || now - timestampOf(submission.id) > RETENTION_MS) throw new Error("Image request ID is expired or has an invalid timestamp");
		if (await pruneTasks(root, now) >= MAX_TASKS) throw new Error("Image task retention is full; wait for receipts to expire");
		const config = await readImageConfig();
		const model = config.models.find(item => item.key === submission.command.modelKey);
		if (!model) throw new Error("Image model changed; reload Pi before submitting again");
		const command = resolveImageCommand(submission.command, model, submission.attachments.length, config);
		if (configDigest(command) !== submission.version) throw new Error("Image configuration changed; reload Pi before submitting again");

		const inputs: InputImage[] = [];
		if (submission.attachments.reduce((sum, item) => sum + item.chars, 0) > MAX_TASK_REFERENCE_BYTES / 3 * 4) throw new Error("Image attachments exceed the task budget");
		if (submission.attachments.length > 0) {
			const slot = randomBytes(16).toString("hex");
			await privateDir(stagingDir(root), true);
			await privateDir(attachmentDir(root, slot), true);
			const staged = receive(startup);
			void staged.catch(() => {});
			await send({ type: "stage", slot });
			if ((await staged).type !== "staged") throw new Error("Image attachment handoff failed");
			for (const [index, attachment] of submission.attachments.entries()) {
				startup.throwIfAborted();
				const limit = Math.ceil(model.inputImages.maxBytes / 3) * 4;
				const bytes = await readPrivate(attachmentPath(root, slot, index), limit);
				if (!bytes || bytes.length !== attachment.chars || createHash("sha256").update(bytes).digest("hex") !== attachment.hash) {
					throw new Error("Image attachment handoff changed");
				}
				inputs.push({ data: bytes.toString("ascii"), mimeType: attachment.mimeType });
			}
			await rm(stagingDir(root), { recursive: true, force: true });
		}

		auth = await resolveLocalImageAuth(command.providerConfig, agentDir);
		if (!auth) {
			const authorization = receive(startup);
			void authorization.catch(() => {});
			await send({ type: "authorization" });
			const message = await authorization;
			if (message.type !== "authorize" || !message.auth.apiKey || Buffer.byteLength(JSON.stringify(message.auth)) > MAX_PACKET_BYTES) {
				throw new Error("Image registry authorization was not supplied");
			}
			auth = message.auth;
		}
		auth.baseUrl = requireImageEndpoint(auth.baseUrl, command.providerConfig.adapter);
		const requestAuth = auth;
		const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(EXECUTION_TIMEOUT_MS)]);
		server = await control(root, submission.id, stop);
		startup.throwIfAborted();
		const receipt: TaskRecord = { id: submission.id, cwd: submission.cwd, intent, createdAt: now,
			provider: command.provider, model: command.model, phase: "accepted" };
		await writeTask(root, receipt);
		record = receipt;
		accepted = true;
		// A lost reply after recording acceptance does not abort the task. Without a
		// receipt the controller refuses to start this ID a second time.
		await send({ type: "receipt", record }).catch(() => {});
		if (process.connected) process.disconnect!();
		if (!fetch) {
			const { installImageWorkerProxy } = await import("../http.ts");
			closeProxy = await installImageWorkerProxy();
		}
		const { executeImage } = await import("../execution.ts");
		const result = await executeImage(command, inputs, submission.cwd, async () => {
			signal.throwIfAborted();
			if (command.providerConfig.adapter === "openai-codex-images") verifyTokenLifetime(requestAuth.apiKey);
			const submitting = { ...receipt, phase: "submitting" as const };
			await writeTask(root, submitting);
			signal.throwIfAborted();
			if (command.providerConfig.adapter === "openai-codex-images") verifyTokenLifetime(requestAuth.apiKey);
			record = submitting;
			return requestAuth;
		}, signal, fetch, receipt.id);
		const { path: filePath, bytes, mimeType, kind } = result.entries[0];
		await writeTask(root, { ...receipt, phase: "succeeded", output: { path: filePath, bytes, mimeType, kind } });
	} catch (error) {
		const detail = sanitizeError(error instanceof Error ? error.message : "Image executor failed", auth ? [auth.apiKey] : []);
		if (record) {
			await writeTask(root, { ...record, phase: record.phase === "submitting" ? "submission_unknown" : stop.signal.aborted ? "cancelled" : "failed", detail });
		} else if (process.connected) await send({ type: "error", message: detail }).catch(() => {});
	} finally {
		process.removeListener("disconnect", disconnected);
		await closeProxy?.().catch(() => {});
		if (server) {
			server.closeAllConnections();
			await new Promise<void>(resolve => server!.close(() => resolve()));
		}
		if (release) {
			try {
				await clearEndpoint(root);
				await rm(stagingDir(root), { recursive: true, force: true });
			} finally { await release(); }
		}
		if (process.connected) process.disconnect!();
	}
}

function verifyTokenLifetime(token: string): void {
	// Pi resolves OAuth with its own minimum-validity policy; honor a JWT's earlier expiry too.
	let payload: { exp?: number } | null;
	try { payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")); }
	catch { throw new Error("OpenAI Codex OAuth access token has an invalid JWT payload"); }
	if (typeof payload?.exp === "number" && Date.now() >= payload.exp * 1000) {
		throw new Error("Image request authorization expired before dispatch; no generation was sent");
	}
}
