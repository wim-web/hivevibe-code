import { mkdirSync, readdirSync, realpathSync, rmdirSync } from "node:fs";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { stripVTControlCharacters } from "node:util";
import { basename, join } from "node:path";
import { attachmentPayloadSchema } from "../chat/contract";
import { appendAttachments } from "../chat/attachments";
import { quoteAttachments, threadQuoteAttachments } from "./quotes";
import type { WorkspaceRequest, MessageHit, WorkspaceResponse } from "../commands";
import { findOpen, locate, newID, now, selected, type ComposerAttachment, type Conversation, type Project, type Workspace } from "../domain";
import { t } from "../i18n";
import { applyRowAction, setShelf, snoozeThread } from "../remote/threadRows";
import { paneThreads } from "../panes";
import { canQuoteThread, canReceiveQuote, createThread, draftListing, openThread, sidebarRows } from "../threads";
import { WorkspaceDirectory } from "../workspace/io";
import { folderID, projectFolder } from "../workspace/project-paths";
import { projectKey, sidebarProjects } from "../workspace/project-order";
import { createThreadGroup, findThreadGroup, moveToGroup, separateThread, ungroupThreads } from "../workspace/thread-tree";
import { mergeBack } from "./history";
import { WorkspaceState } from "./state";
import { Turns } from "./turns";

export function requireProject(data: Workspace, id: string) {
  const project = data.projects.find(p => p.id === id);
  if (!project) throw new Error("The project is no longer available.");
  return project;
}

function hasDraftContent(thread: Conversation) {
  return thread.composerText != null || thread.composerAttachments?.length || thread.linkedIssues?.length ||
    thread.linkedPullRequests?.length || thread.modelSelection;
}

function selectDraft(data: Workspace, project: Project) {
  const draft = project.conversations.find(t => t.isDraft && !t.archived && !t.worktreeLaunch &&
    !t.composerSubmission && !hasDraftContent(t));
  if (draft) openThread(data, project, draft);
  else createThread(data, project);
}

export function restoreSelection(state: WorkspaceState) {
  const data = state.workspace();
  const { project, thread } = selected(data);
  if (thread && (project?.kind || thread.importedPiSessionID || thread.forkOrigin || hasDraftContent(thread) ||
    thread.composerSubmission || thread.worktreeLaunch || thread.sideChats?.length || thread.queuedMessages?.length ||
    thread.isDraft && thread.location && !("project" in thread.location))) return;

  const activity = (p: Project) => p.conversations.reduce((time, item) =>
    Math.max(time, item.lastActiveAt ?? -Infinity), p.createdAt ?? -Infinity);
  const latest = data.projects.filter(p => !p.detached && !p.kind).reduce<Project | undefined>((best, p) => {
    if (!best || activity(p) > activity(best) || (activity(p) === activity(best) && p.id === project?.id)) return p;
    return best;
  }, undefined);
  if (latest && !(latest.id === project?.id && thread?.isDraft)) {
    state.edit(workspace => selectDraft(workspace, requireProject(workspace, latest.id)));
  }
}

export function addFolder(state: WorkspaceState, path: string, fromDraft = false) {
  const folder = projectFolder(path);
  const existing = state.workspace().projects.find(p => folderID(p.path) === folder.id);
  state.edit(data => {
    const project: Project = existing ? requireProject(data, existing.id)
      : { id: newID(), title: basename(folder.path) || folder.path, path: folder.path, createdAt: now(), conversations: [] };
    if (!existing) data.projects.push(project);
    delete project.detached;
    if (data.projects.some(p => p.inSidebarScope)) project.inSidebarScope = true;
    const latest = fromDraft && project.conversations.filter(thread =>
      !thread.archived && !thread.isDraft && !thread.providerSubagent?.nativeID).sort((a, b) =>
      (b.lastActiveAt ?? -Infinity) - (a.lastActiveAt ?? -Infinity) || b.id.localeCompare(a.id))[0];
    if (latest && latest.shelf !== "settled") openThread(data, project, latest);
    else selectDraft(data, project);
  });
  const listing = state.snapshot().draftListing;
  if (!existing && listing) state.publish({ draftListing: { ...listing, isFirstDraftOfAddedProject: true } });
}

