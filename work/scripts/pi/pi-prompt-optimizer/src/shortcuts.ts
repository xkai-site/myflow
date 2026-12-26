import type { ExtensionUIContext, KeybindingsManager } from "@earendil-works/pi-coding-agent";
import type { Keybinding, KeyId } from "@earendil-works/pi-tui";
import { OptimizationError } from "./errors.ts";

export const defaultShortcuts = { refineKey: "alt+o", undoKey: "alt+z", clearKey: "alt+c" } as const;
export type ShortcutField = keyof typeof defaultShortcuts;
export const shortcutFields = Object.keys(defaultShortcuts) as ShortcutField[];
export type ShortcutSettings = Partial<Record<ShortcutField, KeyId>>;

export function shortcuts({
  refineKey = defaultShortcuts.refineKey,
  undoKey = defaultShortcuts.undoKey,
  clearKey,
}: ShortcutSettings) {
  if (refineKey === undoKey) throw new OptimizationError("Refine and Undo need different shortcuts.");
  // 旧配置可能已在主编辑器绑定 Alt+C。Clear 只在 Guidelines 生效，缺省时不让旧配置失效。
  if (clearKey === refineKey) throw new OptimizationError("Clear and Refine need different shortcuts.");
  if (clearKey === undoKey) throw new OptimizationError("Clear and Undo need different shortcuts.");
  return { refineKey, undoKey, clearKey: clearKey ?? defaultShortcuts.clearKey };
}

export function parseShortcut(value: unknown): KeyId {
  const key = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!/^(?:(?:alt|ctrl)\+[a-z]|f(?:[1-9]|1[0-2]))$/.test(key)) {
    throw new OptimizationError("Use Alt or Ctrl with a letter, or F1–F12.");
  }
  // 传统终端中这些控制字符与退格、Tab、换行或提交无法区分。
  if (/^ctrl\+[hijm]$/.test(key)) throw new OptimizationError("This shortcut conflicts with a terminal key.");
  return key as KeyId;
}

export function keyLabel(key: KeyId) {
  return key.split("+").map(part => part.charAt(0).toUpperCase() + part.slice(1)).join("+");
}

export class Shortcuts {
  private readonly keys: KeybindingsManager;
  private configured?: Required<ShortcutSettings>;

  constructor(keys: KeybindingsManager) {
    this.keys = keys;
  }

  matches(field: ShortcutField, matchesKey: (key: KeyId) => boolean) {
    const key = this.configured?.[field];
    // Pi 在 session_start 之后才重载键位，按键时以当前绑定为准，不丢弃设置。
    return key !== undefined && matchesKey(key) && !this.conflict(field, key);
  }

  get undoKey() {
    const key = this.configured?.undoKey;
    return key && !this.conflict("undoKey", key) ? key : undefined;
  }

  get recallKey() {
    return this.keys.getKeys("app.message.dequeue")[0];
  }

  conflict(field: ShortcutField, key: KeyId) {
    // Pi 还把传统的 ESC p 识别为 Alt+↑（撤回），不能只比较键名。
    const legacy = key.startsWith("alt+") ? `\x1b${key.slice(4)}` : undefined;
    for (const [action, binding] of Object.entries(this.keys.getResolvedBindings())) {
      const keys = Array.isArray(binding) ? binding : [binding];
      if (!keys.includes(key) && !(legacy && this.keys.matches(legacy, action as Keybinding))) continue;
      // WSL 默认 Alt+Z 撤销编辑。没有可撤销的优化时仍交给原生编辑器。
      if (field === "undoKey" && action === "tui.editor.undo") continue;
      // 会话列表和模型选择器的局部键可复用，但 Guidelines 也使用选择器的取消键。
      if (/^(app\.(tree|models)\.|app\.session\.(rename|toggle|delete))/.test(action)) continue;
      if (action.startsWith("tui.select.") && !(field === "clearKey" && action === "tui.select.cancel")) continue;
      return `${keyLabel(key)} is bound to ${action}. Choose another key in /optimizer-settings.`;
    }
  }

  apply(settings: ShortcutSettings, ui?: ExtensionUIContext) {
    const keys = shortcuts(settings);
    this.configured = keys;
    if (!ui) return;
    for (const field of shortcutFields) {
      const conflict = this.conflict(field, keys[field]);
      if (conflict) ui.notify(conflict, "warning");
    }
  }
}
