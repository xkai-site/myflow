import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { readSdkVersion, resolvePiLaunch, resolveSdkEntry } from "./sdk-path.ts";

const packagePath = path.join("node_modules", "@earendil-works", "pi-coding-agent");
const binName = process.platform === "win32" ? "pi.exe" : "pi";

function fixture(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), "pi-notify-sdk-path-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = (relative: string, content = ""): string => {
    const absolute = path.join(root, relative);
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
    return absolute;
  };
  const install = (dir: string, version: string, { bundle = true } = {}) => {
    const base = path.join(dir, packagePath);
    file(path.join(base, "package.json"), JSON.stringify({ version }));
    return {
      sdkEntry: file(path.join(base, "dist", "index.js")),
      cliEntry: bundle ? file(path.join(base, "dist", "bundle", "cli.js")) : undefined,
    };
  };
  const managed = install(path.join("managed", "releases", "1.6.0"), "1.6.0");
  const managedBin = file(path.join("bin", binName));
  file("managed/current-version", "1.6.0\n");
  file("managed/managed-install.json", JSON.stringify({
    kind: "pi-managed-install", layout: "releases-v1", entrypoint: { path: managedBin },
  }));
  const standalone = file(path.join("standalone", binName));
  const env = { PATH: path.dirname(standalone), PI_MANAGED_INSTALL_ROOT: path.join(root, "managed") };
  return { env, file, install, managed, managedBin, standalone };
}

test("standalone PATH executable cannot borrow SDK or CLI from a separate managed install", (t) => {
  const { env, standalone, managedBin } = fixture(t);
  env.PATH += path.delimiter + path.dirname(managedBin);
  for (const options of [{ argv: [], env }, { argv: [], env: { ...env, PI_BIN: standalone } }]) {
    assert.throws(() => resolveSdkEntry(options), /不会改用其他安装/);
    const launch = resolvePiLaunch(options);
    assert.ok(launch);
    assert.equal(launch.sdkEntry, undefined);
    assert.equal(launch.command, standalone);
    assert.equal(launch.cliEntry, standalone);
    assert.equal(launch.shell, false);
  }
});

test("SDK and CLI resolve from the same recognized managed install", (t) => {
  const { env, managed, managedBin } = fixture(t);
  for (const selection of [{ PATH: path.dirname(managedBin) }, { PI_BIN: managedBin }, { PATH: "" }]) {
    const options = { argv: [], env: { ...env, ...selection } };
    assert.equal(resolveSdkEntry(options), managed.sdkEntry);
    assert.equal(resolvePiLaunch(options)?.cliEntry, managed.cliEntry);
    assert.equal(readSdkVersion(managed.sdkEntry), "1.6.0");
  }
});

test("adjacent and pinned SDKs use their own CLI even when another install is present", (t) => {
  const { env, install, standalone } = fixture(t);
  const adjacent = install("standalone", "1.5.2");
  const pinned = install("pinned", "1.6.0");
  assert.equal(resolveSdkEntry({ argv: [], env }), adjacent.sdkEntry);
  assert.equal(resolvePiLaunch({ argv: [], env })?.cliEntry, adjacent.cliEntry);

  for (const options of [
    { argv: [], env: { ...env, PI_SDK: pinned.sdkEntry } },
    { argv: ["node", "test", pinned.sdkEntry], env },
  ]) {
    assert.equal(resolveSdkEntry(options), pinned.sdkEntry);
    assert.equal(resolvePiLaunch(options)?.cliEntry, pinned.cliEntry);
    const conflicting = { ...options, env: { ...options.env, PI_BIN: standalone } };
    assert.throws(() => resolveSdkEntry(conflicting), /请只指定/);
    assert.throws(() => resolvePiLaunch(conflicting), /请只指定/);
  }
});

test("a broken explicit pin fails rather than using PATH or a managed install", (t) => {
  const { env, install, standalone } = fixture(t);
  const sdkOnly = install("sdk-only", "1.6.0", { bundle: false });
  assert.throws(() => resolvePiLaunch({ argv: [], env: { ...env, PI_SDK: sdkOnly.sdkEntry } }), /缺少同安装的 CLI/);
  const missing = path.join(path.dirname(standalone), "missing");
  assert.throws(() => resolveSdkEntry({ argv: [], env: { ...env, PI_SDK: missing } }), /PI_SDK 不存在/);
  assert.throws(() => resolvePiLaunch({ argv: [], env: { ...env, PI_BIN: missing } }), /PI_BIN 不存在/);
});
