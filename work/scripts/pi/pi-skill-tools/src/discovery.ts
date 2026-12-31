export const states = ["resident", "on-demand", "manual"] as const;
export type State = typeof states[number];
export const labels = { resident: "Resident", "on-demand": "On Demand", manual: "Manual Only" };

export interface Choice {
  baseline: "resident" | "manual";
  state: "on-demand" | "manual";
  notice?: string;
}

// 旧名单只表达“不常驻”，没有用户确认过的上游基准，也不授予检索权限。
export type Preference = "hidden" | Choice;

export function samePreference(a?: Preference, b?: Preference) {
  if (typeof a !== "object" || typeof b !== "object") return a === b;
  return a.baseline === b.baseline && a.state === b.state && a.notice === b.notice;
}

export function choose(disabled: boolean, state: State): Choice | undefined {
  const baseline = disabled ? "manual" : "resident";
  if (state === baseline) return undefined;
  if (state === "resident") throw new Error(`Skills marked ${labels.manual} upstream cannot be Resident`);
  return { baseline, state };
}

export function discovery(disabled: boolean | undefined, preference?: Preference) {
  const upstream: State | undefined = disabled === undefined ? undefined : disabled ? "manual" : "resident";
  const conflict = disabled === true && typeof preference === "object" &&
    preference.baseline === "resident" && preference.state === "on-demand";
  let effective: State | undefined = upstream;
  if (upstream && preference && !conflict) {
    effective = preference === "hidden" ? (disabled ? "manual" : "on-demand") : preference.state;
  }
  return { upstream, effective, conflict };
}
