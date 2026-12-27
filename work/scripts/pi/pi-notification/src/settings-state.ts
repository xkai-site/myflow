/** Session snapshots and sparse default transactions. No presentation, IO or host context. */
import { containsCredentialKey, defaultConfig, guardMailTarget, mergeConfig, stripLegacyContent, type ConfigProblem } from "./config.ts";
import {
  getPathValue,
  hasPath,
  isPlainObject,
  mergePatch,
  removePath,
  setPatchPath,
  type ConfigPatch,
} from "./patch.ts";
import { mailTargetId, sameMailTarget } from "./mail/identity.ts";
import { declarationProblems } from "./providers/catalog.ts";
import type { NotificationConfig } from "./types.ts";
import type { SettingItem, SettingPatch, SettingValue, SimpleSettingPatch } from "./settings.ts";

export interface SessionOverlay {
  patch: ConfigPatch;
  /** 邮箱开启只授权一个目标。关闭及其他渠道仍用布尔值。 */
  providers: Record<string, boolean | { mailTarget: string }>;
  providerOptions: Record<string, Record<string, unknown>>;
  /** Only explicitly added mailboxes may create a channel absent from disk. */
  mailboxes?: string[];
  /** 只用于本次恢复的诊断，不写回会话。 */
  recoveryWarning?: string;
}
export const SESSION_OVERLAY_ENTRY = "notify-session-overlay";
export function emptyOverlay(): SessionOverlay {
  return { patch: {}, providers: {}, providerOptions: {} };
}
export function isEmptyOverlay(overlay: SessionOverlay): boolean {
  return (
    !overlay.recoveryWarning &&
    !overlay.mailboxes?.length &&
    !Object.keys(overlay.patch).length &&
    !Object.keys(overlay.providers).length &&
    !Object.keys(overlay.providerOptions).length
  );
}
function notificationPatch(patch: ConfigPatch): ConfigPatch {
  const { api: _api, providers: _providers, ...allowed } = structuredClone(patch);
  return stripLegacyContent(allowed);
}

const UNREADABLE = "无法可靠读取会话快照，已关闭本对话通知，请核对后重新开启。";

export function unreadableOverlay(previous?: SessionOverlay): SessionOverlay {
  const providers = Object.fromEntries(Object.keys(previous?.providers ?? {}).map(id => [id, false]));
  return { patch: { enabled: false }, providers, providerOptions: {}, recoveryWarning: UNREADABLE };
}

