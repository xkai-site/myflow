import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { videoTaskSnapshot } from "../src/background/client.ts";
import { newTaskId } from "../src/background/protocol.ts";
import { backgroundDir, readEndpoint } from "../src/background/state.ts";
import { resolveSdkUrl } from "./sdk.ts";

const exec = promisify(execFile);
const runner = fileURLToPath(new URL("./background-fixture.ts", import.meta.url));
const controller = fileURLToPath(new URL("./controller-fixture.ts", import.meta.url));

export async function until<T>(read: () => Promise<T | undefined | null | false>, deadlineMs = 8000): Promise<T> {
	const deadline = performance.now() + deadlineMs;
	while (performance.now() < deadline) {
		const value = await read();
		if (value) return value;
		await sleep(20);
	}
	throw new Error("Timed out waiting for video fixture");
}

await test("Pi processes exit while two real video tasks share one simulator-backed executor", { timeout: 45_000 }, async t => {
	const root = await mkdtemp(path.join(tmpdir(), "pi-video-host-"));
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "workspace");
	const configDir = path.join(agentDir, "pi-video-generation");
	await Promise.all([mkdir(cwd), mkdir(configDir, { recursive: true })]);
	const config = JSON.parse(await readFile(new URL("../model.json", import.meta.url), "utf8"));
	config.models = config.models.slice(0, 1);
	Object.assign(config.providers[0], { baseUrl: "https://video.example.test", apiKey: "fixture-key", pollIntervalMs: 1000 });
	await writeFile(path.join(configDir, "model.json"), JSON.stringify(config));
	const child = spawn(process.execPath, [runner, agentDir, root], { stdio: ["ignore", "ignore", "inherit"] });
	const done = once(child, "exit");
	t.after(async () => {
		if (child.exitCode === null && child.signalCode === null) child.kill();
		await done;
		await rm(root, { recursive: true, force: true });
	});
	await until(() => readEndpoint(backgroundDir(agentDir)));
	const sdkUrl = resolveSdkUrl();
	const runPi = async (mode: string, ...commands: string[]) => {
		const { stdout } = await exec(process.execPath, [controller, agentDir, cwd, mode, ...commands], {
			timeout: 15_000, env: { ...process.env, PI_SDK: fileURLToPath(sdkUrl), PI_SKIP_VERSION_CHECK: "1" },
		});
		return JSON.parse(stdout.trim().split("\n").at(-1)!) as { pid: number; notices: string[]; entries: unknown[] };
	};
	const accepted = (text: string) => {
		const id = /Video task accepted: (\S+)/u.exec(text)?.[1];
		assert.ok(id, text);
		return id;
	};
	const automatedId = newTaskId();
	const secondCommand = `/video t2v --request-id ${automatedId} -- second-from-first-pi`;
	const first = await runPi("tui", "/video prefill", secondCommand);
	const firstId = accepted(first.notices[0]);
	const secondId = accepted(first.notices[1]);
	assert.notEqual(firstId, secondId);
	assert.equal(secondId, automatedId);
	const third = await runPi("rpc", secondCommand, "/video t2v -- cancel-me");
	assert.equal(accepted(third.notices[0]), secondId, "RPC replay of the same intent must return the original task");
	const thirdId = accepted(third.notices[1]);
	assert.notEqual(first.pid, third.pid);
	const tasks = () => videoTaskSnapshot(agentDir, cwd).then(snapshot => snapshot.tasks);
	await until(async () => {
		const items = await tasks();
		return items.filter(item => item.phase === "running" || item.phase === "pending").length === 3;
	}).catch(async error => assert.fail(`${error.message}: ${JSON.stringify(await tasks())}`));
	const requests = (await readFile(path.join(root, "requests.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
	const submissions = requests.filter(item => item.event === "submit");
	assert.equal(submissions.length, 3);
	assert.equal(submissions[0].payload.input.prompt, "prefill edited");
	assert.equal(submissions[0].payload.parameters.duration, 6);
	assert.equal(submissions[0].payload.parameters.seed, 7);
	assert.ok(requests.every(item => item.pid === child.pid));
	assert.notEqual(first.pid, child.pid);
	const canceller = await runPi("rpc", `/video cancel ${thirdId}`);
	assert.match(canceller.notices.at(-1)!, /cancel_requested|cancelled/u);
	await until(async () => (await tasks()).find(item => item.id === thirdId)?.phase === "cancelled");
	assert.equal((await tasks()).filter(task => task.phase === "running").length, 2);
	const draining = await runPi("rpc", "/video drain", "/video t2v -- refused during drain");
	assert.match(draining.notices[0], /will stop after its accepted tasks finish/u);
	assert.match(draining.notices[1], /draining; no new tasks accepted/u);
	await Promise.all(["fixture-1", "fixture-2"].map(id => writeFile(path.join(root, `${id}.state`), "SUCCEEDED")));
	await until(async () => (await tasks()).filter(item => item.phase === "succeeded").length === 2);
	assert.deepEqual(await done, [0, null]);
	assert.equal(await readEndpoint(backgroundDir(agentDir)), undefined);
	const reconnected = await runPi("rpc", `/video status ${firstId}`, `/video status ${firstId}`);
	assert.equal(reconnected.entries.length, 1);
	assert.match(reconnected.notices[0], /Saved video:.*file:\/\//s);
	const record = (await tasks()).find(task => task.id === firstId);
	assert.deepEqual(await readFile(record!.entry!.path), Buffer.from("000000186674797069736f6d0000020069736f6d", "hex"));
});
