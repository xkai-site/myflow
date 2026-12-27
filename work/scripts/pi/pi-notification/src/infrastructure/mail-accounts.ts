import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { createMailCredentials, CredentialStoreError, QQ_AUTH_ENV, validCode, type CredentialSelection, type CredentialStore, type MailCredentials } from "../mail/credentials.ts";
import { credentialEnv, credentialId } from "../mail/identity.ts";
import { resolveMailTarget, type MailTarget } from "../mail/profiles.ts";
import type { ProviderConfig } from "../types.ts";
import { linuxCredentialSelection } from "./file-credentials.ts";
import { systemCredentialStore } from "./keyring.ts";

// 旧版只有一个无账号标识的 QQ 存储槽。首次实际使用时独占绑定，不移动、覆盖或复制旧码。
// 即使未来更改预置，也不把旧码交给新服务器。
function legacyTarget(target: MailTarget): boolean {
  return target.profile === "qq" && target.host === "smtp.qq.com" && target.port === 465
    && target.security === "tls" && target.username === target.from;
}

function legacyOwner(claim?: string): string | undefined {
  const { homedir, uid } = userInfo();
  const path = join(homedir, ".pi-notification-qq-account");
  if (claim) {
    try {
      writeFileSync(path, claim, { flag: "wx", mode: 0o600 });
      return claim;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw new CredentialStoreError("file_io_failed");
    }
  }
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return undefined;
  const privateOwner = process.platform === "win32" || (stat.uid === uid && (stat.mode & 0o077) === 0);
  if (!stat.isFile() || stat.nlink !== 1 || !privateOwner) throw new CredentialStoreError("unsafe_path");
  if (stat.size !== 64) throw new CredentialStoreError("invalid_file");
  const owner = readFileSync(path, "utf8");
  if (!/^[A-F0-9]{64}$/.test(owner)) throw new CredentialStoreError("invalid_file");
  return owner;
}

/** 优先绑定用户文件里的旧 QQ 账号（包括暂时关闭的渠道），不让会话覆盖或数组顺序抢占旧凭据。 */
export function reserveLegacyAccount(providers: readonly ProviderConfig[]): string | undefined {
  const accounts = providers.filter(entry => entry.type === "email" && entry.options.transport && entry.options.from)
    .map(entry => ({ id: entry.id, target: resolveMailTarget(entry.options) }))
    .filter(entry => legacyTarget(entry.target));
  const primary = accounts.find(entry => entry.id === "email") ?? accounts[0];
  if (!primary) return;
  try {
    if (!legacyOwner()) legacyOwner(credentialId(primary.target));
  } catch {
    return "无法确认旧 QQ 邮箱的账号绑定，已停止使用旧凭据。请检查系统用户目录的文件权限。";
  }
}

function bindStore(store: CredentialStore, claim: () => void): CredentialStore {
  return {
    check: () => store.check(),
    get() {
      const value = store.get();
      if (value) claim();
      return value;
    },
    set(value) {
      claim();
      store.set(value);
    },
    delete() {
      claim();
      store.delete();
    },
  };
}

function bindSelection(selection: CredentialSelection, claim: () => void): CredentialSelection {
  return {
    current() {
      const { mode, store } = selection.current();
      return { mode, store: bindStore(store, claim) };
    },
    filePath: selection.filePath,
    select(mode) {
      claim();
      selection.select(mode);
    },
    prepareFileSave() {
      const plan = selection.prepareFileSave!();
      return { path: plan.path, write(value) {
        claim();
        plan.write(value);
      } };
    },
  };
}

export function credentialsFor(target: MailTarget): MailCredentials {
  const id = credentialId(target);
  const env = credentialEnv(target);
  let legacy = false;
  if (legacyTarget(target)) {
    try {
      const owner = legacyOwner();
      legacy = !owner || owner === id;
    } catch (error) {
      // 不信任损坏的绑定，也不把读取失败误当成「还未绑定」。
      const fail = (): never => { throw error; };
      return createMailCredentials({ get: fail, set: fail, check: fail, delete: fail }, () => process.env[env], undefined, env);
    }
  }
  const claim = () => {
    if (legacyOwner() !== id && legacyOwner(id) !== id) throw new CredentialStoreError("store_changed");
  };
  const key = legacy ? undefined : id;
  const system = systemCredentialStore(undefined, key);
  const selection = process.platform === "linux" ? linuxCredentialSelection(system, undefined, key) : undefined;
  const environment = () => {
    if (process.env[env]?.trim() || !legacy) return process.env[env];
    const value = process.env[QQ_AUTH_ENV];
    if (value && validCode(value)) claim();
    return value;
  };
  return createMailCredentials(legacy ? bindStore(system, claim) : system, environment,
    legacy && selection ? bindSelection(selection, claim) : selection,
    legacy && !process.env[env]?.trim() ? QQ_AUTH_ENV : env);
}

/** 未填写地址时只预览旧版 QQ 连接状态。提交前按输入的完整目标重新准备保存。 */
export function draftCredentials(): MailCredentials {
  const system = systemCredentialStore();
  const selection = process.platform === "linux" ? linuxCredentialSelection(system) : undefined;
  const draft = createMailCredentials(system, () => process.env[QQ_AUTH_ENV], selection);
  const issue = { code: "invalid_input", stage: "prepare", message: "请先填写发件邮箱地址。" } as const;
  const blocked = () => ({ ok: false, message: issue.message, issue } as const);
  return {
    ...draft,
    read: () => ({ issue, status: draft.status() }),
    save: blocked, delete: blocked,
    prepareSave() {
      const plan = draft.prepareSave();
      return plan.kind === "blocked" ? plan : { ...plan, save: blocked };
    },
  };
}
