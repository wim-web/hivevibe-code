import { useServerFn } from "@tanstack/react-start";
import { useCallback, useEffect, useRef, useState } from "react";
import { checkSummary, mergeBlockLabel } from "../../../Desktop/src/github/checks";
import type { GithubDetail, GithubItemRef, GithubKind } from "../../../Desktop/src/github/contract";
import { parsePatch } from "../../../Desktop/src/github/diff";
import { threadGithub } from "../api";
import type { LinkedItem, RemoteGithub, RemoteGithubResult } from "../shared/protocol";
import { attempt, keyFor, messageKey, problem } from "./Composer";
import { GithubForm, type GithubEdit, type GithubFormProps, type Revision } from "./GithubForm";
import { Icon } from "./icons";
import { Markdown } from "./Markdown";
import { Sheet } from "./Sheet";
import { useText, type Text } from "./text";

export type GithubTarget = GithubItemRef | GithubKind | "create";
type Open = (target: GithubTarget) => void;
type ReadRequest = Extract<RemoteGithub, { op: "files" | "list" | "overview" | "preparePullRequest" }>;
type Request = (action: RemoteGithub, key?: string) => Promise<RemoteGithubResult>;

function status(state: LinkedItem["state"], t: Text) {
  switch (state) {
    case "open": return t("Open", "オープン");
    case "draft": return t("Draft", "下書き");
    case "closed": return t("Closed", "クローズ");
    case "merged": return t("Merged", "マージ済み");
    default: return "";
  }
}

function PullIcon({ state }: { state: LinkedItem["state"] }) {
  return <Icon name={state === "merged" ? "merge" : state === "closed" ? "pullRequestClosed"
    : state === "draft" ? "pullRequestDraft" : "pullRequest"} />;
}

export function PullRequestButton({ pull, open, card }: { pull?: LinkedItem; open: Open; card?: boolean }) {
  const t = useText();
  const label = pull ? `PR #${pull.ref.number} · ${pull.title}` : t("Pull requests and issues", "プルリクエストと Issue");
  if (card && pull) {
    const { stats, checks } = pull;
    return <button type="button" className="linked-pull" onClick={() => open(pull.ref)}>
      <span className="linked-pull-line">
        <span className={`pr-${pull.state ?? "unknown"}`}><PullIcon state={pull.state} /></span>
        <span className="linked-title">{pull.title}</span>
        <span className="muted">#{pull.ref.number}</span><Icon name="right" size={14} />
      </span>
      {(checks || stats?.files != null) && <span className="linked-pull-stats">
        {checks && <span className={`check-${checks}`}><CheckIcon phase={checks} /> CI {stats?.total ? `${stats.passing}/${stats.total}` : ""}</span>}
        {stats?.files != null && <span className="linked-count">{t(stats.files === 1 ? "1 file" : stats.files + " files", stats.files + " ファイル")}</span>}
        {stats?.additions != null && <span className="check-passed">+{stats.additions}</span>}
        {stats?.deletions != null && <span className="check-failed">−{stats.deletions}</span>}
      </span>}
    </button>;
  }
  return <button type="button" className="thread-github" aria-label={label} onClick={() => open(pull?.ref ?? "pullRequest")}>
    <span className={`pull-badge pr-${pull?.state ?? "unknown"}`}>
      <PullIcon state={pull?.state} />{pull ? "#" + pull.ref.number : "PR"}<Icon name="down" size={13} />
    </span>
  </button>;
}

function initialRequest(target: GithubTarget): ReadRequest {
  if (target === "create") return { op: "preparePullRequest" };
  if (typeof target === "string") return { op: "list", kind: target };
  return { op: "overview", kind: target.kind, target: target.url };
}

