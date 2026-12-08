import { POLICY_ERROR } from "./delivery-policy.ts";
import type { AttemptResult, Reply, WorkerAttempt } from "./delivery-process.ts";
import { sanitizeError } from "./log.ts";
import type { Logger } from "./types.ts";

const controller = new AbortController();
const log: Logger = {
  log: (level, message, data) => send({ event: "log", level, message, data }),
  record: data => send({ event: "record", data }),
};

function send(reply: Reply): void {
  process.send!(reply, error => { if (error) process.exit(1); });
}

async function deliver(attempt: WorkerAttempt): Promise<void> {
  if (process.env.NODE_EXTRA_CA_CERTS) {
    const { getCACertificates } = await import("node:tls");
    // Node only warns if it cannot load extra CAs. Do not send with fallback trust roots.
    if (getCACertificates("extra").length === 0) throw new Error(POLICY_ERROR);
  }
  if (attempt.type === "webhook") {
    if (attempt.proxy) {
      const { EnvHttpProxyAgent, setGlobalDispatcher } = await import("undici");
      try {
        setGlobalDispatcher(new EnvHttpProxyAgent({ ...attempt.proxy, allowH2: false, proxyTunnel: true }));
      } catch {
        throw new Error(POLICY_ERROR); // Undici constructor diagnostics can contain the proxy URL.
      }
    }
    const { createWebhookNotifier } = await import("./providers/webhook.ts");
    await createWebhookNotifier(attempt.id, attempt.options, { log }).send(attempt.request, controller.signal);
    return;
  }
  const [{ createEmailNotifier }, { createQqCredentials, QQ_AUTH_ENV }, { systemCredentialStore }, { linuxCredentialSelection }] = await Promise.all([
    import("./providers/email.ts"), import("./mail/credentials.ts"), import("./infrastructure/keyring.ts"), import("./infrastructure/file-credentials.ts"),
  ]);
  const system = systemCredentialStore();
  const selection = process.platform === "linux" ? linuxCredentialSelection(system) : undefined;
  const credentials = createQqCredentials(system, () => process.env[QQ_AUTH_ENV], selection);
  const provider = createEmailNotifier(attempt.id, attempt.options, { credentials, log, timeoutMs: attempt.timeoutMs,
    receipts: { accepted: new Set(attempt.accepted), onAccepted: recipient => send({ event: "accepted", recipient }) } });
  try {
    await provider.send(attempt.request, controller.signal);
  } finally {
    await provider.dispose();
  }
}

if (process.send) {
  // Parent death or session invalidation must not leave a mail/HTTP transport running.
  process.once("disconnect", () => process.exit(1));
  process.once("message", async (attempt: WorkerAttempt) => {
    let result: AttemptResult;
    try {
      await deliver(attempt);
      result = { event: "done" };
    } catch (error) {
      result = { event: "done", error: sanitizeError(error instanceof Error ? error.message : error) };
    }
    // Wait for the receipt before exiting; no idle HTTP connection or resolver can keep the child alive.
    process.send!(result, error => process.exit(error ? 1 : 0));
  });
}
