import { AUTO_RELOAD_CONFIRMED, type Config, type Execution, type History, type Result } from "./state.ts";
import type { Opportunity } from "./schedule.ts";
import { BOUNDARY_BUFFER, classify, confirmsAnchor, FIVE_HOURS, subscriptionAllows, type Observation } from "./windows.ts";

export type RequestResult = Pick<Result, "model" | "stop" | "durationMs" | "tokens" | "httpStatus"> & {
  blocked?: boolean;
};

interface Check {
  config: Config;
  opportunity?: Opportunity;
  history: History;
  now(): number;
  sample(): Promise<Observation>;
  wait(ms: number): Promise<void>;
  authorized(): boolean;
  // 调用方在最终传输处持有配置锁；将检查、同步落盘和启动传输放在同一临界区。
  save(history: History): void;
  request(commit: (credentialsCurrent: () => boolean) => boolean): Promise<RequestResult | undefined>;
}

export class AccountChanged extends Error {}

export function alreadyChecked(history: History, opportunity: Opportunity, mode: Config["schedule"]["mode"]): boolean {
  return history.executions.some((record) => record.day > opportunity.day ||
    (record.day === opportunity.day && (mode === "daily" || record.key === opportunity.key)));
}

function unresolved(record: Execution): boolean {
  return record.submittedAt !== undefined && !record.reconciled && (!record.result || record.result.outcome === "unconfirmed");
}

function update(history: History, record: Execution): History {
  return {
    ...history,
    latest: record.result ?? history.latest,
    executions: [...history.executions.filter((e) => e.day !== record.day || e.key !== record.key), record]
      .filter((e, index, all) => index >= all.length - 30 || unresolved(e)),
  };
}

