import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ensureState, HistoryStateError, load, observeHistory, readConfig, save, tryLock, type Config, type Launch } from "./state.ts";
import { firstCheck, localZone, validTime } from "./schedule.ts";
import type { Profile } from "./pi-runtime.ts";

export class WarmupConfigChanged extends Error {}

export const VERSION: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const START_WINDOW = 45_000;
const WORKER = fileURLToPath(new URL("./worker.ts", import.meta.url));

function stateLock(dir: string) {
  ensureState(dir);
  const release = tryLock(dir, "control");
  if (!release) throw new Error("另一个进程正在修改预热配置，请重试。");
  return release;
}

function readHeartbeat(dir: string) {
  // 展示心跳可以丢失或损坏；不能因此阻断撤权或显式恢复。
  try { return load(dir, "status"); } catch { return undefined; }
}

function readBackgroundState(dir: string) {
  ensureState(dir);
  const release = tryLock(dir, "worker");
  release?.();
  const running = !release;
  const launch = load(dir, "launch");
  const status = readHeartbeat(dir);
  const current = status?.id === launch?.id ? status : undefined;
  return {
    config: readConfig(dir), status: current, launch, running,
    starting: launch !== undefined && !current && Math.abs(Date.now() - launch.at) < START_WINDOW,
    stale: current !== undefined && Math.abs(Date.now() - current.updatedAt) > 45_000,
  };
}

export function backgroundState(dir: string) {
  const state = readBackgroundState(dir);
  const observation = observeHistory(dir);
  const history = observation.kind === "available" ? observation.value : undefined;
  return {
    ...state,
    historyError: observation.kind === "invalid" || observation.kind === "blocked" ? observation.message : undefined,
    historyWarning: observation.kind === "changing" ? observation.message : undefined,
    latest: history?.latest,
    observedAt: history?.observation?.account === state.config.account ? history?.observation?.samples.at(-1)?.at : undefined,
  };
}

export function changeStartTime(dir: string, start: string, expectedRevision: string): void {
  if (!validTime(start)) throw new Error("请输入有效的 24 小时时间（HH:MM）。");
  const release = stateLock(dir);
  try {
    const config = readConfig(dir);
    if (config.revision !== expectedRevision) throw new WarmupConfigChanged("预热设置已由另一会话修改，请重新选择计划时间。");
    const schedule = { ...config.schedule, mode: "daily" as const, start, zone: localZone() };
    save(dir, "config", { ...config, revision: randomUUID(), schedule, notBefore: firstCheck(schedule, Date.now()) });
  } finally { release(); }
}

export function stopBackground(dir: string): void {
  const release = stateLock(dir);
  try {
    const config = readConfig(dir);
    save(dir, "config", { ...config, enabled: false, permission: "observe", revision: randomUUID() });
  } finally { release(); }
}

function spawnWorker(profile: Profile, launch: Launch, onError: () => void): void {
  // 继承系统与 HTTPS 代理设置，不继承 API Key、TLS 调试选项、NODE_OPTIONS 或其他 Pi 认证覆盖。
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|systemroot|windir|temp|tmp|tmpdir|home|userprofile|appdata|localappdata|tz|https_proxy|no_proxy)$/i.test(key)));
  env.NODE_USE_ENV_PROXY = "1";
  const child = spawn(process.execPath, [WORKER, profile.authPath, profile.sdkEntry, profile.sdkVersion, launch.id], {
    detached: true, stdio: "ignore", windowsHide: true, cwd: dirname(profile.authPath), env,
  });
  child.once("error", onError);
  child.unref();
}

export async function startBackground(profile: Profile, identity: { account: string; models?: Config["models"] },
  expectedRevision: string, { permission = "observe", launchWorker = spawnWorker }: {
    permission?: Config["permission"]; launchWorker?: typeof spawnWorker;
  } = {}): Promise<"ready" | "starting" | "failed"> {
  const { dir } = profile;
  const release = stateLock(dir);
  let launch: Launch;
  try {
    const current = readBackgroundState(dir);
    load(dir, "history");
    if (current.running) throw new Error("后台仍持有运行锁；请等待进程停止，不会启动第二份。");
    if (current.config.revision !== expectedRevision) throw new WarmupConfigChanged("授权已由另一个会话修改，请重新确认。");
    if (current.config.enabled && current.starting && current.launch?.revision === expectedRevision) return "starting";
    const old = current.config;
    const schedule = { ...old.schedule, mode: "daily" as const, zone: localZone() };
    const resume = old.enabled && old.permission === permission && old.account === identity.account && old.schedule.zone === schedule.zone &&
      old.models?.digest === identity.models?.digest && old.models?.path === identity.models?.path;
    const config: Config = { ...old, account: identity.account, models: identity.models, enabled: true, permission,
      revision: randomUUID(), schedule,
      notBefore: resume ? old.notBefore : firstCheck(schedule, Date.now()) };
    launch = { id: randomUUID(), revision: config.revision, at: Date.now(), version: VERSION };
    save(dir, "config", config);
    save(dir, "launch", launch);
  } finally { release(); }
  let spawnFailed = false;
  try { launchWorker(profile, launch, () => { spawnFailed = true; }); } catch { spawnFailed = true; }
  // 等真实 Worker 完成初始化；慢启动时保留「正在启动」，而不是把 spawn 当作就绪。
  const deadline = performance.now() + 5000;
  while (!spawnFailed && performance.now() < deadline) {
    const status = readHeartbeat(dir);
    if (status?.id === launch.id) {
      if (status.phase === "paused" || status.phase === "failed" || status.phase === "stopped") return "failed";
      const state = readBackgroundState(dir);
      try { load(dir, "history"); } catch (error) {
        if (error instanceof HistoryStateError) return "failed";
        throw error;
      }
      return state.running ? "ready" : "failed";
    }
    if (!readConfig(dir).enabled) return "failed";
    await sleep(100);
  }
  if (!spawnFailed) return "starting";
  // 只更新仍属于本次启动的请求；不覆盖并发执行的关闭或重试。
  const unlock = stateLock(dir);
  try {
    if (load(dir, "launch")?.id === launch.id) save(dir, "launch", { ...launch, at: 0 });
  } finally { unlock(); }
  return "failed";
}
