import assert from "node:assert/strict";
import test from "node:test";
import { queryCodexUsage } from "../extensions/usage-service.ts";
import { codexToken, registryFixture } from "./fixtures.ts";

const noFetch = async () => assert.fail("usage must not be requested");

test("resolves the Pi subscription on each query without keeping credential state", async () => {
  const accounts = ["first-account", "second-account"];
  let lookups = 0;
  const registry = registryFixture(async () => ({
    auth: { apiKey: codexToken(accounts[lookups++]) },
    source: "OAuth",
  }));

  for (const account of accounts) {
    const response = await queryCodexUsage(registry, async (_input, init) => {
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("authorization"), `Bearer ${codexToken(account)}`);
      assert.equal(headers.get("chatgpt-account-id"), account);
      return Response.json({ plan_type: "plus" });
    });
    assert.deepEqual(response, { plan_type: "plus" });
  }
  assert.equal(lookups, 2);
});

test("only queries openai-codex, even when openai already has an OAuth login", async () => {
  const getProviderAuth = async (provider: string) => provider === "openai"
    ? { source: "OAuth", auth: { apiKey: codexToken("other-account") } }
    : undefined;
  await assert.rejects(queryCodexUsage(registryFixture(getProviderAuth), noFetch), /Pi.*\/login.*openai-codex/);
});

test("rejects missing auth and API keys even if a key resembles a Codex token", async () => {
  for (const result of [undefined, { source: "stored credential", auth: { apiKey: codexToken("fixture-account") } }]) {
    await assert.rejects(queryCodexUsage(registryFixture(async () => result), noFetch), /订阅登录.*\/login/);
  }
});

test("does not use OAuth replaced by another extension", async () => {
  const registry = registryFixture(async () => assert.fail("replaced auth must not be resolved"));
  registry.getRegisteredProviderConfig = () => ({ oauth: {} }) as ReturnType<typeof registry.getRegisteredProviderConfig>;
  await assert.rejects(queryCodexUsage(registry, noFetch), /当前认证已被扩展替换/);
});

test("reuses the Pi account header and does not forward unrelated provider headers", async () => {
  const registry = registryFixture(async () => ({
    auth: { apiKey: "fixture-token", headers: { "ChatGPT-Account-Id": "fixture-account", "X-Private": "ignored" } },
    source: "OAuth",
  }));
  await queryCodexUsage(registry, async (_input, init) => {
    const headers = new Headers(init?.headers);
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
    await assert.rejects(queryCodexUsage(registryFixture(async () => ({ auth, source: "OAuth" })), noFetch), message);
  }
});

test("reports Pi refresh failure without exposing the error or its cause", async () => {
  const registry = registryFixture(async () => {
    throw Object.assign(new Error("fixture-token", { cause: new Error("fixture-refresh-token") }), { code: "oauth" });
  });
  await assert.rejects(queryCodexUsage(registry, noFetch), (error: Error) => {
    assert.match(error.message, /Pi 无法续期.*\/login/);
    assert.doesNotMatch(error.message, /fixture-/);
    assert.equal(error.cause, undefined);
    return true;
  });
});

test("a 401 results in one Pi auth lookup and one request, with no retry or refresh", async () => {
  let lookups = 0;
  let requests = 0;
  const registry = registryFixture(async () => {
    lookups++;
    return { auth: { apiKey: codexToken("fixture-account") }, source: "OAuth" };
  });
  await assert.rejects(queryCodexUsage(registry, async () => {
    requests++;
    return Response.json({ error: { code: "token_expired", message: "fixture-token" } }, { status: 401 });
  }), /401.*\/login.*openai-codex/);
  assert.equal(lookups, 1);
  assert.equal(requests, 1);
});
