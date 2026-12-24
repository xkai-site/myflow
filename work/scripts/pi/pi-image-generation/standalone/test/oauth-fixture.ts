import assert from "node:assert/strict";
import { appendFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const payload = { "https://api.openai.com/auth": { chatgpt_account_id: "test-account" } };
export const access = `header.${Buffer.from(JSON.stringify(payload)).toString("base64")}.signature`;
export const token = { access_token: access, refresh_token: "fixture-rotated", expires_in: 3600 };
export const device = { device_auth_id: "fixture-device", user_code: "TEST-1234", interval: 1 };

// 子进程也只替换 HTTP，登录、刷新、加锁和写文件均走真实 SDK。
export const oauth: typeof fetch = async (url, init) => {
	assert.equal(init?.method, "POST");
	switch (String(url)) {
		case "https://auth.openai.com/api/accounts/deviceauth/usercode":
			return Response.json(device);
		case "https://auth.openai.com/api/accounts/deviceauth/token":
			assert.equal(JSON.parse(String(init.body)).device_auth_id, device.device_auth_id);
			return Response.json({ authorization_code: "fixture-code", code_verifier: "fixture-verifier" });
		case "https://auth.openai.com/oauth/token": {
			const body = new URLSearchParams(String(init.body));
			if (body.get("grant_type") === "refresh_token") {
				assert.equal(body.get("refresh_token"), "fixture-old");
				await appendFile(join(homedir(), "refreshes"), "1");
				await sleep(150);
			} else {
				assert.equal(body.get("code"), "fixture-code");
			}
			return Response.json(token);
		}
		default: throw new Error("Unexpected HTTP request");
	}
};