/** 两个映射的键是渠道 ID，只有值是配置。无原型字典也能原样接收文件中已有的特殊 ID。 */
export function overlayFromEntry(value: unknown, previous?: SessionOverlay): SessionOverlay | undefined {
  if (!isPlainObject(value)) return undefined;
  const { providers: gates, providerOptions: options, mailboxes, patch: raw, ...metadata } = value;
  const rawPatch = isPlainObject(raw) ? stripLegacyContent(raw) : {};
  let damaged = containsCredentialKey(metadata) || containsCredentialKey(rawPatch);
  if (damaged && !previous) return undefined;
  const allowed = notificationPatch(rawPatch);
  const unsafePatch = damaged && containsCredentialKey(allowed);
  const patch = unsafePatch ? {} : allowed;
  const providers: SessionOverlay["providers"] = Object.create(null);
  const providerOptions: SessionOverlay["providerOptions"] = Object.create(null);
  const unreadable = !isPlainObject(raw) || unsafePatch || !isPlainObject(gates)
    || (options !== undefined && !isPlainObject(options)) || (mailboxes !== undefined && !Array.isArray(mailboxes));
  if (isPlainObject(gates)) {
    for (const [id, gate] of Object.entries(gates)) {
      if (typeof gate === "boolean") {
        providers[id] = gate;
        continue;
      }
      const unsafe = containsCredentialKey(gate);
      if (!unsafe && isPlainObject(gate) && typeof gate.mailTarget === "string" && /^[A-F0-9]{64}$/.test(gate.mailTarget)) {
        providers[id] = { mailTarget: gate.mailTarget };
        continue;
      }
      if (unsafe && !previous) return undefined;
      damaged = true;
      if (previous || isPlainObject(gate)) providers[id] = false;
    }
  }
  if (isPlainObject(options)) {
    for (const [id, fields] of Object.entries(options)) {
      if (isPlainObject(fields) && !containsCredentialKey(fields)) {
        providerOptions[id] = fields;
        continue;
      }
      if (!previous) return undefined;
      damaged = true;
      providers[id] = false;
    }
  }
  const validIds: string[] = [];
  if (Array.isArray(mailboxes)) {
    for (const id of mailboxes) {
      if (validMailboxId(id)) validIds.push(id);
      else {
        if (!previous) return undefined;
        damaged = true;
        if (typeof id === "string") providers[id] = false;
      }
    }
  } else if (!previous && mailboxes !== undefined) return undefined;

  // 损坏的快照不是“撤销最后一次修改”。缺失的旧开关只可用于收紧权限，不回放旧账号或开启授权。
  if (previous && (damaged || unreadable)) {
    for (const id of Object.keys(previous.providers)) providers[id] ??= false;
    if (previous.patch.enabled === false || unreadable) patch.enabled = false;
  }
  const result: SessionOverlay = { patch, providers: { ...providers }, providerOptions: { ...providerOptions } };
  if (Array.isArray(mailboxes)) result.mailboxes = validIds;
  if (previous && unreadable) result.recoveryWarning = UNREADABLE;
  else if (previous && damaged) result.recoveryWarning = "会话快照含无效或敏感字段，已忽略异常项并关闭无法确认的渠道，请核对。";
  return result;
}
export function overlayEntryData(sessionId: string | undefined, overlay: SessionOverlay, at: number) {
  return {
    sessionId,
    patch: notificationPatch(overlay.patch),
    providers: overlay.providers,
    providerOptions: overlay.providerOptions,
    ...(overlay.mailboxes ? { mailboxes: overlay.mailboxes } : {}),
    at,
  };
}
/** Fork/clone entries belong to the old session. Each matching entry is a complete snapshot. */
export function restoreOverlayFromEntries(entries: readonly unknown[], sessionId: string | undefined): SessionOverlay {
  let overlay = emptyOverlay();
  if (sessionId === undefined) return unreadableOverlay();
  for (const entry of entries) {
    if (!isPlainObject(entry) || entry.type !== "custom" || entry.customType !== SESSION_OVERLAY_ENTRY) continue;
    if (!isPlainObject(entry.data) || typeof entry.data.sessionId !== "string") {
      overlay = unreadableOverlay(overlay);
      continue;
    }
    if (entry.data.sessionId === sessionId) overlay = overlayFromEntry(entry.data, overlay) ?? unreadableOverlay(overlay);
  }
  return overlay;
}
export function validMailboxId(id: unknown): id is string {
  return typeof id === "string" && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(id)
    && !(id in Object.prototype);
}

