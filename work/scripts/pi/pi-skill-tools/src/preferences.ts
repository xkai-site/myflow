import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { samePreference, type Choice, type Preference } from "./discovery.ts";

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    // 链接目标丢失也会报 ENOENT。只有清单本身不存在时才跟随默认值并允许新建。
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && !lstatSync(path, { throwIfNoEntry: false })) return undefined;
    throw new Error(`Cannot read ${path}: ${error}`, { cause: error });
  }
}

function withConfigLock<T>(path: string, save: () => T): T {
  const lock = `${path}.lock`;
  mkdirSync(dirname(path), { recursive: true });
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      throw new Error(
        `Skill preferences are busy: ${path}. Retry when the other save finishes. ` +
        `If the lock remains, remove the empty directory ${lock} only after all writers have exited.`,
        { cause: error },
      );
    }
    throw error;
  }

  try {
    return save();
  } finally {
    try { rmdirSync(lock); }
    catch { /* 清理失败不应把已落盘的范围重新标为待保存。残留锁会阻止后续写入并提示恢复。 */ }
  }
}

function writeJson(path: string, config: object) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export interface PreferenceEdit {
  name: string;
  expected: Preference | undefined;
  preference: Choice | undefined;
}

function globalNames(path: string, config: object) {
  const names = "denylist" in config && config.denylist;
  if (!Array.isArray(names) || !names.every(name => typeof name === "string" && name.trim())) {
    throw new Error(`${path}: denylist must be an array of non-empty skill names`);
  }
  return new Set<string>(names.map(name => name.trim()));
}

function projectRoot(cwd: string) {
  const start = realpathSync.native(cwd);
  for (let dir = start; ; dir = dirname(dir)) {
    // Git worktree 的 .git 可能是文件。不要把相邻工作树的个人偏好合并。
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return start;
  }
}

function projectNames(path: string, config: object): Set<string> {
  const hidden = "hidden" in config && config.hidden;
  if (!hidden || typeof hidden !== "object" || Array.isArray(hidden)) {
    throw new Error(`${path}: hidden must be an object`);
  }
  const names = new Set<string>();
  for (const [key, value] of Object.entries(hidden)) {
    if (!/^(user|project):.+$/.test(key) || typeof value !== "boolean") {
      throw new Error(`${path}: expected boolean values keyed by skill scope and name`);
    }
    // 旧版项目级 user: 例外不再生效，也不能自动提升为影响所有项目的设置。
    if (key.startsWith("project:") && value) names.add(key.slice("project:".length));
  }
  return names;
}

function isChoice(record: unknown): record is Choice {
  if (!record || typeof record !== "object" || !("baseline" in record) || !("state" in record)) return false;
  const { baseline, state } = record;
  if (baseline !== "resident" && baseline !== "manual") return false;
  if (state !== "on-demand" && state !== "manual") return false;
  if (baseline === state) return false;
  if (!("notice" in record)) return true;
  return baseline === "resident" && state === "on-demand" && typeof record.notice === "string" && !!record.notice;
}

function preferencePath(agentDir: string, root?: string) {
  if (!root) return join(agentDir, "config", "skill-visibility.json");
  const id = createHash("sha256").update(root).digest("hex");
  return join(agentDir, "config", "skill-visibility", `${id}.json`);
}

function readPreferences(path: string, root?: string) {
  const config = readJson(path);
  if (config !== undefined && (!config || typeof config !== "object" || Array.isArray(config))) {
    throw new Error(`${path}: expected a configuration object`);
  }
  const denied = config === undefined ? new Set<string>() : root ? projectNames(path, config) : globalNames(path, config);
  const preferences = new Map<string, Preference>();
  for (const name of denied) preferences.set(name, "hidden");
  if (config && "discovery" in config) {
    const records = config.discovery;
    if (!records || typeof records !== "object" || Array.isArray(records)) throw new Error(`${path}: invalid discovery`);
    for (const [name, record] of Object.entries(records)) {
      if (!denied.has(name) || !isChoice(record)) {
        throw new Error(`${path}: invalid discovery preference for ${name}`);
      }
      preferences.set(name, record);
    }
  }
  return { config, preferences };
}

function preferenceFile(path: string, root?: string) {
  let current = readPreferences(path, root);
  return {
    get entries(): ReadonlyMap<string, Preference> { return current.preferences; },
    refresh() {
      current = readPreferences(path, root);
    },
    save(edits: readonly PreferenceEdit[]) {
      current = withConfigLock(path, () => {
        const next = readPreferences(path, root);
        const { preferences } = next;
        for (const { name, expected, preference } of edits) {
          // 锁保证文件级合并；同一项的过期草稿或通知不能覆盖另一个会话的决定。
          if (!samePreference(preferences.get(name), expected)) {
            throw new Error(`${name} changed in another session. Reopen /skill-manager.`);
          }
          if (preference) preferences.set(name, preference);
          else preferences.delete(name);
        }
        // 同一份例外表派生原文件的名单和带基准的记录，不维护第二份运行时状态。
        const config: Record<string, unknown> = { ...next.config };
        const names = [...preferences.keys()];
        const records = [...preferences].filter(([, value]) => value !== "hidden");
        if (records.length) config.discovery = Object.fromEntries(records);
        else delete config.discovery;
        if (root) {
          config.root = root;
          config.hidden = Object.fromEntries(names.map(name => [`project:${name}`, true]));
        } else config.denylist = names;
        if (root && !names.length && Object.keys(config).length === 2) rmSync(path, { force: true });
        else writeJson(path, config);
        return next;
      });
    },
  };
}

export function globalPreferences(agentDir: string) {
  return preferenceFile(preferencePath(agentDir));
}

export function projectPreferences(agentDir: string, cwd: string) {
  const root = projectRoot(cwd);
  return Object.assign(preferenceFile(preferencePath(agentDir, root), root), { cwd, root });
}

export type PreferenceFile = ReturnType<typeof preferenceFile>;

// 每个消费者独立刷新。快照按配置文件隔离，同一工作树的子目录共享项目快照。
export function preferenceReader(agentDir: string) {
  const snapshots = new Map<string, ReadonlyMap<string, Preference>>();
  return (cwd: string) => {
    const errors: string[] = [];
    function read(scope: "global" | "project"): ReadonlyMap<string, Preference> | "paused" {
      let path: string | undefined;
      try {
        const root = scope === "project" ? projectRoot(cwd) : undefined;
        path = preferencePath(agentDir, root);
        const { config, preferences } = readPreferences(path, root);
        // 文件不存在时跟随上游；删除文件也撤销旧快照中的授权。
        if (config === undefined) snapshots.delete(path);
        else snapshots.set(path, preferences);
        return preferences;
      } catch (error) {
        const last = path === undefined ? undefined : snapshots.get(path);
        const action = last ? `Using the last valid ${scope} preferences` : `Automatic ${scope} skill discovery paused`;
        errors.push(`${action}: ${error}`);
        return last ?? "paused";
      }
    }
    return { user: read("global"), project: read("project"), temporary: undefined, errors };
  };
}

export function reportPreferenceErrors(errors: string[], ctx?: ExtensionContext) {
  for (const message of errors) {
    if (ctx?.hasUI) ctx.ui.notify(message, "error");
    else console.error(message);
  }
}
