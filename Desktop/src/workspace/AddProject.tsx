import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, ChevronRight, FolderGit2, FolderOpen, FolderPlus, History, Link, LoaderCircle } from "lucide-react";
import { date } from "../domain";
import { t } from "../i18n";
import type { GhqCatalog, PiProject, ProjectInvoke, ProjectRequest, ProjectResponse } from "./project-contract";
import { projectQuery, searchRepositories, type RepositoryMatch } from "./project-search";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Command, CommandDialog, CommandDialogPopup, CommandFooter, CommandFooterAction, CommandInput,
  CommandItem, CommandListHeading, CommandListVirtualized, CommandPanel } from "../ui/command";
import { Kbd, KbdGroup } from "../ui/kbd";
import { PickerRowContent } from "../ui/picker-row-content";
import { PaletteFooter } from "../keys/PaletteFooter";
import "./AddProject.css";

interface AddProjectProps {
  invoke: ProjectInvoke;
  initialMode?: "folder" | "pi";
  onClose: () => void;
}

interface Action {
  title: ReactNode;
  description: ReactNode;
  request: ProjectRequest;
  registered?: boolean;
}

type PiResult = Extract<ProjectResponse, { type: "pi" }>;

function highlighted(text: string, positions: number[]): ReactNode {
  if (!positions.length) return text;
  const marked = new Set(positions);
  return [...text].map((character, index) => marked.has(index) ? <mark key={index}>{character}</mark> : character);
}

function repositoryAction({ repository, nameHighlights, locationHighlights }: RepositoryMatch): Action {
  return {
    title: highlighted(repository.name, nameHighlights),
    description: highlighted(repository.location, locationHighlights),
    request: { op: "openRepository", repositoryID: repository.id },
    registered: repository.registered,
  };
}

function folderActions(query: ReturnType<typeof projectQuery>, catalog?: GhqCatalog): Action[] {
  switch (query.kind) {
    case "folder":
      return [{ title: t("Open folder", "フォルダを開く"), description: query.path, request: { op: "addFolder", path: query.path } }];
    case "remote": {
      const repository = catalog?.repositories.find(({ relativePath }) => relativePath.toLowerCase() === query.remote.relativePath.toLowerCase());
      if (repository) return [repositoryAction({ repository, nameHighlights: [], locationHighlights: [] })];
      if (!catalog) return [];
      return [{
        title: t(`Clone ${query.remote.name} and add`, `${query.remote.name} をクローンして追加`),
        description: catalog.root.replace(/\/+$/, "") + "/" + query.remote.relativePath,
        request: { op: "clone", remote: query.remote.argument },
      }];
    }
    case "search": return searchRepositories(query.text, catalog?.repositories ?? []).map(repositoryAction);
    case "invalid": return [];
  }
}

const timeLabel = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

function PiProjectRow({ project, selected, busy, onToggle, onAction }: {
  project: PiProject;
  selected: boolean;
  busy: boolean;
  onToggle: () => void;
  onAction: (request: ProjectRequest) => void;
}) {
  const count = project.sessions.length;
  const history = t(count === 1 ? "1 session" : `${count} sessions`, `${count} 件のセッション`);
  return <article className="hvc-project-pi-row">
    {!project.registered && <Checkbox checked={selected} disabled={busy} onCheckedChange={onToggle} className="mt-1"
      aria-label={t(`Select ${project.title}`, `${project.title} を選択`)} />}
    <details>
      <summary>
        <ChevronRight size={14} aria-hidden="true" />
        <span className="hvc-project-row-text">
          <strong>{project.title}</strong>
          <small title={project.path}>{project.path}</small>
          <small>{history}{project.registered && t(" · Registered", " · 登録済み")}</small>
        </span>
      </summary>
      <ul>
        {project.sessions.map((session) => <li key={session.id}>
          <span className="hvc-project-row-text">
            <strong>{session.title}</strong>
            {session.firstMessage && <small>{session.firstMessage}</small>}
            <small>{timeLabel.format(date(session.modified))}</small>
          </span>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => onAction({ op: "openPiSession", candidateID: project.id, sessionID: session.id })}
            aria-label={t(`Open transcript for ${session.title}`, `${session.title} の履歴を開く`)}>
            {t("Open transcript", "履歴を開く")}
          </Button>
        </li>)}
      </ul>
    </details>
    <Button variant="outline" size="sm" disabled={busy} onClick={() => onAction({ op: "openPiProject", candidateID: project.id })}
      aria-label={t(`Open ${project.title}`, `${project.title} を開く`)}>
      {t("Open project", "プロジェクトを開く")}
    </Button>
  </article>;
}

