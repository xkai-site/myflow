import { isPlainObject } from "../patch.ts";
import { parseMailTransport, validEmailAddress } from "./profiles.ts";

/** External config/session boundary: credential-bearing fields cannot be persisted as settings. */
export function containsCredentialKey(value: unknown): boolean {
  return isPlainObject(value)
    ? Object.entries(value).some(([key, nested]) => /password|auth.?code|credential|secret|^pass$|^auth$|^token$/i.test(key) || containsCredentialKey(nested))
    : Array.isArray(value) ? value.some(containsCredentialKey) : false;
}

/** Validate the declaration before trimming, filtering or deduplicating recipients. */
export function emailOptionProblems(options: Record<string, unknown>): Array<{ field?: string; message: string }> {
  if (containsCredentialKey(options)) return [{ message: "邮箱凭据禁止明文配置；请使用系统安全存储或授权码环境注入" }];
  if (Object.keys(options).some(key => !["from", "to", "subjectPrefix", "transport"].includes(key))) {
    return [{ message: "邮箱 options 含不支持的配置项" }];
  }
  const problems: Array<{ field: string; message: string }> = [];
  const checkString = (field: string, max: number) => {
    const value = options[field];
    if (value !== undefined && (typeof value !== "string" || value.length > max || /[\r\n\0]/.test(value))) {
      problems.push({ field, message: `必须是无换行且不超过 ${max} 字符的字符串` });
    }
  };
  checkString("from", 254);
  if (typeof options.from === "string" && options.from !== "" && !validEmailAddress(options.from)) {
    problems.push({ field: "from", message: "必须是有效邮箱地址" });
  }
  checkString("subjectPrefix", 120);
  if (options.transport !== undefined) {
    const transport = parseMailTransport(options.transport);
    if ("issue" in transport) problems.push({ field: "transport", message: transport.issue });
  }
  if (options.to !== undefined && (!Array.isArray(options.to) || options.to.length > 50
    || options.to.some(value => typeof value !== "string" || value.length > 254 || /[\r\n\0]/.test(value)))) {
    problems.push({ field: "to", message: "必须是最多 50 个、每个不超过 254 字符且无换行的地址字符串数组" });
  } else if (Array.isArray(options.to) && options.to.some(value => !validEmailAddress(value))) {
    problems.push({ field: "to", message: "收件人必须是有效邮箱地址" });
  }
  return problems;
}

/** 稀疏声明允许缺项，启用和投递时必须完整。 */
export function validateEmailOptions(raw: unknown): string | undefined {
  if (!isPlainObject(raw)) return "邮箱 options 必须是对象";
  const [problem] = emailOptionProblems(raw);
  if (problem) return problem.message;
  if (!raw.from || !Array.isArray(raw.to) || !raw.to.length) return "缺少发件邮箱或收件邮箱";
  if (raw.transport === undefined) return "缺少邮箱 transport 配置";
  return undefined;
}
