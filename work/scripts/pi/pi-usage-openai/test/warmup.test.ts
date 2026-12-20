import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseCodexUsage } from "../extensions/codex-usage.ts";
import { AccountChanged, checkWindow } from "../src/policy.ts";
import { postOnce } from "../src/requester.ts";
import { firstCheck, localZone, plan, type Opportunity } from "../src/schedule.ts";
import { AUTO_RELOAD_CONFIRMED, configPoller, load, PROTOCOL, readConfig, save, trackHistory, type Config, type History } from "../src/state.ts";
import { classify, FIVE_HOURS, subscriptionAllows, type Observation } from "../src/windows.ts";

const ACCOUNT = "a".repeat(64);
const START = Date.UTC(2026, 6, 10, 5);
type Commit = (credentialsCurrent: () => boolean) => boolean;
const unchangedCredentials = () => true;
const quota = (resetAt: number, used = 0, week = 25) => ({
  allowed: true, limit_reached: false,
  primary_window: { limit_window_seconds: 18_000, reset_at: resetAt / 1000, used_percent: used },
  secondary_window: { limit_window_seconds: 604_800, used_percent: week, reset_at: (START + 500_000_000) / 1000 },
});
function observe(at: number, rate_limit: unknown, account = ACCOUNT, elapsed = 100): Observation {
  const { planType, subscription } = parseCodexUsage({ plan_type: "plus", rate_limit,
    credits: { has_credits: false, unlimited: false, balance: "0.00" } });
  return { account, at, receivedAt: at + elapsed, monotonic: at - START, elapsed, planType, quota: subscription };
}
function series(kind: "drifting" | "fixed", start = START) {
  return [0, 10_000, 20_000].map((offset) => observe(start + offset, quota(start + FIVE_HOURS + (kind === "drifting" ? offset : 0))));
}

test("fixed and moving absolute reset times are distinct even at 0%", () => {
  assert.equal(classify(series("fixed")).state, "ANCHORED");
  const drifting = series("drifting");
  assert.equal(classify(drifting).state, "UNANCHORED");
  assert.equal(classify(drifting.slice(0, 2)).state, "UNKNOWN");
  const bad = observe(START + 20_000, quota(START + FIVE_HOURS + 20_000, 1));
  assert.equal(classify([...drifting.slice(0, 2), bad]).state, "UNKNOWN");
});

test("accepts the real trial's fixed boundary despite two slow reads, without removing clock checks", () => {
  // Captured from three real GETs; shift absolute timestamps and drop identity/usage details.
  const reset = START + 75_000;
  const fixed = [[951, 4715, 71], [10_022, 7745, 58], [20_033, 811, 55]].map(([at, elapsed, after]) => {
    const fields = quota(reset, 42);
    return observe(START + at, { ...fields, primary_window: { ...fields.primary_window, reset_after_seconds: after } }, ACCOUNT, elapsed);
  });
  const result = classify(fixed);
  assert.equal(result.state, "ANCHORED");
  assert.equal(result.state === "ANCHORED" && result.evidence.resetAt, reset);
  assert.equal(classify([fixed[0], { ...fixed[1], receivedAt: fixed[1].receivedAt + 2000 }, fixed[2]]).state, "UNKNOWN");
  assert.equal(classify([fixed[0], { ...fixed[1], receivedAt: fixed[2].at + 1, elapsed: fixed[2].at + 1 - fixed[1].at }, fixed[2]]).state, "UNKNOWN");
});

test("slow reads require a compatible server countdown to conclude drift", () => {
  const samples = (relative: boolean, invalid = false) => [[0, 4715, 4], [10_000, 7745, 17], [20_000, 960, 21]].map(([offset, elapsed, generated]) => {
    const fields = quota(START + generated * 1000 + FIVE_HOURS);
    const week = fields.secondary_window;
    return observe(START + offset, { ...fields,
      primary_window: { ...fields.primary_window, ...(relative ? { reset_after_seconds: invalid && offset === 10_000 ? 17_990 : 18_000 } : {}) },
      secondary_window: { ...week, reset_after_seconds: (week.reset_at * 1000 - START) / 1000 - generated },
    }, ACCOUNT, elapsed);
  });
  assert.equal(classify(samples(true)).state, "UNANCHORED");
  assert.ok(samples(true).every(subscriptionAllows));
  assert.equal(classify(samples(false)).state, "UNKNOWN");
  assert.equal(classify(samples(true, true)).state, "UNKNOWN");
});

