import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { access as token } from "./oauth-fixture.ts";

const exec = promisify(execFile);
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jh9kAAAAASUVORK5CYII=", "base64");

// 只替代上游服务。必须经过包内 Worker 的代理、TLS、请求序列化和响应处理。
async function provider(t: TestContext, root: string) {
	const cert = await readFile(new URL("./fixtures/loopback-cert.pem", import.meta.url));
	const key = await readFile(new URL("./fixtures/loopback-key.pem", import.meta.url));
	const ca = join(root, "ca.pem");
	await writeFile(ca, cert);
	const calls: { url: string | undefined; prompt: string; model: string; images?: { image_url: string }[] }[] = [];
	const received = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const origin = createHttpsServer({ cert, key }, async (req, res) => {
		assert.equal(req.method, "POST");
		assert.equal(req.headers.authorization, `Bearer ${token}`);
		req.setEncoding("utf8");
		let data = "";
		for await (const chunk of req) data += chunk;
		const { prompt, model, images } = JSON.parse(data);
		calls.push({ url: req.url, prompt, model, images });
		if (prompt === "lost response") return res.destroy();
		received.resolve();
		await release.promise;
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ data: [{ b64_json: png.toString("base64") }] }));
	});
	const proxy = createServer();
	proxy.on("connect", (req, socket, head) => {
		assert.equal(req.url, "chatgpt.com:443");
		socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
		if (head.length) socket.unshift(head);
		origin.emit("connection", socket);
	});
	await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		release.resolve();
		origin.closeAllConnections();
		proxy.close();
	});
	const address = proxy.address();
	assert.ok(address && typeof address !== "string");
	return { calls, ca, received: received.promise, release: release.resolve, url: `http://127.0.0.1:${address.port}` };
}

async function install(root: string) {
	const npm = process.env.npm_execpath;
	assert.ok(npm, "Run the package test through npm test");
	await exec(process.execPath, [npm, "pack", "--pack-destination", root], { cwd: join(import.meta.dirname, "..") });
	const [tarball] = await readdir(root);
	assert.match(tarball, /\.tgz$/);
	const prefix = join(root, "consumer with spaces");
	await mkdir(prefix);
	await writeFile(join(prefix, "package.json"), '{"private":true}');
	await exec(process.execPath, [npm, "install", "--omit=dev", "--ignore-scripts", "--prefer-offline", "--no-audit", "--no-fund", join(root, tarball)], { cwd: prefix });
	const modules = join(prefix, "node_modules");
	const pkg = join(modules, "image-standalone");
	assert.ok((await readdir(pkg, { recursive: true })).every(path => !path.endsWith(".ts")));
	const dist = join(pkg, "dist");
	await access(join(dist, "background", "entry.js"));
	await access(join(pkg, "models.jsonc"));
	await access(join(pkg, "LICENSE"));
	await assert.rejects(access(join(modules, "typescript")), { code: "ENOENT" });
	return join(modules, ".bin", process.platform === "win32" ? "image.cmd" : "image");
}

