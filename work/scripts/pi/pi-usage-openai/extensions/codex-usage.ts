const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_FEATURE_WINDOWS = 16;

export interface CodexUsageResponse {
  [key: string]: unknown;
}

export type UsageFetch = typeof fetch;

export interface UsageWindow {
  label: string;
  usedPercent?: number;
  resetAtMs?: number;
  resetAfterSeconds?: number;
}

export interface QuotaWindow extends UsageWindow {
  id: "rate_limit.primary_window" | "rate_limit.secondary_window";
  durationSeconds?: number;
  resetPrecisionMs?: number;
  conflicting: boolean;
}

export interface SubscriptionQuota {
  limit: "allowed" | "blocked" | "unknown";
  creditsZero: boolean;
  fiveHour: QuotaWindow | "absent" | "incomplete";
  week: QuotaWindow | "absent" | "incomplete";
}

export interface UsageSummary {
  planType?: string;
  windows: UsageWindow[];
  subscription?: SubscriptionQuota;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function noAvailableCredits(credits: unknown): boolean {
  if (!isRecord(credits) || credits.has_credits !== false || credits.unlimited !== false || credits.overage_limit_reached === true) return false;
  const balance = credits.balance;
  return balance === 0 || (typeof balance === "string" && balance === balance.trim() && /^0+(?:\.0+)?$/.test(balance));
}

function validPercent(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100
    ? value : undefined;
}

function parseResetAt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const milliseconds = value < 100_000_000_000 ? value * 1000 : value;
    return Number.isFinite(new Date(milliseconds).getTime()) ? milliseconds : undefined;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function windowLabel(seconds: unknown, fallback: string): string {
  if (seconds === 18_000) return "5 小时窗口";
  if (seconds === 604_800) return "7 天窗口";
  if (typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0) {
    return `${fallback}（${seconds} 秒）`;
  }
  return fallback;
}

function parseWindow(value: unknown, fallback: string, feature = false) {
  if (!isRecord(value)) return undefined;
  const used = validPercent(value.used_percent);
  const left = validPercent(value.percent_left);
  const usedPercent = used ?? (left === undefined ? undefined : 100 - left);
  const resetAtMs = parseResetAt(value.reset_at);
  const after = value.reset_after_seconds;
  const resetAfterSeconds = typeof after === "number" && Number.isFinite(after) && after >= 0
    ? after : undefined;
  const seconds = value.limit_window_seconds;
  const durationSeconds = typeof seconds === "number" && Number.isSafeInteger(seconds) && seconds > 0 ? seconds : undefined;
  const window: UsageWindow = {
    label: feature ? fallback : windowLabel(seconds, fallback),
    ...(usedPercent !== undefined ? { usedPercent } : {}),
    ...(resetAtMs !== undefined ? { resetAtMs } : {}),
    ...(resetAfterSeconds !== undefined ? { resetAfterSeconds } : {}),
  };
  // 仅 canonical wham/usage 的整数 epoch 秒/毫秒参与自动判断。ISO 字符串仅展示。
  const resetPrecisionMs = resetAtMs !== undefined && Number.isSafeInteger(value.reset_at) && typeof value.reset_at === "number"
    ? (value.reset_at < 100_000_000_000 ? 1000 : 1) : undefined;
  return {
    window, durationSeconds, resetPrecisionMs,
    conflicting: (used !== undefined && left !== undefined && Math.abs(used - (100 - left)) > 1e-6)
      || ("used_percent" in value && used === undefined)
      || ("percent_left" in value && left === undefined)
      || ("reset_after_seconds" in value && resetAfterSeconds === undefined),
  };
}

/** Extract recognized plan and quota-window fields; ignore unknown or malformed fields. */
export function parseCodexUsage(data: CodexUsageResponse): UsageSummary {
  const planType = typeof data.plan_type === "string" ? data.plan_type.trim() : undefined;
  const windows: UsageWindow[] = [];
  const rateLimit = data.rate_limit ?? data.rate_limits;
  let subscription: SubscriptionQuota | undefined;
  const addDisplay = (window?: UsageWindow) => {
    if (window && (window.usedPercent !== undefined || window.resetAtMs !== undefined || window.resetAfterSeconds !== undefined)
        && !windows.some((item) => item.label === window.label)) windows.push(window);
  };
  if (isRecord(rateLimit)) {
    const slots = ([["primary_window", "主要窗口"], ["secondary_window", "次要窗口"]] as const).map(([key, fallback]) => {
      const parsed = parseWindow(rateLimit[key], fallback);
      addDisplay(parsed?.window);
      if (!parsed) return rateLimit[key] === null ? null : undefined;
      const { window, ...metadata } = parsed;
      return { ...window, ...metadata, id: `rate_limit.${key}` as const };
    });
    if (rateLimit === data.rate_limit) {
      const target = (duration: number): SubscriptionQuota["fiveHour"] => {
        const matches = slots.filter((slot) => slot?.durationSeconds === duration);
        if (slots.some((slot) => slot !== null && slot?.durationSeconds === undefined) || matches.length > 1) return "incomplete";
        return matches[0] ?? "absent";
      };
      subscription = {
        limit: rateLimit.allowed === false || rateLimit.limit_reached === true || data.request_blocked === true ||
          (isRecord(data.spend_control) && data.spend_control.reached === true)
          ? "blocked" : rateLimit.allowed === true && rateLimit.limit_reached === false ? "allowed" : "unknown",
        creditsZero: noAvailableCredits(data.credits),
        fiveHour: target(18_000),
        week: target(604_800),
      };
    }
  }
  // Keep named feature limits separate so distinct quotas remain visible.
  if (Array.isArray(data.additional_rate_limits)) {
    const end = windows.length + MAX_FEATURE_WINDOWS;
    for (const [index, value] of data.additional_rate_limits.entries()) {
      if (windows.length >= end) break;
      if (!isRecord(value)) continue;
      const label = [value.name, value.limit_name, value.feature].map(compactLabel).find(Boolean) ?? `附加窗口 ${index + 1}`;
      const feature = value.rate_limit ?? value;
      if (isRecord(feature) && ("primary_window" in feature || "secondary_window" in feature)) {
        addDisplay(parseWindow(feature.primary_window, `${label} · 主要窗口`, true)?.window);
        if (windows.length < end) addDisplay(parseWindow(feature.secondary_window, `${label} · 次要窗口`, true)?.window);
      } else {
        addDisplay(parseWindow(feature, label, true)?.window);
      }
    }
  }
  // Also accept explicitly named five_hour and weekly window fields.
  for (const [key, fallback] of [["five_hour", "5 小时窗口"], ["weekly", "7 天窗口"]] as const) {
    addDisplay(parseWindow(data[key], fallback)?.window);
  }
  return { ...(planType ? { planType } : {}), windows, ...(subscription ? { subscription } : {}) };
}

function compactLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  // Provider text must not add terminal commands or unbounded display rows.
  return value.slice(0, 96).replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/gu, " ").trim() || undefined;
}

