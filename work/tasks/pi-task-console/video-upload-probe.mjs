// Same input and consumer for both checkouts; no provider calls or JSON materialization in the sink.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const plugin = path.resolve(process.argv[2]);
const { loadInputImages } = await import(pathToFileURL(path.join(plugin, "src/video-files.ts")));
const { submitVideoTask } = await import(pathToFileURL(path.join(plugin, "src/adapters.ts")));
const { readTemplateConfig } = await import(pathToFileURL(path.join(plugin, "src/config.ts")));
const config = await readTemplateConfig(path.join(plugin, "model.json"));
const model = config.models.find(item => item.task === "r2v");
const provider = { ...config.providers[0], apiKey: "fixture", baseUrl: "https://video.example.test" };
const root = await mkdtemp(path.join(tmpdir(), "myflow-video-upload-"));
try {
  const png = Buffer.alloc(4 * 1024 * 1024);
  png.writeUInt32BE(0x89504e47);
  png.write("IHDR", 12);
  png.writeUInt32BE(2048, 16);
  png.writeUInt32BE(2048, 20);
  const paths = Array.from({ length: 9 }, (_, index) => path.join(root, `${index}.png`));
  await Promise.all(paths.map(file => writeFile(file, png)));
  const start = performance.now();
  const images = await loadInputImages(root, paths, model);
  const ready = performance.now();
  let uploaded = 0;
  await submitVideoTask({ provider, model, prompt: "fixture", images, parameters: {} }, { fetch: async (url, init) => {
    assert.equal(new URL(url).hostname, "video.example.test");
    if (typeof init.body === "string") uploaded = Buffer.from(init.body).byteLength;
    else for await (const chunk of init.body) uploaded += chunk.byteLength;
    const declared = new Headers(init.headers).get("content-length");
    if (declared) assert.equal(uploaded, Number(declared));
    await sleep(10);
    return Response.json({ output: { task_id: "fixture", task_status: "PENDING" } });
  } });
  console.log(JSON.stringify({ readMs: ready - start, submitMs: performance.now() - ready, uploaded, rssKiB: process.resourceUsage().maxRSS }));
} finally {
  await rm(root, { recursive: true, force: true });
}
