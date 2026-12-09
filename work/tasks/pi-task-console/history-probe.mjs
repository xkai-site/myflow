// Use the same warm, text-only history fixture for both plugin revisions.
import assert from "node:assert/strict";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const plugin = resolve(process.argv[2]);
const sdk = resolve(process.env.PI_SDK);
const require = createRequire(import.meta.url);
const { siblingEntry } = await import(join(plugin, "test/sdk.ts"));
const { createJiti } = createRequire(sdk)("jiti");
const jiti = createJiti(import.meta.url, { fsCache: false, alias: {
  "@earendil-works/pi-tui": siblingEntry(sdk, "@earendil-works/pi-tui"),
} });
const sharp = createRequire(join(plugin, "package.json"))("sharp");
const source = Buffer.alloc(2048 ** 2);
let seed = 123456789;
for (let i = 0; i < source.length; i += 1) {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  source[i] = seed;
}
const image = await sharp(source, { raw: { width: 2048, height: 2048, channels: 1 } }).toColourspace("b-w").png().toBuffer();
const project = await mkdtemp(join(tmpdir(), "myflow-image-history-"));
const output = join(project, ".pi", "generated-images");
const fs = require("node:fs");
const { openSync, readSync, closeSync } = fs;
const reads = new Set();
let bodyBytes = 0;
fs.openSync = (filename, ...args) => {
  const fd = openSync(filename, ...args);
  if (typeof filename === "string" && filename.startsWith(`${output}/`)) reads.add(fd);
  return fd;
};
fs.readSync = (fd, ...args) => {
  const bytes = readSync(fd, ...args);
  if (reads.has(fd)) bodyBytes += bytes;
  return bytes;
};
fs.closeSync = fd => { reads.delete(fd); return closeSync(fd); };
syncBuiltinESMExports();
try {
  const { createResultView } = await jiti.import(join(plugin, "src/result-view.ts"));
  const { setCapabilities } = await jiti.import("@earendil-works/pi-tui");
  setCapabilities({ images: null, trueColor: false, hyperlinks: false });
  await mkdir(output, { recursive: true });
  const entries = await Promise.all(Array.from({ length: 20 }, async (_, index) => {
    const path = join(output, `${index}.png`);
    await writeFile(path, image);
    return { path, provider: "fixture", model: "fixture", prompt: "fixture", mimeType: "image/png", bytes: image.length, createdAt: 1 };
  }));
  const theme = { fg: (_color, text) => text, underline: text => text };
  createResultView(entries[0], theme).render(80);
  bodyBytes = 0;
  const start = performance.now();
  const results = entries.map(entry => createResultView(entry, theme).render(80).join("\n"));
  const elapsedMs = performance.now() - start;
  assert.ok(results.every((result, index) => result.includes(`${index}.png`)));
  console.log(JSON.stringify({ images: entries.length, fixtureBytes: image.length, bodyBytes, elapsedMs,
    linked: results.filter(result => result.includes("file://")).length, maxRssKiB: process.resourceUsage().maxRSS }));
} finally {
  Object.assign(fs, { openSync, readSync, closeSync });
  syncBuiltinESMExports();
  await rm(project, { recursive: true, force: true });
}
