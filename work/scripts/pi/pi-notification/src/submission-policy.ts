import { isDisabledByEnv } from "./config.ts";
import { LEVEL_RANK, type Logger, type NotificationConfig, type NotificationRequest, type ServiceSnapshot, type SubmitOptions } from "./types.ts";

const DEDUPE_LIMIT = 512;

/** 本地时间，左闭右开；跨午夜有效，起止相同表示全天。 */
function inQuietHours(quiet: NotificationConfig["quietHours"], at: number): boolean {
  if (!quiet.enabled) return false;
  const date = new Date(at);
  const minute = date.getHours() * 60 + date.getMinutes();
  const minutes = (value: string): number => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
  const start = minutes(quiet.start);
  const end = minutes(quiet.end);
  return start === end || (start < end ? minute >= start && minute < end : minute >= start || minute < end);
}

function pruneWindow(table: Map<string, number>, nowMs: number): void {
  if (table.size <= DEDUPE_LIMIT) return;
  for (const [key, until] of table) {
    if (until <= nowMs) table.delete(key);
  }
}

type Admission = { accepted: false; reason: string } | { accepted: true; commit(): void };

/** 只在成功入队后提交去重与频率窗口；拒绝和过滤都不能影响下一次受理。 */
export function createSubmissionPolicy(
  config: NotificationConfig, log: Logger, now: () => number, stats: ServiceSnapshot, isSilenced?: () => boolean,
) {
  const seen = new Set<string>();
  const coalesceUntil = new Map<string, number>();
  const cooldownUntil = new Map<string, number>();

  function blocked(): "silenced" | "disabled" | undefined {
    if (isSilenced?.() || isDisabledByEnv()) return "silenced";
    if (!config.enabled) return "disabled";
  }

  function admit(req: NotificationRequest, options?: SubmitOptions): Admission {
    const limit = blocked();
    if (limit) return { accepted: false, reason: limit };
    if (!options?.manualTest && LEVEL_RANK[req.level] < LEVEL_RANK[config.minLevel]) return { accepted: false, reason: "below_min_level" };
    if (!req.channels.length) return { accepted: false, reason: "no_channels" };
    if (options?.manualTest && !config.providers.some(provider => provider.enabled && req.channels.includes(provider.id))) {
      return { accepted: false, reason: "no_available_channels" };
    }
    const { kind, dedupeKey } = req;
    if (seen.has(dedupeKey)) {
      stats.deduped += 1;
      log.record({ event: "dedupe_drop", kind, dedupeKey });
      return { accepted: false, reason: "duplicate" };
    }
    const applyFilters = !options?.manualTest && !options?.bypassFilters;
    const nowMs = now();
    const run = `${req.meta.sessionId}:${req.meta.runId}`;
    const { cooldownMs } = config.coalesce;
    const windowMs = req.coalesceWindowMs ?? config.coalesce.windowMs;
    if (applyFilters) {
      if (inQuietHours(config.quietHours, nowMs) && !config.quietHours.exceptLevels.includes(req.level)) {
        log.record({ event: "quiet_hours_drop", kind, dedupeKey });
        return { accepted: false, reason: "filtered" };
      }
      // 前一条开启的窗口也拦截自身没有窗口的请求。
      const until = coalesceUntil.get(run);
      if (until !== undefined && nowMs < until) {
        stats.coalesced += 1;
        log.record({ event: "coalesce_drop", kind, dedupeKey });
        log.log("debug", `同一运行已在合并窗口内，合并掉: kind=${kind}`);
        return { accepted: false, reason: "filtered" };
      }
      const cooldown = cooldownUntil.get(kind);
      if (cooldownMs > 0 && cooldown !== undefined && nowMs < cooldown) {
        stats.cooled += 1;
        log.record({ event: "cooldown_drop", kind, dedupeKey, cooldownMs });
        log.log("debug", `同 kind 冷却中，已拦下: kind=${kind}`);
        return { accepted: false, reason: "filtered" };
      }
    }
    return {
      accepted: true,
      commit() {
        seen.add(dedupeKey);
        if (seen.size > DEDUPE_LIMIT) seen.delete(seen.keys().next().value!);
        if (!applyFilters) return;
        if (Number.isFinite(windowMs) && windowMs > 0) {
          coalesceUntil.set(run, nowMs + Math.floor(windowMs));
          pruneWindow(coalesceUntil, nowMs);
        }
        if (cooldownMs > 0) {
          cooldownUntil.set(kind, nowMs + cooldownMs);
          pruneWindow(cooldownUntil, nowMs);
        }
      },
    };
  }

  return { admit, blocked, isQuietHours: () => inQuietHours(config.quietHours, now()) };
}
