import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { resolveMailTarget, type MailTarget } from "./profiles.ts";

/** 比较已校验的邮箱声明。未填完整的账号也不能沿用另一份连接配置的开关。 */
export function sameMailTarget(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  if (a.from !== b.from) return false;
  if (isDeepStrictEqual(a.transport, b.transport)) return true;
  if (!a.from || !a.transport || !b.transport) return false;
  return credentialId(resolveMailTarget(a)) === credentialId(resolveMailTarget(b));
}

/** 两个进程独立计算。仅标识授权范围，不对凭据本身做哈希或持久化。 */
export function credentialId(target: MailTarget): string {
  const { profile, host, port, security, username, from } = target;
  const fields = ["smtp", profile, host, port, security, username, from];
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex").toUpperCase();
}

export function credentialEnv(target: MailTarget): string {
  return `PI_NOTIFY_SMTP_AUTH_${credentialId(target)}`;
}