test("ignores feature buckets and aliases; distinguishes absent, ambiguous and unknown windows", () => {
  const weekday = quota(START).secondary_window;
  const feature = { name: "Review", rate_limit: quota(START) };
  const data = parseCodexUsage({ rate_limit: { primary_window: null, secondary_window: weekday }, additional_rate_limits: [feature] });
  assert.deepEqual(data.windows.map((entry) => entry.label), ["7 天窗口", "Review · 主要窗口", "Review · 次要窗口"]);
  assert.equal(classify([{ ...series("fixed")[0], quota: data.subscription }]).state, "ABSENT");
  const primary = quota(START).primary_window;
  const duplicate = { primary_window: primary, secondary_window: primary };
  assert.equal(observe(START, duplicate).quota?.fiveHour, "incomplete");
  assert.equal(observe(START, { primary_window: null }).quota?.fiveHour, "incomplete");
  assert.equal(parseCodexUsage({ rate_limits: quota(START), five_hour: primary }).subscription, undefined);
});

test("limits dominate contradictory flags; unknown or nearly exhausted weekly quota blocks", () => {
  for (const flags of [{ allowed: false }, { limit_reached: true }]) {
    const blocked = observe(START, { ...quota(START + FIVE_HOURS), ...flags });
    assert.equal(classify([blocked]).state, "EXHAUSTED");
    assert.equal(subscriptionAllows(blocked), false);
  }
  assert.equal(classify([observe(START, quota(START + FIVE_HOURS, 100))]).state, "EXHAUSTED");
  assert.equal(subscriptionAllows(observe(START, quota(START + FIVE_HOURS, 0, 99))), false);
  assert.equal(subscriptionAllows(observe(START, quota(START + FIVE_HOURS, 0, 98.9))), true);
  assert.equal(subscriptionAllows(observe(START, { ...quota(START + FIVE_HOURS), secondary_window: null })), false);
  assert.equal(subscriptionAllows(observe(START, { ...quota(START + FIVE_HOURS), limit_reached: undefined })), false);
});

test("never infers drift across a boundary, an account/slot change, inconsistent clocks or relative-only data", () => {
  const drifting = series("drifting");
  const last = drifting[2];
  const fields = quota(last.at + FIVE_HOURS);
  const conflict = (overrides: Record<string, unknown>) => observe(last.at, { ...fields, primary_window: { ...fields.primary_window, ...overrides } });
  for (const other of [
    { ...last, account: "b" }, { ...last, monotonic: last.monotonic + 8000 }, { ...last, elapsed: 9000 },
    observe(last.at, { ...fields, primary_window: fields.secondary_window, secondary_window: fields.primary_window }),
    conflict({ used_percent: undefined }), conflict({ percent_left: 80 }), conflict({ reset_after_seconds: 10 }),
    conflict({ reset_at: undefined, reset_after_seconds: 18_000 }),
  ]) assert.equal(classify([...drifting.slice(0, 2), other]).state, "UNKNOWN");
  assert.equal(classify([observe(START, quota(START + 5000)), ...drifting.slice(1)]).state, "UNKNOWN");
});

