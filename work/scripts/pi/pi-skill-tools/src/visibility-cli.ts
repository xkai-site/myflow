import { writeFileSync } from "node:fs";
import { delimiter } from "node:path";
import { fileURLToPath } from "node:url";
import type { visibilityApi } from "./visibility-api.ts";

const bin = fileURLToPath(new URL("../bin", import.meta.url));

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
    const names = args.filter(arg => arg !== "--descriptions");
    const unknown = names.find(name => name.startsWith("-"));
    if (unknown) throw new Error(`Unknown list option: ${unknown}`);
    return api.list(names, args.includes("--descriptions"));
  }
  if (command !== "apply" || !args.length) {
    throw new Error("Usage: skill-visibility list [names...] [--descriptions] | apply [--hide names...] [--restore names...]");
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
  let result;
  try {
    result = visibilityCommand(input, createApi());
    if (!Array.isArray(result) && result.rejected.length) process.exitCode = 1;
  } catch (error) {
    process.exitCode = 1;
    result = { error: String(error) };
  }
  // Pi 的 print 模式将扩展的 console.log 和 stdout.write 重定向到 stderr。
  writeFileSync(1, `${JSON.stringify(result)}\n`);
}
