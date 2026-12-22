import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const BLOCK_MS = Number(process.env.PROBE_BLOCK_MS ?? 2000);

// The same dispatch timer used for notifications must detect this deliberate delay.
export default function blockingExtension(pi: ExtensionAPI) {
  pi.on("agent_settled", async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, Number.isFinite(BLOCK_MS) && BLOCK_MS > 0 ? BLOCK_MS : 2000);
    });
  });
}
