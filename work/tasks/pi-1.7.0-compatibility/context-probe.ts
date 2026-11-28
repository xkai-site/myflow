import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.registerCommand("compat-context", {
    description: "Record the real extension context measurement after a terminal command",
    handler: async (label, ctx) => {
      appendFileSync(process.env.COMPAT_CONTEXT_LOG!, `${JSON.stringify({ label, usage: ctx.getContextUsage() })}\n`);
    },
  });
}
