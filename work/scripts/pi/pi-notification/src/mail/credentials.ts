/** Harness- and OS-independent mail credential operations. No persistence defaults or UI API. */
export const QQ_AUTH_ENV = "PI_NOTIFY_QQ_SMTP_AUTH_CODE";
export const QQ_MAIL_URL = "https://mail.qq.com/";
export const QQ_AUTH_HELP_URL = "https://help.mail.qq.com/detail/106/985";
export const SECURE_INJECTION_HELP = `无本机凭据库也可在启动 Pi 前通过 ${QQ_AUTH_ENV} 注入授权码。`;

/** check only prepares the store. It does not prove the entry is unlocked or writable. */
export interface CredentialStore {
  check(): void;
  get(): string | undefined;
  set(value: string): void;
  delete(): void;
}

export type CredentialMode = "system" | "file";
export interface CredentialSelection {
  current(): { mode: CredentialMode; store: CredentialStore };
  select(mode: CredentialMode): void;
  filePath?(): string;
  /** Captures the system selection; the returned operation rechecks it before writing. */
  prepareFileSave?(): { path: string; write(value: string): void };
}

export const credentialModeLabel: Record<CredentialMode, string> = {
  system: "系统凭据库",
  file: "本机文件（未加密）",
};

type StoreFailure = "native_load_failed" | "service_unavailable" | "locked" | "access_denied" | "unknown"
  | "unsafe_path" | "invalid_file" | "file_access_denied" | "file_io_failed" | "store_changed" | "store_busy" | "verification_failed";
type StoreOperation = "prepare" | "read" | "write" | "delete" | "verify" | "select";

const storeErrorTag = Symbol.for("pi-notification.credential-store-error");

/** The adapter passes only classified signals. Pi may load distinct copies of this module. */
export class CredentialStoreError extends Error {
  readonly [storeErrorTag] = true;

  static is(error: unknown): error is CredentialStoreError {
    return error instanceof Error && storeErrorTag in error;
  }
  readonly code: StoreFailure;
  readonly stage?: "load" | "connect" | StoreOperation;

  constructor(code: StoreFailure, stage?: CredentialStoreError["stage"]) {
    super(code);
    this.code = code;
    this.stage = stage;
  }
}

export interface CredentialIssue {
  code: StoreFailure | "missing" | "invalid_environment" | "invalid_input" | "environment_override";
  stage: StoreOperation | "load" | "connect" | "environment";
  message: string;
}
export interface CredentialStatus {
  source: "vault" | "file" | "environment" | "missing";
  state: "configured" | "missing" | "unavailable" | "read-failed";
  revision: number;
  message: string;
  issue?: CredentialIssue;
}
export type CredentialResult = { ok: true; message: string } | { ok: false; message: string; issue: CredentialIssue };
export type CredentialSavePlan = { kind: "blocked"; issue: CredentialIssue }
  | { kind: "direct"; save(value: string): CredentialResult }
  | { kind: "confirm-file"; path: string; save(value: string): CredentialResult };

export interface MailCredentials {
  status(): CredentialStatus;
  localStatus(): CredentialStatus;
  prepareSave(): CredentialSavePlan;
  /** Only the mail transport should request the value. Never serialize the result. */
  read(): { value: string; status: CredentialStatus } | { value?: undefined; status: CredentialStatus; issue: CredentialIssue };
  storage?(): { mode: CredentialMode; filePath?: string } | { issue: CredentialIssue };
  selectStorage?(mode: CredentialMode): CredentialResult;
  managementIssue(): CredentialIssue | undefined;
  save(value: string, expectedMode?: CredentialMode): CredentialResult;
  delete(expectedMode?: CredentialMode): CredentialResult;
}

export function validCode(value: string): boolean { return value.length > 0 && value.length <= 128 && !/[^\x21-\x7e]/u.test(value); }

