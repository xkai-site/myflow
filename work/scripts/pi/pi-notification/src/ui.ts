/**
 * Notification control center and navigation controller.
 * - ui-model.ts: effective state, email next steps, canonical pending changes and save scope.
 * - ui-candidates.ts: pure candidate generation, default/current markers and initial focus.
 * - ui-test.ts: test progress, aggregation and subscription lifecycle.
 * - ui-primitives.ts: native list/input rendering and the isolated batch-save review.
 * - ui-secret.ts: bounded, masked credential input with no serializable secret state.
 *
 * Home is compact; advanced categories, per-rule candidates and source/restore details remain
 * independently reachable. Esc restores the parent's exact focus. No fixed-height blank padding.
 * Persistence, activation and silence checks stay in settings-actions.ts; rendering never sends.
 * Ctrl+S saves only the effective focused item, not a hovered candidate or the entire page.
 */

import { Input, Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

import {
  RULE_INFOS,
  SETTING_CATEGORIES,
  buildSettingItems,
  categoryPageItems,
  collectionValue,
  ruleSummary,
  routingExceptions,
  type SettingCategory,
  type SettingItem,
  type SettingValue,
} from "./settings.ts";
import { MailEditor } from "./ui-mail.ts";
import { emailProfile, channelRules, emailNeedsSetup, emailSetup, pendingSettings, settingsTestTarget, type SaveScope } from "./ui-model.ts";
import { builtinDefaultValue, hasUserDefault, providerDefinitionSource, userDefaultValue } from "./settings-state.ts";
import { channelState, controlStatus, rulesUsingChannel } from "./channels.ts";
import { QQ_MAIL_URL, QQ_AUTH_HELP_URL, SECURE_INJECTION_HELP, credentialModeLabel, type CredentialMode } from "./mail/credentials.ts";
import type { ActionResult, ItemValue, SettingsHost } from "./settings-actions.ts";
import { candidateIsCurrent, candidateIsDefault, initialCandidateFocus, settingCandidates, type Candidate } from "./ui-candidates.ts";
import { emailTestKey, SettingsTestRun } from "./ui-test.ts";
import { menuList, SaveReview, textInput } from "./ui-primitives.ts";
import { SecretPrompt } from "./ui-secret.ts";

/** Only the theme capabilities used here, as method signatures, to stay SDK-palette agnostic. */
export interface SettingsTheme {
  fg(color: "accent" | "muted" | "dim" | "success" | "error" | "warning" | "text", text: string): string;
  bold(text: string): string;
}

/** Injected key parser: the host passes its keybindings manager, tests pass a stub. */
export interface SettingsKeybindings {
  matches(data: string, keybinding: string): boolean;
}

/** Visible list rows; the component sizes itself instead of reading the terminal height. */
const BODY_ROWS = 12;
/**
 * Content column cap: rows stop at this width even on a very wide terminal, so a label and its
 * value stay together instead of drifting apart across a 200-column window. The component still
 * respects the caller's width when the terminal is narrower.
 */
const MAX_CONTENT_WIDTH = 80;
/** Focus and current-value cells are two display columns each and stay reserved when unset. */
const FOCUS_CELL = (focused: boolean): string => (focused ? "→ " : "  ");
const CURRENT_CELL = (current: boolean): string => (current ? "✓ " : "  ");
/** Below this width the default marker is dropped so the value label keeps its room. */
const DEFAULT_SUFFIX_MIN_WIDTH = 24;
/** Trailing marker of a row that opens another page. */
const OPEN_MARK = " ›";

const ACTION_LABELS = {
  saveAll: "保存为默认设置",
  saveEmail: "保存为默认设置",
  test: "发送测试通知",
  emailTest: "发送测试邮件",
  emailConnect: "连接邮箱",
  emailAdd: "添加邮箱账号",
  emailRoute: "设置接收方式",
  emailUpdate: "更新授权码",
  emailDisconnect: "断开连接",
  emailAdvanced: "高级设置",
  credentialManage: "管理本机授权码副本",
  credentialSave: "保存本机授权码副本",
  credentialDelete: "删除本机授权码副本",
  credentialStorage: "切换凭据存储方式",
  credentialInfo: "凭据说明与诊断",
  status: "状态与诊断",
  reload: "重新读取配置",
  search: "搜索设置",
  preview: "通知预览",
  help: "操作帮助",
};

/** One row of a menu page (home, a category, or a rule's fields). */
type MenuRow =
  | { key: string; kind: "field"; item: SettingItem; label: string }
  | { key: string; kind: "channel"; item: SettingItem }
  | { key: string; kind: "feedback" }
  | { key: string; kind: "rule"; rule: { key: string; label: string } }
  | { key: string; kind: "category"; category: SettingCategory }
  /** One row that opens the parameters a disabled feature collapsed. */
  | { key: string; kind: "subgroup"; category: SettingCategory }
  | { key: string; kind: "emailConfig"; id: string; label: string; summary: string }
  /** Read-only information row on the status page. */
  | { key: string; kind: "text"; text: string }
  | { key: string; kind: "action"; action: keyof typeof ACTION_LABELS };

/** Pages that are a list of rows; `id` is stable so a refresh can rebuild the same page. */
interface MenuPage {
  kind: "menu";
  id: string;
  title: string;
  rows: MenuRow[];
  focus: number;
}

type Confirmation =
  | { kind: "enableChannel"; id: string; repair: boolean }
  | { kind: "apply"; value: ItemValue }
  | { kind: "followDefault" }
  | { kind: "restoreBuiltin" };

type Connection = {
  title: string;
  initialSender?: string;
  plan: { kind: "direct"; save(value: string): ActionResult }
    | { kind: "confirm-file"; path: string; save(value: string): ActionResult };
};

type View =
  | MenuPage
  | { kind: "detail"; itemId: string; focus: number }
  | { kind: "input"; itemId: string; error?: string; editor: Input; enableAfter?: boolean }
  | { kind: "secret"; prompt: SecretPrompt; connection: Connection; sender?: Input; field: "sender" | "code"; error?: string; showHelp?: boolean; enableAfter?: boolean }
  | { kind: "secretFile"; prompt: SecretPrompt; save(value: string): ActionResult; path: string; sender?: string; enableAfter?: boolean; focus: number }
  | { kind: "secretConfirm"; focus: number; mode?: CredentialMode; disconnect: boolean }
  | { kind: "secretStorage"; focus: number }
  /** Read-only, pageable full field details; `a`/`d` run the restore actions. */
  | { kind: "help"; itemId: string; offset: number }
  /** Search over the complete field table; Enter opens a result even when it is otherwise hidden. */
  | { kind: "search"; focus: number; editor: Input }
  /** Confirmation page for the destructive restore; default focus is cancel. */
  | { kind: "confirm"; itemId: string; focus: number; action: Confirmation }
  /** Read-only example notification body. */
  | { kind: "preview"; lines: string[]; offset: number; title?: string };

type Tone = "info" | "success" | "error";

export interface NotifySettingsComponentOptions {
  theme: SettingsTheme;
  keybindings: SettingsKeybindings;
  host: SettingsHost;
  requestRender(): void;
  done(summary?: NotifySettingsSummary): void;
}

export interface NotifySettingsSummary {
  /** Number of successful Ctrl+S writes. */
  savedDefaults: number;
  /** Number of values changed in this conversation. */
  changed: number;
}

export class NotifySettingsComponent {
  private readonly theme: SettingsTheme;
  private readonly keybindings: SettingsKeybindings;
  private readonly host: SettingsHost;
  private readonly requestRender: () => void;
  private readonly finish: (summary?: NotifySettingsSummary) => void;

  private items: SettingItem[] = [];
  private view: View;
  /** Parent pages, most recent last; Esc pops so a page returns with its exact focus. */
  private history: View[] = [];
  private feedback?: ActionResult;
  private get message(): { text: string; tone: Tone } | undefined {
    return this.feedback ? { text: this.feedback.message, tone: this.feedback.ok ? "info" : "error" } : undefined;
  }
  private summary: NotifySettingsSummary = { savedDefaults: 0, changed: 0 };
  private cachedWidth?: number;
  private cachedLines?: readonly string[];
  /** Content column of the last render; input handling clamps paging against it. */
  private contentWidth = MAX_CONTENT_WIDTH;
  private closed = false;
  private readonly testRun = new SettingsTestRun();
  /** Navigation-scoped feedback: asynchronous operations cannot publish onto a different page. */
  private context = 0;
  private emailId = "email";
  private mailEditor?: MailEditor;
  private emailTestLabel?: string;
  private emailTestKey?: string;
  private saveReview?: SaveReview;
  private hasFocus = false;
  readonly capturesViewportInput = true;

  get focused(): boolean { return this.hasFocus; }
  set focused(value: boolean) {
    this.hasFocus = value;
    if (this.view?.kind === "input" || this.view?.kind === "search") this.editor().focused = value;
    this.invalidate();
  }

  private editor(): Input {
    if (this.view.kind !== "input" && this.view.kind !== "search") throw new Error("Not a text view");
    const view = this.view;
    view.editor.focused = this.hasFocus;
    return view.editor;
  }

  private pending(scope: SaveScope = "all"): SettingItem[] {
    return pendingSettings(this.host.config(), this.host.userRaw(), (item) => this.host.sessionOverride(item), scope, this.emailId);
  }

  private openSaveReview(scope: SaveScope): void {
    const items = this.pending(scope);
    if (!items.length) return;
    this.saveReview = new SaveReview(items.map((item) => `${item.label}：${item.format(this.value(item))}`), this.keybindings, (save) => {
      this.saveReview = undefined;
      if (save) {
        const result = this.host.saveChanges(items);
        if (result.ok) this.summary.savedDefaults += items.length;
        this.report(result);
      }
    });
    this.invalidate(); this.requestRender();
  }

  private emailStateKey(status = this.host.credentialState(this.emailId)): string {
    return emailTestKey(this.host.config(), status, this.emailId);
  }

  /** Pi calls dispose when closing custom UI; late deliveries can only update service diagnostics. */
  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.testRun.stop();
    // Drop navigation references and scrub the credential-only buffer on custom UI teardown.
    this.history = [];
    if (this.view.kind === "secret" || this.view.kind === "secretFile") this.view.prompt.clear();
    this.saveReview = undefined;
    this.invalidate();
  }

  private startTest(): void {
    const { channels, emailOnly } = settingsTestTarget(this.host.config(), this.focusedFieldItem(), this.view.kind === "menu" ? this.view.id : undefined, this.emailId);
    if (emailOnly) this.emailId = channels[0];
    const emailKey = emailOnly ? this.emailStateKey() : undefined;
    const context = this.context;
    this.testRun.start((progress) => emailOnly ? this.host.testEmail(progress, this.emailId) : this.host.test(channels, progress), {
      emailOnly,
      valid: () => !this.closed && (!emailOnly || emailKey === this.emailStateKey()),
      update: ({ result, emailLabel }) => {
        if (emailLabel && emailKey === this.emailStateKey()) { this.emailTestKey = emailKey; this.emailTestLabel = emailLabel; }
        if (context === this.context) this.report(result);
        else { this.invalidate(); this.requestRender(); }
      },
    });
  }

  constructor(options: NotifySettingsComponentOptions) {
    this.theme = options.theme;
    this.keybindings = options.keybindings;
    this.host = options.host;
    this.requestRender = options.requestRender;
    this.finish = options.done;
    this.items = buildSettingItems(this.host.config());
    this.view = this.buildHomePage();
  }

  /** Rebuilds the setting list and the current page: Ctrl+R may have changed providers or values. */
  private refresh(): void {
    this.items = buildSettingItems(this.host.config());
    if (this.view.kind === "menu" && this.view.id.startsWith("email-") && !this.itemById(`provider:${this.emailId}:from`)) {
      this.history = [];
      this.emailId = "email";
      this.view = this.buildHomePage();
    } else if (this.view.kind === "menu") this.view = this.rebuildPage(this.view);
    else if ((this.view.kind === "detail" || this.view.kind === "input" || this.view.kind === "help" || this.view.kind === "confirm")
      && this.itemById(this.view.itemId) === undefined) {
      // The field or provider disappeared (config edited on disk): return to a valid page rather
      // than leaving a focus on a row that no longer exists.
      this.history = [];
      this.view = this.buildHomePage();
    }
    this.invalidate();
  }

  private itemById(id: string): SettingItem | undefined {
    return this.items.find((item) => item.id === id);
  }

  /** Current value, as effective in this conversation. */
  private value(item: SettingItem): unknown {
    return item.read(this.host.config());
  }

  private hasDefault(item: SettingItem): boolean {
    return hasUserDefault(this.host.userRaw(), item);
  }

  private defaultValue(item: SettingItem): unknown {
    return userDefaultValue(this.host.userRaw(), item);
  }

  private sessionValue(item: SettingItem): unknown {
    return this.host.sessionOverride(item);
  }

  // -------------------------------------------------------------------------
  // Page construction
  // -------------------------------------------------------------------------

  private buildHomePage(): MenuPage {
    const rows: MenuRow[] = [];
    const enabled = this.itemById("enabled");
    if (enabled) rows.push({ key: `item:${enabled.id}`, kind: "field", item: enabled, label: enabled.label });
    for (const id of ["rules"]) {
      const category = SETTING_CATEGORIES.find((candidate) => candidate.id === id);
      if (category) rows.push({ key: `category:${category.id}`, kind: "category", category });
    }
    for (const item of this.items.filter((item) => item.providerId && !item.providerOptionPath)) {
      rows.push({ key: `channel:${item.providerId}`, kind: "channel", item });
    }
    for (const sender of this.items.filter(item => item.providerOptionPath === "from")) {
      const id = sender.providerId!;
      rows.push({ key: `email-config:${id}`, kind: "emailConfig", id, label: this.mailboxTitle(id), summary: String(this.value(sender) || "未填写地址") });
    }
    if (this.itemById("provider:email:from") && emailSetup(this.host.config(), this.host.credentialState()).next === "route") {
      rows.push({ key: "action:emailRoute", kind: "action", action: "emailRoute" });
    }
    const routes = this.itemById("channels")!;
    rows.push({ key: "item:channels", kind: "field", item: routes, label: routes.label });
    rows.push({ key: "action:test", kind: "action", action: "test" });
    const more = SETTING_CATEGORIES.find((candidate) => candidate.id === "more");
    if (more) rows.push({ key: `category:${more.id}`, kind: "category", category: more });
    if (this.pending().length) rows.push({ key: "action:save-all", kind: "action", action: "saveAll" });
    return { kind: "menu", id: "home", title: "通知设置", rows, focus: 0 };
  }

  private buildCategoryPage(category: SettingCategory): MenuPage {
    if (category.kind === "sections") {
      const rows: MenuRow[] = [];
      const threshold = this.itemById("minLevel");
      if (threshold && category.id === "professional") rows.push({ key: `item:${threshold.id}`, kind: "field", item: threshold, label: "提醒级别" });
      const content = this.itemById("content.mode");
      if (content && category.id === "more") rows.push({ key: `item:${content.id}`, kind: "field", item: content, label: content.label });
      for (const id of category.sections ?? []) {
        const child = SETTING_CATEGORIES.find((candidate) => candidate.id === id);
        if (child) rows.push({ key: `category:${child.id}`, kind: "category", category: child });
      }
      if (category.id === "professional" && routingExceptions(this.host.config()).length) {
        const item = this.itemById("routes.unify")!;
        rows.push({ key: `item:${item.id}`, kind: "field", item, label: item.label });
      }
      for (const action of category.actions ?? []) rows.push({ key: action.key, kind: "action", action: action.action });
      return { kind: "menu", id: `category:${category.id}`, title: category.label, rows, focus: 0 };
    }
    if (category.kind === "rules") {
      const rows: MenuRow[] = RULE_INFOS.map((rule) => ({ key: `rule:${rule.key}`, kind: "rule", rule }));
      return { kind: "menu", id: `category:${category.id}`, title: category.label, rows, focus: 0 };
    }
    const { items, collapsed } = categoryPageItems(category, this.items, this.host.config());
    const rows: MenuRow[] = items.map((item) => ({ key: `item:${item.id}`, kind: "field", item, label: item.label }));

    if (category.collapsed && collapsed.length > 0) {
      rows.push({ key: `subgroup:${category.id}`, kind: "subgroup", category });
    }
    for (const action of category.actions ?? []) rows.push({ key: action.key, kind: "action", action: action.action });
    return { kind: "menu", id: `category:${category.id}`, title: category.label, rows, focus: 0 };
  }

  /** Sub-page of the parameters a disabled feature collapsed; the rows are the hidden fields. */
  private buildSubgroupPage(category: SettingCategory): MenuPage {
    const ids = new Set(category.collapsed?.ids ?? []);
    const rows: MenuRow[] = this.items
      .filter((item) => ids.has(item.id))
      .map((item) => ({ key: `item:${item.id}`, kind: "field", item, label: item.label }));
    const label = category.collapsed?.label ?? category.label;
    return { kind: "menu", id: `subgroup:${category.id}`, title: label, rows, focus: 0 };
  }

  private hasCredential(id = this.emailId): boolean { return this.host.credentialState(id).state === "configured"; }

  private mailboxTitle(id: string): string { return id === "email" ? "邮箱管理" : `邮箱管理：${id}`; }

  private profile() { return emailProfile(this.host.config(), this.emailId); }

  private buildEmailPage(): MenuPage {
    const credential = this.host.credentialState(this.emailId);
    const setup = emailSetup(this.host.config(), credential, this.emailId);
    const rows: MenuRow[] = [];
    const addField = (id: string) => {
      const item = this.itemById(id);
      if (item) rows.push({ key: `item:${id}`, kind: "field", item, label: item.label });
    };
    const gate = this.itemById(`provider:${this.emailId}`)!;
    if (credential.state === "configured" || this.profile()?.id !== "qq" || this.emailId !== "email") {
      addField(`${gate.id}:from`);
      addField(`${gate.id}:to`);
    }
    if (credential.state === "configured" || this.host.emailDeclaredEnabled(this.emailId)) {
      rows.push({ key: `item:${gate.id}`, kind: "channel", item: gate });
    }
    if (credential.state === "configured") {
      if (setup.next === "route") rows.push({ key: "action:emailRoute", kind: "action", action: "emailRoute" });
      if (gate.read(this.host.config()) && !emailNeedsSetup(this.host.config(), true, this.emailId)) {
        rows.push({ key: "action:emailTest", kind: "action", action: "emailTest" });
      }
      if (credential.source !== "environment") {
        rows.push({ key: "action:emailUpdate", kind: "action", action: "emailUpdate" });
        rows.push({ key: "action:emailDisconnect", kind: "action", action: "emailDisconnect" });
      }
    } else if (setup.next === "connect") rows.push({ key: "action:emailConnect", kind: "action", action: "emailConnect" });
    if (this.pending("email").length) rows.push({ key: "action:save-email", kind: "action", action: "saveEmail" });
    if (setup.next !== "transport") rows.push({ key: "action:emailAdvanced", kind: "action", action: "emailAdvanced" });
    addField(`${gate.id}:transport`);
    rows.push({ key: "action:emailAdd", kind: "action", action: "emailAdd" });
    const target = setup.next === "connect" ? "action:emailConnect" : setup.next === "enable" ? `item:${gate.id}`
      : setup.next === "route" ? "action:emailRoute" : setup.next ? `item:${gate.id}:${setup.next}` : credential.state === "configured" ? "action:emailTest" : "action:emailAdvanced";
    return { kind: "menu", id: "email-config", title: this.mailboxTitle(this.emailId), rows, focus: Math.max(0, rows.findIndex((row) => row.key === target)) };
  }

  private buildEmailAdvancedPage(local = false): MenuPage {
    const credential = local ? this.host.localCredentialState(this.emailId) : this.host.credentialState(this.emailId);
    const rows: MenuRow[] = [];
    if (credential.source === "environment") {
      rows.push({ key: "action:credentialManage", kind: "action", action: "credentialManage" });
    } else {
      if (this.currentCredentialMode()) rows.push({ key: "action:credentialStorage", kind: "action", action: "credentialStorage" });
      if (local) rows.push({ key: "action:credentialSave", kind: "action", action: "credentialSave" });
      if (credential.state === "configured") rows.push({ key: "action:credentialDelete", kind: "action", action: "credentialDelete" });
    }
    rows.push({ key: "action:credentialInfo", kind: "action", action: "credentialInfo" });
    return { kind: "menu", id: local ? "email-local" : "email-advanced", title: local ? "邮箱 · 本机授权码副本" : "邮箱 · 高级设置", rows, focus: 0 };
  }

  /** Read-only status page: one actionable row (reload) plus the host's status lines as text rows. */
  private buildStatusPage(): MenuPage {
    const rows: MenuRow[] = [{ key: "action:reload", kind: "action", action: "reload" }];
    this.host.statusLines().forEach((text, index) => wrapTextWithAnsi(text, Math.max(1, this.contentWidth - 2))
      .forEach((part, line) => rows.push({ key: `text:${index}:${line}`, kind: "text", text: part })));
    return { kind: "menu", id: "status", title: "状态与诊断", rows, focus: 0 };
  }

  private buildRulePage(rule: { key: string; label: string }): MenuPage {
    const rows: MenuRow[] = this.items
      .filter((item) => item.rule?.key === rule.key)
      // The page title already names the rule, so the row label drops the repeated prefix.
      .map((item) => ({ key: `item:${item.id}`, kind: "field" as const, item, label: item.label.replace(`${rule.label}：`, "") }));
    rows.push({ key: "action:test", kind: "action", action: "test" });
    return { kind: "menu", id: `rule:${rule.key}`, title: rule.label, rows, focus: 0 };
  }

  /** Rebuilds a menu page from its stable id and keeps the focused row key when it still exists. */
  private rebuildPage(page: MenuPage): MenuPage {
    const focusedKey = page.rows[page.focus]?.key;
    let rebuilt: MenuPage;
    if (page.id === "home") rebuilt = this.buildHomePage();
    else if (page.id === "status") rebuilt = this.buildStatusPage();
    else if (page.id === "email-routes") rebuilt = this.buildEmailRulesPage();
    else if (page.id === "email-config") rebuilt = this.buildEmailPage();
    else if (page.id === "email-advanced" || page.id === "email-local") rebuilt = this.buildEmailAdvancedPage(page.id === "email-local");
    else if (page.id.startsWith("category:")) {
      const category = SETTING_CATEGORIES.find((candidate) => `category:${candidate.id}` === page.id);
      rebuilt = category ? this.buildCategoryPage(category) : this.buildHomePage();
    } else if (page.id.startsWith("subgroup:")) {
      const category = SETTING_CATEGORIES.find((candidate) => `subgroup:${candidate.id}` === page.id);
      rebuilt = category ? this.buildSubgroupPage(category) : this.buildHomePage();
    } else {
      const rule = RULE_INFOS.find((candidate) => `rule:${candidate.key}` === page.id);
      rebuilt = rule ? this.buildRulePage(rule) : this.buildHomePage();
    }
    if (this.feedback) rebuilt.rows.push({ key: "feedback", kind: "feedback" });
    const index = focusedKey === undefined ? -1 : rebuilt.rows.findIndex((row) => row.key === focusedKey);
    if (index >= 0) rebuilt.focus = index;
    else if (!page.id.startsWith("email-")) rebuilt.focus = Math.min(page.focus, Math.max(0, rebuilt.rows.length - 1));
    return rebuilt;
  }

  // -------------------------------------------------------------------------
  // Navigation
  // -------------------------------------------------------------------------

  private push(view: View): void {
    this.history.push(this.view);
    this.clearFeedback();
    this.view = view;
    this.invalidate();
    this.requestRender();
  }

  private pop(): void {
    const previous = this.history.pop();
    if (!previous) {
      this.dispose();
      this.finish(this.summary);
      return;
    }
    this.clearFeedback();
    this.view = previous;
    this.refresh();
    this.requestRender();
  }

  /** Field item the focus currently sits on: a field row on a menu page, or the open field. */
  private focusedFieldItem(): SettingItem | undefined {
    if (this.view.kind === "menu") {
      const row = this.view.rows[this.view.focus];
      return row?.kind === "field" || row?.kind === "channel" ? row.item : undefined;
    }
    if (this.view.kind === "detail" || this.view.kind === "input" || this.view.kind === "help") {
      return this.itemById(this.view.itemId);
    }
    return undefined;
  }

  private openFocusedRow(): void {
    const view = this.view;
    if (view.kind !== "menu") return;
    const row = view.rows[view.focus];
    if (!row) return;
    if (row.kind === "feedback") { this.openFeedback(); return; }
    if (row.kind === "channel") {
      this.toggleChannel(row.item);
      return;
    }
    if (row.kind === "field") {
      if (row.item.kind === "boolean") {
        if (row.item.providerId) { this.toggleChannel(row.item); return; }
        this.commit(row.item, this.value(row.item) !== true, false);
        this.requestRender();
        return;
      }
      if (row.item.providerOptionPath === "transport") {
        this.editTransport(row.item);
      } else if (view.id === "email-config" && row.item.providerOptionPath) {
        this.openAddressInput(row.item);
      } else this.push({ kind: "detail", itemId: row.item.id, focus: this.initialDetailFocus(row.item) });
      return;
    }
    if (row.kind === "rule") {
      this.push(this.buildRulePage(row.rule));
      return;
    }
    if (row.kind === "category") {
      this.push(this.buildCategoryPage(row.category));
      return;
    }
    if (row.kind === "subgroup") {
      this.push(this.buildSubgroupPage(row.category));
      return;
    }
    if (row.kind === "emailConfig") {
      this.emailId = row.id;
      this.push(this.buildEmailPage());
      return;
    }
    if (row.kind === "text") return;
    if (row.action === "saveAll" || row.action === "saveEmail") {
      this.openSaveReview(row.action === "saveAll" ? "all" : "email");
      return;
    }
    if (row.action === "emailAdd") {
      this.editTransport();
      return;
    }
    if (row.action === "emailRoute") {
      if (view.id === "home") this.emailId = "email";
      this.activateChannel(this.itemById(`provider:${this.emailId}`)!);
      return;
    }
    if (row.action === "credentialStorage") {
      this.push({ kind: "secretStorage", focus: 0 });
      return;
    }
    if (row.action === "emailConnect" || row.action === "emailUpdate") {
      this.openConnection(row.action === "emailConnect");
      return;
    }
    if (row.action === "emailAdvanced" || row.action === "credentialManage") {
      this.push(this.buildEmailAdvancedPage(row.action === "credentialManage"));
      return;
    }
    if (row.action === "credentialInfo") {
      this.openCredentialInfo(view.id === "email-local");
      return;
    }
    if (row.action === "emailDisconnect" || row.action === "credentialSave" || row.action === "credentialDelete") {
      this.openLocalCredentialAction(row.action);
      return;
    }
    if (row.action === "emailTest") {
      this.startTest();
      return;
    }
    if (row.action === "status") {
      this.push(this.buildStatusPage());
      return;
    }
    if (row.action === "reload") {
      this.report(this.host.reload());
      return;
    }
    if (row.action === "search") {
      this.openSearch();
      return;
    }
    if (row.action === "help") {
      this.openHelp();
      return;
    }
    if (row.action === "preview") {
      const result = this.host.preview();
      this.push({ kind: "preview", lines: result.lines, offset: 0 });
      return;
    }
    this.startTest();
  }

  private editTransport(item?: SettingItem): void {
    this.mailEditor = new MailEditor(item?.providerId, item?.read(this.host.config()) as Record<string, unknown> | undefined);
    this.invalidate();
    this.requestRender();
  }

  private openAddressInput(item: SettingItem, enableAfter = false): void {
    const value = this.value(item);
    this.push({ kind: "input", itemId: item.id, editor: textInput(Array.isArray(value) ? value.join(", ") : String(value ?? "")), enableAfter });
  }

  private openConnection(first: boolean, enableAfter = false): void {
    const plan = this.host.prepareCredentialSave(this.emailId);
    if (plan.kind === "blocked") {
      this.report({ ok: false, message: plan.issue.message });
      return;
    }
    const connection = { title: first ? `连接 ${this.profile()!.label}` : "更新授权码", plan };
    const sender = this.itemById(`provider:${this.emailId}:from`);
    const address = first && sender ? String(this.value(sender) ?? "") : undefined;
    this.push({ kind: "secret", prompt: new SecretPrompt(), connection: { ...connection, initialSender: address }, enableAfter,
      sender: address === undefined ? undefined : textInput(address), field: address === "" ? "sender" : "code" });
  }

  private openLocalCredentialAction(action: "emailDisconnect" | "credentialSave" | "credentialDelete"): void {
    if (action === "emailDisconnect" && this.host.credentialState(this.emailId).source === "environment") {
      this.report({ ok: false, message: "授权码由启动环境提供，请在启动环境中管理后重启 Pi。" });
      return;
    }
    const storage = this.host.credentialStorage?.(this.emailId);
    const issue = storage && "issue" in storage ? storage.issue : this.host.credentialManagementIssue(this.emailId);
    if (issue) {
      this.report({ ok: false, message: issue.message });
      return;
    }
    const mode = storage && "mode" in storage ? storage.mode : undefined;
    if (action === "credentialSave") {
      this.push({ kind: "secret", prompt: new SecretPrompt(), field: "code", connection: {
        title: ACTION_LABELS.credentialSave, plan: { kind: "direct", save: (value) => this.host.saveCredential(value, mode, this.emailId) },
      } });
    } else this.push({ kind: "secretConfirm", focus: 0, mode, disconnect: action === "emailDisconnect" });
  }

  private openCredentialInfo(local: boolean): void {
    const credential = local ? this.host.localCredentialState(this.emailId) : this.host.credentialState(this.emailId);
    const lines = [credential.message];
    if (credential.issue) lines.push(`原因：${credential.issue.code}；阶段：${credential.issue.stage}`);
    if (credential.source === "environment" || local) lines.push("本机副本不覆盖启动环境中的授权码。请在启动环境中更新后重启 Pi。");
    else if (!credential.issue && this.profile()?.id === "qq" && this.emailId === "email") lines.push(SECURE_INJECTION_HELP);
    const environment = this.host.credentialEnvironment?.(this.emailId);
    if (environment) lines.push(`此账号专用注入变量：${environment}`);
    if ((local || credential.source !== "environment") && this.host.credentialStorage) {
      lines.push("切换存储方式不会复制、迁移或删除另一处的凭据。",
        "本机文件不加密。同用户程序、root 或能读取磁盘和备份的人仍可能取得授权码。建议排除或加密备份。");
    }
    this.push({ kind: "preview", title: ACTION_LABELS.credentialInfo, lines, offset: 0 });
  }

  private feedbackLabel(): string {
    if (this.feedback?.feedback?.next === "email") return "查看邮箱问题";
    if (this.feedback?.feedback?.next === "home") return "返回通知设置";
    return this.feedback?.feedback?.kind === "delivery" ? "测试结果与详情" : this.feedback?.feedback?.kind === "progress" ? "测试详情" : "查看问题详情";
  }

  private openFeedback(): void {
    const result = this.feedback;
    if (!result) return;
    if (result.feedback?.next === "email") {
      const page = this.buildEmailPage();
      if (this.view.kind === "menu" && this.view.id === page.id) {
        this.clearFeedback();
        this.view = page;
        this.invalidate();
        this.requestRender();
      } else this.push(page);
      return;
    }
    if (result.feedback?.next === "home") { this.push(this.buildHomePage()); return; }
    this.push({ kind: "preview", title: "操作详情", offset: 0,
      lines: [result.message, ...(result.feedback?.details ?? []),
        ...(result.feedback?.next === "diagnostics" && !result.feedback.details?.length ? this.host.statusLines() : [])] });
  }

  private openHelp(): void {
    this.push({ kind: "preview", title: "操作帮助", lines: this.shortcutHelp(), offset: 0 });
  }

  private openSearch(): void {
    this.push({ kind: "search", editor: textInput(""), focus: 0 });
  }

  /** A channel gate is never implemented by removing a unified destination: explicit rule routes
   * must stop too. Only an implicit routing change requires review; rule routes are never rewritten. */
  private toggleChannel(item: SettingItem): void {
    if (this.value(item) === true || this.host.emailDeclaredEnabled(item.providerId)) {
      this.commit(item, false, false);
      return;
    }
    this.activateChannel(item);
  }

  private buildEmailRulesPage(): MenuPage {
    const config = this.host.config();
    const rows: MenuRow[] = RULE_INFOS.filter(({ key }) => config.rules[key].enabled).map(({ key, label }) => {
      const item = this.itemById(`rules.${key}.channels`)!;
      return { kind: "field", key: `item:${item.id}`, item, label };
    });
    return { kind: "menu", id: "email-routes", title: "选择提醒的接收方式", rows, focus: 0 };
  }

  private activateChannel(item: SettingItem): void {
    const id = item.providerId!;
    if (this.itemById(`provider:${id}:from`)) this.emailId = id;
    const plan = this.host.channelActivation(id);
    if (plan.kind === "blocked") {
      this.report({ ok: false, message: plan.message, feedback: { kind: "blocked", next: "diagnostics" } });
      return;
    }
    if (plan.kind === "email") {
      const setup = emailSetup(this.host.config(), this.host.credentialState(id), id);
      if (setup.next === "transport") this.editTransport(this.itemById(`provider:${id}:transport`));
      else if (setup.next === "connect") this.openConnection(true, true);
      else if (setup.next === "from" || setup.next === "to") this.openAddressInput(this.itemById(`provider:${id}:${setup.next}`)!, true);
      else this.report({ ok: false, message: setup.hint ?? setup.label, feedback: { kind: "blocked", next: "email" } });
      return;
    }
    if (plan.kind === "routing") {
      this.push(plan.target === "rules" ? this.buildEmailRulesPage()
        : this.buildCategoryPage(SETTING_CATEGORIES.find((entry) => entry.id === "rules")!));
      return;
    }
    if (!plan.addUnified) {
      const result = this.host.enableChannel(id);
      if (result.ok) this.summary.changed++;
      this.report(result);
      return;
    }
    this.push({ kind: "confirm", itemId: item.id, focus: 0, action: { kind: "enableChannel", id, repair: this.value(item) === true } });
  }

  /**
   * Space: quick toggle. Boolean fields and reminder-rule rows flip in place; a collection or
   * other complex field uses the same entry as Enter. Other navigation/action rows do nothing.
   */
  private quickToggle(): void {
    if (this.view.kind === "menu") {
      const row = this.view.rows[this.view.focus];
      if (row?.kind === "field" || row?.kind === "channel") {
        this.openFocusedRow();
        return;
      }
      if (row?.kind === "rule") {
        const item = this.itemById(`rules.${row.rule.key}.enabled`);
        if (item) {
          this.commit(item, this.value(item) !== true, false);
          this.requestRender();
        }
        return;
      }
    }
    const item = this.focusedFieldItem();
    if (!item) return;
    if (this.view.kind === "detail") this.activateCandidate(item);
  }

  // -------------------------------------------------------------------------
  // Rendering
  // -------------------------------------------------------------------------

  render(width: number): readonly string[] {
    if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
    // Never wider than the caller's width; the cap only shortens wide terminals. A non-positive
    // width yields a single empty row so the row-width contract still holds.
    const content = Math.min(width, MAX_CONTENT_WIDTH);
    if (content <= 0) {
      this.cachedWidth = width;
      this.cachedLines = [""];
      return this.cachedLines;
    }
    if (this.mailEditor) return this.mailEditor.render(content, this.theme);
    const resized = this.contentWidth !== content;
    this.contentWidth = content;
    if (resized && this.view.kind === "menu" && this.view.id === "status") this.refresh();
    const lines: string[] = [];
    lines.push(truncateToWidth(this.theme.bold(this.saveReview ? "保存为默认设置" : this.titleText()), content));
    if (this.saveReview) return [lines[0], ...this.saveReview.render(content, this.theme)];
    lines.push(...this.contextLines(content));
    lines.push(...this.bodyLines(content));

    const position = this.positionInfo();
    if (position && !(this.view.kind === "menu")) lines.push(this.theme.fg("dim", position));
    for (const hint of this.footerHints()) lines.push(...wrapTextWithAnsi(this.theme.fg("dim", hint), content));
    const message = this.message;
    const paint = message ? this.colorForTone(message.tone) : (text: string) => this.theme.fg("dim", text);
    const emailResultVisible = this.view.kind === "menu" && this.view.id === "email-config"
      && this.emailTestKey === this.emailStateKey() && !!this.emailTestLabel
      && (this.feedback?.feedback?.kind === "delivery" || this.feedback?.feedback?.kind === "progress");
    const messageText = emailResultVisible ? "" : message?.text ?? "";
    // Bounded and wrapped, so the item name, scope and failure text stay readable without a long
    // message pushing the list off screen.
    if (messageText) for (const line of this.boundedWrap(messageText, content, 3)) lines.push(truncateToWidth(paint(line), content));
    this.cachedWidth = width;
    this.cachedLines = lines.map((line) => truncateToWidth(line, content));
    return this.cachedLines;
  }

  private contextLines(width: number): string[] {
    if (this.view.kind === "detail" && this.view.itemId === "channels") return wrapTextWithAnsi("适用于未单独设置接收方式的提醒。", width);
    if (this.view.kind !== "menu") return [];
    const config = this.host.config();
    const lines: string[] = [];
    if (this.view.id === "category:rules" && !Object.values(config.rules).some((rule) => rule.enabled)) {
      lines.push(...wrapTextWithAnsi("没有开启的提醒规则，请先选择提醒时机。", width));
    }
    if (this.view.id === "email-routes") {
      lines.push(...wrapTextWithAnsi("已开启的提醒均有独立接收方式。选择一条提醒，再选择邮箱通知。", width));
    }
    if (this.view.id === "home") {
      const state = controlStatus(config, { ...this.host.runtimeState(), restrictions: this.host.restrictions(), hasCredential: this.hasCredential() });
      lines.push(...wrapTextWithAnsi(this.theme.fg(state.tone, state.label), width));
      if (this.pending().length) lines.push(...wrapTextWithAnsi(this.theme.fg("dim", "当前对话有未保存修改"), width));
    }
    if (this.view.id === "email-config") {
      const credential = this.host.credentialState(this.emailId);
      const setup = emailSetup(config, credential, this.emailId);
      lines.push(...wrapTextWithAnsi(this.theme.bold(setup.label), width));
      if (setup.hint) lines.push(...wrapTextWithAnsi(this.theme.fg("muted", setup.hint), width));
      if (credential.state === "configured") {
        if (credential.source === "environment") lines.push(...wrapTextWithAnsi("授权码须在启动环境中更新，之后重启 Pi。", width));
        if (setup.next === undefined && config.providers.find(provider => provider.id === this.emailId)?.enabled) {
          const routes = rulesUsingChannel(config, this.emailId);
          const used = RULE_INFOS.filter(({ key }) => config.rules[key].enabled && routes.includes(key));
          lines.push(...wrapTextWithAnsi(`接收提醒：${used.map(({ label }) => label).join("、")}`, width));
        }
        const currentTest = this.emailTestKey === this.emailStateKey(credential) ? this.emailTestLabel : undefined;
        const testTone = currentTest && this.feedback?.feedback?.kind === "delivery" && !this.feedback.ok ? "error" : "muted";
        lines.push(...wrapTextWithAnsi(this.theme.fg(testTone, `测试：${currentTest ?? "未测试"}`), width));
      }
    }
    if (this.view.id === "email-advanced" || this.view.id === "email-local") {
      const local = this.view.id === "email-local";
      const credential = local ? this.host.localCredentialState(this.emailId) : this.host.credentialState(this.emailId);
      if (credential.source === "environment") return wrapTextWithAnsi(
        credential.state === "configured" ? "当前授权码由启动环境提供；本机副本不覆盖注入值。" : "启动环境授权码无效；本机副本不能替代注入值。", width);
      const storage = this.host.credentialStorage?.(this.emailId);
      const mode = storage && "mode" in storage ? storage.mode : undefined;
      lines.push(...wrapTextWithAnsi(`凭据存储  ${mode ? credentialModeLabel[mode] : storage ? "不可用" : credentialModeLabel.system}`, width));
      if (storage && "mode" in storage && storage.mode === "file" && storage.filePath) lines.push(...wrapTextWithAnsi(storage.filePath, width));
      if (local) lines.push(...wrapTextWithAnsi(`本机副本：${credential.message}`, width));
    }
    return lines;
  }

  /**
   * Wraps `text` and keeps at most `maxLines` rows. A very long channel id or a long collection
   * value therefore cannot turn the help into dozens of rows and squeeze out the interaction area;
   * the clipped tail ends in an ellipsis.
   */
  private boundedWrap(text: string, width: number, maxLines: number): string[] {
    const limit = Math.max(1, maxLines * width - 2);
    const clipped = truncateToWidth(text, limit, "…");
    return wrapTextWithAnsi(clipped, width).slice(0, maxLines);
  }

  private colorForTone(tone: Tone): (text: string) => string {
    if (tone === "success") return (text) => this.theme.fg("success", text);
    if (tone === "error") return (text) => this.theme.fg("error", text);
    return (text) => this.theme.fg("muted", text);
  }

  /** Instructions appear only while entering text or reviewing an explicit confirmation. */
  private footerHints(): string[] {
    const view = this.view;
    if (view.kind === "input") return ["Enter 应用   Esc 取消"];
    if (view.kind === "secret") return [view.sender ? "Tab / Shift+Tab 切换   Enter 确认   Esc 取消" : "Enter 确认   Esc 取消"];
    if (view.kind === "secretFile") return ["↑↓ 选择   Enter 确认   Esc 返回"];
    if (view.kind === "secretConfirm" || view.kind === "secretStorage" || view.kind === "confirm") return ["↑↓ 选择   Enter 确认   Esc 取消"];
    if (view.kind === "search") return ["输入以筛选   ↑↓ 选择   Enter 打开   Esc 返回"];
    return [];
  }

  private shortcutHelp(): string[] {
    return ["↑↓ 选择，Enter 操作，Esc 返回或关闭设置。",
      "修改立即用于当前对话；保存为默认设置后用于以后对话，其他已打开对话不变。",
      "Ctrl+S 保存当前设置项的已生效值，不保存悬停选项。",
      "Ctrl+T 测试首页聚焦渠道、邮箱页的邮箱或当前规则；其他位置测试统一接收选择。",
      "Ctrl+O 状态与诊断，Ctrl+R 重新读取配置。",
      "/ 搜索全部设置，PgUp/PgDn 翻页。",
      "Space 切换开关或应用候选项；规则列表中切换该规则。",
      "✓ 表示当前选择，（默认）表示已保存的默认选择。",
      "测试忽略等级和免打扰，不绕过总开关、强制静默或渠道开关。",
      "服务接受不代表实际送达，请检查接收端。",
      "在设置项按 ? 查看当前值、默认值及恢复操作。",
      "在设置详情按 ? 打开操作帮助。",
      "渠道开关约束所有通知，包括单独设置的规则。统一接收选择只影响跟随它的规则。",
      "QQ 邮箱授权码：邮箱生成的专用发送凭据，不是登录密码。",
      SECURE_INJECTION_HELP];
  }

  private titleText(): string {
    const view = this.view;
    if (view.kind === "menu") return view.title;
    if (view.kind === "search") return "搜索设置";
    if (view.kind === "preview") return view.title ?? "通知预览";
    if (view.kind === "secret") return view.connection.title;
    if (view.kind === "secretFile") return "保存邮箱凭据";
    if (view.kind === "secretConfirm") return view.disconnect ? "断开连接" : ACTION_LABELS.credentialDelete;
    if (view.kind === "secretStorage") return "凭据存储方式";
    const item = this.itemById(view.itemId);
    if (!item) return "通知";
    if (view.kind === "input") return `${item.providerOptionPath ? "填写" : "修改"}${item.label}`;
    if (view.kind === "help") return `设置详情：${item.label}`;
    if (view.kind === "confirm" && view.action.kind === "enableChannel" && this.itemById(`provider:${view.action.id}:from`)) return view.action.repair ? "设置接收方式" : "开启邮箱通知";
    if (view.kind === "confirm") return `${view.action.kind === "followDefault" ? "使用默认设置" : view.action.kind === "restoreBuiltin" ? "恢复内置默认" : "确认应用"}：${item.label}`;
    return item.label;
  }

  /**
   * Logical rows of the read-only field details. Every layer is spelled out; the rows are wrapped
   * at render time without truncation (a long channel id breaks across rows but is never cut), and
   * paging shows them a page at a time.
   */
  private helpTextLines(item: SettingItem): string[] {
    const current = item.format(this.value(item));
    const override = this.sessionValue(item);
    const lines = [
      `当前值：${current}`,
      this.hasDefault(item) ? `默认值：${item.format(this.defaultValue(item))}` : `默认值：${item.format(builtinDefaultValue(item))}（内置）`,
      ...(this.hasDefault(item) ? [`内置默认：${item.format(builtinDefaultValue(item))}`] : []),
      override === undefined ? "当前对话使用默认值" : "当前对话已单独修改",
      "a 使用默认值，撤销当前对话对此项的修改。",
      "d 恢复内置默认（需确认），重置默认值及当前对话修改。",
    ];
    if (item.id === "enabled") {
      // Forced silence is a session-level limit over the switch, not a user default of "off"; the
      // detail view says so instead of letting the two read as one setting.
      for (const restriction of this.host.restrictions()) {
        lines.push(`当前限制：${restriction.label}，优先于通知总开关。详见状态与诊断。`);
      }
    }
    if (item.providerId !== undefined) {
      const fromUser = providerDefinitionSource(item, this.host.userRaw()) === "user";
      lines.push(`接收方式配置：${fromUser ? "自定义配置" : "内置默认"}`);
      lines.push("连接凭据不在此界面显示，保存开关不会修改连接配置。");
      if (item.providerOptionPath === "from" || item.providerOptionPath === "transport") {
        lines.push("更改授权目标后需重新开启邮箱，单项保存也不会沿用旧目标的开关。");
      }
    }
    if (item.paths || item.destinations) lines.push(`影响范围：${this.host.itemScope(item).join("、")}`);
    if (item.destinations) lines.push(`自定义例外：${routingExceptions(this.host.config()).join("、") || "无"}；取消统一选择不会关闭例外使用的渠道。`);
    if (item.id === "reminders.completed") lines.push("执行完成只表示 Pi 停止自动执行，不保证业务目标成功。");
    if (item.id === "reminders.failed") lines.push("包含运行失败和上下文压缩失败，不包括每次可恢复工具失败。");
    if (item.id === "content.mode") {
      lines.push("简要：会话、运行状态、用时和本次成本；异常时补充原因。",
        "完整：仅邮箱另附上下文使用率和 Agent 回复全文，可能含敏感内容。本机和 Webhook 仍是简要。");
    }
    if (item.inputHint) lines.push(`输入：${item.inputHint}`);
    // “Not effective right now” is spelled out instead of hiding the field: search and the restored
    // pages must be able to reach a parameter a disabled feature currently ignores.
    const inactive = this.inactiveReason(item);
    if (inactive !== undefined) lines.push(`尚未生效：${inactive}`);
    return lines;
  }

  /** Why an item is currently ignored, or undefined when it is live. */
  private inactiveReason(item: SettingItem): string | undefined {
    const config = this.host.config();
    if (item.rule) {
      const rule = config.rules[item.rule.key];
      if (!rule.enabled) return `所属规则“${item.rule.label}”已关闭，启用后生效`;
    }
    if (item.id.startsWith("quietHours.") && item.id !== "quietHours.enabled" && !config.quietHours.enabled) {
      return "免打扰未开启，启用后生效";
    }
    return undefined;
  }

  /** Full-detail rows wrapped to `width`; nothing is truncated here. */
  private helpRows(item: SettingItem, width: number): string[] {
    const rows: string[] = [];
    const wrapWidth = Math.max(1, width);
    for (const logical of this.helpTextLines(item)) {
      for (const line of wrapTextWithAnsi(logical, wrapWidth)) rows.push(line);
    }
    return rows;
  }

  /** Position hint, present only when the list overflows; it never takes row width. */
  private positionInfo(): string | undefined {
    const total = this.totalRows();
    if (total <= BODY_ROWS) return undefined;
    const visible = Math.min(BODY_ROWS, total);
    const start = Math.min(Math.max(0, this.scrollOf()), Math.max(0, total - BODY_ROWS));
    return `${start + 1}–${start + visible}/${total}`;
  }

  private totalRows(): number {
    if (this.view.kind === "menu") return this.view.rows.length;
    if (this.view.kind === "detail") {
      const item = this.itemById(this.view.itemId);
      return item ? this.candidates(item).length : 0;
    }
    if (this.view.kind === "help") {
      const item = this.itemById(this.view.itemId);
      return item ? this.helpRows(item, this.contentWidth).length : 0;
    }
    if (this.view.kind === "search") return this.searchResults().length;
    if (this.view.kind === "confirm" || this.view.kind === "secretConfirm") return 2;
    if (this.view.kind === "preview") return this.view.lines.flatMap((line) => wrapTextWithAnsi(line, Math.max(1, this.contentWidth))).length;
    return 0;
  }

  private scrollOf(): number {
    if (this.view.kind === "menu") return this.centeredScroll(this.view.focus, this.totalRows());
    if (this.view.kind === "detail") return this.centeredScroll(this.view.focus, this.totalRows());
    if (this.view.kind === "search") return this.centeredScroll(this.view.focus, this.totalRows());
    if (this.view.kind === "help") return this.view.offset;
    if (this.view.kind === "preview") return this.view.offset;
    return 0;
  }

  private bodyLines(width: number): string[] {
    if (this.view.kind === "menu") return this.menuLines(width);
    if (this.view.kind === "detail") return this.detailLines(width);
    if (this.view.kind === "input") return this.inputLines(width);
    if (this.view.kind === "secret") return this.secretLines(width);
    if (this.view.kind === "secretFile") return this.secretFileLines(width);
    if (this.view.kind === "secretConfirm") return this.secretConfirmLines(width);
    if (this.view.kind === "secretStorage") {
      const storage = this.host.credentialStorage?.(this.emailId);
      const mode = storage && "mode" in storage ? storage.mode : undefined;
      const path = storage && "mode" in storage ? storage.filePath : undefined;
      const choices = ["取消", `使用${credentialModeLabel.system}${mode === "system" ? "（当前）" : ""}`,
        `使用${credentialModeLabel.file}${mode === "file" ? "（当前）" : ""}`];
      return [
        ...wrapTextWithAnsi("切换对当前系统用户的所有 Pi 生效；不复制或删除另一处的凭据。", width),
        ...wrapTextWithAnsi("本机文件不加密。同用户程序、root 或能读取磁盘和备份的人仍可能取得授权码。", width),
        ...(path ? wrapTextWithAnsi(path, width) : []),
        ...menuList(choices, this.view.focus, width, choices.length, this.theme),
      ];
    }
    if (this.view.kind === "help") return this.helpViewLines(width);
    if (this.view.kind === "search") return this.searchLines(width);
    if (this.view.kind === "confirm") return this.confirmLines(width);
    if (this.view.kind === "preview") return this.previewLines(width);
    return [];
  }

  /** Complete-table search: id, group, label, provider id, rule label and the input hint. */
  private searchResults(): SettingItem[] {
    const view = this.view;
    if (view.kind !== "search") return [];
    const query = view.editor.getValue().trim().toLowerCase();
    if (query === "") return this.items;
    return this.items.filter((item) => [item.id, item.group, item.label, item.providerId ?? "", item.rule?.label ?? "", item.inputHint ?? ""]
      .join(" ")
      .toLowerCase()
      .includes(query));
  }

  private searchLines(width: number): string[] {
    const view = this.view;
    if (view.kind !== "search") return [];
    const results = this.searchResults();
    const lines: string[] = [
      ...this.editor().render(width),
      truncateToWidth(this.theme.fg("dim", results.length === 0 ? "没有匹配的设置" : `${results.length} 项匹配（含当前不生效的字段）`), width),
    ];
    const rows = results.map((item, index) => {
      const path = item.rule ? `通知规则 › ${item.rule.label}` : item.group;
      const inactive = this.inactiveReason(item);
      const mark = inactive === undefined ? "" : "（未生效）";
      const head = `${FOCUS_CELL(index === view.focus)}${item.label}${mark}`;
      const tail = `  ${path}`;
      const room = width - visibleWidth(tail);
      const text = visibleWidth(head) > room ? truncateToWidth(head, Math.max(3, room), "…") : head;
      return truncateToWidth(`${text}${tail}`, width);
    });
    return [...lines, ...this.window(rows, this.centeredScroll(view.focus, rows.length))];
  }

  /** Confirmation page: field, current value, resulting value, then cancel (default) and confirm. */
  private confirmLines(width: number): string[] {
    const view = this.view;
    if (view.kind !== "confirm") return [];
    const item = this.itemById(view.itemId);
    if (!item) return [];
    if (view.action.kind === "followDefault") return [...wrapTextWithAnsi(`使用${item.label}的默认设置，可能恢复该接收方式的通知。`, width),
      ...wrapTextWithAnsi(`适用规则：${channelRules(this.host.config(), item.providerId!).join("、") || "无"}。接收选择不变。`, width),
      ...menuList(["取消", "确认使用默认设置"], view.focus, width, 2, this.theme)];
    if (view.action.kind === "enableChannel") {
      if (this.itemById(`provider:${view.action.id}:from`)) return [...wrapTextWithAnsi(`使用统一接收方式的提醒也将发送至邮箱${view.action.id === "email" ? "" : ` ${view.action.id}`}。单独设置的提醒不受影响。`, width),
        ...menuList(["取消", view.action.repair ? "加入统一接收方式" : "开启邮箱通知"], view.focus, width, 2, this.theme)];
      return [...wrapTextWithAnsi("开启后加入统一接收选择。", width),
        ...wrapTextWithAnsi("跟随统一设置的提醒将使用此渠道，单独设置不变。", width),
        ...menuList(["取消", "开启并加入统一接收"], view.focus, width, 2, this.theme)];
    }
    if (view.action.kind === "apply") {
      const config = this.host.config();
      const text = [`将以下规则改为跟随统一接收选择：${routingExceptions(config).join("、") || "全部规则"}。`, "提醒时机和重要程度不变。"];
      return [...text.flatMap((line) => wrapTextWithAnsi(line, width)), ...menuList(["取消", "确认应用"], view.focus, width, 2, this.theme)];
    }
    const lines = [
      `字段：${item.group} / ${item.label}`,
      `当前值：${item.format(this.value(item))}`,
      `恢复后：${item.format(builtinDefaultValue(item))}；重置此项的默认设置和当前对话修改`,
      ...(item.providerId && !item.providerOptionPath ? [`适用规则：${channelRules(this.host.config(), item.providerId).join("、") || "无"}。接收选择不变。`] : []),
      `影响范围：${this.host.itemScope(item).join("、")}；${item.providerOptionPath === "from" || item.providerOptionPath === "transport" ? "授权目标改变时关闭此邮箱" : "其他设置不变"}`,
    ];
    return [...lines.flatMap((line) => wrapTextWithAnsi(line, width)), ...menuList(["取消", "确认恢复"], view.focus, width, 2, this.theme)];
  }

  private previewLines(width: number): string[] {
    const view = this.view;
    if (view.kind !== "preview") return [];
    const rows = view.lines.flatMap((line) => wrapTextWithAnsi(line, Math.max(1, width)));
    return this.window(rows, view.offset);
  }

  /** Read-only details page: the wrapped rows, windowed by the stored offset. */
  private helpViewLines(width: number): string[] {
    const view = this.view;
    if (view.kind !== "help") return [];
    const item = this.itemById(view.itemId);
    if (!item) return [];
    const rows = this.helpRows(item, width).map((line) => truncateToWidth(line, width));
    return this.window(rows, view.offset);
  }

  private menuLines(width: number): string[] {
    const view = this.view;
    if (view.kind !== "menu") return [];
    const start = this.centeredScroll(view.focus, view.rows.length);
    const rows = view.rows.slice(start, start + BODY_ROWS);
    // Native SelectList reserves two trailing columns; include that budget before truncating
    // values so its final clipping cannot remove a page marker after a long CJK/ASCII value.
    const labels = rows.map((row) => this.menuRow(row, false, Math.max(5, width - 2)).slice(2));
    const lines = menuList(labels, view.focus - start, width, BODY_ROWS, this.theme);
    if (view.id === "home") {
      const first = rows.findIndex((row) => row.kind === "channel");
      if (first >= 0) lines.splice(first, 0, this.theme.fg("muted", "  接收方式"));
    }
    if (view.rows.length > BODY_ROWS) lines.push(this.theme.fg("dim", `${start + 1}–${Math.min(start + BODY_ROWS, view.rows.length)}/${view.rows.length}`));
    return lines;
  }

  private detailLines(width: number): string[] {
    const view = this.view;
    if (view.kind !== "detail") return [];
    const item = this.itemById(view.itemId);
    if (!item) return [];
    const rows = this.candidates(item).map((candidate, index) => this.candidateRow(item, candidate, index, view.focus, width));
    return this.window(rows, this.centeredScroll(view.focus, rows.length));
  }

  /** Scroll offset that keeps the focused row visible, roughly centered below the first rows. */
  private centeredScroll(focus: number, total: number): number {
    if (total <= BODY_ROWS) return 0;
    const half = Math.floor(BODY_ROWS / 2);
    return Math.min(Math.max(0, focus - half), total - BODY_ROWS);
  }

  private secretLines(width: number): string[] {
    const view = this.view;
    if (view.kind !== "secret") return [];
    if (view.sender) view.sender.focused = this.hasFocus && view.field === "sender";
    const profile = this.profile()!;
    const transport = this.itemById(`provider:${this.emailId}:transport`)!.read(this.host.config()) as Record<string, string>;
    const help = profile.id === "qq" ? ["请在 QQ 邮箱中生成授权码。", `${QQ_MAIL_URL} ↗  Ctrl+O`,
      "设置 → 账号与安全 → 安全设置 → 生成授权码", "查看官方获取指引 ↗  Ctrl+G", ...(view.showHelp ? [QQ_AUTH_HELP_URL] : [])]
      : profile.preset ? [`请在${profile.label}开启 SMTP 并生成客户端授权码。`, `${profile.preset.host}:${profile.preset.port} · ${profile.preset.security.toUpperCase()}`]
      : [`请核对授权目标：${transport.host}:${transport.port} · ${transport.security.toUpperCase()}`, `认证用户名：${transport.username || "发件邮箱地址"}`];
    return [
      ...help.flatMap(line => wrapTextWithAnsi(line, width)),
      ...(view.sender ? [`${FOCUS_CELL(view.field === "sender")}${profile.id === "qq" ? "发件 QQ 邮箱" : "发件邮箱"}`,
        ...(view.field === "sender" ? view.sender.render(width) : [truncateToWidth(`  ${view.sender.getValue()}`, width, "…")])] : []),
      ...(view.error ? wrapTextWithAnsi(this.theme.fg("error", view.error), width) : []),
      `${FOCUS_CELL(view.field === "code")}授权码`,
      ...view.prompt.render(width, this.hasFocus && view.field === "code"),
    ];
  }

  private wrappedChoices(choices: string[], focus: number, width: number): string[] {
    const parts = choices.map((choice) => wrapTextWithAnsi(choice, Math.max(1, width - 4)));
    const heads = menuList(parts.map(([first]) => first), focus, width, choices.length, this.theme);
    return heads.flatMap((head, index) => [head, ...parts[index].slice(1).map((part) => `  ${part}`)]);
  }

  private secretFileLines(width: number): string[] {
    const view = this.view;
    if (view.kind !== "secretFile") return [];
    return [
      ...wrapTextWithAnsi("当前环境没有可用的系统凭据库，授权码将以未加密文件保存。", width),
      ...this.wrappedChoices([`保存到 ${view.path}`, "取消"], view.focus, width),
    ];
  }

  private currentCredentialMode(): CredentialMode | undefined {
    const storage = this.host.credentialStorage?.(this.emailId);
    return storage && "mode" in storage ? storage.mode : undefined;
  }

  private secretConfirmLines(width: number): string[] {
    const view = this.view;
    if (view.kind !== "secretConfirm") return [];
    return [...wrapTextWithAnsi("删除当前存储中的授权码，影响当前系统用户的所有 Pi 对话。", width),
      ...wrapTextWithAnsi(`不撤销${this.profile()?.id === "qq" ? " QQ 端" : "服务商端"}授权，不修改开关或路由。${view.disconnect ? "" : "启动环境注入不变。"}`, width),
      ...menuList(["取消", view.disconnect ? "确认断开" : "确认删除"], view.focus, width, 2, this.theme)];
  }

  private inputLines(width: number): string[] {
    const view = this.view;
    if (view.kind !== "input") return [];
    const item = this.itemById(view.itemId);
    if (!item) return [];
    const lines: string[] = [];
    // Field name and the unit/range are rendered as their own wrapped rows, never as a single
    // truncatable title, so the constraint stays reachable at any width.
    const heading = [`字段：${item.group} / ${item.label}`, `范围：${item.inputHint ?? "自由输入"}`];
    for (const logical of heading) {
      for (const line of wrapTextWithAnsi(logical, Math.max(1, width))) {
        lines.push(truncateToWidth(this.theme.fg("muted", line), width));
      }
    }
    lines.push(...this.editor().render(width));
    if (view.error) {
      for (const line of wrapTextWithAnsi(view.error, width)) lines.push(truncateToWidth(this.theme.fg("error", line), width));
    }
    return lines.slice(0, BODY_ROWS);
  }

  /** Slice around the focused row; the position hint lives in the hint line, not on these rows. */
  private window(rows: string[], scroll: number): string[] {
    if (rows.length <= BODY_ROWS) return rows;
    const start = Math.min(Math.max(0, scroll), Math.max(0, rows.length - BODY_ROWS));
    return rows.slice(start, start + BODY_ROWS);
  }

  /** Marker of a row that opens another page, appended after the label. */
  private openMark(row: MenuRow): string {
    if (row.kind === "category" || row.kind === "rule" || row.kind === "subgroup" || row.kind === "emailConfig") return OPEN_MARK;
    if (row.kind === "feedback" || (row.kind === "action" && ["status", "saveAll", "saveEmail", "emailAdd", "emailConnect", "emailUpdate", "emailAdvanced", "credentialManage", "credentialSave", "credentialStorage", "credentialInfo", "help"].includes(row.action))) return OPEN_MARK;
    if (row.kind === "field" && row.item.kind !== "boolean") return OPEN_MARK;
    return "";
  }

  /**
   * Menu row: `→ label   summary ›`.
   *
   * The label wins the width: the summary yields first and is truncated with an ellipsis, so at a
   * narrow terminal a category or rule is still identifiable instead of every row starting with
   * `…`. The value/summary sits directly after the label rather than at the terminal edge.
   */
  private menuRow(row: MenuRow, focused: boolean, width: number): string {
    const focus = FOCUS_CELL(focused);
    const mark = this.openMark(row);
    if (row.kind === "action") {
      const scope = row.action === "saveAll" ? "all" : row.action === "saveEmail" ? "email" : undefined;
      const label = scope ? `${ACTION_LABELS[row.action]}  ${this.pending(scope).length} 项更改`
        : row.action === "emailConnect" ? `连接 ${this.profile()!.label}` : ACTION_LABELS[row.action];
      return truncateToWidth(`${focus}${label}${mark}`, width);
    }
    if (row.kind === "text") {
      return truncateToWidth(`${focus}${row.text}`, width);
    }
    if (row.kind === "feedback") return truncateToWidth(`${focus}${this.feedbackLabel()}${OPEN_MARK}`, width);
    if (row.kind === "channel" && !this.value(row.item) && this.host.emailDeclaredEnabled(row.item.providerId)) {
      return truncateToWidth(`${focus}${row.item.label}  声明开启（运行时已关闭）`, width);
    }
    if (row.kind === "channel") {
      const id = row.item.providerId!;
      const { terminalIssue, channelIssues } = this.host.runtimeState();
      const credential = !!this.itemById(`provider:${id}:from`) && this.hasCredential(id);
      const state = channelState(this.host.config(), id, credential, terminalIssue, channelIssues);
      return truncateToWidth(`${focus}${row.item.label}  ${state}${mark}`, width);
    }
    const summary = row.kind === "field"
      ? row.item.format(this.value(row.item))
      : row.kind === "rule"
        ? ruleSummary(this.host.config(), this.items, row.rule.key)
        : row.kind === "subgroup"
          ? row.category.collapsed?.note ?? ""
          : row.kind === "emailConfig" ? row.summary : row.category.summary(this.host.config());
    const label = row.kind === "field"
      ? row.label
      : row.kind === "rule"
        ? row.rule.label
        : row.kind === "subgroup"
          ? row.category.collapsed?.label ?? row.category.label
          : row.kind === "emailConfig" ? row.label : row.category.label;
    const gap = "  ";
    if (row.kind === "field") {
      // Reserve the page marker even for long addresses; identity and value share the width.
      const head = `${focus}${label}`;
      const limit = Math.max(3, Math.min(visibleWidth(head), Math.floor(width * 0.55)));
      const text = truncateToWidth(head, limit, "…");
      const room = Math.max(0, width - visibleWidth(text) - visibleWidth(gap) - visibleWidth(mark));
      return truncateToWidth(`${text}${gap}${truncateToWidth(summary, room, "…")}${mark}`, width);
    }
    // Category/rule/subgroup rows: the label is the identity and wins; the summary is auxiliary and
    // is the part that gets truncated.
    const head = `${focus}${label}`;
    const labelText = visibleWidth(head) > width - visibleWidth(mark)
      ? truncateToWidth(head, Math.max(3, width - visibleWidth(mark)), "…")
      : head;
    const remaining = width - visibleWidth(labelText) - visibleWidth(mark);
    let tail = summary === "" ? "" : `${gap}${summary}`;
    if (visibleWidth(tail) > remaining) {
      const room = remaining - visibleWidth(gap);
      tail = room <= 1 ? "" : `${gap}${truncateToWidth(summary, room, "…")}`;
    }
    return truncateToWidth(`${labelText}${tail}${mark}`, width);
  }

  /**
   * Candidate row: focus and current-value cells (two columns each, always reserved), then the
   * readable value label, then a default marker. Markers and suffix are given width
   * first; the label takes what is left and is truncated with an ellipsis.
   */
  private candidateRow(item: SettingItem, candidate: Candidate, index: number, focusIndex: number, width: number): string {
    const current = this.value(item);
    const isCurrent = candidateIsCurrent(item, candidate, current);
    const hasDefault = this.hasDefault(item);
    const showBuiltin = !hasDefault && item.id === "content.mode";
    const fallback = showBuiltin ? builtinDefaultValue(item) : this.defaultValue(item);
    const isDefault = candidateIsDefault(item, candidate, current, fallback, hasDefault || showBuiltin);
    const suffix = isDefault && width >= DEFAULT_SUFFIX_MIN_WIDTH ? "（默认）" : "";
    const reserved = visibleWidth(suffix);
    let label = candidate.label;
    if (item.destinations && !candidate.feedback) {
      const provider = this.host.config().providers.find((entry) => entry.id === candidate.value);
      if (provider && !provider.enabled) label += "  （渠道已关闭）";
      if (provider?.type === "email" && emailNeedsSetup(this.host.config(), this.hasCredential(provider.id), provider.id)) label += "  （配置不完整）";
    }
    const room = Math.max(2, width - 4 - reserved - 1);
    if (visibleWidth(label) > room) label = truncateToWidth(label, room, "…");
    const head = `${FOCUS_CELL(index === focusIndex)}${CURRENT_CELL(isCurrent)}${label}`;
    const pad = Math.max(1, width - reserved - visibleWidth(head));
    const line = truncateToWidth(`${head}${" ".repeat(pad)}${suffix}`, width);
    return index === focusIndex ? this.theme.fg("accent", this.theme.bold(line)) : line;
  }

  private candidates(item: SettingItem): Candidate[] {
    const rows = settingCandidates(item, this.host.config(), this.defaultValue(item));
    if (this.feedback) rows.push({ value: "", label: `${this.feedbackLabel()} ›`, feedback: true });
    return rows;
  }

  private initialDetailFocus(item: SettingItem): number {
    return initialCandidateFocus(item, this.candidates(item), this.value(item));
  }

  // -------------------------------------------------------------------------
  // Input
  // -------------------------------------------------------------------------

  handleInput(data: string): void {
    if (this.closed) return;
    if (this.mailEditor) {
      const outcome = this.mailEditor.handleInput(data, this.keybindings, (id, transport, create) => {
        const result = this.host.configureEmail(id, transport, create);
        if (result.ok) this.emailId = id;
        return result;
      });
      if (outcome) this.mailEditor = undefined;
      if (outcome === "saved") {
        if (this.view.kind === "search") this.history.push(this.view);
        this.summary.changed++;
        this.clearFeedback();
        this.refresh();
        this.view = this.buildEmailPage();
      }
      this.invalidate();
      this.requestRender();
      return;
    }
    if (this.saveReview) {
      this.saveReview.handleInput(data);
      this.invalidate(); this.requestRender();
      return;
    }
    if (this.view.kind === "secret") {
      if (!this.view.prompt.receivingPaste && this.handleConnectionLink(data)) return;
      this.handleSecretInput(data);
      return;
    }
    if (this.view.kind === "secretFile") {
      this.handleSecretFileInput(data);
      return;
    }
    if (this.view.kind === "secretConfirm") {
      this.handleSecretConfirmInput(data);
      return;
    }
    if (this.view.kind === "secretStorage") {
      this.handleSecretStorageInput(data);
      return;
    }
    if (this.view.kind === "input") {
      this.handleInputView(data);
      return;
    }
    if (this.view.kind === "search") {
      // A text field: Ctrl+S/T/R/O are not handled here, so typing a query can never save or send.
      this.handleSearchInput(data);
      return;
    }
    if (this.view.kind === "confirm") {
      this.handleConfirmInput(data);
      return;
    }
    if (this.view.kind === "preview") {
      this.handlePagedInput(data);
      return;
    }
    if (this.view.kind === "help") {
      // Read-only paging plus the two restore actions; nothing here writes unless a/d is pressed.
      this.handleHelpInput(data);
      return;
    }
    if (data === "/") {
      // `/` is a local shortcut inside the component (no global shortcut is registered).
      this.openSearch();
      return;
    }
    if (matchesKey(data, Key.ctrl("s"))) {
      this.saveFocusedDefault();
      return;
    }
    if (matchesKey(data, Key.ctrl("t"))) {
      this.startTest();
      return;
    }
    if (matchesKey(data, Key.ctrl("r"))) {
      // Re-reading changes the effective config, so the page is rebuilt while the current view
      // and focus are preserved.
      this.report(this.host.reload());
      return;
    }
    if (matchesKey(data, Key.ctrl("o"))) {
      this.push(this.buildStatusPage());
      return;
    }
    if (data === "?") {
      // Explicit entry to the pageable field details; this view is kept on the history stack so
      // Esc restores it.
      const item = this.focusedFieldItem();
      if (item) this.push({ kind: "help", itemId: item.id, offset: 0 });
      else this.openHelp();
      return;
    }
    if (data === " ") {
      this.quickToggle();
      return;
    }
    if (this.keybindings.matches(data, "tui.select.cancel")) {
      this.pop();
      return;
    }
    if (this.view.kind === "menu") this.handleMenuInput(data);
    else this.handleDetailInput(data);
  }

  /** Search is a text input: characters filter, Enter opens the focused result, Esc returns. */
  private handleSearchInput(data: string): void {
    const view = this.view;
    if (view.kind !== "search") return;
    if (this.keybindings.matches(data, "tui.select.cancel")) {
      this.pop();
      return;
    }
    const results = this.searchResults();
    if (this.keybindings.matches(data, "tui.select.up")) this.moveSearch(view.focus - 1, results.length);
    else if (this.keybindings.matches(data, "tui.select.down")) this.moveSearch(view.focus + 1, results.length);
    else if (this.keybindings.matches(data, "tui.select.pageUp")) this.moveSearch(view.focus - BODY_ROWS, results.length);
    else if (this.keybindings.matches(data, "tui.select.pageDown")) this.moveSearch(view.focus + BODY_ROWS, results.length);
    else if (this.keybindings.matches(data, "tui.select.confirm")) {
      const item = results[view.focus];
      if (item?.providerOptionPath === "transport") this.editTransport(item);
      else if (item) this.push({ kind: "detail", itemId: item.id, focus: this.initialDetailFocus(item) });
    } else {
      const editor = this.editor();
      editor.handleInput(data);
      view.focus = 0;
      this.invalidate();
      this.requestRender();
    }
  }

  private moveSearch(next: number, total: number): void {
    if (this.view.kind !== "search") return;
    this.view = { ...this.view, focus: Math.min(Math.max(0, next), Math.max(0, total - 1)) };
    this.invalidate();
    this.requestRender();
  }

  /** Confirmation page: default focus is cancel, so Enter never destroys anything by accident. */
  private handleConfirmInput(data: string): void {
    const view = this.view;
    if (view.kind !== "confirm") return;
    if (this.keybindings.matches(data, "tui.select.cancel")) {
      this.pop();
      return;
    }
    if (this.keybindings.matches(data, "tui.select.up")) this.setConfirmFocus(0);
    else if (this.keybindings.matches(data, "tui.select.down")) this.setConfirmFocus(1);
    else if (this.keybindings.matches(data, "tui.select.confirm")) {
      if (view.focus === 0) {
        this.pop();
        return;
      }
      const item = this.itemById(view.itemId);
      this.pop();
      if (item) {
        if (view.action.kind === "followDefault") {
          this.report(this.host.followUserDefault(item));
        } else if (view.action.kind === "enableChannel") {
          if (view.action.repair && this.value(item) !== true) {
            this.report({ ok: false, message: "邮箱通知已关闭，未修改接收方式。" });
            return;
          }
          const result = this.host.enableChannel(view.action.id, true);
          if (result.ok) this.summary.changed++;
          this.report(result);
        } else if (view.action.kind === "apply") {
          this.commit(item, view.action.value, false);
        } else {
          this.report(this.host.restoreBuiltinDefault(item));
        }
        this.requestRender();
      }
    }
  }

  private setConfirmFocus(focus: number): void {
    if (this.view.kind !== "confirm") return;
    this.view = { ...this.view, focus: focus === 0 ? 0 : 1 };
    this.invalidate();
    this.requestRender();
  }

  /** Shared navigation for read-only help and preview pages; help actions stay below. */
  private handlePagedInput(data: string): void {
    const view = this.view;
    if (view.kind !== "preview" && view.kind !== "help") return;
    if (this.keybindings.matches(data, "tui.select.cancel")) {
      this.pop();
      return;
    }
    const maxOffset = Math.max(0, this.totalRows() - BODY_ROWS);
    let next: number | undefined;
    if (this.keybindings.matches(data, "tui.select.up")) next = view.offset - 1;
    else if (this.keybindings.matches(data, "tui.select.down")) next = view.offset + 1;
    else if (this.keybindings.matches(data, "tui.select.pageUp")) next = view.offset - BODY_ROWS;
    else if (this.keybindings.matches(data, "tui.select.pageDown")) next = view.offset + BODY_ROWS;
    if (next === undefined) return;
    this.view = { ...view, offset: Math.min(Math.max(0, next), maxOffset) };
    this.invalidate();
    this.requestRender();
  }

  private clearFeedback(): void {
    this.context++;
    this.feedback = undefined;
  }

  private report(result: ActionResult): void {
    this.feedback = !result.ok || result.feedback ? result : undefined;
    this.refresh();
    this.requestRender();
  }

  private handleMenuInput(data: string): void {
    const view = this.view;
    if (view.kind !== "menu" || view.rows.length === 0) return;
    if (this.keybindings.matches(data, "tui.select.up")) this.moveMenu(view.focus - 1);
    else if (this.keybindings.matches(data, "tui.select.down")) this.moveMenu(view.focus + 1);
    else if (this.keybindings.matches(data, "tui.select.pageUp")) this.moveMenu(view.focus - BODY_ROWS);
    else if (this.keybindings.matches(data, "tui.select.pageDown")) this.moveMenu(view.focus + BODY_ROWS);
    else if (this.keybindings.matches(data, "tui.select.confirm")) this.openFocusedRow();
  }

  private moveMenu(next: number): void {
    const view = this.view;
    if (view.kind !== "menu") return;
    this.view = { ...view, focus: Math.min(Math.max(0, next), Math.max(0, view.rows.length - 1)) };
    this.invalidate();
    this.requestRender();
  }

  private handleDetailInput(data: string): void {
    const view = this.view;
    if (view.kind !== "detail") return;
    const item = this.itemById(view.itemId);
    if (!item) return;
    const rows = this.candidates(item);
    if (rows.length === 0) return;
    if (this.keybindings.matches(data, "tui.select.up")) this.moveDetail(item, view.focus - 1, rows.length);
    else if (this.keybindings.matches(data, "tui.select.down")) this.moveDetail(item, view.focus + 1, rows.length);
    else if (this.keybindings.matches(data, "tui.select.pageUp")) this.moveDetail(item, view.focus - BODY_ROWS, rows.length);
    else if (this.keybindings.matches(data, "tui.select.pageDown")) this.moveDetail(item, view.focus + BODY_ROWS, rows.length);
    else if (this.keybindings.matches(data, "tui.select.confirm")) this.activateCandidate(item);
  }

  private activateCandidate(item: SettingItem): void {
    if (this.view.kind !== "detail") return;
    const candidate = this.candidates(item)[this.view.focus];
    if (!candidate) return;
    if (candidate.custom) this.push({ kind: "input", itemId: item.id, editor: textInput(String(this.value(item) ?? "")) });
    else this.selectCandidate(item, candidate);
  }

  private selectCandidate(item: SettingItem, candidate: Candidate): void {
    if (candidate.feedback) { this.openFeedback(); return; }
    const current = this.value(item);
    const value = candidate.inherit ? "inherit" : item.kind === "collection"
      ? collectionValue(current, candidate.value as SettingValue)
      : candidate.value;

    if (item.id === "routes.unify" && current !== "inherit") {
      this.push({ kind: "confirm", itemId: item.id, focus: 0, action: { kind: "apply", value } });
      return;
    }
    this.commit(item, value, false);
    this.requestRender();
  }

  private moveDetail(item: SettingItem, next: number, total: number): void {
    const view = this.view;
    if (view.kind !== "detail") return;
    this.view = { ...view, itemId: item.id, focus: Math.min(Math.max(0, next), total - 1) };
    this.invalidate();
    this.requestRender();
  }

  /** Read-only details page: paging only; Esc returns to the page it was opened from. */
  private handleHelpInput(data: string): void {
    const view = this.view;
    if (view.kind !== "help") return;
    const item = this.itemById(view.itemId);
    if (data === "?") { this.openHelp(); return; }
    if (data === "a") {
      // “follow the user default again”: clears only this conversation's override.
      if (!item) return;
      if (item.providerId && !item.providerOptionPath && this.value(item) !== true
        && (this.hasDefault(item) ? this.defaultValue(item) : builtinDefaultValue(item)) === true) {
        this.push({ kind: "confirm", itemId: item.id, focus: 0, action: { kind: "followDefault" } });
        return;
      }
      this.report(this.host.followUserDefault(item));
      return;
    }
    if (data === "d") {
      // Destructive, so it goes through the confirmation page (default focus: cancel).
      if (!item) return;
      this.push({ kind: "confirm", itemId: item.id, focus: 0, action: { kind: "restoreBuiltin" } });
      return;
    }
    this.handlePagedInput(data);
  }

  private handleConnectionLink(data: string): boolean {
    if (this.profile()?.id !== "qq") return false;
    const help = matchesKey(data, Key.ctrl("g"));
    if (!help && !matchesKey(data, Key.ctrl("o"))) return false;
    if (help && this.view.kind === "secret") {
      this.view.showHelp = true;
      this.invalidate();
      this.requestRender();
    }
    const context = this.context;
    void Promise.resolve(this.host.openQqSettings(help ? "help" : undefined)).then((result) => {
      if (!this.closed && context === this.context) this.report({ ...result, feedback: { kind: "recoverable" } });
    });
    return true;
  }

  private handleSecretInput(data: string): void {
    const view = this.view;
    if (view.kind !== "secret") return;
    const cancel = this.keybindings.matches(data, "tui.select.cancel");
    const confirm = this.keybindings.matches(data, "tui.select.confirm") || data === "\n";
    let sender: string | undefined;
    if (view.sender && !view.prompt.receivingPaste && !cancel) {
      if (matchesKey(data, Key.tab) || matchesKey(data, Key.shift("tab"))) {
        view.field = view.field === "sender" ? "code" : "sender";
      } else if (confirm) {
        const parsed = this.itemById(`provider:${this.emailId}:from`)!.parseInput!(view.sender.getValue());
        if (!parsed.ok || !parsed.value) {
          view.field = "sender";
          view.error = parsed.ok ? `请填写${this.profile()?.id === "qq" ? "发件 QQ 邮箱" : "发件邮箱"}。` : parsed.message;
          this.invalidate();
          this.requestRender();
          return;
        }
        sender = String(parsed.value);
        view.field = "code";
      } else if (view.field === "sender") {
        view.sender.handleInput(data);
        view.error = undefined;
      } else {
        view.prompt.handleInput(data, this.keybindings);
      }
      if (!confirm) {
        this.invalidate();
        this.requestRender();
        return;
      }
    }
    const event = view.prompt.handleInput(data, this.keybindings);
    if (event.cancelled) { this.pop(); return; }
    if (event.submitted) {
      // The sender may only become known here. Prepare the exact account before showing its storage path.
      const plan = sender && sender !== view.connection.initialSender
        ? this.host.prepareCredentialSave(this.emailId, sender) : view.connection.plan;
      if (plan.kind === "blocked") {
        view.prompt.clear();
        this.pop();
        this.report({ ok: false, message: plan.issue.message });
        return;
      }
      const save = (value: string) => sender ? this.host.completeConnection(plan, value, sender, this.emailId) : plan.save(value);
      if (plan.kind === "direct") {
        this.completeConnection(view.prompt.submit(save), sender, view.enableAfter);
        return;
      }
      this.clearFeedback();
      this.view = { kind: "secretFile", prompt: view.prompt, save, path: plan.path, sender, enableAfter: view.enableAfter, focus: 1 };
    }
    this.invalidate(); this.requestRender();
  }

  private handleSecretFileInput(data: string): void {
    const view = this.view;
    if (view.kind !== "secretFile") return;
    if (this.keybindings.matches(data, "tui.select.cancel")) {
      view.prompt.clear();
      this.pop();
      return;
    }
    if (this.keybindings.matches(data, "tui.select.up")) view.focus = 0;
    else if (this.keybindings.matches(data, "tui.select.down")) view.focus = 1;
    else if (this.keybindings.matches(data, "tui.select.confirm")) {
      if (view.focus === 0) this.completeConnection(view.prompt.submit(view.save), view.sender, view.enableAfter);
      else {
        view.prompt.clear();
        this.pop();
      }
      return;
    }
    this.invalidate(); this.requestRender();
  }

  private completeConnection(result: ActionResult, sender?: string, enableAfter = false): void {
    this.pop();
    if (result.ok && sender) this.summary.changed++;
    if (result.ok && this.view.kind === "menu" && this.view.id === "email-config") this.view = this.buildEmailPage();
    this.report(result);
    if (result.ok && enableAfter) this.activateChannel(this.itemById(`provider:${this.emailId}`)!);
  }

  private handleSecretConfirmInput(data: string): void {
    const view = this.view;
    if (view.kind !== "secretConfirm") return;
    if (this.keybindings.matches(data, "tui.select.cancel")) { this.pop(); return; }
    if (this.keybindings.matches(data, "tui.select.up")) view.focus = 0;
    else if (this.keybindings.matches(data, "tui.select.down")) view.focus = 1;
    else if (this.keybindings.matches(data, "tui.select.confirm")) {
      const confirmed = view.focus === 1;
      if (confirmed) {
        const result = view.disconnect && this.host.credentialState(this.emailId).source === "environment"
          ? { ok: false, message: "授权码由启动环境提供，请在启动环境中管理后重启 Pi。" }
          : this.host.deleteCredential(view.mode, this.emailId);
        this.pop();
        this.report(result);
      } else this.pop();
      return;
    }
    this.invalidate(); this.requestRender();
  }

  private handleSecretStorageInput(data: string): void {
    const view = this.view;
    if (view.kind !== "secretStorage") return;
    if (this.keybindings.matches(data, "tui.select.cancel")) { this.pop(); return; }
    if (this.keybindings.matches(data, "tui.select.up")) view.focus = Math.max(0, view.focus - 1);
    else if (this.keybindings.matches(data, "tui.select.down")) view.focus = Math.min(2, view.focus + 1);
    else if (this.keybindings.matches(data, "tui.select.confirm")) {
      const mode = view.focus === 1 ? "system" : view.focus === 2 ? "file" : undefined;
      let result: ActionResult | undefined;
      if (mode && mode !== this.currentCredentialMode()) result = this.host.selectCredentialStorage!(mode, this.emailId);
      this.pop();
      if (result) this.report(result);
      return;
    }
    this.invalidate(); this.requestRender();
  }

  private handleInputView(data: string): void {
    const view = this.view;
    if (view.kind !== "input") return;
    const item = this.itemById(view.itemId);
    if (!item?.parseInput) {
      this.pop();
      return;
    }
    if (this.keybindings.matches(data, "tui.select.cancel")) {
      this.pop();
      return;
    }
    if (this.keybindings.matches(data, "tui.select.confirm") || data === "\n") {
      const parsed = item.parseInput(view.editor.getValue());
      if (!parsed.ok || (view.enableAfter && (parsed.value === "" || (Array.isArray(parsed.value) && !parsed.value.length)))) {
        this.view = { ...view, error: parsed.ok ? `请填写${item.label}。` : parsed.message };
        this.invalidate();
        this.requestRender();
        return;
      }

      const parent = this.history.at(-1);
      const next = parent?.kind === "menu" && parent.id === "email-config"
        ? emailSetup(this.host.config(), this.host.credentialState(this.emailId), this.emailId).next : undefined;
      this.pop();
      const result = this.commit(item, parsed.value, false);
      if (result.ok && view.enableAfter) this.activateChannel(this.itemById(`provider:${this.emailId}`)!);
      else if (result.ok && next && item.providerOptionPath === next) this.view = this.buildEmailPage();
      this.invalidate();
      this.requestRender();
      return;
    }
    const editor = this.editor();
    editor.handleInput(data);
    view.error = undefined;
    this.invalidate();
    this.requestRender();
  }

  /** Enter: submits the value; collection kinds are turned into an array by the callers. */
  private commit(item: SettingItem, value: ItemValue, viaSave: boolean): ActionResult {
    const result = viaSave ? this.host.saveDefault(item) : this.host.setValue(item, value);
    if (result.ok) {
      if (viaSave) this.summary.savedDefaults += 1;
      else this.summary.changed += 1;
    }
    this.report(result);
    return result;
  }

  /**
   * Ctrl+S: freezes the focused field's **already effective** value as the user default. It never
   * saves a candidate the cursor merely hovers over, and it does nothing on a category, rule or
   * action row (those rows are navigation, not settings).
   */
  private saveFocusedDefault(): void {
    const item = this.focusedFieldItem();
    if (!item) return;
    this.commit(item, this.value(item) as ItemValue, true);
    this.requestRender();
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
  }

  /** Current view, focus, row keys and message; used by tests and for debugging. */
  debugState(): {
    view: { kind: View["kind"] };
    focus: number;
    rows: string[];
    items: string[];
    message?: { text: string; tone: Tone };
  } {
    const focus = "focus" in this.view
      ? this.view.focus
      : this.view.kind === "help" || this.view.kind === "preview"
        ? this.view.offset
        : 0;
    return {
      view: { kind: this.view.kind },
      focus,
      rows: this.view.kind === "menu"
        ? this.view.rows.map((row) => row.key)
        : this.view.kind === "search"
          ? this.searchResults().map((item) => `item:${item.id}`)
          : [],
      items: this.items.map((item) => item.id),
      ...(this.message ? { message: this.message } : {}),
    };
  }
}
