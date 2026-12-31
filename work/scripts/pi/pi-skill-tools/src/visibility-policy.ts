import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { samePreference, type Preference } from "./discovery.ts";

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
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
        `Visibility config is busy: ${path}. Retry when the other save finishes. ` +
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

export interface VisibilityEdit {
  name: string;
  hidden: boolean;
}

export interface PreferenceEdit {
  name: string;
  expected: Preference | undefined;
  preference: Preference | undefined;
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

function isPreference(record: unknown): record is Exclude<Preference, "hidden"> {
  if (!record || typeof record !== "object" || !("baseline" in record) || !("state" in record)) return false;
  const { baseline, state } = record;
  if (baseline !== "resident" && baseline !== "manual") return false;
  if (state !== "on-demand" && state !== "manual") return false;
  if (baseline === state) return false;
  if (!("notice" in record)) return true;
  return baseline === "resident" && state === "on-demand" && typeof record.notice === "string" && !!record.notice;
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
      if (!denied.has(name) || !isPreference(record)) {
        throw new Error(`${path}: invalid discovery preference for ${name}`);
      }
      preferences.set(name, record);
    }
  }
  return { config: { ...config }, denied, preferences };
}

function preferenceFile(path: string, root?: string) {
  let current = readPreferences(path, root);
  return {
    get denied() { return current.denied; },
    preference(name: string) { return current.preferences.get(name); },
    refresh() {
      current = readPreferences(path, root);
    },
    save(edits: readonly (VisibilityEdit | PreferenceEdit)[]) {
      current = withConfigLock(path, () => {
        const next = readPreferences(path, root);
        const { preferences, denied } = next;
        for (const edit of edits) {
          const { name } = edit;
          const previous = preferences.get(name);
          // 锁保证文件级合并；同一项的过期草稿或通知不能覆盖另一个会话的决定。
          if ("expected" in edit && !samePreference(previous, edit.expected)) {
            throw new Error(`${name} changed in another session. Reopen /skill-manager.`);
          }
          if (!("expected" in edit) && typeof previous === "object") {
            throw new Error(`Use /skill-manager to change ${name}`);
          }
          const value = "expected" in edit ? edit.preference : edit.hidden ? "hidden" : undefined;
          if (value) {
            denied.add(name);
            preferences.set(name, value);
          } else {
            denied.delete(name);
            preferences.delete(name);
          }
        }
        const config: Record<string, unknown> = next.config;
        const records = [...preferences].filter(([, value]) => value !== "hidden");
        if (records.length) config.discovery = Object.fromEntries(records);
        else delete config.discovery;
        if (root) {
          config.root = root;
          config.hidden = Object.fromEntries([...denied].map(name => [`project:${name}`, true]));
        } else config.denylist = [...denied];
        if (root && !denied.size && Object.keys(config).length === 2) rmSync(path, { force: true });
        else writeJson(path, config);
        return next;
      });
    },
  };
}

export function globalVisibility(agentDir: string) {
  return preferenceFile(join(agentDir, "config", "skill-visibility.json"));
}

export function projectVisibility(agentDir: string, cwd: string) {
  const root = projectRoot(cwd);
  const id = createHash("sha256").update(root).digest("hex");
  const path = join(agentDir, "config", "skill-visibility", `${id}.json`);
  return Object.assign(preferenceFile(path, root), { cwd, root });
}

export type GlobalVisibility = ReturnType<typeof globalVisibility>;
export type ProjectVisibility = ReturnType<typeof projectVisibility>;

// 每个消费者独立持有上次有效快照；一次刷新失败不影响另一作用域。
export function preferenceReader(agentDir: string, initial?: GlobalVisibility) {
  let user = initial;
  let project: ProjectVisibility | undefined;
  return (cwd: string, report: (message: string) => void) => {
    try {
      if (user) user.refresh();
      else user = globalVisibility(agentDir);
    } catch (error) {
      const fallback = user ? "Using the last valid global denylist" : "No global preferences available";
      report(`${fallback}: ${error}`);
    }
    if (project?.cwd !== cwd) project = undefined;
    try {
      if (project) project.refresh();
      else project = projectVisibility(agentDir, cwd);
    } catch (error) {
      const fallback = project ? "Using the last valid project denylist" : "Using only the global denylist";
      report(`${fallback}: ${error}`);
    }
    return { user, project, temporary: undefined };
  };
}
