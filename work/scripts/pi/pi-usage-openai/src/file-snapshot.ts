import { closeSync, constants, fstatSync, openSync, readFileSync, type BigIntStats } from "node:fs";

export function fileRevision(stat: BigIntStats): string {
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error("需要无链接的普通文件。");
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

export class FileVersionChanged extends Error {}

export function readStableFile(path: string, revision: string, currentRevision: () => string | undefined): Buffer {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const unchanged = () => {
      const stat = fstatSync(fd, { bigint: true });
      // 原子替换后旧文件描述符仍可读，但其链接数可能已变为 0。
      if (stat.isFile() && stat.nlink === 0n) return false;
      return fileRevision(stat) === revision;
    };
    if (!unchanged()) throw new FileVersionChanged("读取前文件已变更。");
    const bytes = readFileSync(fd);
    // 即使已读到旧字节，也要核验当前路径，并排除原位改写和路径替换。
    const sameFile = unchanged();
    if (currentRevision() !== revision || !sameFile) throw new FileVersionChanged("读取时文件已变更。");
    return bytes;
  } finally { closeSync(fd); }
}
