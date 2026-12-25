import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import lockfile from "proper-lockfile";
import { resolveImageAuth, type ImageAccount, type ResolvedImageAuth } from "../src/credentials.ts";
import { privateDir } from "../src/background/state.ts";

const account: ImageAccount = { auth: { type: "provider", providerId: "openai-codex" } };
const id = account.auth.providerId;

export interface DeviceLogin {
	onDeviceCode(code: { verificationUri: string; userCode: string }): void;
	signal?: AbortSignal;
	replace?: boolean;
}

export interface ImageAuthClient {
	status(): Promise<{ configured: boolean }>;
	login(options: DeviceLogin): Promise<void>;
	resolve(signal?: AbortSignal): Promise<ResolvedImageAuth>;
	dispose(): Promise<void>;
}

export async function imageProfile(): Promise<string> {
	const dir = join(homedir(), ".image");
	await privateDir(dir, true);
	return dir;
}

// SDK 只在新建时设置权限。不要沿链接写入其他账户库，也不要沿用公开可读的文件。
async function checkStorage(authPath: string) {
	const file = await lstat(authPath).catch(error => {
		if (error.code !== "ENOENT") throw error;
	});
	if (file && (!file.isFile() || file.nlink !== 1 || (process.getuid && (file.uid !== process.getuid() || (file.mode & 0o077) !== 0)))) {
		throw new Error("Invalid storage");
	}
}

function checkCancelled(signal: AbortSignal) {
	if (signal.aborted) throw new DOMException("图片账户操作已取消。", "AbortError");
}

async function loginDevice(runtime: ModelRuntime, signal: AbortSignal, options: DeviceLogin) {
	try {
		await runtime.login(id, "oauth", {
			signal,
			async prompt(prompt) {
				if (prompt.type === "select" && prompt.options.some(item => item.id === "device_code")) return "device_code";
				throw new Error("Device login unavailable");
			},
			notify(event) {
				if (signal.aborted || event.type !== "device_code") return;
				// 设备代码来自服务端，不能让终端解释其中的控制序列。
				if (typeof event.userCode !== "string" || !/^[\x20-\x7e]{1,64}$/u.test(event.userCode)) {
					throw new Error("Invalid device code");
				}
				options.onDeviceCode({ verificationUri: event.verificationUri, userCode: event.userCode });
			},
		});
	} catch (error) {
		// SDK 的同步错误本身携带完整凭据，不能透传或作为 cause。
		const { CredentialSynchronizationError } = await import("@earendil-works/pi-coding-agent");
		if (error instanceof CredentialSynchronizationError) throw new Error("登录凭据已保存，但状态同步失败。请重新查询账户。");
		checkCancelled(signal);
		throw new Error("独立图片账户登录失败，请检查设备代码登录权限、网络和本地凭据文件。");
	}
}

export async function createImageAuth(): Promise<ImageAuthClient> {
	const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
	let dir: string;
	let runtime: ModelRuntime;
	try {
		dir = await imageProfile();
		const authPath = join(dir, "auth.json");
		await checkStorage(authPath);
		runtime = await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
	} catch {
		throw new Error("无法打开独立图片账户，请检查 ~/.image 目录和 auth.json 的权限。");
	}
	const lifetime = new AbortController();

	// 未加载模型目录时同步状态快照不完整；只枚举元数据，不执行密钥命令或触发刷新。
	async function status(signal = lifetime.signal) {
		try {
			const entries = await runtime.listCredentials({ signal });
			const entry = entries.find(item => item.providerId === id);
			if (entry && entry.type !== "oauth") throw new Error("Unsupported credential");
			return { configured: !!entry };
		} catch {
			checkCancelled(signal);
			throw new Error("无法读取独立图片账户，请检查 ~/.image/auth.json 中的 openai-codex OAuth 配置。");
		}
	}

	let pendingLogin: Promise<void> | undefined;
	async function login(options: DeviceLogin) {
		if (pendingLogin) throw new Error("图片账户正在登录。");
		pendingLogin = loginWithLock(options);
		try {
			await pendingLogin;
		} finally {
			pendingLogin = undefined;
		}
	}

	async function loginWithLock(options: DeviceLogin) {
		const lockLost = new AbortController();
		const signal = AbortSignal.any([lifetime.signal, lockLost.signal, ...(options.signal ? [options.signal] : [])]);
		checkCancelled(signal);
		// SDK 串行化凭据写入，但不覆盖交互前的检查。两个首次登录不能互相覆盖。
		const release = await lockfile.lock(dir, {
			lockfilePath: join(dir, "login.lock"),
			onCompromised: () => lockLost.abort(),
		}).catch(() => { throw new Error("无法锁定图片账户，请检查权限或等待其他登录完成。"); });
		try {
			if ((await status(signal)).configured && !options.replace) {
				throw new Error("已有独立图片账户；如需重新登录，请明确允许替换。");
			}
			await loginDevice(runtime, signal, options);
		} finally {
			await release().catch(() => { throw new Error("无法释放图片账户登录锁，请稍后检查账户状态。"); });
		}
	}

	async function resolve(signal?: AbortSignal) {
		const request = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
		if (!(await status(request)).configured) throw new Error("请先登录独立图片账户。");
		try {
			return await resolveImageAuth(account, {
				getProvider: provider => runtime.getProvider(provider),
				// 显式要求刷新结果也满足 SDK 的五分钟有效期窗口。
				getProviderAuth: provider => runtime.getAuth(provider, { signal: request, minOAuthValidityMs: 300_000 }),
			});
		} catch (error) {
			checkCancelled(request);
			throw error;
		}
	}

	return {
		status: () => status(),
		login,
		resolve,
		async dispose() {
			lifetime.abort();
			// 登录结果由调用者处理；退出前等登录锁释放和已开始的轮换写完。
			await Promise.all([pendingLogin?.catch(() => {}), runtime.dispose()]);
		},
	};
}
