import { ChevronsDownUp, ChevronsUpDown, ExternalLink, Minus, Pilcrow, Plus, RefreshCw, WrapText, X } from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Toggle } from "../ui/toggle";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { DiffView, parseReview } from "./DiffView";
import { DiffStatLabel } from "./DiffStatLabel";
import { ComparisonPicker, DiffScopePicker } from "./DiffControls";
import { t } from "../i18n";
import type { ChangesScope, GitCommitEntry, GitFileChange, GitPatch, GitRequest, GitResponse, GitStatus } from "./contract";
import { GitActivity, announceGitChange, errorMessage, progressLabel, useGitProgress, useGitStatus, type GitControlProps } from "./rendererState";
import "./git.css";

type Stage = "all" | "staged" | "unstaged";
type Comparison = Extract<GitResponse, { action: "changes" }>;
type ReviewResult = { key: string; value?: Comparison; error?: string };
type DiffResult = { key: string; review?: Comparison; patch?: GitPatch; version: number; error?: string };

interface SourceControlProps extends GitControlProps {
  onOpenFile?(path: string): void;
  onOpenBranch?(): void;
  onOpenCommit?(oid: string): void;
  ignoreWhitespaceDefault?: boolean;
  wordWrapDefault?: boolean;
  busy?: boolean;
}

const changedScope: ChangesScope = { kind: "changes" };
const staged = (file: GitFileChange) => ![" ", "?", "!"].includes(file.indexStatus);
const unstaged = (file: GitFileChange) => ![" ", "!"].includes(file.worktreeStatus);

function includesPath(status: GitStatus, path: string) {
  return path.startsWith(status.directoryPrefix) ? path.slice(status.directoryPrefix.length) : undefined;
}

function PatchText({ patch, wrap, all }: { patch: GitPatch; wrap: boolean; all: boolean }) {
  const sections = useMemo(() => {
    const parts: { text: string; kind: string }[] = [];
    let inHunk = false;
    const lines = patch.text.match(/[^\n]*(?:\n|$)/g) ?? [];
    for (const line of lines) {
      if (!line) continue;
      if (line.startsWith("diff --git ")) inHunk = false;
      const hunk = line.startsWith("@@");
      if (hunk) inHunk = true;
      const kind = hunk ? "hunk" : inHunk && line.startsWith("+") ? "addition"
        : inHunk && line.startsWith("-") ? "deletion" : inHunk ? "context" : "header";
      const last = parts.at(-1);
      if (last?.kind === kind) last.text += line;
      else parts.push({ text: line, kind });
    }
    return parts;
  }, [patch.text]);
  if (!patch.text && !patch.truncated) return <p className="git-empty">{t("No changes to display", "表示する変更はありません")}</p>;
  return <pre className="git-patch" data-wrap={wrap} aria-label={t("Diff", "差分")}>
    {sections.map((part, index) => <span className={`git-patch-${part.kind}`} key={index}>{part.text}</span>)}
    {patch.truncated && <span className="git-patch-header">{"\n["}{all
      ? t("Diff preview limited. Select a file to view its patch.", "差分のプレビューが制限されています。ファイルを選択して差分を表示してください。")
      : t("Diff truncated after 256 KiB.", "差分は 256 KiB で省略されました。")}{"]"}</span>}
  </pre>;
}

interface WorkingTreeProps {
  files: GitFileChange[];
  excluded: Set<string>;
  selectedID?: string;
  busy: boolean;
  customMessage: boolean;
  select(file: GitFileChange): void;
  setExcluded(next: Set<string>): void;
  changeStage(action: "stage" | "unstage", id: string): void;
}

