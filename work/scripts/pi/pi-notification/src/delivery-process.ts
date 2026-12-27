import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { deliveryError, type DeliveryFailure, UnconfirmedDeliveryError } from "./delivery-error.ts";
import { deliveryPolicy, type WebhookProxy } from "./delivery-policy.ts";
import { validateHttpOptions, type HttpOptions } from "./providers/http.ts";
import { MAX_MAIL_CONTENT_BYTES, validateEmailOptions } from "./providers/email.ts";
import type { Logger, LogLevel, NotificationRequest, Notifier } from "./types.ts";

export type Attempt =
  | { type: "webhook"; id: string; options: HttpOptions; request: NotificationRequest }
  | { type: "email"; id: string; options: Record<string, unknown>; request: NotificationRequest; timeoutMs: number; accepted: string[] };
export type WorkerAttempt = Attempt & { proxy?: WebhookProxy };
export type AttemptResult = { event: "done"; error?: DeliveryFailure };
export type Reply = AttemptResult | { event: "accepted"; recipient: string } |
  { event: "log"; level: LogLevel; message: string; data?: Record<string, unknown> } |
  { event: "record"; data: Record<string, unknown> };

const entry = fileURLToPath(new URL("./delivery-worker.ts", import.meta.url));

/** One attempt owns its process. An inherited private IPC channel carries no credentials on argv or disk. */
export async function sendOutsidePi(attempt: Attempt, signal: AbortSignal, log: Logger, onAccepted?: (recipient: string) => void): Promise<void> {
  signal.throwIfAborted();
  if (attempt.type === "email" && Buffer.byteLength(attempt.request.details?.finalReply ?? "") > MAX_MAIL_CONTENT_BYTES) {
    throw new Error("通知邮件超过 1 MiB 内容上限，未发送");
  }
  const { execArgv, proxy } = deliveryPolicy(attempt.type, process.env, process.execArgv);
  const { NODE_OPTIONS: _options, NODE_DEBUG: _debug, NODE_DEBUG_NATIVE: _nativeDebug, NODE_USE_ENV_PROXY: _proxy, ...env } = process.env;
  const child = fork(entry, [], { execArgv, env, stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true });
  let result: AttemptResult | undefined;
  const stop = () => { child.kill("SIGKILL"); };
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("error", () => reject(new Error("无法启动通知投递进程")));
      child.once("close", code => {
        if (signal.aborted) reject(signal.reason);
        else if (code !== 0 || !result) reject(new UnconfirmedDeliveryError("通知投递进程中断，发送结果未知"));
        else if (result.error !== undefined) reject(deliveryError(result.error));
        else resolve();
      });
      child.on("message", (reply: Reply) => {
        if (reply.event === "accepted") onAccepted?.(reply.recipient);
        if (signal.aborted) return;
        if (reply.event === "done") result = reply;
        else if (reply.event === "record") log.record(reply.data);
        else if (reply.event === "log") log.log(reply.level, reply.message, reply.data);
      });
      signal.addEventListener("abort", stop, { once: true });
      if (signal.aborted) { stop(); return; }
      const message: WorkerAttempt = proxy ? { ...attempt, proxy } : attempt;
      child.send(message, error => { if (error) stop(); });
    });
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

export function externalNotifier(id: string, type: "webhook" | "email", options: Record<string, unknown>, log: Logger, timeoutMs: number | (() => number)): Notifier {
  const receipts = new Map<string, Set<string>>();
  return {
    id, type,
    validate: type === "webhook" ? validateHttpOptions : validateEmailOptions,
    async send(request, signal) {
      if (type === "webhook") return sendOutsidePi({ type, id, options, request }, signal, log);
      const key = request.dedupeKey;
      const accepted = receipts.get(key) ?? new Set<string>();
      receipts.delete(key);
      receipts.set(key, accepted);
      if (receipts.size > 512) receipts.delete(receipts.keys().next().value!);
      const budget = typeof timeoutMs === "function" ? timeoutMs() : timeoutMs;
      await sendOutsidePi({ type, id, options, request, timeoutMs: budget, accepted: [...accepted] }, signal, log,
        recipient => accepted.add(recipient));
      receipts.delete(key);
    },
    async dispose() { receipts.clear(); },
  };
}