export function newThread(state: WorkspaceState, projectID: string | null,
  options: { select?: boolean; prompt?: string; reuse?: boolean; configure?: (data: Workspace, thread: Conversation) => void;
    fromDraft?: { projectID: string; threadID: string } } = {}) {
  const from = options.fromDraft;
  let move = false;
  let emptyScratch: string | undefined;
  if (from) {
    const { project, thread } = selected(state.workspace());
    if (project?.id !== from.projectID || thread?.id !== from.threadID || !thread.isDraft ||
        project.detached || thread.archived || thread.worktreeLaunch || thread.historyModel || thread.composerSubmission ||
        thread.importedPiSessionID || thread.providerSubagent || state.busy(thread.id) || state.thread(thread.id).messages.length ||
        options.prompt || (thread.location && "worktree" in thread.location)) {
      throw new Error("This draft can no longer change projects.");
    }
    if (projectID === project.id || (!projectID && project.kind)) return thread.id;
    if (projectID) {
      const target = requireProject(state.workspace(), projectID);
      if (target.detached || target.kind || !folderID(target.path)) throw new Error("The project folder is no longer available.");
    }
    move = Boolean(hasDraftContent(thread));
    if (move && project.kind) {
      if (readdirSync(project.path).length) throw new Error("Turn this thread into a project to keep its scratch files.");
      const managed = join(realpathSync(state.store.root), "scratch", project.id);
      if (project.conversations.length === 1 && realpathSync(project.path) === managed) emptyScratch = managed;
    }
  }
  const scratch = !projectID && !move && options.reuse !== false ? state.workspace().projects.findLast(p =>
    p.kind === "scratch" && !p.detached && p.conversations.some(t => t.isDraft && !t.archived && !t.worktreeLaunch
      && !t.composerSubmission && !t.composerText && !t.composerAttachments?.length && !t.linkedIssues?.length && !t.linkedPullRequests?.length)
      && folderID(p.path)) : undefined;
  const existing = projectID || scratch?.id;
  const id = existing || newID();
  let created: string | undefined;
  let threadID = "";
  try {
    if (!existing) {
      const root = join(realpathSync(state.store.root), "scratch");
      mkdirSync(root, { mode: 0o700, recursive: true });
      if (realpathSync(root) !== root) throw new Error("The scratch folder must be inside the workspace.");
      mkdirSync(join(root, id), { mode: 0o700 });
      created = join(root, id);
    }
    state.edit(data => {
      const project: Project = created ? { id, path: created, title: "No project", kind: "scratch", createdAt: now(), conversations: [] }
        : requireProject(data, id);
      if (created) {
        const group = data.projects.find(p => p.kind && !p.detached);
        project.inSidebarScope = group?.inSidebarScope;
        project.pinned = group?.pinned;
        project.sidebarFolderCollapsed = group?.sidebarFolderCollapsed;
        data.projects.push(project);
      }
      let draft: Conversation | undefined;
      if (from && move) {
        const source = requireProject(data, from.projectID);
        draft = locate(data, from.threadID).thread;
        source.conversations = source.conversations.filter(t => t.id !== from.threadID);
        source.selectedConversation = source.conversations.find(t => !t.archived)?.id;
        if (source.kind && !source.conversations.length) data.projects = data.projects.filter(p => p !== source);
      }
      const thread = createThread(data, project, { select: options.select, reuse: options.reuse !== false, draft });
      if (options.prompt) thread.composerText = options.prompt;
      options.configure?.(data, thread);
      threadID = thread.id;
    });
    if (emptyScratch) {
      // Only discard the managed, still-empty scratch folder after the workspace was saved.
      try { rmdirSync(emptyScratch); } catch {}
    }
    return threadID;
  } catch (error) {
    if (created) { try { rmdirSync(created); } catch {} }
    throw error;
  }
}

