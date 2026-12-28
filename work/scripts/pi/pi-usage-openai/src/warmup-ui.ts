import { getPackageDir, ModelRegistry, ModelRuntime, VERSION, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, SelectList, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { backgroundState, changeStartTime, startBackground, stopBackground, VERSION as pluginVersion, WarmupConfigChanged } from "./controller.ts";
import { approvedIdentity, authRevision, hostProfile, WarmupProfileError } from "./pi-runtime.ts";
import { localZone } from "./schedule.ts";
import { AUTO_RELOAD_CONFIRMED, HistoryStateError, load, observeHistory } from "./state.ts";
import { consentMenu, historyMenu, homeMenu, recordMenu, type Menu } from "./warmup-view.ts";

const sdk = { getPackageDir, ModelRegistry, ModelRuntime, VERSION };

async function choose<Id extends string>(ctx: ExtensionCommandContext, menu: Menu<Id>, options: {
  permission?: boolean;
  refresh?: () => Menu<Id> | undefined;
} = {}): Promise<Id | undefined> {
  const kind = options.permission ? "permission" : "question";
  if (ctx.mode !== "tui") {
    const labels = menu.items.map((item) => item.label);
    if (menu.cancel === "退出") labels.push("退出");
    const title = [menu.title, ...menu.lines.map((line) => typeof line === "string" ? line : line.text)].join("\n");
    const selected = await ctx.ui.select(title, labels, { blockedKind: kind });
    return menu.items.find((item) => item.label === selected)?.value;
  }

  let refreshError: unknown;
  const selected = await ctx.ui.custom<Id | undefined>((tui, theme, keys, done) => {
    let current = menu;
    const makeList = () => {
      const list = new SelectList(current.items, 5, {
        selectedPrefix: (text) => theme.fg("accent", text),
        selectedText: (text) => theme.fg("accent", theme.bold(text)),
        description: (text) => theme.fg("muted", text),
        scrollInfo: (text) => theme.fg("muted", text),
        noMatch: (text) => theme.fg("muted", text),
      });
      list.onSelect = ({ value }) => done(current.items.find((item) => item.value === value)?.value);
      list.onCancel = () => done(undefined);
      return list;
    };
    let list = makeList();
    const { refresh } = options;
    let snapshot = refresh && JSON.stringify(current);
    const timer = refresh && setInterval(() => {
      try {
        const next = refresh();
        if (!next) return done(undefined);
        const updated = JSON.stringify(next);
        if (updated === snapshot) return;
        snapshot = updated;
        const focused = list.getSelectedItem()?.value;
        current = next;
        list = makeList();
        list.setSelectedIndex(current.items.findIndex((item) => item.value === focused));
        tui.requestRender();
      } catch (error) {
        refreshError = error;
        done(undefined);
      }
    }, 2_000);

    const key = (action: "up" | "down" | "confirm" | "cancel") => {
      const name = keys.getKeys(`tui.select.${action}`)[0];
      return ({ up: "↑", down: "↓", enter: "Enter", escape: "Esc" } as Record<string, string>)[name] ?? name ?? "";
    };
    return {
      render(width) {
        const indent = width >= 24 ? "  " : "";
        const space = Math.min(width - indent.length * 2, 68);
        if (space < 1) return [];
        const lines = [
          theme.fg("accent", theme.bold(current.title)),
          ...current.lines.map((line) => typeof line === "string" ? line : theme.fg(line.tone, line.text)),
          theme.fg("borderMuted", "─".repeat(space)),
        ].flatMap((line) => wrapTextWithAnsi(line, space));
        const cancel = `${key("cancel")} ${current.cancel}`;
        const hints = current.items.length === 0 ? cancel : current.items.length === 1 && current.cancel === "返回"
          ? `${key("confirm")} / ${key("cancel")} 返回`
          : `${key("up")}${key("down")} 移动  ${key("confirm")} 选择  ${cancel}`;
        const footer = wrapTextWithAnsi(theme.fg("muted", hints), space);
        const choices = current.items.length ? [...list.render(space), ""] : [];
        return [...lines, ...choices, ...footer].map((line) => line ? indent + line : "");
      },
      handleInput(data) {
        if (current.items.length === 0) {
          if (keys.matches(data, "tui.select.cancel")) done(undefined);
          return;
        }
        list.handleInput(data);
        tui.requestRender();
      },
      invalidate() { list.invalidate(); },
      dispose() { if (timer) clearInterval(timer); },
    };
  }, { blocked: { kind, message: menu.title } });
  if (refreshError) throw refreshError;
  return selected;
}

const twoDigits = (value: number) => String(value).padStart(2, "0");

async function editTime(ctx: ExtensionCommandContext, start: string, closed: () => boolean): Promise<string | undefined> {
  const title = "选择每日计划时间";
  let [hour, minute] = start.split(":").map(Number);
  if (ctx.mode !== "tui") {
    const selectPart = (title: string, current: number, size: number, unit: string) => {
      const items = Array.from({ length: size }, (_, n) => n).filter((n) => n !== current);
      return choose(ctx, {
        title, lines: ["本地时间"], cancel: "返回",
        items: [current, ...items].map((n) => ({ value: twoDigits(n), label: `${twoDigits(n)} ${unit}` })),
      });
    };
    const selectedHour = await selectPart("选择小时", hour, 24, "时");
    if (closed() || selectedHour === undefined) return;
    const selectedMinute = await selectPart(`${selectedHour} 时 · 选择分钟`, minute, 60, "分");
    if (selectedMinute !== undefined) return `${selectedHour}:${selectedMinute}`;
    return;
  }

  return ctx.ui.custom<string | undefined>((tui, theme, keys, done) => {
    let field: "hour" | "minute" = "hour";
    const number = (value: number, focused: boolean) => focused
      ? theme.fg("accent", theme.bold(`[${twoDigits(value)}]`))
      : ` ${twoDigits(value)} `;
    return {
      render(width) {
        return [
          theme.fg("accent", theme.bold(title)),
          theme.fg("muted", "本地时间（24 小时制）"),
          "",
          theme.fg("muted", "  小时   分钟"),
          `  ${number(hour, field === "hour")} : ${number(minute, field === "minute")}`,
          "",
          theme.fg("muted", "← → 切换   ↑ ↓ 调整"),
          theme.fg("muted", "Enter 保存   Esc 取消"),
        ].flatMap((line) => wrapTextWithAnsi(line, width));
      },
      handleInput(data) {
        if (keys.matches(data, "tui.select.confirm")) return done(`${twoDigits(hour)}:${twoDigits(minute)}`);
        if (keys.matches(data, "tui.select.cancel")) return done(undefined);
        if (matchesKey(data, "left")) {
          field = "hour";
        } else if (matchesKey(data, "right")) {
          field = "minute";
        } else {
          const step = keys.matches(data, "tui.select.up") ? 1 : keys.matches(data, "tui.select.down") ? -1 : 0;
          if (step === 0) return;
          if (field === "hour") hour = (hour + step + 24) % 24;
          else minute = (minute + step + 60) % 60;
        }
        tui.requestRender();
      },
      invalidate() {},
    };
  }, { blocked: { kind: "question", message: title } });
}

async function showHistory(ctx: ExtensionCommandContext, dir: string, closed: () => boolean) {
  const observation = observeHistory(dir);
  if (observation.kind !== "available") {
    await choose(ctx, historyMenu([], { text: observation.message, tone: observation.kind === "changing" ? "warning" : "error" }));
    return;
  }
  const records = observation.value?.executions.slice(-8).reverse() ?? [];
  while (!closed()) {
    const selected = await choose(ctx, historyMenu(records));
    if (closed() || !selected || selected === "back") return;
    await choose(ctx, recordMenu(records[Number(selected)]));
  }
}

export async function manageWarmup(ctx: ExtensionCommandContext, closed: () => boolean): Promise<void> {
  try {
    const profile = await hostProfile(sdk, ctx.modelRegistry);
    const { dir } = profile;
    while (!closed()) {
      let state = backgroundState(dir);
      const selected = await choose(ctx, homeMenu(state, pluginVersion, ctx.mode === "tui"), {
        refresh: () => {
          if (closed()) return;
          state = backgroundState(dir);
          return homeMenu(state, pluginVersion);
        },
      });
      if (closed() || !selected) return;
      if (selected === "refresh") continue;
      if (selected === "stop") {
        stopBackground(dir);
      } else if (selected === "time") {
        const { revision, schedule } = state.config;
        const time = await editTime(ctx, schedule.start, closed);
        if (!closed() && time !== undefined && (time !== schedule.start || schedule.zone !== localZone())) {
          changeStartTime(dir, time, revision);
        }
      } else if (selected === "history") {
        await showHistory(ctx, dir, closed);
      } else if (selected === "enable") {
        const expectedAuthRevision = authRevision(profile.authPath);
        const approval = await choose(ctx, consentMenu(), { permission: true });
        if (closed() || approval !== "approve") continue;
        load(dir, "history"); // 确认期间损坏也不能进入授权流程。
        const progress = "usage-openai-warmup-progress";
        if (ctx.mode === "tui") ctx.ui.setWidget(progress, ["正在确认订阅账号并开启，请稍候…"]);
        try {
          let identity;
          try {
            identity = await approvedIdentity(profile, sdk, ctx.modelRegistry, expectedAuthRevision);
          } catch (error) {
            if (!closed()) ctx.ui.notify(error instanceof WarmupProfileError ? error.message :
              "无法确认当前订阅账号。请用 /login 登录 openai-codex 后重试；如已登录，可检查模型设置。", "error");
            continue;
          }
          if (closed()) return;
          await startBackground(profile, identity, state.config.revision, { permission: AUTO_RELOAD_CONFIRMED });
        } finally {
          if (!closed() && ctx.mode === "tui") ctx.ui.setWidget(progress, undefined);
        }
      }
    }
  } catch (error) {
    if (!closed()) ctx.ui.notify(error instanceof WarmupProfileError || error instanceof WarmupConfigChanged || error instanceof HistoryStateError ? error.message :
      "无法读取或修改预热设置。请稍后重试；如仍失败，请检查本地预热文件。", "error");
  }
}
