/** Real CLI regression: forbid opening the native vault; replace only QQ DNS and SMTP I/O. */
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");
const cp = require("node:child_process");
const deliveryWorker = path.resolve(__dirname, "../../src/delivery-worker.ts");
if (process.argv[1] !== deliveryWorker) {
  require("./loopback-delivery.cjs").guardWorkerFork(process.env.NOTIFY_TEST_NETWORK_LOG);
}
const fork = cp.fork;
cp.fork = (script, args, options) => script === deliveryWorker
  ? fork(script, args, { ...options, execArgv: [...options.execArgv, "--require", __filename], stdio: ["ignore", "ignore", "inherit", "ipc"] })
  : fork(script, args, options);
const load = Module._load;
Module._load = function (request, ...args) {
  if (request === "@napi-rs/keyring") {
    process.stderr.write("headless-mail: unexpected native vault access\n");
    throw new Error("Native vault forbidden in this fixture");
  }
  return load.call(this, request, ...args);
};

const os = require("node:os");
const userInfo = os.userInfo;
os.userInfo = () => ({ ...userInfo(), homedir: process.env.PI_CODING_AGENT_DIR });
const dns = require("node:dns/promises");
const lookup = dns.lookup;
dns.lookup = (host, options) => host === "smtp.qq.com" ? Promise.resolve([{ address: "203.0.113.10", family: 4 }]) : lookup(host, options);
Module.syncBuiltinESMExports();

require("./nodemailer.mjs").default.createTransport = (options) => {
  assert.equal(options.auth.user, "sender@qq.com");
  assert.equal(options.auth.pass, process.env.PI_NOTIFY_QQ_SMTP_AUTH_CODE);
  assert.ok(options.auth.pass);
  assert.equal(options.tls.servername, "smtp.qq.com");
  assert.equal(options.secure, true);
  return {
    async sendMail(message) {
      assert.equal(message.to, "reader@example.com");
      process.stderr.write("headless-mail: fixture accepted message\n");
      return { accepted: [message.to], rejected: [] };
    },
    close() {},
  };
};