export function applyOverlay(
  base: NotificationConfig,
  overlay: SessionOverlay
): { config: NotificationConfig; problems: ConfigProblem[]; warnings?: ConfigProblem[] } {
  if (isEmptyOverlay(overlay)) return { config: base, problems: [] };
  const { config, errors, warnings } = mergeConfig(base, notificationPatch(overlay.patch), SESSION_OVERLAY_ENTRY);
  if (overlay.recoveryWarning) warnings.push({ path: SESSION_OVERLAY_ENTRY, message: overlay.recoveryWarning });
  // mergeConfig 已保留合法字段。无法判定路由、规则或总开关时，不能用更宽松的默认值代替。
  for (const problem of errors) {
    const [group, key] = problem.path.split(".");
    if (group === "channels") config.channels = [];
    else if (group === "content") config.content.mode = "brief";
    else if (group === "rules" && key && Object.hasOwn(config.rules, key)) config.rules[key as keyof typeof config.rules].enabled = false;
    else if (group !== "coalesce" && group !== "delivery" && group !== "shutdownFlushMs") config.enabled = false;
  }

  // 渠道声明在磁盘层已校验。逐个合并会话选项，禁止一个冲突使其他开关回退到磁盘值。
  const mailboxes = new Set(overlay.mailboxes);
  for (const id of mailboxes) {
    if (!config.providers.some(provider => provider.id === id)) config.providers.push({ id, type: "email", enabled: false, options: {} });
  }
  for (const provider of config.providers) {
    const { id, type } = provider;
    const gate = Object.hasOwn(overlay.providers, id) ? overlay.providers[id] : undefined;
    const fields = Object.hasOwn(overlay.providerOptions, id) ? overlay.providerOptions[id] : undefined;
    if (type !== "email" && (mailboxes.has(id) || typeof gate === "object" || fields)) {
      provider.enabled = false;
      errors.push({ path: `providers.${id}.options`, message: "会话邮箱与默认渠道类型冲突，已关闭该渠道，请核对渠道 ID。" });
      continue;
    }
    if (fields) {
      // transport 必须整体替换，不能继承旧主机或认证用户名。
      const options = { ...provider.options, ...fields };
      const issues = declarationProblems(type, options);
      if (issues.length) {
        provider.enabled = false;
        for (const issue of issues) errors.push({ path: `providers.${id}.options`, message: `渠道已关闭：${issue.message}` });
        continue;
      }
      provider.options = options;
    }
    const { options } = provider;
    if (type !== "email" || gate === false) {
      if (gate !== undefined) provider.enabled = gate === true;
      continue;
    }
    if (gate === undefined) {
      // 沿用默认开关时，单独覆盖的参数也不能借用另一目标的开启状态。
      if (!provider.enabled || !fields) continue;
      const original = base.providers.find(entry => entry.id === id);
      if (original && sameMailTarget(original.options, options)) continue;
    } else if (gate !== true && gate.mailTarget === mailTargetId(options)) {
      provider.enabled = true;
      continue;
    }
    provider.enabled = false;
    warnings.push({ path: `providers.${id}.enabled`, message: "无法确认本对话已授权当前邮箱目标，请核对后重新开启。" });
  }
  return { config, problems: errors, warnings };
}

export function sessionOverrideValue(overlay: SessionOverlay, item: SettingItem): unknown {
  if (item.paths) {
    const values = item.paths.map((path) => getPathValue(overlay.patch, path));
    if (values.every((value) => value === undefined)) return undefined;
    return values.some((value) => value === undefined) ? "partial" : item.combine!(values);
  }
  if (item.providerId !== undefined) {
    return item.providerOptionPath
      ? getPathValue(overlay.providerOptions[item.providerId], item.providerOptionPath)
      : Object.hasOwn(overlay.providers, item.providerId)
      ? overlay.providers[item.providerId] !== false
      : undefined;
  }
  return getPathValue(overlay.patch, item.userPath);
}
export function builtinDefaultValue(item: SettingItem): unknown {
  if (item.providerId !== undefined) {
    if (item.providerOptionPath)
      return getPathValue(
        defaultConfig().providers.find((provider) => provider.id === item.providerId)?.options,
        item.providerOptionPath
      );
    return item.providerId !== "email";
  }
  return item.read(defaultConfig());
}
export function providerDefinitionSource(item: SettingItem, rawUser: unknown): "default" | "user" {
  const providers = getPathValue(rawUser, "providers");
  return item.providerId !== undefined &&
    Array.isArray(providers) &&
    providers.some((entry) => isPlainObject(entry) && entry.id === item.providerId)
    ? "user"
    : "default";
}
export function settingSnapshot(item: SettingItem, config: NotificationConfig): SettingPatch {
  return item.snapshot?.(config) ?? item.patch(item.read(config) as SettingValue | SettingValue[]);
}
export function patchOperations(patch: SettingPatch): SimpleSettingPatch[] {
  return patch.kind === "compound" ? patch.operations : [patch];
}
/** A reviewed batch owns only listed leaves, not unrelated selected-provider switches. */
export function pendingPatch(items: readonly SettingItem[], config: NotificationConfig): SettingPatch {
  return {
    kind: "compound",
    operations: items.flatMap((item) => patchOperations(item.patch(item.read(config) as SettingValue | SettingValue[]))),
  };
}
/** Pure transaction candidate; validation happens before the caller commits one session snapshot. */
export function applySettingPatch(overlay: SessionOverlay, current: NotificationConfig, patch: SettingPatch): SessionOverlay {
  const next = structuredClone(overlay);
  for (const operation of patchOperations(patch)) {
    if (operation.kind === "path") next.patch = setPatchPath(next.patch, operation.path, operation.value);
    else if (operation.kind === "providerOption") {
      const { id, optionPath, value } = operation;
      const fields = Object.hasOwn(next.providerOptions, id) ? next.providerOptions[id] : {};
      next.providerOptions = { ...next.providerOptions, [id]: setPatchPath(fields, optionPath, value) };
    } else {
      const { id, value } = operation;
      const provider = current.providers.find(entry => entry.id === id);
      let gate: SessionOverlay["providers"][string] = value;
      if (value && provider?.type === "email") {
        const mailTarget = mailTargetId(provider.options);
        gate = mailTarget ? { mailTarget } : false;
      }
      next.providers = { ...next.providers, [id]: gate };
    }
  }
  return next;
}
export function itemRemovals(item: SettingItem, config: NotificationConfig, overlay: SessionOverlay) {
  if (item.paths) return item.paths.map((path) => ({ kind: "path" as const, path }));
  return [
    item.providerId
      ? item.providerOptionPath
        ? { kind: "providerOption" as const, id: item.providerId, optionPath: item.providerOptionPath }
        : { kind: "provider" as const, id: item.providerId }
      : { kind: "path" as const, path: item.userPath },
  ];
}

