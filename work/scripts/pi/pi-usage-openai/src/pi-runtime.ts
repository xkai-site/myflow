import { createHash } from "node:crypto";
import { accessSync, closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, type BigIntStats } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { PROVIDER, usageAuth } from "../extensions/usage-service.ts";
import type { Config } from "./state.ts";

const MIN_NODE_VERSION = [24, 5, 0] as const;
export type SDK = typeof import("@earendil-works/pi-coding-agent");
type RuntimeSDK = Pick<SDK, "ModelRuntime">;
type RegistrySDK = RuntimeSDK & Pick<SDK, "ModelRegistry">;
export interface Profile {
  authPath: string;
  sdkEntry: string;
  sdkVersion: string;
  dir: string;
  modelsPath?: string;
}
export class WarmupProfileError extends Error {}

type RuntimeFiles = {
  credentials?: { store?: { authPath?: unknown; storage?: { authPath?: unknown } } };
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
  if (!isAbsolute(path)) throw new WarmupProfileError("Pi 认证路径必须是绝对路径。");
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

function validSdkVersion(version: unknown): version is string {
  // Pi 在自身包版本缺失时会导出 0.0.0；两端都读到占位符不能证明版本一致。
  return typeof version === "string" && version !== "0.0.0" &&
    /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[\da-z-]+(?:\.[\da-z-]+)*)?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i.test(version);
}

function resolveSdkEntry(entry: string): string {
  if (!isAbsolute(entry) || !statSync(entry).isFile()) throw new WarmupProfileError("无法确认后台使用的 Pi SDK 路径。");
  return realpathSync.native(entry);
}

function registryRuntime(sdk: RegistrySDK, registry: ModelRegistry): ModelRuntime {
  const { runtime } = registry as unknown as { runtime?: ModelRuntime };
  if (!(registry instanceof sdk.ModelRegistry) || !(runtime instanceof sdk.ModelRuntime)) {
    throw new WarmupProfileError("无法确认当前 Pi 的实际认证作用域。");
  }
  return runtime;
}

function unsupportedStorage(): WarmupProfileError {
  return new WarmupProfileError("后台不支持自定义、内存或只读认证存储。");
}

function fileStore(sdk: RuntimeSDK, runtime: ModelRuntime) {
  if (!(runtime instanceof sdk.ModelRuntime)) throw unsupportedStorage();
  const store = (runtime as unknown as RuntimeFiles).credentials?.store;
  const storage = store?.storage;
  const authPath = store?.authPath;
  if (!store || !storage || typeof authPath !== "string" || !isAbsolute(authPath) || authPath !== storage.authPath) {
    throw unsupportedStorage();
  }
  return { store, storage, authPath };
}

