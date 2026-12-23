import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { FieldSelect, SelectItem } from "../ui/FieldSelect";
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Check, ChevronDown, Columns, FileCode2, GitCommitHorizontal, ListTree, MessageSquare, PanelTop, Plus, X } from "lucide-react";
import { z } from "zod";
import { t } from "../i18n";
import { highlightCode } from "../chat/syntax";
import {
  githubInlineComment, githubReviewVerdict, type GithubDetail, type GithubFile, type GithubInlineComment,
  type GithubInvoke, type GithubLocation, type GithubOverview, type GithubReviewThread, type GithubScope,
} from "./contract";
import { fileRange, parsePatch, type DiffLine } from "./diff";
import { GithubIconButton, Notice, formatDate, githubResult, scopeKey, useAction, useResource, useStored } from "./ui";

type CodeProps = {
  detail: GithubDetail; overview?: GithubOverview; scope: GithubScope; invoke: GithubInvoke; refresh: () => void;
  location: GithubLocation; revision: number; visible: boolean; onAsk?: (prompt: string) => void;
  renderComment: (done: () => void) => ReactNode;
  renderThread: (thread: GithubReviewThread) => ReactNode; threads?: GithubReviewThread[];
};
type Position = Pick<GithubInlineComment, "path" | "line" | "startLine"> & { side: "old" | "new" };
const pendingReviewSchema = z.object({
  head: z.string(), body: z.string(), verdict: githubReviewVerdict,
  comments: z.array(z.object({ id: z.string(), comment: githubInlineComment })).max(50),
});
type DraftReview = z.infer<typeof pendingReviewSchema>;