export function hasUserDefault(rawUser: unknown, item: SettingItem): boolean {
  if (item.paths) return item.paths.some((path) => hasPath(rawUser, path));
  if (item.providerId !== undefined) {
    const entry = rawProvider(rawUser, item.providerId);
    return item.providerOptionPath ? hasPath(entry, `options.${item.providerOptionPath}`) : hasPath(entry, "enabled");
  }
  return hasPath(rawUser, item.userPath);
}
export function userDefaultValue(rawUser: unknown, item: SettingItem): unknown {
  if (!hasUserDefault(rawUser, item)) return undefined;
  if (item.paths) {
    const values = item.paths.map((path) => getPathValue(rawUser, path));
    return values.some((value) => value === undefined) ? "partial" : item.combine!(values);
  }
  if (item.providerId !== undefined) {
    const entry = rawProvider(rawUser, item.providerId);
    return getPathValue(entry, item.providerOptionPath ? `options.${item.providerOptionPath}` : "enabled");
  }
  return getPathValue(rawUser, item.userPath);
}
function rawProvider(raw: unknown, id: string): Record<string, unknown> | undefined {
  const providers = getPathValue(raw, "providers");
  return Array.isArray(providers) ? providers.find((entry) => isPlainObject(entry) && entry.id === id) : undefined;
}

