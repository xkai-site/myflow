import type { Theme } from "@earendil-works/pi-coding-agent";
import { Loader, truncateToWidth, type TUI, visibleWidth } from "@earendil-works/pi-tui";

const indicators = {
  Preparing: { frames: ["╭π╮", "╰π╯"], intervalMs: 160 },
  Refining: { frames: ["╭π╯", "╰π╮", "╭π╮", "╰π╯"], intervalMs: 160 },
  Refined: { frames: ["¡ π !"] },
  Waiting: undefined, // 等待 Pi 解锁时沿用原生转圈，不再表示模型正在改写。
  None: { frames: [] },
};

export type StatusIndicator = keyof typeof indicators;

// 由 Loader 驱动动画和刷新，不使用它默认的空行和自动换行。
export class StatusLine extends Loader {
  private readonly theme: Theme;
  private readonly color: "success" | "accent";
  private readonly label: string;
  private readonly hints: string[];

  constructor(tui: TUI, theme: Theme, label: string, hints: string[], indicator: StatusIndicator) {
    super(tui, frame => frame, text => text, "", indicators[indicator]);
    this.theme = theme;
    this.color = indicator === "Refined" ? "success" : "accent";
    this.label = label;
    this.hints = hints;
  }

  override render(width: number) {
    const frame = this.getRenderedIndicator();
    let line = this.theme.fg(this.color, frame ? `${frame} ${this.label}` : this.label);
    // 窄窗口先隐藏次要快捷键，不换行、不截断键名。
    for (const hint of this.hints) {
      if (!hint) continue;
      if (visibleWidth(line) + 2 + visibleWidth(hint) > width) break;
      line += this.theme.fg("dim", `  ${hint}`);
    }
    return [truncateToWidth(line, width)];
  }

  dispose() {
    this.stop();
  }
}