const operationLabel: Record<StoreOperation, string> = {
  prepare: "无法打开本机凭据库", read: "凭据读取失败", write: "授权码保存失败", delete: "授权码删除失败",
  verify: "凭据变更后校验失败，无法确认结果", select: "无法更改凭据存储方式",
};
const failureLabel: Record<StoreFailure, string> = {
  native_load_failed: "原生 keyring 模块加载失败，请检查插件安装及平台二进制",
  service_unavailable: "系统凭据服务不可用；Linux 请检查当前用户的会话 D-Bus 和 Secret Service",
  locked: "系统凭据库未解锁，请解锁后重试",
  access_denied: "系统凭据库拒绝访问，请检查当前用户的权限",
  unknown: "原因未确定，请检查本机凭据库",
  unsafe_path: "本机文件路径不安全，请检查文件类型、所有者、权限或符号链接",
  invalid_file: "本机凭据文件格式无效，请检查账号目录下的凭据文件",
  file_access_denied: "无法访问本机凭据文件，请检查当前系统用户的权限",
  file_io_failed: "本机凭据文件读写失败，请检查文件系统和可用空间",
  store_changed: "其他 Pi 实例已更改凭据存储方式，请重新打开此操作",
  store_busy: "本机凭据存储正在修改；若持续出现，请检查凭据目录中的 .store-lock",
  verification_failed: "回读不一致，请检查当前凭据状态",
};
function classifyIssue(error: unknown, operation: StoreOperation, help: string): CredentialIssue {
  const failure = CredentialStoreError.is(error) ? error : undefined;
  const code = failure?.code ?? "unknown";
  const stage = failure?.stage ?? operation;
  const label = stage === "load" || stage === "connect" ? operationLabel[operation] : operationLabel[stage];
  return { code, stage, message: `${label}：${failureLabel[code]}。${help}` };
}