export function CodeView({ detail, overview, scope, invoke, revision, location, visible, refresh, renderComment, renderThread, threads, onAsk }: CodeProps) {
  const [commit, setCommit] = useState(location.commit ?? "");
  const [pickCommit, setPickCommit] = useState(Boolean(location.commit));
  const [drawer, setDrawer] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [editor, setEditor] = useState<Position>();
  const [focusPath, setFocusPath] = useState<string>();
  const [composer, setComposer] = useState<"comment" | "review">();
  const [layout, setLayout] = useStored<"unified" | "split">("hvc:github:diff-layout:v1", "unified",
    (value) => value === "split" ? "split" : "unified");
  const viewKey = "hvc:github:files-viewed:" + detail.ref.url + ":" + detail.headSha;
  const [viewed, setViewed] = useStored<{ key: string; paths: string[] }>("hvc:github:files-viewed:" + detail.ref.url,
    { key: viewKey, paths: [] }, (value) => z.object({ key: z.string(), paths: z.array(z.string()).max(3000) }).parse(value));
  const [review, setReview] = useStored<DraftReview>("hvc:github:review:" + scopeKey(scope) + ":" + detail.ref.url,
    emptyReview(detail.headSha), (value) => pendingReviewSchema.parse(value));
  const stale = review.head !== detail.headSha && Boolean(review.comments.length || review.body);
  const activeReview = stale || review.head === detail.headSha ? review : emptyReview(detail.headSha);
  const [viewAnchor, setViewAnchor] = useState<string>();
  const [lineAnchor, setLineAnchor] = useState<Position>();
  const [commitsMore, setCommitsMore] = useState<{ revision: number; rows: CommitRow[]; nextPage?: number }>();
  const [filesMore, setFilesMore] = useState<{ key: string; rows: GithubFile[]; nextPage?: number }>();
  const [lockedReview, setLockedReview] = useStored("hvc:github:review-unconfirmed:" + scopeKey(scope) + ":" + detail.ref.url, false,
    (value) => value === true);
  const target = detail.ref.url;
  const requestRevision = { expectedHeadSha: detail.headSha!, expectedBase: detail.baseBranch, expectedBaseSha: detail.baseSha };
  const key = JSON.stringify([target, scopeKey(scope), detail.headSha, detail.baseSha, detail.baseBranch, revision, commit]);
  const result = useResource(key, async () => {
    let page = await githubResult(invoke, { op: "files", scope, target, ...requestRevision, commit: commit || undefined }, "files");
    const rows = [...page.files];
    const digest = location.diff?.digest;
    while (digest && page.nextPage && page.nextPage <= 100 && !rows.some((file) => file.digest === digest || file.legacyDigest === digest)) {
      page = await githubResult(invoke, { op: "files", scope, target, ...requestRevision, commit: commit || undefined, page: page.nextPage }, "files");
      rows.push(...page.files);
    }
    return { rows, nextPage: page.nextPage };
  });
  const commits = useResource(pickCommit ? target + ":" + detail.headSha + ":" + revision : undefined,
    () => githubResult(invoke, { op: "commits", scope, target, ...requestRevision }, "commits"));
  const files = filesMore?.key === key ? filesMore.rows : result.value?.rows ?? [];
  const nextPage = filesMore?.key === key ? filesMore.nextPage : result.value?.nextPage;
  const commitRows = commitsMore?.revision === revision ? commitsMore.rows : commits.value?.commits ?? [];
  const commitNext = commitsMore?.revision === revision ? commitsMore.nextPage : commits.value?.nextPage;
  const paging = useAction();
  const composing = useAction(refresh);
  const container = useRef<HTMLDivElement>(null);
  const keyRef = useRef(key);
  keyRef.current = key;

  useEffect(() => {
    if (location.commit) setPickCommit(true);
    setCommit(location.commit ?? "");
  }, [location]);
  useEffect(() => {
    if (!visible || !location.diff) return;
    const { digest } = location.diff;
    const match = files.find((file) => file.digest === digest || file.legacyDigest === digest);
    if (match) {
      setExpanded((previous) => new Set([...previous, match.path]));
      setFocusPath(match.path);
    }
  }, [location.diff, files, visible]);
  useEffect(() => {
    if (!focusPath || !visible || !container.current) return;
    const file = Array.from(container.current.querySelectorAll<HTMLElement>("[data-gh-path]")).find((item) => item.dataset.ghPath === focusPath);
    let target = file;
    const anchor = location.diff;
    if (file && anchor?.start && anchor.side) {
      target = file.querySelector<HTMLElement>(`[data-gh-${anchor.side}="${anchor.start}"]`) ?? file;
    }
    target?.scrollIntoView?.({ block: "nearest" });
  }, [focusPath, expanded, visible, location.diff]);

  const byFile = useMemo(() => {
    const result = new Map<string, GithubReviewThread[]>();
    for (const thread of threads ?? []) result.set(thread.path, [...(result.get(thread.path) ?? []), thread]);
    return result;
  }, [threads]);

  const toggle = (path: string) => setExpanded((previous) => {
    const next = new Set(previous);
    if (next.has(path)) next.delete(path); else next.add(path);
    return next;
  });
  const reveal = (path: string) => {
    setExpanded((previous) => new Set([...previous, path]));
    setFocusPath(path);
  };
  const chooseLine = (position: Position, range: boolean) => {
    const sameFile = lineAnchor?.path === position.path && lineAnchor.side === position.side;
    if (range && sameFile && lineAnchor.line !== position.line) {
      setEditor({ ...position, startLine: Math.min(lineAnchor.line, position.line), line: Math.max(lineAnchor.line, position.line) });
    } else {
      setLineAnchor(position);
      setEditor(position);
    }
  };
  const canReview = Boolean(overview?.permissions.review && !commit);
  const viewedPaths = viewed.key === viewKey ? viewed.paths : [];
  const mark = (event: React.MouseEvent, path: string) => {
    const changedPaths = fileRange(files, path, event.shiftKey ? viewAnchor : undefined);
    const paths = new Set(viewedPaths);
    for (const file of changedPaths) {
      if (viewedPaths.includes(path)) paths.delete(file.path);
      else paths.add(file.path);
    }
    setViewed({ key: viewKey, paths: [...paths] });
    setViewAnchor(path);
  };

  const moreFiles = () => void paging.run(async () => {
    const page = await githubResult(invoke, { op: "files", scope, target, ...requestRevision, commit: commit || undefined, page: nextPage }, "files");
    if (keyRef.current === key) setFilesMore({ key, rows: [...files, ...page.files], nextPage: page.nextPage });
  }, false);
  const moreCommits = () => void paging.run(async () => {
    const page = await githubResult(invoke, { op: "commits", scope, target, ...requestRevision, page: commitNext }, "commits");
    if (keyRef.current === key) setCommitsMore({ revision, rows: [...commitRows, ...page.commits], nextPage: page.nextPage });
  }, false);

  const sendReview = (event: FormEvent) => {
    event.preventDefault();
    if (!canReview || stale || lockedReview) return;
    void composing.run(async () => {
      try {
        await githubResult(invoke, { op: "review", scope, target, ...requestRevision, verdict: activeReview.verdict,
          body: activeReview.body, comments: activeReview.comments.map((row) => row.comment) }, "updated");
      } catch (error) {
        if (error instanceof Error && /did not confirm|acknowledgement|connection|exited with a signal/i.test(error.message)) setLockedReview(true);
        throw error;
      }
      setReview(emptyReview(detail.headSha));
      setLockedReview(false);
      setComposer(undefined);
    });
  };

  return <section className="gh-code" ref={container}>
    <header className="gh-code-toolbar">
      <GithubIconButton title={t("File tree", "ファイルツリー")} aria-label={t("File tree", "ファイルツリー")} aria-expanded={drawer} onClick={() => setDrawer(!drawer)}><ListTree size={17} /></GithubIconButton>
      <Button size="xs" variant="outline" onClick={() => setPickCommit(!pickCommit)} aria-expanded={pickCommit}><GitCommitHorizontal size={16} />{commit ? commit.slice(0, 8) : t("All changes", "すべての変更")}</Button>
      <span className="gh-muted">{viewedPaths.length}/{detail.changedFiles ?? files.length} {t("viewed", "確認済み")}</span>
      <div className="gh-segment">
        <GithubIconButton title={t("Unified diff", "ユニファイド差分")} aria-label={t("Unified diff", "ユニファイド差分")} aria-pressed={layout === "unified"} onClick={() => setLayout("unified")}><PanelTop size={16} /></GithubIconButton>
        <GithubIconButton title={t("Side by side", "左右に表示")} aria-label={t("Side by side", "左右に表示")} aria-pressed={layout === "split"} onClick={() => setLayout("split")}><Columns size={16} /></GithubIconButton>
      </div>
    </header>
    {pickCommit && <div className="gh-commit-list">
      <button className="gh-result-row" aria-pressed={!commit} onClick={() => { setCommit(""); setPickCommit(false); setEditor(undefined); }}>
        <GitCommitHorizontal size={15} />{t("All changes", "すべての変更")}
      </button>
      {commits.loading && <Notice>{t("Loading commits…", "コミットを読み込み中…")}</Notice>}
      {commits.error && <Notice error={commits.error} retry={refresh} />}
      {commitRows.map((row) => <button key={row.sha} className="gh-result-row" aria-pressed={commit === row.sha} onClick={() => {
        setCommit(row.sha); setPickCommit(false); setEditor(undefined);
      }}>
        <GitCommitHorizontal size={15} /><span className="gh-result-content"><strong>{row.title}</strong>
          <span className="gh-result-meta"><code>{row.sha.slice(0, 8)}</code>{row.author && <span>{row.author}</span>}{formatDate(row.date)}</span></span>
      </button>)}
      {commitNext && <Button size="xs" variant="outline" disabled={paging.busy} onClick={moreCommits}>{t("Load more commits", "コミットをさらに読み込む")}</Button>}
    </div>}
    {drawer && <div className="gh-file-tree">
      {files.map((file) => <button className="gh-text-link" key={file.path} onClick={() => { reveal(file.path); setDrawer(false); }}>
        <FileCode2 size={14} /><code>{file.path}</code>{viewedPaths.includes(file.path) && <Check size={14} />}
      </button>)}
    </div>}
    {result.loading && <Notice>{t("Loading changed files…", "変更されたファイルを読み込み中…")}</Notice>}
    {result.error && <Notice error={result.error} retry={refresh} />}
    {!result.loading && !result.error && !files.length && <Notice>{t("There are no changed files.", "変更されたファイルはありません。")}</Notice>}
    {files.map((file) => <section className="gh-diff-file" key={file.path} data-gh-path={file.path}>
      <header>
        <button className="gh-file-title" aria-expanded={expanded.has(file.path)} onClick={() => toggle(file.path)}>
          <ChevronDown className={expanded.has(file.path) ? "gh-fold-open" : "gh-fold-closed"} size={15} />
          <FileCode2 size={15} /><code title={file.previousPath ? file.previousPath + " → " + file.path : file.path}>{file.path}</code>
        </button>
        <span className="gh-diff-count gh-added">+{file.additions}</span><span className="gh-diff-count gh-removed">−{file.deletions}</span>
        {!commit && <Button size="xs" variant="ghost-muted" aria-pressed={viewedPaths.includes(file.path)} title={t("Mark file viewed", "ファイルを確認済みにする")}
          onClick={(event) => mark(event, file.path)}>{viewedPaths.includes(file.path) && <Check size={14} />}{t("Viewed", "確認済み")}</Button>}
      </header>
      {expanded.has(file.path) && <>
        <FileDiff file={file} layout={layout} diffAnchor={location.diff} onLine={canReview && !stale ? chooseLine : undefined} />
        {editor?.path === file.path && canReview && <InlineEditor position={editor} canAdd={activeReview.comments.length < 50} onCancel={() => setEditor(undefined)}
          onAsk={onAsk && (() => {
            const side = editor.side === "old" ? "L" : "R";
            const anchor = "#diff-" + file.digest + (editor.startLine ? side + editor.startLine + "-" : "") + side + editor.line;
            onAsk(t(`Explain the change at ${detail.ref.url}/files${anchor}`, `${detail.ref.url}/files${anchor} の変更を説明してください。`));
          })}
          onAdd={(body) => {
            setReview({ ...activeReview, head: detail.headSha!, comments: [...activeReview.comments,
              { id: crypto.randomUUID(), comment: { ...editor, body } }] });
            setEditor(undefined);
            setComposer("review");
          }} />}
        {!commit && (byFile.get(file.path) ?? []).map(renderThread)}
      </>}
    </section>)}
    {paging.error && <Notice error={paging.error} />}
    {nextPage && <Button size="xs" variant="outline" className="gh-more" disabled={paging.busy} onClick={moreFiles}>{t("Load more files", "ファイルをさらに読み込む")}</Button>}

    {(overview?.permissions.comment || canReview) && <div className="gh-code-dock">
      {composer === "comment" && renderComment(() => setComposer(undefined))}
      {composer === "review" && <form className="gh-form gh-review-form" onSubmit={sendReview}>
        <div className="gh-section-head"><h3>{t("Review", "レビュー")}</h3><code>{detail.headSha?.slice(0, 12)}</code></div>
        {stale && <div className="gh-confirm"><span>{t("The draft review belongs to an earlier commit.", "下書きレビューは以前のコミットに対するものです。")}</span>
          <Button size="sm" variant="outline" type="button" onClick={() => { setReview(emptyReview(detail.headSha)); setLockedReview(false); }}>{t("Discard old draft", "古い下書きを破棄")}</Button>
        </div>}
        {lockedReview && <div className="gh-confirm"><span>{t("GitHub did not confirm the review. Check the timeline before sending it again.", "レビューの送信が確認できませんでした。再送する前にタイムラインを確認してください。")}</span>
          <Button size="sm" variant="outline" type="button" onClick={() => { setLockedReview(false); setReview(emptyReview(detail.headSha)); }}>{t("Clear confirmed draft", "確認した下書きを消去")}</Button>
        </div>}
        {activeReview.comments.map(({ id, comment }) => <div className="gh-queued-note" key={id}>
          <button type="button" className="gh-text-link" onClick={() => reveal(comment.path)}><code>{comment.path}:{comment.startLine ? `${comment.startLine}–` : ""}{comment.line}</code></button>
          <span>{comment.body}</span>
          <GithubIconButton type="button" aria-label={t("Remove draft comment", "下書きコメントを削除")} onClick={() =>
            setReview({ ...activeReview, comments: activeReview.comments.filter((item) => item.id !== id) })}><X size={15} /></GithubIconButton>
        </div>)}
        <label>{t("Review message", "レビューメッセージ")}
          <Textarea value={activeReview.body} rows={4} maxLength={65_536} readOnly={stale || lockedReview}
            onChange={(event) => setReview({ ...activeReview, body: event.target.value })} />
        </label>
        {composing.error && <Notice error={composing.error} />}
        <div className="gh-actions">
          <FieldSelect aria-label={t("Review verdict", "レビュー結果")} value={activeReview.verdict} disabled={stale || lockedReview}
            onValueChange={picked => setReview({ ...activeReview, verdict: githubReviewVerdict.parse(picked) })}>
            <SelectItem value="comment">{t("Comment", "コメント")}</SelectItem>
            {overview?.permissions.approve && <SelectItem value="approve">{t("Approve", "承認")}</SelectItem>}
            {overview?.permissions.approve && <SelectItem value="request-changes">{t("Request changes", "修正を要求")}</SelectItem>}
          </FieldSelect>
          <Button size="sm" type="submit" disabled={stale || lockedReview || composing.busy || !canReview ||
            (activeReview.verdict === "request-changes" && !activeReview.body.trim()) ||
            (activeReview.verdict === "comment" && !activeReview.body.trim() && !activeReview.comments.length) ||
            (activeReview.verdict !== "comment" && !overview?.permissions.approve)}>
            {composing.busy ? t("Submitting…", "送信中…") : t("Submit review", "レビューを送信")}
          </Button>
        </div>
      </form>}
      <div className="gh-actions">
        {overview?.permissions.comment && <Button size="xs" variant="outline" aria-expanded={composer === "comment"} onClick={() => setComposer(composer === "comment" ? undefined : "comment")}>
          <MessageSquare size={15} /> {t("Comment", "コメント")}</Button>}
        {(canReview || activeReview.comments.length > 0) && <Button size="xs" variant="outline" aria-expanded={composer === "review"} onClick={() => setComposer(composer === "review" ? undefined : "review")}>
          <Check size={15} /> {t("Review", "レビュー")}{activeReview.comments.length ? ` (${activeReview.comments.length})` : ""}</Button>}
      </div>
    </div>}
  </section>;
}

