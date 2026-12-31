import { writeFileSync } from "node:fs";
import { states, type State } from "./discovery.ts";
import type { Row, SkillManager } from "./manager.ts";

// CLI 参数和 JSON 使用同一组名称，偏好文件仍使用内部状态值。
const cliStates = { resident: "resident", "on-demand": "on-demand", manual: "manual-only" } as const;

const help = `skill-manager list [NAME...] [--resident|--on-demand|--manual-only|--read-only|--conflicts] [--descriptions]
skill-manager apply [--resident NAME...] [--on-demand NAME...] [--manual-only NAME...] [--default NAME...]
skill-manager accept (NAME... | --all)

# Manual Only to On Demand (if list returns alpha and beta)
skill-manager list --manual-only
skill-manager apply --on-demand alpha beta
skill-manager list alpha beta

--default follows upstream. accept resolves pending conflicts only.
Writes are immediate. Global changes affect all projects.
JSON: list → rows; apply/accept → applied, unchanged, rejected. Exit: 0 OK, 1 failed, 2 usage.
`;

class UsageError extends Error {}

type Selection = State | "default";
const filters = [...Object.values(cliStates), "read-only", "conflicts"] as const;
interface ListRequest {
  command: "list";
  names: Set<string>;
  filter?: typeof filters[number];
  descriptions: boolean;
}
type UpdateRequest = { command: "apply" | "accept"; selections: Map<string, Selection> } | { command: "accept-all" };

function parse(input: string): ListRequest | UpdateRequest {
  // Shell 与 JS 对空白字符的定义不同。只允许普通空格分隔参数，不能把单个名称拆成多项。
  if (/[^\S ]/u.test(input)) throw new UsageError("Separate arguments with spaces only");
  const [command, ...args] = input.trim().split(/ +/);
  if (command === "list") {
    const request: ListRequest = { command, names: new Set(), descriptions: false };
    for (const arg of args) {
      if (arg === "--descriptions") request.descriptions = true;
      else if (!arg.startsWith("-")) request.names.add(arg);
      else {
        const option = filters.find(value => arg === `--${value}`);
        if (!option) throw new UsageError(`Unknown list option: ${arg}`);
        if (request.filter) throw new UsageError("Choose one list filter");
        request.filter = option;
      }
    }
    return request;
  }
  if (command === "accept") {
    if (args.length === 1 && args[0] === "--all") return { command: "accept-all" };
    if (!args.length || args.some(arg => arg.startsWith("-"))) throw new UsageError("Expected accept NAME... or accept --all");
    return { command, selections: new Map(args.map(name => [name, "default"])) };
  }
  if (command !== "apply" || !args.length) throw new UsageError("Expected list, apply or accept. Run skill-manager --help");
  const selections = new Map<string, Selection>();
  let state: Selection | undefined;
  for (const [index, arg] of args.entries()) {
    if (arg.startsWith("-")) {
      state = arg === "--default" ? "default" : states.find(value => arg === `--${cliStates[value]}`);
      if (!state) throw new UsageError(`Unknown apply option: ${arg}`);
      if (!args[index + 1] || args[index + 1].startsWith("-")) throw new UsageError(`Expected a name after ${arg}`);
    } else {
      if (!state) throw new UsageError(`Expected a state before ${arg}`);
      if (selections.has(arg) && selections.get(arg) !== state) throw new UsageError(`Conflicting actions for ${arg}`);
      selections.set(arg, state);
    }
  }
  return { command, selections };
}

function target(row: Pick<Row, "name" | "scope">) {
  return { name: row.name, scope: row.scope === "user" ? "global" : row.scope };
}

function list(manager: SkillManager, { names, filter, descriptions }: ListRequest) {
  return manager.rows.filter(row => !names.size || names.has(row.name))
    .sort((a, b) => a.name.localeCompare(b.name) || a.scope.localeCompare(b.scope))
    .map(row => {
      const { upstream, effective, preference, conflict, editable } = manager.policy(row);
      return {
        ...target(row),
        upstream: upstream ? cliStates[upstream] : null,
        effective: effective ? cliStates[effective] : null,
        preference: typeof preference === "object" ? cliStates[preference.state] : preference ?? null,
        baseline: typeof preference === "object" ? cliStates[preference.baseline] : null,
        conflict, editable, unloaded: !!row.unloaded,
        ...(descriptions && { description: row.description ?? null }),
      };
    })
    .filter(row => {
      if (!filter) return true;
      if (filter === "conflicts") return row.conflict;
      if (filter === "read-only") return !row.editable;
      return row.editable && row.effective === filter;
    });
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function update(manager: SkillManager, request: UpdateRequest) {
  const applied: ReturnType<typeof target>[] = [];
  const unchanged: ReturnType<typeof target>[] = [];
  const rejected: { name: string; reason: string }[] = [];
  const result = { applied, unchanged, rejected };

  // 复用管理器的手动保存模式。整批预览通过后才写盘，不把拒绝项以外的草稿误报为成功。
  if (request.command === "accept-all") {
    manager.acceptAll(false);
  } else {
    const byName = Map.groupBy(manager.rows, row => row.name);
    for (const [name, state] of request.selections) {
      try {
        const matches = byName.get(name);
        if (!matches) throw new Error("Unknown skill");
        if (matches.length > 1) throw new Error("Ambiguous scope");
        const [row] = matches;
        if (request.command === "accept" && !manager.policy(row).conflict) throw new Error("No pending conflict");
        manager.select(row, state, false);
        if (!manager.changeFor(row)) unchanged.push(target(row));
      } catch (error) {
        rejected.push({ name, reason: message(error) });
      }
    }
  }
  if (rejected.length) return result;
  try {
    manager.save();
  } catch (error) {
    for (const change of manager.changes) {
      if (change.pending) rejected.push({ name: change.name, reason: message(error) });
    }
  }
  for (const change of manager.changes) {
    if (!change.pending) applied.push(target(change));
  }
  return result;
}

export function managerCommand(input: string, open: () => SkillManager) {
  if (["help", "-h", "--help"].includes(input.trim())) return { status: 0, output: help };
  try {
    const request = parse(input);
    const manager = open();
    const result = request.command === "list" ? list(manager, request) : update(manager, request);
    const status = !Array.isArray(result) && result.rejected.length ? 1 : 0;
    return { status, output: `${JSON.stringify(result)}\n` };
  } catch (error) {
    const status = error instanceof UsageError ? 2 : 1;
    return { status, output: `${JSON.stringify({ error: message(error) })}\n` };
  }
}

export function runManagerCommand(input: string, open: () => SkillManager) {
  const { status, output } = managerCommand(input, open);
  // Pi 的 print 模式将 console.log 和 process.stdout.write 重定向到 stderr。
  writeFileSync(1, output);
  if (status) process.exitCode = status;
}