export const createQqCredentials = createMailCredentials;
export function createMailCredentials(
  system: CredentialStore,
  environment: () => string | undefined,
  selection?: CredentialSelection,
  environmentName = QQ_AUTH_ENV,
): MailCredentials {
  const help = `无本机凭据库也可在启动 Pi 前通过 ${environmentName} 注入授权码。`;
  const storeIssue = (error: unknown, operation: StoreOperation, includeHelp = true) => classifyIssue(error, operation, includeHelp ? help : "");
  let revision = 0;
  const current = () => selection?.current() ?? { mode: "system" as const, store: system };
  const failure = (issue: CredentialIssue): CredentialResult => ({ ok: false, message: issue.message, issue });
  const injectionNote = () => readEnvironment()?.status.source === "environment" ? "当前启动环境中的授权码不变，需在注入来源管理并重启 Pi。" : "";
  const readEnvironment = (): ReturnType<MailCredentials["read"]> | undefined => {
    let injected: string | undefined;
    try { injected = environment(); }
    catch (error) {
      const issue = storeIssue(error, "read");
      return { issue, status: { source: "vault", state: "unavailable", revision, message: issue.message, issue } };
    }
    // Neither a valid nor a malformed explicit override should touch the system vault.
    if (injected?.trim()) {
      if (validCode(injected)) return { value: injected, status: { source: "environment", state: "configured", revision,
        message: "由启动环境提供（优先于本机凭据库）" } };
      const issue: CredentialIssue = { code: "invalid_environment", stage: "environment",
        message: `环境注入授权码无效，需为 1–128 位且不含空格或控制字符。请修正 ${environmentName} 后重启 Pi。` };
      return { issue, status: { source: "environment", state: "read-failed", revision, message: issue.message, issue } };
    }
  };
  const readLocal: MailCredentials["read"] = () => {
    let source: "vault" | "file" = "vault";
    try {
      const { mode, store } = current();
      if (mode === "file") source = "file";
      const value = store.get();
      if (value) return { value, status: { source, state: "configured", revision,
        message: mode === "file" ? "已保存于本机文件（未加密）" : "已保存于本机凭据库" } };
      const issue: CredentialIssue = { code: "missing", stage: "read", message: `未配置授权码。${help}` };
      return { issue, status: { source: "missing", state: "missing", revision, message: issue.message, issue } };
    } catch (error) {
      const issue = storeIssue(error, "read");
      const readFailed = issue.code === "unknown" || issue.code === "invalid_file" || issue.code === "file_io_failed";
      return { issue, status: { source, state: readFailed ? "read-failed" : "unavailable", revision, message: issue.message, issue } };
    }
  };

  const read: MailCredentials["read"] = () => readEnvironment() ?? readLocal();
  const invalidInput: CredentialIssue = { code: "invalid_input", stage: "write", message: "请输入 1–128 位不含空格或控制字符的邮箱授权码。" };
  const injectionBlock = (): CredentialIssue | undefined => {
    const injected = readEnvironment();
    return injected && (injected.status.issue ?? { code: "environment_override", stage: "environment",
      message: "授权码由启动环境提供，请在启动环境中更新后重启 Pi。" });
  };

  function change(operation: "write" | "delete", value: string | undefined, expectedMode?: CredentialMode): CredentialResult {
    // Resolve once for each mutation. Never verify against, or mutate, a different backend.
    revision++;
    let target: ReturnType<typeof current>;
    try {
      target = current();
      if (expectedMode !== undefined && target.mode !== expectedMode) throw new CredentialStoreError("store_changed");
      if (value === undefined) target.store.delete();
      else target.store.set(value);
    } catch (error) { return failure(storeIssue(error, operation)); }
    try {
      if (selection && current().mode !== target.mode) throw new CredentialStoreError("store_changed");
      if ((target.store.get() || undefined) !== value) return failure({ code: "verification_failed", stage: "verify",
        message: "凭据变更后校验失败，无法确认结果。请检查本机凭据库后重试。" });
    } catch (error) { return failure(storeIssue(error, "verify")); }
    const destination = target.mode === "file" ? credentialModeLabel.file : "本机凭据库";
    const message = operation === "write" ? `授权码已保存到${destination}，供当前系统用户的所有对话使用。`
      : "已删除本机凭据副本，影响当前系统用户的所有对话；不改变渠道开关或路由。";
    return { ok: true, message: message + injectionNote() };
  }

  function saveConfirmedFile(store: CredentialStore, write: (value: string) => void, value: string): CredentialResult {
    const injected = injectionBlock();
    if (injected) return failure(injected);
    if (!validCode(value)) return failure(invalidInput);
    // Recovering service or a different preflight error invalidates the recommendation.
    try {
      store.get();
      return failure({ code: "store_changed", stage: "prepare", message: "系统凭据库已可用，请重新连接邮箱。" });
    } catch (error) {
      const issue = storeIssue(error, "prepare");
      if (issue.code !== "service_unavailable") return failure(issue);
    }
    revision++;
    try {
      write(value);
      return { ok: true, message: "授权码已保存到本机文件，供当前系统用户的所有对话使用。" };
    } catch (error) {
      const issue = storeIssue(error, "write", false);
      let state: string;
      try { state = `当前选择：${credentialModeLabel[current().mode]}。`; }
      catch { state = "无法确认当前选用的存储。"; }
      return failure({ ...issue, message: `${issue.message} ${state}未能确认保存结果，请在高级设置检查本机凭据。` });
    }
  }

  function prepareSave(): CredentialSavePlan {
    const injected = injectionBlock();
    if (injected) return { kind: "blocked", issue: injected };
    let target: ReturnType<typeof current>;
    try { target = current(); }
    catch (error) { return { kind: "blocked", issue: storeIssue(error, "prepare") }; }
    try { target.store.get(); }
    catch (error) {
      const issue = storeIssue(error, "prepare");
      if (issue.code !== "service_unavailable" || target.mode !== "system" || !selection?.prepareFileSave) return { kind: "blocked", issue };
      try {
        const file = selection.prepareFileSave();
        return { kind: "confirm-file", path: file.path, save: (value) => saveConfirmedFile(target.store, file.write, value) };
      } catch (error) { return { kind: "blocked", issue: storeIssue(error, "prepare") }; }
    }
    return { kind: "direct", save(value) {
      const injected = injectionBlock();
      if (injected) return failure(injected);
      return validCode(value) ? change("write", value, target.mode) : failure(invalidInput);
    } };
  }

  return {
    read,
    status: () => read().status,
    localStatus: () => readLocal().status,
    prepareSave,
    ...(selection ? {
      storage() {
        try { return { mode: current().mode, ...(selection.filePath ? { filePath: selection.filePath() } : {}) }; }
        catch (error) { return { issue: storeIssue(error, "prepare") }; }
      },
      selectStorage(mode: CredentialMode): CredentialResult {
        revision++;
        try {
          selection.select(mode);
          if (current().mode !== mode) throw new CredentialStoreError("store_changed");
          return { ok: true, message: `已选择${credentialModeLabel[mode]}。未复制或删除其他存储中的凭据。${injectionNote()}` };
        } catch (error) { return failure(storeIssue(error, "select")); }
      },
    } : {}),
    managementIssue() {
      try { current().store.check(); return undefined; }
      catch (error) { return storeIssue(error, "prepare"); }
    },
    save(value, expectedMode) {
      if (!validCode(value)) return failure(invalidInput);
      return change("write", value, expectedMode);
    },
    delete: (expectedMode) => change("delete", undefined, expectedMode),
  };
}
