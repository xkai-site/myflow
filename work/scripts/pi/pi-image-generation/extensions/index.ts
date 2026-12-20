import { setTimeout as sleep } from "node:timers/promises";
import type { ImageContent } from "@earendil-works/pi-ai";
import { BorderedLoader, getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import { cancelImageTask, checkImageResult, findImageArtifact, imageStatus, imageTasks, issueImageTaskId, submitImageTask } from "../src/background/client.ts";
import { active, EXECUTION_TIMEOUT_MS, type TaskStatus } from "../src/background/protocol.ts";
import { inferModelForSingleAccount, isImageCommand, parseImageCommand, resolveImageCommand, usageText } from "../src/command.ts";
import { parseReferenceImagePaths } from "../src/image-files.ts";
import { sanitizeError } from "../src/http.ts";
import { readImageConfig, type ImageConfig, type ImageProviderConfig } from "../src/model-config.ts";
import { formatImageLink } from "../src/preview-link.ts";
import { getAccountStatus, resolveRegistryImageAuth } from "../src/credentials.ts";
import { runAccountSettings } from "../src/account-settings.ts";
import { selectItem, selectParameters } from "../src/tui-options.ts";
import { createResultView } from "../src/result-view.ts";
import type { GeneratedImageEntryData, GenerationOutcome, ResolvedImageCommand } from "../src/types.ts";

const ENTRY_TYPE = "pi-image-generation";
const controller = { submit: submitImageTask, list: imageTasks, status: imageStatus, cancel: cancelImageTask };
type ImageController = typeof controller;

export default function imageGenerationExtension(pi: ExtensionAPI) {
	return registerImageCommands(pi, controller);
}

export async function registerImageCommands(pi: ExtensionAPI, tasks: ImageController) {
	const agentDir = getAgentDir();
	const session = new AbortController();
	let busy = false;
	let config: ImageConfig | undefined;
	let configError: string | undefined;
	try { config = await readImageConfig(); }
	catch (error) { configError = (error as Error).message; }

	pi.registerEntryRenderer<GeneratedImageEntryData>(ENTRY_TYPE, (entry, _options, theme) => {
		const data = entry.data;
		const model = config?.models.find((model) => model.id === data?.model && model.provider === data?.provider);
		return createResultView(data, theme, model?.name);
	});

	async function showTask(record: TaskStatus, ctx: ExtensionContext, prompt = ""): Promise<void> {
		if (record.phase === "succeeded" && record.output) {
			checkImageResult(record, record.output);
			const entry = { ...record.output, provider: record.provider, model: record.model, prompt, createdAt: record.createdAt };
			const registered = ctx.sessionManager.getBranch().some(item => item.type === "custom" && item.customType === ENTRY_TYPE &&
				(item.data as GeneratedImageEntryData | undefined)?.path === entry.path);
			await publishOutcome(pi, ctx, { entries: [entry], texts: [] }, !registered);
			return;
		}
		// 落盘检查只是补充信息，失败时仍须显示原任务 ID 和禁止重发的提示。
		const artifact = record.phase === "submission_unknown" ? await findImageArtifact(record).catch(() => undefined) : undefined;
		if (session.signal.aborted) return;
		const hint = record.phase === "submission_unknown" ? "\n提交结果不明；请检查供应商，不要换 ID 重发。" :
			record.phase === "unreachable" ? "\n图片执行端暂不可达；请稍后查询，不要换 ID 重发。" : "";
		const error = ctx.mode === "tui" && (record.phase === "failed" || record.phase === "submission_unknown" || record.phase === "interrupted");
		ctx.ui.notify(`${record.id} ${record.phase}${record.detail ? `\n${record.detail}` : ""}${hint}${artifact ? `\n可能已落盘（尚未校验）：${artifact}` : ""}`, error ? "error" : "info");
	}

	async function requestCancellation(id: string, ctx: ExtensionContext): Promise<void> {
		await tasks.cancel(agentDir, ctx.cwd, id);
		if (!session.signal.aborted) ctx.ui.notify(`已请求取消 ${id}；这不代表服务商已取消。请查询状态。`, "info");
	}

	async function submit(command: ResolvedImageCommand, images: readonly ImageContent[], ctx: ExtensionContext): Promise<void> {
		const start = (signal: AbortSignal, cancel?: AbortSignal) => tasks.submit(agentDir, ctx.cwd, command, images,
			() => resolveRegistryImageAuth(command.providerConfig, ctx.modelRegistry), command.requestId, signal, cancel);
		if (ctx.mode !== "tui") {
			const task = await start(session.signal);
			ctx.ui.notify(`Image task accepted: ${task.id} (${task.phase})\n/image status ${task.id}`, "info");
			return;
		}
		const teardown = new AbortController();
		const lifetime = AbortSignal.any([session.signal, teardown.signal]);
		let pending: { receipt: Promise<TaskStatus>; escape: AbortSignal } | undefined;
		try {
			const result = await ctx.ui.custom<{ record: TaskStatus } | { error: unknown } | undefined>((tui, theme, _keys, done) => {
				const edit = images.length || command.referencePaths?.length;
				const loader = new BorderedLoader(tui, theme, `${edit ? "正在编辑" : "正在生成"}：${command.modelConfig.name}`);
				const waiting = AbortSignal.any([loader.signal, lifetime]);
				let closed = false;
				const finish: typeof done = value => {
					if (closed || teardown.signal.aborted) return;
					closed = true;
					done(value);
				};
				loader.onAbort = () => finish(undefined);
				session.signal.addEventListener("abort", () => finish(undefined), { once: true, signal: teardown.signal });
				const receipt = Promise.resolve().then(() => {
					waiting.throwIfAborted();
					return start(lifetime, loader.signal);
				});
				pending = { receipt, escape: loader.signal };
				void receipt.then(async record => {
					const deadline = AbortSignal.timeout(EXECUTION_TIMEOUT_MS + 5000);
					const signal = AbortSignal.any([waiting, deadline]);
					try {
						while (active(record.phase)) {
							await sleep(300, undefined, { signal });
							record = await tasks.status(agentDir, ctx.cwd, record.id);
							signal.throwIfAborted();
						}
					} catch (error) {
						if (waiting.aborted) throw error;
						throw new Error(`无法继续等待图片任务 ${record.id}；请用 /image status ${record.id} 查询，不要换 ID 重发。`);
					}
					return { record };
				}).then(finish, error => finish({ error }));
				return loader;
			});
			if (session.signal.aborted) return;
			if (pending?.escape.aborted) {
				ctx.ui.notify("已退出图片生成等待；取消不会撤回服务商已收到的请求。", "info");
				// Escape can race the receipt. Close the UI immediately, but use any late
				// receipt to cancel this task; never publish a late result into the session.
				const reason = pending.escape.reason;
				const task = await pending.receipt.catch(error => {
					if (error !== reason) throw error;
				});
				if (!task || session.signal.aborted) return;
				if (active(task.phase)) {
					try { await requestCancellation(task.id, ctx); }
					catch (error) {
						const detail = error instanceof Error ? `\n${error.message}` : "";
						throw new Error(`未确认取消 ${task.id}；请用 /image status ${task.id} 查询。${detail}`);
					}
				} else ctx.ui.notify(`图片任务 ${task.id} 已结束；请用 /image status ${task.id} 查询结果。`, "info");
				return;
			}
			if (result && "error" in result) throw result.error;
			if (result) await showTask(result.record, ctx, command.prompt);
		} finally { teardown.abort(); }
	}

	async function handle(args: string, images: readonly ImageContent[], ctx: ExtensionContext, wizard: boolean): Promise<void> {
		const input = args.trim();
		try {
			if (["--help", "-h"].includes(input)) { ctx.ui.notify(usageText(config), "info"); return; }
			if (input === "request-id" && ctx.mode !== "tui") {
				ctx.ui.notify(`Image request ID: ${await issueImageTaskId(agentDir, ctx.cwd)}`, "info");
				return;
			}
			if (input === "tasks") {
				const list = await tasks.list(agentDir, ctx.cwd);
				ctx.ui.notify(list.length ? list.slice(0, 30).map(task => `${task.id} ${task.phase} ${task.model}`).join("\n") : "当前项目没有图片任务", "info");
				return;
			}
			const action = /^(status|cancel)\s+(\S+)$/u.exec(input);
			if (action?.[1] === "cancel") { await requestCancellation(action[2], ctx); return; }
			if (action) {
				const record = await tasks.status(agentDir, ctx.cwd, action[2]);
				if (!session.signal.aborted) await showTask(record, ctx);
				return;
			}
			if (input === "status" || input === "cancel" || /^(status|cancel)\s/u.test(input)) throw new Error("用法：/image status ID 或 /image cancel ID");
			if (busy || !ctx.isIdle()) { ctx.ui.notify("当前操作尚未结束，请稍后再使用 /image", "warning"); return; }
			busy = true;
			try {
				if (input === "--settings") { await runAccountSettings(ctx, config, agentDir); return; }
				if (input === "--preview") { await showHistoryPreview(ctx, config); return; }
				if (!config) throw new Error(configError ?? "Image config is unavailable; fix models.jsonc and /reload");
				if (wizard) await runImageWizard(args, ctx, config, agentDir, submit);
				else await runRawImageRequest(`/image ${args}`.trimEnd(), images, ctx, config, agentDir, submit);
			} finally { busy = false; }
		} catch (error) {
			if (!session.signal.aborted) ctx.ui.notify(sanitizeError(error instanceof Error ? error.message : "图片生成失败"), "error");
		}
	}
	pi.registerCommand("image", {
		description: "生成或编辑图片，使用 --settings 管理账户",
		handler: (args, ctx) => handle(args, [], ctx, ctx.mode === "tui"),
	});
	pi.on("session_shutdown", () => { session.abort(); });
	pi.on("input", async (event, ctx) => {
		if (event.source === "extension" || !isImageCommand(event.text)) return { action: "continue" };
		await handle(event.text.slice("/image".length).trim(), event.images ?? [], ctx, false);
		return { action: "handled" };
	});
}

async function showHistoryPreview(ctx: ExtensionContext, config?: ImageConfig): Promise<void> {
	if (ctx.mode !== "tui") throw new Error("/image --preview 仅在 TUI 中可用");
	const byPath = new Map<string, GeneratedImageEntryData>();
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "custom" || entry.customType !== ENTRY_TYPE) continue;
		const data = entry.data as GeneratedImageEntryData | undefined;
		if (typeof data?.path === "string") byPath.set(data.path, data);
	}
	const paths = [...byPath.keys()].reverse();
	if (!paths.length) {
		ctx.ui.notify("当前分支没有已保存的图片", "info");
		return;
	}
	// Do not pass terminal control characters from the session file to the choice UI.
	const labels = paths.map((path, index) => `${index + 1}. ${path.replace(/[\u0000-\u001f\u007f-\u009f]/gu, "�")}`);
	const selected = await ctx.ui.select("校验并预览历史图片", labels);
	if (selected === undefined) return;
	const index = labels.indexOf(selected);
	if (index < 0) return;
	const entry = byPath.get(paths[index]);
	const modelName = config?.models.find(model => model.id === entry?.model && model.provider === entry?.provider)?.name;
	await ctx.ui.custom<void>((_tui, theme, _keys, done) => {
		const view = createResultView(entry, theme, modelName);
		return {
			render: width => view.render(width),
			invalidate: () => view.invalidate(),
			handleInput(input) {
				if (matchesKey(input, "escape") || matchesKey(input, "enter")) done();
			},
		};
	});
}