function simulation(samples = series("drifting"), start = START) {
  const config: Config = { protocol: PROTOCOL, enabled: true, permission: AUTO_RELOAD_CONFIRMED, revision: "r1", account: ACCOUNT,
    schedule: { mode: "daily", start: "05:00", end: "00:00", zone: localZone() }, notBefore: start };
  let time = start;
  const mocked = {
    config, opportunity: { day: "2026-07-10", key: "2026-07-10", from: start, until: start + 600_000 } as Opportunity | undefined,
    now: () => time, wait: async (ms: number) => { time += ms; },
    calls: 0, submitted: false,
    history: { executions: [], anchor: { account: ACCOUNT, evidence: {
      id: "rate_limit.primary_window", observedAt: START - 120_000, resetAt: START - 60_000, precisionMs: 1000, used: 40,
    } } } as History,
    authorized: () => true,
    sample: async () => {
      const observation = samples.shift() ?? observe(time, quota(start + 20_000 + FIVE_HOURS));
      time = observation.receivedAt;
      return observation;
    },
    save(next: History) { mocked.history = structuredClone(next); },
    async request(commit: Commit) {
      mocked.calls++;
      mocked.submitted = commit(unchangedCredentials);
      // See the saved intent at the moment the transport is called.
      if (mocked.submitted) assert.equal(mocked.history.executions.at(-1)?.submittedAt, time);
      return { model: "gpt-6-luna", stop: "stop" };
    },
  };
  return mocked;
}

test("one request, fixed 0% confirms a window without claiming causation; no repeat that day", async () => {
  const p = simulation();
  await checkWindow(p);
  assert.equal(p.calls, 1);
  assert.equal(p.submitted, true);
  assert.equal(p.history.latest?.outcome, "confirmed");
  assert.match(p.history.latest!.reason, /其他客户端/);
  assert.equal(p.history.anchor?.evidence.used, 0);
  await checkWindow(p);
  assert.equal(p.calls, 1);
});

test("display label cleanup cannot turn an unknown plan into Plus authorization", async () => {
  const { planType } = parseCodexUsage({ plan_type: "plus\x1b" });
  const p = simulation(series("drifting").map(sample => ({ ...sample, planType })));
  await checkWindow(p);
  assert.equal(p.calls, 0);
  assert.match(p.history.latest!.reason, /未确认 Plus/);
});

test("daily opportunity waits for the old boundary, then sends at most once using fresh samples", async () => {
  const start = new Date(2026, 6, 10, 5).getTime();
  const boundary = start + 3 * 60_000;
  const safeAt = start + 4 * 60_000;
  const early = simulation(series("drifting", start), start);
  early.history.anchor!.evidence.resetAt = boundary;
  const { schedule, notBefore } = early.config;

  const planned = plan(schedule, start, notBefore, boundary);
  early.opportunity = planned.opportunity;
  await checkWindow(early); // An independent read-only observation can still run while waiting.
  assert.equal(early.calls, 0);
  assert.deepEqual(early.history.executions, []);
  assert.equal(planned.next, safeAt);
  assert.equal(plan(schedule, safeAt - 1, notBefore, boundary).opportunity, undefined);

  const ready = simulation(series("drifting", safeAt), safeAt);
  ready.config.notBefore = notBefore;
  ready.history = early.history;
  ready.opportunity = plan(schedule, safeAt, notBefore, boundary).opportunity;
  assert.deepEqual(ready.opportunity, { day: "2026-07-10", key: "2026-07-10", from: safeAt, until: start + 600_000 });
  await checkWindow(ready);
  assert.equal(ready.calls, 1);
  assert.equal(ready.history.latest?.outcome, "confirmed");
  assert.ok(ready.history.executions[0]?.submittedAt);
  await checkWindow(ready);
  assert.equal(ready.calls, 1);
});

test("the first sample still needs to follow the matching old boundary even when the plan is due", async () => {
  const p = simulation();
  p.history.anchor!.evidence.resetAt = START - 59_000;
  await checkWindow(p);
  assert.equal(p.calls, 0);
  assert.match(p.history.latest!.reason, /缓冲期/);
});