function WorkingTree({ files, excluded, selectedID, busy, customMessage, select, setExcluded, changeStage }: WorkingTreeProps) {
  const paths = [...new Set(files.map((file) => file.path))];
  const trackedPaths = new Set(files.filter((file) => file.indexStatus !== "?").map((file) => file.path));
  const count = paths.filter((path) => !excluded.has(path)).length;
  if (!files.length) return <p className="git-empty">{t("Working tree clean", "作業ツリーはクリーンです")}</p>;
  return <>
    <div className="git-selection">
      <label>
        <Checkbox indeterminate={count > 0 && count < paths.length}
          checked={count === paths.length} disabled={busy}
          onCheckedChange={checked => setExcluded(new Set(checked ? [] : paths))} />
        {t("Include all files", "すべてのファイルを含める")}
      </label>
      <span>{t(`${count} of ${paths.length} selected`, `${count} / ${paths.length} 件を選択済み`)}</span>
    </div>
    {customMessage && files.some((file) => excluded.has(file.path) && staged(file)) &&
      <p className="git-caption">{t("Committing will unstage the excluded files.", "コミットすると、除外されたファイルのステージが解除されます。")}</p>}
    <ul className="git-list git-working-tree">
      {files.map((file) => <li className="git-file-row" data-selected={selectedID === file.id} key={file.id}>
        {file.indexStatus === "?" && trackedPaths.has(file.path) ? <span className="git-check-spacer" /> :
          <Checkbox checked={!excluded.has(file.path)} disabled={busy}
            aria-label={t(`Include ${file.path}`, `${file.path} を含める`)}
            onCheckedChange={checked => {
              const next = new Set(excluded);
              if (checked) next.delete(file.path);
              else next.add(file.path);
              setExcluded(next);
            }} />}
        <button type="button" className="git-file-select" aria-pressed={selectedID === file.id}
          title={file.originalPath ? `${file.originalPath} → ${file.path}` : file.path} onClick={() => select(file)}>
          <span className="git-file-status" data-status={file.indexStatus.trim() || file.worktreeStatus}>{file.indexStatus + file.worktreeStatus}</span>
          <span className="git-ellipsis">{file.path}</span>
        </button>
        {unstaged(file) && <button type="button" className="icon git-stage-control" disabled={busy}
          aria-label={t(`Stage ${file.path}`, `${file.path} をステージ`)} title={t("Stage", "ステージ")}
          onClick={() => changeStage("stage", file.id)}><Plus size={13} /></button>}
        {staged(file) && <button type="button" className="icon git-stage-control" disabled={busy}
          aria-label={t(`Unstage ${file.path}`, `${file.path} のステージを解除`)} title={t("Unstage", "ステージを解除")}
          onClick={() => changeStage("unstage", file.id)}><Minus size={13} /></button>}
      </li>)}
    </ul>
  </>;
}

export const SourceControl = memo(function SourceControl(props: SourceControlProps) {
  return <SourceControlContent key={props.threadID} {...props} />;
});

