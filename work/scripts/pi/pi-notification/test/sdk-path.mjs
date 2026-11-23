/**
 * Host resolution helper shared by the regression scripts.
 *
 * A script must run both from the repository (`node test/host-lifecycle.mjs`) and with an explicit
 * path (`node test/host-lifecycle.mjs <pi-coding-agent/dist/index.js>`), and the SDK it resolves
 * must be the same one the `pi` on PATH actually uses.
 *
 * Resolution order: argv[2], PI_SDK, the directory of the `pi` executable, the managed release,
 * then the global npm root.
 */

import "./fixtures/isolate-keyring.cjs";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const PACKAGE_NAME = "@earendil-works/pi-coding-agent";
const SDK_RELATIVE_ENTRY = path.join("node_modules", PACKAGE_NAME, "dist", "index.js");
const CLI_RELATIVE_ENTRY = path.join("node_modules", PACKAGE_NAME, "dist", "bundle", "cli.js");

/** Normalises an MSYS-style path such as `/d/Nodejs` to `D:\Nodejs` on Windows. */
function normalizeDir(candidate) {
  if (process.platform !== "win32") return candidate;
  const msys = /^\/([a-zA-Z])\/(.*)$/.exec(candidate);
  if (!msys) return candidate;
  return `${msys[1].toUpperCase()}:\\${msys[2].replace(/\//g, "\\")}`;
}

function isFile(candidate) {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/** Locates `pi` on PATH (`pi.cmd` on Windows). */
export function resolvePiBin(env = process.env) {
  if (env.PI_BIN) return env.PI_BIN;
  const names = process.platform === "win32" ? ["pi.cmd", "pi.exe", "pi"] : ["pi"];
  for (const rawDir of (env.PATH ?? "").split(path.delimiter)) {
    if (!rawDir) continue;
    const dir = normalizeDir(rawDir);
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isFile(candidate)) return candidate;
    }
  }
  return undefined;
}

function resolveCandidate(candidate) {
  if (!candidate) return undefined;
  const normalized = normalizeDir(candidate);
  try {
    if (fs.statSync(normalized).isDirectory()) {
      const entry = path.join(normalized, "dist", "index.js");
      return isFile(entry) ? entry : undefined;
    }
  } catch {
    // Not a path: keep treating it as a package name.
  }
  if (isFile(normalized)) return normalized;
  // Bare package name, for example "@earendil-works/pi-coding-agent".
  if (!normalized.includes("/") && !normalized.includes("\\")) {
    const entry = path.join(process.cwd(), "node_modules", normalized, "dist", "index.js");
    if (isFile(entry)) return entry;
  }
  return undefined;
}

function resolveManagedSdkEntry(env) {
  const root = env.PI_MANAGED_INSTALL_ROOT || path.join(os.homedir(), ".pi", "agent", "install");
  const current = path.join(root, "current-version");
  if (!isFile(current)) return undefined;
  const version = fs.readFileSync(current, "utf8").trim();
  return resolveCandidate(path.join(root, "releases", version, SDK_RELATIVE_ENTRY));
}

function globalNpmRoot(env) {
  try {
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    const root = execFileSync(npm, ["root", "-g"], { encoding: "utf8", env, windowsHide: true }).trim();
    return root === "" ? undefined : root;
  } catch {
    return undefined;
  }
}

/**
 * Absolute ESM entry of `@earendil-works/pi-coding-agent`.
 * @param {{ argv?: string[], env?: NodeJS.ProcessEnv }} [options]
 */
