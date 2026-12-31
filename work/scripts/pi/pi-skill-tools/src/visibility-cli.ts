import { writeFileSync } from "node:fs";
import { delimiter } from "node:path";
import { fileURLToPath } from "node:url";
import type { visibilityApi, VisibilityFilter } from "./visibility-api.ts";

const bin = fileURLToPath(new URL("../bin", import.meta.url));

const help = `skill-visibility list [NAME...] [--visible|--hidden|--read-only] [--descriptions]
skill-visibility apply [--hide NAME...] [--restore NAME...]

Exact names only. JSON output. Global changes affect all projects.
apply saves immediately. Only prompt visibility changes, starting next turn.
Use /skill-manager in Pi for discovery preferences and retrieval grants.
`;

export function addVisibilityBin() {
  const path = process.env.PATH ?? "";
  if (path.split(delimiter).includes(bin)) return;
  process.env.PATH = path ? `${path}${delimiter}${bin}` : bin;
  return () => {
    const entries = process.env.PATH?.split(delimiter) ?? [];
    const index = entries.lastIndexOf(bin);
    if (index < 0) return;
    entries.splice(index, 1);
    process.env.PATH = entries.join(delimiter);
  };
}

export function visibilityCommand(input: string, api: ReturnType<typeof visibilityApi>) {
  const [command, ...args] = input.trim().split(/\s+/);
  if (command === "list") {
    const names: string[] = [];
    let section: VisibilityFilter | undefined;
    for (const arg of args) {
      if (arg === "--descriptions") continue;
      if (arg === "--visible" || arg === "--hidden" || arg === "--read-only") {
        if (section) throw new Error("Choose only one of --visible, --hidden or --read-only");
        section = arg.slice(2) as VisibilityFilter;
      } else if (arg.startsWith("-")) throw new Error(`Unknown list option: ${arg}`);
      else names.push(arg);
    }
    return api.list(names, args.includes("--descriptions"), section);
  }
  if (command !== "apply" || !args.length) {
    throw new Error("Expected list or apply with options. Run skill-visibility --help for usage.");
  }

  const hide: string[] = [];
  const restore: string[] = [];
  let group: string[] | undefined;
  for (const [index, arg] of args.entries()) {
    if (arg === "--hide" || arg === "--restore") {
      if (!args[index + 1] || args[index + 1].startsWith("-")) throw new Error(`Expected a skill name after ${arg}`);
      group = arg === "--hide" ? hide : restore;
    } else {
      if (!group || arg.startsWith("-")) throw new Error(`Unexpected apply argument: ${arg}`);
      group.push(arg);
    }
  }
  return api.apply(hide, restore);
}

export function runVisibilityCommand(input: string, createApi: () => ReturnType<typeof visibilityApi>) {
  // Pi 的 print 模式将扩展的 console.log 和 stdout.write 重定向到 stderr。
  if (input.trim() === "help" || input.split(/\s+/).some(arg => arg === "-h" || arg === "--help")) {
    writeFileSync(1, help);
    return;
  }
  let result;
  try {
    result = visibilityCommand(input, createApi());
    if (!Array.isArray(result) && result.rejected.length) process.exitCode = 1;
  } catch (error) {
    process.exitCode = 1;
    result = { error: String(error) };
  }
  writeFileSync(1, `${JSON.stringify(result)}\n`);
}
