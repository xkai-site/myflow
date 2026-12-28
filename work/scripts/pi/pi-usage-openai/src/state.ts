import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { FileVersionChanged, fileRevision, readStableFile } from "./file-snapshot.ts";
import { localZone, validTime, type Schedule } from "./schedule.ts";
import type { WindowEvidence } from "./windows.ts";

// 命名与文件布局是跨版本协议。持锁文件永不替换或删除；由内核在退出时释放。
export const PROTOCOL = 1;
const require = createRequire(import.meta.url);
export const AUTO_RELOAD_CONFIRMED = "user-confirmed-auto-reload-off";

export interface Config {
  protocol: typeof PROTOCOL;
  enabled: boolean;
  permission: "observe" | typeof AUTO_RELOAD_CONFIRMED;
  revision: string;
  account?: string;
  schedule: Schedule;
  notBefore: number;
  models?: { path: string; digest: string };
}

export interface Result {
  outcome: "confirmed" | "active" | "skipped" | "failed" | "unconfirmed";
  reason: string;
  at: number;
  model?: string;
  stop?: string;
  httpStatus?: number;
  durationMs?: number;
  tokens?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; reasoning?: number };
}

export interface Execution {
  day: string;
  key: string;
  account: string;
  // 存在 submittedAt 即可能已发出。没有 result 代表上一个进程未完成记录。
  submittedAt?: number;
  before?: WindowEvidence;
  reconciled?: boolean;
  result?: Result;
}

export interface QuotaSample {
  at: number;
  receivedAt?: number;
  id?: WindowEvidence["id"];
  resetAt?: number;
  resetAfter?: number;
  precisionMs?: number;
  used?: number;
}

export interface History {
  anchor?: { account: string; evidence: WindowEvidence };
  observation?: { account: string; samples: QuotaSample[] };
  executions: Execution[];
  latest?: Result;
}

export interface Launch { id: string; revision: string; at: number; version: string }
export interface Status {
  id: string;
  version: string;
  pid: number;
  updatedAt: number;
  phase: "checking" | "waiting" | "sending" | "verifying" | "stopping" | "paused" | "stopped" | "failed";
  next?: number;
  reason?: string;
}

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export function ensureState(dir: string): void {
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  }
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || (process.platform !== "win32" && (stat.uid !== process.getuid!() || (stat.mode & 0o077)))) {
    throw new Error("预热数据目录必须是当前用户的私有本地目录。");
  }
}

