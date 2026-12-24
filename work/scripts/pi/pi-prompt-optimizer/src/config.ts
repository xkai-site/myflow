import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import lockfile from "proper-lockfile";
import { OptimizationError } from "./errors.ts";
import { parseShortcut, type ShortcutSettings, shortcuts } from "./shortcuts.ts";

const levels: ModelThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const settingsFile = "prompt-optimizer/settings.json";
const instructionFile = "prompt-optimizer/Optimization.md";
const defaultInstruction = `Make the prompt clear and concise. Preserve facts, examples, and constraints. Only change what improves the prompt.
`;

export interface Settings extends ShortcutSettings {
  model?: string;
  thinking?: ModelThinkingLevel;
}

async function readOptional(dir: string, name: string) {
  try {
    return await readFile(join(dir, name), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new OptimizationError(`Cannot read ${name}.`);
  }
}

// TODO: v0.2.0 发布后移除这段 v0.1.0 兼容逻辑及迁移测试，调用处改回 readOptional。
// 两个文件独立迁移。先创建不可覆盖的硬链接，再移除旧路径。
async function readWithMigration(dir: string, name: string, legacyName: string) {
  const current = await readOptional(dir, name);
  if (current !== undefined) return current;

  const source = join(dir, legacyName);
  const target = join(dir, name);
  try {
    const legacy = await lstat(source).catch(error => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    // 另一个会话可能刚刚完成迁移。
    if (!legacy) return readOptional(dir, name);
    // 相对符号链接移入子目录后可能指向其他文件。
    if (!legacy.isFile()) throw new OptimizationError(`Move ${legacyName} to ${name} manually.`);
    await mkdir(dirname(target), { recursive: true });
    await link(source, target);
    await rm(source);
  } catch (error) {
    if (error instanceof OptimizationError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST" || code === "ENOENT") {
      const migrated = await readOptional(dir, name);
      if (migrated !== undefined) return migrated;
    }
    throw new OptimizationError(`Cannot migrate ${legacyName} to ${name}. Check both paths and permissions.`);
  }
  return readOptional(dir, name);
}

function changed(name: string) {
  return new OptimizationError(`${name} changed elsewhere. Reopen it and try again.`);
}

// 只锁定读、比较和写入，不在用户操作选择器或编辑器时占有锁。
async function updateFile(dir: string, name: string, update: (current: string | undefined) => string) {
  const target = join(dir, name);
  const temp = `${target}.${randomUUID()}.tmp`;
  let compromised = false;
  let release: (() => Promise<void>) | undefined;
  try {
    await mkdir(dirname(target), { recursive: true });
    release = await lockfile.lock(target, {
      realpath: false,
      retries: { retries: 20, minTimeout: 10, maxTimeout: 100 },
      onCompromised: () => { compromised = true; },
    });
    const current = await readOptional(dir, name);
    const next = update(current);
    if (current === next) return next;
    await writeFile(temp, next, { flag: "wx", mode: 0o600 });
    if (await readOptional(dir, name) !== current || compromised) throw changed(name);
    // 初次创建不能替换锁外刚写入的个人文件。
    if (current === undefined) await link(temp, target);
    else await rename(temp, target);
    return next;
  } catch (error) {
    if (error instanceof OptimizationError) throw error;
    throw new OptimizationError(`Cannot save ${name}. Check permissions or retry.`);
  } finally {
    if (release) await Promise.all([rm(temp, { force: true }), release()]);
  }
}

function validateInstruction(text: string) {
  if (!text.trim()) throw new OptimizationError("Optimization.md cannot be empty.");
  return text.trim();
}

// 编辑器需要原始内容（包括空文件），只有执行优化时才要求指令非空。
export async function readInstruction(dir: string) {
  const text = await readWithMigration(dir, instructionFile, "Optimization.md");
  return text ?? updateFile(dir, instructionFile, current => current ?? defaultInstruction);
}

export async function saveInstruction(dir: string, original: string, text: string) {
  validateInstruction(text);
  await updateFile(dir, instructionFile, current => {
    if (current !== original) throw changed(instructionFile);
    return text.endsWith("\n") ? text : `${text}\n`;
  });
}

function parseSettings(raw: string | undefined): Settings {
  if (raw === undefined) return {};
  let config;
  try {
    config = JSON.parse(raw);
  } catch {
    throw new OptimizationError(`Invalid JSON in ${settingsFile}.`);
  }
  if (!config || typeof config !== "object" || Array.isArray(config) ||
      Object.keys(config).some(key => !["model", "thinking", "refineKey", "undoKey"].includes(key))) {
    throw new OptimizationError(`${settingsFile} only accepts model, thinking, refineKey and undoKey. Edit guidelines in Optimization.md.`);
  }
  return validateSettings(config);
}

function validateSettings(config: Settings) {
  if (config.model !== undefined && (typeof config.model !== "string" || !/^[^/\s]+\/\S+$/.test(config.model))) {
    throw new OptimizationError("Use provider/modelId for model.");
  }
  if (config.thinking !== undefined && !levels.includes(config.thinking)) {
    throw new OptimizationError(`Invalid thinking level. Choose from: ${levels.join(", ")}.`);
  }
  if (config.refineKey !== undefined) config.refineKey = parseShortcut(config.refineKey);
  if (config.undoKey !== undefined) config.undoKey = parseShortcut(config.undoKey);
  shortcuts(config);
  return config;
}

export async function loadSettings(dir: string) {
  return parseSettings(await readWithMigration(dir, settingsFile, "prompt-optimizer.json"));
}

export async function settingsForEdit(dir: string) {
  let raw: string | undefined;
  try {
    raw = await readWithMigration(dir, settingsFile, "prompt-optimizer.json");
    return { settings: parseSettings(raw) };
  } catch (error) {
    if (!(error instanceof OptimizationError)) throw error;
    return { raw, error: error.message };
  }
}

export async function repairSettings(dir: string, original: string, text: string) {
  const settings = parseSettings(text);
  await updateFile(dir, settingsFile, current => {
    if (current !== original) throw changed(settingsFile);
    return `${JSON.stringify(settings, null, 2)}\n`;
  });
  return settings;
}

export async function updateSettings(dir: string, base: Settings, changes: Settings) {
  const saved = await updateFile(dir, settingsFile, raw => {
    const current = parseSettings(raw);
    // 模型和思考强度一起校验、写入，避免把旧模型的调整应用到另一会话刚选的模型。
    for (const field of Object.keys(changes) as (keyof Settings)[]) {
      if (current[field] !== base[field] && current[field] !== changes[field]) throw changed(field);
    }
    const next = validateSettings({ ...current, ...changes });
    return `${JSON.stringify(next, null, 2)}\n`;
  });
  return parseSettings(saved);
}

export async function loadConfig(agentDir: string) {
  // 先校验设置，避免配置错误时仍在后台创建默认指令。
  const settings = await loadSettings(agentDir);
  const instruction = await readInstruction(agentDir);
  return { ...settings, instruction: validateInstruction(instruction) };
}
