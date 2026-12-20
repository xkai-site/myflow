import { fileURLToPath } from "node:url";
import path from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
import { drainVideoExecutor, lookupVideoTaskStatus, sendVideoAction, videoTaskSnapshot } from "../src/background/client.ts";
import { isLocalId, newTaskId, type TaskRecord } from "../src/background/protocol.ts";
import { isVideoCommand, parseVideoCommand, resolveParameters, usageText, validateImageCount, validatePrompt } from "../src/command.ts";
import { getVideoConfigPath, isProviderConfigured, readVideoConfig } from "../src/config.ts";
import { ensureVideoConfig, runVideoConfigUi } from "../src/config-ui.ts";
import { sanitizeError } from "../src/http.ts";
import { formatVideoLink } from "../src/preview-link.ts";
import type { GeneratedVideoEntryData, GenerationOutcome, VideoGenerationConfig, VideoModelConfig, VideoTaskType } from "../src/types.ts";
import { isGeneratedVideoPath, parseImagePaths } from "../src/video-files.ts";

const ENTRY_TYPE = "pi-video-generation";
const TEMPLATE_PATH = fileURLToPath(new URL("../model.json", import.meta.url));
const TASK_LABELS: Record<VideoTaskType, string> = {
	t2v: "Text to video", i2v: "Image to video — exactly one first frame", r2v: "Reference images to video — one or more images",
};

export default function videoGenerationExtension(pi: ExtensionAPI) {
	pi.registerEntryRenderer<GeneratedVideoEntryData>(ENTRY_TYPE, (entry, _options, theme) => {
		const data = entry.data;
		const container = new Container();
		if (!data || typeof data.path !== "string" || !path.isAbsolute(data.path) || !isGeneratedVideoPath(data.path)) {
			container.addChild(new Text(theme.fg("error", "Generated video entry has an invalid path"), 0, 0));
			return container;
		}
		container.addChild(new Text(theme.fg("success", `${data.provider}/${data.model} · ${data.task}`) + "\n" +
			theme.fg("dim", `task ${data.taskId}`) + "\n" + theme.fg("accent", data.path), 0, 0));
		container.addChild({
			render: width => new Text(`Open original video (Ctrl+click in supported terminals; otherwise copy URL):\n${formatVideoLink(data.path, theme)}`, 0, 0).render(width),
			invalidate() {},
		});
		return container;
	});

	async function handle(text: string, ctx: ExtensionContext, wizard: boolean): Promise<void> {
		try {
			const args = text.slice("/video".length).trim();
			if (wizard && args && !/^(?:t2v|i2v|r2v|tasks|config|resume|cancel|drain|status|help|--help|-h)(?:\s|$)/u.test(args)) {
				await runWizard(args, ctx);
				return;
			}
			if (wizard && !args) {
				await runWizard("", ctx);
				return;
			}
			const command = parseVideoCommand(text);
			if (command.operation === "config") {
				await runVideoConfigUi(getAgentDir(), TEMPLATE_PATH, ctx);
			} else if (command.operation === "drain") {
				const draining = await drainVideoExecutor(getAgentDir());
				ctx.ui.notify(draining ? "Video executor will stop after its accepted tasks finish. Do not submit before updating." : "No live video executor", "info");
			} else if (command.operation === "tasks" || command.operation === "status") {
				await showTasks(pi, ctx, command.taskId);
			} else if (command.operation === "resume" || command.operation === "cancel") {
				const record = await sendVideoAction(getAgentDir(), { action: command.operation, cwd: ctx.cwd, id: command.taskId! });
				showRecord(pi, ctx, record);
			} else if (command.operation === "help" || !command.prompt) {
				ctx.ui.notify(usageText(), "info");
			} else {
				const config = await readVideoConfig(getVideoConfigPath(getAgentDir()));
				if (!config) throw new Error("Video configuration is missing. Run /video config");
				const models = configuredModels(config).filter(model => (!command.task || command.task === model.task) && (!command.model || command.model === model.id));
				if (!models.length) throw new Error("No configured video model matches the requested task/model");
				if (models.length > 1) throw new Error("Multiple video models match; specify task and --model explicitly");
				await submit(ctx, models[0], command.prompt, command.images, command.parameters, command.requestId);
			}
		} catch (error) {
			ctx.ui.notify(sanitizeError(error instanceof Error ? error.message : "Video request failed"), "error");
		}
	}

	pi.registerCommand("video", { description: "Submit, inspect or cancel video tasks", handler: (args, ctx) => handle(`/video ${args}`, ctx, ctx.mode === "tui") });
	pi.on("input", async (event, ctx) => {
		if (!isVideoCommand(event.text)) return { action: "continue" };
		await handle(event.text, ctx, ctx.mode === "tui");
		return { action: "handled" };
	});
}