test("blocked paths cannot submit: active, unknown, guard, history, paid balance, account and local stop", async () => {
  for (const [p, outcome] of [
    [simulation(series("fixed")), "active"], [simulation(series("drifting").map((s) => ({ ...s, quota: undefined }))), "skipped"],
    [simulation(series("drifting").map((s) => observe(s.at, quota(s.at + FIVE_HOURS, 0, 99)))), "skipped"],
    [Object.assign(simulation(), { history: { executions: [] } }), "skipped"],
    [Object.assign(simulation(), { authorized: () => false }), "skipped"],
  ] as const) {
    await checkWindow(p);
    assert.equal(p.calls, 0);
    assert.equal(p.history.latest?.outcome, outcome);
  }
  const readOnly = simulation();
  readOnly.config.permission = "observe";
  await checkWindow(readOnly);
  assert.equal(readOnly.calls, 0);
  assert.match(readOnly.history.latest!.reason, /仅允许只读/);
  const account = simulation(series("drifting").map((s) => ({ ...s, account: "b" })));
  await assert.rejects(checkWindow(account), AccountChanged);
  assert.equal(account.calls, 0);
  const stopAtSend = Object.assign(simulation(), { async request(commit: Commit) {
    stopAtSend.authorized = () => false;
    assert.equal(commit(unchangedCredentials), false);
    return { blocked: true };
  } });
  await checkWindow(stopAtSend);
  assert.equal(stopAtSend.history.executions[0]?.submittedAt, undefined);
});

test("every sample must confirm zero Credits, Plus, and the validated five-hour slot", async () => {
  const drifting = series("drifting");
  for (const [samples, reason] of [
    [drifting.map((s, i) => i === 1 ? { ...s, quota: { ...s.quota!, creditsZero: false } } : s), /Credits/],
    [drifting.map((s, i) => i === 2 ? { ...s, planType: "business" } : s), /Plus/],
    [drifting.map((s) => {
      const fields = quota(s.at + FIVE_HOURS);
      return observe(s.at, { ...fields, primary_window: fields.secondary_window, secondary_window: fields.primary_window });
    }), /主五小时额度槽位/],
  ] as const) {
    const p = simulation(samples);
    await checkWindow(p);
    assert.equal(p.calls, 0);
    assert.match(p.history.latest!.reason, reason);
  }
});

test("does not commit when the weekly window expires or the quota samples go stale during model setup", async () => {
  for (const [delay, weekReset] of [[1000, START + 21_000], [16_000, START + 100_000]]) {
    const samples = series("drifting").map((s) => {
      const fields = quota(s.at + FIVE_HOURS);
      return observe(s.at, { ...fields, secondary_window: { ...fields.secondary_window, reset_at: weekReset / 1000 } });
    });
    const p = simulation(samples);
    p.request = async (commit) => {
      p.calls++;
      await p.wait(delay);
      assert.equal(commit(unchangedCredentials), false);
      return { model: "gpt-6-luna", stop: "aborted" };
    };
    await checkWindow(p);
    assert.equal(p.calls, 1);
    assert.equal(p.history.executions[0]?.submittedAt, undefined);
  }
});

test("durable intent does not authorize a send after synchronous write crosses a guard", async () => {
  for (const guard of ["schedule", "freshness", "weekly quota", "authorization"]) {
    const samples = series("drifting").map(sample => {
      const fields = quota(sample.at + FIVE_HOURS);
      return observe(sample.at, { ...fields,
        secondary_window: { ...fields.secondary_window, reset_at: (START + (guard === "weekly quota" ? 21_000 : 180_000)) / 1000 } });
    });
    const p = simulation(samples);
    if (guard === "schedule") p.opportunity!.until = START + 22_000;
    const save = p.save;
    p.save = (value) => {
      save(value);
      if (!value.executions.some(item => item.submittedAt !== undefined && !item.result)) return;
      if (guard === "authorization") p.authorized = () => false;
      else void p.wait(guard === "freshness" ? 16_000 : 3_000);
    };
    await checkWindow(p);
    assert.equal(p.calls, 1, guard);
    assert.equal(p.submitted, false, guard);
    assert.ok(p.history.executions[0]?.submittedAt, guard);
    assert.match(p.history.latest!.reason, /发送前.*未发送/, guard);
    assert.equal(p.history.latest?.outcome, "skipped", guard);
  }
});