function SourceControlContent({ threadID, invoke, revision, onOpenFile, onOpenBranch, onOpenCommit, ignoreWhitespaceDefault = true,
  wordWrapDefault = true, busy: outsideBusy = false }: SourceControlProps) {
  const { value: status, error: statusError, refresh, readyKey } = useGitStatus({ threadID, invoke, revision });
  const [scope, setScope] = useState<ChangesScope>(changedScope);
  const [scopeVersion, setScopeVersion] = useState(0);
  const [comparisonBase, setComparisonBase] = useState<string>();
  const [selected, setSelected] = useState<string>();
  const [excluded, setExcluded] = useState(new Set<string>());
  const [stage, setStage] = useState<Stage>("all");
  const [message, setMessage] = useState("");
  const [mutation, setMutation] = useState<{ operationID?: string; generated: boolean }>();
  const [error, setError] = useState<string>();
  const [reviewResult, setReviewResult] = useState<ReviewResult>();
  const [diffResult, setDiffResult] = useState<DiffResult>();
  const [history, setHistory] = useState<GitCommitEntry[]>();
  const [historyError, setHistoryError] = useState<string>();
  const [historyOpen, setHistoryOpen] = useState(false);
  const [expanded, setExpanded] = useState(new Set<string>());
  const [wrapOverride, setWrapOverride] = useState<boolean>();
  const [whitespaceOverride, setWhitespaceOverride] = useState<boolean>();
  const wrap = wrapOverride ?? wordWrapDefault;
  const ignoreWhitespace = whitespaceOverride ?? ignoreWhitespaceDefault;
  const mutationRef = useRef<string>(undefined);
  const progress = useGitProgress(threadID, invoke, mutation !== undefined);
  const busy = outsideBusy || mutation !== undefined || progress !== undefined;
  const repository = status?.isRepo ? status : undefined;
  const activeRevision = readyKey && repository?.revision;
  const reviewKey = JSON.stringify([activeRevision, scope, ignoreWhitespace, readyKey, scopeVersion]);
  const nextReview = reviewResult?.key === reviewKey ? reviewResult.value : undefined;
  const reviewError = reviewResult?.key === reviewKey ? reviewResult.error : undefined;
  // Keep the displayed file list and patch together until both new reads finish.
  const viewKey = JSON.stringify([repository?.branch, scope, ignoreWhitespace, scopeVersion, selected, stage]);
  const diff = !reviewError && diffResult?.key === viewKey ? diffResult : undefined;
  const review = diff?.review ?? nextReview;
  const patch = diff?.patch;
  const empty = (scope.kind === "uncommitted" ? repository?.files : nextReview?.files)?.length === 0;
  const parsed = useMemo(() => parseReview(patch), [patch]);
  // A file can disappear between the name-status and patch reads. Keep individual
  // patches reachable when the aggregate is missing any file in this scope.
  const preview = !selected && review && parsed?.files.length !== review.files.length ? undefined : parsed;
  const patchError = diff?.error;
  const fileIDs = repository?.files.filter((file) => !excluded.has(file.path)).map((file) => file.id) ?? [];
  const working = scope.kind === "uncommitted";
  const commitDisabled = busy || !fileIDs.length || (!message.trim() && !repository?.canGenerateCommit);
  const allFiles = scope.kind === "uncommitted" ? repository?.files : review?.files;
  const selectedFile = allFiles?.find((file) => file.id === selected);
  const selectedPath = selectedFile && repository ? includesPath(repository, selectedFile.path) : undefined;

  useEffect(() => {
    return () => {
      if (mutationRef.current) void invoke({ action: "cancelCommit", threadID, operationID: mutationRef.current }).catch(() => {});
    };
  }, [threadID, invoke]);

  useEffect(() => {
    if (!activeRevision || scope.kind === "uncommitted") return;
    let active = true;
    void invoke({ action: "changes", threadID, revision: activeRevision, scope, ignoreWhitespace }).then(
      (result) => { if (active && result.action === "changes") setReviewResult({ key: reviewKey, value: result }); },
      (failure: unknown) => { if (active) setReviewResult({ key: reviewKey, error: errorMessage(failure) }); },
    );
    return () => { active = false; };
  }, [activeRevision, threadID, invoke, scope, ignoreWhitespace, reviewKey]);

  useEffect(() => {
    if (!activeRevision || scope.kind !== "uncommitted" && !nextReview) return;
    if (empty) {
      setDiffResult({ key: viewKey, review: nextReview, patch: { text: "", truncated: false }, version: 0 });
      return;
    }
    let active = true;
    void invoke({
      action: "patch", threadID, revision: activeRevision, scope, fileID: selected, stage, ignoreWhitespace,
      comparisonRevision: nextReview?.comparisonRevision,
    }).then(
      (result) => {
        if (!active || result.action !== "patch") return;
        setDiffResult(previous => {
          if (previous?.key === viewKey && previous.patch?.text === result.patch.text &&
              previous.patch.truncated === result.patch.truncated) return { ...previous, review: nextReview };
          return { key: viewKey, review: nextReview, patch: result.patch, version: (previous?.version ?? 0) + 1 };
        });
      },
      (failure: unknown) => {
        if (active) setDiffResult({ key: viewKey, review: nextReview, version: 0, error: errorMessage(failure) });
      },
    );
    return () => { active = false; };
  }, [activeRevision, threadID, invoke, scope, selected, stage, ignoreWhitespace, nextReview, viewKey, empty]);

  useEffect(() => {
    if (!activeRevision || !historyOpen) return;
    let active = true;
    setHistory(undefined);
    setHistoryError(undefined);
    void invoke({ action: "history", threadID, revision: activeRevision, baseRef: comparisonBase }).then(
      (result) => { if (active && result.action === "history") setHistory(result.commits); },
      (failure: unknown) => { if (active) setHistoryError(errorMessage(failure)); },
    );
    return () => { active = false; };
  }, [activeRevision, threadID, invoke, historyOpen, comparisonBase, readyKey]);

  function chooseScope(next: ChangesScope) {
    setSelected(undefined);
    setStage("all");
    setScope(next);
    setScopeVersion((value) => value + 1);
    setExpanded(new Set());
  }

  async function mutate(request: GitRequest, generated = false) {
    if (busy) return;
    const operationID = request.action === "commit" ? request.operationID : undefined;
    mutationRef.current = operationID;
    setMutation({ operationID, generated });
    setError(undefined);
    try {
      await invoke(request);
      if (request.action === "commit") {
        setMessage("");
        setExcluded(new Set());
        setSelected(undefined);
      } else {
        setSelected(undefined);
      }
    } catch (failure) {
      const reason = errorMessage(failure);
      if (!generated || !reason.includes("generation cancelled")) setError(reason);
    } finally {
      mutationRef.current = undefined;
      setMutation(undefined);
      announceGitChange(threadID);
    }
  }

  function workingFile(file: GitFileChange) {
    if (!working) setScopeVersion((value) => value + 1);
    setScope({ kind: "uncommitted" });
    setSelected(file.id);
    setExpanded(new Set());
    setStage(staged(file) && !unstaged(file) ? "staged" : "unstaged");
  }

  function comparison(ref?: string) {
    setComparisonBase(ref);
    chooseScope({ kind: "changes", baseRef: ref });
  }

  const refreshLabel = t("Refresh Git changes", "Git の変更を更新");
  const whitespaceLabel = ignoreWhitespace ? t("Show whitespace changes", "空白の変更を表示") : t("Hide whitespace changes", "空白の変更を非表示");
  const wrapLabel = wrap ? t("Disable diff line wrapping", "差分の行の折り返しを無効にする") : t("Enable diff line wrapping", "差分の行の折り返しを有効にする");
  const totals = selected ? review && { additions: review.insertions, deletions: review.deletions }
    : preview ?? (review && { additions: review.insertions, deletions: review.deletions });
  const collapseLabel = expanded.size ? t("Collapse all files", "すべてのファイルを折りたたむ") : t("Expand all files", "すべてのファイルを展開");
  const showFileHeader = working || !preview && !!patch;
  function openSource(path: string) {
    const file = allFiles?.find(item => item.path === path);
    const relativePath = file && repository ? includesPath(repository, file.path) : undefined;
    if (relativePath) onOpenFile?.(relativePath);
  }

  return <section className="git-panel" aria-label={t("Changes", "変更")}>
    {statusError && <p className="git-error" role="alert">{statusError}</p>}
    {!status && !statusError && <GitActivity label={t("Loading changes…", "変更を読み込み中…")} />}
    {status && !repository && <p className="git-empty">{t("No Git repository in this workspace.", "このワークスペースには Git リポジトリがありません。")}</p>}
    {repository && <>
      {/* Adapted from T3 Code v0.1.16, apps/web/src/components/DiffPanel.tsx and DiffPanelShell.tsx. */}
      <div className="git-comparison flex shrink-0 items-center justify-between gap-2 px-2">
        <div className="hvc-diff-refs flex min-w-0 flex-1 items-center gap-3">
          <DiffScopePicker scope={scope} onSelect={chooseScope} onOpenHistory={setHistoryOpen}
            history={history} error={historyError} comparisonBase={comparisonBase} />
          {scope.kind === "commit" && (onOpenCommit
            ? <Button size="xs" variant="ghost-muted" className="font-mono" onClick={() => onOpenCommit(scope.commit)}
              aria-label={t("Open commit ", "コミット ") + scope.commit.slice(0, 7)}>
              {scope.commit.slice(0, 7)}<ExternalLink className="size-3" />
            </Button>
            : <span className="font-mono text-xs text-muted-foreground">{scope.commit.slice(0, 7)}</span>)}
          {scope.kind === "changes" && <ComparisonPicker repository={repository} base={comparisonBase}
            onOpenBranch={onOpenBranch} onSelect={comparison} />}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {totals && !!(totals.additions || totals.deletions || preview) &&
            <DiffStatLabel additions={totals.additions} deletions={totals.deletions} className="mr-1 text-2xs" layout="inline" />}
          <Tooltip>
            <TooltipTrigger render={<Button size="icon-sm" variant="ghost" aria-label={refreshLabel} onClick={refresh} />}>
              <RefreshCw className="size-3.5" />
            </TooltipTrigger>
            <TooltipPopup>{refreshLabel}</TooltipPopup>
          </Tooltip>
          {preview && !selected && <Tooltip>
            <TooltipTrigger render={<Button size="icon-sm" variant="ghost" aria-label={collapseLabel}
              onClick={() => setExpanded(new Set(expanded.size ? [] : preview.files.map(file => file.id)))} />}>
              {expanded.size ? <ChevronsDownUp className="size-3.5" /> : <ChevronsUpDown className="size-3.5" />}
            </TooltipTrigger>
            <TooltipPopup>{collapseLabel}</TooltipPopup>
          </Tooltip>}
          <Tooltip>
            <TooltipTrigger render={<Toggle variant="ghost" size="sm" pressed={wrap}
              aria-label={wrapLabel} onPressedChange={setWrapOverride} />}>
              <WrapText className="size-3.5" />
            </TooltipTrigger>
            <TooltipPopup>{wrapLabel}</TooltipPopup>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger render={<Toggle variant="ghost" size="sm" pressed={ignoreWhitespace}
              aria-label={whitespaceLabel} onPressedChange={setWhitespaceOverride} />}>
              <Pilcrow className="size-3.5" />
            </TooltipTrigger>
            <TooltipPopup>{whitespaceLabel}</TooltipPopup>
          </Tooltip>
        </div>
      </div>

      {!working && !preview && !!patch && Boolean(review?.files.length) && <ul className="git-list git-review-files">
        {review?.files.map((file) => <li key={file.id} className="git-file-row" data-selected={selected === file.id}>
          <button type="button" className="git-file-select" aria-pressed={selected === file.id}
            title={file.originalPath ? `${file.originalPath} → ${file.path}` : file.path} onClick={() => setSelected(file.id)}>
            <span className="git-file-status" data-status={file.status}>{file.status}</span><span className="git-ellipsis">{file.path}</span>
          </button>
        </li>)}
      </ul>}
      {working && <WorkingTree files={repository.files} excluded={excluded} selectedID={selected} busy={busy} customMessage={Boolean(message.trim())}
        setExcluded={setExcluded} select={workingFile}
        changeStage={(action, fileID) => void mutate({ action, threadID, revision: repository.revision, fileID })} />}

      {showFileHeader && <div className="git-toolbar git-diff-header">
        {selectedFile
          ? <>{selectedPath && scope.kind !== "commit" && onOpenFile
            ? <button type="button" className="git-inline-button git-ellipsis" title={t("Open Source File", "ソースファイルを開く")}
              onClick={() => onOpenFile(selectedPath)}>{selectedFile.path}</button>
            : <span className="git-ellipsis" title={selectedFile.path}>{selectedFile.path}</span>}
            <button type="button" className="icon" aria-label={t("Show all changes", "すべての変更を表示")} onClick={() => setSelected(undefined)}><X size={13} /></button></>
          : <span>{t("All files", "すべてのファイル")}</span>}
        <span className="git-spacer" />
        {working && <div className="git-segmented" aria-label={t("Patch status", "差分の状態")}>
          {(["all", "unstaged", "staged"] as const).map((value) => <button type="button" key={value} aria-pressed={stage === value}
            onClick={() => setStage(value)}>{value === "all" ? t("All", "すべて") : value === "unstaged" ? t("Unstaged", "未ステージ") : t("Staged", "ステージ済み")}</button>)}
        </div>}
      </div>}
      {preview && diff ? <DiffView key={viewKey} files={preview.files} version={diff.version} wrap={wrap}
        expanded={selected ? new Set(preview.files.map(file => file.id)) : expanded}
        onToggle={(id, open) => {
          if (selected) { setSelected(undefined); return; }
          setExpanded(current => {
            const next = new Set(current);
            if (open) next.add(id);
            else next.delete(id);
            return next;
          });
        }}
        onOpenFile={onOpenFile && scope.kind !== "commit" ? openSource : undefined} />
      : <div className="git-diff-body">
        {reviewError || patchError
          ? <p className="git-error" role="alert">{reviewError ?? patchError}</p>
          : patch ? <PatchText patch={patch} wrap={wrap} all={!selected} />
          : <GitActivity label={t("Loading diff…", "差分を読み込み中…")} />}
      </div>}
      {working && <form className="git-commit-bar" onSubmit={(event) => {
        event.preventDefault();
        if (commitDisabled) return;
        const operationID = message.trim() ? undefined : crypto.randomUUID();
        void mutate({ action: "commit", threadID, revision: repository.revision, fileIDs, message, operationID }, Boolean(operationID));
      }}>
        {mutation?.generated ? <>
          <GitActivity label={progressLabel(progress?.phase ?? "generating")} />
          <span className="git-spacer" />
          {(!progress || progress.phase === "generating") && <button type="button" onClick={() => {
            if (mutation.operationID) void invoke({ action: "cancelCommit", threadID, operationID: mutation.operationID }).catch((failure) => setError(errorMessage(failure)));
          }}>{t("Cancel", "キャンセル")}</button>}
        </> : <>
          <Input size="compact" className="min-w-0 flex-1" aria-label={t("Commit message", "コミットメッセージ")} value={message} disabled={busy}
            placeholder={repository.canGenerateCommit ? t("Leave empty to auto-generate", "空欄にすると自動生成されます") : t("Commit message", "コミットメッセージ")}
            onChange={(event) => setMessage(event.target.value)} />
          <Button size="sm" type="submit" disabled={commitDisabled}
            title={t("Commit the current contents of the included files", "含めたファイルの現在の内容をコミット")}>{t("Commit", "コミット")}</Button>
        </>}
      </form>}
    </>}
    {error && <p className="git-error" role="alert">{error}</p>}
  </section>;
}
