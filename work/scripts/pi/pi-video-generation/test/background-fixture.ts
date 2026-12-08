import assert from "node:assert/strict";
import { appendFile, readFile } from "node:fs/promises";
import path from "node:path";
import { serveVideoTasks } from "../src/background/runner.ts";

const [agentDir, fixtureDir] = process.argv.slice(2);
const video = Buffer.from("000000186674797069736f6d0000020069736f6d", "hex");
let nextId = 0;
const ids = new Map<string, string>();
const canceled = new Set<string>();
const fetch = async (input: string | URL | Request, options?: RequestInit): Promise<Response> => {
	const url = new URL(String(input));
	assert.equal(url.origin, "https://video.example.test");
	const pieces = url.pathname.split("/");
	const method = options?.method ?? "GET";
	const auth = new Headers(options?.headers).get("authorization");
	const task = (id: string, status: string) => Response.json({ output: { task_id: id, task_status: status, video_url: `https://video.example.test/output/${id}.mp4` } });
	if (pieces.at(-1) === "video-synthesis") {
		assert.equal(method, "POST");
		assert.equal(auth, "Bearer fixture-key");
		const payload = await new Response(options?.body).json();
		const id = `fixture-${++nextId}`;
		ids.set(id, payload.input.prompt);
		await appendFile(path.join(fixtureDir, "requests.jsonl"), `${JSON.stringify({ event: "submit", pid: process.pid, id, payload })}\n`);
		if (payload.input.prompt === "lost-provider-receipt") throw new Error("Synthetic connection lost after accepting task");
		if (payload.input.prompt === "hold-provider-receipt") {
			await new Promise((_resolve, reject) => options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true }));
		}
		return task(id, "PENDING");
	}
	const id = pieces[4];
	if (pieces.at(-1)?.endsWith(".mp4")) {
		assert.equal(auth, null);
		await appendFile(path.join(fixtureDir, "requests.jsonl"), `${JSON.stringify({ event: "download", pid: process.pid, id: pieces.at(-1) })}\n`);
		return new Response(video, { headers: { "content-type": "video/mp4" } });
	}
	assert.equal(auth, "Bearer fixture-key");
	if (pieces.at(-1) === "cancel") {
		assert.ok(ids.has(id));
		assert.equal(method, "POST");
		canceled.add(id);
		return task(id, "CANCELED");
	}
	let status = canceled.has(id) ? "CANCELED" : ids.get(id) === "cancel-me" ? "PENDING" : "RUNNING";
	if (status !== "CANCELED") {
		try { status = (await readFile(path.join(fixtureDir, `${id}.state`), "utf8")).trim(); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			assert.ok(ids.has(id), `Unknown simulator task ${id}`);
		}
	}
	await appendFile(path.join(fixtureDir, "requests.jsonl"), `${JSON.stringify({ event: "poll", pid: process.pid, id, status })}\n`);
	return task(id, status);
};
await serveVideoTasks(agentDir, { fetch: fetch as typeof globalThis.fetch, idleMs: Number(process.env.VIDEO_TEST_IDLE_MS ?? 8000) });
