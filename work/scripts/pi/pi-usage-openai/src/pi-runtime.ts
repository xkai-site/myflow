import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, type BigIntStats } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { PROVIDER, usageAuth } from "../extensions/usage-service.ts";
import type { Config } from "./state.ts";

export const SDK_VERSION = "1.9.0";
const MIN_NODE_VERSION = [24, 5, 0] as const;
export type SDK = typeof import("@earendil-works/pi-coding-agent");
export interface Profile {
  authPath: string;
  sdkEntry: string;
  dir: string;
  modelsPath?: string;
}
export class WarmupProfileError extends Error {}

type RuntimeFiles = {
  credentials: { store: { authPath?: string; storage?: { authPath?: string } } };
  modelsPath?: string;
};

export function modelsSnapshot(path?: string): Config["models"] {
  if (!path) return undefined;
  const digest = createHash("sha256");
  try {
    digest.update("present\0").update(readFileSync(path));
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    return { path, digest: createHash("sha256").update("missing").digest("hex") };
  }
  return { path, digest: digest.digest("hex") };
}

export function sameModels(models?: Config["models"]): boolean {
  return models === undefined || modelsSnapshot(models.path)?.digest === models.digest;
}

export function stateDir(authPath: string): string {
  const key = createHash("sha256").update(process.platform === "win32" ? authPath.toLowerCase() : authPath).digest("hex").slice(0, 16);
  return join(dirname(authPath), `pi-usage-openai-${key}`);
}

export function fileAuthPath(path: string, allowMissing = false): string {
  let stat;
  try { stat = lstatSync(path); } catch (error) {
    if (allowMissing && error instanceof Error && "code" in error && error.code === "ENOENT") {
      return join(realpathSync.native(dirname(path)), basename(path));
    }
    throw error;
  }
  if (!stat.isFile() || stat.nlink !== 1) {
    throw new WarmupProfileError("后台仅支持普通的 Pi 文件认证存储（不支持 auth 文件链接）。");
  }
  return realpathSync.native(path);
}

function authFileRevision(stat: BigIntStats): string | undefined {
  if (!stat.isFile() || stat.nlink !== 1n) return undefined;
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

// 仅在准备发送时比较文件快照，不解析、写入或记录凭据；OAuth 仍完全由 Pi 管理。
export function authFileSnapshot(path: string): string | undefined {
  const options = { bigint: true } as const;
  try {
    const revision = authFileRevision(lstatSync(path, options));
    if (revision === undefined || realpathSync.native(path) !== path) return undefined;
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      if (authFileRevision(fstatSync(fd, options)) !== revision) return undefined;
      const digest = createHash("sha256").update(readFileSync(fd)).digest("hex");
      // 旧字节可能已读出，但文件在读完前被原位改写，或路径已指向另一个文件。
      if (authFileRevision(fstatSync(fd, options)) !== revision || realpathSync.native(path) !== path ||
          authFileRevision(lstatSync(path, options)) !== revision) return undefined;
      return `${revision}:${digest}`;
    } finally { closeSync(fd); }
  } catch { return undefined; }
}

export function supportsNodeVersion(version: string): boolean {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return false;
  const parts = version.split(".").map(Number);
  for (const [index, minimum] of MIN_NODE_VERSION.entries()) {
    if (parts[index] !== minimum) return parts[index] > minimum;
  }
  return true;
}