test("closing after commit does not undo the request; still verifies and records the real window", async () => {
  const p = simulation();
  p.request = async (commit) => {
    p.calls++;
    p.submitted = commit(unchangedCredentials);
    assert.ok(p.submitted);
    assert.equal(commit(unchangedCredentials), false);
    p.authorized = () => false;
    return { model: "gpt-6-luna", stop: "stop" };
  };
  await checkWindow(p);
  assert.equal(p.calls, 1);
  assert.ok(p.history.executions[0]?.submittedAt);
  assert.equal(p.history.latest?.outcome, "confirmed");
});

test("idle config polling reuses an unchanged snapshot and follows atomic replacement or removal", () => {
  const dir = mkdtempSync(join(tmpdir(), "warmup-config-probe-"));
  try {
    const poll = configPoller(dir);
    assert.equal(poll().enabled, false);
    const initial = { ...readConfig(dir), enabled: true, account: ACCOUNT, revision: "r1" };
    save(dir, "config", initial);
    const observed = poll();
    assert.equal(observed.revision, "r1");
    assert.equal(poll(), observed);
    save(dir, "config", { ...initial, revision: "r2" });
    assert.equal(poll().revision, "r2");
    rmSync(join(dir, "config.json"));
    assert.equal(poll().enabled, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a fresh history can be written, but a running journal will not recreate a removed history", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-warmup-history-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const file = join(root, "history.json");
  const journal = trackHistory(root);
  assert.deepEqual(journal.value, { executions: [] });
  assert.equal(load(root, "history"), undefined);
  const value: History = { executions: [], latest: { at: START, outcome: "skipped", reason: "fixture" } };
  journal.save(value);
  assert.deepEqual(load(root, "history"), value);
  rmSync(file);
  assert.throws(() => journal.save({ executions: [] }), /history\.json/);
  assert.equal(existsSync(file), false);
  mkdirSync(file);
  assert.throws(() => trackHistory(root), /history\.json/);
});

test("persisting intent is mandatory and a restarted process only verifies its pending receipt", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-warmup-receipt-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const broken = Object.assign(simulation(), {
    save(next: History) {
      if (next.executions.some((e) => e.submittedAt)) throw new Error("disk unavailable");
      broken.history = next;
    },
  });
  await assert.rejects(checkWindow(broken), /disk unavailable/);
  assert.equal(broken.submitted, false);

  const crash = simulation();
  crash.save = (history) => {
    if (history.executions.some((execution) => execution.result)) throw new Error("interrupted after submit");
    save(root, "history", history);
    crash.history = history;
  };
  await assert.rejects(checkWindow(crash), /interrupted after submit/);
  const restored = simulation(series("fixed", START + 20_000));
  restored.history = load(root, "history")!;
  assert.equal(restored.history.executions[0]?.result, undefined);
  await checkWindow(restored);
  assert.equal(restored.calls, 0);
  assert.equal(restored.history.latest?.outcome, "confirmed");
  writeFileSync(join(root, "history.json"), '{"executions":null}');
  assert.throws(() => load(root, "history"), /history\.json/);
});

test("an ambiguous model failure is not retried, 429 is a failure, and successful text alone proves nothing", async () => {
  for (const [response, outcome] of [
    [{ stop: "stop" }, "unconfirmed"], [{ stop: "aborted" }, "unconfirmed"], [{ stop: "error", httpStatus: 429 }, "failed"],
  ] as const) {
    const p = simulation([...series("drifting"), ...series("drifting", START + 20_000)]);
    Object.assign(p, { async request(commit: Commit) {
      p.calls++;
      assert.ok(commit(unchangedCredentials));
      return response;
    } });
    await checkWindow(p);
    assert.equal(p.history.latest?.outcome, outcome);
    await checkWindow(p);
    assert.equal(p.calls, 1);
  }
});

test("single-send HTTPS transport uses the configured proxy without retrying a failed CONNECT", async (t) => {
  const attempts: string[] = [];
  const proxy = createServer((socket) => socket.once("data", (buffer) => {
    attempts.push(buffer.toString().split("\r\n")[0]);
    socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
  }));
  await new Promise<void>((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => proxy.close());
  const addr = proxy.address();
  assert.ok(addr && typeof addr === "object");
  const url = `http://127.0.0.1:${addr.port}`;
  for (const [key, value] of Object.entries({ HTTPS_PROXY: url, https_proxy: url, NO_PROXY: "", no_proxy: "" })) {
    const original = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
  }
  await assert.rejects(postOnce("https://127.0.0.1:9/", { body: "{}", signal: AbortSignal.timeout(3000) }));
  assert.deepEqual(attempts, ["CONNECT 127.0.0.1:9 HTTP/1.1"]);
});

test("daily missed window and authorization floor; continuous uses trusted boundaries and overnight protection", () => {
  const at = (day: number, h: number, m = 0) => new Date(2026, 6, day, h, m).getTime();
  const daily = { mode: "daily", start: "05:00", end: "00:00", zone: localZone() } as const;
  assert.equal(firstCheck(daily, at(10, 5)), at(11, 5));
  assert.equal(plan(daily, at(10, 5, 9), 0).opportunity?.key, "2026-07-10");
  assert.equal(plan(daily, at(10, 5, 10), 0).opportunity, undefined);
  assert.equal(plan(daily, at(10, 11), 0).next, at(11, 5));
  for (const boundary of [at(10, 5, 9), at(10, 5, 10)]) {
    assert.deepEqual(plan(daily, at(10, 5), 0, boundary), { opportunity: undefined, next: at(11, 5) });
    assert.equal(plan(daily, boundary + 60_000, 0, boundary).opportunity, undefined);
  }
  assert.deepEqual(plan(daily, at(10, 5), 0, undefined, "other zone"), {});
  const continuous = { ...daily, mode: "continuous", start: "18:00", end: "02:00" } as const;
  assert.equal(plan(continuous, at(11, 0), 0).opportunity?.day, "2026-07-10");
  assert.equal(plan(continuous, at(11, 2), 0).opportunity, undefined);
  assert.equal(plan(continuous, at(10, 19), 0, at(10, 19)).opportunity, undefined);
  assert.equal(plan(continuous, at(10, 19, 1), 0, at(10, 19)).opportunity?.from, at(10, 19, 1));
  assert.equal(plan({ ...continuous, start: "05:00", end: "04:00" }, at(11, 0), 0).opportunity, undefined);
});

test("a deferred late plan does not cross local midnight or create a second opportunity", () => {
  const start = new Date(2026, 6, 10, 23, 55).getTime();
  const midnight = new Date(2026, 6, 11).getTime();
  const tomorrow = new Date(2026, 6, 11, 23, 55).getTime();
  const daily = { mode: "daily", start: "23:55", end: "00:00", zone: localZone() } as const;
  const boundary = midnight - 60_000;
  for (const now of [start, midnight - 1, midnight, midnight + 1]) {
    assert.deepEqual(plan(daily, now, 0, boundary), { opportunity: undefined, next: tomorrow });
  }
  assert.equal(plan(daily, tomorrow, 0, boundary).opportunity?.key, "2026-07-11");
});

test("missed DST wall times are skipped and repeated times run only in the first occurrence", () => {
  const before = process.env.TZ;
  try {
    process.env.TZ = "America/New_York";
    const daily = { mode: "daily", start: "02:30", end: "00:00", zone: localZone() } as const;
    assert.equal(firstCheck(daily, Date.parse("2026-03-08T05:00:00Z")), Date.parse("2026-03-09T06:30:00Z"));
    const fall = { ...daily, start: "01:30" };
    const boundary = Date.parse("2026-11-01T05:33:00Z");
    assert.equal(plan(fall, Date.parse("2026-11-01T05:34:00Z"), 0, boundary).opportunity?.key, "2026-11-01");
    assert.equal(plan(fall, Date.parse("2026-11-01T06:34:00Z"), 0, boundary).opportunity, undefined);
  } finally {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
});