function formatPercent(value: number): string {
  return `${Number.isInteger(value) ? value : value.toFixed(1)}%`;
}

function formatReset(window: UsageWindow, now: number): string | undefined {
  const at = window.resetAtMs ?? (window.resetAfterSeconds !== undefined
    ? now + window.resetAfterSeconds * 1000 : undefined);
  const chinaAt = at === undefined ? undefined : at + 8 * 60 * 60 * 1000;
  if (at === undefined || !Number.isFinite(new Date(at).getTime()) ||
      chinaAt === undefined || !Number.isFinite(new Date(chinaAt).getTime())) return undefined;
  const utc = new Date(at).toISOString().slice(0, 16).replace("T", " ");
  const china = new Date(chinaAt).toISOString().slice(0, 16).replace("T", " ");
  return `重置时间：${utc} UTC（北京时间：${china}）`;
}

function displayWidth(text: string): number {
  return Array.from(text).reduce((width, char) =>
    width + (/[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe6f\uff00-\uff60\uffe0-\uffe6]/u.test(char) ? 2 : 1), 0);
}

function padDisplayWidth(text: string, targetWidth: number): string {
  return text + " ".repeat(Math.max(0, targetWidth - displayWidth(text)));
}

/** Format recognized summary fields without serializing unrecognized response data. */
export function formatCodexUsage(summary: UsageSummary, now: number = Date.now()): string {
  // 套餐原值也用于预热资格判断；仅在显示时清理或截断。
  const planLabel = compactLabel(summary.planType);
  const lines = ["OpenAI 用量查询", `套餐：${planLabel ?? "未知"}`];
  const labelWidth = Math.max(0, ...summary.windows.map((window) => displayWidth(window.label)));
  const usedTexts = summary.windows.map((window) => window.usedPercent === undefined
    ? undefined : `已用 ${formatPercent(window.usedPercent)}`);
  const usedWidth = Math.max(0, ...usedTexts.filter((text): text is string => text !== undefined).map(displayWidth));
  for (const [index, window] of summary.windows.entries()) {
    const reset = formatReset(window, now);
    const used = usedTexts[index];
    let details = "暂无可用数据";
    if (used && reset) {
      details = `${used}；${" ".repeat(usedWidth - displayWidth(used))}${reset}`;
    } else if (used || reset) {
      details = used ?? reset!;
    }
    lines.push(`${padDisplayWidth(window.label, labelWidth)}：${details}`);
  }
  if (!planLabel && summary.windows.length === 0) {
    lines.push("接口返回成功，但暂未识别到套餐或用量窗口字段。内部接口格式可能已变化。");
  }
  return lines.join("\n");
}

