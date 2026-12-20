import { isAbsolute } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { VERSION } from "./controller.ts";
import { observeUsage, UsageAuthUnavailable } from "../extensions/usage-service.ts";
import { fileAuthPath, loadWorkerRuntime, runtimeAuth, sameModels, stateDir } from "./pi-runtime.ts";
import { AccountChanged, alreadyChecked, checkWindow } from "./policy.ts";
import { requestWarmup } from "./requester.ts";
import { CONTINUOUS_AVAILABLE, localZone, plan, READ_INTERVAL } from "./schedule.ts";
import { AUTO_RELOAD_CONFIRMED, configPoller, ensureState, HistoryStateError, load, readConfig, save, trackHistory, tryLock, type Config, type Status } from "./state.ts";

const POLL = 1000;

async function main(authPath: string, sdkEntry: string, sdkVersion: string, id: string) {
  const dir = stateDir(authPath);
  ensureState(dir);
  const unlock = tryLock(dir, "worker");
  if (!unlock) return;
  let runtime: Awaited<ReturnType<typeof loadWorkerRuntime>> | undefined;
  let stage: Pick<Status, "phase" | "next" | "reason"> = { phase: "checking" };
  let stopping = false;
  let currentId = false;
  const onStop = () => { stopping = true; };
  const publish = (next = stage) => {
    stage = next;
    try {
      save(dir, "status", { ...stage, id, version: VERSION, pid: process.pid, updatedAt: Date.now() });
    } catch {
      // 心跳仅供展示，写入失败时仍按授权运行并响应撤权。
    }
  };
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  process.on("SIGTERM", onStop);
  process.on("SIGINT", onStop);
  try {
    const launch = load(dir, "launch");
    let config = readConfig(dir);
    if (!launch || launch.id !== id || launch.version !== VERSION || launch.revision !== config.revision || !config.enabled) return;
    currentId = true;
    const journal = trackHistory(dir);
    runtime = await loadWorkerRuntime(authPath, sdkEntry, sdkVersion);
    const workerRuntime = runtime;
    const initialAccount = config.account;
    const sampleAuth = async () => {
      journal.assertCurrent();
      if (fileAuthPath(authPath) !== authPath) throw new AccountChanged();
      const auth = await runtimeAuth(workerRuntime).catch((error: unknown) => {
        if (error instanceof UsageAuthUnavailable) throw new AccountChanged();
        throw error;
      });
      journal.assertCurrent();
      if (auth.account !== initialAccount) throw new AccountChanged();
      return auth;
    };
    await sampleAuth();
    // 启动就绪只确认 SDK、存储及账号；初次基线观测与启动诊断分开。
    let nextRead = Date.now() + 60_000;
    let greatestTime = Date.now();
    let pauseReason: string | undefined;
    publish({ phase: "waiting", next: nextRead });
    heartbeat = setInterval(publish, 15_000);

    const compatible = (value: Config) => value.account === initialAccount && value.schedule.zone === localZone() &&
      (value.schedule.mode !== "continuous" || CONTINUOUS_AVAILABLE);
    const pollConfig = configPoller(dir);
    while (!stopping) {
      journal.assertCurrent();
      const latest = pollConfig();
      if (!latest.enabled) break;
      if (!compatible(latest)) {
        pauseReason = "账号、时区或模型设置已变更，请重新确认授权";
        break;
      }
      if (config.revision !== latest.revision) {
        config = latest;
        nextRead = Date.now() + 60_000;
      }
      const now = Date.now();
      if (now < greatestTime - 2000) {
        // 时钟回拨不补发；等到先前已见时间后再根据最新设置计算。
        if (stage.next !== greatestTime) publish({ phase: "waiting", next: greatestTime, reason: "系统时间回拨，暂缓检查" });
        await sleep(POLL);
        continue;
      }
      greatestTime = Math.max(now, greatestTime);
      const history = journal.value;
      const { anchor } = history;
      // 每日预热只判断已授权账号的主五小时窗口。
      const boundary = anchor && anchor.account === config.account &&
        (config.schedule.mode === "continuous" || anchor.evidence.id === "rate_limit.primary_window")
        ? anchor.evidence.resetAt : undefined;
      const { opportunity, next } = plan(config.schedule, now, config.notBefore, boundary);
      const due = opportunity && !alreadyChecked(history, opportunity, config.schedule.mode) ? opportunity : undefined;
      if (!due && now < nextRead) {
        const until = Math.min(next ?? Infinity, nextRead);
        if (stage.phase !== "waiting" || stage.next !== until) publish({ phase: "waiting", next: until });
        await sleep(Math.min(POLL, Math.max(1, until - now)));
        continue;
      }
      if (!sameModels(config.models)) {
        pauseReason = "模型设置已变更，请重新确认授权";
        break;
      }
      publish({ phase: "checking" });
      const revisionCurrent = () => {
        journal.assertCurrent();
        const live = readConfig(dir);
        return !stopping && live.enabled && live.revision === config.revision && live.permission === config.permission &&
          live.account === initialAccount;
      };
      const canSend = () => config.permission === AUTO_RELOAD_CONFIRMED && revisionCurrent() && compatible(config) &&
        sameModels(config.models) && fileAuthPath(authPath) === authPath && due !== undefined &&
        plan(config.schedule, Date.now(), config.notBefore, boundary).opportunity?.key === due.key;
      await checkWindow({
        config, opportunity: due, history, now: Date.now,
        sample: async () => {
          const auth = await sampleAuth();
          if (stage.phase !== "verifying" && !revisionCurrent()) throw new Error("授权已变更");
          return observeUsage(auth);
        },
        wait: async (ms) => {
          const deadline = performance.now() + ms;
          while (performance.now() < deadline) {
            if (stage.phase === "verifying") journal.assertCurrent();
            else if (!revisionCurrent()) break;
            await sleep(Math.max(1, Math.min(POLL, deadline - performance.now())));
          }
        },
        authorized: () => stage.phase === "checking" ? revisionCurrent() : canSend(),
        save: journal.save,
        request: async (commit) => {
          publish({ phase: "sending" });
          try {
            return await requestWarmup({ runtime: workerRuntime, authPath, account: initialAccount!,
              commitAndSend(send, credentialsCurrent) {
                const release = tryLock(dir, "control");
                if (!release) throw new Error("授权正在更新");
                try {
                  if (!commit(credentialsCurrent)) throw new Error("发送前检查未通过");
                  // Pi 认证复核也会读盘；启动传输前最后确认发送意图仍在。
                  journal.assertCurrent();
                  return send();
                } finally { release(); }
              },
            });
          } finally { publish({ phase: "verifying" }); }
        },
      });
      nextRead = Date.now() + READ_INTERVAL;
    }
    publish(pauseReason ? { phase: "paused", reason: pauseReason } : { phase: "stopping" });
  } catch (error) {
    if (currentId) publish(error instanceof AccountChanged
      ? { phase: "paused", reason: "当前 Pi 账号已变更，请重新确认授权" }
      : { phase: "failed", reason: error instanceof HistoryStateError ? error.message : "后台初始化或读写失败，请检查 Pi 登录和本地预热文件" });
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    try {
      await runtime?.settleCredentialWrites();
      if (currentId && stage.phase === "stopping") publish({ phase: "stopped" });
    } finally {
      process.off("SIGTERM", onStop);
      process.off("SIGINT", onStop);
      unlock();
    }
  }
}

const [authPath, sdkEntry, sdkVersion, id] = process.argv.slice(2);
if (!authPath || !isAbsolute(authPath) || !sdkEntry || !sdkVersion || !id) process.exitCode = 1;
else await main(authPath, sdkEntry, sdkVersion, id).catch(() => { process.exitCode = 1; });
