// Preload the real worker explicitly: production deliberately does not inherit test preloads.
const assert = require("node:assert/strict");
const cp = require("node:child_process");
const { appendFileSync } = require("node:fs");
const { syncBuiltinESMExports } = require("node:module");
const { Socket } = require("node:net");
const { resolve } = require("node:path");
const worker = resolve(__dirname, "../../src/delivery-worker.ts");

function guardWorkerFork(networkLog) {
  const { fork } = cp;
  let starts = 0;
  cp.fork = (entry, args, options) => {
    if (entry !== worker) return fork(entry, args, options);
    starts += 1;
    return fork(entry, args, {
      ...options,
      execArgv: [...options.execArgv, "--require", __filename],
      env: { ...options.env, NOTIFY_TEST_NETWORK_LOG: networkLog },
    });
  };
  syncBuiltinESMExports();
  return { starts: () => starts, restore() { cp.fork = fork; syncBuiltinESMExports(); } };
}
module.exports = { guardWorkerFork };

if (process.argv[1] === worker) {
  const log = process.env.NOTIFY_TEST_NETWORK_LOG;
  if (!log) throw new Error("Missing worker network fixture log");
  if (process.env.NOTIFY_TEST_TLS_MIN) {
    const tls = require("node:tls");
    assert.equal(tls.DEFAULT_MIN_VERSION, process.env.NOTIFY_TEST_TLS_MIN);
    assert.equal(tls.DEFAULT_CIPHERS, process.env.NOTIFY_TEST_TLS_CIPHERS);
  }
  function block(kind, host) {
    appendFileSync(log, `${JSON.stringify({ pid: process.pid, kind, host })}\n`);
    throw new Error("Delivery fixture forbids non-loopback transport");
  }
  const fetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (!["http:", "https:"].includes(url.protocol) || !["127.0.0.1", "[::1]"].includes(url.hostname)) {
      block("fetch", url.hostname);
    }
    return fetch(input, init);
  };
  // Also guard the actual socket: a loopback URL could still select a non-loopback proxy.
  const connect = Socket.prototype.connect;
  Socket.prototype.connect = function (...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const host = typeof first === "object" && first !== null ? (first.path ? undefined : first.host) : args[1];
    if (host !== "127.0.0.1" && host !== "::1") block("connect", host);
    return connect.apply(this, args);
  };
  process.prependOnceListener("message", attempt => {
    if (attempt.type === "email" && !["offline-smtp.cjs", "headless-mail.cjs"].some(file => require.cache[resolve(__dirname, file)]?.loaded)) {
      // Stop before the production handler can touch the vault, DNS or SMTP.
      block("missing-smtp-fixture");
    }
  });
}
