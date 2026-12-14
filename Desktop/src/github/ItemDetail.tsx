// Adapted from T3 Code v0.1.16 pullRequest/{PullRequestDetailLayout,PullRequestsUnavailableState}.tsx (MIT).
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { RefreshIcon } from "../ui/refresh-icon";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { FieldSelect, SelectItem } from "../ui/FieldSelect";
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  ArrowLeft, ArrowUpRight, Check, ChevronDown, CircleAlert, CircleDot, ExternalLink, FileCode2, FileDiff, GitMerge, GitPullRequestArrow, History,
  Link2, MessageSquare, Pencil, SmilePlus, X,
} from "lucide-react";
import { z } from "zod";
import { t } from "../i18n";
import {
  githubReaction, parseGithubLocation, type GithubReaction, type GithubReactionGroup, type GithubActivity, type GithubCheck, type GithubComment, type GithubDetail, type GithubInvoke,
  type GithubLocation, type GithubOverview, type GithubRequest, type GithubResponse, type GithubReviewThread, type GithubScope,
} from "./contract";
import { CodeView } from "./CodeView";
import {
  GithubIconButton, GithubMarkdown, Notice, StateIcon, formatDate, githubResult, scopeKey, stateName, useAction, useResource, useStored,
  type GithubNavigation,
} from "./ui";

type ItemDetailProps = {
  location: GithubLocation; scope: GithubScope; threadScope?: GithubScope;
  invoke: GithubInvoke; revision: number; refresh: () => void; showGuide?: boolean; visible: boolean;
  nav: GithubNavigation; onAsk?: (prompt: string) => void;
};
type DetailTab = Exclude<GithubLocation["tab"], "checks"> | "guide";
type DetailProps = {
  detail: GithubDetail; overview?: GithubOverview; scope: GithubScope; invoke: GithubInvoke; refresh: () => void; nav: GithubNavigation;
};

export function ItemDetail({ location, scope, threadScope, invoke, revision: currentRevision, refresh, showGuide, nav, onAsk, visible }: ItemDetailProps) {
  const pr = location.ref.kind === "pullRequest";
  const target = location.ref.url;
  const activeRevision = useRef(currentRevision);
  if (visible) activeRevision.current = currentRevision;
  const revision = activeRevision.current;
  const key = JSON.stringify([scopeKey(scope), target, revision]);
  const destination = location.tab === "checks" ? "summary" : location.tab;
  const [checksOpen, setChecksOpen] = useState(location.tab === "checks");
  const [tab, setTab] = useState<DetailTab>(destination);
  const [opened, setOpened] = useState<ReadonlySet<DetailTab>>(() => new Set([destination]));
  const [commentOpen, setCommentOpen] = useState(false);
  const [ready, setReady] = useState<GithubDetail>();
  const [linkState, setLinkState] = useState<string>();
  const select = (tab: DetailTab) => {
    setChecksOpen(false);
    setTab(tab);
    setOpened((previous) => new Set([...previous, tab]));
  };
  useEffect(() => {
    select(destination);
    setChecksOpen(location.tab === "checks");
  }, [location, destination]);
  const info = useResource(key, () => githubResult(invoke, { op: "detail", scope, kind: location.ref.kind, target }, "detail"));
  const detail = info.value?.detail ?? ready;
  const access = useResource(key, () => githubResult(invoke, { op: "overview", scope, kind: location.ref.kind, target }, "overview"));
  const overview = access.value?.overview;
  const guide = useResource(showGuide && pr ? key : undefined, () => githubResult(invoke, { op: "guide", scope, target }, "guide"));
  const activity = useResource(key, () => githubResult(invoke, { op: "activity", scope, kind: location.ref.kind, target }, "activity"));
  const link = useAction(refresh);
  useEffect(() => {
    if (info.value?.detail) {
      setReady(info.value.detail);
    }
  }, [info.value]);
  if (!detail && info.error) return <Empty role="alert" className="scrollbar-gutter-both min-h-0 justify-center-safe overflow-y-auto [&>*]:shrink-0">
    <EmptyMedia variant="icon">{pr ? <GitPullRequestArrow/> : <CircleDot/>}</EmptyMedia>
    <EmptyHeader>
      <EmptyTitle>{pr ? t("Could not load pull requests", "プルリクエストを読み込めませんでした") : t("Could not load issue", "Issue を読み込めませんでした")}</EmptyTitle>
      <EmptyDescription>{info.error}</EmptyDescription>
    </EmptyHeader>
    <div className="flex flex-wrap justify-center gap-2">
      <Button size="sm" variant="outline" onClick={refresh}><RefreshIcon size="sm"/>{t("Retry", "再試行")}</Button>
      <Button size="sm" variant="outline" onClick={() => void nav.openExternal(target)}>
        <ExternalLink className="size-3.5"/>{t("Open on GitHub", "GitHub で開く")}
      </Button>
    </div>
  </Empty>;
  if (!detail) return <div role="status" className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
    <RefreshIcon size="sm" refreshing/>{t("Loading GitHub details…", "GitHub の詳細を読み込み中…")}
  </div>;

  const props: DetailProps = { detail, overview, scope, invoke, refresh, nav };
  const tabs: {id: DetailTab; label: string}[] = [
    {id: "summary", label: t("Summary", "概要")},
    ...(guide.value?.enabled ? [{id: "guide" as const, label: t("Guide", "ガイド")}] : []),
    {id: "timeline", label: t("Timeline", "タイムライン")},
    ...(pr ? [{id: "code" as const, label: t("Code", "コード")}] : []),
  ];
  const failed = detail.checks.filter(item => item.phase === "failed" || item.phase === "actionRequired").length;
  const passing = detail.checks.filter(item => item.phase === "passed").length;
  const summary = !detail.checks.length ? t("No checks", "チェックなし")
    : failed ? t(failed + " failed", failed + " 件失敗") : t(passing + "/" + detail.checks.length + " passed", passing + "/" + detail.checks.length + " 件成功");
  const linkItem = () => {
    if (!threadScope) return;
    void link.run(async () => {
      const result = await githubResult(invoke, { op: "link", scope: threadScope, kind: detail.ref.kind, target }, "updated");
      setLinkState(result.alreadyLinked ? t("Already linked", "リンク済み") : t("Linked", "リンクしました"));
    });
  };

  return <article className="gh-detail">
    <header className="@container/pr-header grid min-w-0 shrink-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-x-2 pt-2">
      <div className="flex min-h-7 min-w-0 items-center gap-1.5 pl-4 text-xs text-muted-foreground">
        <StateIcon kind={detail.ref.kind} state={detail.state} draft={detail.draft} />
        <span className="min-w-0 truncate">{detail.ref.repository}</span>
        <span className="shrink-0 font-mono">#{detail.ref.number}</span>
        <span className="shrink-0">{stateName(detail.state, detail.draft)}</span>
      </div>
      <div className="mr-4 flex h-7 shrink-0 select-none items-center justify-end gap-1">
        <GithubIconButton aria-label={t("Refresh", "更新")} onClick={refresh}>
          <RefreshIcon size="sm" refreshing={info.loading}/>
        </GithubIconButton>
        <GithubIconButton aria-label={t("Open on GitHub", "GitHub で開く")} onClick={() => void nav.openExternal(target)}>
          <ArrowUpRight className="size-3.5"/>
        </GithubIconButton>
        {threadScope && <GithubIconButton aria-label={t("Link to thread", "スレッドにリンク")} title={linkState} disabled={link.busy} onClick={linkItem}>
          {linkState ? <Check className="size-3.5"/> : <Link2 className="size-3.5"/>}
        </GithubIconButton>}
        {pr && overview && <PullActions {...props} overview={overview} />}
      </div>
      <div className="col-span-2 mt-1 min-w-0 px-4 pb-4">
        <h2>{detail.title}</h2>
        <div className="mt-2 flex min-h-5 min-w-0 items-center gap-2 text-xs text-muted-foreground">
          {detail.author && <span className="truncate">@{detail.author}</span>}
          {formatDate(detail.createdAt)}
        </div>
        {pr && detail.headBranch && <div className="mt-4 flex min-h-5 min-w-0 items-center gap-2 text-xs text-muted-foreground">
          <span className="flex min-w-0 flex-1 items-center gap-1.5 font-mono text-xs text-muted-foreground/70" title={detail.headSha}>
            <span className="truncate">{detail.baseBranch}</span><ArrowLeft className="size-3.5 shrink-0 opacity-60"/>
            <span className="truncate">{detail.headBranch}</span>
          </span>
          {detail.changedFiles != null && <span className="ml-auto inline-flex items-center gap-1.5 tabular-nums">
            <FileDiff className="size-3.5"/>{detail.changedFiles}
          </span>}
        </div>}
        {link.error && <Notice error={link.error} />}
      </div>
    </header>
    <div className="flex min-w-0 shrink-0 flex-wrap items-center gap-2 border-t border-border/60 px-4 py-2">
      <ToggleGroup className="max-w-full shrink-0 overflow-x-auto" size="segmented" variant="segmented" aria-label={t("GitHub item sections", "GitHub 項目のセクション")}
        value={[tab]} onValueChange={values => {
          const selected = tabs.find(item => item.id === values[0]);
          if (selected) select(selected.id);
        }}>
        {tabs.map(({id, label}) => <Toggle key={id} value={id}>{label}</Toggle>)}
      </ToggleGroup>
      {pr && tab === "summary" && <div className="ml-auto flex h-4 min-w-0 flex-1 flex-wrap content-start items-center justify-end gap-x-1.5 overflow-hidden text-xs text-muted-foreground">
        <Popover open={visible && checksOpen} onOpenChange={setChecksOpen}>
          <PopoverTrigger render={<Button size="icon-micro" variant="ghost" className="size-4" aria-label={t("View checks", "チェックを表示")}/>}>
            {failed ? <CircleAlert className="size-3.5 text-destructive"/> : passing && passing === detail.checks.length
              ? <Check className="size-3.5 text-success-foreground"/> : <CircleDot className="size-3.5"/>}
          </PopoverTrigger>
          <PopoverPopup align="start" width="md" side="bottom" data-keybinding-modal="">
            <div className="mb-2 text-sm font-medium">{t("Checks", "チェック")}</div>
            <div className="mb-2 text-xs text-muted-foreground">{summary}</div>
            <Checks {...props} />
          </PopoverPopup>
        </Popover>
        <span className="whitespace-nowrap">{summary}</span>
      </div>}
    </div>
    <div className="gh-detail-scroll">
      {info.error && <Notice error={info.error} retry={refresh} />}
      {access.error && tab === "summary" && <Notice error={access.error} retry={refresh} />}
      {opened.has("summary") && <div role="tabpanel" hidden={tab !== "summary"}><Summary {...props} activity={activity} revision={revision} select={select} /></div>}
      {opened.has("timeline") && <div role="tabpanel" hidden={tab !== "timeline"}>
        <Timeline {...props} initial={activity} revision={revision} anchor={location.anchor} visible={visible && tab === "timeline"} />
      </div>}
      {pr && opened.has("code") && <div role="tabpanel" hidden={tab !== "code"}>
        <CodeView {...props} revision={revision} location={location} visible={visible && tab === "code"} onAsk={onAsk}
          renderComment={(done) => <CommentForm {...props} onDone={done} />}
          threads={activity.value?.activity.threads} renderThread={(thread) => <ReviewThread key={thread.id} thread={thread} {...props} />} />
      </div>}
      {pr && opened.has("guide") && <div role="tabpanel" hidden={tab !== "guide"}>
        <Guide {...props} value={guide.value} onAsk={onAsk} review={() => select("code")} />
      </div>}
    </div>
    {tab !== "code" && overview?.permissions.comment && <div className="gh-comment-dock">
      {commentOpen && <CommentForm {...props} onDone={() => setCommentOpen(false)} />}
      <Button size={commentOpen ? "icon-xs" : "sm"} variant={commentOpen ? "ghost-muted" : "default"} aria-expanded={commentOpen}
        aria-label={commentOpen ? t("Hide comment composer", "コメント入力欄を閉じる") : t("Write a comment", "コメントを書く")}
        title={commentOpen ? t("Hide comment composer", "コメント入力欄を閉じる") : t("Write a comment", "コメントを書く")}
        onClick={() => setCommentOpen(!commentOpen)}>{commentOpen ? <X size={16} /> : <><MessageSquare size={15} /> {t("Comment", "コメント")}</>}</Button>
    </div>}
  </article>;
}