export async function checkWindow(check: Check): Promise<void> {
  const { config, opportunity, now } = check;
  if (!config.enabled) return;
  let { history } = check;
  const inTime = (at = now()) => opportunity !== undefined && at >= opportunity.from && at < opportunity.until;
  const persist = (next: History) => {
    check.save(next);
    history = next;
  };
  const pending = history.executions.find(unresolved);
  const activeOpportunity = opportunity && inTime() && !alreadyChecked(history, opportunity, config.schedule.mode) ? opportunity : undefined;
  async function observe(continueAfterStop = false): Promise<Observation[]> {
    const samples: Observation[] = [];
    for (let i = 0; i < 3; i++) {
      if (!continueAfterStop && !check.authorized()) break;
      const observation = await check.sample();
      if (observation.account !== config.account) throw new AccountChanged();
      samples.push(observation);
      if (i === 2 || observation.quota?.limit === "blocked" || observation.quota?.fiveHour === "absent") break;
      await check.wait(10_000);
    }
    return samples;
  }
  const remember = (samples: Observation[]) => {
    const state = classify(samples);
    const account = config.account!;
    if (samples.length) {
      const summaries = samples.map(({ at, receivedAt, quota }) => {
        const w = quota?.fiveHour;
        if (typeof w !== "object") return { at, receivedAt };
        return { at, receivedAt, id: w.id, resetAt: w.resetPrecisionMs === undefined ? undefined : w.resetAtMs,
          resetAfter: w.resetAfterSeconds, precisionMs: w.resetPrecisionMs, used: w.usedPercent };
      });
      persist({ ...history, observation: { account, samples: summaries },
        anchor: state.state === "ANCHORED" ? { account, evidence: state.evidence } : history.anchor });
    }
    return state;
  };
  const saveResult = (record: Execution | undefined, outcome: Result["outcome"], reason: string, details?: RequestResult) => {
    const result: Result = { outcome, reason, at: now(), model: details?.model, stop: details?.stop,
      httpStatus: details?.httpStatus, durationMs: details?.durationMs, tokens: details?.tokens };
    persist(record ? update(history, { ...record, result }) : { ...history, latest: result });
  };
  const record = activeOpportunity && { day: activeOpportunity.day, key: activeOpportunity.key, account: config.account! };
  let samples: Observation[];
  try {
    samples = await observe();
  } catch (error) {
    if (error instanceof AccountChanged) throw error;
    saveResult(record, "skipped", "无法读取完整额度，请检查 Pi 登录和网络");
    return;
  }
  const previous = history.anchor;
  const state = remember(samples);
  if (pending) {
    if (pending.account !== config.account) {
      if (record) saveResult(record, "skipped", "上一授权账号仍有未确认请求，不能重复提交");
      return;
    }
    if (confirmsAnchor(state, pending.before!, pending.submittedAt!)) {
      saveResult(pending, "confirmed", "只读核查确认窗口已启动，无法归因于本次请求", pending.result);
    } else if (state.state === "ANCHORED" && state.evidence.id === pending.before!.id &&
        state.evidence.resetAt > pending.submittedAt! + 2 * FIVE_HOURS + BOUNDARY_BUFFER) {
      // 已见到晚于原可能窗口的新窗口；不再阻塞未来机会，原机会仍不会重发。
      saveResult({ ...pending, reconciled: true }, "unconfirmed", "原结果未确认；已观测到之后的活动窗口", pending.result);
    } else if (!pending.result) {
      saveResult(pending, "unconfirmed", "上次请求可能已发送；只读核查未能确认窗口启动");
    }
    if (record) saveResult(record, "skipped", "优先只读核查先前可能已提交的请求");
    return;
  }
  if (!record) return;
  if (state.state === "ANCHORED") return saveResult(record, "active", "已有活动窗口，无需预热");
  if (state.state !== "UNANCHORED") return saveResult(record, "skipped", state.reason);
  if (config.permission !== AUTO_RELOAD_CONFIRMED) return saveResult(record, "skipped", "本次授权仅允许只读检查");
  if (state.evidence.id !== "rate_limit.primary_window" || !samples.every((sample) => sample.planType === "plus")) {
    return saveResult(record, "skipped", "未确认 Plus 套餐的主五小时额度槽位");
  }
  if (!samples.every((sample) => sample.quota?.creditsZero === true)) {
    return saveResult(record, "skipped", "Credits 非零或无法确认余额为零");
  }
  if (!samples.every((sample) => subscriptionAllows(sample, now()))) {
    return saveResult(record, "skipped", "周额度不足、已过期或服务端未明确允许订阅请求");
  }
  if (!previous || previous.account !== config.account || previous.evidence.id !== state.evidence.id ||
      previous.evidence.resetAt + BOUNDARY_BUFFER > samples[0].at) {
    return saveResult(record, "skipped", "没有已确认并经过缓冲期的旧窗口边界");
  }
  if (!inTime() || !check.authorized()) return saveResult(record, "skipped", "调度授权已变更或超过允许时间");

  let submitted: Execution | undefined;
  let preventedAfterWrite = false;
  let writeError: unknown;
  let response: RequestResult | undefined;
  const eligibleAt = (at: number) => inTime(at) && at - state.evidence.observedAt <= 15_000 &&
    at >= samples.at(-1)!.receivedAt && samples.every(sample => subscriptionAllows(sample, at));
  try {
    response = await check.request((credentialsCurrent) => {
      if (submitted || !check.authorized()) return false;
      const submittedAt = now();
      if (!eligibleAt(submittedAt)) return false;
      const intent = { ...record, before: state.evidence, submittedAt };
      try { persist(update(history, intent)); } catch (error) { writeError = error; throw error; }
      submitted = intent;
      // 落盘期间凭据可能变更，时窗或额度证据也可能过期。临界区内复核后立即发送。
      preventedAfterWrite = true;
      if (!check.authorized() || !credentialsCurrent() || !eligibleAt(now())) return false;
      preventedAfterWrite = false;
      return true;
    });
  } catch (error) {
    if (error instanceof AccountChanged) throw error;
    // 传输异常无法证明服务端未收到；已落盘的提交记录继续走只读核查。
  }
  if (writeError) throw writeError;
  if (preventedAfterWrite) return saveResult(submitted, "skipped", "意图已记录，但发送前授权、凭据、时窗或额度证据无法确认；未发送", response);
  if (!submitted) return saveResult(record, "skipped", response?.blocked ? "实际发送前的授权或认证检查未通过" : "低成本模型不可用或未提交请求", response);
  let afterSamples: Observation[];
  try {
    afterSamples = await observe(true);
  } catch (error) {
    saveResult(submitted, "unconfirmed", "请求可能已发送，无法读取同账号的验证额度", response);
    if (error instanceof AccountChanged) throw error;
    return;
  }
  const after = remember(afterSamples);
  if (confirmsAnchor(after, state.evidence, submitted.submittedAt!)) {
    saveResult(submitted, "confirmed", "窗口已启动，无法排除其他客户端同时使用", response);
  } else if (response?.httpStatus && [400, 401, 403, 404, 429].includes(response.httpStatus)) {
    saveResult(submitted, "failed", `服务端拒绝模型请求（HTTP ${response.httpStatus}）`, response);
  } else {
    saveResult(submitted, "unconfirmed", "请求已提交或可能已发送，窗口启动未确认", response);
  }
}
