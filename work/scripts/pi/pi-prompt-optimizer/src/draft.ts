import type { ExtensionAPI, ExtensionContext, KeybindingsManager } from "@earendil-works/pi-coding-agent";
import type { EditorComponent, TUI } from "@earendil-works/pi-tui";
import { OptimizationError } from "./errors.ts";
import { optimize } from "./optimize.ts";
import { keyLabel, Shortcuts, type ShortcutSettings } from "./shortcuts.ts";
import { type StatusIndicator, StatusLine } from "./status.ts";

const OPTIMIZATION_TIMEOUT_MS = 120_000;
const UNLOCK_POLL_MS = 50;
const STATUS_DURATION_MS = 2500;
const REFINED_DURATION_MS = 5000;

type Delivery = "steer" | "followUp";
type Target =
  | { kind: "editor"; suffix: string }
  | { kind: "pending"; delivery: Delivery; ready?: string }
  | { kind: "detached" };

type Job = {
  original: string;
  phase: "Preparing" | "Refining";
  target: Target;
  controller: AbortController;
  timer: NodeJS.Timeout;
};

export class Draft {
  private ctx: ExtensionContext;
  private pi: ExtensionAPI;
  private job?: Job;
  private undo?: { before: string; after: string };
  shortcuts!: Shortcuts;
  tui!: TUI;
  private editor?: EditorComponent;
  private pausedFor?: "compaction" | "tree";
  private responseActive = false;
  private unlockTimer?: NodeJS.Timeout;
  private statusTimer?: NodeJS.Timeout;
  private closed = false;

  constructor(pi: ExtensionAPI, ctx: ExtensionContext) {
    this.pi = pi;
    this.ctx = ctx;
  }

  bindEditor(editor: EditorComponent, keys: KeybindingsManager, tui: TUI) {
    this.editor = editor;
    this.tui = tui;
    this.shortcuts = new Shortcuts(keys);
  }

  setShortcuts(settings: ShortcutSettings, warn = true) {
    this.shortcuts.apply(settings, warn ? this.ctx.ui : undefined);
    if (this.job) this.render(this.job);
  }

  pauseDelivery(operation: "compaction" | "tree") {
    this.pausedFor = operation;
  }

  endResponse() {
    // 同一轮的两次响应之间也可能压缩，此时生成信号尚未结束。
    this.responseActive = false;
  }

  beginResponse() {
    this.responseActive = true;
    this.pausedFor = undefined;
    const job = this.job;
    if (job?.target.kind === "pending" && job.target.ready !== undefined) this.finish(job, job.target.ready);
  }

  private get deliveryLocked() {
    if (this.ctx.isIdle()) {
      this.pausedFor = undefined;
      return false;
    }
    // 在 before 钩子尚未轮到本扩展时，只在已进入模型上下文的响应中交接。
    return this.pausedFor !== undefined || !this.responseActive;
  }

  get queued() {
    return this.job?.target.kind === "pending";
  }

  get canQueue() {
    const job = this.job;
    return job?.target.kind === "editor" && !job.target.suffix && this.ctx.ui.getEditorText() === job.original;
  }

  private render(job: Job) {
    const { undoKey, recallKey } = this.shortcuts;
    const cancel = undoKey ? `${keyLabel(undoKey)} cancel` : "";
    const { target, phase } = job;
    if (target.kind === "pending") {
      const mode = target.delivery === "steer" ? "Steering" : "Follow-up";
      const recall = recallKey ? `${keyLabel(recallKey)} recall` : "";
      if (target.ready !== undefined) {
        const waiting = this.pausedFor === "compaction" ? "Waiting for compaction"
          : this.pausedFor === "tree" ? "Waiting for tree navigation" : "Waiting for Pi";
        this.status(`${waiting} · ${mode}`, "Waiting", cancel, recall);
      } else {
        this.status(`${phase} · ${mode}`, phase, cancel, recall);
      }
    } else {
      this.status(target.kind === "detached" ? `${phase} · Draft changed` : phase, phase, cancel);
    }
  }

  private status(message: string, indicator: StatusIndicator = "None", ...hints: string[]) {
    clearTimeout(this.statusTimer);
    this.ctx.ui.setWidget("prompt-optimizer", (tui, theme) => new StatusLine(tui, theme, message, hints, indicator));
    if (!this.job) {
      const duration = indicator === "Refined" ? REFINED_DURATION_MS : STATUS_DURATION_MS;
      this.statusTimer = setTimeout(() => this.ctx.ui.setWidget("prompt-optimizer", undefined), duration);
    }
  }

  async command(args: string) {
    const { ui } = this.ctx;
    // Pi 提交命令时已清空主编辑器。调度或弹窗期间出现的文字属于下一条草稿。
    const prompt = args || await ui.editor("Prompt to refine");
    if (this.closed || !prompt?.trim()) return;
    if (ui.getEditorText()) {
      this.editor?.addToHistory?.(prompt);
      ui.notify("Draft changed. Original saved to input history.", "warning");
      return;
    }
    ui.setEditorText(prompt);
    this.start();
  }

