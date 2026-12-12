import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ExtensionCommandContext, SessionShutdownEvent } from "@earendil-works/pi-coding-agent";
import extension from "../extensions/index.ts";
import { codexToken, registryFixture } from "./fixtures.ts";

test("registers separate usage and warmup commands without adding a provider", () => {
  const commands: string[] = [];
  const api = {
    registerCommand(name: string) { commands.push(name); },
    on(event: string) { assert.equal(event, "session_shutdown"); },
    registerProvider() { assert.fail("usage-only extension must not register a model provider"); },
  };

  extension(api as never);
  assert.deepEqual(commands, ["usage-openai", "usage-openai-warmup"]);
});

function registerCommands() {
  type CommandOptions = Parameters<ExtensionAPI["registerCommand"]>[1];
  const commands = new Map<string, CommandOptions>();
  let shutdown!: (event: SessionShutdownEvent) => void;
  extension({
    registerCommand(name: string, options: CommandOptions) { commands.set(name, options); },
    on(_event: string, handler: typeof shutdown) { shutdown = handler; },
  } as never);
  return {
    query: commands.get("usage-openai")!.handler,
    warmup: commands.get("usage-openai-warmup")!.handler,
    shutdown,
  };
}

test("in non-interactive mode usage reads once and warmup management does not access authentication", async (t) => {
  const { query, warmup } = registerCommands();
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.equal(init.method, "GET");
    return Response.json({ plan_type: "plus" });
  });
  const notices: string[] = [];
  let authReads = 0;
  const ctx = {
    hasUI: false,
    modelRegistry: registryFixture(async () => {
      authReads++;
      return { auth: { apiKey: codexToken("fixture-account") }, source: "OAuth" };
    }),
    ui: {
      notify(message: string) { notices.push(message); },
      select() { assert.fail("non-interactive command must not open a selection menu"); },
    },
  } as unknown as ExtensionCommandContext;
  await query("", ctx);
  assert.match(notices[0], /套餐：plus/);
  await warmup("", ctx);
  assert.match(notices[1], /请在 Pi 交互界面运行/);
  assert.equal(authReads, 1);
  assert.equal(fetch.mock.callCount(), 1);
});

test("ten overlapping commands resolve ten logins, share one GET and keep progress through an auth failure", async (t) => {
  const { query } = registerCommands();
  t.mock.timers.enable({ apis: ["setInterval"] });
  const release = Promise.withResolvers<void>();
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    await release.promise;
    return Response.json({ plan_type: "plus" });
  });
  const widgets: unknown[] = [];
  const notices: string[] = [];
  let reads = 0;
  const ctx = {
    hasUI: true,
    sessionManager: { getSessionId: () => "session" },
    modelRegistry: registryFixture(async () => {
      reads++;
      return { source: "OAuth", auth: { apiKey: codexToken("account") } };
    }),
    ui: {
      setWidget(_key: string, lines: unknown) { widgets.push(lines); },
      notify(message: string) { notices.push(message); },
    },
  };
  const pending = Array.from({ length: 10 }, () => query("", { ...ctx } as unknown as ExtensionCommandContext));
  await query("", { ...ctx, modelRegistry: registryFixture(async () => undefined) } as unknown as ExtensionCommandContext);
  assert.equal(reads, 10);
  assert.equal(fetch.mock.callCount(), 1);
  assert.match(notices[0], /订阅登录/);
  t.mock.timers.tick(180);
  assert.equal(widgets.length, 2);
  assert.ok(widgets.every(Array.isArray));

  release.resolve();
  await Promise.all(pending);
  assert.equal(notices.filter((message) => message.includes("套餐：plus")).length, 10);
  t.mock.timers.tick(360);
  assert.equal(widgets.length, 3);
  assert.equal(widgets[2], undefined);
});

test("simultaneous queries do not share GETs across session IDs or extension instances", async (t) => {
  const { query } = registerCommands();
  const other = registerCommands();
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ plan_type: "plus" }));
  const context = (id: string) => ({
    hasUI: false,
    sessionManager: { getSessionId: () => id },
    modelRegistry: registryFixture(async () => ({ source: "OAuth", auth: { apiKey: codexToken("account") } })),
    ui: { notify(message: string) { assert.match(message, /套餐：plus/); } },
  }) as unknown as ExtensionCommandContext;
  await Promise.all([query("", context("a")), query("", context("b")), other.query("", context("a"))]);
  assert.equal(fetch.mock.callCount(), 3);
});

test("session replacement aborts a shared GET, stops the spinner and ignores a late reply", async (t) => {
  const { query, shutdown } = registerCommands();
  const requestStarted = Promise.withResolvers<AbortSignal>();
  const reply = Promise.withResolvers<Response>();
  const fetch = t.mock.method(globalThis, "fetch", (_url: string, init: RequestInit) => {
    requestStarted.resolve(init.signal!);
    return reply.promise;
  });
  t.mock.timers.enable({ apis: ["setInterval"] });
  let stale = false;
  const widgets: unknown[] = [];
  const ctx = {
    modelRegistry: registryFixture(async () => ({
      auth: { apiKey: codexToken("fixture-account") },
      source: "OAuth",
    })),
    get hasUI() { assert.ok(!stale, "stale context accessed"); return true; },
    get ui() {
      assert.ok(!stale, "stale UI accessed");
      return {
        setWidget(_key: string, lines: unknown) { widgets.push(lines); },
        notify() { assert.fail("late notification"); },
      };
    },
  } as unknown as ExtensionCommandContext;
  const pending = Promise.all([query("", ctx), query("", ctx)]);
  const signal = await requestStarted.promise;
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(widgets.length, 1);
  t.mock.timers.tick(180);
  assert.equal(widgets.length, 2);
  shutdown({ type: "session_shutdown", reason: "resume" });
  assert.ok(signal.aborted);
  stale = true;
  t.mock.timers.tick(180);
  reply.resolve(Response.json({ plan_type: "plus" }));
  await pending;
  assert.equal(widgets.length, 2);
});

test("session shutdown before native authentication resolves prevents the usage GET", async (t) => {
  const { query, shutdown } = registerCommands();
  const entered = Promise.withResolvers<void>();
  const auth = Promise.withResolvers<{ source: string; auth: { apiKey: string } }>();
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("Late native auth sent a GET"));
  const ctx = { hasUI: false, modelRegistry: registryFixture(() => { entered.resolve(); return auth.promise; }),
    ui: { notify() { assert.fail("Late notification"); } } } as unknown as ExtensionCommandContext;
  const pending = query("", ctx);
  await entered.promise;
  shutdown({ type: "session_shutdown", reason: "reload" });
  auth.resolve({ source: "OAuth", auth: { apiKey: codexToken("fixture-account") } });
  await pending;
  assert.equal(fetch.mock.callCount(), 0);
});
