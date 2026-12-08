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

test("in non-interactive mode usage reads once and warmup management does not access authentication", async (t) => {
  const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
  extension({
    registerCommand(name: string, options: Parameters<ExtensionAPI["registerCommand"]>[1]) { commands.set(name, options); },
    on() {},
  } as never);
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
  await commands.get("usage-openai")!.handler("", ctx);
  assert.match(notices[0], /套餐：plus/);
  await commands.get("usage-openai-warmup")!.handler("", ctx);
  assert.match(notices[1], /请在 Pi 交互界面运行/);
  assert.equal(authReads, 1);
  assert.equal(fetch.mock.callCount(), 1);
});

test("session replacement stops the spinner and ignores a late usage reply", async (t) => {
  const requestStarted = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<Response>();
  const fetch = t.mock.method(globalThis, "fetch", () => {
    requestStarted.resolve();
    return reply.promise;
  });
  t.mock.timers.enable({ apis: ["setInterval"] });
  type CommandOptions = Parameters<ExtensionAPI["registerCommand"]>[1];
  let command!: CommandOptions;
  let shutdown!: (event: SessionShutdownEvent) => void;
  extension({
    registerCommand(name: string, value: CommandOptions) {
      if (name === "usage-openai") command = value;
    },
    on(_event: string, handler: typeof shutdown) { shutdown = handler; },
  } as never);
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
  };
  const pending = command.handler("", ctx as unknown as ExtensionCommandContext);
  await requestStarted.promise;
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(widgets.length, 1);
  t.mock.timers.tick(180);
  assert.equal(widgets.length, 2);
  shutdown({ type: "session_shutdown", reason: "resume" });
  stale = true;
  t.mock.timers.tick(180);
  reply.resolve(Response.json({ plan_type: "plus" }));
  await pending;
  assert.equal(widgets.length, 2);
});

test("session shutdown before native authentication resolves prevents the usage GET", async (t) => {
  type CommandOptions = Parameters<ExtensionAPI["registerCommand"]>[1];
  let command!: CommandOptions;
  let shutdown!: (event: SessionShutdownEvent) => void;
  extension({
    registerCommand(name: string, value: CommandOptions) { if (name === "usage-openai") command = value; },
    on(_event: string, handler: typeof shutdown) { shutdown = handler; },
  } as never);
  const entered = Promise.withResolvers<void>();
  const auth = Promise.withResolvers<{ source: string; auth: { apiKey: string } }>();
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("Late native auth sent a GET"));
  const ctx = { hasUI: false, modelRegistry: registryFixture(() => { entered.resolve(); return auth.promise; }),
    ui: { notify() { assert.fail("Late notification"); } } } as unknown as ExtensionCommandContext;
  const pending = command.handler("", ctx);
  await entered.promise;
  shutdown({ type: "session_shutdown", reason: "reload" });
  auth.resolve({ source: "OAuth", auth: { apiKey: codexToken("fixture-account") } });
  await pending;
  assert.equal(fetch.mock.callCount(), 0);
});
