import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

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

function applyEdits(names: Set<string>, edits: readonly VisibilityEdit[]) {
  for (const { name, hidden } of edits) {
    if (hidden) names.add(name);
    else names.delete(name);
  }
}

function readGlobalConfig(path: string) {
  const config = readJson(path);
  if (config === undefined) return { denylist: new Set<string>() };
  const names = config && typeof config === "object" && "denylist" in config && config.denylist;
  if (!Array.isArray(names) || !names.every(name => typeof name === "string" && name.trim())) {
    throw new Error(`${path}: denylist must be an array of non-empty skill names`);
  }
  return { ...config, denylist: new Set<string>(names.map(name => name.trim())) };
}

export function globalVisibility(agentDir: string) {
  const path = join(agentDir, "config", "skill-visibility.json");
  return {
    denied: readGlobalConfig(path).denylist,
    refresh() {
      this.denied = readGlobalConfig(path).denylist;
    },
    save(edits: readonly VisibilityEdit[]) {
      this.denied = withConfigLock(path, () => {
        // 持锁重新读取，保留其他会话的选择、未加载项和不属于本插件的字段。
        const config = readGlobalConfig(path);
        applyEdits(config.denylist, edits);
        writeJson(path, { ...config, denylist: [...config.denylist] });
        return config.denylist;
      });
    },
  };
}

function projectRoot(cwd: string) {
  const start = realpathSync.native(cwd);
  for (let dir = start; ; dir = dirname(dir)) {
    // Git worktree 的 .git 可能是文件。不要把相邻工作树的个人偏好合并。
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return start;
  }
}

function readProjectNames(path: string): Set<string> {
  const config = readJson(path);
  if (config === undefined) return new Set();
  const hidden = config && typeof config === "object" && "hidden" in config && config.hidden;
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

export function projectVisibility(agentDir: string, cwd: string) {
  const root = projectRoot(cwd);
  const id = createHash("sha256").update(root).digest("hex");
  const path = join(agentDir, "config", "skill-visibility", `${id}.json`);
  return {
    cwd, root,
    denied: readProjectNames(path),
    refresh() {
      this.denied = readProjectNames(path);
    },
    save(edits: readonly VisibilityEdit[]) {
      this.denied = withConfigLock(path, () => {
        const names = readProjectNames(path);
        applyEdits(names, edits);
        if (names.size) {
          const entries = [...names].map(name => [`project:${name}`, true]);
          writeJson(path, { root, hidden: Object.fromEntries(entries) });
        } else {
          rmSync(path, { force: true });
        }
        return names;
      });
    },
  };
}

export type GlobalVisibility = ReturnType<typeof globalVisibility>;
export type ProjectVisibility = ReturnType<typeof projectVisibility>;
