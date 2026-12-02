/** Harness- and OS-independent QQ SMTP credential operations. No persistence defaults or UI API. */
export const QQ_AUTH_ENV = "PI_NOTIFY_QQ_SMTP_AUTH_CODE";
export const QQ_MAIL_URL = "https://mail.qq.com/";
export const SECURE_INJECTION_HELP = `无本机凭据库也可在启动 Pi 前通过 ${QQ_AUTH_ENV} 注入授权码。`;

/** check only prepares the store. It does not prove the entry is unlocked or writable. */
export interface CredentialStore {
  check(): void;
  get(): string | undefined;
  set(value: string): void;
  delete(): void;
}

type StoreFailure = "native_load_failed" | "service_unavailable" | "locked" | "access_denied" | "unknown";
type StoreOperation = "prepare" | "read" | "write" | "delete" | "verify";

const storeErrorTag = Symbol.for("pi-notification.credential-store-error");

/** The adapter passes only classified signals. Pi may load distinct copies of this module. */
export class CredentialStoreError extends Error {
  readonly [storeErrorTag] = true;

  static is(error: unknown): error is CredentialStoreError {
    return error instanceof Error && storeErrorTag in error;
  }
  readonly code: StoreFailure;
  readonly stage?: "load" | "connect";

  constructor(code: StoreFailure, stage?: "load" | "connect") {
    super(code);
    this.code = code;
    this.stage = stage;
  }
}

export interface CredentialIssue {
  code: StoreFailure | "missing" | "invalid_environment" | "invalid_input" | "verification_failed";
  stage: StoreOperation | "load" | "connect" | "environment";
  message: string;
}
export interface CredentialStatus {
  source: "vault" | "environment" | "missing";
  state: "configured" | "missing" | "unavailable" | "read-failed";
  revision: number;
  message: string;
  issue?: CredentialIssue;
}
export type CredentialResult = { ok: true; message: string } | { ok: false; message: string; issue: CredentialIssue };
export interface QqCredentials {
  status(): CredentialStatus;
  /** Only the mail transport should request the value. Never serialize the result. */
  read(): { value: string; status: CredentialStatus } | { value?: undefined; status: CredentialStatus; issue: CredentialIssue };
  managementIssue(): CredentialIssue | undefined;
  save(value: string): CredentialResult;
  delete(): CredentialResult;
}

function validCode(value: string): boolean { return value.length > 0 && value.length <= 128 && !/[^\x21-\x7e]/u.test(value); }

const operationLabel: Record<StoreOperation, string> = {
  prepare: "无法打开本机凭据库", read: "凭据读取失败", write: "授权码保存失败", delete: "授权码删除失败", verify: "凭据变更后校验失败，无法确认结果",
};
const failureLabel: Record<StoreFailure, string> = {
  native_load_failed: "原生 keyring 模块加载失败，请检查插件安装及平台二进制",
  service_unavailable: "系统凭据服务不可用；Linux 请检查当前用户的会话 D-Bus 和 Secret Service",
  locked: "系统凭据库未解锁，请解锁后重试",
  access_denied: "系统凭据库拒绝访问，请检查当前用户的权限",
  unknown: "原因未确定，请检查本机凭据库",
};
function storeIssue(error: unknown, operation: StoreOperation): CredentialIssue {
  const failure = CredentialStoreError.is(error) ? error : undefined;
  const code = failure?.code ?? "unknown";
  const stage = failure?.stage ?? operation;
  return { code, stage, message: `${operationLabel[operation]}：${failureLabel[code]}。${SECURE_INJECTION_HELP}` };
}

export function createQqCredentials(store: CredentialStore, environment: () => string | undefined): QqCredentials {
  let revision = 0;
  const read: QqCredentials["read"] = () => {
    const injected = environment();
    // Neither a valid nor a malformed explicit override should touch the system vault.
    if (injected?.trim()) {
      if (validCode(injected)) return { value: injected, status: { source: "environment", state: "configured", revision,
        message: "由启动环境提供（优先于本机凭据库）" } };
      const issue: CredentialIssue = { code: "invalid_environment", stage: "environment",
        message: `环境注入授权码无效，需为 1–128 位且不含空格或控制字符。请修正 ${QQ_AUTH_ENV} 后重启 Pi。` };
      return { issue, status: { source: "environment", state: "read-failed", revision, message: issue.message, issue } };
    }
    try {
      const value = store.get();
      if (value) return { value, status: { source: "vault", state: "configured", revision, message: "已保存于本机凭据库" } };
      const issue: CredentialIssue = { code: "missing", stage: "read", message: `未配置授权码。${SECURE_INJECTION_HELP}` };
      return { issue, status: { source: "missing", state: "missing", revision, message: issue.message, issue } };
    } catch (error) {
      const issue = storeIssue(error, "read");
      return { issue, status: { source: "vault", state: issue.code === "unknown" ? "read-failed" : "unavailable", revision, message: issue.message, issue } };
    }
  };

  const failure = (issue: CredentialIssue): CredentialResult => ({ ok: false, message: issue.message, issue });
  function change(operation: "write" | "delete", value: string | undefined): CredentialResult {
    // Even a partially successful mutation invalidates earlier tests.
    revision++;
    try {
      if (value === undefined) store.delete();
      else store.set(value);
    } catch (error) { return failure(storeIssue(error, operation)); }
    try {
      if ((store.get() || undefined) !== value) return failure({ code: "verification_failed", stage: "verify",
        message: "凭据变更后校验失败，无法确认结果。请检查本机凭据库后重试。" });
    } catch (error) { return failure(storeIssue(error, "verify")); }
    const message = operation === "write" ? "授权码已保存到本机凭据库，供当前系统用户的所有对话使用。"
      : "已删除本机凭据副本，影响当前系统用户的所有对话；不改变渠道开关或路由。";
    return { ok: true, message: message + (environment()?.trim() ? "当前启动环境中的授权码不变，需在注入来源管理并重启 Pi。" : "") };
  }

  return {
    read,
    status: () => read().status,
    managementIssue() {
      try { store.check(); return undefined; }
      catch (error) { return storeIssue(error, "prepare"); }
    },
    save(value) {
      if (!validCode(value)) return failure({ code: "invalid_input", stage: "write", message: "请输入 1–128 位不含空格或控制字符的 QQ 邮箱授权码。" });
      return change("write", value);
    },
    delete: () => change("delete", undefined),
  };
}
