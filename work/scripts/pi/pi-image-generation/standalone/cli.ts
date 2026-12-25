#!/usr/bin/env node
import { sanitizeError } from "../src/errors.ts";
import { createImageAuth } from "./auth.ts";

const usage = "用法：image login [--replace] | status [ID] | check | request-id | generate [选项] -- <提示词>";

async function main([command, ...args]: string[], signal: AbortSignal) {
	if (command === "--help" || command === "-h") return console.log(usage);
	if (command === "generate" || (command === "request-id" && !args.length) || (command === "status" && args.length === 1)) {
		const { runTaskCommand } = await import("./tasks.ts");
		return runTaskCommand(command, args, signal);
	}
	const replace = command === "login" && args.length === 1 && args[0] === "--replace";
	if (!["login", "status", "check"].includes(command) || (args.length && !replace)) throw new Error(usage);
	if (command === "login" && !process.stderr.isTTY) throw new Error("请在交互终端登录，避免将设备代码写入日志。");

	const client = await createImageAuth();
	try {
		if (command === "login") {
			await client.login({
				replace,
				signal,
				onDeviceCode({ verificationUri, userCode }) {
					process.stderr.write(`请访问 ${verificationUri}，输入一次性设备代码 ${userCode}。请勿分享。按 Ctrl+C 取消。\n`);
				},
			});
			console.log("独立图片账户登录成功。");
		} else if (command === "check") {
			await client.resolve(signal);
			console.log("独立图片账户凭据解析成功。");
		} else {
			console.log((await client.status()).configured ? "已配置独立图片账户。" : "未配置独立图片账户。");
		}
	} finally {
		await client.dispose();
	}
}

const controller = new AbortController();
const cancel = () => controller.abort();
process.on("SIGINT", cancel);
process.on("SIGTERM", cancel);
try {
	await main(process.argv.slice(2), controller.signal);
} catch (error) {
	console.error(sanitizeError(error instanceof Error ? error.message : "图片命令执行失败"));
	process.exitCode = error instanceof Error && error.name === "AbortError" ? 130 : 1;
} finally {
	process.off("SIGINT", cancel);
	process.off("SIGTERM", cancel);
}
