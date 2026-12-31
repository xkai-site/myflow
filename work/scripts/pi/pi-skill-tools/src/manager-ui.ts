import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getSelectPageIndex, matchesKey, replaceControlCharacters, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { labels, states, type State } from "./discovery.ts";
import type { Row, SkillManager } from "./manager.ts";

type Review = "changes" | "exit" | "enable";

export function manageSkills(
  ctx: ExtensionCommandContext,
  manager: SkillManager,
  root: string,
  autoSave: boolean,
) {
  const title = `Skill discovery | ${replaceControlCharacters(root)}`;
  const { policy } = manager;
  const headings = states.map(state => labels[state]);

  function bySource(a: Row, b: Row) {
    if (a.scope === b.scope) return a.name.localeCompare(b.name);
    return a.scope === "project" ? -1 : 1;
  }

  function listsForProject() {
    const columns: Row[][] = headings.map(() => []);
    const groups: Record<string, Row[]> = { Temporary: [], Unknown: [], Unloaded: [] };
    for (const skill of manager.rows) {
      const { effective } = policy(skill);
      if (skill.unloaded) groups.Unloaded.push(skill);
      else if (skill.scope === "temporary") groups.Temporary.push(skill);
      else if (!effective) groups.Unknown.push(skill);
      else columns[states.indexOf(effective)].push(skill);
    }
    const byName = (a: Row, b: Row) => a.name.localeCompare(b.name);
    for (const column of columns) column.sort(bySource);
    const restricted = Object.entries(groups).flatMap(([name, skills]) =>
      skills.sort(byName).map(skill => ({ skill, heading: `${name} (${skills.length})` })),
    );
    return { columns, restricted, conflicts: manager.conflicts().sort(bySource) };
  }

  return ctx.ui.custom<boolean>((tui, theme, keys, done) => {
    let review: Review | undefined;
    let offset = 0;
    let { columns, restricted, conflicts } = listsForProject();
    let readOnlyIndex: number | undefined;
    const first = conflicts[0];
    let active = first ? 2 : Math.max(0, columns.findIndex(column => column.length));
    const cursor: (number | undefined)[] = [];
    cursor[active] = first ? columns[active].indexOf(first) : 0;
    // Enter 临时跟随移动项，目标栏已有的浏览位置只在手动导航时更新。
    let followed: number | undefined;
    const selectedIndex = (side: number) => side === active && followed !== undefined ? followed : cursor[side] ?? 0;
    let error = "";
    let applied = "";
    const pageSize = () => Math.max(1, Math.min(12, tui.terminal.rows - 11));
    const conflictHeight = () => Math.min(conflicts.length, 4, pageSize());
    const columnHeight = () => Math.max(1, pageSize() - conflictHeight());

    function switchTo(side: number) {
      if (side === active) return;
      active = side;
      followed = undefined;
      cursor[side] ??= 0;
    }

    function focus(skill: Row) {
      active = columns.findIndex(column => column.includes(skill));
      followed = columns[active].indexOf(skill);
      cursor[active] ??= followed;
    }

    function move(skill: Row, target: State | "default") {
      const resolving = conflicts.indexOf(skill);
      try {
        manager.select(skill, target, autoSave);
      } catch (cause) {
        error = `Save failed: ${replaceControlCharacters(String(cause))}`;
        return;
      }

      const previous = columns;
      ({ columns, restricted, conflicts } = listsForProject());
      for (const [side, rows] of columns.entries()) {
        const index = cursor[side];
        if (index === undefined || !rows.length) {
          cursor[side] = undefined;
          continue;
        }
        const saved = previous[side][index];
        const restored = saved ? rows.findIndex(row => row.name === saved.name && row.scope === saved.scope) : -1;
        if (restored >= 0) {
          cursor[side] = restored;
          continue;
        }
        // 原项移走后留在原行；末项则选上一行。
        cursor[side] = Math.min(index, rows.length - 1);
      }
      if (resolving < 0) return focus(skill);
      if (autoSave) applied = `${labels[policy(skill).effective!]} applied!`;
      focus(conflicts[resolving] ?? conflicts[0] ?? skill);
    }

    function acceptAll() {
      try {
        manager.acceptAll(autoSave);
        if (autoSave) applied = "Upstream defaults applied!";
      } catch (cause) {
        error = `Save failed: ${replaceControlCharacters(String(cause))}`;
      }
      // 接受上游不会移栏；部分写入失败时只需定位到仍待处理的项。
      conflicts = manager.conflicts().sort(bySource);
      if (conflicts.length) focus(conflicts[0]);
    }

    function sourceTag(scope: "project" | "user") {
      return scope === "project" ? theme.fg("mdLink", "[Project]") : theme.fg("muted", "[Global]");
    }

    function label(skill: Row, focused: boolean) {
      const { effective, preference } = policy(skill);
      const highlight = (text: string) => focused ? theme.fg("accent", text) : text;
      const name = `${focused ? "› " : "  "}${replaceControlCharacters(skill.name)}`;
      if (skill.scope === "temporary") {
        const tag = effective ? labels[effective] : "Unknown";
        return highlight(`${name} [${tag}]`);
      }
      const suffix = !effective && preference ? highlight(" [Preference saved]") : "";
      return `${highlight(name)} ${sourceTag(skill.scope)}${suffix}`;
    }

    function column(side: number, height: number) {
      const rows = columns[side];
      const index = selectedIndex(side);
      const start = Math.max(0, Math.min(index - Math.floor(height / 2), rows.length - height));
      const count = rows.length > height ? `${index + 1}/${rows.length}` : rows.length;
      const heading = `${headings[side]} (${count})`;
      const lines = [side === active ? theme.fg("accent", theme.bold(heading)) : theme.fg("muted", heading)];
      if (!rows.length) lines.push(theme.fg("dim", "  (empty)"));
      for (const [row, skill] of rows.slice(start, start + height).entries()) {
        const { moved, conflict } = policy(skill);
        const marker = moved ? theme.fg(conflict ? "warning" : "accent", "*") : " ";
        const focused = side === active && start + row === index;
        lines.push(`${marker} ${label(skill, focused)}`);
      }
      return lines;
    }

    function readOnlyInput(data: string, index: number) {
      if (keys.matches(data, "tui.select.cancel") || matchesKey(data, "r")) readOnlyIndex = undefined;
      else if (keys.matches(data, "tui.select.up")) readOnlyIndex = Math.max(0, index - 1);
      else if (keys.matches(data, "tui.select.down")) readOnlyIndex = Math.min(restricted.length - 1, index + 1);
      else readOnlyIndex = getSelectPageIndex(keys, data, index, restricted.length, pageSize()) ?? index;
    }

    function readOnlyLines(width: number, index: number) {
      const height = pageSize();
      const start = Math.max(0, Math.min(index - Math.floor(height / 2), restricted.length - height));
      const count = restricted.length > height ? `${index + 1}/${restricted.length}` : restricted.length;
      const lines = [theme.bold(`Read-only skills (${count})`)];
      let section = "";
      for (const [row, { skill, heading }] of restricted.slice(start, start + height).entries()) {
        if (heading !== section) {
          lines.push(theme.fg("muted", heading));
          section = heading;
        }
        lines.push(label(skill, start + row === index));
      }
      lines.push(...wrapTextWithAnsi(theme.fg("muted", "↑↓ Browse   Esc Back"), width));
      return lines.map(line => truncateToWidth(line, width, "…"));
    }

    function openReview(mode: Review) {
      review = mode;
      offset = 0;
    }

    function reviewInput(data: string) {
      if (keys.matches(data, "tui.select.cancel") || matchesKey(data, "c")) {
        review = undefined;
      } else if (review === "exit" && matchesKey(data, "d")) {
        done(autoSave);
      } else if (keys.matches(data, "tui.select.confirm")) {
        try {
          manager.save();
        } catch (cause) {
          error = `Save failed: ${replaceControlCharacters(String(cause))}`;
          return;
        }
        if (review === "enable") autoSave = true;
        if (review === "exit") return done(autoSave);
        review = undefined;
      } else {
        const limit = Math.max(0, manager.changes.length - pageSize());
        if (keys.matches(data, "tui.select.up")) offset = Math.max(0, offset - 1);
        else if (keys.matches(data, "tui.select.down")) offset = Math.min(limit, offset + 1);
        else offset = getSelectPageIndex(keys, data, offset, limit + 1, pageSize()) ?? offset;
      }
    }

    function reviewLines(width: number) {
      const entries = manager.changes.sort((a, b) => Number(b.pending) - Number(a.pending));
      const pending = entries.filter(entry => entry.pending).length;
      offset = Math.min(offset, Math.max(0, entries.length - pageSize()));
      const lines = [theme.bold(`Discovery changes | ${pending} pending, ${entries.length - pending} saved`)];
      if (!entries.length) lines.push(theme.fg("dim", "No changes"));
      for (const change of entries.slice(offset, offset + pageSize())) {
        const status = change.pending ? theme.fg("warning", "Pending") : theme.fg("muted", "Saved  ");
        const verb = change.preference ? labels[change.preference.state] : "Default";
        const name = replaceControlCharacters(change.name);
        const scope = sourceTag(change.scope);
        lines.push(width < 48 ? `${verb} ${name} ${scope} ${status}` : `${status}  ${verb}  ${scope} ${name}`);
      }
      if (entries.length > pageSize()) {
        lines.push(theme.fg("muted", `↑↓ Scroll   ${offset + 1}-${offset + pageSize()} of ${entries.length}`));
      }
      if (error) lines.push(theme.fg("error", error));
      let hint = pending ? "Enter Save   Esc Back" : "Esc Back";
      if (review === "enable") hint = "Enter Save and enable auto-save   Esc Back";
      if (review === "exit") hint = "Enter Save and close   D Discard pending and close   Esc Back";
      lines.push(...wrapTextWithAnsi(theme.fg("accent", hint), width));
      return lines.map(line => truncateToWidth(line, width, "…"));
    }

    return {
      render(width) {
        if (readOnlyIndex !== undefined) return readOnlyLines(width, readOnlyIndex);
        if (review) return reviewLines(width);
        const visible = conflictHeight();
        const height = Math.min(columnHeight(), Math.max(1, ...columns.map(list => list.length)));
        const narrow = width < 69;
        const panels = narrow ? [column(active, height)] : columns.map((_, side) => column(side, height));
        const size = Math.max(0, Math.floor((width + 3) / panels.length) - 3);
        const lines = [theme.bold(title)];
        for (let row = 0; row <= height; row++) {
          lines.push(panels.map((panel, index) => index === panels.length - 1 ? panel[row] ?? "" :
            truncateToWidth(panel[row] ?? "", size, "…", true)).join(theme.fg("borderMuted", " │ ")));
        }
        const selected = columns[active][selectedIndex(active)];
        const conflictIndex = conflicts.indexOf(selected);
        if (conflicts.length) {
          const start = Math.max(0, Math.min(conflictIndex - Math.floor(visible / 2), conflicts.length - visible));
          const count = conflicts.length > visible ? `${start + 1}-${start + visible}/${conflicts.length}` : conflicts.length;
          const heading = `Accept All? [B]   ${labels["on-demand"]} → ${labels.manual} (${count})`;
          lines.push(...wrapTextWithAnsi(theme.fg("warning", heading), width));
          for (const skill of conflicts.slice(start, start + visible)) lines.push(label(skill, skill === selected));
        }
        const entries = manager.changes;
        const pending = entries.filter(entry => entry.pending).length;
        const state = theme.fg(autoSave ? "success" : "warning", autoSave ? "ON" : "OFF");
        const info = [`A Auto-save: ${state}`, `C Changes: ${entries.length}`];
        if (restricted.length) info.push(`R Read-only: ${restricted.length}`);
        if (pending) info.push(theme.fg("warning", `S Review & save (${pending})`));
        else if (entries.length && !error) info.push(theme.fg("success", "All changes saved"));
        const enter = selected && conflictIndex < 0 ? "Enter Move   " : "";
        if (conflictIndex >= 0) {
          lines.push(...wrapTextWithAnsi(theme.fg("muted", "Enter/N Accept selected   Y Restore On Demand"), width));
        } else if (selected) {
          const options = selected.disableModelInvocation ? "" : "1 Resident   ";
          lines.push(...wrapTextWithAnsi(theme.fg("muted", `${options}2 ${labels["on-demand"]}   3 ${labels.manual}   D Default`), width));
        }
        if (error) lines.push(theme.fg("error", error));
        if (applied) lines.push(theme.fg("success", applied));
        lines.push(...wrapTextWithAnsi(info.join("   "), width));
        lines.push(...wrapTextWithAnsi(theme.fg("muted", `↑↓ Select   ←→/Tab Switch   ${enter}Esc Close`), width));
        return lines.map(line => truncateToWidth(line, width, "…"));
      },
      handleInput(data) {
        error = "";
        applied = "";
        if (readOnlyIndex !== undefined) {
          readOnlyInput(data, readOnlyIndex);
          tui.requestRender();
          return;
        }
        if (review) {
          reviewInput(data);
          tui.requestRender();
          return;
        }
        const rows = columns[active];
        const index = selectedIndex(active);
        const selected = rows[index];
        const resolving = conflicts.includes(selected);
        const page = getSelectPageIndex(keys, data, index, rows.length, columnHeight());
        if (keys.matches(data, "tui.select.cancel")) {
          if (!manager.changes.some(entry => entry.pending)) return done(autoSave);
          openReview("exit");
        } else if (matchesKey(data, "a")) {
          if (!autoSave && manager.changes.some(entry => entry.pending)) openReview("enable");
          else autoSave = !autoSave;
        } else if (matchesKey(data, "c") || matchesKey(data, "s")) openReview("changes");
        else if (conflicts.length && (matchesKey(data, "b") || matchesKey(data, "shift+b"))) acceptAll();
        else if (matchesKey(data, "r") && restricted.length) readOnlyIndex = 0;
        else if (matchesKey(data, "left")) switchTo((active + columns.length - 1) % columns.length);
        else if (matchesKey(data, "right") || matchesKey(data, "tab")) switchTo((active + 1) % columns.length);
        else if (!selected) return;
        else if (keys.matches(data, "tui.select.confirm")) {
          const next = active === 2 && selected.disableModelInvocation ? 1 : (active + 1) % states.length;
          move(selected, resolving ? "default" : states[next]);
        } else if (matchesKey(data, "d")) move(selected, "default");
        else if (matchesKey(data, "1")) move(selected, "resident");
        else if (matchesKey(data, "2")) move(selected, "on-demand");
        else if (matchesKey(data, "3")) move(selected, "manual");
        else if (resolving && (matchesKey(data, "y") || matchesKey(data, "shift+y"))) move(selected, "on-demand");
        else if (resolving && (matchesKey(data, "n") || matchesKey(data, "shift+n"))) move(selected, "default");
        else {
          if (keys.matches(data, "tui.select.up")) cursor[active] = (index + rows.length - 1) % rows.length;
          else if (keys.matches(data, "tui.select.down")) cursor[active] = (index + 1) % rows.length;
          else if (page !== undefined) cursor[active] = page;
          else return;
          followed = undefined;
        }
        tui.requestRender();
      },
      invalidate() {},
    };
  });
}
