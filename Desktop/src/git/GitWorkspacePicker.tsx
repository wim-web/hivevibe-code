// Adapted from T3 Code v0.1.16 BranchPicker, BranchToolbarBranchSelector and BranchToolbarEnvModeSelector (MIT).
import { ChevronDown, Copy, Folder, FolderGit, FolderGit2, FolderPlus, GitBranch, History, Plus, RefreshCw, Settings2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { ComposerContextLabel } from "../chat/ComposerContextLabel";
import { ComposerControl, ComposerSelectControl } from "../chat/ComposerControl";
import { cn } from "../ui/cn";
import { MiddleTruncate } from "../ui/middle-truncate";
import { THREAD_DETAILS_CONTROL_BASE_CLASS, THREAD_DETAILS_PANEL_ICON_CLASS, THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS, THREAD_DETAILS_PANEL_SELECT_ICON_CLASS,
  THREAD_DETAILS_PANEL_SELECT_LABEL_CLASS, THREAD_DETAILS_PANEL_SELECT_ROW_CLASS } from "../details/threadDetailsPanelStyles";
import { Button } from "../ui/button";
import { writeClipboard } from "../ui/clipboard";
import { Combobox, ComboboxEmpty, ComboboxItem, ComboboxList, ComboboxPopup, ComboboxSearchInput, ComboboxTrigger } from "../ui/combobox";
import { FieldSelect } from "../ui/FieldSelect";
import { Input } from "../ui/input";
import { Popover, PopoverPopup } from "../ui/popover";
import { Select, SelectGroup, SelectGroupLabel, SelectItem, SelectPopup, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { t } from "../i18n";
import { sanitizeNewRefName } from "./branchNames";
import type { GitBranchRef, GitRequest, WorkspaceMode } from "./contract";
import { GitActivity, announceGitChange, displayRef, errorMessage, useGitBranches, type GitControlProps } from "./rendererState";
import "./git.css";

interface GitWorkspacePickerProps extends GitControlProps {
  workspaceMode?: WorkspaceMode;
  cow?: boolean;
  startFromRemote?: boolean;
  busy?: boolean;
  shortcuts?: boolean;
  commandsOnly?: boolean;
  panel?: boolean;
  receiveCommands?: boolean;
  onChange?(): void;
  /** The thread's folder is a Git checkout. */
  onRepository?(threadID: string): void;
}

type Picker = "branches" | "workspace" | "advanced" | "copy";
const openBranchEvent = "hvc:open-branch-picker";
const openWorkspaceEvent = "hvc:open-workspace-picker";

export function openGitBranchPicker(threadID: string) {
  window.dispatchEvent(new CustomEvent(openBranchEvent, { detail: threadID }));
}

export function openGitWorkspacePicker(threadID: string) {
  window.dispatchEvent(new CustomEvent(openWorkspaceEvent, { detail: threadID }));
}

function workspaceLabel(mode: WorkspaceMode, cow = false) {
  if (mode === "newWorktree" && cow) return t("New worktree (CoW)", "新しいワークツリー（CoW）");
  if (mode === "newWorktree") return t("New worktree", "新しいワークツリー");
  if (mode === "worktree") return t("Current worktree", "現在のワークツリー");
  return t("Current checkout", "現在のチェックアウト");
}

function refBadge(ref: GitBranchRef) {
  if (ref.current) return t("current", "現在");
  if (ref.worktreePath) return t("worktree", "ワークツリー");
  if (ref.isRemote) return t("remote", "リモート");
  if (ref.isDefault) return t("default", "デフォルト");
  return undefined;
}

export function GitWorkspacePicker(props: GitWorkspacePickerProps) {
  return <PickerContent key={props.threadID} {...props} />;
}

function PickerContent({ threadID, invoke, revision, workspaceMode, cow: initialCow, startFromRemote, busy = false, shortcuts = true, commandsOnly = false, panel = false, receiveCommands = true, onChange, onRepository }: GitWorkspacePickerProps) {
  const { value: choices, error: readError, refresh } = useGitBranches({ threadID, invoke, revision });
  const [picker, setPicker] = useState<Picker>();
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState(false);
  const highlighted = useRef<string | null>(null);
  const [draftBranch, setDraftBranch] = useState("");
  const [draftBase, setDraftBase] = useState("");
  const container = useRef<HTMLDivElement>(null);
  const branchTrigger = useRef<HTMLButtonElement>(null);
  const workspaceTrigger = useRef<HTMLButtonElement>(null);
  const previousSession = useRef({ busy, revision });
  const mode = choices?.workspaceMode ?? workspaceMode ?? "local";
  const newWorktree = mode === "newWorktree";
  const cow = newWorktree && Boolean(choices ? choices.cow : initialCow);
  const useRemote = choices?.startFromRemote ?? startFromRemote ?? true;
  const blocked = busy || pending || Boolean(choices?.blockedReason);
  const base = choices?.selectedBase || choices?.defaultBase;
  const branch = newWorktree ? base && displayRef(base) : choices?.current;
  const available = choices?.isRepo === true;
  const canChangeWorkspace = available && !busy && choices.canChangeWorkspace;
  const canChooseBranch = available && !choices.checkoutUnavailable;
  const branchLabel = !branch ? t("Select ref", "ref を選択")
    : !newWorktree ? branch
      : useRemote && !base?.startsWith("refs/remotes/")
        ? t(`From ${branch} (remote)`, `${branch} から（リモート）`)
        : t(`From ${branch}`, `${branch} から`);

  useEffect(() => {
    if (available) onRepository?.(threadID);
  }, [available, threadID, onRepository]);

  const close = useCallback(() => {
    if (pending) return;
    setPicker(undefined);
    setError(undefined);
  }, [pending]);

  const open = useCallback((next: Picker) => {
    setError(undefined);
    highlighted.current = null;
    setQuery("");
    setPicker((current) => current === next ? undefined : next);
    refresh();
  }, [refresh]);

  useEffect(() => {
    // Opening a draft temporarily locks its workspace without completing a turn or changing the revision.
    if (previousSession.current.busy && !busy && previousSession.current.revision === revision) refresh();
    previousSession.current = { busy, revision };
  }, [busy, revision, refresh]);

  useEffect(() => {
    if (!available || !receiveCommands) return;
    const fromHeader = (event: Event) => {
      if (canChooseBranch && (event as CustomEvent<string>).detail === threadID) {
        setPicker("branches");
        setQuery("");
        highlighted.current = null;
        refresh();
      }
    };
    const fromWorkspaceCommand = (event: Event) => {
      if (canChangeWorkspace && (event as CustomEvent<string>).detail === threadID) open("workspace");
    };
    const hotkey = (event: globalThis.KeyboardEvent) => {
      if (!shortcuts || !event.metaKey || !event.shiftKey || event.altKey || event.ctrlKey || event.repeat || event.defaultPrevented) return;
      const key = event.key.toLowerCase();
      if (key === "g" && canChooseBranch || key === "x" && canChangeWorkspace) {
        event.preventDefault();
        open(key === "g" ? "branches" : "workspace");
      }
    };
    window.addEventListener(openBranchEvent, fromHeader);
    window.addEventListener(openWorkspaceEvent, fromWorkspaceCommand);
    window.addEventListener("keydown", hotkey);
    return () => {
      window.removeEventListener(openBranchEvent, fromHeader);
      window.removeEventListener(openWorkspaceEvent, fromWorkspaceCommand);
      window.removeEventListener("keydown", hotkey);
    };
  }, [available, canChangeWorkspace, canChooseBranch, open, refresh, receiveCommands, shortcuts, threadID]);

  const term = query.trim().toLocaleLowerCase();
  const branchName = sanitizeNewRefName(query);
  const refs = (choices?.refs ?? []).toSorted((a, b) => Number(b.current) - Number(a.current));
  const byID = new Map(refs.map(ref => [ref.id, ref]));
  const items = refs.map(ref => ref.id);
  const matches = refs.filter(ref => !term || ref.name.toLocaleLowerCase().includes(term)
    || Boolean(branchName) && ref.name.toLocaleLowerCase().includes(branchName.toLocaleLowerCase())).map(ref => ref.id);
  if (!newWorktree && branchName && !refs.some(ref => ref.name === branchName)) {
    items.push("create");
    matches.push("create");
  }
  const selectedID = newWorktree ? base : refs.find(ref => ref.current)?.id;
  const location = cow ? "cow" : newWorktree ? "newWorktree" : "local";

  async function apply(request: GitRequest, keepOpen = false) {
    if (blocked) return;
    setPending(true);
    setError(undefined);
    try {
      await invoke(request);
      announceGitChange(threadID);
      onChange?.();
      if (!keepOpen) {
        setPicker(undefined);
        if (request.action === "switchBranch" || request.action === "createBranch") branchTrigger.current?.focus();
        else workspaceTrigger.current?.focus();
      }
    } catch (failure) {
      setError(errorMessage(failure));
      refresh();
    } finally {
      setPending(false);
    }
  }

  function pick(id: string) {
    if (!choices || !matches.includes(id) || blocked) return;
    if (id === selectedID) { close(); return; }
    if (id === "create") {
      void apply({ action: "createBranch", threadID, revision: choices.revision, name: branchName });
    } else {
      void apply({ action: "switchBranch", threadID, revision: choices.revision, ref: id });
    }
  }

  function advanced() {
    setDraftBranch(choices?.worktreeBranch ?? "thread-" + threadID.slice(0, 8).toLowerCase());
    setDraftBase(base ?? "");
    setPicker("advanced");
  }

  async function copyBranch(name: string) {
    try {
      await writeClipboard(name);
      close();
    } catch {
      setError(t("Could not copy the branch name.", "ブランチ名をコピーできませんでした。"));
    }
  }

  if (commandsOnly && !picker) return null;
  if (!available && !readError) return null;
  if (!available) return <span className="git-error git-picker-error" title={readError}>{readError}</span>;
  const displayMode = panel ? "panel" : "toolbar";
  const localMode = mode === "worktree" ? "worktree" : "local";
  const LocalIcon = mode === "worktree" ? FolderGit : Folder;
  const WorkspaceIcon = cow ? FolderPlus : newWorktree ? FolderGit2 : LocalIcon;
  const worktreeDraft = newWorktree && !panel && !commandsOnly;
  const workspaceItems = [
    { value: "local", label: workspaceLabel(localMode) },
    { value: "newWorktree", label: workspaceLabel("newWorktree") },
    { value: "cow", label: workspaceLabel("newWorktree", true) },
    ...(choices.previousWorktree ? [{ value: "previous", label: t("Previous worktree", "前のワークツリー") }] : []),
    { value: "advanced", label: t("Thread workspace", "スレッドのワークスペース") },
  ];
  const branchContents = <>
    <GitBranch className={panel ? THREAD_DETAILS_PANEL_ICON_CLASS : "size-3 shrink-0"} />
    <ComposerContextLabel displayMode={displayMode}>
      <MiddleTruncate value={branchLabel} variant="cap-aligned" className="w-full" aria-hidden />
    </ComposerContextLabel>
  </>;
  const anchor = commandsOnly ? container : undefined;
  return <div className="git-workspace-picker" ref={container} data-commands-only={commandsOnly || undefined}
    data-worktree-draft={worktreeDraft || undefined}>
    <Select<string> modal={false} items={workspaceItems} open={picker === "workspace"} value={location}
      onOpenChange={next => {
        if (next) open("workspace");
        else setPicker(previous => previous === "workspace" ? undefined : previous);
      }}
      onValueChange={value => {
        if (value === "advanced") advanced();
        else if (value === "previous" && choices.previousWorktree) void apply({ action: "setWorkspace", threadID, choice: { kind: "previousWorktree" } });
        else if (value === "local") void apply({ action: "setWorkspace", threadID, choice: { kind: value } });
        else if (value === "newWorktree" || value === "cow") void apply({ action: "setWorkspace", threadID, choice: {
          kind: "newWorktree", cow: value === "cow" || undefined,
          // Switching between the two kinds keeps the chosen branch and base.
          ...(newWorktree && { branch: choices.worktreeBranch || undefined, base: choices.selectedBase || undefined }),
        } });
      }}>
      <ComposerSelectControl size="xs" ref={workspaceTrigger} data-slot="select-trigger" data-git-control="workspace"
        className={panel ? THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS : "min-w-0 shrink"}
        disabled={!canChangeWorkspace || pending} aria-label={t("Workspace", "ワークスペース")}
        title={t("Thread workspace", "スレッドのワークスペース")}
        onMouseDownCapture={event => { if (event.button !== 0 || event.ctrlKey) event.stopPropagation(); }}
        onContextMenu={event => { if (canChangeWorkspace) { event.preventDefault(); advanced(); } }}>
        <WorkspaceIcon className={panel ? THREAD_DETAILS_PANEL_ICON_CLASS : "size-3"} />
        <ComposerContextLabel displayMode={displayMode}>
          {worktreeDraft ? cow ? t("Worktree (CoW)", "ワークツリー（CoW）") : t("Worktree", "ワークツリー") : <SelectValue />}
        </ComposerContextLabel>
      </ComposerSelectControl>
      <SelectPopup alignItemWithTrigger={false} anchor={anchor} side={commandsOnly ? "top" : "bottom"}
        className={choices.previousWorktree ? "w-[min(21rem,calc(100vw-2rem))]" : undefined} data-keybinding-modal="">
        <SelectGroup>
          <SelectGroupLabel>{t("Workspace", "ワークスペース")}</SelectGroupLabel>
          <SelectItem value="local" disabled={blocked}>
            <span className="inline-flex items-center gap-1.5"><LocalIcon className="size-3" />{workspaceLabel(localMode)}</span>
          </SelectItem>
          <SelectItem value="newWorktree" disabled={blocked}>
            <span className="inline-flex items-center gap-1.5"><FolderGit2 className="size-3" />{workspaceLabel("newWorktree")}</span>
          </SelectItem>
          <SelectItem value="cow" disabled={blocked} title={t("Shares ignored files such as node_modules and .env with the project folder.",
            "node_modules や .env など、Git の管理外のファイルもプロジェクトのフォルダと共有します。")}>
            <span className="inline-flex items-center gap-1.5"><FolderPlus className="size-3" />{workspaceLabel("newWorktree", true)}</span>
          </SelectItem>
          {choices.previousWorktree && <SelectItem value="previous" disabled={blocked} title={choices.previousWorktree.path}>
            <span className="flex min-w-0 items-center gap-1.5"><History className="size-3" />
              {t("Previous worktree", "前のワークツリー")}<span className="truncate text-xs text-muted-foreground">{choices.previousWorktree.branch}</span>
            </span>
          </SelectItem>}
          <SelectItem value="advanced" disabled={blocked}>
            <span className="inline-flex items-center gap-1.5"><Settings2 className="size-3" />{t("Thread workspace", "スレッドのワークスペース")}</span>
          </SelectItem>
        </SelectGroup>
      </SelectPopup>
    </Select>

    <Combobox<string> items={items} filteredItems={matches} autoHighlight value={selectedID ?? null}
      open={picker === "branches"}
      onItemHighlighted={item => { highlighted.current = item ?? null; }}
      onValueChange={value => { if (value) pick(value); }}
      onOpenChange={next => {
        if (next) open("branches");
        else setPicker(previous => previous === "branches" && !pending ? undefined : previous);
      }}>
      <ComboboxTrigger ref={branchTrigger} render={panel
          ? <button type="button" className={cn(THREAD_DETAILS_CONTROL_BASE_CLASS, THREAD_DETAILS_PANEL_SELECT_ROW_CLASS)} />
          : <ComposerControl size="xs" />}
        className={cn("min-w-0 max-w-full active:scale-100", worktreeDraft && "shrink")} data-git-control="branch"
        aria-label={t("Branch: ", "ブランチ: ") + branchLabel}
        title={canChooseBranch ? branchLabel : t("Select the moved checkout in Thread workspace.", "スレッドのワークスペースで移動したチェックアウトを選択してください。")}
        disabled={!canChooseBranch || pending}
        onContextMenu={event => { if (branch) { event.preventDefault(); open("copy"); } }}>
        {panel ? <>
          <span data-slot="select-label" className={THREAD_DETAILS_PANEL_SELECT_LABEL_CLASS}>{branchContents}</span>
          <span data-slot="select-icon" className={THREAD_DETAILS_PANEL_SELECT_ICON_CLASS}><ChevronDown /></span>
        </> : branchContents}
      </ComboboxTrigger>
      <ComboboxPopup align={panel ? "start" : "end"} side={panel ? "bottom" : "top"} anchor={anchor}
        className={panel ? "flex w-(--anchor-width) flex-col" : "flex w-80 flex-col"}
        data-keybinding-modal="" aria-label={t("Branch picker", "ブランチピッカー")}>
        <ComboboxSearchInput aria-label={t("Search refs", "ref を検索")} placeholder={t("Search refs...", "ref を検索...")} value={query}
          onChange={event => { setQuery(event.target.value); }}
          onKeyDown={event => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229) return;
            const id = highlighted.current;
            if (!id || !matches.includes(id)) return;
            event.preventBaseUIHandler?.();
            event.preventDefault();
            event.stopPropagation();
            highlighted.current = null;
            pick(id);
          }} />
        <ComboboxEmpty>{t("No refs found.", "ref が見つかりません。")}</ComboboxEmpty>
        <ComboboxList className="not-empty:ps-2 not-empty:pe-2.5 not-empty:py-3" scrollAreaClassName="max-h-56">
          {(id: string) => {
            const ref = byID.get(id);
            const badge = ref && refBadge(ref);
            return <ComboboxItem hideIndicator key={id} value={id} disabled={blocked}>
              {ref ? <div className="flex w-full min-w-0 items-center justify-between gap-2">
                <MiddleTruncate value={ref.name} className="flex-1" />
                {badge && <span className="shrink-0 text-3xs text-muted-foreground/45">{badge}</span>}
              </div> : <><Plus className="size-3.5" /><span className="truncate">{t('Create new ref "' + branchName + '"', '新しい ref "' + branchName + '" を作成')}</span></>}
            </ComboboxItem>;
          }}
        </ComboboxList>
        {newWorktree && <label className="flex cursor-pointer items-center justify-between gap-3 border-t border-border/60 px-3 py-2 text-xs">
          <span className="flex min-w-0 items-center gap-1.5 font-medium text-muted-foreground">
            <RefreshCw className="size-3 shrink-0" />{t("Start from remote", "リモートから開始")}
          </span>
          <Switch aria-label={t("Start worktree from remote", "ワークツリーをリモートから開始")} checked={useRemote}
            disabled={blocked} onCheckedChange={enabled => void apply({ action: "setStartFromRemote", threadID, enabled }, true)} />
        </label>}
        {pending && <GitActivity label={t("Switching checkout…", "チェックアウトを切り替え中…")} />}
        {choices.blockedReason && <p className="git-caption">{choices.blockedReason}</p>}
        {error && <p className="git-error" role="alert">{error}</p>}
      </ComboboxPopup>
    </Combobox>

    <Popover open={picker === "advanced"} onOpenChange={next => { if (!next) close(); }}>
      <PopoverPopup width="md" align="start" padding="compact" anchor={workspaceTrigger} data-keybinding-modal=""
        aria-label={t("Thread workspace", "スレッドのワークスペース")}>
      <h3 className="mb-2 text-sm font-medium">{t("Thread workspace", "スレッドのワークスペース")}</h3>
      {mode !== "local" && <button type="button" className="git-menu-row" disabled={blocked}
        onClick={() => void apply({ action: "setWorkspace", threadID, choice: { kind: "local" } })}>
        <Folder size={14} />{workspaceLabel("local")}
      </button>}
      {Boolean(choices.worktrees.length) && <label className="git-field">
        {t("Existing worktree", "既存のワークツリー")}
        <FieldSelect value="" disabled={blocked} onValueChange={picked => {
          if (picked) void apply({ action: "setWorkspace", threadID, choice: { kind: "existingWorktree", path: picked } });
        }}>
          <SelectItem value="" disabled>{t("Select worktree", "ワークツリーを選択")}</SelectItem>
          {choices.worktrees.map((checkout) => <SelectItem key={checkout.path} value={checkout.path}
            title={checkout.path}>{checkout.branch ?? checkout.head?.slice(0, 7) ?? checkout.path}</SelectItem>)}
        </FieldSelect>
      </label>}
      <form className="git-worktree-form" onSubmit={(event) => {
        event.preventDefault();
        if (draftBranch.trim()) void apply({
          action: "setWorkspace", threadID, choice: { kind: "newWorktree", branch: draftBranch.trim(), base: draftBase || undefined, cow: cow || undefined },
        });
      }}>
        <label className="git-field">{t("New worktree branch", "新しいワークツリーのブランチ")}
          <Input size="sm" autoFocus value={draftBranch} disabled={blocked} onChange={(event) => setDraftBranch(event.target.value)} />
        </label>
        <label className="git-field">{t("Base ref", "ベース ref")}
          <FieldSelect value={draftBase} disabled={blocked} onValueChange={picked => setDraftBase(picked)}>
            <SelectItem value="">{t("Automatic", "自動")}</SelectItem>
            {choices.refs.map((ref) => <SelectItem key={ref.id} value={ref.id}>{ref.name}</SelectItem>)}
          </FieldSelect>
        </label>
        <div className="git-dialog-footer">
          <Button size="sm" variant="outline" onClick={close} disabled={pending}>{t("Cancel", "キャンセル")}</Button>
          <Button size="sm" type="submit" disabled={blocked || !draftBranch.trim()}>{t("Use new worktree", "新しいワークツリーを使用")}</Button>
        </div>
      </form>
      {error && <p className="git-error" role="alert">{error}</p>}
      </PopoverPopup>
    </Popover>
    <Popover open={picker === "copy"} onOpenChange={next => { if (!next) close(); }}>
      <PopoverPopup padding="none" align="end" anchor={branchTrigger} data-keybinding-modal="" aria-label={t("Branch", "ブランチ")}>
        <Button className="m-1" variant="ghost" size="sm" onClick={() => { if (branch) void copyBranch(branch); }}>
          <Copy className="size-3.5" />{t("Copy branch name", "ブランチ名をコピー")}
        </Button>
        {error && <p className="git-error" role="alert">{error}</p>}
      </PopoverPopup>
    </Popover>
    {!picker && error && <p className="git-error" role="alert">{error}</p>}
  </div>;
}
