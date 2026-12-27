import type { MailCredentials } from "./credentials.ts";
import { validateEmailOptions } from "./options.ts";
import { resolveMailTarget, type MailTarget } from "./profiles.ts";
import { createSmtpSender } from "./smtp.ts";
export { SmtpCredentialError as MailCredentialError } from "./smtp.ts";

export interface MailMessage {
  from: string;
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export interface MailSender {
  /** Resolve only after this single recipient is accepted by the configured transport. */
  send(message: MailMessage, signal: AbortSignal): Promise<void>;
  validate(): string | undefined;
  dispose(): Promise<void>;
}

/** Worker 信任边界：从同一份已校验目标选择传输和凭据，不接收主进程预先打开的凭据。 */
export function createMailSender(
  options: Record<string, unknown>,
  credentialsFor: (target: MailTarget) => MailCredentials,
  timeoutMs?: number,
): MailSender {
  const issue = validateEmailOptions(options);
  if (issue) throw new Error(issue);
  const target = resolveMailTarget(options);
  return createSmtpSender(target, { credentials: credentialsFor(target), timeoutMs });
}