type Submit = (command: ResolvedImageCommand, images: readonly ImageContent[], ctx: ExtensionContext) => Promise<void>;

async function runImageWizard(args: string, ctx: ExtensionContext, config: ImageConfig, agentDir: string, submit: Submit): Promise<void> {
	let available = await getAvailableProviders(ctx, config, agentDir);
	if (!available.length) {
		ctx.ui.notify("尚未配置图片账户，请先完成账户设置", "warning");
		await runAccountSettings(ctx, config, agentDir);
		available = await getAvailableProviders(ctx, config, agentDir);
		if (!available.length) return;
	}
	const task = await selectItem(ctx, "图片任务", [
		{ key: "generate" as const, name: "生成新图片" },
		{ key: "edit" as const, name: "编辑参考图" },
	]);
	if (!task) return notifyCancelled(ctx);
	const prompt = (await ctx.ui.editor(task.key === "edit" ? "描述需要修改的内容" : "描述要生成的图片", args.trim()))?.trim();
	if (prompt === undefined) return notifyCancelled(ctx);
	if (!prompt) throw new Error("图片提示词不能为空");
	const candidates = config.models.filter((model) => model.enabled !== false && available.some((p) => p.id === model.provider) && model.tasks.includes(task.key));
	if (!candidates.length) throw new Error("当前没有支持此任务的可用模型");
	const provider = await selectItem(ctx, "图片账户", available.filter((p) => candidates.some((m) => m.provider === p.id)).map((p) => ({ ...p, key: p.id })));
	if (!provider) return notifyCancelled(ctx);
	const model = await selectItem(ctx, "图片模型", candidates.filter((m) => m.provider === provider.id), provider.defaultModel);
	if (!model) return notifyCancelled(ctx);
	let referencePaths: string[] | undefined;
	if (task.key === "edit") {
		const paths = await ctx.ui.editor("参考图路径（每行一个，可拖入文件）", "");
		if (paths === undefined) return notifyCancelled(ctx);
		referencePaths = parseReferenceImagePaths(paths);
		if (!referencePaths.length) throw new Error("编辑至少需要一张参考图");
		if (referencePaths.length > model.inputImages.maximum) throw new Error(`Model accepts at most ${model.inputImages.maximum} reference images`);
	}
	const parameters = await selectParameters(ctx, model, task.key);
	if (!parameters) return notifyCancelled(ctx);
	const command = resolveImageCommand({ prompt, ...parameters, referencePaths, help: false }, model, 0, config);
	await submit(command, [], ctx);
}

