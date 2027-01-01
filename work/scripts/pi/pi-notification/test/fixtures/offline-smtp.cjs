// Test-only preload for the actual delivery subprocess. No DNS, vault or SMTP access.
const assert = require("node:assert/strict");
const { appendFileSync, readFileSync } = require("node:fs");
const Module = require("node:module");
const dns = require("node:dns/promises");
const os = require("node:os");
const mail = require("./nodemailer.mjs").default;

// Don't load the actual native module, and use the same isolated account as the parent.
const id = require.resolve("@napi-rs/keyring");
const mock = new Module(id);
mock.filename = id;
mock.loaded = true;
mock.exports = { Entry: class {
  constructor() {
    if (process.env.NOTIFY_TEST_VAULT === undefined && !process.env.NOTIFY_TEST_VAULT_MODE) {
      throw new Error("No DBus session or Secret Service provider found");
    }
  }
  getPassword() {
    const mode = process.env.NOTIFY_TEST_VAULT_MODE;
    if (mode) appendFileSync(process.env.NOTIFY_TEST_VAULT_READ_LOG, `${JSON.stringify({ mode, pid: process.pid })}\n`);
    if (mode === "stall") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    return process.env.NOTIFY_TEST_VAULT;
  }
} };
require.cache[id] = mock;
const userInfo = os.userInfo;
os.userInfo = () => ({ ...userInfo(), homedir: process.env.NOTIFY_TEST_ACCOUNT_HOME });
dns.lookup = async () => [{ address: "203.0.113.10", family: 4 }];
Module.syncBuiltinESMExports();
mail.createTransport = options => ({
  async sendMail(message) {
    const accounts = process.env.NOTIFY_TEST_ACCOUNTS;
    const expected = accounts ? JSON.parse(accounts)[message.from] : undefined;
    if (accounts) assert.ok(expected);
    const code = expected ? process.env[expected.environment] : process.env.NOTIFY_TEST_EXPECTED_AUTH;
    assert.ok(code && options.auth.pass === code);
    if (expected) {
      assert.equal(options.auth.user, expected.username);
      assert.equal(options.tls.servername, expected.host);
    }
    if (process.env.NOTIFY_TEST_TARGET) {
      const target = JSON.parse(process.env.NOTIFY_TEST_TARGET);
      assert.equal(options.tls.servername, target.host);
      assert.equal(options.tls.rejectUnauthorized, true);
      assert.equal(options.port, target.port);
      assert.equal(options.secure, target.security === "tls");
      assert.equal(options.requireTLS, target.security === "starttls");
      assert.equal(options.auth.user, target.username);
      assert.equal(message.from, target.from);
    }
    const file = process.env.NOTIFY_TEST_SMTP_LOG;
    const rejectOnce = process.env.NOTIFY_TEST_REJECT_ONCE;
    const reject = rejectOnce === message.to && !readFileSync(file, "utf8").split("\n").some(line => line && JSON.parse(line).to === rejectOnce);
    appendFileSync(file, `${JSON.stringify({ ...message, pid: process.pid })}\n`, { mode: 0o600 });
    if (process.env.NOTIFY_TEST_NO_RECEIPT === message.to) {
      throw Object.assign(new Error(`private diagnostic ${message.to}`), { code: "ETIMEDOUT" });
    }
    return reject ? { accepted: [], rejected: [message.to] } : { accepted: [message.to], rejected: [] };
  },
});