function reorder(state: WorkspaceState, id: string, shelf: "pinned" | "active", targetID?: string, first = false) {
  const { shelves } = sidebarRows(state.snapshot());
  const from = locate(state.workspace(), id).thread;
  const order = shelves[shelf].map(row => row.thread.id);
  const index = targetID ? order.indexOf(targetID) : order.length;
  if (index < 0 || targetID === id) return;
  const ids = order.filter(key => key !== id);
  ids.splice(first ? 0 : index + (from.shelf === "pinned" && shelf === "active" ? 1 : 0), 0, id);
  state.edit(data => {
    setShelf(data, id, shelf, now());
    const key = shelf === "pinned" ? "sidebarPinOrder" : "sidebarActiveOrder";
    const shown = new Set(ids);
    const all = data.projects.flatMap(p => p.conversations);
    const byID = new Map(all.map(thread => [thread.id, thread]));
    const reserved = new Set(all.flatMap(thread => !shown.has(thread.id) && thread[key] ? [thread[key]] : []));
    const count = ids.length + reserved.size;
    const width = Math.max(2, Math.ceil(Math.log((count + 1) * 2 + 1) / Math.log(26)));
    const step = 26 ** width / (count + 1);
    let i = 0;
    for (const current of ids) {
      let next: string;
      do {
        let value = Math.round(step * ++i);
        if (value % 26 === 0) value++;
        next = "";
        for (let n = 0; n < width; n++) {
          next = String.fromCharCode(97 + value % 26) + next;
          value = Math.floor(value / 26);
        }
      } while (reserved.has(next));
      byID.get(current)![key] = next;
    }
  });
}

export interface SystemActions {
  chooseFolder(initial?: string): Promise<string | undefined>;
  openExternal(url: string): Promise<void>;
  copy(text: string): void | Promise<void>;
  saveFile(name: string, bytes: Uint8Array | NonNullable<ComposerAttachment["storedFile"]>): Promise<void>;
  openFolder(threadID: string, editor?: string): Promise<void>;
  closeThread(threadID: string): Promise<void>;
  stopChild(threadID: string): Promise<void>;
  worktree(threadID: string, choice: "retry" | "cancel" | "workLocally"): Promise<void>;
}

async function quoteMessages(state: WorkspaceState, turns: Turns, request: Extract<WorkspaceRequest, { action: "quoteMessages" | "quoteThread" }>) {
  const { threadID: sourceThread, targetID } = request;
  const { project, thread } = locate(state.workspace(), sourceThread);
  if (project.detached) throw new Error(t("This project is unavailable.", "このプロジェクトは利用できません。"));
  const whole = request.action === "quoteThread";
  if (whole && (!canQuoteThread(thread) || sourceThread === targetID)) throw new Error(t("Choose another thread.", "別のスレッドを選択してください。"));
  const sourceID = whole ? sourceThread : request.sideChatID ?? sourceThread;
  const files = whole ? threadQuoteAttachments(thread, await turns.history(sourceID))
    : quoteAttachments(thread, state.thread(sourceID).messages, request.messageIDs, request.sideChatID);
  let threadID: string;
  if (targetID) {
    await turns.validateMessage(targetID, "", files);
    if (whole) {
      const source = locate(state.workspace(), sourceID);
      if (source.project.detached || !canQuoteThread(source.thread)) throw new Error(t("This thread is unavailable.", "このスレッドは利用できません。"));
    }
    const target = state.writable(targetID).thread;
    if (!canReceiveQuote(target, sourceID)) throw new Error(t("Choose another draft.", "別の引用先を選択してください。"));
    if (target.composerAttachments?.some(({ messageQuote: quote }) => {
      if (!quote) return false;
      if (quote.messageID === null) return quote.threadID === sourceID;
      return (quote.sideChatID ?? quote.threadID) === sourceID && (whole || request.messageIDs.includes(quote.messageID));
    })) {
      throw new Error(t("A selected message is already in that draft.", "選択したメッセージはすでに引用されています。"));
    }
    const next = appendAttachments(target.composerAttachments ?? [], files);
    state.editThread(targetID, draft => { draft.composerAttachments = next; });
    threadID = targetID;
  } else {
    await turns.validatePrompt(project.kind ? undefined : project, "", files);
    threadID = newThread(state, project.kind ? null : project.id, {
      select: false, reuse: false, configure: (_, draft) => { draft.composerAttachments = files; },
    });
  }
  const target = locate(state.workspace(), threadID).thread;
  return { type: "quoted" as const, threadID, attachmentIDs: files.map(file => file.id),
    title: targetID ? draftListing(target)?.title ?? target.title : t("New thread", "新しいスレッド") };
}

