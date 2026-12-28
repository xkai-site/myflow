import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

export const packageRoot = fileURLToPath(new URL("../", import.meta.url));

export function write(file: string, text: string) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

export async function setupHost(t: TestContext) {
  const sdkPath = process.env.PI_SDK;
  assert.ok(sdkPath, "Set PI_SDK to Pi's dist/index.js for npm test, or run npm run test:unit without Pi.");
  const home = mkdtempSync(join(tmpdir(), "pi-skill-tools-"));
  const agentDir = join(home, ".pi", "agent");
  const cwd = join(home, "project");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1",
    OPENAI_API_KEY: "offline-fixture",
  });
  t.mock.method(globalThis, "fetch", async () => { throw new Error("Network disabled"); });
  const aiPath = resolve(dirname(sdkPath), "../../pi-ai/dist/compat.js");
  const [sdk, ai] = await Promise.all([
    import(pathToFileURL(sdkPath).href),
    import(pathToFileURL(aiPath).href),
  ]);
  assert.equal(sdk.getAgentDir(), agentDir);
  // 仅改 HOME 不能阻止 Pi 向上查找真实用户目录下的 .agents/skills。
  mkdirSync(join(cwd, ".git"), { recursive: true });

  function respond(model: { api: string; provider: string; id: string }, calls: unknown[] = []) {
    const stream = ai.createAssistantMessageEventStream();
    const message = {
      role: "assistant", content: calls.length ? calls : [{ type: "text", text: "OK" }],
      stopReason: calls.length ? "toolUse" : "stop",
      api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    stream.push({ type: "done", reason: message.stopReason, message });
    stream.end();
    return stream;
  }

  return { sdk, ai, home, agentDir, cwd, respond };
}