const expectedRevision = (detail: GithubDetail) => ({ expectedHeadSha: detail.headSha!, expectedBase: detail.baseBranch, expectedBaseSha: detail.baseSha });
type ActivityResource = { value?: Extract<GithubResponse, { type: "activity" }>; loading: boolean; error?: string };

function Summary({ detail, overview, scope, invoke, refresh, nav, revision, activity, select }: DetailProps & { revision: number; activity: ActivityResource; select: (tab: DetailTab) => void }) {
  const [editing, setEditing] = useState(false);
  const pr = detail.ref.kind === "pullRequest";
  const status = overview?.issueStatus;
  const action = useAction(refresh);
  const updateState = (state: string) => void action.run(async () => {
    await githubResult(invoke, { op: "updateIssue", scope, target: detail.ref.url, state }, "updated");
  });
  const threads = activity.value?.activity.threads ?? [];
  return <div className="gh-summary">
    <section className="gh-detail-box">
      <header className="gh-section-head">
        <h3>{t("Description", "説明")}</h3>
        {overview?.permissions.update && <GithubIconButton aria-label={t("Edit title and description", "タイトルと説明を編集")}
          title={t("Edit title and description", "タイトルと説明を編集")} onClick={() => setEditing(!editing)}><Pencil size={15} /></GithubIconButton>}
      </header>
      {editing ? <EditDescription key={detail.ref.url} detail={detail} scope={scope} invoke={invoke} refresh={refresh} onClose={() => setEditing(false)} />
        : detail.body ? <GithubMarkdown text={detail.body} base={detail.ref.url} nav={nav} detail={detail} scope={scope} invoke={invoke} />
          : <p className="gh-muted">{t("No description.", "説明がありません。")}</p>}
      <ReactionBar detail={detail} scope={scope} invoke={invoke} refresh={refresh} groups={overview?.bodyReactions} enabled={overview?.canReact} />
    </section>

    <div className="gh-meta-grid">
      <Members {...{ detail, overview, scope, invoke, refresh, nav }} field="labels" />
      <Members {...{ detail, overview, scope, invoke, refresh, nav }} field={pr ? "reviewers" : "assignees"} />
      {!pr && overview && <section className="gh-detail-box">
        <header className="gh-section-head"><h3>{t("Status", "ステータス")}</h3></header>
        {overview.permissions.close || overview.permissions.reopen || overview.permissions.update ? <FieldSelect aria-label={t("Issue status", "Issue のステータス")}
          value={status?.value ?? detail.state} disabled={action.busy} onValueChange={picked => updateState(picked)}>
          {status && !overview.issueStates?.some((item) => item.value === status.value) && <SelectItem value={status.value}>{status.name}</SelectItem>}
          {overview.issueStates?.map((item) => <SelectItem value={item.value} key={item.value}>{issueStateLabel(item.name)}</SelectItem>)}
        </FieldSelect> : <span>{issueStateLabel(status?.name ?? stateName(detail.state))}</span>}
        {action.error && <Notice error={action.error} />}
      </section>}
    </div>

    {!pr && overview && overview.linkedPullRequests.length > 0 && <section className="gh-detail-box">
      <header className="gh-section-head"><h3>{t("Linked pull requests", "リンクされたプルリクエスト")}</h3></header>
      {overview.linkedPullRequests.map((row) => <button className="gh-text-link" key={row.ref.url} onClick={() => nav.openLocation({ ref: row.ref, tab: "summary" })}>
        <StateIcon kind={row.ref.kind} state={row.state} /> #{row.ref.number} {row.title}
      </button>)}
    </section>}
    {pr && <>
      {overview?.stack && <section className="gh-detail-box">
        <header className="gh-section-head"><h3>{t(`Stack #${overview.stack.number}`, `スタック #${overview.stack.number}`)}</h3></header>
        <ol className="gh-stack-list">{overview.stack.layers.map((row) => <li key={row.ref.url}>
          <button className="gh-text-link" aria-current={row.ref.url === detail.ref.url ? "true" : undefined}
            onClick={() => nav.openLocation({ ref: row.ref, tab: "summary" })}><StateIcon kind="pullRequest" state={row.state} /> #{row.ref.number} {row.title}</button>
        </li>)}</ol>
      </section>}
      {threads.length > 0 && <section className="gh-detail-box">
        <header className="gh-section-head"><h3>{t("Review threads", "レビュースレッド")}</h3><Button size="xs" variant="outline" onClick={() => select("timeline")}>{t("Open timeline", "タイムラインを開く")}</Button></header>
        {threads.slice(0, 8).map((thread) => <button className="gh-text-link" key={thread.id} onClick={() => {
          const url = thread.comments[0]?.url;
          const location = url ? parseGithubLocation(url) : undefined;
          if (location) nav.openLocation(location);
          else select("timeline");
        }}><MessageSquare size={15} /> <code>{thread.path}{thread.line ? `:${thread.line}` : ""}</code>
          {thread.isResolved && <span className="gh-muted">{t("Resolved", "解決済み")}</span>}</button>)}
      </section>}
    </>}
    {!pr && <Timeline {...{ detail, overview, scope, invoke, refresh, nav }} initial={activity} revision={revision} visible />}
  </div>;
}

