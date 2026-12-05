import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = mkdtempSync(join(realpathSync.native(tmpdir()), "pi-usage-host-"));
try {
  const testFile = fileURLToPath(new URL("./host.ts", import.meta.url));
  const result = spawnSync(process.execPath, ["--test", ...process.argv.slice(2), testFile], {
    env: { ...process.env, PI_USAGE_OPENAI_HOST_TMP: root },
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  // Windows 会锁住进程加载的 .node 文件，宿主退出后才能删除安装目录。
  rmSync(root, { force: true, recursive: true, maxRetries: 5 });
}
