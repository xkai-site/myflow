import { checkImageResult, imageStatus, issueImageTaskId, submitImageTask } from "../src/background/client.ts";
import type { TaskStatus } from "../src/background/protocol.ts";
import { defaultModelKey, parseImageArgs, resolveImageCommand } from "../src/command.ts";
import { sanitizeError } from "../src/errors.ts";
import { readImageConfig } from "../src/model-config.ts";
import { createImageAuth, imageProfile } from "./auth.ts";

function showTask(task: TaskStatus) {
	console.log(`${task.id} ${task.phase}`);
	if (task.phase === "succeeded" && task.output) {
		checkImageResult(task, task.output);
		console.log(task.output.path);
	}
	if (task.detail) console.error(sanitizeError(task.detail));
	if (task.phase === "submission_unknown" || task.phase === "unreachable") {
		console.error(`请用 image status ${task.id} 查询并核对供应商状态，不要换 ID 重发。`);
	}
	if (["failed", "cancelled", "interrupted", "submission_unknown", "unreachable"].includes(task.phase)) process.exitCode = 1;
}

export async function runTaskCommand(action: "request-id" | "status" | "generate", args: string[], signal: AbortSignal) {
	const profile = await imageProfile();
	const cwd = process.cwd();
	if (action === "request-id") {
		console.log(await issueImageTaskId(profile, cwd));
		return;
	}
	if (action === "status") return showTask(await imageStatus(profile, cwd, args[0]));

	const config = await readImageConfig();
	const parsed = parseImageArgs(args, config);
	if (parsed.help) {
		console.log(`image generate [model-key] [--request-id ID] [--image PATH ...] [选项] -- <提示词>\n模型：${config.models.map(model => model.key).join(", ")}`);
		return;
	}
	const key = parsed.modelKey ?? defaultModelKey(config.providers);
	const model = config.models.find(item => item.key === key);
	if (!model) throw new Error("图片模型未配置，请检查 models.jsonc。");
	const command = resolveImageCommand(parsed, model, 0, config);
	// 已有回执或签发校验失败时不读取、刷新或交接凭据。
	const task = await submitImageTask(profile, cwd, command, [], async () => {
		const client = await createImageAuth();
		try { return await client.resolve(signal); }
		finally { await client.dispose(); }
	}, command.requestId, signal);
	showTask(task);
}
