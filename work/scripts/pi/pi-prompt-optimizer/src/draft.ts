import type { ExtensionAPI, ExtensionContext, KeybindingsManager } from "@earendil-works/pi-coding-agent";
import type { EditorComponent } from "@earendil-works/pi-tui";
import { OptimizationError } from "./errors.ts";
import { optimize } from "./optimize.ts";
import { keyLabel, Shortcuts, type ShortcutSettings } from "./shortcuts.ts";
import { StatusLine } from "./status.ts";

const OPTIMIZATION_TIMEOUT_MS = 120_000;
const COMPACTION_POLL_MS = 50;
const STATUS_DURATION_MS = 2500;

type Delivery = "steer" | "followUp";
type Target =
  | { kind: "editor"; suffix: string }
  | { kind: "pending"; delivery: Delivery; ready?: string }
  | { kind: "detached" };

type Job = {
  original: string;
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
  private editor?: EditorComponent;
  private compacting = false;
  private unlockTimer?: NodeJS.Timeout;
  private statusTimer?: NodeJS.Timeout;
  private closed = false;

  constructor(pi: ExtensionAPI, ctx: ExtensionContext) {
    this.pi = pi;
    this.ctx = ctx;
  }

  bindEditor(editor: EditorComponent, keys: KeybindingsManager) {
    this.editor = editor;
    this.shortcuts = new Shortcuts(keys);
  }

  setShortcuts(settings: ShortcutSettings) {
    this.shortcuts.apply(settings, this.ctx.ui);
    if (this.job) this.render(this.job);
  }

  beginCompaction() {
    clearTimeout(this.unlockTimer);
    this.compacting = true;
  }

  waitForUnlock() {
    // Pi 在所有 session_compact 钩子返回后才解锁，不能在钩子中等待。
    if (this.ctx.isIdle()) this.endCompaction();
    else this.unlockTimer = setTimeout(() => this.waitForUnlock(), COMPACTION_POLL_MS);
  }

  endCompaction() {
    clearTimeout(this.unlockTimer);
    this.compacting = false;
    const job = this.job;
    if (job?.target.kind === "pending" && job.target.ready) this.finish(job, job.target.ready);
  }

  get queued() {
    return this.job?.target.kind === "pending";
  }

  get shouldDequeueNative() {
    // hasPendingMessages 不包含 InteractiveMode 的压缩队列。
    return this.compacting || this.ctx.hasPendingMessages();
  }

  get canQueue() {
    const job = this.job;
    return job?.target.kind === "editor" && !job.target.suffix && this.ctx.ui.getEditorText() === job.original;
  }

  private render(job: Job) {
    const { undoKey, recallKey } = this.shortcuts;
    const cancel = undoKey ? `${keyLabel(undoKey)} cancel` : "/optimize-cancel";
    const { target } = job;
    if (target.kind === "pending") {
      const mode = target.delivery === "steer" ? "Steering" : "Follow-up";
      const state = target.ready ? "Waiting for compaction" : "Refining";
      this.status(`${state} · ${mode}`, cancel, recallKey ? `${keyLabel(recallKey)} recall` : "");
    } else {
      this.status(target.kind === "detached" ? "Refining · Draft changed" : "Refining", cancel);
    }
  }

  private status(message: string, ...hints: string[]) {
    clearTimeout(this.statusTimer);
    const active = this.job !== undefined;
    this.ctx.ui.setWidget("prompt-optimizer", (tui, theme) => new StatusLine(tui, theme, message, hints, active));
    if (!active) this.statusTimer = setTimeout(() => this.ctx.ui.setWidget("prompt-optimizer", undefined), STATUS_DURATION_MS);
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
      target: { kind: "editor", suffix: "" },
      controller: new AbortController(),
      timer: setTimeout(() => this.fail(job, "Refinement timed out."), OPTIMIZATION_TIMEOUT_MS),
    };
    this.job = job;
    this.undo = undefined;
    this.render(job);
    void optimize(this.ctx, original, job.controller.signal).then(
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
    // Pi 已恢复其全部原生队列。只允许后续结果替换本次撤回的原文。
    const rest = this.ctx.ui.getEditorText();
    const suffix = rest ? `\n\n${rest}` : "";
    this.ctx.ui.setEditorText(job.original + suffix);
    job.target = { kind: "editor", suffix };
    if (ready) this.finish(job, ready);
    else this.render(job);
  }

  private take(job: Job) {
    if (this.job !== job) return false;
    this.job = undefined;
    clearTimeout(job.timer);
    return true;
  }

  private finish(job: Job, result: string) {
    if (this.job !== job) return;
    const { target } = job;
    if (target.kind === "pending" && this.compacting) {
      clearTimeout(job.timer);
      target.ready = result;
      this.render(job);
      return;
    }
    this.take(job);
    const { ui } = this.ctx;
    if (target.kind === "pending") {
      // 只交接一次，由 Pi 在异步输入钩子后根据当时的忙闲状态决定启动或入队。
      try {
        this.pi.sendUserMessage(result, { deliverAs: target.delivery });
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
    this.status("Refined", undoKey ? `${keyLabel(undoKey)} undo` : "");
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
