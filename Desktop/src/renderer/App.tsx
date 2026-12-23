import { SidebarUpdateButton } from "../update/SidebarUpdateButton";
import type { UpdateAction } from "../update/updater";
import { updateControl, updateFailure } from "../update/view";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { actionError } from "../ui/actionError";
import { lazy, Suspense, useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { PanelLeftOpen, X } from "lucide-react";
import type { Desktop, MenuCommand, Startup } from "../bridge";
import { Button } from "../ui/button";
import { ChatDialog } from "../chat/ChatDialog";
import { ImageInbox, useImageInbox } from "../capture/ImageInbox";
import { MessageQuotes } from "../chat/MessageQuote";
import { dispatchChatShortcut } from "../chat/shortcuts";
import { flushComposerEdits } from "../chat/useDraft";
import { date, findOpen, selected, type Conversation, type Project } from "../domain";
import { flushFileEdits } from "../files/drafts";
import { openGitBranchPicker, openGitWorkspacePicker } from "../git/GitWorkspacePicker";
import { parseGithubLocation } from "../github/contract";
import { t } from "../i18n";
import { CommandPalette } from "../keys/CommandPalette";
import type { KeybindingState, KeyCommand } from "../keys/contract";
import type { PaletteAction, PaletteMode } from "../keys/palette";
import { KeybindingProvider, useKeybindings } from "../keys/useKeybindings";
import { PromptLinkReview } from "../links/PromptLinkReview";
import { layOutPanes, paneThreads, removePane, type PaneBox, type PaneTree } from "../panes";
import type { LinkEvent, LinkState } from "../links/contract";
import { SidebarProviderLimits } from "../providers/LimitIndicators";
import type { DeviceSettings, SettingsPage } from "../settings/contract";
import { settingsSearchRows } from "../settings/navigation";
import { WordWrapDefault } from "../settings/wordWrap";
import { stageAppearance } from "../settings/stage";
import { adjacentSidebarRow, Sidebar, sidebarProjects, startSidebarThread } from "../sidebar/Sidebar";
import ScheduledTasks from "../tasks/Tasks";
import { TerminalCloseDialog } from "../terminal/TerminalDrawer";
import type { TerminalEvent, TerminalRequest } from "../terminal/contract";
import { AddProject } from "../workspace/AddProject";
import { Panes } from "./Panes";
import { usePanels, type Panel } from "./panels";
import type { Destination } from "./Preferences";
import { RightPanel } from "./RightPanel";
import { Home, usePaneWidth, Welcome } from "./start";
import { canUseTerminal, ThreadPane } from "./ThreadPane";

const Preferences = lazy(() => import("./Preferences").then(({ Preferences }) => ({ default: Preferences })));

type Props = { bridge: Desktop; startup: Extract<Startup, { status: "ready" }>; device: DeviceSettings };
type Visit = { entries: (string | undefined)[]; at: number };

function useVisits(id?: string) {
  const [visits, set] = useState<Visit>({ entries: [id], at: 0 });
  useEffect(() => {
    set(history => history.entries[history.at] === id ? history : {
      entries: [...history.entries.slice(0, history.at + 1), id], at: history.at + 1,
    });
  }, [id]);
  return { visits, set };
}

export function App({ bridge: raw, startup, device }: Props) {
  const { snapshot, machine } = startup;
  const { project, thread } = selected(snapshot.workspace);
  const threadID = thread?.id;
  const panes: PaneTree | undefined = snapshot.panes ?? threadID;
  const { visits, set: setVisits } = useVisits(threadID);
  const [settings, setSettings] = useState<Destination>();
  const [tasksPage, setTasksPage] = useState<{ taskID?: string }>();
  const [welcome, setWelcome] = useState(!snapshot.workspace.welcomeCompleted && !snapshot.workspace.projects.length);
  const [starting, setStarting] = useState(false);
  const [sidebar, setSidebar] = useState(true);
  const [palette, setPalette] = useState<PaletteMode>();
  const [adding, setAdding] = useState<"folder" | "pi">();
  const [link, setLink] = useState<LinkState>({});
  const [keys, setKeys] = useState<KeybindingState>();
  const [details, setDetails] = useState<string>();
  const [dragged, setDragged] = useState<string>();
  // The pane the user last went to by clicking or typing in it, rather than from the sidebar or a shortcut.
  const [entered, setEntered] = useState<{ id: string; composer: boolean }>();
  const [viewport, setViewport] = useState(() => ({ width: window.innerWidth, height: window.innerHeight }));
  useEffect(() => {
    const resize = () => setViewport({ width: window.innerWidth, height: window.innerHeight });
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  useEffect(() => {
    if (!dragged) return;
    // A row or header that disappears during its drag never reports the end of it.
    const end = () => setDragged(undefined);
    window.addEventListener("pointerdown", end);
    return () => window.removeEventListener("pointerdown", end);
  }, [dragged]);
  const [message, setMessage] = useState<{ id: string; thread: string }>();
  const [terminals, setTerminals] = useState<ReadonlySet<string>>(new Set());
  const showTerminal = useCallback((id: string, open: boolean) => setTerminals(current => {
    if (current.has(id) === open) return current;
    const next = new Set(current);
    if (open) next.add(id);
    else next.delete(id);
    return next;
  }), []);
  const hasOpenTerminal = (thread?: Conversation) => !!thread && canUseTerminal(thread) && terminals.has(thread.id);
  const terminalOpen = hasOpenTerminal(thread);
  const [error, setError] = useState<string>();
  const [quitError, setQuitError] = useState<string>();
  const [closingTerminal, setClosingTerminal] = useState<{ threadID: string; panel: Extract<Panel, { kind: "terminal" }> }>();
  useEffect(() => setClosingTerminal(undefined), [threadID]);
  const finishing = useRef(false);
  const [menu, setMenu] = useState(false);
  const conversation = useRef<HTMLElement>(null);
  const inbox = useImageInbox(raw);
  const [focusDraft, setFocusDraft] = useState<string>();
  const panels = usePanels(threadID);
  const left = usePaneWidth("sidebarWidth", 256, 254, Math.max(256, viewport.width - 640));
  const workspaceWidth = viewport.width - (sidebar ? left.width + 1 : 0);
  const right = usePaneWidth("rightPanelWidth", 540, 360, Math.max(360, Math.min(viewport.width * .7, workspaceWidth - 360)));
  const showRight = !tasksPage && (panels.open || menu);
  const overlay = viewport.width <= 980;
  const maximized = !!(panels.maximized && showRight && !overlay);
  const chatWidth = workspaceWidth - (showRight && !overlay ? right.width : 0);
  const [installing, setInstalling] = useState(false);
  const blocked = !!(installing || closingTerminal || quitError || adding || link.review || link.error || settings || palette || welcome || inbox.batch);
  useEffect(() => {
    if (!focusDraft || focusDraft !== threadID || blocked) return;
    if (maximized || (overlay && showRight)) {
      setMenu(false); panels.hide();
      return;
    }
    conversation.current?.querySelector<HTMLElement>("[data-composer-surface] [role=textbox]")?.focus({ preventScroll: true });
    setFocusDraft(undefined);
  }, [focusDraft, threadID, blocked, maximized, overlay, showRight, panels]);
  const report = useCallback((reason: unknown) => {
    setError(actionError(reason));
  }, []);

  const [update, setUpdate] = useState(startup.update);
  // Only a step the user started reports its failure; the background check stays quiet.
  const updateStep = useRef({ status: startup.update?.status, manual: false });
  useEffect(() => raw.update ? raw.on("update", next => {
    const { status, manual } = updateStep.current;
    updateStep.current = { status: next.status, manual: manual && (next.status === "checking" || next.status === "downloading") };
    setUpdate(next);
    const failure = manual && updateFailure(status, next);
    if (failure) setError(failure);
  }) : undefined, [raw]);
  const startUpdate = (action: UpdateAction) => {
    updateStep.current.manual = true;
    void raw.update?.(action).catch(report);
  };
  const control = update && raw.update ? updateControl(update) : undefined;
  const runUpdate = (action: UpdateAction) => {
    if (action === "install") setInstalling(true);
    else startUpdate(action);
  };

  const bridge = useMemo<Desktop>(() => ({
    ...raw,
    async workspace(request) {
      if (["home", "new", "select", "arrangePanes", "archive", "discard", "project", "mergeBack", "closeSide", "deleteSide", "convert",
        "quoteMessages", "quoteThread", "removeQuotes", "attachImages"].includes(request.action)) {
        await flushComposerEdits();
      }
      if (["archive", "discard", "project"].includes(request.action) || (request.action === "new" && request.fromDraft)) await flushFileEdits();
      const response = await raw.workspace(request);
      // Selecting the current thread or reusing a draft may leave the selection IDs unchanged.
      if (request.action === "select" || request.action === "new" || request.action === "home") setTasksPage(undefined);
      return response;
    },
    async project(request) {
      if (!["catalog", "scanPi", "cancelClone"].includes(request.op)) await flushComposerEdits();
      return raw.project(request);
    },
    async link(request) {
      if (["open", "openClipboard", "reopen", "scratch", "project", "clone", "checkout", "openPullRequestThread"].includes(request.action)) {
        await flushComposerEdits();
      }
      return raw.link(request);
    },
    async git(request) {
      if (["setWorkspace", "switchBranch", "createBranch", "pull", "commit", "run", "stage"].includes(request.action)) {
        await flushFileEdits(request.threadID);
      }
      return raw.git(request);
    },
  }), [raw]);

  const actions = {
    showTasks(taskID?: string) {
      setMenu(false);
      setDetails(undefined);
      setTasksPage({ taskID });
    },
    closeTasks() { setTasksPage(undefined); },
    toggleTasks() {
      if (tasksPage && !tasksPage.taskID) actions.closeTasks();
      else actions.showTasks();
    },
    settings(page: SettingsPage = "general", projectID?: string, anchor?: string, providerID?: string) {
      if (page === "scheduled-tasks" && anchor && snapshot.workspace.automationTasks?.some(task => task.id === anchor)) {
        actions.showTasks(anchor);
        return;
      }
      setSettings({ page, projectID, anchor, providerID });
    },
    add() { setAdding("folder"); },
    toggleSidebar() { setSidebar(visible => !visible); },
    palette(mode?: "newThread" | "scratch") {
      if (mode === "scratch") actions.create(null);
      else setPalette(mode === "newThread" ? "projects" : "default");
    },
    create(projectID: string | null) {
      setWelcome(false);
      void bridge.workspace({ action: "new", projectID }).catch(report);
    },
    openThread(id: string) {
      setSettings(undefined);
      setWelcome(false);
      void bridge.workspace({ action: "select", threadID: id }).catch(report);
    },
    /** Goes to a pane the user is working in. */
    enter(id: string, target?: Element) {
      const composer = !!target?.closest("[data-composer-surface]");
      if (id !== threadID) {
        setEntered({ id, composer });
        void bridge.workspace({ action: "select", threadID: id }).catch(report);
      } else if (composer && entered?.id === id && !entered.composer) setEntered({ id, composer });
    },
    arrange(tree: PaneTree, id: string) {
      void bridge.workspace({ action: "arrangePanes", panes: typeof tree === "string" ? undefined : tree, threadID: id }).catch(report);
    },
    closePane(id: string) {
      const rest = panes && removePane(panes, id);
      if (rest && threadID) actions.arrange(rest, id === threadID ? paneThreads(rest)[0]! : threadID);
    },
    showIn(id: string, panel: Panel) {
      actions.closeTasks();
      setMenu(false);
      actions.enter(id);
      panels.showFor(id, panel);
    },
    navigate(offset: number) {
      for (let at = visits.at + offset; at >= 0 && at < visits.entries.length; at += offset) {
        const id = visits.entries[at];
        if (id && !snapshot.workspace.projects.some(p => !p.detached && p.conversations.some(c => c.id === id && !c.archived))) continue;
        setVisits({ ...visits, at });
        if (id) actions.openThread(id);
        else void bridge.workspace({ action: "home" }).catch(report);
        return;
      }
    },
    linkedItems(id: string) {
      actions.closeTasks();
      if (id !== threadID) actions.openThread(id);
      panels.showFor(id, { kind: "github" });
    },
    openPullRequest(id: string, url: string) {
      const location = parseGithubLocation(url);
      if (!location || !device.pullRequestLinksOpenInApp) {
        void bridge.workspace({ action: "external", url }).catch(report);
        return;
      }
      actions.closeTasks();
      if (id !== threadID) actions.openThread(id);
      panels.showFor(id, { kind: "github", location });
    },
    show(panel: Panel) { if (threadID) actions.showIn(threadID, panel); },
    newPanel(panel: Panel) {
      if (!threadID) return;
      setMenu(false);
      if (panel.kind === "terminal") {
        const next = panels.terminal();
        void bridge.terminal({ kind: "open", threadID, surface: next.surface }).then(() => panels.show(next)).catch(report);
      } else if (panel.kind === "side" && !panel.id) {
        void bridge.workspace({ action: "newSide", threadID, text: "", attachments: [] }).then(result => {
          if (result.type === "done" && result.sideChatID) panels.show({ kind: "side", id: result.sideChatID });
        }).catch(report);
      } else panels.show(panel);
    },
    closeTab(panel: Panel, confirmed = false) {
      if (!threadID) return;
      if (panel.kind === "terminal") {
        if (device.confirmTerminalClose && !confirmed) {
          setClosingTerminal({ threadID, panel });
          return;
        }
        void bridge.terminal({ kind: "closeSurface", threadID, surface: panel.surface }).catch(report);
      }
      if (panel.kind === "side") {
        void bridge.workspace({ action: "closeSide", threadID, sideChatID: panel.id }).then(() => panels.close(panel)).catch(report);
      } else panels.close(panel);
    },
    terminal(request: TerminalRequest) {
      void bridge.terminal(request).then(result => {
        if (result.kind === "state" && !("surface" in request && request.surface)) showTerminal(request.threadID, result.state.open);
      }).catch(report);
    },
    findBrowser() {
      if (!threadID) return;
      void bridge.browser({ type: "state", threadID }).then(async response => {
        if (response.type === "state" && response.state.selectedTabID) {
          await bridge.browser({ type: "action", threadID, tabID: response.state.selectedTabID, action: "openFind" });
        }
      }).catch(report);
    },
    welcome() {
      void flushComposerEdits().then(() => {
        actions.closeTasks();
        setWelcome(true);
        setSettings(undefined);
      }).catch(report);
    },
    async revealTerminal(id: string) {
      actions.closeTasks();
      setMenu(false);
      const terminal = panels.terminalFor(id);
      const drawer = await bridge.terminal({ kind: "state", threadID: id });
      if (!terminal || drawer.kind === "state" && drawer.state.open) {
        await bridge.terminal({ kind: "open", threadID: id });
      } else {
        await bridge.terminal({ kind: "open", threadID: id, surface: terminal.surface });
        panels.showFor(id, terminal);
      }
    },
  };
  async function saveAndClose(retry = false) {
    if (finishing.current) return;
    finishing.current = true;
    try {
      await Promise.all([flushComposerEdits(retry ? "retryQuit" : "quit"), flushFileEdits()]);
      setQuitError(undefined);
      bridge.finishClose(true);
    } catch (reason) {
      setQuitError(reason instanceof Error ? reason.message : String(reason));
      bridge.finishClose(false);
    } finally { finishing.current = false; }
  }

  const onLink = useEffectEvent((event: LinkEvent) => {
    if (event.type === "settings") actions.settings(event.page, event.projectID, event.anchor);
    else setLink(event.state);
  });
  const onMenu = useEffectEvent((command: MenuCommand) => {
    switch (command) {
      case "about": case "appearance": return actions.settings(command);
      case "settings": return actions.settings();
      case "addProject": return actions.add();
      case "welcome": return actions.welcome();
      case "openClipboard": void bridge.link({ action: "openClipboard" }).catch(report); return;
      case "reload": window.location.reload(); return;
      case "close":
        if (settings) return setSettings(undefined);
        if (tasksPage) return actions.closeTasks();
        if (panels.visible) return actions.closeTab(panels.visible);
        if (panels.open) return panels.hide();
        if (terminalOpen && threadID) return actions.terminal({ kind: "hide", threadID });
        if (snapshot.panes && threadID) return actions.closePane(threadID);
        break;
      case "shutdown": break;
    }
    void saveAndClose(!!quitError);
  });
  const subscribeTerminal = useCallback((fn: (event: TerminalEvent) => void) => bridge.on("terminal", fn), [bridge]);
  useEffect(() => {
    const links = bridge.on("link", event => onLink(event));
    const keyChanges = bridge.on("keys", event => setKeys(event.state));
    const menus = bridge.on("menu", event => onMenu(event));
    void bridge.link({ action: "state" }).then(response => { if (response.type === "state") setLink(response.state); }).catch(report);
    void bridge.keys({ action: "read" }).then(result => setKeys(result.state)).catch(report);
    return () => { links(); keyChanges(); menus(); };
  }, [bridge, report]);
  useEffect(() => {
    setDetails(current => current === threadID ? current : undefined);
    setEntered(current => current?.id === threadID ? current : undefined);
    setMenu(false);
    setTasksPage(undefined);
    if (threadID && snapshot.workspace.projects.length) setWelcome(false);
  }, [threadID, project?.id]);
  useEffect(() => {
    if (!error) return;
    const handle = setTimeout(() => setError(undefined), 6500);
    return () => clearTimeout(handle);
  }, [error]);

  function paletteAction(action: PaletteAction) {
    switch (action.kind) {
      case "settings": return actions.settings(action.page, action.projectID, action.keybinding ?? action.anchor);
      case "thread": return actions.openThread(action.threadID);
      case "newThread": return actions.create(action.projectID);
      case "addProject": return actions.add();
      case "home": void bridge.workspace({ action: "home" }).catch(report); return;
      case "project": {
        const p = snapshot.workspace.projects.find(p => p.id === action.projectID);
        if (p?.selectedConversation) actions.openThread(p.selectedConversation);
        else actions.create(action.projectID);
        return;
      }
      case "message":
        setMessage({ id: action.messageID, thread: action.threadID });
        return actions.openThread(action.threadID);
      case "file":
        actions.closeTasks();
        if (threadID !== action.threadID) actions.openThread(action.threadID);
        return panels.showFor(action.threadID, { kind: "files", location: { path: action.path, line: action.line } });
      case "findThread":
        actions.closeTasks();
        if (action.threadID !== threadID) actions.openThread(action.threadID);
        requestAnimationFrame(() => dispatchChatShortcut("find"));
        return;
      case "findBrowser": return actions.findBrowser();
      case "pinProject": void bridge.workspace({ action: "project", operation: action.pinned ? "pin" : "unpin", projectID: action.projectID }).catch(report);
    }
  }

  const keyContext = {
    terminalOpen: !tasksPage && terminalOpen, rightPanelOpen: showRight, previewOpen: !tasksPage && panels.visible?.kind === "browser",
    usagePageOpen: settings?.page === "usage",
    turnRunning: !!threadID && snapshot.threads[threadID]?.phase === "running",
    composerRequiresModifier: device.sendShortcut === "mod-enter",
  };
  function onCommand(command: KeyCommand): boolean {
    if (tasksPage && (command.startsWith("composer.") || command === "chat.find" || command === "preview.find")) return false;
    switch (command) {
      case "sidebar.toggle": actions.toggleSidebar(); return true;
      case "navigation.back": actions.navigate(-1); return true;
      case "navigation.forward": actions.navigate(1); return true;
      case "commandPalette.toggle": setPalette("default"); return true;
      case "filePicker.toggle": setPalette("files"); return true;
      case "projectSearch.toggle": setPalette("contents"); return true;
      case "usage.open": if (settings?.page === "usage") setSettings(undefined); else actions.settings("usage"); return true;
      case "chat.new": case "chat.newLocal":
        void startSidebarThread(snapshot, bridge.workspace, actions.palette,
          { inCurrentProject: command === "chat.newLocal", source: "shortcut" }).catch(report); return true;
      case "chat.newWithoutProject": actions.create(null); return true;
      case "chat.find": return dispatchChatShortcut("find");
      case "composer.stash": return dispatchChatShortcut("stash");
      case "composer.sendAlternate": return dispatchChatShortcut("sendAlternate");
      case "preview.find": actions.findBrowser(); return true;
    }
    if (command === "thread.previous" || command === "thread.next" || command.startsWith("thread.jump.")) {
      const row = adjacentSidebarRow(snapshot, command === "thread.previous" ? "previous"
        : command === "thread.next" ? "next" : Number(command.split(".").at(-1)));
      if (row) actions.openThread(row.thread.id);
      return true;
    }
    if (tasksPage || !threadID || !thread) return false;
    if (command.startsWith("terminal.") && !canUseTerminal(thread)) return false;
    switch (command) {
      case "terminal.toggle": actions.terminal({ kind: "toggle", threadID }); return true;
      case "terminal.new": actions.terminal({ kind: "new", threadID }); return true;
      case "terminal.split": case "terminal.splitVertical":
        actions.terminal({ kind: "split", threadID, direction: command === "terminal.split" ? "horizontal" : "vertical" });
        return true;
      case "terminal.previous": case "terminal.next":
        actions.terminal({ kind: "cycle", threadID, offset: command === "terminal.previous" ? -1 : 1 }); return true;
      case "threadPanel.toggle": setDetails(current => current === threadID ? undefined : threadID); return true;
      case "rightPanel.toggle": panels.toggle(); return true;
      case "rightPanel.new": setMenu(open => !open); return true;
      case "rightPanel.close":
        if (panels.visible) { actions.closeTab(panels.visible); return true; }
        if (panels.open) { panels.hide(); return true; }
        // Its shortcut would otherwise go on to close the whole window.
        if (snapshot.panes) { actions.closePane(threadID); return true; }
        return false;
      case "diff.toggle":
        if (panels.visible?.kind === "changes") panels.hide();
        else actions.show({ kind: "changes" });
        return true;
      case "composer.branch": openGitBranchPicker(threadID); return true;
      case "composer.workspace": openGitWorkspacePicker(threadID); return true;
      case "thread.copyReference": void bridge.link({ action: "copyThread", threadID }).catch(report); return true;
      case "thread.pin":
        void bridge.workspace({ action: "row", operation: thread.shelf === "pinned" ? "unpin" : "pin", threadID }).catch(report);
        return true;
      case "pullRequest.copyNumber": {
        const url = thread.linkedPullRequests?.[0]?.reference;
        const number = url && parseGithubLocation(url)?.ref.number;
        if (number) void bridge.workspace({ action: "copy", text: String(number) }).catch(report);
        return true;
      }
      default: return false;
    }
  }
  useKeybindings({ state: keys, context: keyContext, blocked: blocked && settings?.page !== "usage", onCommand });
  const searchMessages = useCallback(async (query: string, threadIDs: string[]) => {
    const result = await bridge.workspace({ action: "search", query, threadIDs });
    return result.type === "matches" ? result.hits : [];
  }, [bridge]);
  const projects = sidebarProjects(snapshot.workspace);
  const conversationProps = (project: Project, thread: Conversation) => ({ bridge, snapshot, project, thread, device, report,
    settings: actions.settings, openThread: actions.openThread, show: (panel: Panel) => actions.showIn(thread.id, panel) });
  const target = project && thread ? conversationProps(project, thread) : undefined;
  const boxes = target && panes ? layOutPanes(panes).panes : [];
  const inlineDetails = (id: string) => {
    const box = boxes.find(pane => pane.id === id)?.box;
    return details === id && !!box && chatWidth * box.width >= 1012 && viewport.height * box.height >= 236;
  };
  function threadPane(id: string, { left, top, height }: PaneBox) {
    const owner = findOpen(snapshot.workspace, id);
    if (!owner) return;
    const active = id === threadID;
    const target = conversationProps(owner.project, owner.thread);
    const show = target.show;
    // The window controls and the button that shows the sidebar belong in the top left corner.
    const corner = !left && !top;
    return <ThreadPane container={active ? conversation : undefined} subscribeTerminal={subscribeTerminal}
      showTerminal={showTerminal} outerHeight={viewport.height * (1 - height)}
      split={snapshot.panes && { close: () => actions.closePane(id), onDrag: setDragged }}
      conversation={{ ...target, background: !active, focusComposer: active && (!snapshot.panes || entered?.id !== id || entered.composer),
        addProject: actions.add, draftProjectLocked: hasOpenTerminal(owner.thread) || !!panels.terminalFor(id),
        findMessageID: message?.thread === id ? message.id : undefined }}
      header={{ ...target, machine, editors: startup.editors, onReportError: report, onOpenSettings: actions.settings,
        onOpenFile: path => show({ kind: "files", location: { path } }),
        onOpenLinkedItem: link => actions.openPullRequest(id, link.reference),
        onOpenSideChat: sideChatID => show({ kind: "side", id: sideChatID }),
        onOpenChildThread: (child, flipped) => {
          if ((device.sideThreadOpenTarget === "main") !== flipped || boxes.some(pane => pane.id === child)) actions.openThread(child);
          else show({ kind: "thread", id: child });
        },
        onSurface: kind => show(kind === "linkedItems" ? { kind: "github" } : { kind }),
        inlineDetails: inlineDetails(id), detailsOpen: details === id, onDetailsOpenChange: open => {
          setDetails(open ? id : undefined);
          if (open) actions.enter(id);
        },
        sidebarCollapsed: !sidebar && corner, onToggleSidebar: actions.toggleSidebar, onFind: () => dispatchChatShortcut("find"),
        terminalOpen: hasOpenTerminal(owner.thread), rightPanelOpen: active && showRight, panelControlsMoved: active && showRight,
        onToggleTerminal: () => {
          actions.enter(id);
          actions.terminal({ kind: "toggle", threadID: id });
        },
        onToggleRightPanel: () => {
          if (active) return panels.toggle();
          actions.enter(id);
          panels.openFor(id);
        } }} />;
  }
  return <KeybindingProvider state={keys} context={keyContext}>
    <title>{[thread?.title, project?.kind ? undefined : project?.title, startup.name].filter(Boolean).join(" – ")}</title>
    <WordWrapDefault value={device.wordWrap}>
    <MessageQuotes workspace={snapshot.workspace} invoke={bridge.workspace} openThread={actions.openThread} report={report}
      previousID={visits.entries[visits.at - 1]}>
    <div className="hvc-layout" data-sidebar={sidebar} data-panel={showRight} data-welcome={welcome} {...inbox.handlers}>
      {inbox.over && <div className="pointer-events-none fixed inset-1 z-50 grid place-items-center rounded-xl border-2 border-dashed border-(--link) bg-background/85">
        <span className="text-sm font-medium">{t("Drop to choose a thread", "ドロップして添付先を選択")}</span>
      </div>}
      {inbox.batch && <ImageInbox key={inbox.batch.id} batch={inbox.batch} snapshot={snapshot} bridge={bridge}
        dismiss={inbox.dismiss} attached={id => {
          setSettings(undefined); setPalette(undefined); setWelcome(false); setTasksPage(undefined); setDetails(undefined);
          setEntered({ id, composer: true }); setFocusDraft(id);
        }} />}
      {sidebar && !welcome && <>
        <div className="hvc-left" style={{ width: left.width }}>
          <Sidebar appName={startup.name} snapshot={snapshot} invoke={bridge.workspace} chatInvoke={bridge.chat} gitInvoke={bridge.git} settingsInvoke={bridge.settings}
            addProject={actions.add} openSettings={actions.settings} commandPalette={actions.palette} toggleSidebar={actions.toggleSidebar}
            startCapture={() => void bridge.startCapture().catch(report)}
            openLinkedItems={actions.linkedItems} openPullRequest={actions.openPullRequest}
            update={update && raw.update && <SidebarUpdateButton state={update} invoke={runUpdate}
              openExternal={url => { void raw.workspace({ action: "external", url }).catch(report); }} />}
            hostLabel={machine} stage={stageAppearance(device, startup.version)}
            accountRings={<SidebarProviderLimits invoke={bridge.provider} preferences={snapshot.workspace.providers} sidebarLimits={device.sidebarLimits}
              onChooseLimits={() => actions.settings("appearance", undefined, "sidebar-limits")}
              lastActivity={thread?.lastActiveAt && date(thread.lastActiveAt).valueOf()}
              onOpenUsage={() => actions.settings("usage", undefined, "limits")} />}
            openTerminal={id => { void actions.revealTerminal(id).catch(report); }}
            browserBack={() => actions.navigate(-1)} browserForward={() => actions.navigate(1)}
            canGoBack={visits.at > 0} canGoForward={visits.at < visits.entries.length - 1}
            onThreadDrag={setDragged} blocked={blocked} toggleScheduledTasks={actions.toggleTasks} closeScheduledTasks={tasksPage && actions.closeTasks}
            onProjectDrop={async files => {
              for (const path of bridge.droppedPaths(files)) await bridge.project({ op: "addFolder", path });
            }} />
        </div>
        {left.divider(1)}
      </>}
      {tasksPage && <main className="hvc-main">
        <ScheduledTasks snapshot={snapshot} invoke={bridge.tasks} provider={bridge.provider} openThread={actions.openThread}
          preferredProject={project?.id} taskID={tasksPage.taskID}
          navigation={{ select: actions.showTasks, showSidebar: sidebar ? undefined : actions.toggleSidebar }} />
      </main>}
      {welcome ? <Welcome appName={startup.name} login={() => actions.settings("model", undefined, undefined, "pi:openai-codex")}
        discover={() => setAdding("pi")} busy={starting} start={() => {
          setStarting(true);
          void bridge.workspace({ action: "welcome" }).then(() => setWelcome(false)).catch(report).finally(() => setStarting(false));
        }} />
        : target && panes ? <>
          <Panes panes={panes} active={target.thread.id} dragged={dragged} hidden={!!tasksPage || maximized}
            content={Object.fromEntries(boxes.map(({ id, box }) => [id, threadPane(id, box)]))}
            arrange={actions.arrange} onEnter={actions.enter} />
          {showRight && !overlay && !maximized && right.divider(-1)}
          {showRight && overlay && <div className="hvc-panel-scrim" onClick={() => { setMenu(false); panels.hide(); }} />}
          <div className="hvc-panel-slot" hidden={!showRight} data-maximized={maximized} style={{ width: right.width - 1 }}>
            <RightPanel {...target} key={target.thread.id} miniContainer={conversation} panels={panels}
              suspended={!!tasksPage || blocked || !!dragged || (details === threadID && !inlineDetails(target.thread.id))}
              quiet={entered?.id === threadID} closeTab={actions.closeTab} newPanel={actions.newPanel}
              openMenu={menu} setOpenMenu={setMenu} canMaximize={!overlay} terminalOpen={terminalOpen}
              toggleTerminal={canUseTerminal(thread) ? () => {
                if (maximized) panels.toggleMaximized();
                actions.terminal({ kind: "toggle", threadID: target.thread.id });
              } : undefined} />
          </div>
        </> : <div className="hvc-main" hidden={!!tasksPage}>
          <div className="hvc-chrome">{!sidebar && <button className="icon" onClick={actions.toggleSidebar}
            title={t("Show sidebar", "サイドバーを表示")}><PanelLeftOpen size={16} /></button>}</div>
          <Home projects={projects} add={actions.add} create={actions.create} />
        </div>}
      {settings && <Suspense fallback={null}><Preferences update={control && { ...control.about, disabled: control.disabled, check: () => runUpdate(control.action) }} startup={startup} desktop={bridge} device={device} destination={settings}
        keys={keys} onNavigate={setSettings} close={() => setSettings(undefined)} welcome={actions.welcome} openThread={actions.openThread} /></Suspense>}
      {installing && control && <ConfirmDialog destructive={false} title={control.confirm}
        description={t("Any running tasks will be interrupted. Make sure you're ready before continuing.",
          "実行中のタスクはすべて中断されます。準備ができていることを確認してから続行してください。")}
        cancel={() => setInstalling(false)} confirm={() => { setInstalling(false); startUpdate("install"); }} />}
      {closingTerminal && closingTerminal.threadID === threadID && <TerminalCloseDialog
        cancel={() => setClosingTerminal(undefined)}
        close={() => { setClosingTerminal(undefined); actions.closeTab(closingTerminal.panel, true); }} />}
      {adding && <AddProject invoke={bridge.project} initialMode={adding} onClose={() => setAdding(undefined)} />}
      {palette && <CommandPalette mode={palette} snapshot={snapshot} state={keys}
        context={{ browserFind: panels.visible?.kind === "browser", settings: settingsSearchRows() }}
        close={() => setPalette(undefined)} onAction={paletteAction} fileInvoke={bridge.files} searchMessages={searchMessages} />}
      <PromptLinkReview state={link} invoke={bridge.link} />
      {quitError && <ChatDialog title={t("Could not save changes", "変更を保存できませんでした")} onClose={() => setQuitError(undefined)}
        actions={<>
          <Button type="button" variant="outline" onClick={() => setQuitError(undefined)}>{t("Keep editing", "編集を続ける")}</Button>
          <Button type="button" onClick={() => void saveAndClose(true)}>{t("Retry and Close", "再試行して閉じる")}</Button>
        </>}>
        <p role="alert">{quitError}</p>
        <p>{t("The window will stay open until your changes are saved.", "変更を保存できるまでウィンドウを開いたままにします。")}</p>
      </ChatDialog>}
      {(error || snapshot.error) && <div className="hvc-toast" role="alert">
        {error ?? snapshot.error}
        <button className="icon" aria-label={t("Dismiss", "閉じる")} onClick={() => {
          setError(undefined);
          if (snapshot.error) void bridge.workspace({ action: "dismissError" });
        }}><X size={15}/></button>
      </div>}
    </div>
    </MessageQuotes>
    </WordWrapDefault>
  </KeybindingProvider>;
}
