import { newID, type Project, type Workspace } from "../domain";
import { basePermission } from "../providers/model";
import { retainThreadModels } from "../providers/retainThreadModels";
import type { ProjectSetting } from "./contract";

type Restore = (workspace: Workspace, project: Project) => void;
type Busy = (id: string) => boolean;

function clear(workspace: Workspace, project: Project, setting: ProjectSetting, busy?: Busy): Restore {
  if (typeof setting === "object") {
    const { provider } = setting;
    const previous = project.toolPermissions![provider]!;
    delete project.toolPermissions![provider];
    if (!Object.keys(project.toolPermissions!).length) delete project.toolPermissions;
    return (_, target) => { (target.toolPermissions ??= {})[provider] = previous; };
  }
  switch (setting) {
    case "modelOverride": {
      const previous = project.modelOverride!;
      retainThreadModels(workspace, project, workspace.model, busy);
      delete project.modelOverride;
      return (ws, target) => {
        retainThreadModels(ws, target, previous, busy);
        target.modelOverride = previous;
      };
    }
    case "threadEnvMode": {
      const { threadEnvMode, threadEnvCow } = project;
      delete project.threadEnvMode;
      delete project.threadEnvCow;
      return (_, target) => {
        target.threadEnvMode = threadEnvMode;
        target.threadEnvCow = threadEnvCow;
      };
    }
    case "newWorktreesStartFromRemote": {
      const previous = project.newWorktreesStartFromRemote;
      delete project.newWorktreesStartFromRemote;
      return (_, target) => { target.newWorktreesStartFromRemote = previous; };
    }
    case "responseStreamingMode": {
      const previous = project.responseStreamingMode;
      delete project.responseStreamingMode;
      return (_, target) => { target.responseStreamingMode = previous; };
    }
  }
}

// Validate the whole selection before writing. An undo must not replace a newer override.
function targets(workspace: Workspace, setting: ProjectSetting, ids: string[], undo: boolean) {
  const folders = new Map(workspace.projects.filter(p => !p.detached && !p.kind).map(p => [p.id, p]));
  if (typeof setting === "object" && basePermission(setting.provider, workspace.providers?.[setting.provider]) !== setting.basePermission) {
    throw new Error("The base permission changed. Review the new permission and try again.");
  }
  return [...new Set(ids)].map(id => {
    const project = folders.get(id);
    if (!project) throw new Error("This project is no longer available.");
    const value = typeof setting === "object" ? project.toolPermissions?.[setting.provider] : project[setting];
    if ((value != null) === undo) throw new Error("Project settings changed. Review the current overrides and try again.");
    return project;
  });
}

export function clearProjectOverrides(workspace: Workspace, setting: ProjectSetting, ids: string[], busy?: Busy) {
  const projects = targets(workspace, setting, ids, false);
  const restore = projects.map(project => clear(workspace, project, setting, busy));
  return {
    id: newID(),
    undo(ws: Workspace) {
      targets(ws, setting, ids, true).forEach((project, i) => restore[i]!(ws, project));
    },
  };
}
