import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { usageAuth } from "../extensions/usage-service.ts";

type Registry = Parameters<typeof usageAuth>[0];
type AuthLookup = Registry["getProviderAuth"];

export function codexToken(accountId: string): string {
  const claims = Buffer.from(JSON.stringify({
    "https://api.openai.com/auth": { chatgpt_account_id: accountId },
  })).toString("base64url");
  return `header.${claims}.signature`;
}

export function duringHistoryRead(t: TestContext, dir: string, change: () => void): () => void {
  const path = join(dir, "history.json");
  const { openSync, readFileSync } = fs;
  let historyFd: number | undefined;
  const open = t.mock.method(fs, "openSync", (...args: Parameters<typeof openSync>) => {
    // Windows may refuse to replace an open target. Trigger before open there, after lstat.
    if (args[0] === path && process.platform === "win32") change();
    const fd = openSync(...args);
    if (args[0] === path && process.platform !== "win32") historyFd = fd;
    return fd;
  });
  const read = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof readFileSync>) => {
    const bytes = readFileSync(...args);
    if (args[0] === historyFd) {
      historyFd = undefined;
      change();
    }
    return bytes;
  });
  syncBuiltinESMExports();
  return () => {
    open.mock.restore();
    read.mock.restore();
    syncBuiltinESMExports();
  };
}

export function registryFixture(lookup: AuthLookup): Registry {
  return {
    getProviderAuth(provider) {
      assert.equal(provider, "openai-codex");
      return lookup(provider);
    },
    getRegisteredNativeProvider: () => undefined,
    getRegisteredProviderConfig: () => undefined,
  };
}