function issueStateLabel(name: string) {
  const labels: Record<string, string> = { Open: t("Open", "オープン"), Closed: t("Closed", "クローズ済み"),
    Completed: t("Completed", "完了"), "Not planned": t("Not planned", "予定なし"), Duplicate: t("Duplicate", "重複") };
  return labels[name] ?? name;
}

function EditDescription({ detail, scope, invoke, refresh, onClose }: Pick<DetailProps, "detail" | "scope" | "invoke" | "refresh"> & { onClose: () => void }) {
  const [title, setTitle] = useState(detail.title);
  const [body, setBody] = useState(detail.body);
  const activity = useAction(refresh);
  function submit(event: FormEvent) {
    event.preventDefault();
    void activity.run(async () => {
      const core = { scope, target: detail.ref.url, title, body };
      await githubResult(invoke, detail.ref.kind === "pullRequest" ? { ...core, op: "updatePullRequest", ...expectedRevision(detail) } : { ...core, op: "updateIssue" }, "updated");
      onClose();
    });
  }
  return <form className="gh-form" onSubmit={submit}>
    <label>{t("Title", "タイトル")}<Input nativeInput size="sm" value={title} maxLength={1024} required onChange={(event) => setTitle(event.target.value)} /></label>
    <label>{t("Description", "説明")}<Textarea value={body} maxLength={65_536} rows={8} onChange={(event) => setBody(event.target.value)} /></label>
    {activity.error && <Notice error={activity.error} />}
    <div className="gh-actions"><Button size="sm" variant="outline" type="button" onClick={onClose}>{t("Cancel", "キャンセル")}</Button>
      <Button size="sm" type="submit" disabled={activity.busy || !title.trim() || title === detail.title && body === detail.body}>{t("Save", "保存")}</Button>
    </div>
  </form>;
}

type Field = "labels" | "reviewers" | "assignees";
function Members({ detail, overview, scope, invoke, refresh, field }: DetailProps & { field: Field }) {
  const [value, setValue] = useState("");
  const action = useAction(refresh);
  const item = field === "labels" ? t("Labels", "ラベル") : field === "reviewers" ? t("Reviewers", "レビュアー") : t("Assignees", "担当者");
  const editable = field === "reviewers" ? overview?.permissions.update || overview?.permissions.triage : overview?.permissions.triage;
  const save = (name: string, add: boolean) => void action.run(async () => {
    const target = detail.ref.url;
    const delta = field === "labels" ? add ? { addLabels: [name] } : { removeLabels: [name] }
      : field === "reviewers" ? add ? { requestReviewers: [name] } : { removeReviewers: [name] }
        : add ? { addAssignees: [name] } : { removeAssignees: [name] };
    const request: GithubRequest = detail.ref.kind === "pullRequest"
      ? { op: "updatePullRequest", scope, target, ...expectedRevision(detail), ...delta }
      : { op: "updateIssue", scope, target, ...delta };
    await githubResult(invoke, request, "updated");
    if (add) setValue("");
  });
  return <section className="gh-detail-box">
    <header className="gh-section-head"><h3>{item}</h3></header>
    <div className="gh-labels">{detail[field].map((name, index) => <span className="gh-chip" key={name + index}>
      {field !== "labels" && "@"}{name}
      {editable && <GithubIconButton type="button" disabled={action.busy} onClick={() => save(name, false)}
        aria-label={t(`Remove ${name}`, `${name} を削除`)} title={t(`Remove ${name}`, `${name} を削除`)}><X size={13} /></GithubIconButton>}
    </span>)}</div>
    {editable && <form className="gh-inline-form" onSubmit={(event) => { event.preventDefault(); if (value.trim()) save(value.trim(), true); }}>
      <Input nativeInput size="sm" value={value} maxLength={256} onChange={(event) => setValue(event.target.value)}
        aria-label={t(`Add to ${item.toLowerCase()}`, `${item}に追加`)} placeholder={field === "labels" ? t("Label name", "ラベル名") : t("GitHub login", "GitHub ログイン名")} />
      <Button size="sm" variant="outline" type="submit" disabled={!value.trim() || action.busy}>{t("Add", "追加")}</Button>
    </form>}
    {action.error && <Notice error={action.error} />}
  </section>;
}

