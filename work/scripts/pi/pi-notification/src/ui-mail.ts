import { Key, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { mailProfiles } from "./mail/profiles.ts";
import type { ActionResult } from "./settings-actions.ts";
import type { SettingsKeybindings, SettingsTheme } from "./ui.ts";
import { menuList, textInput } from "./ui-primitives.ts";

/** 非敏感连接参数作为一个整体提交。授权码始终在单独的 SecretPrompt 输入。 */
export class MailEditor {
  private page: "profile" | "id" | "server" = "profile";
  private selected = 0;
  private focus = 0;
  private id = textInput("");
  private host = textInput("");
  private port = textInput("465");
  private username = textInput("");
  private starttls = false;
  private error?: string;
  private readonly existing?: string;

  constructor(existing?: string, transport?: Record<string, unknown>) {
    this.existing = existing;
    if (transport) {
      this.selected = mailProfiles.findIndex(profile => profile.id === transport.profile);
      this.host = textInput(String(transport.host ?? ""));
      this.port = textInput(String(transport.port ?? 465));
      this.username = textInput(String(transport.username ?? ""));
      this.starttls = transport.security === "starttls";
    }
  }

  handleInput(data: string, keys: SettingsKeybindings, submit: (id: string, transport: Record<string, unknown>, create: boolean) => ActionResult): "close" | "saved" | undefined {
    this.error = undefined;
    const profile = mailProfiles[this.selected];
    if (keys.matches(data, "tui.select.cancel")) {
      if (this.page === "profile") return "close";
      this.page = this.page === "server" && !this.existing ? "id" : "profile";
      return;
    }
    const up = keys.matches(data, "tui.select.up");
    const down = keys.matches(data, "tui.select.down");
    if (keys.matches(data, "tui.select.confirm")) {
      if (this.page === "profile" && !this.existing) {
        this.page = "id";
        return;
      }
      if (this.page !== "server" && !profile.preset) {
        this.page = "server";
        this.focus = 0;
        return;
      }
      const username = this.username.getValue();
      const port = this.port.getValue();
      const transport = { type: "smtp", profile: profile.id, ...(!profile.preset ? {
        host: this.host.getValue().trim(), port: /^\d+$/.test(port) ? Number(port) : 0,
        security: this.starttls ? "starttls" : "tls", ...(username ? { username } : {}),
      } : {}) };
      const result = submit(this.existing ?? this.id.getValue().trim(), transport, !this.existing);
      if (result.ok) return "saved";
      this.error = result.message;
    } else if (this.page === "profile") {
      this.selected = Math.min(mailProfiles.length - 1, Math.max(0, this.selected + Number(down) - Number(up)));
    } else if (this.page === "id") this.id.handleInput(data);
    else if (matchesKey(data, Key.tab)) this.focus = (this.focus + 1) % 4;
    else if (matchesKey(data, Key.shift("tab"))) this.focus = (this.focus + 3) % 4;
    else if (this.focus === 2) {
      if (up || down || data === " ") this.starttls = !this.starttls;
    } else [this.host, this.port, undefined, this.username][this.focus]!.handleInput(data);
  }

  render(width: number, theme: SettingsTheme): string[] {
    const lines = [theme.bold(this.existing ? "邮件服务商" : "添加邮箱账号")];
    if (this.page === "profile") {
      lines.push(...menuList(mailProfiles.map(profile => profile.label), this.selected, width, 8, theme));
      if (this.existing) lines.push(...wrapTextWithAnsi("切换服务商将关闭此邮箱，请确认账号和授权后重新开启。", width));
    } else if (this.page === "id") {
      this.id.focused = true;
      lines.push("渠道 ID（用于独立路由）", ...this.id.render(width));
    } else {
      const fields = [this.host, this.port, undefined, this.username];
      const labels = ["服务器", "端口", "安全连接", "认证用户名（默认发件地址）"];
      fields.forEach((input, index) => {
        const active = this.focus === index;
        lines.push(`${active ? "→" : " "} ${labels[index]}`);
        if (input) {
          input.focused = active;
          lines.push(...input.render(width));
        } else lines.push(`  ${this.starttls ? "STARTTLS" : "TLS"}  ↑↓ 切换`);
      });
    }
    if (this.error) lines.push(...wrapTextWithAnsi(theme.fg("error", this.error), width));
    lines.push(...wrapTextWithAnsi(theme.fg("dim", `${this.page === "server" ? "Tab 切换   " : ""}Enter 确认   Esc 返回`), width));
    return lines.map(line => truncateToWidth(line, width));
  }
}
