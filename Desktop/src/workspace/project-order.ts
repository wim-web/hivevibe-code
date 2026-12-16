import type { Project, Workspace } from "../domain";

// The "No project" folder outlives any one of its scratch workspaces.
export const projectKey = (project: Project) => project.kind ?? project.id;

export function sortProjects(projects: Project[], order?: string[]): Project[] {
  const ranks = new Map(order?.map((id, index) => [id, index]));
  const rank = (project: Project) => ranks.get(projectKey(project)) ?? ranks.size;
  return projects.toSorted((a, b) =>
    Number(!!b.pinned) - Number(!!a.pinned) || rank(a) - rank(b));
}

export function orderedProjects(workspace: Workspace): Project[] {
  return sortProjects(workspace.projects, workspace.projectOrder);
}

export function sidebarProjects(workspace: Workspace): Project[] {
  const scratch = workspace.projects.find(p => p.kind && !p.detached);
  return orderedProjects(workspace).filter(p => !p.detached && (!p.kind || p === scratch));
}

export function folderProjects(workspace: Workspace): Project[] {
  return orderedProjects(workspace).filter(p => !p.detached && !p.kind);
}
