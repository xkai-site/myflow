import { choose, discovery, samePreference, type Preference, type State } from "./discovery.ts";
import type { PreferenceEdit, PreferenceFile } from "./preferences.ts";
import type { CatalogSkill } from "./skills.ts";

export type Row = Pick<CatalogSkill, "name" | "scope" | "disableModelInvocation"> & { unloaded?: boolean };

interface Change extends PreferenceEdit {
  scope: "user" | "project";
  initial: Preference | undefined;
  pending: boolean;
}

export function createManager(catalog: CatalogSkill[], user: PreferenceFile, project: PreferenceFile) {
  const files = { user, project, temporary: undefined };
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
    const preference = change ? change.preference : files[row.scope]?.entries.get(row.name);
    return { ...discovery(row.disableModelInvocation, preference), preference };
  }

  // 按打开时的偏好统计净变化；已保存的修改被撤回时，先保留撤回草稿。
  function record(change: Change) {
    const key = `${change.scope}:${change.name}`;
    if (!change.pending && samePreference(change.preference, change.initial)) changes.delete(key);
    else changes.set(key, change);
  }

  function select(row: Row, state: State | "default", autoSave: boolean) {
    const { scope, name, disableModelInvocation } = row;
    if (scope === "temporary" || row.unloaded || disableModelInvocation === undefined) throw new Error("Read-only skill");
    const preference = state === "default" ? undefined : choose(disableModelInvocation, state);
    const prior = changeFor(row);
    const expected = prior ? prior.expected : files[scope].entries.get(name);
    const initial = prior ? prior.initial : expected;
    const pending = !samePreference(expected, preference);
    if (autoSave && pending) files[scope].save([{ name, preference, expected }]);
    record({ scope, name, preference, initial, expected: autoSave ? preference : expected, pending: !autoSave && pending });
  }

  function save() {
    // 每个文件只写一次。任一文件失败，已成功的部分不再参与重试。
    const errors: string[] = [];
    for (const scope of ["user", "project"] as const) {
      const batch = [...changes.values()].filter(change => change.scope === scope && change.pending);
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

  return {
    rows, policy, select, changeFor, save,
    get changes() { return [...changes.values()]; },
  };
}

export type SkillManager = ReturnType<typeof createManager>;
