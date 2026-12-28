import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { backgroundState, startBackground, VERSION } from "../src/controller.ts";
import { AUTO_RELOAD_CONFIRMED, load, readConfig, save, trackHistory, tryLock, type History } from "../src/state.ts";
import { homeMenu } from "../src/warmup-view.ts";
import { duringHistoryRead } from "./fixtures.ts";

const account = "a".repeat(64);
const at = Date.now();
const record = (revision: number): History => ({
  executions: [],
  latest: { at: at + revision, outcome: revision === 0 ? "active" : "confirmed", reason: `history ${revision}` },
  observation: { account, samples: [{ at: at + revision }] },
});

function fixture(t: TestContext, running: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "pi-history-observer-"));
  const release = running ? tryLock(dir, "worker") : undefined;
  t.after(() => {
    release?.();
    rmSync(dir, { force: true, recursive: true });
  });
  if (running) {
    assert.ok(release);
    save(dir, "config", { ...readConfig(dir), account, enabled: true, permission: AUTO_RELOAD_CONFIRMED });
    save(dir, "launch", { id: "fixture", revision: "initial", at, version: VERSION });
    save(dir, "status", { id: "fixture", version: VERSION, pid: process.pid, updatedAt: at, phase: "waiting" });
  }
  const journal = trackHistory(dir);
  journal.save(record(0));
  return { dir, journal };
}

for (const replacements of [1, 2]) test(`status observes history replaced during ${replacements} snapshot read(s)`, (t) => {
  const { dir, journal } = fixture(t, true);
  let reads = 0;
  t.after(duringHistoryRead(t, dir, () => {
    if (++reads <= replacements) journal.save(record(reads));
  }));

  const state = backgroundState(dir);
  journal.assertCurrent();
  assert.equal(existsSync(join(dir, "history-blocked.json")), false);
  assert.equal(state.running, true);
  assert.equal(state.status?.phase, "waiting");
  assert.equal(state.historyError, undefined);
  assert.equal(reads, 2, "retry at most once");
  const menu = homeMenu(state, VERSION);
  const display = menu.lines.map((line) => typeof line === "string" ? line : line.text).join("\n");
  assert.match(display, /自动预热已开启/);
  assert.doesNotMatch(display, /损坏|已阻止|history-blocked/);
  if (replacements === 1) {
    assert.deepEqual(state.latest, record(1).latest);
    assert.equal(state.observedAt, at + 1);
    assert.match(display, /最近结果  窗口已启动/);
  } else {
    assert.equal(state.latest, undefined);
    assert.equal(state.observedAt, undefined);
    assert.match(display, /记录.*暂时无法读取/);
    assert.doesNotMatch(display, /最近结果/);
    assert.ok(menu.items.some(({ value }) => value === "stop"));
  }
});

test("starting a worker still rejects a history version change without saving authorization", async (t) => {
  const { dir, journal } = fixture(t, false);
  let reads = 0;
  t.after(duringHistoryRead(t, dir, () => {
    if (++reads === 1) journal.save(record(1));
  }));

  const config = readConfig(dir);
  await assert.rejects(startBackground({ dir, authPath: "unused", sdkEntry: "unused", sdkVersion: "0.0.0" },
    { account }, config.revision, {
      permission: AUTO_RELOAD_CONFIRMED,
      launchWorker() { assert.fail("must not launch with an unstable history"); },
    }), /history\.json/);
  assert.equal(reads, 1, "strict authorization does not retry");
  assert.deepEqual(readConfig(dir), config);
  assert.equal(load(dir, "launch"), undefined);
  journal.assertCurrent();
  assert.equal(existsSync(join(dir, "history-blocked.json")), false);
});

for (const kind of ["invalid JSON", "hard link", "directory", "isolation marker"]) test(`status rejects ${kind}`, (t) => {
  const { dir } = fixture(t, true);
  const history = join(dir, "history.json");
  const marker = join(dir, "history-blocked.json");
  if (kind === "invalid JSON") writeFileSync(history, '{"executions":null}');
  if (kind === "hard link") linkSync(history, join(dir, "linked-history"));
  if (kind === "directory") {
    rmSync(history);
    mkdirSync(history);
  }
  if (kind === "isolation marker") writeFileSync(marker, "");

  const state = backgroundState(dir);
  assert.match(state.historyError ?? "", /history\.json.*已损坏/);
  assert.equal(state.historyWarning, undefined);
  assert.equal(state.latest, undefined);
  assert.equal(existsSync(marker), kind === "isolation marker");
  assert.equal(state.historyError?.includes("已阻止预热"), kind === "isolation marker");
  assert.deepEqual(homeMenu(state, VERSION).items.map(({ value }) => value), ["stop"]);
});