function PullActions({ detail, overview, scope, invoke, refresh, nav }: DetailProps & { overview: GithubOverview }) {
  const { permissions, stack } = overview;
  const [method, setMethod] = useState(permissions.defaultMergeMethod ?? "squash");
  const [showActions, setShowActions] = useState(false);
  const [confirm, setConfirm] = useState<{ label: string; request: GithubRequest }>();
  const [base, setBase] = useState(detail.baseBranch ?? "");
  const action = useAction(refresh);
  const revision = expectedRevision(detail);
  const common = { scope, target: detail.ref.url, ...revision };
  const doAction = (request: GithubRequest, label: string) => setConfirm({ request, label });
  const lifecycle = (action: Extract<GithubRequest, { op: "lifecycle" }>["action"], label: string) =>
    doAction({ op: "lifecycle", ...common, action }, label);
  const update = (change: Pick<Extract<GithubRequest, { op: "updatePullRequest" }>, "state" | "ready" | "base">, label: string) =>
    doAction({ op: "updatePullRequest", ...common, ...change }, label);
  const rebase = () => void action.run(async () => {
    const result = await githubResult(invoke, { op: "previewStackRebase", ...common }, "stackRebasePreview");
    doAction({ op: "rebaseStack", ...common, expected: result.preview }, t("Rebase stack", "スタックをリベース"));
  }, false);
  const merging = (auto = false) => doAction({ op: "merge", ...common,
    method: permissions.mergeMethods.includes(method) ? method : permissions.defaultMergeMethod, auto, stack: Boolean(stack),
    expectedStack: layers.length && layers.every((layer) => layer.headSha) ? layers.map((layer) => ({ number: layer.ref.number, head: layer.headSha! })) : undefined },
    auto ? t("Enable auto-merge", "自動マージを有効にする") : stack ? t("Merge through this layer", "このレイヤーまでマージ") : t("Merge pull request", "プルリクエストをマージ"));
  const methodLabel = { merge: t("Merge commit", "マージコミット"), squash: t("Squash and merge", "スカッシュしてマージ"),
    rebase: t("Rebase and merge", "リベースしてマージ") };
  const selectedLayer = stack?.layers.findIndex((layer) => layer.ref.number === detail.ref.number) ?? -1;
  const layers = stack?.layers.slice(0, selectedLayer + 1).filter((layer) => layer.state !== "merged") ?? [];
  const canMerge = stack ? permissions.stackMerge && layers.length > 0 && layers.every((layer) => layer.state === "open" && layer.headSha) : permissions.merge;
  const canAutoMerge = stack ? permissions.stackAutoMerge && layers.length > 0 && layers.every((layer) => layer.state === "open" && layer.headSha) : permissions.autoMerge;
  const label = t("Pull request actions", "プルリクエストの操作");
  return <Popover open={showActions} onOpenChange={open => {
    if (action.busy) return;
    setShowActions(open);
    if (!open) { setConfirm(undefined); action.setError(undefined); }
  }}>
    <PopoverTrigger render={<Button size="xs" variant="outline" aria-label={label}/>}>
      <GitMerge className="size-3.5"/><span className="@max-[35rem]/pr-header:hidden">{label}</span>
      <ChevronDown className="size-3.5 text-muted-foreground"/>
    </PopoverTrigger>
    <PopoverPopup align="end" padding="none" className="max-w-[min(22rem,calc(100vw-2rem))]" data-keybinding-modal="">
    <div className="gh-action-menu">
      {(canMerge || canAutoMerge) && permissions.mergeMethods.length > 0 && <>
        <label>{t("Merge method", "マージ方式")}<FieldSelect value={permissions.mergeMethods.includes(method) ? method : permissions.defaultMergeMethod ?? permissions.mergeMethods[0] ?? ""}
          onValueChange={picked => setMethod(picked as typeof method)}>
          {permissions.mergeMethods.map((choice) => <SelectItem value={choice} key={choice}>{methodLabel[choice]}</SelectItem>)}
        </FieldSelect></label>
        {canMerge && <Button size="sm" variant="ghost" className="justify-start" onClick={() => merging()}>{stack ? t("Merge through this layer", "このレイヤーまでマージ") : t("Merge pull request", "プルリクエストをマージ")}</Button>}
        {canAutoMerge && !detail.autoMerge && <Button size="sm" variant="ghost" className="justify-start" onClick={() => merging(true)}>{t("Enable auto-merge", "自動マージを有効にする")}</Button>}
      </>}
      {permissions.disableAutoMerge && detail.autoMerge && <Button size="sm" variant="ghost" className="justify-start" onClick={() => lifecycle("disableAutoMerge", t("Disable auto-merge", "自動マージを無効にする"))}>{t("Disable auto-merge", "自動マージを無効にする")}</Button>}
      {permissions.queue && <Button size="sm" variant="ghost" className="justify-start" onClick={() => permissions.inQueue ? lifecycle("dequeue", t("Remove from merge queue", "マージキューから外す"))
        : lifecycle("enqueue", t("Add to merge queue", "マージキューに追加"))}>
        {permissions.inQueue ? t("Remove from merge queue", "マージキューから外す") : t("Add to merge queue", "マージキューに追加")}
      </Button>}
      {stack && permissions.stackRebase && <Button size="sm" variant="ghost" className="justify-start" disabled={action.busy} onClick={rebase}>{t("Rebase stack", "スタックをリベース")}</Button>}
      {permissions.ready && <Button size="sm" variant="ghost" className="justify-start" onClick={() => update({ ready: true }, t("Mark ready for review", "レビュー可能にする"))}>{t("Mark ready for review", "レビュー可能にする")}</Button>}
      {permissions.draft && <Button size="sm" variant="ghost" className="justify-start" onClick={() => update({ ready: false }, t("Convert to draft", "下書きに戻す"))}>{t("Convert to draft", "下書きに戻す")}</Button>}
      {permissions.close && <Button size="sm" variant="ghost" className="justify-start" onClick={() => update({ state: "closed" }, t("Close pull request", "プルリクエストを閉じる"))}>{t("Close pull request", "プルリクエストを閉じる")}</Button>}
      {permissions.reopen && <Button size="sm" variant="ghost" className="justify-start" onClick={() => update({ state: "open" }, t("Reopen pull request", "プルリクエストを再開"))}>{t("Reopen pull request", "プルリクエストを再開")}</Button>}
      {permissions.updateBranch && <Button size="sm" variant="ghost" className="justify-start" onClick={() => lifecycle("updateBranch", t("Update branch", "ブランチを更新"))}>{t("Update branch", "ブランチを更新")}</Button>}
      {permissions.canRebaseBranch && <Button size="sm" variant="ghost" className="justify-start" onClick={() => lifecycle("rebaseBranch", t("Update with rebase", "リベースで更新"))}>{t("Update with rebase", "リベースで更新")}</Button>}
      {permissions.maintainerEdits && <Button size="sm" variant="ghost" className="justify-start" onClick={() => detail.maintainerCanModify
        ? lifecycle("disallowMaintainerEdits", t("Disallow maintainer edits", "メンテナーの編集を禁止"))
        : lifecycle("allowMaintainerEdits", t("Allow maintainer edits", "メンテナーの編集を許可"))}>
        {detail.maintainerCanModify ? t("Disallow maintainer edits", "メンテナーの編集を禁止") : t("Allow maintainer edits", "メンテナーの編集を許可")}
      </Button>}
      {permissions.deleteBranch && <Button size="xs" variant="destructive" onClick={() => lifecycle("deleteBranch", t("Delete branch", "ブランチを削除"))}>{t("Delete branch", "ブランチを削除")}</Button>}
      {permissions.revert && <Button size="sm" variant="ghost" className="justify-start" onClick={() => lifecycle("revert", t("Create revert pull request", "取り消しのプルリクエストを作成"))}>{t("Create revert pull request", "取り消しのプルリクエストを作成")}</Button>}
      {permissions.workflowApproval && detail.checks.some((check) => check.phase === "actionRequired") &&
        <Button size="sm" variant="ghost" className="justify-start" onClick={() => lifecycle("approveWorkflows", t("Approve workflow runs", "ワークフローの実行を承認"))}>{t("Approve workflow runs", "ワークフローの実行を承認")}</Button>}
      {permissions.update && detail.state === "open" && <form className="gh-inline-form" onSubmit={(event) => {
        event.preventDefault();
        update({ base: base.trim() }, t("Change base branch", "ベースブランチを変更"));
      }}>
        <Input nativeInput size="sm" value={base} maxLength={256} onChange={(event) => setBase(event.target.value)} aria-label={t("Base branch", "ベースブランチ")} />
        <Button size="sm" variant="outline" type="submit" disabled={!base.trim() || base.trim() === detail.baseBranch}>{t("Change base", "ベースを変更")}</Button>
      </form>}
      {confirm && <div className="gh-confirm">
        <strong>{confirm.label}</strong><span>#{detail.ref.number} · <code>{detail.headSha?.slice(0, 12)}</code> · <code>{detail.baseBranch}</code></span>
        {confirm.request.op === "merge" && confirm.request.auto && <span>{t("GitHub may merge later pushes when requirements are met.", "条件を満たすと GitHub は後からプッシュされたコミットもマージできます。")}</span>}
        {confirm.request.op === "rebaseStack" && <>
          <span>{t("Base revision", "ベースのリビジョン")} · <code>{confirm.request.expected.base.branch}@{confirm.request.expected.base.head.slice(0, 12)}</code></span>
          {confirm.request.expected.layers.map((layer) => <span key={layer.number}>#{layer.number} · <code>{layer.repository}:{layer.branch}@{layer.head.slice(0, 12)}</code></span>)}
          <span>{t("Rebase rewrites the listed branches. Each push checks the head shown here.", "リベースは表示したブランチを書き換えます。各プッシュは表示中の先端コミットを確認します。")}</span>
        </>}
        {confirm.request.op === "merge" && layers.map((layer) => <span key={layer.ref.url}>#{layer.ref.number} · <code>{layer.headSha?.slice(0, 12)}</code> · {layer.title}</span>)}
        <div className="gh-actions">
          <Button size="xs" variant="outline" disabled={action.busy} onClick={() => setConfirm(undefined)}>{t("Cancel", "キャンセル")}</Button>
          <Button size="sm" disabled={action.busy} onClick={() => void action.run(async () => {
            const result = await githubResult(invoke, confirm.request, "updated");
            setConfirm(undefined);
            setShowActions(false);
            if (result.ref.url !== detail.ref.url) nav.openLocation({ ref: result.ref, tab: "summary" });
          })}>{action.busy ? t("Applying…", "実行中…") : t("Confirm", "確認")}</Button>
        </div>
      </div>}
      {action.error && <Notice error={action.error} />}
    </div>
    </PopoverPopup>
  </Popover>;
}

function Timeline({ detail, overview, invoke, scope, refresh, nav, revision, anchor, visible, initial: base }: DetailProps &
  { revision: number; anchor?: string; visible: boolean; initial: ActivityResource }) {
  const { ref } = detail;
  const [pages, setPages] = useState<{ revision: number; activity: GithubActivity }>();
  const activity = pages?.revision === revision ? pages.activity : base.value?.activity;
  const action = useAction();
  const container = useRef<HTMLDivElement>(null);
  const currentRevision = useRef(revision);
  const deepLinkPages = useRef(0);
  useEffect(() => { deepLinkPages.current = 0; }, [anchor, revision]);
  currentRevision.current = revision;
  function more() {
    if (!activity?.nextCursor) return;
    const cursor = activity.nextCursor;
    void action.run(async () => {
      const next = await githubResult(invoke, { op: "activity", scope, kind: ref.kind, target: ref.url, cursor }, "activity");
      if (currentRevision.current === revision) setPages({ revision, activity: {
        comments: [...activity.comments, ...next.activity.comments],
        threads: [...activity.threads, ...next.activity.threads], events: [...activity.events, ...next.activity.events],
        nextCursor: next.activity.nextCursor,
      } });
    }, false);
  }
  useEffect(() => {
    if (!anchor || !visible || !activity || !container.current) return;
    const item = Array.from(container.current.querySelectorAll<HTMLElement>("[data-gh-anchor]"))
      .find((node) => node.dataset.ghAnchor === anchor);
    if (!item) {
      if (activity.nextCursor && deepLinkPages.current++ < 20) more();
      return;
    }
    const disclosure = item.closest("details");
    if (disclosure) disclosure.open = true;
    item.scrollIntoView?.({ block: "nearest" });
  }, [anchor, visible, activity]);

  const entries = [
    ...(activity?.comments ?? []).map((comment) => ({ type: "comment" as const, date: comment.createdAt, key: comment.id, comment })),
    ...(activity?.threads ?? []).map((thread) => ({ type: "thread" as const, date: thread.comments.at(-1)?.createdAt ?? "", key: thread.id, thread })),
    ...(activity?.events ?? []).map((event) => ({ type: "event" as const, date: event.createdAt, key: event.id, event })),
  ].sort((left, right) => right.date.localeCompare(left.date));
  return <div className="gh-timeline" ref={container}>
    {base.loading && <Notice>{t("Loading activity…", "アクティビティを読み込み中…")}</Notice>}
    {base.error && <Notice error={base.error} retry={refresh} />}
    {activity && !entries.length && <Notice>{t("No activity yet.", "アクティビティはありません。")}</Notice>}
    {entries.map((entry) => entry.type === "comment"
      ? <CommentCard key={entry.key} comment={entry.comment} {...{ detail, overview, scope, invoke, refresh, nav }} />
      : entry.type === "thread" ? <ReviewThread key={entry.key} thread={entry.thread} anchor={anchor} {...{ detail, overview, scope, invoke, refresh, nav }} />
        : <div className="gh-timeline-event" key={entry.key}><History size={14} /> <span>{entry.event.author ? `@${entry.event.author}` : "GitHub"}</span>
          {entry.event.commit ? <button className="gh-text-link" onClick={() => nav.openLocation({ ref, tab: "code", commit: entry.event.commit!.sha })}>
            <code>{entry.event.commit.sha.slice(0, 8)}</code> {entry.event.commit.title}
          </button> : <span>{eventLabel(entry.event.type)}</span>}{formatDate(entry.date)}</div>)}
    {action.error && <Notice error={action.error} />}
    {activity?.nextCursor && <Button size="xs" variant="outline" className="gh-more" disabled={action.busy} onClick={more}>{t("Load older activity", "以前のアクティビティを読み込む")}</Button>}
  </div>;
}

function eventLabel(type: string) {
  const labels: Record<string, string> = {
    ClosedEvent: t("closed this item", "この項目をクローズ"),
    ReopenedEvent: t("reopened this item", "この項目を再開"),
    LabeledEvent: t("added a label", "ラベルを追加"),
    UnlabeledEvent: t("removed a label", "ラベルを削除"),
    AssignedEvent: t("added an assignee", "担当者を追加"),
    UnassignedEvent: t("removed an assignee", "担当者を削除"),
    RenamedTitleEvent: t("changed the title", "タイトルを変更"),
    MergedEvent: t("merged this pull request", "プルリクエストをマージ"),
    ReadyForReviewEvent: t("marked ready for review", "レビュー可能に変更"),
    ConvertToDraftEvent: t("converted to draft", "下書きに変更"),
    ReviewRequestedEvent: t("requested review", "レビューを依頼"),
    ReviewRequestRemovedEvent: t("removed a review request", "レビュー依頼を取り消し"),
    HeadRefForcePushedEvent: t("force-pushed the branch", "ブランチを強制プッシュ"),
    BaseRefChangedEvent: t("changed the base branch", "ベースブランチを変更"),
  };
  return labels[type] ?? type;
}

function CommentCard({ comment, detail, overview, scope, invoke, refresh, nav }: DetailProps & { comment: GithubComment }) {
  const [edit, setEdit] = useState(false);
  const [body, setBody] = useState(comment.body);
  const action = useAction(refresh);
  const anchor = comment.url && parseGithubLocation(comment.url)?.anchor;
  return <article className="gh-comment-card" data-gh-anchor={anchor || undefined}>
    <header>
      <strong>{comment.author ? "@" + comment.author : t("Unknown author", "不明な作成者")}</strong>
      {comment.reviewState && <span className="gh-chip">{reviewLabel(comment.reviewState)}</span>}
      {formatDate(comment.createdAt)}
      {comment.url && <GithubIconButton aria-label={t("Open comment on GitHub", "GitHub でコメントを開く")}
        onClick={() => void nav.openExternal(comment.url!)}><ArrowUpRight size={14} /></GithubIconButton>}
      {comment.canEdit && <GithubIconButton title={t("Edit comment", "コメントを編集")} aria-label={t("Edit comment", "コメントを編集")}
        onClick={() => { setBody(comment.body); setEdit(!edit); }}><Pencil size={14} /></GithubIconButton>}
    </header>
    {edit ? <form className="gh-form" onSubmit={(event) => {
      event.preventDefault();
      void action.run(async () => {
        await githubResult(invoke, { op: "editComment", scope, kind: detail.ref.kind, target: detail.ref.url, id: comment.id, kindOfComment: comment.kind, body }, "updated");
        setEdit(false);
      });
    }}>
      <Textarea rows={4} value={body} onChange={(event) => setBody(event.target.value)} maxLength={65_536} aria-label={t("Edit comment", "コメントを編集")} />
      {action.error && <Notice error={action.error} />}
      <div className="gh-actions"><Button size="sm" variant="outline" type="button" onClick={() => setEdit(false)}>{t("Cancel", "キャンセル")}</Button>
        <Button size="sm" type="submit" disabled={action.busy || !body.trim() || body === comment.body}>{t("Save", "保存")}</Button></div>
    </form> : comment.body && (comment.minimized
      ? <details><summary>{t("Minimized comment", "非表示のコメント")}</summary><GithubMarkdown text={comment.body} base={detail.ref.url} nav={nav} detail={detail} scope={scope} invoke={invoke} /></details>
      : <GithubMarkdown text={comment.body} base={detail.ref.url} nav={nav} detail={detail} scope={scope} invoke={invoke} />)}
    <ReactionBar detail={detail} scope={scope} invoke={invoke} refresh={refresh} groups={comment.reactions}
      enabled={comment.canReact && overview?.permissions.comment} subject={{ id: comment.id, kind: comment.kind }} />
  </article>;
}

const emoji = {
  THUMBS_UP: "👍", THUMBS_DOWN: "👎", LAUGH: "😄", HOORAY: "🎉", CONFUSED: "😕", HEART: "❤️", ROCKET: "🚀", EYES: "👀",
};
function reactionLabel(reaction: GithubReaction) {
  return {
    THUMBS_UP: t("Thumbs up", "賛成"), THUMBS_DOWN: t("Thumbs down", "反対"), LAUGH: t("Laugh", "笑い"),
    HOORAY: t("Hooray", "お祝い"), CONFUSED: t("Confused", "困惑"), HEART: t("Heart", "ハート"),
    ROCKET: t("Rocket", "ロケット"), EYES: t("Eyes", "注目"),
  }[reaction];
}
function ReactionBar({ detail, scope, invoke, refresh, groups = [], enabled, subject }:
  Pick<DetailProps, "detail" | "scope" | "invoke" | "refresh"> & {
    groups?: GithubReactionGroup[]; enabled?: boolean; subject?: Extract<GithubRequest, { op: "react" }>["subject"];
  }) {
  const [open, setOpen] = useState(false);
  const action = useAction(refresh);
  if (!enabled && !groups.some((group) => group.count)) return null;
  function toggle(reaction: GithubReaction) {
    void action.run(async () => {
      const selected = groups.some((group) => group.reaction === reaction && group.selected);
      await githubResult(invoke, { op: "react", scope, kind: detail.ref.kind, target: detail.ref.url, subject, reaction,
        selected: !selected, expectedHeadSha: detail.headSha }, "updated");
      setOpen(false);
    });
  }
  return <>
    <div className="gh-reactions">
      {groups.filter((group) => group.count > 0).map((group) => <button className="gh-chip" key={group.reaction}
        disabled={!enabled || action.busy} aria-pressed={group.selected} aria-label={reactionLabel(group.reaction)} onClick={() => toggle(group.reaction)}>
        {emoji[group.reaction]} {group.count}
      </button>)}
      {enabled && <GithubIconButton title={t("Add reaction", "リアクションを追加")} aria-label={t("Add reaction", "リアクションを追加")}
        aria-expanded={open} onClick={() => setOpen(!open)}><SmilePlus size={15} /></GithubIconButton>}
      {enabled && open && <div className="gh-reaction-picker" aria-label={t("Reactions", "リアクション")}>
        {githubReaction.options.map((reaction) => <GithubIconButton key={reaction} disabled={action.busy}
          title={reactionLabel(reaction)} aria-pressed={groups.some((group) => group.reaction === reaction && group.selected)}
          aria-label={reactionLabel(reaction)} onClick={() => toggle(reaction)}>{emoji[reaction]}</GithubIconButton>)}
      </div>}
    </div>
    {action.error && <Notice error={action.error} />}
  </>;
}

function reviewLabel(state: string) {
  if (state === "APPROVED") return t("Approved", "承認済み");
  if (state === "CHANGES_REQUESTED") return t("Changes requested", "修正要求");
  if (state === "COMMENTED") return t("Commented", "コメント済み");
  if (state === "DISMISSED") return t("Dismissed", "却下済み");
  return state;
}

export function ReviewThread({ thread, anchor, ...props }: DetailProps & { thread: GithubReviewThread; anchor?: string }) {
  const { detail, invoke, scope, refresh } = props;
  const action = useAction(refresh);
  const [reply, setReply] = useState(false);
  const shouldOpen = Boolean(anchor && thread.comments.some((comment) => comment.url && parseGithubLocation(comment.url)?.anchor === anchor));
  return <details className="gh-review-thread" open={shouldOpen || undefined}>
    <summary><MessageSquare size={14} /><code>{thread.path}{thread.line ? ":" + thread.line : ""}</code>
      {thread.isResolved ? <span className="gh-chip">{t("Resolved", "解決済み")}</span> : null}
      {thread.isOutdated ? <span className="gh-chip">{t("Outdated", "古い差分")}</span> : null}
      <span className="gh-muted">{thread.comments.length}</span></summary>
    <div className="gh-thread-content">
      {thread.comments.map((comment) => <CommentCard key={comment.id} comment={comment} {...props} />)}
      <div className="gh-actions">
        {thread.canReply && <Button size="xs" variant="outline" type="button" onClick={() => setReply(!reply)}>{t("Reply", "返信")}</Button>}
        {(thread.isResolved ? thread.canUnresolve : thread.canResolve) && <Button size="xs" variant="outline" disabled={action.busy} onClick={() => void action.run(async () => {
          await githubResult(invoke, { op: "resolveReviewThread", scope, target: detail.ref.url, ...expectedRevision(detail), id: thread.id, resolved: !thread.isResolved }, "updated");
        })}>{thread.isResolved ? t("Reopen thread", "スレッドを再開") : t("Resolve thread", "スレッドを解決")}</Button>}
      </div>
      {action.error && <Notice error={action.error} />}
      {reply && <CommentForm {...props} reviewThreadId={thread.id} onDone={() => setReply(false)} />}
    </div>
  </details>;
}

const pendingComment = z.object({
  body: z.string(), viewer: z.string(), previousId: z.number().int().nonnegative(), viewerId: z.string().optional(),
  targetId: z.string().optional(), previousNodeIds: z.array(z.string()).optional(),
}).optional();
export function CommentForm({ detail, overview, invoke, scope, refresh, reviewThreadId, onDone }: DetailProps &
  { reviewThreadId?: string; onDone?: () => void }) {
  const ref = detail.ref;
  const [body, setBody] = useState("");
  const [status, setStatus] = useState<string>();
  const [after, setAfter] = useState<"open" | "closed">();
  const [saved, setPending] = useStored("hvc:github:pending-comment:" + scopeKey(scope) + ":" + ref.url + ":" + (reviewThreadId ?? ""), undefined,
    (value) => pendingComment.parse(value ?? undefined));
  const pendingFromHost = useResource(reviewThreadId ? undefined : scopeKey(scope) + ref.url, () =>
    githubResult(invoke, { op: "pendingComment", scope, target: ref.url, kind: ref.kind }, "commentReceipt"));
  const remote = pendingFromHost.value?.pending;
  const [checked, setChecked] = useState(false);
  const pending = saved ?? (!checked && remote ? { ...remote.baseline, body: remote.body } : undefined);
  const action = useAction(refresh);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!body.trim() || pending) return;
    void action.run(async () => {
      const baseline = reviewThreadId ? undefined :
        (await githubResult(invoke, { op: "prepareComment", scope, target: ref.url, kind: ref.kind }, "commentBaseline")).baseline;
      if (baseline) setPending({ body, ...baseline });
      const result = await invoke({ op: "comment", scope, target: ref.url, kind: ref.kind, body, reviewThreadId, after, baseline,
        expectedHeadSha: detail.headSha });
      if (result.type === "commentRejected") {
        setPending(undefined);
        throw new Error(result.message);
      }
      if (result.type === "commentPending") {
        setPending({ body: result.body, ...result.baseline });
        setStatus(t("GitHub did not confirm the comment. Check its result before submitting again.", "コメントの送信が確認できませんでした。再送する前に結果を確認してください。"));
        return;
      }
      if (result.type !== "updated") throw new Error(t("GitHub returned an unexpected response.", "GitHub の応答が予期した形式ではありません。"));
      setPending(undefined);
      setChecked(true);
      setBody("");
      setAfter(undefined);
      setStatus(undefined);
      onDone?.();
    });
  }

  return <form className="gh-form gh-comment-form" onSubmit={submit}>
    <label>{reviewThreadId ? t("Reply", "返信") : t("Comment", "コメント")}
      <Textarea value={pending?.body ?? body} readOnly={Boolean(pending)} rows={4} maxLength={65_536} onChange={(event) => setBody(event.target.value)} />
    </label>
    {action.error && <Notice error={action.error} />}
    {status && <Notice>{status}</Notice>}
    <div className="gh-actions">
      {pending ? <Button size="sm" variant="outline" type="button" disabled={action.busy} onClick={() => void action.run(async () => {
        const result = await githubResult(invoke, { op: "checkComment", scope, target: ref.url, kind: ref.kind,
          body: pending.body, baseline: { viewer: pending.viewer, previousId: pending.previousId, viewerId: pending.viewerId, targetId: pending.targetId, previousNodeIds: pending.previousNodeIds } }, "commentCheck");
        if (result.found) {
          setPending(undefined);
          setChecked(true);
          setStatus(t("Comment confirmed on GitHub.", "GitHub でコメントを確認しました。"));
          setBody("");
          setAfter(undefined);
          onDone?.();
        } else setStatus(t("The submitted comment is still unconfirmed.", "送信したコメントはまだ確認できません。"));
      })}>{t("Check result", "結果を確認")}</Button> : <>
        {!reviewThreadId && (overview?.permissions.close || overview?.permissions.reopen) && <FieldSelect value={after ?? ""} aria-label={t("Comment action", "コメントの操作")}
          onValueChange={picked => setAfter(picked ? picked as typeof after : undefined)}>
          <SelectItem value="">{t("Comment", "コメント")}</SelectItem>
          {overview.permissions.close && <SelectItem value="closed">{t("Close with comment", "コメントして閉じる")}</SelectItem>}
          {overview.permissions.reopen && <SelectItem value="open">{t("Reopen with comment", "コメントして再開")}</SelectItem>}
        </FieldSelect>}
        <Button size="sm" type="submit" disabled={!body.trim() || action.busy}>{action.busy ? t("Sending…", "送信中…") : t("Submit", "送信")}</Button>
      </>}
    </div>
  </form>;
}

function phaseLabel(phase: string) {
  switch (phase) {
    case "passed": return t("Passed", "成功");
    case "failed": return t("Failed", "失敗");
    case "pending": return t("Pending", "保留中");
    case "actionRequired": return t("Action required", "操作が必要");
    default: return t("Unknown", "不明");
  }
}

function Checks({ detail, overview, invoke, scope, refresh, nav }: DetailProps) {
  const [selected, setSelected] = useState<GithubCheck>();
  const [log, setLog] = useState<{ text: string; truncated: boolean }>();
  const [confirm, setConfirm] = useState<GithubCheck>();
  const action = useAction();
  function load(check: GithubCheck) {
    setSelected(check);
    setLog(undefined);
    void action.run(async () => {
      const result = await githubResult(invoke, { op: "checkLog", scope, target: detail.ref.url, ...expectedRevision(detail), name: check.name, checkUrl: check.url }, "log");
      setLog(result);
    }, false);
  }
  return <section className="gh-checks">
    {!detail.checks.length && <Notice>{t("No checks reported for this commit.", "このコミットのチェック結果はありません。")}</Notice>}
    {detail.checks.map((check, index) => {
      const job = Boolean(check.url && /^https:\/\/github\.com\/[^/]+\/[^/]+\/actions\/runs\/\d+\/job\/\d+/.test(check.url));
      return <div className="gh-check-row" key={check.name + index} data-phase={check.phase}>
        {check.phase === "passed" ? <Check size={16} /> : check.phase === "failed" ? <X size={16} /> : <CircleAlert size={16} />}
        <div><strong>{check.name}</strong><span>{check.workflow ? `${check.workflow} · ` : ""}{phaseLabel(check.phase)}</span></div>
        {job && (check.phase === "failed" || check.phase === "actionRequired") && <Button size="xs" variant="outline" disabled={action.busy} onClick={() => load(check)}>{t("View log", "ログを表示")}</Button>}
        {job && check.phase === "failed" && overview?.permissions.triage && <Button size="xs" variant="outline" disabled={action.busy} onClick={() => setConfirm(check)}>{t("Rerun", "再実行")}</Button>}
        {check.url && <GithubIconButton title={t("Open check on GitHub", "GitHub でチェックを開く")} aria-label={t("Open check on GitHub", "GitHub でチェックを開く")}
          onClick={() => void nav.openExternal(check.url!)}><ArrowUpRight size={15} /></GithubIconButton>}
      </div>;
    })}
    {confirm && <div className="gh-confirm"><strong>{t(`Rerun ${confirm.name}?`, `${confirm.name} を再実行しますか？`)}</strong>
      <div className="gh-actions"><Button size="xs" variant="outline" onClick={() => setConfirm(undefined)}>{t("Cancel", "キャンセル")}</Button>
        <Button size="sm" disabled={action.busy} onClick={() => void action.run(async () => {
          const result = await githubResult(invoke, { op: "rerunChecks", scope, target: detail.ref.url, ...expectedRevision(detail),
            name: confirm.name, checkUrl: confirm.url }, "rerun");
          const failed = result.checks.find((row) => !row.rerun);
          if (failed) throw new Error(failed.detail ?? t("GitHub could not rerun this check.", "GitHub はこのチェックを再実行できませんでした。"));
          setConfirm(undefined);
          refresh();
        }, false)}>{t("Confirm rerun", "再実行を確認")}</Button></div>
    </div>}
    {action.error && <Notice error={action.error} retry={selected ? () => load(selected) : undefined} />}
    {selected && <div className="gh-log">
      <header className="gh-section-head"><h3>{selected.name}</h3><GithubIconButton aria-label={t("Close log", "ログを閉じる")} onClick={() => setSelected(undefined)}><X size={15} /></GithubIconButton></header>
      {action.busy && !log ? <Notice>{t("Loading check log…", "チェックログを読み込み中…")}</Notice> : null}
      {log && <>{log.truncated && <span className="gh-muted">{t("Showing the end of the job log.", "ジョブログの末尾を表示しています。")}</span>}<pre>{log.text}</pre></>}
    </div>}
  </section>;
}

function Guide({ detail, invoke, scope, refresh, nav, value, onAsk, review }: DetailProps & {
  value?: Extract<GithubResponse, { type: "guide" }>; onAsk?: (prompt: string) => void; review: () => void;
}) {
  const action = useAction(refresh);
  const progress = useAction();
  const [written, setWritten] = useState<typeof value>();
  const result = written ?? value;
  const guide = result?.guide;
  const stale = guide && guide.headSha !== detail.headSha;
  const position = guide?.position ?? 0;
  const stop = guide?.stops?.[position];
  const stopCount = guide?.stops?.length ?? 0;

  function visit(next: number) {
    if (!guide || next === position || next < 0 || next >= stopCount) return;
    const seen = [...new Set([...(guide.seen ?? []), position])];
    void progress.run(async () => {
      setWritten(await githubResult(invoke, { op: "guideProgress", scope, target: detail.ref.url, expectedHeadSha: guide.headSha, position: next, seen }, "guide"));
    }, false);
  }
  function question(text: string) {
    const references = stop?.excerpts.map((item) => `- ${item.path}:${item.start}–${item.end} (${item.side})`).join("\n") ?? "";
    onAsk?.(t(`For ${detail.ref.url} at ${guide?.headSha}, consider “${stop?.title ?? detail.title}”.\n\n${text}\n\n${references}`,
      `${guide?.headSha} 時点の ${detail.ref.url} について「${stop?.title ?? detail.title}」を確認してください。\n\n${text}\n\n${references}`));
  }
  return <div className="gh-guide">
    <div className="gh-actions">
      {review && guide && <Button size="xs" variant="outline" onClick={review}>{t("Review changes", "変更をレビュー")}</Button>}
      {onAsk && guide && !stop && <Button size="xs" variant="outline" onClick={() => question(guide.markdown)}>{t("Ask in chat", "チャットで質問")}</Button>}
      <Button size="sm" disabled={action.busy || !result?.enabled} onClick={() => void action.run(async () => {
        setWritten(await githubResult(invoke, { op: "guide", scope, target: detail.ref.url, generate: true }, "guide"));
      }, false)}>{action.busy ? t("Writing guide…", "ガイドを作成中…") : t("Write guide", "ガイドを書く")}</Button>
    </div>
    {action.error && <Notice error={action.error} />}
    {progress.error && <Notice error={progress.error} />}
    {result?.error && <Notice error={result.error} />}
    {stale && <Notice>{t("This guide describes an earlier revision.", "このガイドは以前のリビジョンを説明しています。")}</Notice>}
    {guide?.limitedContext && <Notice>{t("The guide covers the available diff context.", "ガイドは取得できた差分を対象にしています。")}</Notice>}
    {stop && <section className="gh-detail-box">
      <nav className="gh-guide-stops" aria-label={t("Guide stops", "ガイドの項目")}>
        {guide?.stops?.map((item, index) => <Button size="xs" variant="outline" key={index} type="button" disabled={progress.busy}
          aria-current={position === index ? "step" : undefined} onClick={() => visit(index)}>
          {guide.seen?.includes(index) && <Check size={14} />}{item.title}
        </Button>)}
      </nav>
      <h3>{stop.title}</h3>
      <GithubMarkdown text={stop.summary} base={detail.ref.url} nav={nav} detail={detail} scope={scope} invoke={invoke} />
      {stop.attention && <Notice>{stop.attention.note}</Notice>}
      {stop.excerpts.map((item, index) => <div className="gh-guide-excerpt" key={index}>
        <button className="gh-text-link" disabled={stale || !item.digest} onClick={() => nav.openLocation({
          ref: detail.ref, tab: "code", diff: { digest: item.digest, start: item.start, end: item.end, side: item.side, endSide: item.side },
        })}><FileCode2 size={14} /><code>{item.path}:{item.start}–{item.end}</code></button>
        {item.caption && <p>{item.caption}</p>}
        <pre>{item.lines.join("\n")}</pre>
      </div>)}
      {stop.files.map((file, index) => <div key={index}><code>{file.path}</code> <span className="gh-muted">{file.note}</span></div>)}
      {stop.notes.map((note, index) => <div key={index}><h3>{note.title}</h3>
        <GithubMarkdown text={note.body} base={detail.ref.url} nav={nav} detail={detail} scope={scope} invoke={invoke} />
      </div>)}
      {onAsk && stop.questions.length > 0 && <ul className="gh-guide-questions">{stop.questions.map((item, index) => <li key={index}>
        <button className="gh-text-link" onClick={() => question(item)}><MessageSquare size={14} />{item}</button>
      </li>)}</ul>}
      <div className="gh-actions">
        <Button size="xs" variant="outline" disabled={!position || progress.busy} onClick={() => visit(position - 1)}>{t("Previous", "前へ")}</Button>
        {position + 1 < stopCount
          ? <Button size="xs" variant="outline" disabled={progress.busy} onClick={() => visit(position + 1)}>{t("Next", "次へ")}</Button>
          : <Button size="xs" variant="outline" onClick={review}>{t("Finish guide", "ガイドを終了")}</Button>}
      </div>
    </section>}
    {guide && !stop && guide.markdown && <GithubMarkdown text={guide.markdown} base={detail.ref.url} nav={nav} detail={detail} scope={scope} invoke={invoke} />}
  </div>;
}