async function runRawImageRequest(text: string, images: readonly ImageContent[], ctx: ExtensionContext, config: ImageConfig, agentDir: string, submit: Submit): Promise<void> {
	const parsed = parseImageCommand(text, config);
	if (parsed.help || !parsed.prompt) { ctx.ui.notify(usageText(config), parsed.help ? "info" : "warning"); return; }
	let model = parsed.modelKey ? config.models.find((m) => m.key === parsed.modelKey) : undefined;
	// Explicit selectors can fail parameter validation even before account-status lookup.
	let command = model ? resolveImageCommand(parsed, model, images.length, config) : undefined;
	if (!command) {
		const available = await getAvailableProviders(ctx, config, agentDir);
		model = inferModelForSingleAccount(config, available.map((p) => p.id));
		if (!model) throw new Error(available.length ? "Multiple image accounts configured; specify a model key from /image --help" : "No image account configured");
		command = resolveImageCommand(parsed, model, images.length, config);
	}
	await submit(command, images, ctx);
}

async function getAvailableProviders(ctx: ExtensionContext, config: ImageConfig, agentDir: string): Promise<ImageProviderConfig[]> {
	const statuses = await Promise.all(config.providers.map((provider) => getAccountStatus(provider, agentDir, ctx.modelRegistry)));
	for (const [index, status] of statuses.entries()) {
		if (status.error) ctx.ui.notify(`${config.providers[index].name}: ${status.error}`, "warning");
	}
	return config.providers.filter((_provider, index) => statuses[index].configured);
}
function notifyCancelled(ctx: ExtensionContext): void { ctx.ui.notify("已取消图片生成", "info"); }
export async function publishOutcome(pi: ExtensionAPI, ctx: ExtensionContext, outcome: GenerationOutcome, append = true): Promise<void> {
	if (append) for (const entry of outcome.entries) pi.appendEntry(ENTRY_TYPE, entry);
	// TUI renders the original link in the session entry; non-TUI consumers need plain URLs.
	const links = ctx.mode !== "tui" && outcome.entries.length
		? `\n\nOpen original image(s) (open manually):\n${outcome.entries.map((entry) => formatImageLink(entry.path)).join("\n")}` : "";
	ctx.ui.notify(ctx.mode === "tui" ? `已保存 ${outcome.entries.length} 张图片` : `Saved ${outcome.entries.length} image(s):\n${outcome.entries.map((entry) => entry.path).join("\n")}${links}`, "info");
}
