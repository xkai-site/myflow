import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getSelectPageIndex, matchesKey, replaceControlCharacters, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { CatalogSkill } from "./skills.ts";
import { readOnly, visibilityApi, type VisibilityRow as Row } from "./visibility-api.ts";
import type { GlobalVisibility, ProjectVisibility } from "./visibility-policy.ts";

const sources = { user: "Global", project: "Project", temporary: "Temporary" };

function label(skill: Row) {
  const tags = [sources[skill.scope]];
  if (skill.unloaded) tags.push("unloaded");
  else if (skill.disableModelInvocation === true) tags.push("manual only");
  else if (skill.disableModelInvocation === undefined) tags.push("unknown");
  return `${replaceControlCharacters(skill.name)} [${tags.join(", ")}]`;
}

type Review = "changes" | "exit" | "enable";

export function manageVisibility(
  ctx: ExtensionCommandContext,
  catalog: CatalogSkill[],
  global: GlobalVisibility,
  project: ProjectVisibility,
  autoSave: boolean,
) {
  const title = `Skill visibility | ${replaceControlCharacters(project.root)}`;
  const { rows, denied: isDenied, changes } = visibilityApi(catalog, global, project);

  function columnsForProject() {
    const available: Row[] = [];
    const restricted: Row[] = [];
    const denied: Row[] = [];
    for (const skill of rows()) {
      if (isDenied(skill)) denied.push(skill);
      else if (readOnly(skill)) restricted.push(skill);
      else available.push(skill);
    }
    const byName = (a: Row, b: Row) => a.name.localeCompare(b.name);
    return [available.sort(byName).concat(restricted.sort(byName)), denied.sort(byName)];
  }

  return ctx.ui.custom<boolean>((tui, theme, keys, done) => {
    let review: Review | undefined;
    let offset = 0;
    let columns = columnsForProject();
    const first = columns[0][0];
    let active = columns[1].length && (!first || readOnly(first)) ? 1 : 0;
    const cursor: (number | undefined)[] = [];
    cursor[active] = 0;
    // Enter 临时跟随移动项，目标栏已有的浏览位置只在手动导航时更新。
    let followed: number | undefined;
    const selectedIndex = (side: number) => side === active && followed !== undefined ? followed : cursor[side] ?? 0;
    let error = "";
    const pageSize = () => Math.max(1, Math.min(12, tui.terminal.rows - 8));

    function switchTo(side: number) {
      if (side === active) return;
      active = side;
      followed = undefined;
      cursor[side] ??= 0;
    }

    function move(skill: Row) {
      if (skill.scope === "temporary" || (active === 0 && readOnly(skill))) return;
      try {
        changes.move(skill.scope, skill.name, active === 0, autoSave);
      } catch (cause) {
        error = `Save failed: ${replaceControlCharacters(String(cause))}`;
        return;
      }

      const previous = columns;
      columns = columnsForProject();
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
        // 原项移走后留在原行；末项则选上一行，避免跳到只读区。
        const lastEditable = side === 0 ? rows.findLastIndex(row => !readOnly(row)) : rows.length - 1;
        cursor[side] = Math.min(index, lastEditable >= 0 ? lastEditable : rows.length - 1);
      }
      followed = undefined;
      if (!skill.unloaded) {
        active = 1 - active;
        followed = columns[active].indexOf(skill);
        cursor[active] ??= followed;
      }
    }

    function column(side: number, height: number) {
      const rows = columns[side];
      const index = selectedIndex(side);
      const start = Math.max(0, Math.min(index - Math.floor(height / 2), rows.length - height));
      const count = rows.length > height ? `${index + 1}/${rows.length}` : rows.length;
      const heading = `${side === 0 ? "Not denied" : "Denylist"} (${count})`;
      const lines = [side === active ? theme.fg("accent", theme.bold(heading)) : theme.fg("muted", heading)];
      if (!rows.length) lines.push(theme.fg("dim", "  (empty)"));
      for (const [row, skill] of rows.slice(start, start + height).entries()) {
        const change = changes.get(skill.scope, skill.name);
        const marker = change ? theme.fg(change.hidden ? "warning" : "success", change.hidden ? "+" : "-") : " ";
        const text = label(skill);
        const focused = side === active && start + row === index;
        lines.push(`${marker} ${focused ? theme.fg("accent", `› ${text}`) : `  ${text}`}`);
      }
      return lines;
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
      const lines = [theme.bold(`Denylist changes | ${pending} pending, ${entries.length - pending} saved`)];
      if (!entries.length) lines.push(theme.fg("dim", "No changes"));
      for (const change of entries.slice(offset, offset + pageSize())) {
        const status = change.pending ? theme.fg("warning", "Pending") : theme.fg("muted", "Saved  ");
        const verb = change.hidden ? "+ Add   " : "- Remove";
        const name = replaceControlCharacters(change.name);
        const scope = sources[change.scope];
        lines.push(width < 48 ? `${change.hidden ? "+" : "-"} ${name} [${scope}] ${status}` : `${status}  ${verb}  [${scope}] ${name}`);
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
        if (review) return reviewLines(width);
        const height = Math.min(pageSize(), Math.max(1, columns[0].length, columns[1].length));
        const left = column(0, height);
        const right = column(1, height);
        const half = Math.max(0, Math.floor((width - 3) / 2));
        const lines = [theme.bold(title)];
        for (let row = 0; row <= height; row++) {
          const first = truncateToWidth(left[row] ?? "", half, "…", true);
          lines.push(first + theme.fg("borderMuted", " │ ") + (right[row] ?? ""));
        }
        const entries = changes.entries;
        const added = entries.filter(entry => entry.hidden).length;
        const pending = entries.filter(entry => entry.pending).length;
        const state = theme.fg(autoSave ? "success" : "warning", autoSave ? "ON" : "OFF");
        const summary = entries.length ? ` (+${added}/-${entries.length - added})` : "";
        let status = "";
        if (pending) status = theme.fg("warning", `S Review & save (${pending})`);
        else if (entries.length) status = theme.fg("success", "Saved");
        const selected = columns[active][selectedIndex(active)];
        const enter = selected && (active === 1 || !readOnly(selected)) ? "Enter Move" : "Read-only";
        if (error) lines.push(theme.fg("error", error));
        lines.push(...wrapTextWithAnsi(`A Auto-save: ${state}   C Changes: ${entries.length}${summary}   ${status}`, width));
        lines.push(...wrapTextWithAnsi(theme.fg("muted", `↑↓ Select   ←→/Tab Switch   ${enter}   Esc Close`), width));
        return lines.map(line => truncateToWidth(line, width, "…"));
      },
      handleInput(data) {
        error = "";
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
        else if (matchesKey(data, "left")) switchTo(0);
        else if (matchesKey(data, "right")) switchTo(1);
        else if (matchesKey(data, "tab")) switchTo(1 - active);
        else if (!rows.length) return;
        else if (keys.matches(data, "tui.select.confirm")) move(rows[index]);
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
  }, { blocked: { kind: "question", message: title } });
}