async function submit(ctx: ExtensionContext, model: VideoModelConfig, prompt: string, images: string[], parameters: Record<string, string>, requestId = newTaskId()): Promise<void> {
	validatePrompt(prompt, model);
	validateImageCount(images.length, model);
	resolveParameters(model.parameters, parameters);
	if (!isLocalId(requestId)) throw new Error("Invalid --request-id; expected a base36 timestamp and a UUID without hyphens");
	const record = await sendVideoAction(getAgentDir(), { action: "submit", id: requestId, cwd: ctx.cwd, providerId: model.provider,
		modelId: model.id, task: model.task, prompt, images, parameters });
	ctx.ui.notify(`Video task accepted: ${record.id}\n/video status ${record.id}`, "info");
}

async function runWizard(initialPrompt: string, ctx: ExtensionContext): Promise<void> {
	const config = await ensureVideoConfig(getAgentDir(), TEMPLATE_PATH, ctx);
	const models = config && configuredModels(config);
	if (!models?.length) {
		ctx.ui.notify("No configured video provider. Run /video config", "warning");
		return;
	}
	const initial = await ctx.ui.editor("Video prompt", initialPrompt);
	if (initial === undefined) return;
	let prompt = initial.trim();
	if (!prompt) throw new Error("Video prompt must not be empty");
	const tasks = [...new Set(models.map(model => model.task))];
	const task = await choose(ctx, "Video task", tasks, value => TASK_LABELS[value]);
	if (!task) return;
	const model = await choose(ctx, "Video model", models.filter(item => item.task === task), item => `${item.provider}/${item.name}`);
	if (!model) return;
	let images: string[] = [];
	if (task !== "t2v") {
		const input = await ctx.ui.editor(task === "i2v" ? "First-frame image — paste or drag exactly one path" :
			`Reference images — one path per line, ${model.inputImages.minimum}-${model.inputImages.maximum}`, "");
		if (input === undefined) return;
		images = parseImagePaths(input);
		validateImageCount(images.length, model);
		if (task === "r2v" && model.referenceLabelTemplate) {
			const rows = images.map((image, index) => `${model.referenceLabelTemplate!.replace("{index}", String(index + 1))}: ${image}`);
			const edited = await ctx.ui.editor(`Reference mapping\n${rows.join("\n")}\nEdit prompt if needed`, prompt);
			if (edited === undefined) return;
			prompt = edited.trim();
			if (!prompt) throw new Error("Video prompt must not be empty");
		}
	}
	const parameters = await selectModelParameters(model, ctx);
	if (!parameters) return;
	const resolved = resolveParameters(model.parameters, parameters);
	const confirmed = await ctx.ui.confirm("Generate video?", [`${model.provider}/${model.name}`, `Task: ${task}`, `Images: ${images.length}`,
		...Object.entries(resolved).map(([key, value]) => `${key}: ${value}`)].join("\n"));
	if (confirmed) await submit(ctx, model, prompt, images, parameters);
}

async function showTasks(pi: ExtensionAPI, ctx: ExtensionContext, id?: string): Promise<void> {
	if (id) {
		const { record, ambiguous } = await lookupVideoTaskStatus(getAgentDir(), ctx.cwd, id);
		if (!record) ctx.ui.notify(`No video task found: ${id}`, "warning");
		else if ("id" in record) {
			if (ambiguous) ctx.ui.notify(`Provider task ID ${id} matches multiple video tasks. Showing the latest (${record.id}); use a local task ID to cancel or resume.`, "warning");
			showRecord(pi, ctx, record);
		} else ctx.ui.notify(`Legacy task ${id}; use /video resume ${id} to query the provider`, "info");
		return;
	}
	const { tasks, legacy } = await videoTaskSnapshot(getAgentDir(), ctx.cwd);
	const rows = [...tasks.map(item => ({ text: formatStatus(item), record: item })),
		...legacy.map(item => ({ text: `${item.taskId} · ${item.providerId}/${item.modelId} · legacy ${item.status}`, record: undefined }))];
	if (rows.length === 0) {
		ctx.ui.notify("No video tasks in this project", "info");
	} else if (ctx.mode !== "tui") {
		ctx.ui.notify(rows.map(row => row.text).join("\n"), "info");
	} else {
		const row = await choose(ctx, "Video tasks — select to view", rows, item => item.text, false);
		if (row?.record) showRecord(pi, ctx, row.record);
		else if (row) ctx.ui.notify(`${row.text}\nUse /video resume <task-id> to query a legacy task`, "info");
	}
}

