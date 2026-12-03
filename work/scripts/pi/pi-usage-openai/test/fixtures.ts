import assert from "node:assert/strict";
import type { queryCodexUsage } from "../extensions/usage-service.ts";

type Registry = Parameters<typeof queryCodexUsage>[0];
type AuthLookup = Registry["getProviderAuth"];

export function codexToken(accountId: string): string {
  const claims = Buffer.from(JSON.stringify({
    "https://api.openai.com/auth": { chatgpt_account_id: accountId },
  })).toString("base64url");
  return `header.${claims}.signature`;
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
