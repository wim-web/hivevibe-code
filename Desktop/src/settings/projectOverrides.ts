import { isDeepStrictEqual } from "node:util";
import { newID, projectEnvironment, type Project, type ThreadEnvironment, type Workspace } from "../domain";
import { basePermission, offeredPermissions } from "../providers/model";
import { retainThreadModels } from "../providers/retainThreadModels";
import type { ProjectOverride, ProjectSetting } from "./contract";

type Restore = (workspace: Workspace, project: Project) => void;
type Busy = (id: string) => boolean;
type Change = ProjectOverride | { setting: ProjectSetting; value: null };

export const storedEnvironment = (choice: ThreadEnvironment | null) => choice === "cow"
  ? { mode: "worktree" as const, cow: true } : { mode: choice ?? undefined, cow: undefined };

function read(project: Project, setting: ProjectSetting) {
  if (typeof setting === "object") return project.toolPermissions?.[setting.provider];
  return setting === "threadEnvMode" ? projectEnvironment(project) : project[setting];
}

function replace<K extends "modelOverride" | "threadEnvMode" | "threadEnvCow" | "newWorktreesStartFromRemote" | "responseStreamingMode">(
  project: Project, key: K, value: Project[K] | null,
) {
  const previous = project[key];
  const set = (target: Project, next: Project[K] | null) => {
    if (next == null) delete target[key];
    else target[key] = next;
  };
  set(project, value);
  return (target: Project) => set(target, previous);
}

function write(workspace: Workspace, project: Project, change: Change, busy?: Busy): Restore {
  switch (change.setting) {
    case "modelOverride": {
      const previous = project.modelOverride;
      retainThreadModels(workspace, project, change.value ?? workspace.model, busy);
      const restore = replace(project, "modelOverride", structuredClone(change.value));
      return (ws, target) => {
        retainThreadModels(ws, target, previous ?? ws.model, busy);
        restore(target);
      };
    }
    case "threadEnvMode": {
      const { mode, cow } = storedEnvironment(change.value);
      const restoreMode = replace(project, "threadEnvMode", mode);
      const restoreCow = replace(project, "threadEnvCow", cow);
      return (_, target) => {
        restoreMode(target);
        restoreCow(target);
      };
    }
    case "newWorktreesStartFromRemote":
    case "responseStreamingMode": {
      const restore = replace(project, change.setting, change.value);
      return (_, target) => restore(target);
    }
    default: {
      const { provider } = change.setting;
      const previous = project.toolPermissions?.[provider];
      const set = (target: Project, value: typeof previous | null) => {
        if (value) (target.toolPermissions ??= {})[provider] = value;
        else if (target.toolPermissions) {
          delete target.toolPermissions[provider];
          if (!Object.keys(target.toolPermissions).length) delete target.toolPermissions;
        }
      };
      set(project, change.value);
      return (_, target) => set(target, previous);
    }
  }
}

// Validate the entire selection before applying a change or restoring its previous values.
function targets(workspace: Workspace, setting: ProjectSetting, ids: string[]) {
  const folders = new Map(workspace.projects.filter(p => !p.detached && !p.kind).map(p => [p.id, p]));
  if (typeof setting === "object" && basePermission(setting.provider, workspace.providers?.[setting.provider]) !== setting.basePermission) {
    throw new Error("The base permission changed. Review the new permission and try again.");
  }
  return [...new Set(ids)].map(id => {
    const project = folders.get(id);
    if (!project) throw new Error("This project is no longer available.");
    return project;
  });
}

export function applyProjectOverrides(workspace: Workspace, change: Change, ids: string[], busy?: Busy) {
  const { setting, value } = change;
  const projects = targets(workspace, setting, ids);
  if (typeof setting === "object" && value != null && !offeredPermissions(setting.provider).includes(value)) {
    throw new Error("This permission is unavailable for the provider.");
  }
  const changed = () => new Error("Project settings changed. Review the current overrides and try again.");
  if (value == null && projects.some(p => read(p, setting) == null)) throw changed();
  const restore = projects.map(project => write(workspace, project, change, busy));
  return {
    id: newID(),
    undo(ws: Workspace) {
      const current = targets(ws, setting, ids);
      if (current.some(p => !isDeepStrictEqual(read(p, setting), value ?? undefined))) throw changed();
      current.forEach((project, i) => restore[i]!(ws, project));
    },
  };
}
