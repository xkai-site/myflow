export interface ImageAccount {
	auth: { type: "provider"; providerId: "openai-codex" };
}

export interface AuthRegistry extends ImageAuthSource {
	getProviderAuthStatus(id: string): { configured: boolean };
}

export interface ImageAuthSource {
	getProvider(id: string): { baseUrl?: string } | undefined;
	getProviderAuth(id: string): Promise<{ auth: { apiKey?: string; baseUrl?: string; headers?: Record<string, string | null> } } | undefined>;
}
export interface ImageAccountStatus { configured: boolean; source: string; error?: string }
export interface ResolvedImageAuth { apiKey: string; baseUrl: string; headers?: Record<string, string | null> }

export function getAccountStatus(provider: ImageAccount, registry: AuthRegistry): ImageAccountStatus {
	const id = provider.auth.providerId;
	try {
		const configured = registry.getProvider(id) !== undefined && registry.getProviderAuthStatus(id).configured;
		return { configured, source: configured ? `已有 Pi provider：${id}` : "未配置" };
	} catch {
		return { configured: false, source: "配置错误", error: "无法读取此图片账户，请检查 Pi provider 配置。" };
	}
}

export async function resolveImageAuth(provider: ImageAccount, source: ImageAuthSource): Promise<ResolvedImageAuth> {
	const id = provider.auth.providerId;
	let registered: ReturnType<ImageAuthSource["getProvider"]>;
	let resolution: Awaited<ReturnType<ImageAuthSource["getProviderAuth"]>>;
	try {
		registered = source.getProvider(id);
		if (registered) resolution = await source.getProviderAuth(id);
	} catch {
		throw new Error(`Cannot resolve ${id} credentials. Update its login/configuration and retry.`);
	}
	if (!registered) throw new Error(`Configure and authenticate the required Pi provider ${id} through its own extension or settings.`);
	if (!resolution?.auth.apiKey) throw new Error(`No credential for ${id}; configure the account and retry.`);
	const baseUrl = resolution.auth.baseUrl ?? registered.baseUrl;
	if (!baseUrl) throw new Error("Image authentication provider has no base URL");
	return { apiKey: resolution.auth.apiKey, baseUrl: requireImageEndpoint(baseUrl), headers: resolution.auth.headers };
}

export function requireImageEndpoint(value: string): string {
	let url: URL;
	try { url = new URL(value); } catch { throw new Error("Invalid image service endpoint"); }
	if (url.origin !== "https://chatgpt.com" || url.username || url.password || url.search || url.hash) {
		throw new Error("Image credentials may only be sent to the supported official HTTPS service endpoint");
	}
	const endpointPath = url.pathname.replace(/\/+$/, "");
	if (!["/backend-api", "/backend-api/codex"].includes(endpointPath)) throw new Error("Unsupported Codex endpoint path");
	return "https://chatgpt.com/backend-api/codex";
}