export function resolveSdkEntry({ argv = process.argv, env = process.env } = {}) {
  const explicit = argv[2] || env.PI_SDK;
  if (explicit) {
    const resolved = resolveCandidate(explicit);
    if (!resolved) throw new Error(`显式指定的 PI_SDK 不存在: ${explicit}`);
    return resolved;
  }
  const piBin = resolvePiBin(env);
  const adjacent = piBin && resolveCandidate(path.join(path.dirname(piBin), SDK_RELATIVE_ENTRY));
  if (adjacent) return adjacent;
  const managed = resolveManagedSdkEntry(env);
  if (managed) return managed;
  const npmRoot = globalNpmRoot(env);
  const globalEntry = npmRoot && resolveCandidate(path.join(npmRoot, PACKAGE_NAME, "dist", "index.js"));
  if (globalEntry) return globalEntry;

  throw new Error(
    "无法定位 @earendil-works/pi-coding-agent。"
    + "请显式传入：node test/host-lifecycle.mjs <.../pi-coding-agent/dist/index.js>，"
    + "或设置 PI_SDK / PI_BIN 环境变量。",
  );
}

/**
 * Resolves how to actually start `pi`.
 *
 * `pi` and `pi.cmd` may be shims. Use the adjacent bundle or the managed release bundle.
 *
 * `node <cli.js>` is deliberately preferred over running the shim through a shell:
 *  - `spawn(..., {shell:true})` goes through cmd.exe, where a prompt containing spaces is split
 *    into several positional arguments. Pi would then treat it as several user messages and
 *    really run the agent again, producing one notification too many;
 *  - passing argv directly also avoids MSYS rewriting `/cmd` as a path.
 * The shim is only a fallback for when the bundle entry does not exist.
 */
export function resolvePiLaunch({ env = process.env } = {}) {
  if (env.PI_SDK) {
    const sdkEntry = resolveCandidate(env.PI_SDK);
    if (!sdkEntry) throw new Error(`显式指定的 PI_SDK 不存在: ${env.PI_SDK}`);
    const cliEntry = path.join(path.dirname(sdkEntry), "bundle", "cli.js");
    if (!isFile(cliEntry)) throw new Error(`指定 SDK 缺少同版本 CLI: ${cliEntry}`);
    return { launcher: "node+bundle", piBin: resolvePiBin(env) ?? cliEntry,
      command: process.execPath, args: [cliEntry], shell: false };
  }
  const piBin = resolvePiBin(env);
  const adjacent = piBin && path.join(path.dirname(piBin), CLI_RELATIVE_ENTRY);
  const managed = !env.PI_BIN && (!adjacent || !isFile(adjacent)) ? resolveManagedSdkEntry(env) : undefined;
  const cliEntry = managed ? path.join(path.dirname(managed), "bundle", "cli.js") : adjacent;
  if (cliEntry && isFile(cliEntry)) {
    return {
      launcher: "node+bundle",
      piBin: piBin ?? cliEntry,
      command: process.execPath,
      args: [cliEntry],
      shell: false,
    };
  }
  if (!piBin) return undefined;
  return {
    launcher: "shim",
    piBin,
    command: piBin,
    args: [],
    shell: process.platform === "win32",
  };
}

/**
 * Resolves the dist entry of a sibling package inside the pi installation, such as
 * `@earendil-works/pi-tui`.
 *
 * Importing that package directly does not resolve from this plugin directory (it has no
 * node_modules), yet it does resolve inside the pi/SDK loader; this function gives scripts that
 * drive components without a host the same access.
 */
export function resolvePiPackageEntry(pkg, { sdkEntry = resolveSdkEntry() } = {}) {
  const packageDir = pkg.split("/");
  const candidates = [
    path.join(path.dirname(sdkEntry), "..", "node_modules", ...packageDir, "dist", "index.js"),
    path.join(path.dirname(sdkEntry), "..", "..", ...packageDir, "dist", "index.js"),
    // Scoped install: dist -> package -> @scope -> node_modules.
    path.join(path.dirname(sdkEntry), "..", "..", "..", ...packageDir, "dist", "index.js"),
  ];
  for (const candidate of candidates) {
    if (isFile(candidate)) return candidate;
  }
  throw new Error(`无法定位 ${pkg}（已查找：${candidates.join(", ")}）`);
}

/** Turns an entry path into a URL that `await import()` accepts. */
export function sdkUrl(entry) {
  return pathToFileURL(entry).href;
}
