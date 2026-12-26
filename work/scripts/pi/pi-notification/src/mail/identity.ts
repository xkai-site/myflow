import { createHash } from "node:crypto";
import type { MailTarget } from "./profiles.ts";

/** 两个进程独立计算。仅标识授权范围，不对凭据本身做哈希或持久化。 */
export function credentialId(target: MailTarget): string {
  const { profile, host, port, security, username, from } = target;
  const fields = ["smtp", profile, host, port, security, username, from];
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex").toUpperCase();
}

export function credentialEnv(target: MailTarget): string {
  return `PI_NOTIFY_SMTP_AUTH_${credentialId(target)}`;
}
