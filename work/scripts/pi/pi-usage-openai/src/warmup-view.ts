import type { backgroundState } from "./controller.ts";
import { localZone } from "./schedule.ts";
import { AUTO_RELOAD_CONFIRMED, type Execution } from "./state.ts";

export type WarmupState = ReturnType<typeof backgroundState>;
type Tone = "accent" | "muted" | "success" | "warning" | "error";
export type Line = string | { text: string; tone: Tone };
export interface Menu<Id extends string> {
  title: string;
  lines: Line[];
  items: { value: Id; label: string }[];
  cancel: "退出" | "返回";
}

const outcome = {
  confirmed: "窗口已启动", active: "无需预热", skipped: "本次未预热", failed: "请求失败", unconfirmed: "结果待确认",
};
const shortTime = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const fullTime = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "medium", hourCycle: "h23" });
const back = { value: "back", label: "返回" } as const;

function summary(state: WarmupState, version: string): { text: string; tone: Tone; note?: string } {
  const { config, running, starting, stale, status, launch } = state;
  if (!config.enabled) return { text: "已关闭", tone: "muted" };
  if (starting) return { text: "自动预热正在开启", tone: "accent" };
  if (running) {
    if (stale || !status) return { text: "暂时无法确认运行状态", tone: "warning", note: "可先关闭，再重新开启。" };
    if (status.version !== version) return { text: "旧版仍在运行", tone: "warning", note: "关闭后再开启，即可使用新版。" };
  }
  if (status?.phase === "paused") return { text: "已暂停", tone: "warning", note: status.reason };
  if (status?.phase === "failed" || (!running && !status && launch)) {
    return { text: "未能运行", tone: "error", note: status?.reason ?? "请重试开启，或检查 Pi 登录。" };
  }
  if (!running) return { text: "未运行", tone: "warning", note: "重启设备后不会自动恢复，可在这里重新开启。" };
  switch (status?.phase) {
    case "waiting":
      return status.reason ? { text: "暂缓检查", tone: "warning", note: status.reason } :
        { text: "自动预热已开启", tone: "success" };
    case "checking": return { text: "自动预热 · 正在检查额度", tone: "accent" };
    case "sending": return { text: "正在发送预热请求", tone: "accent" };
    case "verifying": return { text: "正在核查窗口是否启动", tone: "accent" };
    case "stopping":
    case "stopped": return { text: "正在关闭", tone: "accent" };
    default: return { text: "暂时无法确认运行状态", tone: "warning" };
  }
}

export function homeMenu(state: WarmupState, version: string, live = true): Menu<"enable" | "stop" | "time" | "history" | "refresh"> {
  const { config } = state;
  const title = "OpenAI 额度预热";
  if (state.historyError) {
    const stop = config.permission === AUTO_RELOAD_CONFIRMED ? "关闭自动预热" : "关闭旧版后台检查";
    return {
      title, cancel: "退出", lines: [{ text: state.historyError, tone: "error" }],
      items: config.enabled ? [{ value: "stop", label: stop }] : live ? [] : [{ value: "refresh", label: "刷新状态" }],
    };
  }
  if (!config.enabled && (state.running || state.starting)) {
    return {
      title, cancel: "退出",
      lines: [{ text: "正在关闭…", tone: "accent" }],
      items: live ? [] : [{ value: "refresh", label: "刷新状态" }],
    };
  }

  if (config.enabled && config.permission !== AUTO_RELOAD_CONFIRMED) {
    return {
      title, cancel: "退出",
      lines: ["自动预热未开启", "请先关闭旧版后台额度检查。"],
      items: [{ value: "stop", label: "关闭旧版后台检查" }],
    };
  }

  const { text, tone, note } = summary(state, version);
  const zoneChanged = config.schedule.zone !== localZone();
  const daily = `每天 ${config.schedule.start}`;
  const inlinePlan = tone === "success" && !zoneChanged;
  const canStart = !state.running && !state.starting;
  return {
    title, cancel: "退出",
    lines: [
      { text: inlinePlan ? `${text} · ${daily}` : text, tone },
      ...(!inlinePlan ? [`预热计划：${daily}${zoneChanged ? "（原时区）" : ""}`] : []),
      ...(state.latest ? [`最近结果  ${outcome[state.latest.outcome]}`] : []),
      ...(state.historyWarning ? [{ text: state.historyWarning, tone: "warning" as const }] : []),
      ...(zoneChanged && config.enabled ? [{ text: "系统时区已变更，请按当前时区重新设置。", tone: "warning" as const }] : []),
      ...(note ? [{ text: note, tone: "muted" as const }] : []),
      ...(config.enabled ? [{ text: "Codex 还有 Credits 时，会跳过预热。", tone: "muted" as const }] : []),
    ],
    items: [
      ...(canStart ? [{ value: "enable" as const, label: config.enabled ? "重新开启自动预热" : "开启自动预热" }] : []),
      { value: "time", label: "修改计划时间" },
      { value: "history", label: "查看检查记录" },
      ...(config.enabled ? [{ value: "stop" as const, label: "关闭自动预热" }] : []),
    ],
  };
}

export function consentMenu(): Menu<"back" | "approve"> {
  return {
    title: "开启自动预热", cancel: "返回",
    lines: [
      "退出 Pi 后仍会运行。",
      "按每日计划检查额度，满足条件时最多尝试一次预热请求。",
      { text: "费用风险：插件无法检测或关闭 Codex 自动充值。若已开启，预热请求可能触发充值并产生额外费用。", tone: "warning" },
      "建议关闭 Codex 自动充值，Credits 余额非零时会跳过预热。",
    ],
    items: [{ value: "back", label: "暂不开启" }, { value: "approve", label: "我已了解费用风险，继续开启" }],
  };
}

function recordLabel(entry: Execution): string {
  return entry.result ? outcome[entry.result.outcome] : "请求可能已发送，结果待核查";
}

export function historyMenu(records: Execution[], issue?: Line): Menu<"back" | `${number}`> {
  if (issue) return { title: "检查记录", cancel: "返回", lines: [issue], items: [back] };
  return {
    title: "检查记录", cancel: "返回",
    lines: records.length ? ["选择一条记录查看原因。"] : ["还没有计划检查记录。"],
    items: [...records.map((entry, i) => {
      const at = shortTime.format(entry.result?.at ?? entry.submittedAt!);
      const label = entry.result ? outcome[entry.result.outcome] : "请求待核查";
      return { value: `${i}` as const, label: `${i + 1}. ${at}  ${label}` };
    }), back],
  };
}

export function recordMenu(entry: Execution): Menu<"back"> {
  const result = entry.result;
  const lines: Line[] = [{ text: fullTime.format(result?.at ?? entry.submittedAt!), tone: "muted" }];
  if (result) lines.push(result.reason);
  if (result?.model) {
    const { tokens, httpStatus, stop, durationMs } = result;
    lines.push("", { text: "请求详情", tone: "muted" },
      `模型：${result.model}${durationMs !== undefined ? ` · ${durationMs} ms` : ""}${httpStatus !== undefined ? ` · HTTP ${httpStatus}` : ""}`);
    if (stop) lines.push(`终止原因：${stop}`);
    if (tokens) {
      lines.push(`Token：输入 ${tokens.input ?? "–"} · 输出 ${tokens.output ?? "–"} · 推理 ${tokens.reasoning ?? "–"}`,
        `缓存：读取 ${tokens.cacheRead ?? "–"} · 写入 ${tokens.cacheWrite ?? "–"}`);
    }
  }
  return { title: recordLabel(entry), lines, items: [back], cancel: "返回" };
}
