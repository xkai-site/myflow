import { once } from "node:events";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { realpath } from "node:fs/promises";
import { parseAction, MAX_MESSAGE_BYTES, PROTOCOL, RequestError, type Endpoint } from "./protocol.ts";
import { backgroundDir, clearEndpoint, privateDirectory, publishEndpoint, TaskStore, tryRunnerLock } from "./state.ts";
import { createScheduler } from "./scheduler.ts";

function json(res: ServerResponse, status: number, data: unknown): void {
	res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
	res.end(JSON.stringify(data));
}

function authorized(req: IncomingMessage, endpoint: Endpoint): boolean {
	const got = req.headers.authorization;
	const want = `Bearer ${endpoint.token}`;
	return req.headers["x-myflow-instance"] === endpoint.instance && got !== undefined && got.length === want.length &&
		Buffer.byteLength(got) === want.length && timingSafeEqual(Buffer.from(got), Buffer.from(want));
}

async function readRequest(req: IncomingMessage): Promise<unknown> {
	const length = Number(req.headers["content-length"]);
	if (!Number.isSafeInteger(length) || length < 1) throw new RequestError("An explicit Content-Length is required", 411);
	if (length > MAX_MESSAGE_BYTES) throw new RequestError("Video task request too large", 413);
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of req) {
		total += chunk.length;
		if (total > MAX_MESSAGE_BYTES) throw new RequestError("Video task request too large", 413);
		chunks.push(chunk);
	}
	try {
		return JSON.parse(Buffer.concat(chunks, total).toString("utf8"));
	} catch {
		throw new RequestError("Invalid video task request JSON");
	}
}

export async function serveVideoTasks(profile: string, { fetch, idleMs = 20_000 }: { fetch?: typeof globalThis.fetch; idleMs?: number } = {}): Promise<void> {
	const agentDir = await realpath(profile);
	const dir = backgroundDir(agentDir);
	await privateDirectory(dir, true);
	const release = tryRunnerLock(dir);
	if (!release) return;
	let idle: NodeJS.Timeout | undefined;
	try {
		await clearEndpoint(dir);
		const instance = randomUUID();
		let activeRequests = 0;
		let endpoint: Endpoint;
		const scheduler = await createScheduler({ agentDir, instance, store: new TaskStore(dir), fetch, onIdle: armIdle,
			onStoreError(error) {
				process.exitCode = 1;
				const code = (error as NodeJS.ErrnoException | undefined)?.code;
				console.error(`Video executor state error${typeof code === "string" && /^E[A-Z0-9_]+$/u.test(code) ? ` (${code})` : ""}`);
			} });
		const server = createServer({ headersTimeout: 5000, requestTimeout: 10_000, keepAliveTimeout: 1000 }, (req, res) => {
			void handle(req, res);
		});
		server.maxConnections = 64;
		server.setTimeout(10_000, socket => socket.destroy());
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		try {
			const address = server.address();
			if (!address || typeof address === "string") throw new Error("Cannot open the local video controller port");
			endpoint = { protocol: PROTOCOL, instance, token: randomBytes(32).toString("hex"), port: address.port };
			await publishEndpoint(dir, endpoint);
			armIdle();
			await once(server, "close");
		} finally {
			server.close();
		}

		function armIdle(): void {
			if (idle) clearTimeout(idle);
			if (!activeRequests && scheduler.isIdle()) idle = setTimeout(() => server.close(), scheduler.isDraining() ? 0 : idleMs);
		}

		async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
			if (req.method === "GET" && req.url === "/ready") {
				json(res, 200, { protocol: PROTOCOL, instance });
				return;
			}
			if (req.method !== "POST" || req.url !== "/tasks" || !endpoint || !authorized(req, endpoint)) {
				res.setHeader("connection", "close");
				json(res, 403, { error: "Video controller authorization failed" });
				return;
			}
			activeRequests++;
			armIdle();
			try {
				const action = parseAction(await readRequest(req));
				if (action.action === "drain") {
					await scheduler.drain();
					json(res, 200, { draining: true });
				} else {
					json(res, 200, await scheduler.dispatch(action));
				}
			} catch (error) {
				json(res, error instanceof RequestError ? error.status : 500,
					{ error: error instanceof RequestError ? error.message : "Video task request failed; check the task list" });
			} finally {
				activeRequests--;
				armIdle();
			}
		}
	} finally {
		if (idle) clearTimeout(idle);
		try { await clearEndpoint(dir); } finally { release(); }
	}
}
