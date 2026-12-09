// Local fixture only. Network requests outside the injected provider are not allowed.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { defaultConfig } from "../../scripts/pi/pi-notification/src/config.ts";
import { createService } from "../../scripts/pi/pi-notification/src/service.ts";
import { pollVideoTask, submitVideoTask } from "../../scripts/pi/pi-video-generation/src/adapters.ts";
import { readTemplateConfig } from "../../scripts/pi/pi-video-generation/src/config.ts";
import { submitAndPersistVideoTask } from "../../scripts/pi/pi-video-generation/src/submission.ts";
import { upsertStoredTask } from "../../scripts/pi/pi-video-generation/src/task-store.ts";
import { downloadAndSaveVideo, loadInputImages } from "../../scripts/pi/pi-video-generation/src/video-files.ts";

const scenario = process.argv[2];
assert.ok(["single", "mixed"].includes(scenario));
const dir = await mkdtemp(join(tmpdir(), "myflow-console-baseline-"));
const delay = monitorEventLoopDelay({ resolution: 1 });
const video = Buffer.alloc(2 * 1024 * 1024);
video.writeUInt32BE(24);
video.write("ftypisom", 4);
const image = Buffer.alloc(4 * 1024 * 1024);
image.writeUInt32BE(0x89504e47);
image.write("IHDR", 12);
image.writeUInt32BE(2048, 16);
image.writeUInt32BE(2048, 20);
const paths = Array.from({ length: 9 }, (_, index) => join(dir, `${index}.png`));
const { providers, models } = await readTemplateConfig(fileURLToPath(new URL("../../scripts/pi/pi-video-generation/model.json", import.meta.url)));
const provider = { ...providers[0], baseUrl: "https://video.example.test", apiKey: "fixture", pollIntervalMs: 5 };
const model = models.find(item => item.task === (scenario === "single" ? "t2v" : "r2v"));
const counts = { post: 0, poll: 0, writes: 0, notifications: 0 };
const config = defaultConfig();
Object.assign(config, { enabled: true, minLevel: "info", coalesce: { windowMs: 0, cooldownMs: 0 }, providers: [{ id: "fixture", enabled: true, type: "debug" }] });
const service = createService({ config, now: Date.now, log: { log() {}, record() {} }, registry: {
  create: () => ({ id: "fixture", type: "debug", validate() {}, async dispose() {}, async send() { counts.notifications++; } }),
} });
try {
  if (scenario === "mixed") await Promise.all(paths.map(path => writeFile(path, image)));
  const fetch = async (input, options) => {
    const url = String(input);
    if (options?.method === "POST") {
      assert.match(url, /video-synthesis$/);
      assert.equal(JSON.parse(options.body).input.media?.length ?? 0, scenario === "single" ? 0 : 9);
      counts.post++;
      await sleep(10);
      return Response.json({ output: { task_id: "fixture", task_status: "PENDING" } });
    }
    if (url.endsWith("/result.mp4")) {
      await sleep(10);
      return new Response(video);
    }
    assert.match(url, /tasks\/fixture$/);
    const task_status = ++counts.poll < 5 ? "RUNNING" : "SUCCEEDED";
    await sleep(10);
    return Response.json({ output: { task_id: "fixture", task_status, video_url: "https://video.example.test/result.mp4" } });
  };
  delay.enable();
  await sleep(5);
  const started = performance.now();
  const images = scenario === "single" ? [] : await loadInputImages(dir, paths, model);
  const loaded = performance.now();
  const notificationTimes = [];
  const notifications = scenario === "mixed" ? (async () => {
    for (let index = 0; index < 12; index++) {
      await sleep(3);
      const start = performance.now();
      service.submit({ kind: "run_completed", level: "info", dedupeKey: `fixture-${index}`, channels: ["fixture"], meta: { sessionId: "fixture", runId: String(index) } });
      notificationTimes.push(performance.now() - start);
    }
  })() : Promise.resolve();
  const stored = await submitAndPersistVideoTask({ provider, model, prompt: "fixture", images, parameters: {} }, dir, {
    submit: (request, options) => submitVideoTask(request, { ...options, fetch }),
    persist: (cwd, task) => { counts.writes++; return upsertStoredTask(cwd, task); },
  });
  const submitted = performance.now();
  const completed = await pollVideoTask(provider, stored.taskId, { fetch, onStatus: async status => {
    if (status === "RUNNING") { counts.writes++; await upsertStoredTask(dir, { ...stored, status }); }
  } });
  const ready = performance.now();
  const saved = await downloadAndSaveVideo(completed.videoUrl, { cwd: dir, provider: provider.id, model: model.id, maxBytes: video.length, fetch });
  assert.equal(saved.bytes, video.length);
  await notifications;
  await service.flush(500);
  console.log(JSON.stringify({ scenario, readMs: loaded - started, submitMs: submitted - loaded, pollMs: ready - submitted,
    downloadMs: performance.now() - ready, totalMs: performance.now() - started, rssKiB: process.resourceUsage().maxRSS,
    eventLoopP99Ms: delay.percentile(99) / 1e6, notificationSubmitMaxMs: notificationTimes.length ? Math.max(...notificationTimes) : null, ...counts }));
} finally {
  delay.disable();
  await service.dispose();
  await rm(dir, { recursive: true, force: true });
}