type CommitRow = import("./contract").GithubCommit;
function emptyReview(head: string | undefined): DraftReview { return { head: head ?? "", body: "", verdict: "comment", comments: [] }; }

function InlineEditor({ position, canAdd, onAsk, onAdd, onCancel }: {
  position: Position; canAdd: boolean; onAsk?: () => void; onAdd: (body: string) => void; onCancel: () => void;
}) {
  const [body, setBody] = useState("");
  return <form className="gh-inline-note gh-form" onSubmit={(event) => {
    event.preventDefault();
    if (canAdd && body.trim()) onAdd(body);
  }}>
    <label><span>{t("Line comment", "行コメント")} · <code>{position.path}:{position.startLine ? `${position.startLine}–` : ""}{position.line}</code></span>
      <Textarea rows={4} autoFocus value={body} onChange={(event) => setBody(event.target.value)} maxLength={65_536} /></label>
    <div className="gh-actions">
      {onAsk && <Button size="sm" variant="outline" type="button" onClick={onAsk}>{t("Ask in chat", "チャットで質問")}</Button>}
      <Button size="sm" variant="outline" type="button" onClick={onCancel}>{t("Cancel", "キャンセル")}</Button>
      <Button size="sm" type="submit" disabled={!body.trim() || !canAdd}>{t("Queue comment", "コメントを追加")}</Button>
    </div>
  </form>;
}

