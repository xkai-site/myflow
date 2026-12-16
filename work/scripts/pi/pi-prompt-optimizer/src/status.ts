import type { Theme } from "@earendil-works/pi-coding-agent";
import { Loader, truncateToWidth, type TUI, visibleWidth } from "@earendil-works/pi-tui";

// 沿用 Pi 的动画和刷新节奏，但不使用 Loader 默认的空行和自动换行。
export class StatusLine extends Loader {
  private readonly theme: Theme;
  private readonly label: string;
  private readonly hints: string[];

  constructor(tui: TUI, theme: Theme, label: string, hints: string[], active: boolean) {
    super(tui, frame => theme.fg("accent", frame), text => text, "", active ? undefined : { frames: [] });
    this.theme = theme;
    this.label = label;
    this.hints = hints;
  }

  override render(width: number) {
    const frame = this.getRenderedIndicator();
    let line = (frame ? `${frame} ` : "") + this.theme.fg("accent", this.label);
    // 窄窗口先隐藏次要快捷键，不换行、不截断键名。
    for (const hint of this.hints) {
      if (!hint || visibleWidth(line) + 2 + visibleWidth(hint) > width) break;
      line += this.theme.fg("dim", `  ${hint}`);
    }
    return [truncateToWidth(line, width)];
  }

  dispose() {
    this.stop();
  }
}
