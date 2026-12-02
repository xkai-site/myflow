/**
 * Host resolution helper shared by the regression scripts.
 *
 * Pin an SDK with argv[2] or PI_SDK, or select a launcher with PI_BIN / PATH.
 * An unrelated managed or global SDK is never substituted for a selected launcher.
 */

import "./fixtures/isolate-keyring.cjs";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const PACKAGE_NAME = "@earendil-works/pi-coding-agent";
const SDK_RELATIVE_ENTRY = path.join("node_modules", PACKAGE_NAME, "dist", "index.js");
const CLI_RELATIVE_ENTRY = path.join("bundle", "cli.js");

/** Normalises an MSYS-style path such as `/d/Nodejs` to `D:\Nodejs` on Windows. */
function normalizeDir(candidate: string): string {
  if (process.platform !== "win32") return candidate;
  const msys = /^\/([a-zA-Z])\/(.*)$/.exec(candidate);
  if (!msys) return candidate;
  return `${msys[1].toUpperCase()}:\\${msys[2].replace(/\//g, "\\")}`;
}

function isFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/** Locates `pi` on PATH (`pi.cmd` on Windows). */
export function resolvePiBin(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.PI_BIN) {
    const bin = path.resolve(normalizeDir(env.PI_BIN));
    if (!isFile(bin)) throw new Error(`显式指定的 PI_BIN 不存在: ${bin}`);
    return bin;
  }
  const names = process.platform === "win32" ? ["pi.cmd", "pi.exe", "pi"] : ["pi"];
  for (const rawDir of (env.PATH ?? "").split(path.delimiter)) {
    if (!rawDir) continue;
    const dir = normalizeDir(rawDir);
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isFile(candidate)) return path.resolve(candidate);
    }
  }
  return undefined;
}

function resolveCandidate(candidate: string | undefined): string | undefined {
  if (!candidate) return undefined;
  const normalized = path.resolve(normalizeDir(candidate));
  try {
    const stat = fs.statSync(normalized);
    if (stat.isFile()) return normalized;
    if (stat.isDirectory()) {
      const entry = path.join(normalized, "dist", "index.js");
      return isFile(entry) ? entry : undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function ownsManagedLauncher(root: string, piBin: string): boolean {
  try {
    const manifest: { kind?: unknown; layout?: unknown; entrypoint?: { path?: unknown } } | null =
      JSON.parse(fs.readFileSync(path.join(root, "managed-install.json"), "utf8"));
    return manifest?.kind === "pi-managed-install" && manifest.layout === "releases-v1" &&
      typeof manifest.entrypoint?.path === "string" && fs.realpathSync(manifest.entrypoint.path) === fs.realpathSync(piBin);
  } catch {
    return false;
  }
}

function resolveManagedSdkEntry(root: string): string | undefined {
  const current = path.join(root, "current-version");
  if (!isFile(current)) return undefined;
  const version = fs.readFileSync(current, "utf8").trim();
  return resolveCandidate(path.join(root, "releases", version, SDK_RELATIVE_ENTRY));
}

function globalNpmRoot(env: NodeJS.ProcessEnv): string | undefined {
  try {
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    const root = execFileSync(npm, ["root", "-g"], { encoding: "utf8", env, windowsHide: true }).trim();
    return root === "" ? undefined : root;
  } catch {
    return undefined;
  }
}

interface HostOptions {
  argv?: string[];
  env?: NodeJS.ProcessEnv;
}

interface ResolvedHost {
  piBin?: string;
  sdkEntry?: string;
  explicitSdk?: boolean;
}

function resolveHost({ argv = process.argv, env = process.env }: HostOptions = {}): ResolvedHost {
  const explicit = argv[2] || env.PI_SDK;
  if (explicit) {
    if (env.PI_BIN) throw new Error("请只指定 PI_SDK（或 SDK 路径参数）和 PI_BIN 中的一种宿主。");
    const sdkEntry = resolveCandidate(explicit);
    if (!sdkEntry) throw new Error(`显式指定的 PI_SDK 不存在: ${explicit}`);
    return { sdkEntry, explicitSdk: true };
  }

  const piBin = resolvePiBin(env);
  const adjacent = piBin && resolveCandidate(path.join(path.dirname(piBin), SDK_RELATIVE_ENTRY));
  if (adjacent) return { piBin, sdkEntry: adjacent };
  const root = path.resolve(normalizeDir(env.PI_MANAGED_INSTALL_ROOT || path.join(os.homedir(), ".pi", "agent", "install")));
  if (!piBin || ownsManagedLauncher(root, piBin)) {
    const managed = resolveManagedSdkEntry(root);
    if (managed) return { piBin, sdkEntry: managed };
  }
  if (piBin) return { piBin };

  const npmRoot = globalNpmRoot(env);
  return { sdkEntry: npmRoot && resolveCandidate(path.join(npmRoot, PACKAGE_NAME, "dist", "index.js")) };
}

/** Absolute ESM entry of `@earendil-works/pi-coding-agent`. */
export function resolveSdkEntry(options?: HostOptions): string {
  const { sdkEntry, piBin } = resolveHost(options);
  if (sdkEntry) return sdkEntry;
  const detail = piBin ? `无法确认 ${piBin} 对应的 SDK；不会改用其他安装。` : "无法定位 @earendil-works/pi-coding-agent。";
  throw new Error(`${detail} 请取消 PI_BIN 设置并通过 PI_SDK 或脚本参数指定目标安装的 dist/index.js。`);
}

export function readSdkVersion(sdkEntry: string): string {
  const manifest = path.join(path.dirname(sdkEntry), "..", "package.json");
  const pkg: { version?: unknown } | null = JSON.parse(fs.readFileSync(manifest, "utf8"));
  const version = pkg?.version;
  if (typeof version !== "string" || !version) throw new Error(`SDK 缺少版本号: ${manifest}`);
  return version;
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
 * Use the selected executable when no corresponding bundle is available.
 */
export interface PiLaunch {
  launcher: "node+bundle" | "executable";
  sdkEntry?: string;
  cliEntry: string;
  command: string;
  args: string[];
  shell: boolean;
}

export function resolvePiLaunch(options?: HostOptions): PiLaunch | undefined {
  const { sdkEntry, piBin, explicitSdk } = resolveHost(options);
  if (sdkEntry) {
    const cliEntry = path.join(path.dirname(sdkEntry), CLI_RELATIVE_ENTRY);
    if (isFile(cliEntry)) {
      return { launcher: "node+bundle", sdkEntry, cliEntry, command: process.execPath, args: [cliEntry], shell: false };
    }
    if (explicitSdk || !piBin) throw new Error(`选定 SDK 缺少同安装的 CLI: ${cliEntry}`);
  }
  if (!piBin) return undefined;
  return {
    launcher: "executable",
    sdkEntry,
    cliEntry: piBin,
    command: piBin,
    args: [],
    shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(piBin),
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
export function resolvePiPackageEntry(pkg: string, { sdkEntry = resolveSdkEntry() } = {}): string {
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
export function sdkUrl(entry: string): string {
  return pathToFileURL(entry).href;
}
