import { join } from "node:path";
import { newID, now, type Project, type Workspace } from "../domain";
import { createThread } from "../threads";
import { createGhq } from "./ghq";
import { checkedPiFolder, findPiProjects, snapshotPiHistory, type PiProjectSource } from "./pi-history";
import { projectRequest, type GhqCatalog, type ProjectResponse } from "./project-contract";
import { expandProjectPath, folderID, projectFolder, projectHome } from "./project-paths";
import { parseGhqRemote } from "./project-search";
import type { PendingConversationHistory, WorkspaceStore } from "./store";

interface ProjectServiceOptions {
  store: WorkspaceStore;
  env: NodeJS.ProcessEnv;
  workspace: () => Workspace;
  edit: (change: (workspace: Workspace) => void) => void;
  chooseFolder: (initial?: string) => Promise<string | undefined>;
  addProject: (path: string) => Promise<void>;
}

function existingProject(workspace: Workspace, candidate: PiProjectSource): Project | undefined {
  const matches = workspace.projects.filter((project) => folderID(project.path) === candidate.id);
  return matches.find((project) => !project.detached) ?? matches[0];
}

function registerProject(
  workspace: Workspace, candidate: PiProjectSource, folder: string, existing: Project | undefined,
): Project {
  if (existing) {
    if (existing.detached) existing.detached = false;
    return existing;
  }
  const project: Project = { id: newID(), path: folder, title: candidate.title, conversations: [], createdAt: now() };
  workspace.projects.push(project);
  return project;
}

function registeredFolders(workspace: Workspace): Set<string> {
  return new Set(workspace.projects.flatMap((project) => {
    const id = !project.detached && folderID(project.path);
    return id ? [id] : [];
  }));
}