export function createCommands(state: WorkspaceState, turns: Turns, system: SystemActions) {
  let searchGeneration = 0;
  const undo = new Map<string, { until: number; previous?: number }>();
  let expires: NodeJS.Timeout | undefined;
  function clearUndo() {
    clearTimeout(expires);
    undo.clear();
    state.publish({ snoozeUndoCount: 0 });
  }
  /** A split goes on with another pane when its active thread is archived, discarded or detached. */
  function openRemainingPane(data: Workspace) {
    const rest = paneThreads(state.snapshot().panes).flatMap(id => findOpen(data, id) ?? [])[0];
    if (rest) openThread(data, rest.project, rest.thread);
  }
  return async function command(req: Exclude<WorkspaceRequest, { action: "link" }>): Promise<WorkspaceResponse> {
    const { edit, workspace, snapshot } = state;
    const done = { type: "done" } as const;
    switch (req.action) {
      case "welcome": edit(w => { w.welcomeCompleted = true; }); break;
      case "home": edit(w => { w.selectedProject = undefined; }); break;
      case "new": {
        if (req.prompt) {
          const project = req.projectID ? requireProject(workspace(), req.projectID) : undefined;
          await turns.validatePrompt(project, req.prompt);
        }
        return { ...done, threadID: newThread(state, req.projectID, { prompt: req.prompt, fromDraft: req.fromDraft }) };
      }
      case "select":
        edit(w => {
          const { project, thread } = locate(w, req.threadID);
          openThread(w, project, thread);
        });
        break;
      case "attachImages": {
        state.writable(req.threadID);
        await turns.validateMessage(req.threadID, "", req.images);
        const { thread } = state.writable(req.threadID);
        if (thread.composerSubmission || thread.worktreeLaunch || snapshot().threads[thread.id]?.supportsImages === false) {
          throw new Error(t("This thread cannot receive images right now.", "現在このスレッドには画像を添付できません。"));
        }
        const next = appendAttachments(thread.composerAttachments ?? [], req.images);
        edit(w => {
          const target = locate(w, req.threadID);
          target.thread.composerAttachments = next;
          openThread(w, target.project, target.thread);
        });
        break;
      }
      case "arrangePanes": {
        const shown = paneThreads(req.panes);
        if (req.panes && !shown.includes(req.threadID) || [req.threadID, ...shown].some(id => !findOpen(workspace(), id))) {
          throw new Error("The thread is unavailable.");
        }
        state.publish({ panes: req.panes });
        if (selected(workspace()).thread?.id !== req.threadID) edit(w => {
          const { project, thread } = locate(w, req.threadID);
          openThread(w, project, thread);
        });
        break;
      }
      case "rename":
        state.editThread(req.threadID, t => { t.title = req.title; t.titleHistory = { manual: {} }; });
        break;
      case "regenerateTitle":
        await turns.generateTitle(req.threadID, "manual");
        break;
      case "archive":
      case "discard": {
        const { project, thread } = locate(workspace(), req.threadID);
        if (state.busy(thread.id) || thread.worktreeLaunch || thread.sideChats?.some(c => state.busy(c.id))) {
          throw new Error("Wait for this thread and its side chats to finish.");
        }
        if (req.action === "discard" && (!thread.isDraft || thread.composerSubmission || thread.historyModel)) {
          throw new Error("Only unsent drafts can be discarded.");
        }
        await system.closeThread(thread.id);
        edit(w => {
          const next = requireProject(w, project.id);
          if (req.action === "discard") next.conversations = next.conversations.filter(t => t.id !== thread.id);
          else {
            const target = locate(w, thread.id).thread;
            target.archived = req.archived;
            if (target.archived) for (const link of target.linkedPullRequests ?? []) delete link.pendingAutomaticWatch;
          }
          if (next.selectedConversation === thread.id && (req.action === "discard" || req.archived)) {
            next.selectedConversation = next.conversations.find(t => !t.archived)?.id;
            if (w.selectedProject === next.id) openRemainingPane(w);
          }
        });
        break;
      }
      case "convert": {
        const { project } = state.writable(req.threadID);
        if (project.kind !== "scratch" || !folderID(project.path)) throw new Error("The scratch folder is unavailable.");
        edit(w => {
          const p = requireProject(w, project.id);
          p.kind = undefined;
          p.title = locate(w, req.threadID).thread.title;
          // The group stays with the threads that still have no project.
          for (const thread of p.conversations) thread.threadGroupID = undefined;
        });
        break;
      }
      case "row": edit(w => applyRowAction(w, req.threadID, req.operation, now())); break;
      case "move": reorder(state, req.threadID, req.shelf, req.targetID, req.position === "first"); break;
      case "snoozedShelf": edit(w => { w.snoozedShelfExpanded = req.expanded; }); break;
      case "snooze": {
        const previous = locate(workspace(), req.threadID).thread.snoozedUntil;
        edit(w => snoozeThread({ ...snapshot(), workspace: w }, req.threadID, req.until, now()));
        undo.set(req.threadID, { previous, until: req.until });
        state.publish({ snoozeUndoCount: undo.size });
        clearTimeout(expires);
        expires = setTimeout(clearUndo, 5_000);
        expires.unref();
        break;
      }
      case "undoSnooze": {
        if (undo.size) edit(data => {
          for (const project of data.projects) for (const thread of project.conversations) {
            const saved = undo.get(thread.id);
            if (saved && thread.snoozedUntil === saved.until) thread.snoozedUntil = saved.previous;
          }
        });
        clearUndo();
        break;
      }
      case "project": {
        const project = requireProject(workspace(), req.projectID);
        const needsIdle = req.operation === "relink" || req.operation === "detach";
        const folder = req.operation === "relink" ? await system.chooseFolder(project.path) : undefined;
        if (req.operation === "relink" && !folder) return done;
        if (needsIdle) {
          if (project.conversations.some(thread => state.busy(thread.id))) throw new Error("Wait for the project's threads to finish.");
          await Promise.all(project.conversations.map(t => system.closeThread(t.id)));
        }
        edit(w => {
          const p = requireProject(w, project.id);
          switch (req.operation) {
            case "pin": case "unpin":
              p.pinned = req.operation === "pin";
              if (p.kind) for (const other of w.projects) if (other.kind && !other.detached) other.pinned = p.pinned;
              break;
            case "expand": case "collapse": p.sidebarFolderCollapsed = req.operation === "collapse"; break;
            case "detach":
              p.detached = true;
              if (w.selectedProject === p.id) { w.selectedProject = undefined; openRemainingPane(w); }
              break;
            case "attach": p.detached = false; break;
            case "relink": {
              const chosen = projectFolder(folder!);
              if (w.projects.some(q => q.id !== p.id && folderID(q.path) === chosen.id)) throw new Error("This folder is already a project.");
              p.path = chosen.path;
              break;
            }
          }
        });
        break;
      }
      case "reorderProjects": edit(w => {
        const projects = sidebarProjects(w);
        const byID = new Map(projects.map(p => [p.id, p]));
        if (req.projectIDs.length !== projects.length || new Set(req.projectIDs).size !== projects.length ||
          req.projectIDs.some((id, i) => !byID.has(id) || !!byID.get(id)!.pinned !== !!projects[i]!.pinned)) {
          throw new Error(t("The project list changed. Try again.", "プロジェクト一覧が変わりました。もう一度お試しください。"));
        }
        w.projectOrder = req.projectIDs.map(id => projectKey(byID.get(id)!));
      }); break;
      case "scope": edit(w => {
        const ids = new Set(req.projectIDs);
        const scratch = w.projects.some(p => p.kind && ids.has(p.id));
        for (const p of w.projects) p.inSidebarScope = p.kind ? scratch : ids.has(p.id);
      }); break;
      case "group": {
        const groupID = req.id ?? newID();
        edit(w => {
          const groups = w.projectGroups ??= [];
          const projectIDs = req.projectIDs.filter(id => w.projects.some(p => p.id === id && !p.kind));
          const group = { name: req.name, projectIDs, includesScratch: req.includesScratch };
          const existing = groups.find(g => g.id === req.id);
          if (existing) {
            const members = (p: Project) => p.kind ? !!existing.includesScratch : existing.projectIDs.includes(p.id);
            const visible = w.projects.filter(p => !p.detached);
            if (visible.some(members) && visible.every(p => !!p.inSidebarScope === members(p))) {
              for (const p of visible) p.inSidebarScope = p.kind ? group.includesScratch : projectIDs.includes(p.id);
            }
            Object.assign(existing, group);
          } else groups.push({ ...group, id: groupID });
        });
        return { type: "done", groupID };
      }
      case "deleteGroup": edit(w => { w.projectGroups = w.projectGroups?.filter(g => g.id !== req.id); }); break;
      case "toggleGroup":
        edit(w => {
          const group = w.projectGroups?.find(g => g.id === req.id);
          if (group) group.sidebarCollapsed = !group.sidebarCollapsed;
          else if (!req.id) w.ungroupedProjectsCollapsed = !w.ungroupedProjectsCollapsed;
        });
        break;
      case "createThreadGroup": {
        let groupID: string | undefined;
        edit(w => {
          const { project, thread } = locate(w, req.threadID);
          groupID = createThreadGroup(w, project, thread, req.name);
        });
        return { ...done, groupID };
      }
      case "moveToThreadGroup": edit(w => {
        const { project, thread } = locate(w, req.threadID);
        moveToGroup(w, project, thread, req.groupID ?? undefined);
      }); break;
      case "renameThreadGroup": edit(w => { findThreadGroup(w, req.id).name = req.name; }); break;
      case "threadGroup": edit(w => {
        if (req.operation === "delete") ungroupThreads(w, req.id);
        else findThreadGroup(w, req.id).collapsed = req.operation === "collapse";
      }); break;
      case "threadTree": edit(w => {
        const { project, thread } = locate(w, req.threadID);
        if (req.operation === "expand" || req.operation === "collapse") thread.childrenCollapsed = req.operation === "collapse";
        else separateThread(w, project, thread, req.operation === "detach");
      }); break;
      case "mergeBack": {
        const threadID = mergeBack(state, req.threadID);
        edit(w => { const { thread, project } = locate(w, threadID); openThread(w, project, thread); });
        return { ...done, threadID };
      }
      case "newSide": return { ...done, sideChatID: await turns.startSideChat(req.threadID, req.text, req.attachments) };
      case "openPanel":
      case "openSide": await turns.open(req); break;
      case "closeSide":
      case "deleteSide": await turns.closeSide(req.threadID, req.sideChatID, req.action === "deleteSide"); break;
      case "attachSide": turns.attachSideChat(req.threadID, req.sideChatID); break;
      case "quoteThread":
      case "quoteMessages": return quoteMessages(state, turns, req);
      case "removeQuotes": {
        const { thread } = state.writable(req.threadID);
        if (thread.worktreeLaunch || thread.composerSubmission) throw new Error(t("The draft is being sent.", "下書きを送信中です。"));
        state.editThread(req.threadID, draft => {
          const files = draft.composerAttachments?.filter(file => !req.attachmentIDs.includes(file.id) || !file.messageQuote);
          draft.composerAttachments = files?.length ? files : undefined;
        });
        break;
      }
      case "disconnect": {
        if (state.busy(req.threadID)) throw new Error("Wait for the active turn to finish.");
        await turns.connections.close(req.threadID);
        break;
      }
      case "backgroundOutput": {
        const path = state.thread(req.threadID).backgroundTasks?.find(t => t.id === req.taskID)?.outputFile;
        if (!path?.startsWith("/") || !path.endsWith(".output")) throw new Error("Task output unavailable.");
        const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const info = await file.stat();
          if (!info.isFile()) throw new Error("Task output unavailable.");
          const start = Math.max(0, info.size - 262144);
          const data = Buffer.alloc(info.size - start);
          const { bytesRead } = await file.read(data, 0, data.length, start);
          const lines = stripVTControlCharacters(data.toString("utf8", 0, bytesRead)).split(/\r?\n/);
          if (start && lines.length > 1) lines.shift();
          return { type: "output", text: lines.slice(-400).map(line => line.split("\r").at(-1)).join("\n") };
        } finally { await file.close(); }
      }
      case "stopBackground": turns.connections.get(req.threadID)?.stopBackgroundWork(); break;
      case "stopChild": await system.stopChild(req.threadID); break;
      case "worktree": await system.worktree(req.threadID, req.choice); break;
      case "external": await system.openExternal(req.url); break;
      case "copy": await system.copy(req.text); break;
      case "openFolder": await system.openFolder(req.threadID, req.editor); break;
      case "saveDraftFile": {
        const { thread } = locate(workspace(), req.threadID);
        const file = req.sideChatID
          ? thread.sideChats?.find(item => item.id === req.sideChatID)?.attachments?.find(item => item.id === req.attachmentID)
          : thread.composerAttachments?.find(item => item.id === req.attachmentID)
            ?? thread.queuedMessages?.flatMap(item => item.attachments ?? []).find(item => item.id === req.attachmentID);
        if (!file || (!file.storedFile && file.payload?.mimeType !== "text/plain")) throw new Error("Draft attachment unavailable.");
        const name = basename(file.name);
        await system.saveFile(!name || name === "." || name === ".." ? "Attachment" : name,
          file.storedFile ?? Buffer.from(file.payload!.data, "base64"));
        break;
      }
      case "attachment": {
        const file = turns.sentAttachment(req, req.messageID, req.attachmentID);
        const value = file && !file.storedFile && await turns.attachment(req, req.messageID, req.attachmentID);
        const payload = value ? attachmentPayloadSchema.parse(value) : undefined;
        if (req.save && file && (payload || file.storedFile)) {
          const name = basename(file.name);
          await system.saveFile(!name || name === "." || name === ".." ? "Attachment" : name,
            file.storedFile ?? Buffer.from(payload!.data, "base64"));
        }
        return { type: "attachment", payload };
      }
      case "widget": {
        const { project, thread } = locate(workspace(), req.threadID);
        const id = req.sideChatID ?? thread.id;
        const widget = state.thread(id).messages.find(m => m.widget?.id.toUpperCase() === req.widgetID);
        if (!widget?.widget || (req.sideChatID && !thread.sideChats?.some(c => c.id === id))) throw new Error("Widget unavailable.");
        const root = WorkspaceDirectory.open(state.store.root);
        try {
          const side = req.sideChatID ? ["side-chats", id] : [];
          const bytes = root.within(["sessions", project.id, thread.id, ...side, "visualizations"], directory =>
            directory.read(req.widgetID + ".html"));
          return { type: "widget", html: bytes?.toString("utf8") };
        } finally { root.close(); }
      }
      case "search": {
        const generation = ++searchGeneration;
        const query = req.query.toLowerCase();
        const hits: MessageHit[] = [];
        const current = selected(workspace()).thread?.id;
        const wanted = req.threadIDs && new Set(req.threadIDs);
        const ids = workspace().projects.filter(p => !p.detached).flatMap(p => p.conversations)
          .filter(t => (!wanted || wanted.has(t.id)) && !t.archived && !t.providerSubagent).sort((a,b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0))
          .map(t => t.id);
        for (const id of new Set(current && ids.includes(current) ? [current, ...ids] : ids)) {
          if (generation !== searchGeneration || hits.length >= 30) break;
          const messages = await turns.history(id).catch(() => []);
          for (const m of messages.toReversed()) {
            const index = m.text.toLowerCase().indexOf(query);
            if (index >= 0) hits.push({ threadID: id, messageID: m.id, excerpt: m.text.slice(Math.max(0, index - 36), index + query.length + 60) });
            if (hits.length >= 30) break;
          }
        }
        return { type: "matches", hits };
      }
      case "dismissError": state.publish({ error: undefined }); break;
    }
    return done;
  };
}
