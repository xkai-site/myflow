import { Agent, request } from "node:https";
import { Readable } from "node:stream";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { PROVIDER } from "../extensions/usage-service.ts";
import { authFileSnapshot, runtimeAuth } from "./pi-runtime.ts";
import { AccountChanged, type RequestResult } from "./policy.ts";

const ENDPOINT = "https://chatgpt.com/backend-api/codex/responses";
export const WARMUP_MODEL = "gpt-6-luna";

// Node fetch 在特定条件下会内建重发（例如 421）。只创建一次 HTTP 请求；不重定向、重试或复用连接。
export const postOnce: typeof fetch = (input, init) => new Promise((resolve, reject) => {
  const body = init?.body;
  if (typeof body !== "string" && !(body instanceof Uint8Array)) {
    reject(new Error("不支持的 Codex 请求体"));
    return;
  }
  const headers = new Headers(init?.headers);
  headers.set("accept-encoding", "identity");
  headers.set("content-length", String(Buffer.byteLength(body)));
  const agent = new Agent({ keepAlive: false, proxyEnv: process.env });
  const req = request(String(input), {
    method: "POST", agent, headers: Object.fromEntries(headers), signal: init?.signal ?? undefined,
  }, (res) => {
    res.once("close", () => agent.destroy());
    try {
      const status = res.statusCode!;
      const empty = [204, 205, 304].includes(status);
      if (empty) res.resume();
      resolve(new Response(empty ? null : Readable.toWeb(res) as ReadableStream<Uint8Array>, {
        status, headers: res.rawHeaders.reduce<[string, string][]>((pairs, key, index) => {
          if (index % 2 === 0) pairs.push([key, res.rawHeaders[index + 1]]);
          return pairs;
        }, []),
      }));
    } catch (error) {
      res.destroy();
      reject(error);
    }
  });
  req.once("error", (error) => {
    agent.destroy();
    reject(error);
  });
  req.end(body);
});

function tokensFromEvent(value: unknown): RequestResult["tokens"] {
  const event = value as { type?: string; response?: { usage?: {
    input_tokens?: unknown; output_tokens?: unknown;
    input_tokens_details?: { cached_tokens?: unknown; cache_write_tokens?: unknown };
    output_tokens_details?: { reasoning_tokens?: unknown };
  } } };
  if (!["response.completed", "response.incomplete", "response.done", "response.failed"].includes(event.type ?? "")) return undefined;
  const usage = event.response?.usage;
  if (!usage) return undefined;
  const count = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
  return {
    input: count(usage.input_tokens), output: count(usage.output_tokens),
    cacheRead: count(usage.input_tokens_details?.cached_tokens), cacheWrite: count(usage.input_tokens_details?.cache_write_tokens),
    reasoning: count(usage.output_tokens_details?.reasoning_tokens),
  };
}

export async function requestWarmup(options: {
  runtime: ModelRuntime;
  authPath: string;
  account: string;
  // 控制锁内落盘并通过 credentialsCurrent 复核凭据后，立即启动传输。
  commitAndSend(send: () => Promise<Response>, credentialsCurrent: () => boolean): Promise<Response>;
  transport?: typeof fetch;
  signal?: AbortSignal;
}): Promise<RequestResult | undefined> {
  const { runtime, authPath, account, commitAndSend, transport = postOnce } = options;
  const model = runtime.getPhysicalModel(PROVIDER, WARMUP_MODEL);
  if (model?.api !== "openai-codex-responses") return undefined;
  const timeout = AbortSignal.timeout(45_000);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  const started = performance.now();
  let attempted = false;
  let blocked = false;
  let changed = false;
  let status: number | undefined;
  let tokens: RequestResult["tokens"];
  const result = await runtime.completeSimple(model, {
    systemPrompt: "Reply only OK.", messages: [{ role: "user", content: "OK?", timestamp: Date.now() }], tools: [],
  }, {
    transport: "sse", maxRetries: 0, maxTokens: 16, cacheRetention: "none", signal,
    onProviderStreamEvent(event) { tokens = tokensFromEvent(event) ?? tokens; },
    fetch: async (url, init) => {
      if (attempted) throw new Error("禁止重发预热请求");
      attempted = true;
      const headers = new Headers(init?.headers);
      // SDK 在 prepareRequest 重新解析认证。这些是 Provider 已组装、即将发送的头。
      const snapshot = authFileSnapshot(authPath);
      if (snapshot === undefined) {
        blocked = true;
        throw new Error("无法确认预热认证文件");
      }
      const auth = await runtimeAuth(runtime, signal);
      changed = auth.account !== account;
      if (changed || String(url) !== ENDPOINT || init?.method !== "POST" ||
          headers.get("authorization") !== `Bearer ${auth.accessToken}` || headers.get("chatgpt-account-id") !== auth.accountId ||
          !headers.get("accept")?.includes("text/event-stream") || headers.has("session-id")) {
        blocked = true;
        throw new Error("预热传输校验未通过");
      }
      signal.throwIfAborted();
      const response = await commitAndSend(() => {
        signal.throwIfAborted();
        return transport(url, { ...init, signal, redirect: "error" });
      }, () => authFileSnapshot(authPath) === snapshot);
      status = response.status;
      return response;
    },
  });
  if (changed) throw new AccountChanged();
  // 不记录 SDK 错误正文或未经过约束的 rawStopReason。
  const stop = ["stop", "length", "error", "aborted", "toolUse", "contentFilter"].includes(result.stopReason) ? result.stopReason : "未知";
  return { model: model.id, stop, durationMs: Math.round(performance.now() - started), httpStatus: status, blocked, tokens };
}