/** Fetch usage for accountId with the supplied access token; credentials are sent only in request headers. */
export async function fetchCodexUsage(
  accessToken: string,
  accountId: string,
  fetchImpl: UsageFetch = fetch,
  caller?: AbortSignal,
): Promise<CodexUsageResponse> {
  const token = typeof accessToken === "string" ? accessToken.trim() : "";
  if (!token) throw new Error("缺少有效的 Codex access token。");
  const account = typeof accountId === "string" ? accountId.trim() : "";
  if (!account) throw new Error("缺少有效的 ChatGPT 账号 ID。");

  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
  caller?.throwIfAborted();
  let response: Response;
  try {
    response = await fetchImpl(USAGE_URL, {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
        "ChatGPT-Account-Id": account,
      },
      redirect: "error",
      signal,
    });
  } catch (error) {
    caller?.throwIfAborted();
    if (timeout.aborted || error instanceof Error && error.name === "TimeoutError") {
      throw new Error("查询 OpenAI 用量超时，请稍后重试。");
    }
    throw new Error("无法连接 OpenAI 用量接口，请检查网络后重试。");
  }

  if (signal.aborted) {
    void response.body?.cancel().catch(() => {});
    caller?.throwIfAborted();
    throw new Error("查询 OpenAI 用量超时，请稍后重试。");
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    if (response.status === 401) {
      // Pi 按凭据有效期续期；额度接口拒绝 token 不会触发 Pi 刷新。
      throw new Error("OpenAI 用量接口拒绝了登录凭据（401）。请在 Pi 中通过 /login 重新登录 openai-codex。");
    }
    if (response.status === 403) {
      throw new Error("当前账号无权查询此用量接口（403）。");
    }
    if (response.status === 429) {
      throw new Error("OpenAI 用量接口请求过于频繁（429），请稍后重试。");
    }
    throw new Error(`OpenAI 用量接口请求失败（HTTP ${response.status}）。`);
  }

  let data: unknown;
  try {
    data = JSON.parse(await readUsageBody(response, signal)) as unknown;
  } catch (error) {
    caller?.throwIfAborted();
    if (timeout.aborted) throw new Error("查询 OpenAI 用量超时，请稍后重试。");
    if (error instanceof UsageSizeError) throw new Error("OpenAI 用量响应超出大小限制。");
    throw new Error("OpenAI 用量接口返回了无效 JSON。");
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new Error("OpenAI 用量接口返回格式不是 JSON 对象。");
  }
  return data as CodexUsageResponse;
}

class UsageSizeError extends Error {}

async function readUsageBody(response: Response, signal: AbortSignal): Promise<string> {
  if (!response.body) return "";
  if (Number(response.headers.get("content-length")) > MAX_BODY_BYTES) {
    void response.body.cancel().catch(() => {});
    throw new UsageSizeError();
  }
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  let size = 0;
  const bytes = Buffer.allocUnsafe(MAX_BODY_BYTES);
  try {
    while (true) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) return new TextDecoder().decode(bytes.subarray(0, size));
      if (value.byteLength > MAX_BODY_BYTES - size) throw new UsageSizeError();
      bytes.set(value, size);
      size += value.byteLength;
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}
