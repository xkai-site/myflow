import assert from "node:assert/strict";
import test from "node:test";
import { createUsageQuery, observeUsage, queryCodexUsage, usageAuth } from "../extensions/usage-service.ts";
import { codexToken, registryFixture } from "./fixtures.ts";

const rejectBeforeFetch = createUsageQuery(new AbortController().signal, async () => assert.fail("usage must not be requested"));

test("resolves the Pi subscription on each query without keeping credential state", async () => {
  const accounts = ["first-account", "second-account"];
  let lookups = 0;
  const registry = registryFixture(async () => ({
    auth: { apiKey: codexToken(accounts[lookups++]) },
    source: "OAuth",
  }));

  const query = createUsageQuery(new AbortController().signal, async (_input, init) => {
    const headers = new Headers(init?.headers);
    const account = headers.get("chatgpt-account-id")!;
    assert.equal(headers.get("authorization"), `Bearer ${codexToken(account)}`);
    return Response.json({ account });
  });
  for (const account of accounts) {
    assert.deepEqual(await query(registry), { account });
  }
  assert.equal(lookups, 2);
});

test("in-flight identity includes both the resolved account and the current access token", async () => {
  const identities = [["a", "original"], ["b", "original"], ["a", "rotated"]];
  const seen: string[][] = [];
  const query = createUsageQuery(new AbortController().signal, async (_input, init) => {
    const headers = new Headers(init?.headers);
    seen.push([headers.get("chatgpt-account-id")!, headers.get("authorization")!]);
    return Response.json({ request: seen.length });
  });
  const registries = identities.map(([account, apiKey]) => registryFixture(async () => ({
    source: "OAuth", auth: { apiKey, headers: { "ChatGPT-Account-Id": account } },
  })));
  const results = await Promise.all(registries.map(query));
  assert.deepEqual(seen, identities.map(([account, token]) => [account, `Bearer ${token}`]));
  assert.deepEqual(results, [{ request: 1 }, { request: 2 }, { request: 3 }]);
});

test("warmup samples bypass manual requests and a completed GET is never reused", async () => {
  const registry = registryFixture(async () => ({ source: "OAuth", auth: { apiKey: codexToken("account") } }));
  const auth = await usageAuth(registry);
  const started = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<Response>();
  let gets = 0;
  const fetch = async () => {
    gets++;
    if (gets > 1) return Response.json({ plan_type: `plan-${gets}` });
    started.resolve();
    return reply.promise;
  };
  const query = createUsageQuery(new AbortController().signal, fetch);
  const manual = query(registry);
  await started.promise;
  const samples = await Promise.all([observeUsage(auth, fetch), observeUsage(auth, fetch)]);
  assert.deepEqual(samples.map((sample) => sample.planType), ["plan-2", "plan-3"]);
  reply.resolve(Response.json({ plan_type: "plan-1" }));
  assert.deepEqual(await manual, { plan_type: "plan-1" });
  assert.deepEqual(await query(registry), { plan_type: "plan-4" });
});

test("only queries openai-codex, even when openai already has an OAuth login", async () => {
  const getProviderAuth = async (provider: string) => provider === "openai"
    ? { source: "OAuth", auth: { apiKey: codexToken("other-account") } }
    : undefined;
  await assert.rejects(rejectBeforeFetch(registryFixture(getProviderAuth)), /Pi.*\/login.*openai-codex/);
});

test("rejects missing auth and API keys even if a key resembles a Codex token", async () => {
  for (const result of [undefined, { source: "stored credential", auth: { apiKey: codexToken("fixture-account") } }]) {
    await assert.rejects(rejectBeforeFetch(registryFixture(async () => result)), /订阅登录.*\/login/);
  }
});

test("does not use OAuth replaced by another extension", async () => {
  const registry = registryFixture(async () => assert.fail("replaced auth must not be resolved"));
  registry.getRegisteredProviderConfig = () => ({ oauth: {} }) as ReturnType<typeof registry.getRegisteredProviderConfig>;
  await assert.rejects(rejectBeforeFetch(registry), /当前认证已被扩展替换/);
});

test("reuses the Pi account header and does not forward unrelated provider headers", async () => {
  const registry = registryFixture(async () => ({
    auth: { apiKey: "fixture-token", headers: { "ChatGPT-Account-Id": "fixture-account", "X-Private": "ignored" } },
    source: "OAuth",
  }));
  await queryCodexUsage(registry, async (_input, init) => {
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), "Bearer fixture-token");
    assert.equal(headers.get("chatgpt-account-id"), "fixture-account");
    assert.equal(headers.get("x-private"), null);
    return Response.json({});
  });
});

test("rejects missing access tokens, missing accounts and account mismatches", async () => {
  const fixtures = [
    { auth: {}, message: /未返回有效.*访问令牌/ },
    { auth: { apiKey: "fixture-token" }, message: /无法.*识别 ChatGPT 账号/ },
    {
      auth: { apiKey: codexToken("fixture-account"), headers: { "chatgpt-account-id": "other-account" } },
      message: /账号标识与登录凭据不一致/,
    },
  ];
  for (const { auth, message } of fixtures) {
    await assert.rejects(rejectBeforeFetch(registryFixture(async () => ({ auth, source: "OAuth" }))), message);
  }
});

test("reports Pi refresh failure without exposing the error or its cause", async () => {
  const registry = registryFixture(async () => {
    throw Object.assign(new Error("fixture-token", { cause: new Error("fixture-refresh-token") }), { code: "oauth" });
  });
  await assert.rejects(rejectBeforeFetch(registry), (error: Error) => {
    assert.match(error.message, /Pi 无法续期.*\/login/);
    assert.doesNotMatch(error.message, /fixture-/);
    assert.equal(error.cause, undefined);
    return true;
  });
});

test("a shared 401 is not retried or retained for a subsequent command", async () => {
  let lookups = 0;
  let requests = 0;
  const registry = registryFixture(async () => {
    lookups++;
    return { auth: { apiKey: codexToken("fixture-account") }, source: "OAuth" };
  });
  const query = createUsageQuery(new AbortController().signal, async () => {
    requests++;
    if (requests === 1) return Response.json({ error: { code: "token_expired", message: "fixture-token" } }, { status: 401 });
    return Response.json({ plan_type: "plus" });
  });
  const expect401 = () => assert.rejects(query(registry), /401.*\/login.*openai-codex/);
  await Promise.all([expect401(), expect401()]);
  assert.equal(lookups, 2);
  assert.equal(requests, 1);
  assert.deepEqual(await query(registry), { plan_type: "plus" });
  assert.equal(requests, 2);
});

test("a shared timeout releases a stalled body and permits a fresh request", async (t) => {
  const registry = registryFixture(async () => ({ source: "OAuth", auth: { apiKey: codexToken("account") } }));
  const timeout = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => timeout.signal, { times: 1 });
  const started = Promise.withResolvers<void>();
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull() { started.resolve(); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  let requests = 0;
  const query = createUsageQuery(new AbortController().signal, async () => {
    requests++;
    return requests === 1 ? new Response(body) : Response.json({ plan_type: "plus" });
  });
  const expectTimeout = () => assert.rejects(query(registry), /用量超时/);
  const pending = Promise.all([expectTimeout(), expectTimeout()]);
  await started.promise;
  timeout.abort();
  await pending;
  assert.equal(cancelled, true);
  assert.equal(body.locked, false);
  assert.deepEqual(await query(registry), { plan_type: "plus" });
  assert.equal(requests, 2);
});
