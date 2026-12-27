import { isPlainObject } from "../patch.ts";

interface SmtpEndpoint {
  host: string;
  port: number;
  security: "tls" | "starttls";
}

interface MailProfile {
  id: string;
  label: string;
  preset?: SmtpEndpoint;
}

/** 主进程与独立 Worker 都从声明解析目标，不依赖进程内注册或可变的默认服务器。 */
export const mailProfiles: readonly MailProfile[] = [
  { id: "qq", label: "QQ 邮箱", preset: { host: "smtp.qq.com", port: 465, security: "tls" } },
  { id: "163", label: "163 邮箱", preset: { host: "smtp.163.com", port: 465, security: "tls" } },
  { id: "custom", label: "自定义 SMTP" },
];

export interface MailTarget extends SmtpEndpoint {
  profile: string;
  username: string;
  from: string;
}

/** 每次只向一个地址发送；拒绝 Nodemailer 会解释为地址列表、组或显示名的语法。 */
export function validEmailAddress(value: unknown): value is string {
  return typeof value === "string" && value.length <= 254 && !/[\s\x00-\x1f\x7f<>(),;:"\\]/u.test(value)
    && /^[^@]+@[^@.]+(?:\.[^@.]+)+$/u.test(value);
}

function validHost(host: unknown): host is string {
  // DNS 解析后仍用该名称校验证书与发送 SNI；不接受 URL、IP 字面量或嵌入的端口。
  return typeof host === "string" && host.length <= 253 && /[a-z]/i.test(host)
    && host.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
}

type Transport = SmtpEndpoint & { profile: string; username?: string };
export function parseMailTransport(raw: unknown): Transport | { issue: string } {
  if (!isPlainObject(raw) || raw.type !== "smtp") return { issue: "邮箱 transport.type 必须为 smtp" };
  const profile = mailProfiles.find(entry => entry.id === raw.profile);
  if (!profile) return { issue: "不支持的邮箱 transport.profile" };
  if (profile.preset) {
    if (Object.keys(raw).some(key => key !== "type" && key !== "profile")) {
      return { issue: "预置邮箱不允许覆盖服务器或认证参数，请选择自定义 SMTP" };
    }
    return { profile: profile.id, ...profile.preset };
  }
  if (Object.keys(raw).some(key => !["type", "profile", "host", "port", "security", "username"].includes(key))) {
    return { issue: "自定义 SMTP 含不支持的配置项" };
  }
  const { host, port, security, username } = raw;
  if (!validHost(host)) return { issue: "SMTP host 必须是有效的 DNS 主机名" };
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) return { issue: "SMTP port 必须为 1..65535 的整数" };
  if (security !== "tls" && security !== "starttls") return { issue: "SMTP security 必须为 tls 或 starttls" };
  if (username !== undefined && (typeof username !== "string" || !username || username.length > 254
    || username !== username.trim() || /[\x00-\x1f\x7f]/u.test(username))) {
    return { issue: "SMTP username 必须为非空、无首尾空格或控制字符且不超过 254 字符的字符串" };
  }
  return { profile: profile.id, host: host.toLowerCase(), port, security, username };
}

/** 账号身份只取决于授权目标，不包含路由、主题或收件人。 */
export function resolveMailTarget(options: Record<string, unknown>): MailTarget {
  const transport = parseMailTransport(options.transport);
  if ("issue" in transport) throw new Error(transport.issue);
  const { from } = options;
  if (!validEmailAddress(from)) throw new Error("缺少有效的发件邮箱地址");
  return { ...transport, username: transport.username ?? from, from };
}