export function AddProject({ invoke, initialMode = "folder", onClose }: AddProjectProps) {
  const input = useRef<HTMLInputElement>(null);
  const [source, setSource] = useState<"local" | "git">();
  const list = useId();
  const [mode, setMode] = useState(initialMode);
  const [text, setText] = useState("");
  const [highlight, setHighlight] = useState(0);
  const [catalog, setCatalog] = useState<GhqCatalog>();
  const [pi, setPi] = useState<PiResult>();
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [work, setWork] = useState<ProjectRequest["op"]>();
  const query = projectQuery(text);
  const actions = source === "local" && query.kind !== "folder" || source === "git" && query.kind !== "remote"
    ? [] : folderActions(query, catalog);

  useEffect(() => {
    if (mode === "folder") input.current?.focus();
    let live = true;
    setLoading(true);
    setListError("");
    void invoke({ op: mode === "folder" ? "catalog" : "scanPi" }).then((result) => {
      if (!live) return;
      if (result.type === "catalog") setCatalog(result.catalog);
      if (result.type === "pi") {
        setPi(result);
        const selectable = new Set(result.projects.filter((project) => !project.registered).map(({ id }) => id));
        setSelected((before) => new Set([...before].filter((id) => selectable.has(id))));
      }
    }, (reason: unknown) => {
      if (live) setListError(reason instanceof Error ? reason.message : String(reason));
    }).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [mode, revision, invoke]);

  const submit = async (request: ProjectRequest) => {
    if (work) return;
    setError("");
    setNotice("");
    setWork(request.op);
    try {
      const result = await invoke(request);
      if (result.type === "done") {
        if (request.op === "registerPi") {
          setNotice(t("Selected projects registered.", "選択したプロジェクトを登録しました。"));
          setRevision((value) => value + 1);
        } else {
          onClose();
        }
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setWork(undefined);
    }
  };
  const close = () => {
    if (work === "clone") {
      void invoke({ op: "cancelClone" }).catch((reason: unknown) => setError(String(reason)));
    } else if (!work) {
      onClose();
    }
  };
  const switchMode = (next: typeof mode) => {
    setMode(next);
    setSource(undefined);
    setText("");
    setHighlight(0);
    setError("");
    setNotice("");
  };
  const toggle = (id: string) => setSelected((before) => {
    const result = new Set(before);
    if (result.has(id)) result.delete(id);
    else result.add(id);
    return result;
  });

  // T3 Code v0.1.16 CommandPaletteAddProject, using the existing folder, ghq
  // and Pi actions. A path or URL can still be pasted directly into search.
  const sourceRows = [
    { key: "local", title: t("Local folder", "ローカルフォルダー"), detail: t("Browse a folder on disk", "ディスク上のフォルダーを参照"), icon: FolderPlus },
    { key: "git", title: "Git URL", detail: t("Clone from a remote URL", "リモート URL からクローン"), icon: Link },
    { key: "pi", title: t("Pi history", "Pi の履歴"), detail: t("Find Pi projects", "Pi のプロジェクトを探す"), icon: History },
  ] as const;
  const sources = source || query.kind !== "search" ? [] : sourceRows.filter(row =>
    (row.title + " " + row.detail + " " + row.key).toLowerCase().includes(text.trim().toLowerCase()));
  const count = actions.length + sources.length;
  const current = Math.min(highlight, count - 1);
  const values = Array.from({ length: count }, (_, index) => list + "-" + index);
  const busy = !!work;
  const go = (index: number) => {
    if (busy || index < 0) return;
    const action = actions[index];
    if (action) { void submit(action.request); return; }
    const next = sources[index - actions.length];
    if (!next) return;
    if (next.key === "pi") { switchMode("pi"); return; }
    setSource(next.key);
    setText("");
    setHighlight(0);
    input.current?.focus();
  };
  const back = () => {
    if (busy) return;
    if (mode === "pi" || source) switchMode("folder");
    else close();
  };
  const canSubmit = current >= 0 && !work;
  const label = source === "git" ? t("Clone", "クローン") : t("Add", "追加");
  const placeholder = source === "local" ? t("Enter a path (e.g. ~/projects/my-app)", "パスを入力 (例: ~/projects/my-app)")
    : source === "git" ? t("Enter a Git clone URL", "Git のクローン URL を入力") : t("Search...", "検索...");
  const backButton = <button type="button" data-slot="command-back" aria-label={t("Back", "戻る")}
    className="flex cursor-pointer items-center" onClick={back} disabled={busy}><ArrowLeft className="size-4" /></button>;
  const missing = !loading && !catalog && (!!text.trim() || source === "git") && query.kind !== "folder" && source !== "local";
  return <CommandDialog open onOpenChange={(open, details) => {
    if (open) return;
    if (busy) details.cancel();
    close();
  }}>
    <CommandDialogPopup data-keybinding-modal="" aria-label={mode === "folder" ? t("Add project", "プロジェクトを追加")
      : t("Find Pi projects", "Pi のプロジェクトを探す")} className="hvc-project-picker overflow-hidden">
    {mode === "folder" ? <Command mode="none" virtualized items={values} value={text} autoHighlight={false}
      onValueChange={value => { setText(value); setHighlight(0); setError(""); }}>
      <div className="relative">
        <CommandInput ref={input} autoFocus autoComplete="off" spellCheck={false} placeholder={placeholder}
          startAddon={backButton} className={source ? "*:data-[slot=autocomplete-input]:pe-32!" : undefined}
          aria-label={source ? placeholder : t("Search repositories or enter a folder or Git URL", "リポジトリ名、フォルダ、Git URL を入力")}
          aria-controls={list} aria-activedescendant={values[current]} disabled={busy}
          onKeyDownCapture={event => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Backspace" && source && !text && !event.repeat) {
              event.preventDefault();
              event.stopPropagation();
              back();
            }
            if (event.key === "Enter") {
              event.preventDefault();
              event.stopPropagation();
              if (!event.repeat) go(current);
            }
            if (count && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
              event.preventDefault();
              event.stopPropagation();
              const index = (current + (event.key === "ArrowDown" ? 1 : -1) + count) % count;
              setHighlight(index);
              document.getElementById(values[index]!)?.scrollIntoView?.({ block: "nearest" });
            }
          }} />
        {source && <Button type="button" variant="outline" size="xs" className="absolute inset-e-2.5 top-1/2 -translate-y-1/2"
          onMouseDown={event => event.preventDefault()} onClick={() => go(current)} disabled={!canSubmit}>
          {label}<KbdGroup className="pointer-events-none -me-0.5"><Kbd>Enter</Kbd></KbdGroup>
        </Button>}
      </div>
      <CommandPanel className="flex min-h-0 flex-col text-sm">
        {work === "clone" ? <p className="hvc-project-status" role="status"><LoaderCircle size={16} />
          {t("Cloning repository…", "リポジトリをクローン中…")}</p> : <>
          {error && <p role="alert" className="hvc-project-error">{error}</p>}
          {query.kind === "invalid" && <p role="alert" className="hvc-project-error">{query.message}</p>}
          {!!count && <CommandListVirtualized id={list} aria-label={t("Projects and repositories", "プロジェクトとリポジトリ")}>
            <div className="hvc-palette-results min-h-0 overflow-y-auto p-2">
              {actions.length > 0 && <CommandListHeading>{query.kind === "folder" ? t("Directory", "ディレクトリ") :
                query.kind === "remote" ? "Git URL" : "ghq"}</CommandListHeading>}
              {actions.map((action, i) => {
                const Icon = action.request.op === "addFolder" ? FolderOpen : FolderGit2;
                return <CommandItem key={values[i]} index={i} value={values[i]} render={<div id={values[i]} />}
                  active={i === current} aria-selected={i === current} disabled={busy} onMouseMove={() => setHighlight(i)}
                  onMouseDown={event => event.preventDefault()} onClick={() => go(i)}>
                  <PickerRowContent variant="palette" icon={<Icon className="size-4" />} title={<span className="truncate">{action.title}</span>}
                    description={<span className="truncate text-xs text-muted-foreground/70">{action.description}</span>} />
                  {action.registered && <span className="text-xs text-muted-foreground">{t("Registered", "登録済み")}</span>}
                </CommandItem>;
              })}
              {sources.length > 0 && <CommandListHeading className={actions.length ? "mt-1.5" : undefined}>{t("Source", "ソース")}</CommandListHeading>}
              {sources.map((item, index) => {
                const i = actions.length + index;
                return <CommandItem key={item.key} index={i} value={values[i]} render={<div id={values[i]} />}
                  active={current === i} aria-selected={current === i} onMouseMove={() => setHighlight(i)}
                  onMouseDown={e => e.preventDefault()} onClick={() => go(i)}>
                  <PickerRowContent variant="palette" icon={<item.icon className="size-4" />} title={<>
                    <span className="truncate">{item.title}</span>
                    <span className="max-w-[45%] shrink-0 truncate text-muted-foreground/70 text-xs">{item.detail}</span>
                  </>} />
                </CommandItem>;
              })}
            </div>
          </CommandListVirtualized>}
          {!count && query.kind !== "invalid" && <div role="status" className="px-4 py-10 text-center text-sm text-muted-foreground">
            {loading ? t("Loading ghq repositories…", "ghq のリポジトリを読み込み中…")
              : listError || (missing ? t("ghq was not found. Choose a folder with Browse.", "ghq が見つかりません。参照からフォルダを選択できます。")
                : source === "local" ? t("Enter a folder path or browse for a folder.", "フォルダのパスを入力するか、参照から選択してください。")
                : source === "git" ? t("Enter a Git clone URL.", "Git のクローン URL を入力してください。")
                : t("No matching repositories.", "該当するリポジトリがありません。"))}
          </div>}
        </>}
      </CommandPanel>
      <PaletteFooter action={canSubmit ? (source || actions[current] ? label : t("Select", "選択")) : undefined}
        back={!!source} escape={work === "clone" ? t("Stop clone", "クローンを中止") : undefined}>
        {work === "clone" ? <CommandFooterAction onClick={close}>{t("Cancel clone", "クローンをキャンセル")}</CommandFooterAction>
          : <CommandFooterAction disabled={busy} onClick={() => void submit({ op: "browse" })}>
            <FolderOpen />{t("Browse…", "参照…")}</CommandFooterAction>}
      </PaletteFooter>
    </Command> : <>
      <header className="flex items-center gap-2 px-4 py-3 text-sm font-medium">{backButton}
        <h2>{t("Find Pi projects", "Pi のプロジェクトを探す")}</h2>
      </header>
      <div className="hvc-project-body">
        {loading && <p className="hvc-project-status" role="status"><LoaderCircle size={16} />
          {t("Looking for projects in local Pi history…", "ローカルの Pi 履歴からプロジェクトを検索中…")}
        </p>}
        {listError && <p className="hvc-project-error" role="alert">{listError}</p>}
        {!loading && !listError && pi?.projects.length === 0 && <p className="hvc-project-status">
          {t("No project folders were found in local Pi history.", "ローカルの Pi 履歴にプロジェクトフォルダが見つかりませんでした。")}
        </p>}
        {pi?.projects.map((project) => <PiProjectRow key={project.id} project={project} selected={selected.has(project.id)}
          busy={Boolean(work) || loading} onToggle={() => toggle(project.id)} onAction={(request) => void submit(request)} />)}
        {pi?.skipped ? <p className="hvc-project-status">
          {t(`${pi.skipped} sessions could not be read.`, `${pi.skipped} 件のセッションを読み込めませんでした。`)}
        </p> : null}
        {pi?.limited && <p className="hvc-project-status">
          {t("Scan limit reached. Some projects or session details may be missing.", "検索上限に達したため、一部のプロジェクトやセッション情報が表示されない場合があります。")}
        </p>}
        {error && <p className="hvc-project-error" role="alert">{error}</p>}
        {notice && <p className="hvc-project-status" role="status">{notice}</p>}
      </div>
      <CommandFooter>
        <Button size="sm" variant="outline" type="button" disabled={Boolean(work) || loading} onClick={() => setRevision((value) => value + 1)}>
          {t("Scan again", "再検索")}
        </Button>
        <Button size="sm" type="button" disabled={!selected.size || Boolean(work) || loading}
          onClick={() => void submit({ op: "registerPi", candidateIDs: [...selected] })}>
          {t("Register selected", "選択した項目を登録")}
        </Button>
      </CommandFooter>
    </>}
    </CommandDialogPopup>
  </CommandDialog>;
}
