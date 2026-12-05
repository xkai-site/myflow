import type { QuotaWindow, SubscriptionQuota } from "../extensions/codex-usage.ts";

export const BOUNDARY_BUFFER = 60_000;
export const FIVE_HOURS = 18_000_000;
const MAX_ROUND_TRIP_MS = 10_000;
const CLOCK_CHANGE_TOLERANCE_MS = 1500;
const RESET_TIME_TOLERANCE_MS = 3000;
const NEAR_FULL_TOLERANCE_MS = 5000;

export interface Observation {
  account: string;
  at: number;
  receivedAt: number;
  monotonic: number;
  elapsed: number;
  planType?: string;
  quota?: SubscriptionQuota;
}

export interface WindowEvidence {
  id: QuotaWindow["id"];
  observedAt: number;
  resetAt: number;
  precisionMs: number;
  used: number;
}

export type Classification =
  | { state: "ANCHORED"; evidence: WindowEvidence }
  | { state: "UNANCHORED"; evidence: WindowEvidence }
  | { state: "EXHAUSTED" | "ABSENT" | "UNKNOWN"; reason: string };

function validTiming(sample: Observation): boolean {
  const wallElapsed = sample.receivedAt - sample.at;
  return Number.isFinite(sample.monotonic) && Number.isFinite(sample.at) && Number.isFinite(sample.receivedAt) &&
    wallElapsed >= 0 && sample.elapsed >= 0 && sample.elapsed <= MAX_ROUND_TRIP_MS &&
    Math.abs(wallElapsed - sample.elapsed) <= CLOCK_CHANGE_TOLERANCE_MS;
}

function consistentCountdown(sample: Observation, resetAt: number, afterSeconds?: number): boolean {
  if (afterSeconds === undefined) return true;
  // 倒计时由服务端在往返区间内生成，不一定对应本地请求发出时刻。
  const reportedAt = resetAt - afterSeconds * 1000;
  return reportedAt >= sample.at - RESET_TIME_TOLERANCE_MS && reportedAt <= sample.receivedAt + RESET_TIME_TOLERANCE_MS;
}

export function subscriptionAllows(observation: Observation, now = observation.receivedAt): boolean {
  const quota = observation.quota;
  const week = quota?.week;
  return validTiming(observation) && quota?.limit === "allowed" && typeof week === "object" && !week.conflicting
    && week.usedPercent !== undefined && week.usedPercent < 99 && week.resetPrecisionMs !== undefined
    && week.resetAtMs !== undefined && week.resetAtMs > now
    && consistentCountdown(observation, week.resetAtMs, week.resetAfterSeconds);
}

export function classify(samples: Observation[]): Classification {
  if (!samples.length || samples.some((sample) => sample.account !== samples[0].account)) {
    return { state: "UNKNOWN", reason: "账号或观测发生变化" };
  }
  const windows = samples.map((sample) => sample.quota?.fiveHour);
  if (samples.some((sample) => sample.quota?.limit === "blocked") ||
      windows.some((window) => typeof window === "object" && window.usedPercent === 100 && !window.conflicting)) {
    return { state: "EXHAUSTED", reason: "服务端已限制请求或五小时额度已用完" };
  }
  if (windows.every((window) => window === "absent")) return { state: "ABSENT", reason: "没有主订阅五小时窗口" };
  if (samples.length < 3 || !windows.every((window) => typeof window === "object")) {
    return { state: "UNKNOWN", reason: "主订阅窗口证据不足" };
  }
  const first = windows[0];
  const resets: number[] = [];
  const remaining: number[] = [];
  let followsClock = true;
  let nearlyFull = true;
  for (const [i, sample] of samples.entries()) {
    const window = windows[i];
    const { resetAtMs: reset, resetPrecisionMs: precision, resetAfterSeconds: after, usedPercent: used } = window;
    if (window.id !== first.id || precision !== first.resetPrecisionMs || window.conflicting ||
        reset === undefined || precision === undefined || used === undefined || !validTiming(sample) ||
        reset <= sample.receivedAt + precision || reset - sample.receivedAt > FIVE_HOURS + NEAR_FULL_TOLERANCE_MS ||
        !consistentCountdown(sample, reset, after)) {
      return { state: "UNKNOWN", reason: "重置时间、窗口来源或用量不完整或相互矛盾" };
    }
    if (i > 0) {
      const previous = samples[i - 1];
      const dt = sample.at - previous.at;
      const delta = reset - resets[i - 1];
      if (dt < 5000 || dt > 30_000 || previous.receivedAt > sample.at ||
          Math.abs(dt - (sample.monotonic - previous.monotonic)) > CLOCK_CHANGE_TOLERANCE_MS ||
          resets[i - 1] <= sample.receivedAt + precision || used < windows[i - 1].usedPercent!) {
        return { state: "UNKNOWN", reason: "观测时间异常或跨过额度重置边界" };
      }
      const tolerance = Math.max(RESET_TIME_TOLERANCE_MS, 0.25 * dt);
      followsClock &&= delta > 2000 && delta >= sample.at - previous.receivedAt - tolerance &&
        delta <= sample.receivedAt - previous.at + tolerance;
    }
    resets.push(reset);
    if (after === undefined) {
      // 无倒计时可佐证时，长延迟不能支持自动执行；短延迟仍须整个区间接近完整时长。
      nearlyFull &&= sample.elapsed <= RESET_TIME_TOLERANCE_MS &&
        reset - sample.at <= FIVE_HOURS + NEAR_FULL_TOLERANCE_MS && reset - sample.receivedAt >= FIVE_HOURS - NEAR_FULL_TOLERANCE_MS;
    }
    remaining.push(after === undefined ? reset - sample.at : after * 1000);
  }
  const last = samples.at(-1)!;
  const window = windows.at(-1)!;
  if (last.at - samples[0].at < 15_000) return { state: "UNKNOWN", reason: "观测跨度不足" };
  const evidence: WindowEvidence = {
    id: window.id, observedAt: last.at, resetAt: window.resetAtMs!, precisionMs: window.resetPrecisionMs!, used: window.usedPercent!,
  };
  if (Math.max(...resets) - Math.min(...resets) <= 2000) {
    // 以最晚的绝对重置时间为边界，避免在计时抖动下提前检查。
    return { state: "ANCHORED", evidence: { ...evidence, resetAt: Math.max(...resets) } };
  }
  if (followsClock && nearlyFull && windows.every((entry) => entry.usedPercent === 0) &&
      remaining.every((ms) => Math.abs(ms - FIVE_HOURS) <= NEAR_FULL_TOLERANCE_MS) &&
      Math.max(...remaining) - Math.min(...remaining) <= NEAR_FULL_TOLERANCE_MS) {
    return { state: "UNANCHORED", evidence };
  }
  return { state: "UNKNOWN", reason: "绝对重置时间既不固定，也未可靠随时间移动" };
}

export function confirmsAnchor(result: Classification, before: WindowEvidence, submittedAt: number): boolean {
  return result.state === "ANCHORED" && result.evidence.id === before.id &&
    Math.abs(result.evidence.resetAt - FIVE_HOURS - submittedAt) <= 60_000;
}