test("npm tarball launcher: issue, submit, replay and protect an uncertain POST", { timeout: 180_000 }, async t => {
	const root = await mkdtemp(join(await realpath(tmpdir()), "image-installed-"));
	t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
	const bin = await install(root);
	const upstream = await provider(t, root);
	const cwd = join(root, "project");
	const home = join(root, "home");
	const profile = join(home, ".image");
	const state = join(profile, "pi-image-background");
	await mkdir(cwd);
	await mkdir(profile, { recursive: true, mode: 0o700 });
	const credential = { type: "oauth", access: token, refresh: "fixture-refresh", expires: Date.now() + 3600_000 };
	await writeFile(join(profile, "auth.json"), JSON.stringify({ "openai-codex": credential }), { mode: 0o600 });
	const env = {
		PATH: dirname(process.execPath), HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot,
		ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT,
		NODE_OPTIONS: "--no-experimental-strip-types", NODE_EXTRA_CA_CERTS: upstream.ca, HTTPS_PROXY: upstream.url,
	};
	const run = (args: string[], project = cwd, user = home) => {
		const options = { cwd: project, env: { ...env, HOME: user, USERPROFILE: user }, timeout: 20_000 };
		if (process.platform !== "win32") return exec(bin, args, options);
		// npm 启动器用 %* 转发参数。双写内嵌引号可在两次 cmd 解析中保持引号配对；
		// 紧挨引号的反斜杠也要双写，让 Node 收到原始参数。
		const quoted = args.map(arg => `"${arg.replace(/(\\*)"/gu, '$1$1""').replace(/\\+$/u, "$&$&")}"`);
		const command = `""${bin}" ${quoted.join(" ")}"`;
		return exec(env.ComSpec ?? "cmd.exe", ["/d", "/e:on", "/v:off", "/s", "/c", command], { ...options, windowsVerbatimArguments: true });
	};
	const issue = async () => {
		const id = (await run(["request-id"])).stdout.trim();
		assert.match(id, /^[a-z0-9]{8,10}\.[a-f0-9]{32}$/u);
		return id;
	};
	const finished = async (id: string) => {
		const deadline = AbortSignal.timeout(15_000);
		while (true) {
			const record = JSON.parse(await readFile(join(state, `${id}.json`), "utf8"));
			if (!["accepted", "submitting"].includes(record.phase)) return record;
			await sleep(25, undefined, { signal: deadline });
		}
	};
	assert.match((await run(["--help"])).stdout, /用法：image/);
	assert.match((await run(["status"])).stdout, /已配置独立图片账户/);
	const generate = (id: string, prompt: string, reference?: string) => [
		"generate", "--request-id", id, ...(reference ? ["--image", reference] : []), "--", prompt,
	];
	const id = await issue();
	const prompt = '绘制 "蓝色猫" & (月亮 | 星星) ^ ! C:\\work\\';
	const reference = "reference image.png";
	await writeFile(join(cwd, reference), png);
	const args = generate(id, prompt, reference);
	await assert.rejects(run(args, root), /No confirmed image receipt/);
	await assert.rejects(run(args, cwd, root), /No confirmed image receipt/);
	await assert.rejects(run(generate(`${id.split(".")[0]}.${"0".repeat(32)}`, prompt)), /No confirmed image receipt/);
	await assert.rejects(run(generate("../invalid", prompt)), /Invalid --request-id/);
	assert.equal(upstream.calls.length, 0);

	const attempts = await Promise.allSettled([run(args), run(args)]);
	assert.ok(attempts.some(result => result.status === "fulfilled"), JSON.stringify(attempts));
	for (const result of attempts) {
		if (result.status === "rejected") assert.match(result.reason.stderr, /No confirmed image receipt|已有图片任务/);
		else assert.ok(result.value.stdout.startsWith(`${id} `));
	}
	// 两个提交进程均已退出，模拟服务仍未返回图片。查询和重放都不能依赖登录状态。
	await upstream.received;
	await rm(join(profile, "auth.json"));
	assert.equal((await run(["status", id])).stdout, `${id} submitting\n`);
	assert.equal((await run(args)).stdout, `${id} submitting\n`);
	upstream.release();
	const saved = await finished(id);
	assert.equal(saved.phase, "succeeded", saved.detail);
	assert.deepEqual(await readFile(saved.output.path), png);
	assert.equal(saved.output.sha256, createHash("sha256").update(png).digest("hex"));
	assert.equal((await run(["status", id])).stdout, `${id} succeeded\n${saved.output.path}\n`);
	assert.doesNotMatch(JSON.stringify(saved), /蓝色猫|fixture-refresh|signature/);
	assert.match((await run(args)).stdout, /succeeded/);
	await assert.rejects(run(generate(id, "different intent", reference)), /conflicts/);
	assert.deepEqual(upstream.calls, [{
		url: "/backend-api/codex/images/edits", prompt, model: "gpt-image-2.6-flare",
		images: [{ image_url: `data:image/png;base64,${png.toString("base64")}` }],
	}]);

	const corrupted = Buffer.from(png).fill(0, 8); // 保留 PNG 签名及原始长度。
	await writeFile(saved.output.path, corrupted);
	await assert.rejects(run(["status", id]), { stdout: `${id} succeeded\n`, stderr: /结果文件已丢失或变更/ });
	await writeFile(join(profile, "auth.json"), JSON.stringify({ "openai-codex": credential }), { mode: 0o600 });
	const unknown = await issue();
	const uncertain = generate(unknown, "lost response");
	await run(uncertain);
	assert.equal((await finished(unknown)).phase, "submission_unknown");
	for (const command of [["status", unknown], uncertain]) {
		await assert.rejects(run(command), { stdout: `${unknown} submission_unknown\n`, stderr: /不要换 ID 重发/ });
	}
	await rm(join(state, `${unknown}.json`));
	await assert.rejects(run(uncertain), /No confirmed image receipt.+Do not retry with a new ID/);
	assert.deepEqual(upstream.calls.slice(1), [{
		url: "/backend-api/codex/images/generations", prompt: "lost response", model: "gpt-image-2.6-flare", images: undefined,
	}]);
});