async function nativeAuthPath(sdk: RuntimeSDK, runtime: ModelRuntime, expectedPath?: string): Promise<string> {
  // CLI bundle 与独立 SDK 的类身份不同；各自用空的原生文件存储作参照，不用真实凭据做探针。
  const probeDir = mkdtempSync(join(tmpdir(), "pi-usage-openai-auth-"));
  try {
    const probePath = join(probeDir, "auth.json");
    const probe = await sdk.ModelRuntime.create({
      authPath: probePath, modelsPath: null, refreshOnCreate: false, allowModelNetwork: false,
    });
    const native = fileStore(sdk, probe);
    const store = Object.getPrototypeOf(native.store);
    const backend = Object.getPrototypeOf(native.storage);
    const actual = fileStore(sdk, runtime);
    if (native.authPath !== probePath || typeof store?.modify !== "function" || typeof runtime.settleCredentialWrites !== "function" ||
        typeof backend?.withLock !== "function" || typeof backend?.withLockAsync !== "function" ||
        Object.getPrototypeOf(actual.store) !== store || Object.getPrototypeOf(actual.storage) !== backend) {
      throw unsupportedStorage();
    }
    // 管理界面允许尚未登录；授权与 Worker 都必须使用已存在的同一认证文件。
    return checkAuthPath(actual.authPath, expectedPath);
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
}

function checkAuthPath(path: string, expectedPath?: string): string {
  const authPath = fileAuthPath(path, expectedPath === undefined);
  if (expectedPath !== undefined) {
    if (authPath !== expectedPath) throw new WarmupProfileError("Pi 认证存储已变更。");
    accessSync(authPath, constants.R_OK | constants.W_OK);
    accessSync(dirname(authPath), constants.W_OK); // Pi 在认证文件旁创建锁。
  }
  return authPath;
}

export async function hostProfile(sdk: RegistrySDK & Pick<SDK, "getPackageDir" | "VERSION">, registry: ModelRegistry): Promise<Profile> {
  if (process.versions.bun || process.versions.deno || !supportsNodeVersion(process.versions.node)) {
    throw new WarmupProfileError(`后台需要 Node.js ${MIN_NODE_VERSION.join(".")} 或更高版本运行的 Pi npm 宿主。`);
  }
  const sdkVersion = sdk.VERSION;
  if (!validSdkVersion(sdkVersion)) throw new WarmupProfileError("无法确认当前 Pi SDK 版本。");
  const sdkEntry = resolveSdkEntry(join(sdk.getPackageDir(), "dist", "index.js"));
  const runtime = registryRuntime(sdk, registry);
  const authPath = await nativeAuthPath(sdk, runtime);
  return { authPath, sdkEntry, sdkVersion, dir: stateDir(authPath), modelsPath: (runtime as unknown as RuntimeFiles).modelsPath };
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

export async function approvedIdentity(profile: Profile, sdk: RegistrySDK, registry: ModelRegistry) {
  const live = registryRuntime(sdk, registry);
  const { authPath, modelsPath } = profile;
  if (registry.getRegisteredProviderConfig(PROVIDER) || registry.getRegisteredNativeProvider(PROVIDER) ||
      overridesRequest(live as unknown as RuntimeConfig) || (live as unknown as RuntimeFiles).modelsPath !== modelsPath ||
      (modelsPath !== undefined && !isAbsolute(modelsPath))) {
    throw new Error("后台不支持自定义 openai-codex 模型或认证配置。");
  }
  await nativeAuthPath(sdk, live, authPath);
  const models = modelsSnapshot(modelsPath);
  const runtime = await sdk.ModelRuntime.create({ authPath, modelsPath: modelsPath ?? null, refreshOnCreate: false, allowModelNetwork: false });
  try {
    await nativeAuthPath(sdk, runtime, authPath);
    if (runtime.getError() || (runtime as unknown as RuntimeFiles).modelsPath !== modelsPath || overridesRequest(runtime as unknown as RuntimeConfig)) {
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

export async function loadWorkerRuntime(authPath: string, sdkEntry: string, sdkVersion: string) {
  if (fileAuthPath(authPath) !== authPath || resolveSdkEntry(sdkEntry) !== sdkEntry) {
    throw new Error("后台的认证路径或 SDK 路径无效。");
  }
  const sdk = await import(pathToFileURL(sdkEntry).href) as SDK;
  if (!validSdkVersion(sdkVersion) || sdk.VERSION !== sdkVersion) throw new Error("后台 SDK 版本与宿主不一致或无效。");
  // 目标 Provider 已排除会影响请求的覆盖；独立运行只使用 Pi 的内建物理模型。
  const runtime = await sdk.ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
  try {
    await nativeAuthPath(sdk, runtime, authPath);
    if (typeof runtime.getPhysicalModel !== "function" || typeof runtime.completeSimple !== "function" ||
        runtime.getError() || (runtime as unknown as RuntimeFiles).modelsPath !== undefined || overridesRequest(runtime as unknown as RuntimeConfig)) {
      throw new Error("后台无法确认只使用 Pi 内建模型和认证。");
    }
    return runtime;
  } catch (error) {
    await runtime.settleCredentialWrites();
    throw error;
  }
}
