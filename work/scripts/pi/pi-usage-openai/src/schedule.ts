import { BOUNDARY_BUFFER, FIVE_HOURS } from "./windows.ts";

const GRACE = 10 * 60_000;
export const READ_INTERVAL = 60 * 60_000;
export const CONTINUOUS_AVAILABLE = false;

export interface Schedule {
  mode: "daily" | "continuous";
  start: string;
  end: string;
  zone: string;
}

export interface Opportunity {
  day: string;
  key: string;
  from: number;
  until: number;
}

export function localZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export function validTime(time: unknown): time is string {
  return typeof time === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time);
}

function localDay(now: number, offset: number): Date {
  const date = new Date(now);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset, 12);
}

function dayKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function atTime(date: Date, time: string): number | undefined {
  const [hour, minute] = time.split(":").map(Number);
  const candidate = new Date(date.getFullYear(), date.getMonth(), date.getDate(), hour, minute);
  // 跳过夏令时跳跃中不存在的时间；重复时间只取 Date 选出的第一次。
  if (candidate.getHours() === hour && candidate.getMinutes() === minute) return candidate.getTime();
  return undefined;
}

export function plan(schedule: Schedule, now: number, notBefore: number, boundary?: number, zone = localZone()): {
  opportunity?: Opportunity;
  next?: number;
} {
  if (schedule.zone !== zone) return {};
  let opportunity: Opportunity | undefined;
  let next: number | undefined;
  for (let offset = schedule.mode === "daily" ? 0 : -1; offset <= 3; offset++) {
    const day = localDay(now, offset);
    const start = atTime(day, schedule.start);
    if (start === undefined) continue;
    let from = start;
    // 每日一次只允许当日补查，不把午夜前的机会带到次日。
    const tomorrow = localDay(now, offset + 1);
    let until = Math.min(start + GRACE, new Date(tomorrow.getFullYear(), tomorrow.getMonth(), tomorrow.getDate()).getTime());
    let key = dayKey(day);
    if (schedule.mode === "continuous") {
      const overnight = schedule.end < schedule.start;
      const end = atTime(overnight ? tomorrow : day, schedule.end);
      const nextStart = atTime(tomorrow, schedule.start);
      if (schedule.end === schedule.start || end === undefined || nextStart === undefined) continue;
      until = Math.min(end, nextStart - FIVE_HOURS - BOUNDARY_BUFFER);
      from = Math.max(start, boundary === undefined ? start : boundary + BOUNDARY_BUFFER);
      key += `:${boundary ?? "start"}`;
    }
    if (start < notBefore || until <= from) continue;
    if (now >= from && now < until) opportunity = { day: dayKey(day), key, from, until };
    if (from > now && (next === undefined || from < next)) next = from;
  }
  return { opportunity, next };
}

export function firstCheck(schedule: Schedule, now: number): number {
  const { next } = plan(schedule, now, now + 1);
  if (next === undefined) throw new Error("无法按当前本地时区安排预热时间。");
  return next;
}