export function tryLock(dir: string, name: "worker" | "control"): (() => void) | undefined {
  const { tryLock, unlock } = require("fs-native-extensions") as {
    tryLock(fd: number): boolean; unlock(fd: number): void;
  };
  const fd = openSync(join(dir, `${name}.lock`), "a+", 0o600);
  try {
    if (tryLock(fd)) return () => {
      try { unlock(fd); } finally { closeSync(fd); }
    };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  closeSync(fd);
  return undefined;
}

interface Files { config: Config; history: History; launch: Launch; status: Status; "history-blocked": { at: number } }

// 每个文件只有一个写入所有者（control 或 worker）。固定临时名使崩溃遗留文件也是有界的。
export function save<K extends keyof Files>(dir: string, name: K, value: Files[K]): void {
  writeState(dir, name, value);
}

function writeState<K extends keyof Files>(dir: string, name: K, value: Files[K],
  replace: (temp: string, file: string) => void = renameSync): void {
  const file = join(dir, `${name}.json`);
  const temp = `${file}.tmp`;
  rmSync(temp, { force: true });
  const fd = openSync(temp, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(value));
    // 状态仅供界面展示；授权、启动和发送意图仍同步持久化。
    if (name !== "status") fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  replace(temp, file);
  if (name !== "status" && process.platform !== "win32") {
    const parent = openSync(dir, "r");
    try {
      fsyncSync(parent);
    } catch (error) {
      // 部分 macOS 文件系统不支持目录 fsync。进程崩溃仍可见原子重命名；不承诺断电落盘。
      if (process.platform !== "darwin" || !(error instanceof Error && "code" in error &&
          (error.code === "EINVAL" || error.code === "ENOTSUP"))) throw error;
    } finally { closeSync(parent); }
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
const hash = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const time = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;
const text = (value: unknown) => typeof value === "string" && value.length > 0;
const optional = (value: unknown, valid: (value: unknown) => boolean) => value === undefined || valid(value);
const windowId = (value: unknown) => value === "rate_limit.primary_window" || value === "rate_limit.secondary_window";
const precision = (value: unknown) => value === 1000 || value === 1;
const percent = (value: unknown) => typeof value === "number" && value >= 0 && value <= 100;
const evidence = (value: unknown) => object(value) && windowId(value.id) &&
  time(value.observedAt) && time(value.resetAt) && precision(value.precisionMs) && percent(value.used);
const sample = (value: unknown) => object(value) && time(value.at) && optional(value.receivedAt, time) && optional(value.id, windowId) &&
  optional(value.resetAt, (n) => typeof n === "number" && Number.isFinite(n) && n > 0) &&
  optional(value.resetAfter, (n) => typeof n === "number" && Number.isFinite(n) && n >= 0) &&
  optional(value.precisionMs, precision) && optional(value.used, percent);
const result = (value: unknown) => object(value) && typeof value.outcome === "string" &&
  ["confirmed", "active", "skipped", "failed", "unconfirmed"].includes(value.outcome) &&
  text(value.reason) && time(value.at) && optional(value.model, text) && optional(value.stop, text) && optional(value.durationMs, time) &&
  optional(value.httpStatus, (status) => typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599) &&
  optional(value.tokens, (tokens) => object(tokens) && ["input", "output", "cacheRead", "cacheWrite", "reasoning"].every((key) => optional(tokens[key], time)));

const validators: { [K in keyof Files]: (value: Record<string, unknown>) => boolean } = {
  config: (v) => v.protocol === PROTOCOL && typeof v.enabled === "boolean" &&
    (v.permission === "observe" || v.permission === AUTO_RELOAD_CONFIRMED) && text(v.revision) &&
    (v.enabled ? hash(v.account) : optional(v.account, hash)) && time(v.notBefore) && object(v.schedule) &&
    (v.schedule.mode === "daily" || v.schedule.mode === "continuous") && validTime(v.schedule.start) &&
    validTime(v.schedule.end) && text(v.schedule.zone) && optional(v.models, (m) => object(m) && text(m.path) && hash(m.digest)),
  history: (v) => Array.isArray(v.executions) && v.executions.every((e) => object(e) &&
    typeof e.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(e.day) && text(e.key) && hash(e.account) &&
    (e.submittedAt === undefined ? result(e.result) : time(e.submittedAt) && evidence(e.before) && optional(e.reconciled, (v) => typeof v === "boolean") && optional(e.result, result))) &&
    optional(v.anchor, (a) => object(a) && hash(a.account) && evidence(a.evidence)) &&
    optional(v.observation, (o) => object(o) && hash(o.account) && Array.isArray(o.samples) && o.samples.length <= 3 && o.samples.every(sample)) &&
    optional(v.latest, result),
  "history-blocked": (v) => time(v.at),
  launch: (v) => text(v.id) && text(v.version) && text(v.revision) && time(v.at),
  status: (v) => text(v.id) && text(v.version) && time(v.pid) && time(v.updatedAt) && optional(v.next, time) && optional(v.reason, text) &&
    typeof v.phase === "string" && ["checking", "waiting", "sending", "verifying", "stopping", "paused", "stopped", "failed"].includes(v.phase),
};

export class HistoryStateError extends Error {
  constructor() {
    super("预热记录（history.json）已损坏或被替换，已阻止预热。请保留现场，核验并恢复记录后再移除 history-blocked.json。");
  }
}

function historyRevision(file: string): string | undefined {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return stat && fileRevision(stat);
}

function parseState<K extends keyof Files>(raw: string, name: K): Files[K] {
  try {
    const data: unknown = JSON.parse(raw);
    if (object(data) && validators[name](data)) return data as unknown as Files[K];
  } catch { /* 不传播损坏文件的内容。 */ }
  throw new Error(`预热状态文件无效或版本不兼容：${name}.json。`);
}

function readHistorySnapshot(file: string) {
  const revision = historyRevision(file);
  const value = revision === undefined ? undefined :
    parseState(readStableFile(file, revision, () => historyRevision(file)).toString("utf8"), "history");
  return { revision, value };
}

function readHistory(file: string) {
  try { return readHistorySnapshot(file); } catch { throw new HistoryStateError(); }
}

function historyBlocked(dir: string): boolean {
  // 只检查标记是否存在；空文件或异常文件也不能绕过隔离。
  return lstatSync(join(dir, "history-blocked.json"), { throwIfNoEntry: false }) !== undefined;
}

function assertHistoryAvailable(dir: string): void {
  try {
    if (!historyBlocked(dir)) return;
  } catch { /* 无法核验隔离标记。 */ }
  throw new HistoryStateError();
}

type HistoryObservation = { kind: "available"; value: History | undefined } |
  { kind: "changing" | "invalid" | "blocked"; message: string };

function observeHistoryFile(file: string): HistoryObservation {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { value } = readHistorySnapshot(file);
      // 读到一半消失的记录不能当作从未写过。
      if (value !== undefined || attempt === 0) return { kind: "available", value };
    } catch (error) {
      if (!(error instanceof FileVersionChanged) && !missing(error)) {
        return { kind: "invalid", message: "预热记录（history.json）已损坏或无法读取，请保留现场并核验记录。" };
      }
    }
  }
  return { kind: "changing", message: "预热记录暂时无法读取，请稍后重试。" };
}

// 仅用于展示：Worker 可能在读取期间原子更新记录，授权和发送仍须严格校验。
export function observeHistory(dir: string): HistoryObservation {
  try {
    if (!historyBlocked(dir)) {
      const observation = observeHistoryFile(join(dir, "history.json"));
      if (!historyBlocked(dir)) return observation;
    }
    return { kind: "blocked", message: new HistoryStateError().message };
  } catch {
    return { kind: "invalid", message: "无法核验预热记录的隔离状态，请检查 history-blocked.json。" };
  }
}

export function load<K extends keyof Files>(dir: string, name: K): Files[K] | undefined {
  const file = join(dir, `${name}.json`);
  if (name === "history") {
    assertHistoryAvailable(dir);
    return readHistory(file).value as Files[K] | undefined;
  }
  let raw: string;
  try { raw = readFileSync(file, "utf8"); } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
  return parseState(raw, name);
}

// Worker 独占写入；运行期间只接受自己的替换，包括从无记录到首次写入。
export function trackHistory(dir: string) {
  const file = join(dir, "history.json");
  assertHistoryAvailable(dir);
  // SDK 可能把传输前检查异常转换成请求结果；内存和磁盘都必须禁止继续写入或重启。
  let failed = false;
  const block = (): never => {
    if (!failed) {
      failed = true;
      save(dir, "history-blocked", { at: Date.now() });
    }
    throw new HistoryStateError();
  };
  let { revision, value = { executions: [] } } = (() => {
    try { return readHistory(file); } catch { return block(); }
  })();
  const assertCurrent = () => {
    if (!failed) {
      try { if (historyRevision(file) === revision) return; } catch { /* 非普通文件或无法读取。 */ }
    }
    block();
  };
  return {
    get value(): History { return value; },
    assertCurrent,
    save(next: History) {
      assertCurrent();
      try {
        writeState(dir, "history", next, (temp, target) => {
          const prepared = lstatSync(temp, { bigint: true });
          fileRevision(prepared);
          // 临时文件同步落盘可能耗时；在替换前再次检查，避免用缓存覆盖坏文件。
          assertCurrent();
          renameSync(temp, target);
          const installed = lstatSync(target, { bigint: true });
          // rename 本身可能更新 ctime，除此之外必须是刚写好的同一个文件。
          if (installed.dev !== prepared.dev || installed.ino !== prepared.ino ||
              installed.size !== prepared.size || installed.mtimeNs !== prepared.mtimeNs) throw new HistoryStateError();
          revision = fileRevision(installed);
        });
        assertCurrent();
        value = next;
      } catch {
        block();
      }
    },
  };
}

export function readConfig(dir: string): Config {
  return load(dir, "config") ?? {
    protocol: PROTOCOL, enabled: false, permission: "observe", revision: "initial",
    schedule: { mode: "daily", start: "05:00", end: "00:00", zone: localZone() }, notBefore: 0,
  };
}

/** Only for idle polling. Request-time authorization must use a fresh readConfig(). */
export function configPoller(dir: string): () => Config {
  const path = join(dir, "config.json");
  let stamp: string | undefined;
  let config: Config;
  return () => {
    const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (info && !info.isFile()) throw new Error("预热配置必须是普通文件。");
    const next = info ? `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}` : "missing";
    if (next !== stamp) {
      config = readConfig(dir);
      // If an atomic replacement happened during the read, the next poll observes a new stamp.
      stamp = next;
    }
    return config;
  };
}
