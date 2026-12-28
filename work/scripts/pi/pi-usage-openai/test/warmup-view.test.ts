import assert from "node:assert/strict";
import test from "node:test";
import { localZone } from "../src/schedule.ts";
import { AUTO_RELOAD_CONFIRMED, type Execution } from "../src/state.ts";
import { consentMenu, historyMenu, homeMenu, recordMenu, type Line, type WarmupState } from "../src/warmup-view.ts";

const version = "0.3.0";
const now = Date.now();
const initial: WarmupState = {
  config: { protocol: 1, enabled: false, permission: "observe", revision: "fixture",
    schedule: { mode: "daily", start: "05:00", end: "00:00", zone: localZone() }, notBefore: 0 },
  status: undefined, launch: undefined, running: false, starting: false, stale: false,
  historyError: undefined, historyWarning: undefined, latest: undefined, observedAt: undefined,
};
const active: WarmupState = {
  ...initial, config: { ...initial.config, enabled: true, permission: AUTO_RELOAD_CONFIRMED }, running: true,
  status: { id: "fixture", version, pid: 1, updatedAt: now, phase: "waiting", next: now + 60_000 },
};
const text = (lines: Line[]) => lines.map((line) => typeof line === "string" ? line : line.text).join("\n");

test("home shows only the daily warmup plan and its actions", () => {
  const home = homeMenu(initial, version);
  assert.equal(text(home.lines), "已关闭\n预热计划：每天 05:00");
  assert.deepEqual(home.items.map((item) => item.value), ["enable", "time", "history"]);
  const running = homeMenu(active, version);
  assert.equal(text(running.lines), "自动预热已开启 · 每天 05:00\nCodex 还有 Credits 时，会跳过预热。");
  assert.deepEqual(running.items.map((item) => item.value), ["time", "history", "stop"]);
});

test("legacy background checks can only be closed, never re-enabled or upgraded implicitly", () => {
  const legacy = { ...active, config: { ...active.config, permission: "observe" as const } };
  for (const running of [true, false]) {
    const home = homeMenu({ ...legacy, running }, version);
    assert.match(text(home.lines), /^自动预热未开启/);
    assert.deepEqual(home.items, [{ value: "stop", label: "关闭旧版后台检查" }]);
  }
});

test("home waits for shutdown without showing a transient menu", () => {
  const stopping = { ...active, config: initial.config };
  const home = homeMenu(stopping, version);
  assert.equal(text(home.lines), "正在关闭…");
  assert.deepEqual(home.items, []);
  assert.equal(home.cancel, "退出");
  assert.deepEqual(homeMenu(stopping, version, false).items.map((item) => item.value), ["refresh"]);
  assert.deepEqual(homeMenu({ ...stopping, running: false }, version).items.map((item) => item.value),
    ["enable", "time", "history"]);
});

test("home explains unusual states without implying the worker is ready", () => {
  const cases: [Partial<WarmupState>, RegExp][] = [
    [{ running: false, status: { ...active.status!, phase: "paused", reason: "当前 Pi 账号已变更，请重新确认授权" } }, /已暂停[\s\S]*请重新确认授权/],
    [{ running: false }, /未运行/],
    [{ stale: true }, /暂时无法确认/],
    [{ status: { ...active.status!, version: "0.2.0" } }, /旧版仍在运行/],
    [{ config: { ...active.config, schedule: { ...active.config.schedule, zone: "fixture-zone" } } }, /系统时区已变更/],
  ];
  for (const [patch, expected] of cases) {
    const state = { ...active, ...patch };
    assert.match(text(homeMenu(state, version).lines), expected);
  }
});

test("permission defaults to cancel and discloses the cost risk before approval", () => {
  const consent = consentMenu();
  assert.deepEqual(consent.items.map(({ value }) => value), ["back", "approve"]);
  assert.equal(consent.items[1].label, "我已了解费用风险，继续开启");
  const disclosure = text(consent.lines);
  assert.match(disclosure, /退出 Pi 后仍会运行/);
  assert.match(disclosure, /每日计划.*最多尝试一次预热请求/);
  assert.match(disclosure, /费用风险/);
  assert.match(disclosure, /无法检测或关闭 Codex 自动充值/);
  assert.match(disclosure, /可能触发充值.*额外费用/);
  assert.match(disclosure, /建议关闭 Codex 自动充值，Credits 余额非零时会跳过预热/);
});

test("history reduces each check to an outcome and keeps request metadata inside its detail page", () => {
  const unresolved: Execution = { day: "2026-12-04", key: "today", account: "fixture", submittedAt: now };
  const rejected: Execution = {
    ...unresolved, result: { at: now, outcome: "failed", reason: "服务端拒绝模型请求（HTTP 429）",
      model: "fixture-model", httpStatus: 429, durationMs: 0, tokens: { input: 16, output: 0 } },
  };
  assert.match(text(historyMenu([]).lines), /还没有计划检查记录/);
  const history = historyMenu([unresolved, rejected]);
  assert.match(history.items[0].label, /请求待核查/);
  assert.match(recordMenu(unresolved).title, /请求可能已发送，结果待核查/);
  assert.match(history.items[1].label, /请求失败/);
  assert.doesNotMatch(history.items[1].label, /429|fixture-model/);
  const details = recordMenu(rejected);
  assert.match(text(details.lines), /fixture-model · 0 ms · HTTP 429/);
  assert.match(text(details.lines), /输入 16 · 输出 0/);
});
