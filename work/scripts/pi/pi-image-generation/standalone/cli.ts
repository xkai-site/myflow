import { createImageAuth } from "./auth.ts";

async function main(args: string[]) {
	const [command, flag] = args;
	if (args.length > 2 || !["login", "status", "check"].includes(command) ||
		(flag !== undefined && (command !== "login" || flag !== "--replace"))) {
		throw new Error("用法：node standalone/cli.ts login [--replace] | status | check");
	}
	if (command === "login" && !process.stderr.isTTY) throw new Error("请在交互终端登录，避免将设备代码写入日志。");

	const controller = new AbortController();
	const cancel = () => controller.abort();
	process.on("SIGINT", cancel);
	process.on("SIGTERM", cancel);
	try {
		const client = await createImageAuth();
		try {
			if (command === "login") {
				await client.login({
					replace: flag === "--replace",
					signal: controller.signal,
					onDeviceCode({ verificationUri, userCode }) {
						process.stderr.write(`请访问 ${verificationUri}，输入一次性设备代码 ${userCode}。请勿分享。按 Ctrl+C 取消。\n`);
					},
				});
				console.log("独立图片账户登录成功。");
			} else if (command === "check") {
				await client.resolve(controller.signal);
				console.log("独立图片账户凭据解析成功。");
			} else {
				console.log((await client.status()).configured ? "已配置独立图片账户。" : "未配置独立图片账户。");
			}
		} finally {
			await client.dispose();
		}
	} finally {
		process.off("SIGINT", cancel);
		process.off("SIGTERM", cancel);
	}
}

main(process.argv.slice(2)).catch(error => {
	console.error(error.message);
	process.exitCode = error.name === "AbortError" ? 130 : 1;
});
