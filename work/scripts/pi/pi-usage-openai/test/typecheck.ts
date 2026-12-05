import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const sdk = process.env.PI_SDK;
if (!sdk) throw new Error("Set PI_SDK to the installed Pi 1.8.0 dist/index.js path.");
const host = createRequire(pathToFileURL(sdk));
const tsc = process.env.PI_TSC ?? host.resolve("typescript/bin/tsc");
const temporary = mkdtempSync(join(tmpdir(), "pi-usage-openai-types-"));
try {
  // 宿主依赖在插件目录之外；检查时复用实际宿主的声明，不安装第二份 SDK。
  const config = join(temporary, "tsconfig.json");
  writeFileSync(config, JSON.stringify({
    extends: fileURLToPath(new URL("../tsconfig.json", import.meta.url)),
    compilerOptions: {
      typeRoots: [dirname(dirname(host.resolve("@types/node/package.json")))],
      paths: {
        "@earendil-works/pi-coding-agent": [sdk.replace(/\.js$/, ".d.ts")],
        "@earendil-works/pi-tui": [host.resolve("@earendil-works/pi-tui").replace(/\.js$/, ".d.ts")],
      },
    },
  }, (_key, value) => typeof value === "string" ? value.replaceAll("\\", "/") : value));
  const result = spawnSync(process.execPath, [tsc, "--noEmit", "-p", config], { stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
