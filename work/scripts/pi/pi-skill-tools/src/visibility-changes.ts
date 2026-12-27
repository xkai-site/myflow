import type { GlobalVisibility, ProjectVisibility, VisibilityEdit } from "./visibility-policy.ts";

type Scope = "user" | "project";

interface Change extends VisibilityEdit {
  scope: Scope;
  initial: boolean;
  pending: boolean;
}

export function visibilityChanges(user: GlobalVisibility, project: ProjectVisibility) {
  const lists = { user, project };
  const changes = new Map<string, Change>();

  // 相对打开界面时记录净变化。已保存后再手动撤回的项，仍要列出，直到撤回也保存成功。
  function record(change: Change) {
    const key = `${change.scope}:${change.name}`;
    if (!change.pending && change.hidden === change.initial) changes.delete(key);
    else changes.set(key, change);
  }

  return {
    get entries() {
      return [...changes.values()];
    },
    get(scope: string, name: string) {
      return changes.get(`${scope}:${name}`);
    },
    denied(scope: Scope, name: string) {
      return this.get(scope, name)?.hidden ?? lists[scope].denied.has(name);
    },
    move(scope: Scope, name: string, hidden: boolean, autoSave: boolean) {
      const list = lists[scope];
      const initial = this.get(scope, name)?.initial ?? list.denied.has(name);
      if (autoSave) list.save([{ name, hidden }]);
      record({ scope, name, hidden, initial, pending: hidden !== list.denied.has(name) });
    },
    save() {
      // 每个文件只写一次。若第二个文件失败，已成功的部分不再参与重试。
      for (const scope of ["user", "project"] as const) {
        const batch = this.entries.filter(change => change.scope === scope && change.pending);
        if (!batch.length) continue;
        lists[scope].save(batch);
        for (const change of batch) record({ ...change, pending: false });
      }
    },
  };
}
