import path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAccountStatus } from "./credentials.ts";
import { MODEL_CONFIG_PATH, type ImageConfig } from "./model-config.ts";

export async function runAccountSettings(ctx: ExtensionContext, config: ImageConfig | undefined, agentDir: string): Promise<void> {
	if (ctx.mode !== "tui") {
		ctx.ui.notify("请在 Pi TUI 中执行 /login openai-codex 完成认证。", "info");
		return;
	}
	if (!config?.providers.length) {
		ctx.ui.notify(`请先修复模型配置：${MODEL_CONFIG_PATH}\n然后执行 /reload。现有账户凭据不会改变。`, "warning");
		return;
	}
	const labels = config.providers.map(p => `${p.name} (${p.id}) — ${getAccountStatus(p, ctx.modelRegistry).source}`);
	const showPaths = "查看配置与凭据路径";
	const selected = await ctx.ui.select("图片账户设置", [...labels, showPaths]);
	if (selected === undefined) return;
	if (selected === showPaths) {
		ctx.ui.notify(configurationPaths(agentDir), "info");
		return;
	}
	const provider = config.providers[labels.indexOf(selected)];
	if (!provider) return;
	const providerId = provider.auth.providerId;
	const command = `/login ${providerId}`;
	const login = `登录 / 重新认证（填入 ${command}，回车执行）`;
	const details = "查看认证说明与凭据路径";
	const refresh = "刷新账户状态";
	for (;;) {
		const status = getAccountStatus(provider, ctx.modelRegistry);
		const registered = ctx.modelRegistry.getProvider(providerId) !== undefined;
		const source = registered ? status.source : `未注册 Pi provider：${providerId}`;
		const action = await ctx.ui.select(`OpenAI 图片账户（${providerId}）— ${source}`, [
			login, refresh, details, "保持当前设置",
		]);
		if (action === login) {
			if (!registered) {
				ctx.ui.notify(`当前 Pi 未注册 ${providerId}。请先使用包含该 provider 的 Pi 版本或安装相应 provider 扩展，完成后 /reload。`, "warning");
				continue;
			}
			const draft = ctx.ui.getEditorText();
			if (draft.trim() && !await ctx.ui.confirm("替换当前输入？", "将当前输入替换为 Pi 登录命令，不会自动提交。")) continue;
			// Built-in /login is interactive-only, not an extension command. Never send it to the LLM.
			ctx.ui.setEditorText(command);
			ctx.ui.notify("已填入登录命令，按 Enter 打开 Pi 认证流程。完成后重新运行 /image 即可，无需重启；普通 OpenAI / Codex CLI 登录不会自动复用到此账户。", "info");
			return;
		}
		if (action === details) {
			ctx.ui.notify(`此账户复用 Pi provider ${providerId}。\n认证入口：${command}（由 Pi 处理登录、保存及刷新）。\n普通 openai 与 openai-codex 是不同账户配置；不会直接读取 Codex CLI 的 auth.json，也不接受 OpenAI Platform API Key。\n${configurationPaths(agentDir)}`, "info");
			continue;
		}
		if (action === refresh) continue;
		return;
	}
}

function configurationPaths(agentDir: string): string {
	return `模型配置：${MODEL_CONFIG_PATH}\nPi provider 登录凭据：${path.join(agentDir, "auth.json")}\n凭据以明文保存在本地，请勿分享或提交。`;
}
