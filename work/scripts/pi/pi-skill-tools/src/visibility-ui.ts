import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getSelectPageIndex, matchesKey, replaceControlCharacters, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { labels, states, type State } from "./discovery.ts";
import type { visibilityApi, VisibilityRow as Row } from "./visibility-api.ts";

type Review = "changes" | "exit" | "enable";

export function manageSkills(
  ctx: ExtensionCommandContext,
  api: ReturnType<typeof visibilityApi>,
  root: string,
  autoSave: boolean,
  legacy: boolean,
) {
  const title = `${legacy ? "Skill visibility" : "Skill discovery"} | ${replaceControlCharacters(root)}`;
  const { rows, status, changes, policy } = api;
  const headings = legacy ? ["Visible", "Hidden"] : states.map(state => labels[state]);

  function listsForProject() {
    const columns: Row[][] = headings.map(() => []);
    const groups: Record<string, Row[]> = { "Manual only": [], "Use /skill-manager": [], Temporary: [], Unknown: [], Unloaded: [] };
    for (const skill of rows()) {
      const { effective, editable } = policy(skill);
      if (skill.unloaded) groups.Unloaded.push(skill);
      else if (skill.scope === "temporary") groups.Temporary.push(skill);
      else if (!editable || !effective) groups.Unknown.push(skill);
      else if (!legacy) columns[states.indexOf(effective)].push(skill);
      else if (skill.disableModelInvocation) groups["Manual only"].push(skill);
      else if (!status(skill).editable) groups["Use /skill-manager"].push(skill);
      else columns[status(skill).denied ? 1 : 0].push(skill);
    }
    const byName = (a: Row, b: Row) => a.name.localeCompare(b.name);
    for (const column of columns) {
      column.sort((a, b) => {
        if (a.scope === b.scope) return byName(a, b);
        return a.scope === "project" ? -1 : 1;
      });
    }
    const restricted = Object.entries(groups).flatMap(([name, skills]) =>
      skills.sort(byName).map(skill => ({ skill, heading: `${name} (${skills.length})` })),
    );
    return { columns, restricted };
  }

  return ctx.ui.custom<boolean>((tui, theme, keys, done) => {
    let review: Review | undefined;
    let offset = 0;
    let { columns, restricted } = listsForProject();
    let readOnlyIndex: number | undefined;
    const conflict = legacy ? -1 : columns[2].findIndex(row => policy(row).conflict);
    let active = conflict >= 0 ? 2 : Math.max(0, columns.findIndex(column => column.length));
    const cursor: (number | undefined)[] = [];
    cursor[active] = Math.max(0, conflict);
    // Enter 临时跟随移动项，目标栏已有的浏览位置只在手动导航时更新。
    let followed: number | undefined;
    const selectedIndex = (side: number) => side === active && followed !== undefined ? followed : cursor[side] ?? 0;
    let error = "";
    let applied = "";
    const pageSize = () => Math.max(1, Math.min(12, tui.terminal.rows - (legacy ? 8 : 11)));

    function switchTo(side: number) {
      if (side === active) return;
      active = side;
      followed = undefined;
      cursor[side] ??= 0;
    }

    function move(skill: Row, target?: State | "default") {
      if (skill.scope === "temporary") return;
      try {
        if (legacy) changes.move(skill.scope, skill.name, active === 0, autoSave);
        else {
          const next = active === 2 && skill.disableModelInvocation ? 1 : (active + 1) % states.length;
          const resolving = policy(skill).conflict;
          api.select(skill, target ?? states[next], autoSave);
          if (resolving && autoSave) applied = `${labels[policy(skill).effective!]} applied!`;
        }
      } catch (cause) {
        error = `Save failed: ${replaceControlCharacters(String(cause))}`;
        return;
      }

      const previous = columns;
      ({ columns, restricted } = listsForProject());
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
      active = columns.findIndex(column => column.includes(skill));
      followed = columns[active].indexOf(skill);
      cursor[active] ??= followed;
    }

    function sourceTag(scope: "project" | "user") {
      return scope === "project" ? theme.fg("mdLink", "[Project]") : theme.fg("muted", "[Global]");
    }

    function label(skill: Row, focused: boolean) {
      const { visibility, editable, denied } = status(skill);
      const highlight = (text: string) => focused ? theme.fg("accent", text) : text;
      const name = `${focused ? "› " : "  "}${replaceControlCharacters(skill.name)}`;
      if (skill.scope === "temporary") {
        const tag = visibility === "manual-only" ? (legacy ? "Manual only" : "Manual") :
          visibility === "visible" ? (legacy ? "Visible" : "Resident") : "Unknown";
        return highlight(`${name} [${tag}]`);
      }
      const readOnly = legacy ? !editable : !policy(skill).editable;
      const suffix = readOnly && denied ? highlight(legacy ? " [Denylisted]" : " [Preference saved]") : "";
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
        const change = changes.get(skill.scope, skill.name);
        const marker = !legacy && policy(skill).conflict ? theme.fg("warning", "!") : change ? theme.fg("accent", "*") : " ";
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
          changes.save();
        } catch (cause) {
          error = `Save failed: ${replaceControlCharacters(String(cause))}`;
          return;
        }
        if (review === "enable") autoSave = true;
        if (review === "exit") return done(autoSave);
        review = undefined;
      } else {
        const limit = Math.max(0, changes.entries.length - pageSize());
        if (keys.matches(data, "tui.select.up")) offset = Math.max(0, offset - 1);
        else if (keys.matches(data, "tui.select.down")) offset = Math.min(limit, offset + 1);
        else offset = getSelectPageIndex(keys, data, offset, limit + 1, pageSize()) ?? offset;
      }
    }

    function reviewLines(width: number) {
      const entries = changes.entries.sort((a, b) => Number(b.pending) - Number(a.pending));
      const pending = entries.filter(entry => entry.pending).length;
      offset = Math.min(offset, Math.max(0, entries.length - pageSize()));
      const lines = [theme.bold(`${legacy ? "Visibility" : "Discovery"} changes | ${pending} pending, ${entries.length - pending} saved`)];
      if (!entries.length) lines.push(theme.fg("dim", "No changes"));
      for (const change of entries.slice(offset, offset + pageSize())) {
        const status = change.pending ? theme.fg("warning", "Pending") : theme.fg("muted", "Saved  ");
        const verb = legacy ? (change.hidden ? "Hide" : "Show") :
          typeof change.preference === "object" ? labels[change.preference.state] : "Default";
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
        const height = Math.min(pageSize(), Math.max(1, ...columns.map(list => list.length)));
        const narrow = !legacy && width < 69;
        const panels = narrow ? [column(active, height)] : columns.map((_, side) => column(side, height));
        const size = Math.max(0, Math.floor((width + 3) / panels.length) - 3);
        const lines = [theme.bold(title)];
        for (let row = 0; row <= height; row++) {
          lines.push(panels.map((panel, index) => index === panels.length - 1 ? panel[row] ?? "" :
            truncateToWidth(panel[row] ?? "", size, "…", true)).join(theme.fg("borderMuted", " │ ")));
        }
        const selected = columns[active][selectedIndex(active)];
        if (!legacy && selected) {
          const { upstream, preference, conflict } = policy(selected);
          const choice = typeof preference === "object" ? labels[preference.state] : preference ? "Hidden (legacy)" : "Default";
          const detail = `${replaceControlCharacters(selected.name)} | Upstream: ${labels[upstream!]} | Preference: ${choice}`;
          lines.push(...wrapTextWithAnsi(detail + (selected.disableModelInvocation ? " | Cannot be Resident" : ""), width));
          if (conflict) lines.push(...wrapTextWithAnsi(theme.fg("warning", "! Restore On Demand? Y Restore   N Accept Manual"), width));
        }
        const entries = changes.entries;
        const pending = entries.filter(entry => entry.pending).length;
        const state = theme.fg(autoSave ? "success" : "warning", autoSave ? "ON" : "OFF");
        const info = [`A Auto-save: ${state}`, `C Changes: ${entries.length}`];
        if (restricted.length) info.push(`R Read-only: ${restricted.length}`);
        if (!legacy) {
          const conflicts = columns[2].filter(skill => policy(skill).conflict).length;
          if (conflicts) info.push(theme.fg("warning", `! Conflicts: ${conflicts}`));
        }
        if (pending) info.push(theme.fg("warning", `S Review & save (${pending})`));
        else if (entries.length && !error) info.push(theme.fg("success", "All changes saved"));
        const enter = selected ? "Enter Move   " : "";
        if (!legacy && selected) {
          const options = selected.disableModelInvocation ? "" : "1 Resident   ";
          lines.push(...wrapTextWithAnsi(theme.fg("muted", `${options}2 On Demand   3 Manual   D Default`), width));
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
        const page = getSelectPageIndex(keys, data, index, rows.length, pageSize());
        if (keys.matches(data, "tui.select.cancel")) {
          if (!changes.entries.some(entry => entry.pending)) return done(autoSave);
          openReview("exit");
        } else if (matchesKey(data, "a")) {
          if (!autoSave && changes.entries.some(entry => entry.pending)) openReview("enable");
          else autoSave = !autoSave;
        } else if (matchesKey(data, "c") || matchesKey(data, "s")) openReview("changes");
        else if (matchesKey(data, "r") && restricted.length) readOnlyIndex = 0;
        else if (matchesKey(data, "left")) switchTo(legacy ? 0 : (active + 2) % 3);
        else if (matchesKey(data, "right")) switchTo(legacy ? 1 : (active + 1) % 3);
        else if (matchesKey(data, "tab")) switchTo((active + 1) % columns.length);
        else if (!rows.length) return;
        else if (keys.matches(data, "tui.select.confirm")) move(rows[index]);
        else if (!legacy && matchesKey(data, "d")) move(rows[index], "default");
        else if (!legacy && matchesKey(data, "1")) move(rows[index], "resident");
        else if (!legacy && matchesKey(data, "2")) move(rows[index], "on-demand");
        else if (!legacy && matchesKey(data, "3")) move(rows[index], "manual");
        else if (!legacy && policy(rows[index]).conflict && matchesKey(data, "y")) move(rows[index], "on-demand");
        else if (!legacy && policy(rows[index]).conflict && matchesKey(data, "n")) move(rows[index], "default");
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
