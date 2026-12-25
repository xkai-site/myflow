import assert from "node:assert/strict";
import test from "node:test";
import { getProvider, readTestConfig } from "./config-helpers.ts";
import { resolveImageAuth, requireImageEndpoint } from "../src/credentials.ts";
import { sanitizeError } from "../src/http.ts";

const provider = getProvider(await readTestConfig(), "openai");
const baseUrl = "https://chatgpt.com/backend-api";

test("each request resolves fresh authorization from the SDK", async () => {
	let calls = 0;
	const registry = {
		getProvider: (id: string) => id === "openai-codex" ? { baseUrl } : undefined,
		getProviderAuth: async () => ({ auth: { apiKey: `token-${++calls}`, headers: { "x-test": "registry" } } }),
	};
	assert.deepEqual(await resolveImageAuth(provider, registry), {
		apiKey: "token-1", baseUrl: `${baseUrl}/codex`, headers: { "x-test": "registry" },
	});
	assert.equal((await resolveImageAuth(provider, registry)).apiKey, "token-2");
});

test("missing or broken authentication fails without disclosing registry errors", async () => {
	const registry = {
		getProvider: () => ({ baseUrl }),
		getProviderAuth: async () => { throw new Error("secret"); },
	};
	await assert.rejects(resolveImageAuth(provider, registry), /Cannot resolve openai-codex credentials/);
	await assert.rejects(resolveImageAuth(provider, { ...registry, getProvider: () => { throw new Error("secret"); } }), /Cannot resolve openai-codex credentials/);
	await assert.rejects(resolveImageAuth(provider, { ...registry, getProvider: () => undefined }), /required image provider/);
	await assert.rejects(resolveImageAuth(provider, { ...registry, getProviderAuth: async () => undefined }), /No credential/);
});

test("an authorization override cannot send the account token to another endpoint", async () => {
	await assert.rejects(resolveImageAuth(provider, {
		getProvider: () => ({ baseUrl }),
		getProviderAuth: async () => ({ auth: { apiKey: "secret", baseUrl: "https://other.test/backend-api" } }),
	}), /official HTTPS service endpoint/);
});

test("official endpoint boundary and explicit secret redaction", () => {
	for (const url of ["http://chatgpt.com/backend-api", "https://evil.test/backend-api", "https://user:pass@chatgpt.com/backend-api",
		`${baseUrl}?token=x`, `${baseUrl}#fragment`, `${baseUrl}/other`, "https://chatgpt.com:444/backend-api"]) {
		assert.throws(() => requireImageEndpoint(url));
	}
	assert.equal(sanitizeError("upstream echoed opaque-secret", ["opaque-secret"]), "upstream echoed [redacted]");
});
