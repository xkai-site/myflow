import type { CatalogSkill } from "./skills.ts";
import { choose, discovery, type State } from "./discovery.ts";
import { visibilityChanges } from "./visibility-changes.ts";
import type { GlobalVisibility, ProjectVisibility } from "./visibility-policy.ts";

export type VisibilityRow = Pick<CatalogSkill, "name" | "scope" | "description" | "disableModelInvocation"> & {
  unloaded?: boolean;
};

export type VisibilityFilter = "visible" | "hidden" | "read-only";

function readOnly(skill: VisibilityRow) {
  return skill.scope === "temporary" || skill.disableModelInvocation !== false;
}

interface Target {
  name: string;
  scope: "global" | "project" | "temporary";
}

function target({ name, scope }: Pick<VisibilityRow, "name" | "scope">): Target {
  return { name, scope: scope === "user" ? "global" : scope };
}

export function visibilityApi(catalog: CatalogSkill[], global: GlobalVisibility, project: ProjectVisibility) {
  const changes = visibilityChanges(global, project);
  const projectNames = new Set(catalog.filter(skill => skill.scope === "project").map(skill => skill.name));

  function denied(skill: VisibilityRow) {
    return skill.scope !== "temporary" && changes.denied(skill.scope, skill.name);
  }

  function policy(skill: VisibilityRow) {
    const preference = skill.scope === "temporary" ? undefined : changes.preference(skill.scope, skill.name);
    const editable = skill.scope !== "temporary" && !skill.unloaded && skill.disableModelInvocation !== undefined;
    return { ...discovery(skill.disableModelInvocation, preference), preference, editable };
  }

  function select(skill: VisibilityRow, state: State | "default", autoSave: boolean) {
    if (skill.scope === "temporary" || skill.unloaded || skill.disableModelInvocation === undefined) {
      throw new Error("Read-only skill");
    }
    const value = state === "default" ? undefined : choose(skill.disableModelInvocation, state);
    changes.set(skill.scope, skill.name, value, autoSave);
  }

  // 旧接口不能用一次 Show 操作间接清除用户的检索限制或授权。
  function status(skill: VisibilityRow) {
    const hidden = denied(skill);
    let visibility: "visible" | "hidden" | "manual-only" | "unknown" | "unloaded";
    if (skill.unloaded) visibility = "unloaded";
    else if (skill.disableModelInvocation === true) visibility = "manual-only";
    else if (skill.disableModelInvocation === undefined) visibility = "unknown";
    else visibility = hidden ? "hidden" : "visible";
    return { visibility, denied: hidden, editable: !readOnly(skill) && typeof policy(skill).preference !== "object" };
  }

  function rows() {
    const skills: VisibilityRow[] = [...catalog];
    // 未加载的项目记录可以清除。其他项目可能仍需要未加载的全局记录，不在这里展示。
    for (const name of project.denied) {
      if (!projectNames.has(name) && changes.denied("project", name)) {
        skills.push({ name, scope: "project", unloaded: true, disableModelInvocation: undefined, description: "" });
      }
    }
    return skills;
  }

  function list(names: string[] = [], descriptions = false, section?: VisibilityFilter) {
    const filter = new Set(names);
    return rows()
      .filter(skill => !filter.size || filter.has(skill.name))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(skill => ({
        ...target(skill),
        ...status(skill),
        ...(skill.unloaded && { unloaded: true }),
        ...(descriptions && !skill.unloaded && { description: skill.description }),
      }))
      .filter(skill => !section || (skill.editable ? skill.visibility : "read-only") === section);
  }

  function apply(hide: string[], restore: string[]) {
    const skills = rows();
    const batch = visibilityChanges(global, project);
    const hidden: Target[] = [];
    const restored: Target[] = [];
    const unchanged: Target[] = [];
    const rejected: { name: string; reason: string }[] = [];
    const result = { hidden, restored, unchanged, rejected };
    const additions = new Set(hide);
    const removals = new Set(restore);

    // 先在内存中校验整批选择。同名的未加载项目记录不能误改成全局选择。
    for (const name of new Set([...additions, ...removals])) {
      const matches = skills.filter(skill => skill.name === name);
      const skill = matches[0];
      const deny = additions.has(name);
      if (deny && removals.has(name)) rejected.push({ name, reason: "conflicting actions" });
      else if (!skill) rejected.push({ name, reason: "unknown skill" });
      else if (matches.length > 1) rejected.push({ name, reason: "ambiguous scope" });
      else if (denied(skill) === deny) unchanged.push(target(skill));
      else if (typeof policy(skill).preference === "object") rejected.push({ name, reason: "use /skill-manager" });
      else if (skill.scope === "temporary" || (deny && readOnly(skill))) rejected.push({ name, reason: "read-only" });
      else batch.move(skill.scope, name, deny, false);
    }
    if (rejected.length) return result;

    try {
      batch.save();
    } catch (error) {
      // 全局与项目各自原子落盘，第二份失败时仍报告第一份实际保存的项目。
      for (const change of batch.entries) {
        if (change.pending) rejected.push({ name: change.name, reason: String(error) });
      }
    }
    for (const change of batch.entries) {
      if (change.pending) continue;
      if (change.hidden) hidden.push(target(change));
      else restored.push(target(change));
    }
    return result;
  }

  return { rows, policy, select, status, changes, list, apply };
}
