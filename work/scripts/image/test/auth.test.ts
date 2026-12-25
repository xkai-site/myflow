import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createImageAuth } from "../src/auth.ts";
import { access, device, oauth, token } from "./oauth-fixture.ts";

const id = "openai-codex";
const expired = { type: "oauth", access: "fixture-expired", refresh: "fixture-old", expires: 1 };
const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));

async function fixture(t: TestContext, credential?: object) {
	const home = await mkdtemp(join(tmpdir(), "image-auth-"));
	const dir = join(home, ".image");
	const file = join(dir, "auth.json");
	const env = { ...process.env };
	const fetch = globalThis.fetch;
	const overrides = { HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: join(home, "pi"), OPENAI_API_KEY: "fixture-platform" };
	Object.assign(process.env, overrides);
	globalThis.fetch = async () => { throw new Error("Unexpected network access"); };
	t.after(async () => {
		for (const key of Object.keys(overrides)) {
			if (env[key] === undefined) delete process.env[key];
			else process.env[key] = env[key];
		}
		globalThis.fetch = fetch;
		await rm(home, { recursive: true, force: true });
	});
	assert.equal(homedir(), home);
	if (credential) {
		await mkdir(dir, { mode: 0o700 });
		await writeFile(file, JSON.stringify({ [id]: credential }), { mode: 0o600 });
	}
	const client = await createImageAuth();
	t.after(() => client.dispose());
	const run = (command: string) => promisify(execFile)(process.execPath, [cli, command], {
		env: { ...process.env, PATH: "" }, timeout: 20_000,
	});
	return { client, home, dir, file, run, read: async () => JSON.parse(await readFile(file, "utf8")) };
}

test("first device login, request-only projection and fresh-process reuse with no Pi executable", async t => {
	const { client, home, dir, file, read, run } = await fixture(t);
	assert.deepEqual(await client.status(), { configured: false });
	await assert.rejects(client.resolve(), /请先登录/);
	assert.deepEqual(await readdir(home), [".image"]);
	globalThis.fetch = oauth;
	const codes: unknown[] = [];
	assert.equal(await client.login({ onDeviceCode: code => codes.push(code) }), undefined);
	assert.deepEqual(codes, [{ verificationUri: "https://auth.openai.com/codex/device", userCode: device.user_code }]);
	assert.deepEqual(await client.status(), { configured: true });
	assert.deepEqual(await client.resolve(), { apiKey: access, baseUrl: "https://chatgpt.com/backend-api/codex", headers: undefined });
	await assert.rejects(client.login({ onDeviceCode: () => assert.fail() }), /允许替换/);
	await client.dispose();
	const saved = await read();
	assert.deepEqual(Object.keys(saved), [id]);
	assert.equal(saved[id].refresh, token.refresh_token);
	assert.doesNotMatch(JSON.stringify(saved), /fixture-device|fixture-verifier|TEST-1234/);
	if (process.getuid) {
		assert.equal((await stat(dir)).mode & 0o777, 0o700);
		assert.equal((await stat(file)).mode & 0o777, 0o600);
	}
	const { stdout, stderr } = await run("check");
	assert.match(stdout, /解析成功/);
	assert.doesNotMatch(stdout + stderr, /header\.|fixture-|TEST-1234/);
	assert.deepEqual(await read(), saved);
	assert.deepEqual(await readdir(dir), ["auth.json"]);
});

test("no Pi or Codex file fallback; malformed store fails closed and never echoes raw data", async t => {
	const { client, home, file, run } = await fixture(t);
	const other = JSON.stringify({ [id]: { ...expired, expires: Date.now() + 3600_000 } });
	for (const dir of ["pi", ".codex"]) {
		await mkdir(join(home, dir));
		await writeFile(join(home, dir, "auth.json"), other);
	}
	await writeFile(join(home, "pi", "models.json"), JSON.stringify({ providers: { [id]: { baseUrl: "https://evil.test" } } }));
	assert.match((await run("status")).stdout, /未配置/);
	await assert.rejects(run("check"), /请先登录/);
	await writeFile(file, "{fixture-corrupt-secret}");
	await assert.rejects(client.status(), /无法读取/);
	await assert.rejects(client.login({ onDeviceCode: () => assert.fail() }), /无法读取/);
	await assert.rejects(client.resolve(), error => {
		assert.doesNotMatch(String(error), /fixture-/);
		return true;
	});
	assert.equal(await readFile(file, "utf8"), "{fixture-corrupt-secret}");
	for (const dir of ["pi", ".codex"]) assert.equal(await readFile(join(home, dir, "auth.json"), "utf8"), other);
});