  start() {
    const { ui } = this.ctx;
    const original = ui.getEditorText();
    if (this.job) return ui.notify("Already refining a prompt.", "warning");
    if (!original.trim()) return ui.notify("Enter a prompt first.", "warning");
    const job: Job = {
      original,
      phase: "Preparing",
      target: { kind: "editor", suffix: "" },
      controller: new AbortController(),
      timer: setTimeout(() => this.fail(job, "Refinement timed out."), OPTIMIZATION_TIMEOUT_MS),
    };
    this.job = job;
    this.undo = undefined;
    this.render(job);
    void optimize(this.ctx, original, job.controller.signal, () => {
      if (this.job !== job) return;
      job.phase = "Refining";
      this.render(job);
    }).then(
      result => this.finish(job, result),
      error => this.fail(job, error instanceof OptimizationError ? error.message : "Refinement failed. Check your model and sign-in."),
    );
  }

  enqueue(delivery: Delivery) {
    const job = this.job!;
    // 同一时间只有一个优化任务。仅记录其投递意图，不拦截后续普通消息。
    job.target = { kind: "pending", delivery };
    if (this.ctx.ui.getEditorText()) this.ctx.ui.setEditorText("");
    this.render(job);
  }

  dequeue() {
    const job = this.job;
    if (job?.target.kind !== "pending") return;
    const { ready } = job.target;
    clearTimeout(this.unlockTimer);
    // 只允许后续结果替换本次撤回的原文；保留原生撤回和新输入留在框里的文字。
    const rest = this.ctx.ui.getEditorText();
    const suffix = rest ? `\n\n${rest}` : "";
    this.ctx.ui.setEditorText(job.original + suffix);
    job.target = { kind: "editor", suffix };
    if (ready !== undefined) this.finish(job, ready);
    else this.render(job);
  }

  private take(job: Job) {
    if (this.job !== job) return false;
    this.job = undefined;
    clearTimeout(job.timer);
    clearTimeout(this.unlockTimer);
    return true;
  }

  private finish(job: Job, result: string) {
    if (this.job !== job) return;
    const { target } = job;
    if (target.kind === "pending" && this.deliveryLocked) {
      if (target.ready === undefined) {
        clearTimeout(job.timer);
        target.ready = result;
        this.render(job);
      }
      // 成功钩子可能早于解锁，树导航取消时也没有 session_tree 事件。
      clearTimeout(this.unlockTimer);
      this.unlockTimer = setTimeout(() => this.finish(job, result), UNLOCK_POLL_MS);
      return;
    }
    this.take(job);
    const { ui } = this.ctx;
    if (target.kind === "pending") {
      // 只交接一次，由 Pi 在异步输入钩子后根据当时的忙闲状态决定启动或入队。
      try {
        // 禁止模板展开不足以跳过 input 钩子。用前置空格避开钩子的行首斜杠命令，历史仍用原文。
        const text = result.startsWith("/") ? ` ${result}` : result;
        this.pi.sendUserMessage(text, { deliverAs: target.delivery, expandPromptTemplates: false });
      } catch {
        ui.setWidget("prompt-optimizer", undefined);
        ui.notify(`Delivery failed · ${this.restorePending(job.original)}`, "error");
        return;
      }
      // 该 API 没有异步投递回执，保留输入历史，不自动重试。
      this.editor?.addToHistory?.(result);
      this.status("Passed to Pi");
      return;
    }
    const before = ui.getEditorText();
    if (target.kind === "detached" || before !== job.original + target.suffix) {
      this.status("Draft changed · Result skipped");
      return;
    }
    const after = result + target.suffix;
    if (after === before) return this.status("No changes");
    ui.setEditorText(after);
    this.undo = { before, after: ui.getEditorText() };
    const { undoKey } = this.shortcuts;
    this.status("Refined", "Refined", undoKey ? `${keyLabel(undoKey)} undo` : "");
  }

  undoOptimization() {
    if (this.job) {
      this.cancel();
      return true;
    }
    if (!this.undo || this.ctx.ui.getEditorText() !== this.undo.after) return false;
    const { before } = this.undo;
    this.undo = undefined;
    this.ctx.ui.setEditorText(before);
    this.status("Original restored");
    return true;
  }

  editorChanged() {
    const job = this.job;
    if (this.undo && this.ctx.ui.getEditorText() !== this.undo.after) {
      this.undo = undefined;
      clearTimeout(this.statusTimer);
      this.ctx.ui.setWidget("prompt-optimizer", undefined);
    }
    if (job?.target.kind === "editor" && this.ctx.ui.getEditorText() !== job.original + job.target.suffix) {
      // 即使后来恢复了相同文字，也不再是这次请求所属的草稿。
      job.target = { kind: "detached" };
      this.render(job);
    }
  }

  private restorePending(original: string) {
    const { ui } = this.ctx;
    if (!ui.getEditorText()) {
      ui.setEditorText(original);
      return "Original restored";
    }
    this.editor?.addToHistory?.(original);
    return "Original in input history";
  }

  private fail(job: Job, message: string, cancelled = false) {
    if (!this.take(job)) return;
    job.controller.abort();
    // 只有提前入队时插件主动移走了原文。普通编辑、清空和提交后的空框不属于它。
    if (job.target.kind === "pending") message += ` · ${this.restorePending(job.original)}`;
    if (cancelled) this.status(message);
    else {
      this.ctx.ui.setWidget("prompt-optimizer", undefined);
      this.ctx.ui.notify(message, "error");
    }
  }

  cancel() {
    if (this.job) this.fail(this.job, "Cancelled", true);
  }

  dispose() {
    this.closed = true;
    clearTimeout(this.statusTimer);
    clearTimeout(this.unlockTimer);
    if (this.job) {
      clearTimeout(this.job.timer);
      this.job.controller.abort();
      this.job = undefined;
    }
    this.undo = undefined;
    this.ctx.ui.setWidget("prompt-optimizer", undefined);
  }
}
