import { emailContent } from "../mail/content.ts";
import { UnavailableDeliveryError, UnconfirmedDeliveryError } from "../delivery-error.ts";
import { singleLine } from "../log.ts";
import type { Logger, Notifier, NotificationRequest } from "../types.ts";
import { createMailSender, type MailSender } from "../mail/sender.ts";
import type { CredentialIssue, QqCredentials } from "../mail/credentials.ts";
import { escapeHtml, renderMailMarkdown } from "../mail/markdown.ts";
import { emailOptionProblems } from "../mail/options.ts";
import { createQqSmtpSender, SmtpCredentialError, validateQqSmtp } from "../mail/smtp.ts";

const MAX_DEDUPE_KEYS = 512;
// Bound the combined UTF-8 rendering before MIME encoding and recipient fan-out.
export const MAX_MAIL_CONTENT_BYTES = 1024 * 1024;
const MAIL_TOO_LARGE = "通知邮件超过 1 MiB 内容上限，未发送";

function formatMail(req: NotificationRequest, subjectPrefix: string) {
  const subject = singleLine(`${subjectPrefix}${req.title}`);
  const { supplements, reply, text } = emailContent(req);
  const bytes = Buffer.byteLength(subject) + Buffer.byteLength(text);
  if (bytes > MAX_MAIL_CONTENT_BYTES) throw new Error(MAIL_TOO_LARGE);
  const supplement = supplements.map((part) => `<p>${escapeHtml(part)}</p>`).join("");
  const final = reply ? `<p><strong>${escapeHtml(reply.heading)}</strong></p>${renderMailMarkdown(reply.text)}` : "";
  const html = text ? `<div lang="zh-CN" style="font:16px/1.6 system-ui,sans-serif;overflow-wrap:anywhere">${supplement}${final}</div>` : "";
  if (bytes + Buffer.byteLength(html) > MAX_MAIL_CONTENT_BYTES) throw new Error(MAIL_TOO_LARGE);
  return { subject, text, html };
}
const SAFE_PRE_SEND_ERRORS = new Set(["SMTP_NOT_CONFIGURED", "SMTP_TIMEOUT", "SMTP_CANCELLED", "邮箱发送已取消", "邮箱发送器已关闭"]);

function parseOptions(raw: Record<string, unknown>) {
  return {
    from: typeof raw.from === "string" ? raw.from.trim() : "",
    to: Array.isArray(raw.to) ? [...new Set(raw.to.filter((value): value is string => typeof value === "string").map((value) => value.trim()))] : [],
  };
}

export function validateEmailOptions(raw: unknown): string | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "邮箱 options 必须是对象";
  const options = raw as Record<string, unknown>;
  const [problem] = emailOptionProblems(options);
  if (problem) return problem.message;
  if (!options.from || !Array.isArray(options.to) || !options.to.length) return "缺少发件邮箱或收件邮箱";
  if (options.transport === undefined) return "缺少邮箱 transport 配置";
  return validateQqSmtp(options);
}

export function createEmailNotifier(
  id: string,
  options: Record<string, unknown>,
  deps: { log: Logger; timeoutMs?: number; receipts?: { accepted: ReadonlySet<string>; onAccepted(recipient: string): void } }
    & ({ sender: MailSender; credentials?: QqCredentials } | { credentials: QqCredentials; sender?: undefined }),
): Notifier {
  const sender = deps.sender ?? createMailSender(options, (value, timeoutMs) => createQqSmtpSender(value, { credentials: deps.credentials!, timeoutMs }), deps.timeoutMs);
  const acceptedByKey = new Map<string, Set<string>>();
  const subjectPrefix = typeof options.subjectPrefix === "string" ? options.subjectPrefix : "[Pi]";
  const format = (req: NotificationRequest) => formatMail(req, subjectPrefix);
  return {
    id,
    type: "email",
    validate(raw) {
      return validateEmailOptions(raw) ?? sender.validate();
    },
    format,
    async send(req, signal) {
      if (signal.aborted) throw new Error("邮箱发送已取消");
      const invalid = validateEmailOptions(options);
      if (invalid) throw new Error(invalid);
      const parsed = parseOptions(options);
      const content = format(req);
      const accepted = acceptedByKey.get(req.dedupeKey) ?? new Set(deps.receipts?.accepted);
      acceptedByKey.delete(req.dedupeKey);
      acceptedByKey.set(req.dedupeKey, accepted); // refresh insertion order for bounded eviction
      while (acceptedByKey.size > MAX_DEDUPE_KEYS) acceptedByKey.delete(acceptedByKey.keys().next().value!);
      let failed = 0;
      let delivered = 0;
      let unconfirmed = false;
      const failureCodes = new Set<string>();
      let credentialIssue: CredentialIssue | undefined;
      for (const recipient of parsed.to) {
        if (accepted.has(recipient)) continue;
        if (signal.aborted) throw new Error("邮箱发送已取消");
        try {
          await sender.send({ from: parsed.from, to: recipient, ...content }, signal);
          delivered += 1;
          accepted.add(recipient);
          deps.receipts?.onAccepted(recipient);
        } catch (error) {
          failed += 1;
          if (error instanceof UnconfirmedDeliveryError) unconfirmed = true;
          if (error instanceof SmtpCredentialError) {
            if (delivered === 0 && failed === 1) {
              // 凭据在 DNS/SMTP 之前读取；只判断本次尝试，历史回执交给重试层。
              deps.log.log("warning", "邮箱投递不可用", { provider: id, credentialCode: error.issue.code, credentialStage: error.issue.stage });
              throw new UnavailableDeliveryError(error.issue.message);
            }
            credentialIssue ??= error.issue;
            continue;
          }
          // Expose only our sender's bounded, allowlisted SMTP code; never propagate server text,
          // recipient addresses, or credentials into logs/status.
          const message = error instanceof Error ? error.message : "";
          const wrappedCode = /^QQ SMTP 发送失败 \(([A-Z0-9_]{1,32})\)$/.exec(message)?.[1];
          const code = wrappedCode ?? (SAFE_PRE_SEND_ERRORS.has(message) ? message : undefined);
          if (code) failureCodes.add(code);
        }
      }
      if (failed > 0) {
        const codes = [...failureCodes].sort();
        deps.log.log("warning", `email delivery partially failed (${failed} recipient(s))`, {
          provider: id,
          ...(codes.length ? { smtpCodes: codes } : {}),
          ...(credentialIssue ? { credentialCode: credentialIssue.code, credentialStage: credentialIssue.stage } : {}),
        });
        const message = `邮箱发送失败（${failed} 个收件人发送未成功或结果未确认）${codes.length ? `，SMTP 错误代码：${codes.join(",")}` : ""}${credentialIssue ? `。 ${credentialIssue.message}` : ""}`;
        throw unconfirmed ? new UnconfirmedDeliveryError(`${message}，结果未知，不再重试`) : new Error(message);
      }
      acceptedByKey.delete(req.dedupeKey);
    },
    async dispose() {
      acceptedByKey.clear();
      await sender.dispose();
    },
  };
}