export async function hostProfile(sdk: Pick<SDK, "getPackageDir" | "VERSION" | "ModelRuntime" | "ModelRegistry">, registry: ModelRegistry): Promise<Profile> {
  if (sdk.VERSION !== SDK_VERSION || process.versions.bun || process.versions.deno || !supportsNodeVersion(process.versions.node)) {
    throw new WarmupProfileError(`后台需要 Node.js ${MIN_NODE_VERSION.join(".")} 或更高版本运行的 Pi ${SDK_VERSION} npm 宿主。`);
  }
  const { runtime } = registry as unknown as { runtime?: ModelRuntime };
  if (!(registry instanceof sdk.ModelRegistry) || !(runtime instanceof sdk.ModelRuntime)) {
    throw new WarmupProfileError("无法确认当前 Pi 的实际认证作用域。");
  }
  const sdkEntry = realpathSync.native(join(sdk.getPackageDir(), "dist", "index.js"));
  const { credentials: { store }, modelsPath } = runtime as unknown as RuntimeFiles;
  const unsupportedStorage = () => new WarmupProfileError("后台不支持自定义、内存或只读认证存储。");
  if (!store.authPath || !isAbsolute(store.authPath) || store.authPath !== store.storage?.authPath) {
    throw unsupportedStorage();
  }
  // Pi 的 CLI bundle 与独立 SDK 各有一套类。用同一宿主创建空的原生文件存储作为参照，
  // 不按类名或字段猜测，也不为核验读写现有凭据。
  const probeDir = mkdtempSync(join(tmpdir(), "pi-usage-openai-auth-"));
  try {
    const probe = await sdk.ModelRuntime.create({
      authPath: join(probeDir, "auth.json"), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false,
    });
    const native = (probe as unknown as RuntimeFiles).credentials.store;
    if (Object.getPrototypeOf(store) !== Object.getPrototypeOf(native) ||
        Object.getPrototypeOf(store.storage) !== Object.getPrototypeOf(native.storage)) {
      throw unsupportedStorage();
    }
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
  const authPath = fileAuthPath(store.authPath, true);
  return { authPath, sdkEntry, dir: stateDir(authPath), modelsPath };
}

export function runtimeAuth(runtime: ModelRuntime, signal = AbortSignal.timeout(20_000)) {
  return usageAuth({
    getProviderAuth: (provider) => runtime.getAuth(provider, { signal }),
    getRegisteredNativeProvider: (provider) => runtime.getRegisteredNativeProvider(provider),
    getRegisteredProviderConfig: (provider) => runtime.getRegisteredProviderConfig(provider),
  });
}

type RuntimeConfig = { config: { getProvider(id: string): { modelOverrides?: Record<string, object> } | undefined } };

function overridesRequest(runtime: RuntimeConfig): boolean {
  const provider = runtime.config.getProvider(PROVIDER);
  // 本地成本展示不影响请求；后台忽略它，仍使用内建模型和认证。
  return provider !== undefined && (Object.keys(provider).some((key) => key !== "modelOverrides") ||
    Object.values(provider.modelOverrides ?? {}).some((model) => Object.keys(model).some((key) => key !== "cost")));
}

export async function approvedIdentity(profile: Profile, sdk: Pick<SDK, "ModelRuntime">, registry: ModelRegistry) {
  const live = registry as unknown as { runtime: RuntimeConfig };
  if (registry.getRegisteredProviderConfig(PROVIDER) || registry.getRegisteredNativeProvider(PROVIDER) ||
      overridesRequest(live.runtime) || (profile.modelsPath && !isAbsolute(profile.modelsPath))) {
    throw new Error("后台不支持自定义 openai-codex 模型或认证配置。");
  }
  if (fileAuthPath(profile.authPath) !== profile.authPath) throw new Error("Pi 认证存储已变更。");
  const models = modelsSnapshot(profile.modelsPath);
  const runtime = await sdk.ModelRuntime.create({ authPath: profile.authPath, modelsPath: profile.modelsPath ?? null, refreshOnCreate: false, allowModelNetwork: false });
  try {
    if (runtime.getError() || overridesRequest(runtime as unknown as RuntimeConfig)) {
      throw new Error("后台不支持自定义 openai-codex 模型或认证配置。");
    }
    const host = await usageAuth(registry);
    const worker = await runtimeAuth(runtime);
    if (host.account !== worker.account || !sameModels(models)) throw new Error("独立进程无法继承当前账号或模型配置。");
    return { account: host.account, models };
  } finally {
    await runtime.settleCredentialWrites();
  }
}

export async function loadWorkerRuntime(authPath: string, sdkEntry: string) {
  if (fileAuthPath(authPath) !== authPath || !isAbsolute(sdkEntry)) throw new Error("后台的认证路径或 SDK 路径无效。");
  const sdk = await import(pathToFileURL(sdkEntry).href) as SDK;
  if (sdk.VERSION !== SDK_VERSION) throw new Error("后台 SDK 版本不兼容。");
  // 目标 Provider 已排除会影响请求的覆盖；独立运行只使用 Pi 的内建物理模型。
  return sdk.ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
}
