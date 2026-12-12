// 对照列表查询与正式单查。传入实验副本路径可复测早期原型；--live 用回环服务模拟执行端。
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { videoTaskSnapshot, videoTaskStatus } from "../../scripts/pi/pi-video-generation/src/background/client.ts";
import { backgroundDir, publishEndpoint, TaskStore } from "../../scripts/pi/pi-video-generation/src/background/state.ts";
import { newTaskId, PROTOCOL } from "../../scripts/pi/pi-video-generation/src/background/protocol.ts";
import { imageTasks, imageStatus } from "../../scripts/pi/pi-image-generation/src/background/client.ts";
import { stateDir } from "../../scripts/pi/pi-image-generation/src/background/state.ts";

const experiment = process.argv.slice(2).find(arg => arg !== "--live");
const localStatus = experiment
  ? (await import(pathToFileURL(resolve(experiment, "src/background/client.ts")))).localStatus
  : videoTaskStatus;
const profile = await mkdtemp(join(await realpath(tmpdir()), "pi-status-"));
const cwd = join(profile, "project");
const other = join(profile, "other");
const store = new TaskStore(backgroundDir(profile));
const images = stateDir(profile);
const id = newTaskId();
const now = Date.now();
const live = process.argv.includes("--live");
const instance = "01234567-89ab-cdef-0123-456789abcdef";
const phase = live ? "running" : "failed";
const server = createServer((req, res) => {
  assert.equal(req.url, "/ready");
  res.end(JSON.stringify({ instance, protocol: PROTOCOL }));
});

async function measure(cases) {
  const samples = Object.fromEntries(Object.keys(cases).map(key => [key, []]));
  for (let i = 0; i < 22; i++) {
    const order = Object.entries(cases);
    if (i % 2) order.reverse();
    for (const [key, query] of order) {
      const start = performance.now();
      const result = await query();
      const elapsed = performance.now() - start;
      assert.equal(result.id, id);
      assert.equal(result.phase, key.startsWith("image") ? "failed" : phase);
      if (i >= 2) samples[key].push(elapsed);
    }
  }
  for (const times of Object.values(samples)) times.sort((a, b) => a - b);
  return Object.fromEntries(Object.entries(samples).map(([key, times]) => [key, {
    medianMs: (times[9] + times[10]) / 2, p95Ms: times[18],
  }]));
}

try {
  await mkdir(cwd);
  await mkdir(other);
  await mkdir(images, { mode: 0o700 });
  await store.initialize();
  if (live) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    await publishEndpoint(backgroundDir(profile), { instance, protocol: PROTOCOL, port: server.address().port, token: "a".repeat(64) });
  }
  let count = 0;
  for (const size of [1, 32, 128, 512]) {
    for (; count < size; count++) {
      const common = { id: count ? newTaskId() : id, cwd: count % 2 ? other : cwd, phase: "failed",
        intent: "a".repeat(64), createdAt: now - count, detail: "fixture" };
      const video = { ...common, instance, updatedAt: now, task: "t2v", parameters: {}, providerId: "test", modelId: "fixture",
        ...(count === 0 && live ? { phase, remoteId: "fixture-remote" } : {}) };
      const image = { ...common, provider: "test", model: "fixture" };
      await writeFile(join(store.dir, `${common.id}.json`), JSON.stringify(video), { mode: 0o600 });
      await writeFile(join(images, `${common.id}.json`), JSON.stringify(image), { mode: 0o600 });
    }
    const current = async () => (await videoTaskSnapshot(profile, cwd)).tasks.find(r => r.id === id || r.remoteId === id);
    const candidate = () => localStatus(profile, cwd, id);
    assert.deepEqual(await candidate(), await current());
    assert.equal(await localStatus(profile, other, id), undefined);
    const results = await measure({ current, candidate, imageList: async () => (await imageTasks(profile, cwd))[0],
      imageOne: () => imageStatus(profile, cwd, id) });
    console.log(JSON.stringify({ live, size, ...results, ratio: results.current.medianMs / results.candidate.medianMs }));
  }
} finally {
  if (server.listening) server.close();
  await rm(profile, { recursive: true, force: true });
}