type DiffProps = { file: GithubFile; layout: "unified" | "split"; diffAnchor?: GithubLocation["diff"]; onLine?: (position: Position, range: boolean) => void };
function FileDiff({ file, layout, diffAnchor, onLine }: DiffProps) {
  const hunks = useMemo(() => {
    const language = file.path.split(".").at(-1);
    const parsed = parsePatch(file.patch ?? "");
    if ((file.patch?.length ?? 0) > 48 * 1024) return parsed;
    return parsed.map((hunk) => ({ ...hunk, lines: hunk.lines.map((line) => ({
      ...line, tokens: highlightCode(line.text, language),
    })) }));
  }, [file.patch, file.path]);
  const isAnchorFile = diffAnchor?.digest === file.digest || diffAnchor?.digest === file.legacyDigest;
  if (!hunks.length) return <Notice>{t("No text patch is available for this file.", "このファイルのテキスト差分はありません。")}</Notice>;
  const belongs = (side: "old" | "new", line: number | undefined) => {
    if (!isAnchorFile || !diffAnchor?.start || line === undefined) return false;
    return diffAnchor.side === side && (diffAnchor.endSide !== side ? line === diffAnchor.start : line >= diffAnchor.start && line <= (diffAnchor.end ?? diffAnchor.start)) ||
      diffAnchor.endSide === side && diffAnchor.side !== side && line === diffAnchor.end;
  };
  const number = (side: "old" | "new", line: number | undefined) => line === undefined ? <span className="gh-line-number" />
    : onLine ? <button className="gh-line-number" title={t("Add review comment · Shift for a range", "レビューコメントを追加 · Shift で範囲指定")}
      aria-label={t(`Comment on ${side} line ${line}`, `${side === "old" ? "変更前" : "変更後"}の ${line} 行目にコメント`)}
      onClick={(event) => onLine({ path: file.path, side, line }, event.shiftKey)}>{line}<Plus size={12} /></button>
      : <span className="gh-line-number">{line}</span>;

  return <div className={"gh-patch gh-patch-" + layout}>
    {hunks.map((hunk, hunkIndex) => <div className="gh-hunk" key={hunkIndex}>
      <div className="gh-hunk-header">{hunk.header}</div>
      {layout === "unified" ? hunk.lines.map((line, index) => <div key={index} className="gh-patch-line" data-kind={line.kind}
        data-gh-old={line.old} data-gh-new={line.new} data-highlighted={belongs("old", line.old) || belongs("new", line.new)}>
        {number("old", line.old)}{number("new", line.new)}<code>{line.kind === "addition" ? "+" : line.kind === "deletion" ? "−" : " "}{codeText(line)}</code>
      </div>) : splitRows(hunk).map(([old, next], index) => <div className="gh-split-row" key={index}>
        {([["old", old], ["new", next]] as const).map(([side, line]) => <div className="gh-patch-line" key={side}
          data-kind={line?.kind} data-gh-old={side === "old" ? line?.old : undefined} data-gh-new={side === "new" ? line?.new : undefined}
          data-highlighted={belongs(side, line?.[side])}>
          {number(side, line?.[side])}<code>{line ? codeText(line) : ""}</code>
        </div>)}
      </div>)}
    </div>)}
  </div>;
}

function codeText(line: DiffLine & { tokens?: ReturnType<typeof highlightCode> }) {
  return line.tokens?.map((token, index) => token.color
    ? <span key={index} className={"hvc-chat-token-" + token.color}>{token.text}</span> : token.text) ?? line.text;
}

export function splitRows<T extends DiffLine>(hunk: { lines: T[] }): [T | undefined, T | undefined][] {
  const rows: [T | undefined, T | undefined][] = [];
  let removed: T[] = [];
  let added: T[] = [];
  const flush = () => {
    for (let index = 0; index < Math.max(removed.length, added.length); index++) rows.push([removed[index], added[index]]);
    removed = [];
    added = [];
  };
  for (const line of hunk.lines) {
    if (line.kind === "deletion") removed.push(line);
    else if (line.kind === "addition") added.push(line);
    else {
      flush();
      rows.push([line, line]);
    }
  }
  flush();
  return rows;
}
