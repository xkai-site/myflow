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
import type { NotificationConfig } from "./types.ts";
import type { SettingItem, SettingPatch, SettingValue, SimpleSettingPatch } from "./settings.ts";

export interface SessionOverlay {
  patch: ConfigPatch;
  /** 邮箱开启只授权一个目标。关闭及其他渠道仍用布尔值。 */
  providers: Record<string, boolean | { mailTarget: string }>;
  providerOptions: Record<string, Record<string, unknown>>;
  /** Only explicitly added mailboxes may create a channel absent from disk. */
  mailboxes?: string[];
}
export const SESSION_OVERLAY_ENTRY = "notify-session-overlay";
export function emptyOverlay(): SessionOverlay {
  return { patch: {}, providers: {}, providerOptions: {} };
}
export function isEmptyOverlay(overlay: SessionOverlay): boolean {
  return (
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

/** Session files are an external boundary. Empty snapshots must survive reload; API stays file-only. */
export function overlayFromEntry(value: unknown): SessionOverlay | undefined {
  if (!isPlainObject(value)) return undefined;
  const rawPatch = isPlainObject(value.patch) ? stripLegacyContent(value.patch) : {};
  if (containsCredentialKey({ ...value, patch: rawPatch })) return undefined;
  const patch = notificationPatch(rawPatch);
  const providers: SessionOverlay["providers"] = {};
  if (isPlainObject(value.providers)) {
    for (const [id, gate] of Object.entries(value.providers)) {
      if (typeof gate === "boolean") providers[id] = gate;
      else if (isPlainObject(gate)) {
        const target = gate.mailTarget;
        providers[id] = typeof target === "string" && /^[A-F0-9]{64}$/.test(target) ? { mailTarget: target } : false;
      }
    }
  }
  const providerOptions: SessionOverlay["providerOptions"] = {};
  if (isPlainObject(value.providerOptions)) {
    for (const [id, options] of Object.entries(value.providerOptions))
      if (isPlainObject(options)) providerOptions[id] = options;
  }
  if (value.mailboxes !== undefined) {
    if (!Array.isArray(value.mailboxes) || !value.mailboxes.every(validMailboxId)) return undefined;
    return { patch, providers, providerOptions, mailboxes: value.mailboxes };
  }
  return { patch, providers, providerOptions };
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
  if (sessionId === undefined) return overlay;
  for (const entry of entries) {
    if (!isPlainObject(entry) || entry.type !== "custom" || entry.customType !== SESSION_OVERLAY_ENTRY) continue;
    if (!isPlainObject(entry.data) || entry.data.sessionId !== sessionId) continue;
    const restored = overlayFromEntry(entry.data);
    if (restored) overlay = restored;
  }
  return overlay;
}
export function validMailboxId(id: unknown): id is string {
  return typeof id === "string" && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(id)
    && !(id in Object.prototype) && !containsCredentialKey({ [id]: true });
}

export function applyOverlay(
  base: NotificationConfig,
  overlay: SessionOverlay
): { config: NotificationConfig; problems: ConfigProblem[]; warnings?: ConfigProblem[] } {
  if (isEmptyOverlay(overlay)) return { config: base, problems: [] };
  const raw = notificationPatch(overlay.patch);
  if (overlay.mailboxes?.length || Object.keys(overlay.providerOptions).length) {
    const declarations = [...base.providers];
    for (const id of overlay.mailboxes ?? []) {
      const existing = declarations.find(provider => provider.id === id);
      if (!existing) declarations.push({ id, type: "email", enabled: false, options: {} });
      else if (existing.type !== "email") return { config: base, problems: [{ path: "providers", message: "邮箱 ID 与其他渠道冲突" }] };
    }
    raw.providers = declarations.map(provider => {
      const { id } = provider;
      const options = Object.hasOwn(overlay.providerOptions, id) ? overlay.providerOptions[id] : undefined;
      return {
        ...provider,
        // An SMTP target is atomic. Changing profile must not keep the old host or auth user.
        ...(options ? { options: provider.type === "email" ? { ...provider.options, ...options } : mergePatch(provider.options, options) } : {}),
      };
    });
  }
  const merged = mergeConfig(base, raw, SESSION_OVERLAY_ENTRY);
  if (merged.errors.length) return { config: base, problems: merged.errors };

  // 在合并并校验完地址和连接参数后比较实际目标。不能用本次加载的目标补签旧记录。
  const warnings: ConfigProblem[] = [];
  for (const provider of merged.config.providers) {
    const { id, type, options } = provider;
    const gate = Object.hasOwn(overlay.providers, id) ? overlay.providers[id] : undefined;
    if (type !== "email" || gate === false) {
      if (gate !== undefined) provider.enabled = gate === true;
      continue;
    }
    if (gate === undefined) {
      // 沿用默认开关时，单独覆盖的参数也不能借用另一目标的开启状态。
      if (!provider.enabled || !Object.hasOwn(overlay.providerOptions, id)) continue;
      const original = base.providers.find(entry => entry.id === id);
      if (original && sameMailTarget(original.options, options)) continue;
    } else if (gate !== true && gate.mailTarget === mailTargetId(options)) {
      provider.enabled = true;
      continue;
    }
    provider.enabled = false;
    warnings.push({ path: `providers.${id}.enabled`, message: "无法确认本对话已授权当前邮箱目标，请核对后重新开启。" });
  }
  return { config: merged.config, problems: [], warnings };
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
    else if (operation.kind === "providerOption")
      next.providerOptions[operation.id] = setPatchPath(
        next.providerOptions[operation.id] ?? {},
        operation.optionPath,
        operation.value
      );
    else {
      const provider = current.providers.find(entry => entry.id === operation.id);
      if (operation.value && provider?.type === "email") {
        const mailTarget = mailTargetId(provider.options);
        next.providers[operation.id] = mailTarget ? { mailTarget } : false;
      } else {
        next.providers[operation.id] = operation.value;
      }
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
