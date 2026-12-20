import { closeSync, constants, fstatSync, openSync, readFileSync, type BigIntStats } from "node:fs";

export function fileRevision(stat: BigIntStats): string {
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error("需要无链接的普通文件。");
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

export function readStableFile(path: string, revision: string, currentRevision: () => string | undefined): Buffer {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const unchanged = () => fileRevision(fstatSync(fd, { bigint: true })) === revision;
    if (!unchanged()) throw new Error("读取前文件已变更。");
    const bytes = readFileSync(fd);
    // 即使已读到旧字节，也要排除读完前的原位改写和路径替换。
    if (!unchanged() || currentRevision() !== revision) throw new Error("读取时文件已变更。");
    return bytes;
  } finally { closeSync(fd); }
}
