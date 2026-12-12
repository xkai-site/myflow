import { createHash } from "node:crypto";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { fetchCodexUsage, parseCodexUsage, type CodexUsageResponse, type UsageFetch } from "./codex-usage.ts";

export const PROVIDER = "openai-codex";
const LOGIN_HINT = "请在 Pi 中运行 /login，选择 openai-codex 登录。";
type UsageAuthRegistry = Pick<ModelRegistry, "getProviderAuth" | "getRegisteredNativeProvider" | "getRegisteredProviderConfig">;
export class UsageAuthUnavailable extends Error {}

export function accountKey(accountId: string): string {
  return createHash("sha256").update(`pi-usage-openai\0${accountId}`).digest("hex");
}

export function accountIdFromToken(accessToken: string): string | undefined {
  // Pi 的原生 Codex OAuth 用同一个 claim 识别账号，但 toAuth() 只返回 access token。
  // 这里只读取路由所需的账号标识，不验证签名、不检查过期时间。
  const parts = accessToken.split(".");
  if (parts.length !== 3) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as {
      "https://api.openai.com/auth"?: { chatgpt_account_id?: unknown };
    } | null;
    const accountId = payload?.["https://api.openai.com/auth"]?.chatgpt_account_id;
    return typeof accountId === "string" ? accountId.trim() || undefined : undefined;
  } catch {
    return undefined;
  }
}

export async function usageAuth(registry: UsageAuthRegistry) {
  if (registry.getRegisteredNativeProvider(PROVIDER) || registry.getRegisteredProviderConfig(PROVIDER)?.oauth) {
    throw new Error("用量查询仅支持 Pi 原生 openai-codex 登录，当前认证已被扩展替换。");
  }

  let result: Awaited<ReturnType<ModelRegistry["getProviderAuth"]>>;
  try {
    result = await registry.getProviderAuth(PROVIDER);
  } catch (error) {
    // Pi 的 ModelsError.cause 可能含 OAuth 响应，不向 UI 转发。
    const reason = error instanceof Error && "code" in error && error.code === "oauth"
      ? "Pi 无法续期或解析 openai-codex 登录凭据。"
      : "Pi 无法读取 openai-codex 登录凭据。";
    throw new Error(`${reason}请检查网络或认证配置；若仍失败，${LOGIN_HINT}`);
  }
  // Pi 在实际解析存储的 OAuth 凭据后标记 source 为 "OAuth"。
  if (result?.source !== "OAuth") {
    throw new UsageAuthUnavailable(`未找到 Pi 的 openai-codex 订阅登录。${LOGIN_HINT}`);
  }
  const accessToken = result.auth.apiKey?.trim();
  if (!accessToken) {
    throw new UsageAuthUnavailable(`Pi 未返回有效的 openai-codex 访问令牌。${LOGIN_HINT}`);
  }

  const accountHeader = Object.entries(result.auth.headers ?? {})
    .find(([name]) => name.toLowerCase() === "chatgpt-account-id")?.[1]?.trim();
  const tokenAccount = accountIdFromToken(accessToken);
  if (accountHeader && tokenAccount && accountHeader !== tokenAccount) {
    throw new UsageAuthUnavailable("Pi 返回的 ChatGPT 账号标识与登录凭据不一致，请检查 openai-codex 的请求头配置。");
  }
  const accountId = accountHeader || tokenAccount;
  if (!accountId) {
    throw new UsageAuthUnavailable(`无法从 Pi 的 openai-codex 登录凭据识别 ChatGPT 账号。${LOGIN_HINT}`);
  }
  return { accessToken, accountId, account: accountKey(accountId) };
}

type PendingQueries = Map<string, Promise<CodexUsageResponse>>;

/** 仅供同一会话的手工查询使用。预热观测必须独立采样。 */
export function createUsageQuery(signal: AbortSignal, fetchImpl?: UsageFetch) {
  const inFlight: PendingQueries = new Map();
  return (registry: UsageAuthRegistry) => queryCodexUsage(registry, fetchImpl, signal, inFlight);
}

export async function queryCodexUsage(registry: UsageAuthRegistry, fetchImpl?: UsageFetch, signal?: AbortSignal, inFlight?: PendingQueries) {
  signal?.throwIfAborted();
  const { accessToken, accountId, account } = await usageAuth(registry);
  // Pi 会完成已开始的 OAuth 轮换，但会话关闭后不得再查询或加入在途请求。
  signal?.throwIfAborted();
  if (!inFlight) return fetchCodexUsage(accessToken, accountId, fetchImpl, signal);

  const tokenDigest = createHash("sha256").update(accessToken).digest("hex");
  const key = `${account}:${tokenDigest}`;
  const pending = inFlight.get(key);
  if (pending) return pending;

  const request = fetchCodexUsage(accessToken, accountId, fetchImpl, signal);
  inFlight.set(key, request);
  try {
    return await request;
  } finally {
    inFlight.delete(key);
  }
}

export async function observeUsage(auth: Awaited<ReturnType<typeof usageAuth>>, fetchImpl?: UsageFetch) {
  const at = Date.now();
  const monotonic = performance.now();
  const data = await fetchCodexUsage(auth.accessToken, auth.accountId, fetchImpl);
  const receivedAt = Date.now();
  const elapsed = performance.now() - monotonic;
  const { planType, subscription: quota } = parseCodexUsage(data);
  return { account: auth.account, at, receivedAt, monotonic, elapsed, planType, quota };
}
