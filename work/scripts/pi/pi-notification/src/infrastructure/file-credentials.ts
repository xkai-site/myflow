/** Linux-only user store. The account HOME comes from the OS, not from a Pi profile or its environment. */
import { randomUUID } from "node:crypto";
import { constants, closeSync, fsyncSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import { CredentialStoreError, validCode, type CredentialSelection, type CredentialStore } from "../mail/credentials.ts";

function hasCode(error: unknown, code: string): boolean {
  return !!error && typeof error === "object" && "code" in error && error.code === code;
}

function fileOperation<T>(operation: () => T): T {
  try { return operation(); }
  catch (error) {
    if (CredentialStoreError.is(error)) throw error;
    if (hasCode(error, "ELOOP") || hasCode(error, "ENOTDIR")) throw new CredentialStoreError("unsafe_path");
    if (hasCode(error, "EACCES") || hasCode(error, "EPERM")) throw new CredentialStoreError("file_access_denied");
    throw new CredentialStoreError("file_io_failed");
  }
}

function inspect(path: string) {
  try { return lstatSync(path); }
  catch (error) { if (!hasCode(error, "ENOENT")) throw error; }
}

const modeBits = 0o7777;
const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW, O_NONBLOCK, O_DIRECTORY } = constants;

function readBounded(path: string, uid: number, limit: number): string | undefined {
  // A stat racing rename/unlink can describe an unlinked old inode, which is still private.
  const safe = (stat: Stats) => stat.isFile() && stat.uid === uid && (stat.mode & modeBits) === 0o600 && stat.nlink <= 1;
  const before = inspect(path);
  if (!before) return undefined;
  if (!safe(before)) throw new CredentialStoreError("unsafe_path");
  let fd: number;
  try { fd = openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK); }
  catch (error) { if (hasCode(error, "ENOENT")) return undefined; throw error; }
  try {
    if (!safe(fstatSync(fd))) throw new CredentialStoreError("unsafe_path");
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const n = readSync(fd, bytes, length, bytes.length - length, null);
      if (n === 0) break;
      length += n;
    }
    if (length > limit) throw new CredentialStoreError("invalid_file");
    // Latin-1 preserves every byte. The caller then validates the exact ASCII format.
    return bytes.toString("latin1", 0, length);
  } finally { closeSync(fd); }
}

function syncDirectory(path: string): void {
  const fd = openSync(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  try { fsyncSync(fd); }
  finally { closeSync(fd); }
}

function replaceFile(path: string, value: string): void {
  const dir = dirname(path);
  const temp = join(dir, `.write-${randomUUID()}`);
  const fd = openSync(temp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
  let renamed = false;
  try {
    try {
      if ((fstatSync(fd).mode & modeBits) !== 0o600) throw new CredentialStoreError("unsafe_path");
      writeFileSync(fd, value, "ascii");
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temp, path);
    renamed = true;
    syncDirectory(dir);
  } finally { if (!renamed) unlinkSync(temp); }
}

/** The selector is separate so absence of the credential never re-enables a different backend. */
export function linuxCredentialSelection(system: CredentialStore, account: () => { uid: number; homedir: string } = userInfo): CredentialSelection {
  function locate(create: boolean) {
    const { uid, homedir } = account();
    if (!isAbsolute(homedir)) throw new CredentialStoreError("unsafe_path");
    const home = resolve(homedir);
    const root = parse(home).root;
    const dir = join(home, ".local", "share", "pi-notification", "credentials");
    let current = root;
    for (const part of dir.slice(root.length).split("/")) {
      current = join(current, part);
      let stat = inspect(current);
      if (!stat && create && current.startsWith(`${home}/`)) {
        try { mkdirSync(current, { mode: 0o700 }); }
        catch (error) { if (!hasCode(error, "EEXIST")) throw error; }
        stat = lstatSync(current);
        syncDirectory(dirname(current));
      }
      if (!stat) {
        if (current === home || !current.startsWith(`${home}/`)) throw new CredentialStoreError("unsafe_path");
        return undefined;
      }
      // A trusted sticky ancestor (e.g. /tmp) protects the next directory entry from other UIDs.
      // Below HOME every directory belongs to this user and is not group/other writable.
      const accountPath = current === home || current.startsWith(`${home}/`);
      const trustedOwner = stat.uid === uid || (!accountPath && stat.uid === 0);
      const trustedMode = (stat.mode & 0o022) === 0 || (!accountPath && stat.uid === 0 && (stat.mode & 0o1000) !== 0);
      if (!stat.isDirectory() || !trustedOwner || !trustedMode || (current === dir && (stat.mode & modeBits) !== 0o700)) {
        throw new CredentialStoreError("unsafe_path");
      }
    }
    return { uid, dir };
  }

  function fileValue(dir: string, uid: number) {
    const value = readBounded(join(dir, "qq-smtp"), uid, 128);
    if (value !== undefined && !validCode(value)) throw new CredentialStoreError("invalid_file");
    return value;
  }

  const file: CredentialStore = {
    check() { this.get(); },
    get: () => fileOperation(() => {
      const location = locate(false);
      return location && fileValue(location.dir, location.uid);
    }),
    set: (value) => fileOperation(() => {
      if (!validCode(value)) throw new CredentialStoreError("invalid_file");
      const { uid, dir } = locate(true)!;
      fileValue(dir, uid); // Do not replace a file we refuse to trust.
      replaceFile(join(dir, "qq-smtp"), value);
    }),
    delete: () => fileOperation(() => {
      const location = locate(false);
      if (!location || fileValue(location.dir, location.uid) === undefined) return;
      try { unlinkSync(join(location.dir, "qq-smtp")); }
      catch (error) { if (!hasCode(error, "ENOENT")) throw error; }
      syncDirectory(location.dir);
    }),
  };

  function modeAt(dir: string, uid: number) {
    const value = readBounded(join(dir, "store"), uid, 6);
    if (value === undefined) {
      // No selector is the legacy default only when there is no file backend data either.
      if (inspect(join(dir, "qq-smtp"))) throw new CredentialStoreError("invalid_file");
      return "system";
    }
    if (value === "system") return "system";
    if (value === "file") return "file";
    throw new CredentialStoreError("invalid_file");
  }
  return {
    current: () => fileOperation(() => {
      const location = locate(false);
      const mode = location ? modeAt(location.dir, location.uid) : "system";
      return { mode, store: mode === "file" ? file : system };
    }),
    select: (mode) => fileOperation(() => {
      const { dir, uid } = locate(true)!;
      if (modeAt(dir, uid) !== mode) replaceFile(join(dir, "store"), mode);
    }),
  };
}
