import { getPackageDir, ModelRegistry, ModelRuntime, VERSION, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { backgroundState, changeStartTime, startBackground, stopBackground, VERSION as pluginVersion } from "./controller.ts";
import { approvedIdentity, hostProfile, WarmupProfileError } from "./pi-runtime.ts";
import { localZone } from "./schedule.ts";
import { AUTO_RELOAD_CONFIRMED, load, type Result } from "./state.ts";

const sdk = { getPackageDir, ModelRegistry, ModelRuntime, VERSION };
const RELOAD_WARNING = "插件无法检测你后来打开自动充值。请保持自动充值关闭；如果要打开，请先停止自动预热。这不是零费用保证。";
const date = (time: number) => new Date(time).toLocaleString("zh-CN", { hour12: false });
const outcome = { confirmed: "已确认窗口启动", active: "无需预热", skipped: "已跳过", failed: "执行失败", unconfirmed: "结果未确认" };

function describe(result: Result) {
  return `${date(result.at)} · ${outcome[result.outcome]}：${result.reason}`;
}

function processLabel(state: ReturnType<typeof backgroundState>) {
  const { config, running, starting, stale, status, launch } = state;
  if (!config.enabled) return running ? "正在停止" : "已停止";
  if (running) {
    if (stale) return "心跳未更新（进程仍持有运行锁）";
    if (status?.version && status.version !== pluginVersion) return `旧版 ${status.version} 仍在运行；关闭后可重新开启`;
    if (!status) return starting ? "正在启动" : "进程持锁，状态未知";
    return ({ checking: "正在检查额度", waiting: "运行中", sending: "正在提交", verifying: "正在验证", stopping: "正在停止",
      paused: "已暂停", stopped: "正在停止", failed: "正在清理" })[status.phase];
  }
  if (starting) return "正在启动";
  if (status?.phase === "paused") return "已暂停，需重新确认";
  if (status?.phase === "failed" || !status && launch) return "启动失败或提前退出";
  return "未运行，可手动恢复";
}

export async function manageWarmup(ctx: ExtensionCommandContext, closed: () => boolean): Promise<void> {
  try {
    const profile = await hostProfile(sdk, ctx.modelRegistry);
    if (closed()) return;
    while (!closed()) {
      const state = backgroundState(profile.dir);
      const { config } = state;
      const generate = "启用自动预热 / 重新确认账号";
      const observe = "启用只读检查";
      const stop = "停止后台";
      const time = `开始时间    ${config.schedule.start}`;
      const mode = config.permission === AUTO_RELOAD_CONFIRMED ? "自动预热（用户确认自动充值关闭）" : "只读检查";
      const lines = [
        "额度预热",
        `后台进程：${processLabel(state)}`,
        `授权模式：${config.enabled ? mode : "关闭"}；每日至多一次（不连续补发）`,
        ...(config.enabled && config.permission === AUTO_RELOAD_CONFIRMED ? [RELOAD_WARNING] : []),
        `时区：${config.schedule.zone}${config.schedule.zone !== localZone() ? `（当前系统：${localZone()}）` : ""}`,
        ...(config.enabled && state.running && state.status?.next && !state.stale ? [`下次检查：${date(state.status.next)}（不代表会发送请求）`] : []),
        ...(state.status?.reason ? [state.status.reason] : []),
        ...(state.observedAt !== undefined ? [`最近额度观测：${date(state.observedAt)}`] : []),
        `最近执行：${state.latest ? describe(state.latest) : "暂无"}`,
      ];
      const selected = await ctx.ui.select(lines.join("\n"), [
        ...(config.enabled ? [stop] : []),
        ...(!state.running && !state.starting ? [generate, observe] : []),
        time, "查看执行记录", "刷新后台状态", "退出管理",
      ]);
      if (closed() || !selected || selected === "退出管理") return;
      if (selected === stop) {
        stopBackground(profile.dir);
      } else if (selected === generate || selected === observe) {
        let identity;
        try { identity = await approvedIdentity(profile, sdk, ctx.modelRegistry); } catch {
          if (!closed()) ctx.ui.notify("无法确认独立后台可使用当前 Pi 原生订阅账号。请检查 /login、模型配置及认证覆盖。", "error");
          continue;
        }
        if (closed()) return;
        const sending = selected === generate;
        const approved = await ctx.ui.confirm(sending ? "确认自动充值已关闭并授权预热" : "授权只读检查", sending
          ? `仅授权当前 Pi Profile 的当前 Plus 账号。后台仅在 Credits 为零、周额度充足且主五小时窗口未启动时，发送一次 GPT-6 Luna 请求并消耗订阅额度，每日最多一次。${RELOAD_WARNING}请只在一台设备上开启。`
          : "后台会查询当前 Pi Profile 的额度，不会发送模型请求。");
        if (closed() || !approved) continue;
        const started = await startBackground(profile, identity, config.revision, { permission: sending ? AUTO_RELOAD_CONFIRMED : "observe" });
        if (closed()) return;
        if (started === "failed") ctx.ui.notify("后台未能就绪，请查看实际状态。", "error");
      } else if (selected === time) {
        const value = await ctx.ui.input("每日预热时间（本地时间，HH:MM）", config.schedule.start);
        if (closed()) return;
        if (value !== undefined && value.trim()) {
          if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value.trim())) {
            ctx.ui.notify("请输入有效的 24 小时时间（HH:MM）。", "warning");
          } else {
            changeStartTime(profile.dir, value.trim());
          }
        }
      } else if (selected === "查看执行记录") {
        const records = load(profile.dir, "history")?.executions.slice(-8).reverse() ?? [];
        const messages = records.map((entry) => {
          const result = entry.result;
          if (!result) return `${date(entry.submittedAt!)} · 请求可能已发送，尚未完成核查`;
          const tokens = result.tokens;
          if (!result.model) return describe(result);
          const counts = [tokens?.input, tokens?.output, tokens?.cacheRead, tokens?.cacheWrite, tokens?.reasoning];
          const http = result.httpStatus ? `，HTTP ${result.httpStatus}` : "";
          return `${describe(result)}；${result.model}，${result.durationMs ?? "未知"} ms${http}，终止：${result.stop ?? "未知"}，Token（输入/输出/缓存读/写/推理）：${counts.map((v) => v ?? "未知").join("/")}`;
        });
        await ctx.ui.select(messages.length ? messages.join("\n") : "暂无计划执行记录", ["返回"]);
      }
    }
  } catch (error) {
    if (!closed()) ctx.ui.notify(error instanceof WarmupProfileError ? error.message :
      "无法读取或更新预热状态。请检查本地预热文件，或等其他会话完成操作后重试。", "error");
  }
}