export function createProjectService({ store, env, workspace, edit, chooseFolder, addProject }: ProjectServiceOptions) {
  const home = projectHome(env);
  const agentDirectory = env.PI_CODING_AGENT_DIR
    ? expandProjectPath(env.PI_CODING_AGENT_DIR, home) : join(home, ".pi", "agent");
  const ghq = createGhq(env);
  let catalog: GhqCatalog | undefined;
  let candidates = new Map<string, PiProjectSource>();
  let cloneInProgress: AbortController | undefined;

  const done = (threadID?: string): ProjectResponse => ({ type: "done", threadID });
  const cancelled = (): ProjectResponse => ({ type: "cancelled" });
  function candidate(id: string): PiProjectSource {
    const found = candidates.get(id);
    if (!found) throw new Error("This Pi project is unavailable. Scan again to update the list.");
    return found;
  }
  function openWorkspaceProject(data: Workspace, project: Project, threadID: string): void {
    project.selectedConversation = threadID;
    data.selectedProject = project.id;
    data.welcomeCompleted = true;
  }
  async function openFolder(path: string) {
    await addProject(projectFolder(path).path);
    return done();
  }

  async function clone(remoteText: string): Promise<ProjectResponse> {
    if (cloneInProgress) throw new Error("A repository is already being cloned.");
    const remote = parseGhqRemote(remoteText);
    if (!remote) throw new Error("Enter an https, ssh or git URL.");
    const operation = new AbortController();
    cloneInProgress = operation;
    try {
      const repository = await ghq.get(remote, operation.signal);
      operation.signal.throwIfAborted();
      try {
        return await openFolder(repository.path);
      } catch (error) {
        throw new Error(`The repository is ready at ${repository.path}. ${error instanceof Error ? error.message : ""}\n`
          + "After resolving the error, choose it again in Add project.", { cause: error });
      }
    } catch (error) {
      if (operation.signal.aborted) return cancelled();
      throw error;
    } finally {
      if (cloneInProgress === operation) cloneInProgress = undefined;
    }
  }

  function openPiSession(project: PiProjectSource, sessionID: string): ProjectResponse {
    const session = project.sessions.find(({ id }) => id === sessionID);
    if (!session) throw new Error("The selected Pi session is unavailable. Scan again to update the list.");
    const path = checkedPiFolder(project);
    const existing = existingProject(workspace(), project)?.conversations
      .find((thread) => thread.importedPiSessionID === session.id);
    const threadID = existing?.id ?? newID();
    const snapshot = existing ? undefined : snapshotPiHistory(agentDirectory, project, session, threadID);
    let pending: PendingConversationHistory | undefined;
    try {
      edit((data) => {
        const registered = registerProject(data, project, path, existingProject(data, project));
        if (snapshot) {
          pending = { projectID: registered.id, threadID };
          store.prepareHistory(pending, workspace());
          store.writeImportedHistory(snapshot, pending);
          registered.conversations.unshift({
            id: threadID, title: session.title, lastActiveAt: session.modified, archived: false,
            isDraft: false, importedPiSessionID: session.id,
          });
        }
        openWorkspaceProject(data, registered, threadID);
      });
    } finally {
      if (pending) {
        try { store.recoverHistory(store.load()); } catch {}
      }
    }
    return done(threadID);
  }

  return {
    close() { cloneInProgress?.abort(); },
    async invoke(raw: unknown): Promise<ProjectResponse> {
      const request = projectRequest.parse(raw);
      switch (request.op) {
        case "catalog": {
          catalog = await ghq.list();
          if (!catalog) return { type: "catalog" };
          const registered = registeredFolders(workspace());
          return { type: "catalog", catalog: { ...catalog, repositories: catalog.repositories.map((repo) => ({
            ...repo, registered: registered.has(folderID(repo.path) ?? ""),
          })) } };
        }
        case "browse": {
          const start = expandProjectPath(workspace().addProjectBaseDirectory ?? "~", home);
          const folder = await chooseFolder(start);
          return folder ? openFolder(folder) : cancelled();
        }
        case "addFolder": {
          if (!request.path.startsWith("/") && request.path !== "~" && !request.path.startsWith("~/")) {
            throw new Error("Enter an absolute project folder or a path under your home folder.");
          }
          return openFolder(expandProjectPath(request.path, home));
        }
        case "openRepository": {
          const repository = catalog?.repositories.find(({ id }) => id === request.repositoryID);
          if (!repository) throw new Error("This repository is unavailable. Refresh the repository list.");
          return openFolder(repository.path);
        }
        case "clone": return clone(request.remote);
        case "cancelClone": {
          cloneInProgress?.abort();
          return cancelled();
        }
        case "scanPi": {
          await new Promise<void>((resolve) => setImmediate(resolve));
          const scan = findPiProjects(agentDirectory);
          candidates = new Map(scan.projects.map((project) => [project.id, project]));
          const registered = registeredFolders(workspace());
          return {
            type: "pi", skipped: scan.skipped, limited: scan.limited,
            projects: scan.projects.map(({ id, title, path, sessions }) => ({
              id, title, path, registered: registered.has(id),
              sessions: sessions.map(({ id, title, firstMessage, modified }) => ({ id, title, firstMessage, modified })),
            })),
          };
        }
        case "registerPi": {
          const selected = [...new Set(request.candidateIDs)].map(candidate);
          edit((data) => {
            const byFolder = new Map<string, Project>();
            for (const project of data.projects) {
              const id = folderID(project.path);
              if (id && (!byFolder.has(id) || byFolder.get(id)?.detached)) byFolder.set(id, project);
            }
            for (const project of selected) {
              const existing = byFolder.get(project.id);
              if (!existing || existing.detached) registerProject(data, project, checkedPiFolder(project), existing);
            }
          });
          return done();
        }
        case "openPiProject": {
          const chosen = candidate(request.candidateID);
          const path = checkedPiFolder(chosen);
          let threadID: string | undefined;
          edit((data) => {
            const project = registerProject(data, chosen, path, existingProject(data, chosen));
            const saved = project.conversations.find(({ id }) => id === project.selectedConversation);
            const draft = saved ?? project.conversations.find((thread) => thread.isDraft && !thread.archived
              && (thread.composerText !== undefined || thread.composerAttachments?.length || thread.linkedIssues?.length
                || thread.linkedPullRequests?.length || thread.modelSelection || thread.worktreeLaunch));
            const thread = draft ?? createThread(data, project, { select: false });
            threadID = thread.id;
            openWorkspaceProject(data, project, thread.id);
          });
          return done(threadID);
        }
        case "openPiSession": return openPiSession(candidate(request.candidateID), request.sessionID);
      }
    },
  };
}
