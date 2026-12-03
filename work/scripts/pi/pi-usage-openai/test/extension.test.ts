import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ExtensionCommandContext, SessionShutdownEvent } from "@earendil-works/pi-coding-agent";
import extension from "../extensions/index.ts";
import { codexToken, registryFixture } from "./fixtures.ts";

test("registers only the /usage-openai command and no model provider", () => {
  const commands: string[] = [];
  const api = {
    registerCommand(name: string) { commands.push(name); },
    on(event: string) { assert.equal(event, "session_shutdown"); },
    registerProvider() { assert.fail("usage-only extension must not register a model provider"); },
  };

  extension(api as never);
  assert.deepEqual(commands, ["usage-openai"]);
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
    registerCommand(_name: string, value: CommandOptions) { command = value; },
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
