/** Test-only preloader: host regressions cannot read/write the actual native vault or Linux account store. */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const id = require.resolve("@napi-rs/keyring", { paths: [path.resolve(__dirname, "../..")] });
const fake = new Module(id);
fake.filename = id;
fake.loaded = true;
fake.exports = { Entry: class {
  getPassword() { return null; }
  setPassword() { throw new Error("Real credential vault disabled in tests"); }
  deletePassword() { throw new Error("Real credential vault disabled in tests"); }
} };
require.cache[id] = fake;
if (process.platform === "linux") {
  const accountHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-notify-test-account-"));
  const userInfo = os.userInfo;
  os.userInfo = (options) => ({ ...userInfo(options), homedir: options?.encoding === "buffer" ? Buffer.from(accountHome) : accountHome });
  Module.syncBuiltinESMExports();
  process.once("exit", () => fs.rmSync(accountHome, { recursive: true, force: true }));
}
delete process.env.PI_NOTIFY_QQ_SMTP_AUTH_CODE;
const preload = path.resolve(__filename).replace(/\\/g, "/");
if (!(process.env.NODE_OPTIONS || "").includes(preload)) {
  process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS || ""} --require ${JSON.stringify(preload)}`.trim();
}
