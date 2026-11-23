import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionCommandContext, SessionShutdownEvent } from "@earendil-works/pi-coding-agent";
import extension from "../extensions/index.ts";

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
  const home = mkdtempSync(path.join(tmpdir(), "pi-usage-openai-session-"));
  const previousHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });
  const accountId = "fixture-account";
  const claims = Buffer.from(JSON.stringify({
    exp: Math.floor(Date.now() / 1000) + 3600,
    "https://api.openai.com/auth": { chatgpt_account_id: accountId },
  })).toString("base64url");
  writeFileSync(path.join(home, "auth.json"), JSON.stringify({
    auth_mode: "chatgpt",
    tokens: { account_id: accountId, access_token: `header.${claims}.signature` },
  }));
  const reply = Promise.withResolvers<Response>();
  const fetch = t.mock.method(globalThis, "fetch", () => reply.promise);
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
  const ctx: { hasUI: boolean; ui: Pick<ExtensionCommandContext["ui"], "setWidget" | "notify"> } = {
    get hasUI() { assert.ok(!stale, "stale context accessed"); return true; },
    get ui() {
      assert.ok(!stale, "stale UI accessed");
      return {
        setWidget(_key: string, lines: unknown) { widgets.push(lines); },
        notify() { assert.fail("late notification"); },
      };
    },
  };
  const pending = command.handler("", ctx as ExtensionCommandContext);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(widgets.length, 1);
  shutdown({ type: "session_shutdown", reason: "resume" });
  stale = true;
  t.mock.timers.tick(180);
  reply.resolve(Response.json({ plan_type: "plus" }));
  await pending;
  assert.equal(widgets.length, 1);
});