function formatStatus(record: TaskRecord): string {
	return `${record.id} · ${record.modelId} · ${record.phase}${record.remoteId ? ` · provider task ${record.remoteId}` : ""}`;
}

function showRecord(pi: ExtensionAPI, ctx: ExtensionContext, record: TaskRecord): void {
	if (record.entry && record.phase === "succeeded") {
		const seen = ctx.sessionManager.getEntries().some(entry => entry.type === "custom" && entry.customType === ENTRY_TYPE &&
			(entry.data as GeneratedVideoEntryData | undefined)?.path === record.entry!.path);
		if (!seen) publishOutcome(pi, ctx, { entry: record.entry });
		else ctx.ui.notify(`Saved video: ${record.entry.path}\n${formatVideoLink(record.entry.path)}`, "info");
		return;
	}
	ctx.ui.notify([formatStatus(record), record.detail].filter(Boolean).join("\n"), "info");
}

async function choose<T>(ctx: ExtensionContext, title: string, items: readonly T[], label: (item: T) => string, auto = true): Promise<T | undefined> {
	if (auto && items.length === 1) return items[0];
	const rows = items.map(label);
	const selected = await ctx.ui.select(title, rows);
	return selected === undefined ? undefined : items[rows.indexOf(selected)];
}

async function selectModelParameters(model: VideoModelConfig, ctx: ExtensionContext): Promise<Record<string, string> | undefined> {
	const values: Record<string, string> = {};
	for (const definition of model.parameters) {
		if (definition.hidden) {
			if (definition.default !== undefined) values[definition.key] = String(definition.default);
			continue;
		}
		if (definition.type === "select") {
			const value = await choose(ctx, definition.label, definition.values, value => value === definition.default ? `${value} — default` : value, false);
			if (value === undefined) return undefined;
			values[definition.key] = value;
		} else if (definition.type === "boolean") {
			const value = await choose(ctx, definition.label, [true, false], value => `${value ? "Enabled" : "Disabled"}${value === definition.default ? " — default" : ""}`);
			if (value === undefined) return undefined;
			values[definition.key] = String(value);
		} else {
			const step = definition.step ?? 1;
			const count = Math.floor((definition.maximum - definition.minimum) / step) + 1;
			if (count <= 30) {
				const numbers = Array.from({ length: count }, (_, index) => String(definition.minimum + index * step));
				if (definition.optional) numbers.unshift("");
				const value = await choose(ctx, definition.label, numbers, value => !value ? "Automatic — omit parameter" :
					Number(value) === definition.default ? `${value} — default` : value, false);
				if (value === undefined) return undefined;
				if (value) values[definition.key] = value;
			} else {
				const entered = await ctx.ui.input(definition.label, `${definition.minimum}-${definition.maximum}${definition.optional ? "; blank = automatic" : ""}`);
				if (entered === undefined) return undefined;
				if (entered.trim()) values[definition.key] = entered.trim();
				else if (!definition.optional && definition.default !== undefined) values[definition.key] = String(definition.default);
				else if (!definition.optional) throw new Error(`${definition.label} is required`);
			}
		}
	}
	return values;
}

function configuredModels(config: VideoGenerationConfig): VideoModelConfig[] {
	const providers = new Set(config.providers.filter(isProviderConfigured).map(provider => provider.id));
	return config.models.filter(model => providers.has(model.provider));
}

export function publishOutcome(pi: ExtensionAPI, ctx: ExtensionContext, outcome: GenerationOutcome): void {
	pi.appendEntry(ENTRY_TYPE, outcome.entry);
	const link = ctx.mode !== "tui" ? `\n\nOpen original video (open manually):\n${formatVideoLink(outcome.entry.path)}` : "";
	ctx.ui.notify(`Saved video: ${outcome.entry.path}${link}`, "info");
}