/** Rebuild from raw JSON inside the file transaction. Never freeze other conversation options. */
function providerUserFilePatch(
  raw: unknown,
  id: string,
  type: string,
  update: (entry: ConfigPatch) => ConfigPatch
): ConfigPatch {
  const providers = getPathValue(raw, "providers");
  const entries = Array.isArray(providers) ? structuredClone(providers) : [];
  const index = entries.findIndex((entry) => isPlainObject(entry) && entry.id === id);
  if (index >= 0 && entries[index].type !== type) throw new Error("渠道类型已更改，请重新加载");
  const newMailbox = index < 0 && type === "email" && id !== "email";
  if (newMailbox && (!Array.isArray(providers) || (entries.length === 1 && entries[0].id === "email" && entries[0].type === "email"))) {
    // Expanding an implicit terminal + email pair must not remove the terminal.
    entries.push({ id: "terminal", type: "terminal" });
  }
  const entry = index < 0 ? { id, type, ...(newMailbox ? { enabled: false } : {}) } : entries[index];
  const updated = update(entry);
  if (index < 0) entries.push(updated);
  else entries[index] = updated;
  return { providers: entries };
}
export function channelUserFilePatch(raw: unknown, id: string, type: string, value: boolean): ConfigPatch {
  return providerUserFilePatch(raw, id, type, (entry) => ({ ...entry, enabled: value }));
}
export function providerOptionUserFilePatch(
  raw: unknown,
  id: string,
  type: string,
  path: string,
  value: unknown
): ConfigPatch {
  return providerUserFilePatch(raw, id, type, (entry) => ({
    ...entry,
    options: setPatchPath(isPlainObject(entry.options) ? entry.options : {}, path, value),
  }));
}
export function settingUserFilePatch(raw: unknown, config: NotificationConfig, patch: SettingPatch): ConfigPatch {
  let sparse: ConfigPatch = isPlainObject(raw) ? structuredClone(raw) : {};
  let result: ConfigPatch = {};
  const targets = new Set<string>();
  for (const operation of patchOperations(patch)) {
    if (operation.kind === "providerOption" && (operation.optionPath === "from" || operation.optionPath === "transport")) {
      targets.add(operation.id);
    }
    const provider =
      operation.kind !== "path" ? config.providers.find((entry) => entry.id === operation.id) : undefined;
    const single =
      operation.kind === "path"
        ? setPatchPath({}, operation.path, operation.value)
        : operation.kind === "providers"
        ? channelUserFilePatch(sparse, operation.id, provider?.type ?? "terminal", operation.value)
        : providerOptionUserFilePatch(
            sparse,
            operation.id,
            provider?.type ?? "email",
            operation.optionPath,
            operation.value
          );
    sparse = mergePatch(sparse, single);
    result = mergePatch(result, single);
  }
  for (const id of targets) guardMailTarget(raw, result, id, config.providers.find(provider => provider.id === id));
  return result;
}

/** 只校验本次写入的新增路由；旧文件里的未知 ID 仍可保留或移除。 */
export function validateSettingsSave(raw: ConfigPatch, saved: NotificationConfig, current: NotificationConfig, patch: SettingPatch): ConfigProblem[] {
  for (const op of patchOperations(patch)) {
    if (op.kind === "providers" && op.value) {
      const provider = saved.providers.find(entry => entry.id === op.id);
      const active = current.providers.find(entry => entry.id === op.id);
      if (provider?.type === "email" && provider.options.from && provider.options.transport && active && !sameMailTarget(active.options, provider.options)) {
        return [{ path: `providers.${op.id}`, message: "默认邮箱账号与当前授权目标不同，请先保存账号或在邮箱页一起保存。" }];
      }
    }
    if (op.kind === "path" && (op.path === "channels" || op.path.endsWith(".channels")) && Array.isArray(op.value)) {
      const previous = getPathValue(raw, op.path);
      for (const id of op.value) {
        if (saved.providers.some(provider => provider.id === id) || (Array.isArray(previous) && previous.includes(id))) continue;
        return [{ path: op.path, message: `请先保存渠道 ${id}，或在首页一起保存。` }];
      }
    }
  }
  return [];
}

/** Drop only this item's override, pruning empty ancestors and retaining independent gates. */
export function clearItemOverride(overlay: SessionOverlay, item: SettingItem): SessionOverlay {
  const next = structuredClone(overlay);
  if (item.paths) {
    for (const path of item.paths ?? [item.userPath]) next.patch = removePath(next.patch, path);
  } else if (item.providerId !== undefined) {
    if (item.providerOptionPath) {
      const options = removePath(next.providerOptions[item.providerId] ?? {}, item.providerOptionPath);
      if (Object.keys(options).length) next.providerOptions[item.providerId] = options;
      else delete next.providerOptions[item.providerId];
    } else {
      delete next.providers[item.providerId];
    }
  } else next.patch = removePath(next.patch, item.userPath);
  return next;
}
