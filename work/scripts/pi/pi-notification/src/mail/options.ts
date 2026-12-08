import { isPlainObject } from "../patch.ts";

/** External config/session boundary: credential-bearing fields cannot be persisted as settings. */
export function containsCredentialKey(value: unknown): boolean {
  return isPlainObject(value)
    ? Object.entries(value).some(([key, nested]) => /password|auth.?code|credential|secret/i.test(key) || containsCredentialKey(nested))
    : Array.isArray(value) ? value.some(containsCredentialKey) : false;
}

const EMAIL_ADDRESS = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

/** Validate the declaration before trimming, filtering or deduplicating recipients. */
export function emailOptionProblems(options: Record<string, unknown>): Array<{ field?: string; message: string }> {
  if (containsCredentialKey(options)) return [{ message: "邮箱凭据禁止明文配置；请使用系统安全存储或授权码环境注入" }];
  const problems: Array<{ field: string; message: string }> = [];
  const checkString = (field: string, max: number) => {
    const value = options[field];
    if (value !== undefined && (typeof value !== "string" || value.length > max || /[\r\n\0]/.test(value))) {
      problems.push({ field, message: `必须是无换行且不超过 ${max} 字符的字符串` });
    }
  };
  checkString("from", 254);
  if (typeof options.from === "string" && options.from !== "" && !EMAIL_ADDRESS.test(options.from)) {
    problems.push({ field: "from", message: "必须是有效邮箱地址" });
  }
  checkString("subjectPrefix", 120);
  if (options.transport !== undefined && (!isPlainObject(options.transport)
    || options.transport.type !== "smtp" || options.transport.profile !== "qq")) {
    problems.push({ field: "transport", message: "首期仅支持 smtp/qq 预置传输" });
  }
  if (options.to !== undefined && (!Array.isArray(options.to) || options.to.length > 50
    || options.to.some(value => typeof value !== "string" || value.length > 254 || /[\r\n\0]/.test(value)))) {
    problems.push({ field: "to", message: "必须是最多 50 个、每个不超过 254 字符且无换行的地址字符串数组" });
  } else if (Array.isArray(options.to) && options.to.some(value => !EMAIL_ADDRESS.test(value))) {
    problems.push({ field: "to", message: "收件人必须是有效邮箱地址" });
  }
  return problems;
}