// Each mounted page owns its reads. Discard a late answer when the user has changed items or refreshed.
function usePage(ask: Request, initial: ReadRequest) {
  const [request, load] = useState(initial);
  const [result, setResult] = useState<RemoteGithubResult>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    void ask(request).then(next => {
      if (!active) return;
      setResult(previous => {
        if (next.type === "files" && previous?.type === "files") return { ...next, files: [...previous.files, ...next.files] };
        if (next.type === "list" && previous?.type === "list") return { ...next, items: [...previous.items, ...next.items] };
        return next;
      });
    }, reason => { if (active) setError(reason.message); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [ask, request]);
  const t = useText();
  const notice = loading ? <p className="notice" role="status">{t("Loading…", "読み込み中…")}</p>
    : error ? <div role="alert"><p className="error">{error}</p>
      <button type="button" onClick={() => load({ ...request })}>{t("Retry", "再試行")}</button></div> : null;
  return { result, load, notice };
}

export function GithubSheet({ threadID, initial, linked, close }: {
  threadID: string; initial: GithubTarget; linked: LinkedItem[]; close: () => void;
}) {
  const t = useText();
  const invoke = useServerFn(threadGithub);
  const ask = useCallback<Request>(async (request, key = messageKey()) => {
    const outcome = await attempt(() => invoke({ data: { threadID, request, key } }));
    if (!outcome.ok || !outcome.github) throw new Error(problem(outcome.ok ? "server" : outcome.error, t));
    return outcome.github;
  }, [invoke, t, threadID]);
  const [target, setTarget] = useState(initial);
  const [generation, setGeneration] = useState(0);
  const [edit, setEdit] = useState<GithubEdit>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const asked = useRef<ReturnType<typeof keyFor> | null>(null);
  const open: Open = next => {
    setEdit(undefined);
    setTarget(next);
    setGeneration(g => g + 1);
    setNotice("");
    setError("");
    asked.current = null;
  };
  const save = async (action: Exclude<RemoteGithub, ReadRequest>) => {
    if (saving) return;
    setSaving(true);
    setError("");
    asked.current = keyFor(asked.current, JSON.stringify(action));
    try {
      const result = await ask(action, asked.current.key);
      if (result.type !== "updated") throw new Error(problem("server", t));
      open(result.ref);
      setNotice(action.op === "review" ? t("Review submitted.", "レビューを送信しました。")
        : action.op === "merge" ? t("Merged.", "マージしました。")
        : action.op === "createPullRequest" && result.created ? t("Pull request created.", "PR を作成しました。")
        : action.op === "updateIssue" ? t("Issue updated.", "Issue を更新しました。") : "");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally { setSaving(false); }
  };
  const item = typeof target === "object" ? target : undefined;
  const creating = target === "create";
  const heading = creating ? t("Create pull request", "PR を作成") : item
    ? (item.kind === "issue" ? "Issue #" : "PR #") + item.number : t("Pull requests and issues", "プルリクエストと Issue");
  const cancel = () => {
    if (creating) open("pullRequest");
    else { setEdit(undefined); setError(""); }
  };
  return <Sheet label={heading} close={() => { if (!saving) close(); }} className="thread-sheet github-sheet">
    <div className="github-head">
      {edit ? <button type="button" disabled={saving} onClick={cancel}><Icon name="back" />{t("Back", "戻る")}</button>
        : (item || creating) && <button type="button" disabled={saving} onClick={() => open(item?.kind ?? "pullRequest")}><Icon name="back" />{t("List", "一覧")}</button>}
      <h2>{heading}</h2>
      {!edit && !creating && <button type="button" className="icon-button" aria-label={t("Refresh", "更新")} onClick={() => open(target)}><Icon name="refresh" /></button>}
      <button type="button" className="icon-button" aria-label={t("Close", "閉じる")} disabled={saving} onClick={close}><Icon name="x" size={19} /></button>
    </div>
    {notice && !edit && <p role="status" className="check-passed">{notice}</p>}
    <GithubPage key={generation} {...{ ask, target, linked, open, edit, setEdit, save, cancel, saving, error }} />
  </Sheet>;
}

function GithubPage({ ask, target, linked, open, edit, setEdit, ...form }: {
  ask: Request; target: GithubTarget; linked: LinkedItem[]; open: Open; edit?: GithubEdit; setEdit: (edit: GithubEdit) => void;
} & Omit<GithubFormProps, "mode">) {
  const { result, load, notice } = usePage(ask, initialRequest(target));
  const t = useText();
  const item = typeof target === "object" ? target : undefined;
  const [tab, setTab] = useState("summary");
  if (edit) return <GithubForm mode={edit} {...form} />;
  if (target === "create") {
    if (result?.type !== "creation") return <div className="thread-sheet-body">{notice}</div>;
    const existing = result.target.existing;
    return existing ? <div className="thread-sheet-body"><p>{t("This branch already has a pull request.", "このブランチには既に PR があります。")}</p>
      <button type="button" onClick={() => open(existing)}>PR #{existing.number}<Icon name="right" /></button></div>
      : <GithubForm mode={{ kind: "create", target: result.target }} {...form} />;
  }
  if (typeof target === "string") {
    const list = result?.type === "list" ? result : undefined;
    const links = linked.filter(row => row.ref.kind === target);
    const rows = new Map(links.map(row => [row.ref.url, row]));
    for (const row of list?.items ?? []) rows.set(row.ref.url, { ref: row.ref, title: row.title,
      state: row.draft && row.state === "open" ? "draft" : row.state });
    return <>
      <div className="github-tabs">
        <button type="button" aria-pressed={target === "pullRequest"} onClick={() => open("pullRequest")}>{t("Pull requests", "プルリクエスト")}</button>
        <button type="button" aria-pressed={target === "issue"} onClick={() => open("issue")}>Issue</button>
      </div>
      <div className="thread-sheet-body">
        {list && <p className="muted">{list.repository}</p>}
        {[...rows.values()].map(row => <ItemRow key={row.ref.url} item={row} open={open}
          linked={links.some(link => link.ref.url === row.ref.url)} />)}
        {notice ?? (!rows.size && <p className="notice">{t("No items found.", "項目がありません。")}</p>)}
        {!notice && list?.nextCursor && <button type="button" onClick={() => load({ op: "list", kind: target, cursor: list.nextCursor })}>
          {t("Load more", "さらに読み込む")}</button>}
      </div>
      {target === "pullRequest" && <div className="thread-sheet-actions">
        <button type="button" className="primary" onClick={() => open("create")}><Icon name="pullRequest" />{t("Create pull request", "PR を作成")}</button>
      </div>}
    </>;
  }
  if (result?.type !== "overview") return <div className="thread-sheet-body">{notice}
    {item && <a href={item.url} target="_blank" rel="noopener noreferrer">{t("Open on GitHub", "GitHub で開く")}</a>}</div>;
  const { overview } = result;
  const { detail, permissions } = overview;
  const { ref, checks } = detail;
  const pr = ref.kind === "pullRequest";
  const revision = reviewRevision(detail);
  // As on the Mac, a stack's layer cannot be merged past the rules on its own.
  const bypass = !permissions.merge && permissions.adminMerge === true && !overview.stack;
  const state = detail.draft && detail.state === "open" ? "draft" : detail.state;
  const ci = checkSummary(detail);
  return <>
    <div className="github-heading">
      <h2>{detail.title}</h2>
      <div className="github-meta">
        <span className={`pull-badge pr-${state}`}>{pr ? <PullIcon state={state} /> : <Icon name="circleDot" />}{status(state, t)}</span>
        {pr && <code>{detail.baseBranch} ← {detail.headBranch}</code>}
      </div>
    </div>
    {pr && <div className="github-tabs">
      <button type="button" aria-pressed={tab === "summary"} onClick={() => setTab("summary")}>{t("Summary", "概要")}</button>
      <button type="button" aria-pressed={tab === "diff"} onClick={() => setTab("diff")}>{t("Diff", "差分")} {detail.changedFiles}</button>
      <button type="button" aria-pressed={tab === "ci"} onClick={() => setTab("ci")}>CI {checks.length ? `${ci.passing}/${checks.length}` : ""}</button>
    </div>}
    <div className="thread-sheet-body" key={tab}>
      {tab === "summary" && <>
        <p className="muted">{detail.author && `@${detail.author} · `}<a href={ref.url} target="_blank" rel="noopener noreferrer">{ref.repository}#{ref.number}</a></p>
        {detail.body ? <Markdown text={detail.body} /> : <p className="muted">{t("No description.", "説明はありません。")}</p>}
        {detail.labels.length > 0 && <p className="muted">{detail.labels.join(" · ")}</p>}
        {pr && <>
          <button type="button" className="github-item" onClick={() => setTab("ci")}>
            <CheckIcon phase={ci.state} />CI · {checks.length ? t(`${ci.passing} of ${checks.length} passed`, `${checks.length} 件中 ${ci.passing} 件成功`)
              : emptyChecks(detail, t)}<Icon name="right" /></button>
          {detail.reviewDecision && <p>{t("Review", "レビュー")} · {detail.reviewDecision}</p>}
          {permissions.mergeBlock && <p className="muted">{mergeBlockLabel(permissions.mergeBlock, t)}</p>}
          {!revision && <p className="muted">{t("Refresh to verify the revision.", "更新してコミットを確認してください。")}</p>}
          {linked.filter(row => row.ref.kind === "issue").map(row => <ItemRow key={row.ref.url} item={row} open={open} linked />)}
        </>}
        {overview.linkedPullRequests.map(row => <ItemRow key={row.ref.url} item={row} open={open} />)}
      </>}
      {tab === "ci" && (checks.length ? checks.map((check, index) => <div key={index} className="github-item">
        <CheckIcon phase={check.phase} /><span>{check.workflow && check.workflow + " / "}{check.name}</span><small>{check.status}</small>
      </div>) : <p className="muted">{emptyChecks(detail, t)}</p>)}
      {tab === "diff" && (revision ? <Files ask={ask} revision={revision} /> : t("Revision unavailable.", "コミットを確認できません。"))}
    </div>
    {pr && revision && (permissions.review || permissions.merge || bypass) && <div className="thread-sheet-actions">
      {permissions.review && <button type="button" onClick={() => setEdit({ kind: "review", overview, revision })}>{t("Review", "レビュー")}</button>}
      {permissions.merge && <button type="button" className="primary" onClick={() => setEdit({ kind: "merge", overview, revision })}>
        <Icon name="merge" />{t("Merge…", "マージ…")}</button>}
      {bypass && <button type="button" className="destructive" onClick={() => setEdit({ kind: "merge", overview, revision, admin: true })}>
        <Icon name="merge" />{t("Bypass rules and merge…", "ルールを無視してマージ…")}</button>}
    </div>}
    {!pr && (permissions.update || permissions.close || permissions.reopen) && <div className="thread-sheet-actions">
      {permissions.update && <button type="button" onClick={() => setEdit({ kind: "edit", overview })}>{t("Edit", "編集")}</button>}
      {(permissions.close || permissions.reopen) && <button type="button" onClick={() => setEdit({ kind: "state", overview })}>
        {permissions.close ? t("Close issue…", "クローズ…") : t("Reopen…", "再オープン…")}</button>}
    </div>}
  </>;
}

function emptyChecks(detail: GithubDetail, t: Text) {
  return detail.checksAvailable ? t("No checks", "チェックなし") : t("Checks unavailable", "チェックを取得できません");
}

function CheckIcon({ phase }: { phase: string }) {
  const failed = phase === "failed" || phase === "actionRequired";
  return <span className={failed ? "check-failed" : phase === "passed" ? "check-passed" : "muted"}>
    <Icon name={failed ? "circleX" : phase === "passed" ? "circleCheck" : phase === "pending" || phase === "running" ? "clock" : "circleDot"} />
  </span>;
}

function ItemRow({ item, open, linked }: { item: LinkedItem; open: Open; linked?: boolean }) {
  const t = useText();
  return <button type="button" className="github-item" onClick={() => open(item.ref)}>
    <span className={`pr-${item.state ?? "unknown"}`}>{item.ref.kind === "issue" ? <Icon name="circleDot" /> : <PullIcon state={item.state} />}</span>
    <span className="github-title">{item.title}<small>#{item.ref.number} {status(item.state, t)}{linked && t(" · Linked", " · リンク済み")}</small></span>
    <Icon name="right" />
  </button>;
}

function reviewRevision({ ref, headSha, baseBranch, baseSha }: GithubDetail): Revision | undefined {
  return headSha && baseBranch && baseSha ? {
    target: ref.url, expectedHeadSha: headSha, expectedBase: baseBranch, expectedBaseSha: baseSha,
  } : undefined;
}

function Files({ ask, revision }: { ask: Request; revision: Revision }) {
  const t = useText();
  const { result, load, notice } = usePage(ask, { op: "files", ...revision, page: 1 });
  if (result?.type !== "files") return notice;
  return <>
    {!result.files.length && <p>{t("No changed files.", "変更ファイルはありません。")}</p>}
    {result.files.map((file, i) => <details className="github-file" key={file.digest} open={i === 0}>
      <summary>{file.previousPath && file.previousPath + " → "}{file.path} <span className="check-passed">+{file.additions}</span>
        {" "}<span className="check-failed">−{file.deletions}</span></summary>
      {file.patch ? parsePatch(file.patch).map((hunk, n) => <div key={n} className="patch">
        <div className="patch-header">{hunk.header}</div>
        {hunk.lines.map((line, k) => <div key={k} className={line.kind}>
          <span>{line.new ?? line.old}</span><span>{line.kind === "addition" ? "+" : line.kind === "deletion" ? "−" : " "}</span>
          <code>{line.text}</code>
        </div>)}
      </div>) : <p className="muted">{t("No text diff available.", "テキスト差分はありません。")}</p>}
    </details>)}
    {notice}
    {!notice && result.nextPage && <button type="button" onClick={() => load({ op: "files", ...revision, page: result.nextPage! })}>
      {t("More files", "さらに読み込む")}</button>}
  </>;
}
