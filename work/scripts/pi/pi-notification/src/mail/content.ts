import type { NotificationRequest } from "../types.ts";

/** 邮件 worker 和设置预览共用纯文本内容，不依赖宿主 TUI。 */
export function emailContent({ body, details }: Pick<NotificationRequest, "body" | "details">) {
  const supplements = [body, details?.contextPercent === undefined ? "" : `当前上下文已使用 ${details.contextPercent}%`].filter(Boolean);
  const reply = details ? { heading: "Agent回复", text: details.finalReply ?? "没有最终回复。" } : undefined;
  const text = [...supplements, ...(reply ? [reply.heading, reply.text] : [])].join("\n\n");
  return { supplements, reply, text };
}
