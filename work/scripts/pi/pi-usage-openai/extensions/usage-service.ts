import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { fetchCodexUsage, type UsageFetch } from "./codex-usage.ts";

const PROVIDER = "openai-codex";
const LOGIN_HINT = "请在 Pi 中运行 /login，选择 openai-codex 登录。";
type UsageAuthRegistry = Pick<ModelRegistry, "getProviderAuth" | "getRegisteredNativeProvider" | "getRegisteredProviderConfig">;

function accountIdFromToken(accessToken: string): string | undefined {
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

export async function queryCodexUsage(registry: UsageAuthRegistry, fetchImpl?: UsageFetch) {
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
  // Pi 1.7.0 在实际解析存储的 OAuth 凭据后标记 source 为 "OAuth"。
  if (result?.source !== "OAuth") {
    throw new Error(`未找到 Pi 的 openai-codex 订阅登录。${LOGIN_HINT}`);
  }
  const accessToken = result.auth.apiKey?.trim();
  if (!accessToken) {
    throw new Error(`Pi 未返回有效的 openai-codex 访问令牌。${LOGIN_HINT}`);
  }

  const accountHeader = Object.entries(result.auth.headers ?? {})
    .find(([name]) => name.toLowerCase() === "chatgpt-account-id")?.[1]?.trim();
  const tokenAccount = accountIdFromToken(accessToken);
  if (accountHeader && tokenAccount && accountHeader !== tokenAccount) {
    throw new Error("Pi 返回的 ChatGPT 账号标识与登录凭据不一致，请检查 openai-codex 的请求头配置。");
  }
  const accountId = accountHeader || tokenAccount;
  if (!accountId) {
    throw new Error(`无法从 Pi 的 openai-codex 登录凭据识别 ChatGPT 账号。${LOGIN_HINT}`);
  }
  return fetchCodexUsage(accessToken, accountId, fetchImpl);
}