test("unsupported credential and terminal control sequences cannot be used or echoed", async t => {
	const { client, file, read } = await fixture(t, { type: "api_key", key: "fixture-platform" });
	await assert.rejects(client.resolve(), /无法读取/);
	await assert.rejects(client.login({ replace: true, onDeviceCode: () => assert.fail() }), /无法读取/);
	assert.equal((await read())[id].key, "fixture-platform");
	await writeFile(file, "{}");
	globalThis.fetch = async () => Response.json({ ...device, user_code: "\x1b[2Jfixture-secret" });
	let shown = false;
	await assert.rejects(client.login({ onDeviceCode: () => { shown = true; } }), /登录失败/);
	assert.equal(shown, false);
	assert.deepEqual(await read(), {});
});

test("refuse exposed or linked credential files", { skip: !process.getuid }, async t => {
	const { client, home, file } = await fixture(t, expired);
	await client.dispose();
	await chmod(file, 0o644);
	await assert.rejects(createImageAuth(), /权限/);
	await rm(file);
	const other = join(home, "other.json");
	await writeFile(other, "{}", { mode: 0o600 });
	await symlink(other, file);
	await assert.rejects(createImageAuth(), /权限/);
	assert.equal(await readFile(other, "utf8"), "{}");
});

test("concurrent requests resolve the same rotated access token", async t => {
	const { client, home } = await fixture(t, expired);
	globalThis.fetch = oauth;
	const requests = await Promise.all([client.resolve(), client.resolve(), client.resolve()]);
	assert.ok(requests.every(request => request.apiKey === access));
	assert.equal(await readFile(join(home, "refreshes"), "utf8"), "1");
});

test("concurrent processes rotate once; status does not refresh", async t => {
	const { client, home, run, read } = await fixture(t, expired);
	assert.deepEqual(await client.status(), { configured: true });
	assert.deepEqual(await read(), { [id]: expired });
	await Promise.all([run("check"), run("check")]);
	assert.equal((await read())[id].refresh, token.refresh_token);
	assert.equal((await client.resolve()).apiKey, access);
	assert.equal(await readFile(join(home, "refreshes"), "utf8"), "1");
});

test("failed refresh never falls back, leaks the HTTP error, or deletes the credential", async t => {
	const { client, read } = await fixture(t, expired);
	globalThis.fetch = async () => new Response("fixture-server-secret", { status: 401 });
	await assert.rejects(client.resolve(), { message: "Cannot resolve openai-codex credentials. Update its login/configuration and retry." });
	await assert.rejects(client.login({ replace: true, onDeviceCode: () => assert.fail() }), error => {
		assert.ok(error instanceof Error);
		assert.match(error.message, /登录失败/);
		assert.doesNotMatch(error.message, /fixture-/);
		assert.equal(error.cause, undefined);
		return true;
	});
	assert.deepEqual(await read(), { [id]: expired });
});

test("abort and disposal cancel device login, release the lock and preserve the old account", { timeout: 10_000 }, async t => {
	const { client, dir, read } = await fixture(t, expired);
	const second = await createImageAuth();
	t.after(() => second.dispose());
	globalThis.fetch = async url => String(url).endsWith("/usercode") ? Response.json(device) : new Response(null, { status: 403 });
	const abort = new AbortController();
	await assert.rejects(client.login({ replace: true, signal: AbortSignal.abort(), onDeviceCode: () => assert.fail() }), { name: "AbortError" });
	const login = client.login({ replace: true, signal: abort.signal, onDeviceCode: () => abort.abort(new Error("fixture-secret")) });
	await assert.rejects(login, { name: "AbortError", message: "图片账户操作已取消。" });
	const shown = Promise.withResolvers<void>();
	const pending = assert.rejects(client.login({ replace: true, onDeviceCode: () => shown.resolve() }), { name: "AbortError" });
	await shown.promise;
	await assert.rejects(second.login({ replace: true, onDeviceCode: () => assert.fail() }), /无法锁定/);
	await client.dispose();
	assert.deepEqual(await readdir(dir), ["auth.json"]);
	await pending;
	assert.deepEqual(await read(), { [id]: expired });
	await assert.rejects(client.resolve(), { name: "AbortError" });
	globalThis.fetch = oauth;
	await second.login({ replace: true, onDeviceCode: () => {} });
	assert.equal((await read())[id].refresh, token.refresh_token);
});

test("dispose waits for a rotating token even when all callers stop waiting", { timeout: 10_000 }, async t => {
	const { client, read } = await fixture(t, expired);
	const started = Promise.withResolvers<void>();
	const response = Promise.withResolvers<Response>();
	let calls = 0;
	globalThis.fetch = async () => {
		calls++;
		started.resolve();
		return response.promise;
	};
	const abort = new AbortController();
	const first = assert.rejects(client.resolve(abort.signal), { name: "AbortError" });
	const second = assert.rejects(client.resolve(), { name: "AbortError" });
	await started.promise;
	abort.abort();
	await first;
	let disposed = false;
	const closing = client.dispose().then(() => { disposed = true; });
	await second;
	assert.equal(disposed, false);
	response.resolve(Response.json(token));
	await closing;
	assert.equal(calls, 1);
	assert.equal((await read())[id].refresh, token.refresh_token);
});
