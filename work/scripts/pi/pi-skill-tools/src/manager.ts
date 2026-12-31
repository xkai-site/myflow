import { choose, discovery, samePreference, type State } from "./discovery.ts";
import type { PreferenceEdit, PreferenceFile } from "./preferences.ts";
import type { CatalogSkill } from "./skills.ts";

export type Row = Pick<CatalogSkill, "name" | "scope" | "disableModelInvocation"> & {
  description?: string;
  unloaded?: boolean;
};

function editable(row: Row): row is Row & { scope: "user" | "project"; disableModelInvocation: boolean } {
  return row.scope !== "temporary" && !row.unloaded && row.disableModelInvocation !== undefined;
}

interface Change extends PreferenceEdit {
  scope: "user" | "project";
  pending: boolean;
}

export function createManager(catalog: CatalogSkill[], user: PreferenceFile, project: PreferenceFile) {
  const files = { user, project };
  // 文件保存会替换 entries。保留打开时的快照，避免将其他会话的修改纳入本次批量操作。
  const initial = { user: user.entries, project: project.entries, temporary: undefined };
  const changes = new Map<string, Change>();
  const rows: Row[] = [...catalog];
  // 未加载的全局记录可能属于另一个项目；这里只展示当前项目的未加载记录。
  const loaded = new Set(catalog.filter(skill => skill.scope === "project").map(skill => skill.name));
  for (const name of project.entries.keys()) {
    if (!loaded.has(name)) rows.push({ name, scope: "project", disableModelInvocation: undefined, unloaded: true });
  }

  function changeFor(row: Row) {
    return changes.get(`${row.scope}:${row.name}`);
  }

  function policy(row: Row) {
    const change = changeFor(row);
    const before = initial[row.scope]?.get(row.name);
    const preference = change ? change.preference : before;
    const current = discovery(row.disableModelInvocation, preference);
    // 上游收紧时，原栏是收紧前的用户选择，而不是临时生效的 Manual Only。
    const original = typeof before === "object" ? before.state : discovery(row.disableModelInvocation, before).effective;
    return { ...current, preference, editable: editable(row), moved: current.effective !== original };
  }

  function conflicts() {
    return rows.filter(row => policy(row).conflict);
  }

  // 按打开时的偏好统计净变化；已保存的修改被撤回时，先保留撤回草稿。
  function record(change: Change) {
    const key = `${change.scope}:${change.name}`;
    if (!change.pending && samePreference(change.preference, initial[change.scope].get(change.name))) changes.delete(key);
    else changes.set(key, change);
  }

  function edit(row: Row, state: State | "default"): Change {
    if (!editable(row)) throw new Error("Read-only skill");
    const { scope, name, disableModelInvocation } = row;
    const preference = state === "default" ? undefined : choose(disableModelInvocation, state);
    const prior = changeFor(row);
    const expected = prior ? prior.expected : initial[scope].get(name);
    return { scope, name, preference, expected, pending: !samePreference(expected, preference) };
  }

  function persist(edits: Change[]) {
    // 每个文件只写一次。任一文件失败，已成功的部分不再参与重试。
    const errors: string[] = [];
    for (const scope of ["user", "project"] as const) {
      const batch = edits.filter(change => change.scope === scope && change.pending);
      if (!batch.length) continue;
      try {
        files[scope].save(batch);
        for (const change of batch) record({ ...change, expected: change.preference, pending: false });
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
    if (errors.length) throw new Error(errors.join("; "));
  }

  function apply(targets: Row[], state: State | "default", autoSave: boolean) {
    const edits = targets.map(row => edit(row, state));
    if (autoSave) persist(edits);
    else edits.forEach(record);
  }

  return {
    rows, policy, conflicts, changeFor,
    select(row: Row, state: State | "default", autoSave: boolean) {
      apply([row], state, autoSave);
    },
    acceptAll(autoSave: boolean) {
      apply(conflicts(), "default", autoSave);
    },
    save() { persist([...changes.values()]); },
    get changes() { return [...changes.values()]; },
  };
}

export type SkillManager = ReturnType<typeof createManager>;
