import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { after, test } from "node:test";
import { createSecureContext, getCACertificates, setDefaultCACertificates, TLSSocket } from "node:tls";
import { UnconfirmedDeliveryError } from "../src/delivery-error.ts";
import { resolveMailTarget } from "../src/mail/profiles.ts";
import { createSmtpSender } from "../src/mail/smtp.ts";

// This test process trusts only the disposable, self-signed smtp.test fixture.
const cert = readFileSync(new URL("./fixtures/smtp.crt", import.meta.url), "utf8");
const key = readFileSync(new URL("./fixtures/smtp.key", import.meta.url));
const secureContext = createSecureContext({ cert, key });
const roots = getCACertificates();
setDefaultCACertificates([cert]);
after(() => setDefaultCACertificates(roots));

const message = { from: "sender@example.test", to: "reader@example.test", subject: "test", text: "plain", html: "<p>html</p>" };
const password = "fixture-only";

async function send(t, { security = "tls", host = "smtp.test", outcome = "accept" } = {}) {
  const controller = new AbortController();
  const commands = [];
  const data = [];
  const closed = Promise.withResolvers();
  let client;

  function encrypt(socket) {
    const tls = new TLSSocket(socket, { isServer: true, secureContext });
    tls.once("secure", () => {
      assert.equal(tls.servername, host);
      session(tls);
    });
  }

  function session(socket) {
    const lines = createInterface({ input: socket, crlfDelay: Infinity });
    const reply = text => socket.write(`${text}\r\n`);
    if (!socket.encrypted || security === "tls") reply("220 smtp.test");
    let readingData = false;
    lines.on("line", line => {
      if (readingData) {
        if (line !== ".") data.push(line);
        else if (outcome === "disconnect") socket.end();
        else if (outcome === "cancel") controller.abort();
        else if (outcome !== "timeout") reply("250 queued");
        return;
      }
      commands.push(line.split(" ")[0]);
      if (line.startsWith("EHLO ")) {
        const upgrade = !socket.encrypted && outcome !== "no-upgrade" ? "250-STARTTLS\r\n" : "";
        reply(`250-smtp.test\r\n${upgrade}250 AUTH PLAIN`);
      } else if (line === "STARTTLS") {
        if (outcome === "no-upgrade") return reply("454 TLS unavailable");
        lines.close();
        reply("220 ready");
        encrypt(socket);
      } else if (line.startsWith("AUTH ")) {
        assert.ok(socket.encrypted);
        assert.equal(line, `AUTH PLAIN ${Buffer.from(`\0operator\0${password}`).toString("base64")}`);
        reply(outcome === "auth-failure" ? `535 private ${password}` : "235 OK");
      } else if (line === `MAIL FROM:<${message.from}>`) {
        reply("250 OK");
      } else if (line === `RCPT TO:<${message.to}>`) {
        reply(outcome === "reject" ? `550 private ${message.to}` : "250 OK");
      } else if (line === "DATA") {
        readingData = true;
        reply("354 continue");
      } else {
        assert.fail("Unexpected SMTP command");
      }
    });
  }

  const server = createServer(socket => {
    client = socket;
    socket.once("close", closed.resolve);
    if (security === "tls") encrypt(socket);
    else session(socket);
  });
  t.after(() => {
    client?.destroy();
    server.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const target = resolveMailTarget({
    from: message.from,
    transport: { type: "smtp", profile: "custom", host, port: server.address().port, security, username: "operator" },
  });
  const sender = createSmtpSender(target, {
    credentials: { read: () => ({ value: password }) },
    timeoutMs: outcome === "timeout" ? 1000 : undefined,
    lookup: async () => [{ address: "127.0.0.1", family: 4 }],
  });
  t.after(() => sender.dispose());
  const error = await sender.send(message, controller.signal).catch(error => error);
  await closed.promise;
  return { commands, data: data.join("\n"), error };
}

for (const security of ["tls", "starttls"]) {
  test(`Nodemailer: ${security} authenticates only over TLS and accepts one MIME message`, { timeout: 5000 }, async t => {
    const { commands, data, error } = await send(t, { security });
    assert.ifError(error);
    const upgrade = security === "starttls" ? ["EHLO", "STARTTLS"] : [];
    assert.deepEqual(commands, [...upgrade, "EHLO", "AUTH", "MAIL", "RCPT", "DATA"]);
    assert.match(data, /^Subject: test$/m);
    assert.match(data, /^plain$/m);
    assert.match(data, /^<p>html<\/p>$/m);
  });

  test(`Nodemailer: ${security} rejects a hostname mismatch before AUTH`, { timeout: 5000 }, async t => {
    const { commands, error } = await send(t, { security, host: "other.test" });
    assert.match(error.message, /ESOCKET|ETLS/);
    assert.deepEqual(commands, security === "starttls" ? ["EHLO", "STARTTLS"] : []);
  });
}

test("Nodemailer: no cleartext AUTH when STARTTLS is unavailable", { timeout: 5000 }, async t => {
  const { commands, error } = await send(t, { security: "starttls", outcome: "no-upgrade" });
  assert.equal(error.message, "SMTP 发送失败 (ETLS)");
  assert.deepEqual(commands, ["EHLO", "STARTTLS"]);
});

for (const [outcome, code] of [["auth-failure", "EAUTH"], ["reject", "EENVELOPE"]]) {
  test(`Nodemailer: explicit ${outcome} preserves only ${code}`, { timeout: 5000 }, async t => {
    const { commands, error } = await send(t, { outcome });
    assert.equal(error.message, `SMTP 发送失败 (${code})`);
    assert.ok(!(error instanceof UnconfirmedDeliveryError));
    assert.ok(!commands.includes("DATA"));
  });
}

for (const outcome of ["disconnect", "cancel", "timeout"]) {
  test(`Nodemailer: ${outcome} after DATA closes the socket and leaves delivery unconfirmed`, { timeout: 5000 }, async t => {
    const { commands, error } = await send(t, { outcome });
    assert.equal(commands.at(-1), "DATA");
    assert.ok(error instanceof UnconfirmedDeliveryError);
    if (outcome === "cancel") assert.equal(error.message, "SMTP 发送失败 (SMTP_CANCELLED)");
    if (outcome === "timeout") assert.equal(error.message, "SMTP 发送失败 (ETIMEDOUT)");
  });
}
