import { samePreference, type Preference } from "./discovery.ts";
import type { GlobalVisibility, ProjectVisibility, PreferenceEdit } from "./visibility-policy.ts";

type Scope = "user" | "project";

interface Change extends PreferenceEdit {
  scope: Scope;
  initial: Preference | undefined;
  pending: boolean;
  hidden: boolean;
}

export function visibilityChanges(user: GlobalVisibility, project: ProjectVisibility) {
  const lists = { user, project };
  const changes = new Map<string, Change>();

  // 相对打开界面时记录净变化。已保存后再手动撤回的项，仍要列出，直到撤回也保存成功。
  function record(change: Change) {
    const key = `${change.scope}:${change.name}`;
    if (!change.pending && samePreference(change.preference, change.initial)) changes.delete(key);
    else changes.set(key, change);
  }

  function preference(scope: Scope, name: string) {
    const change = changes.get(`${scope}:${name}`);
    return change ? change.preference : lists[scope].preference(name);
  }

  function set(scope: Scope, name: string, value: Preference | undefined, autoSave: boolean) {
    const list = lists[scope];
    const prior = changes.get(`${scope}:${name}`);
    const expected = prior ? prior.expected : list.preference(name);
    const initial = prior ? prior.initial : expected;
    const pending = !samePreference(expected, value);
    const edit = { scope, name, preference: value, initial, hidden: !!value };
    if (autoSave && pending) list.save([{ ...edit, expected }]);
    record({ ...edit, expected: autoSave ? value : expected, pending: !autoSave && pending });
  }

  return {
    preference, set,
    get entries() {
      return [...changes.values()];
    },
    get(scope: string, name: string) {
      return changes.get(`${scope}:${name}`);
    },
    denied(scope: Scope, name: string) {
      return !!preference(scope, name);
    },
    move(scope: Scope, name: string, hidden: boolean, autoSave: boolean) {
      if (typeof preference(scope, name) === "object") throw new Error(`Use /skill-manager to change ${name}`);
      set(scope, name, hidden ? "hidden" : undefined, autoSave);
    },
    save() {
      // 每个文件只写一次。任一文件失败，已成功的部分不再参与重试。
      const errors: string[] = [];
      for (const scope of ["user", "project"] as const) {
        const batch = this.entries.filter(change => change.scope === scope && change.pending);
        if (!batch.length) continue;
        try {
          lists[scope].save(batch);
          for (const change of batch) record({ ...change, expected: change.preference, pending: false });
        } catch (error) {
          errors.push(error instanceof Error ? error.message : String(error));
        }
      }
      if (errors.length) throw new Error(errors.join("; "));
    },
  };
}
