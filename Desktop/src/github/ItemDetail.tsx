// Adapted from T3 Code v0.1.16 pullRequest/{PullRequestDetailLayout,PullRequestsUnavailableState}.tsx (MIT).
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { RefreshIcon } from "../ui/refresh-icon";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { AlertDialog, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogPopup, AlertDialogTitle } from "../ui/alert-dialog";
import {
  Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuRadioItemIndicator, MenuSeparator, MenuTrigger,
} from "../ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { FieldSelect, SelectItem } from "../ui/FieldSelect";
import { Fragment, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  ArrowLeft, ArrowUpDown, ArrowUpRight, Check, ChevronDown, ChevronUp, CircleAlert, CircleDot, Clock, Ellipsis, ExternalLink, FileCode2, FileDiff, GitBranch,
  GitCommitHorizontal, GitMerge, GitPullRequestArrow, GitPullRequestClosed, GitPullRequestDraft, History, Layers, Link2, ListMinus, ListPlus, MessageSquare, Pencil,
  Play, Plus, RefreshCw, RotateCcw, SmilePlus, Tag, Trash2, UserCheck, UserX, Users, X, type LucideIcon,
} from "lucide-react";
import { z } from "zod";
import { t } from "../i18n";
import {
  githubReaction, type GithubReaction, type GithubReactionGroup, type GithubActivity, type GithubCheck, type GithubComment, type GithubDetail, type GithubInvoke,
  type GithubLocation, type GithubMergeBlock, type GithubOverview, type GithubRequest, type GithubResponse, type GithubReviewThread, type GithubScope,
} from "./contract";
import { checkSummary, isRunning } from "./checks";
import { CodeView } from "./CodeView";
import { commentAnchor, timelineCounts, timelineEntries, timelineRows, type TimelineEvent, type TimelineRow } from "./timelineRows";
import {
  GithubIconButton, GithubMarkdown, Notice, RelativeTime, StateIcon, githubResult, scopeKey, stateName, useAction, useResource, useStored,
  type GithubNavigation,
} from "./ui";

type ItemDetailProps = {
  live?: GithubDetail; location: GithubLocation; scope: GithubScope; threadScope?: GithubScope;
  invoke: GithubInvoke; revision: number; refresh: () => void; showGuide?: boolean; visible: boolean;
  nav: GithubNavigation; onAsk?: (prompt: string) => void;
};
type DetailTab = Exclude<GithubLocation["tab"], "checks"> | "guide";
type DetailProps = {
  detail: GithubDetail; overview?: GithubOverview; scope: GithubScope; invoke: GithubInvoke; refresh: () => void; nav: GithubNavigation;
};

export function ItemDetail({ live, location, scope, threadScope, invoke, revision: currentRevision, refresh, showGuide, nav, onAsk, visible }: ItemDetailProps) {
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
  const info = useResource(pr && !visible ? undefined : key, () => githubResult(invoke, { op: "detail", scope, kind: location.ref.kind, target }, "detail"));
  const detail = live ?? info.value?.detail ?? ready;
  const access = useResource(key, () => githubResult(invoke, { op: "overview", scope, kind: location.ref.kind, target }, "overview"));
  const overview = access.value?.overview;
  const guide = useResource(showGuide && pr ? key : undefined, () => githubResult(invoke, { op: "guide", scope, target }, "guide"));
  const activity = useActivityFeed(
    useResource(key, () => githubResult(invoke, { op: "activity", scope, kind: location.ref.kind, target }, "activity")), revision,
    async (cursor) => (await githubResult(invoke, { op: "activity", scope, kind: location.ref.kind, target, cursor }, "activity")).activity,
  );
  const [newestFirst, setNewestFirst] = useStored("hvc:github:timeline-newest-first", true, (value) => value !== false);
  const order = <Button size="xs" variant="ghost-muted" className="-mr-1.5 shrink-0" title={t("Timeline order", "タイムラインの表示順")}
    onClick={() => setNewestFirst(!newestFirst)}>
    <ArrowUpDown className="size-3"/>{newestFirst ? t("Newest first", "新しい順") : t("Oldest first", "古い順")}
  </Button>;
  const link = useAction(refresh);
  const merge = useAction(refresh);
  useEffect(() => {
    if (detail) setReady(detail);
  }, [detail]);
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
  const { state: checkState, failed, running, passing } = checkSummary(detail);
  const summary = checkState === "none" ? t("No checks", "チェックなし")
    : checkState === "unknown" ? t("Checks unknown", "チェック不明")
    : checkState === "failed" ? t(failed + " failed", failed + " 件失敗")
    : checkState === "running" ? t(running + " running", running + " 件実行中")
    : checkState === "pending" ? t("Checks pending", "チェック待ち")
    : t(passing + "/" + detail.checks.length + " passed", passing + "/" + detail.checks.length + " 件成功");
  const counts = timelineCounts(activity.activity);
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
        {pr && overview && <PullActions {...props} overview={overview} merge={merge} visible={visible} />}
      </div>
      <div className="col-span-2 mt-1 min-w-0 px-4 pb-3">
        <h2>{detail.title}</h2>
        <div className="mt-1.5 flex min-h-5 min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          {detail.author && <span className="truncate font-medium text-foreground">{detail.author}</span>}
          {detail.author && <span aria-hidden className="opacity-50">·</span>}
          {detail.updatedAt
            ? <span className="shrink-0">{t("updated", "更新")} <RelativeTime value={detail.updatedAt}/></span>
            : <RelativeTime className="shrink-0" value={detail.createdAt}/>}
        </div>
        {pr && detail.headBranch && <div className="mt-2 flex min-h-5 min-w-0 items-center gap-2 text-xs text-muted-foreground">
          <span className="flex min-w-0 flex-1 items-center gap-1.5 font-mono text-xs" title={detail.headSha}>
            <span className="max-w-[40%] shrink-0 truncate">{detail.baseBranch}</span><ArrowLeft className="size-3.5 shrink-0 opacity-60"/>
            <span className="truncate">{detail.headBranch}</span>
          </span>
          {detail.changedFiles != null && <span className="ml-auto inline-flex shrink-0 items-center gap-1.5 tabular-nums"
            title={t("Files changed", "変更されたファイル")}>
            <FileDiff className="size-3.5"/>{t(detail.changedFiles === 1 ? "1 file" : detail.changedFiles + " files", detail.changedFiles + " ファイル")}
          </span>}
        </div>}
        {link.error && <Notice error={link.error} />}
        {merge.error && <Notice error={merge.error} />}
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
      {pr && tab === "summary" && <Popover open={visible && checksOpen} onOpenChange={setChecksOpen}>
        <PopoverTrigger render={<Button size="compact" variant="ghost-muted" className="ml-auto min-w-7 shrink px-1.5 sm:text-xs"
          aria-label={t("View checks", "チェックを表示")} title={summary}/>}>
          {checkState === "failed" ? <CircleAlert className="size-3.5 text-destructive"/>
            : checkState === "running" ? <RefreshIcon size="sm" refreshing/>
            : checkState === "pending" ? <Clock className="size-3.5"/>
            : checkState === "passed" ? <Check className="size-3.5 text-success-foreground"/> : <CircleDot className="size-3.5"/>}
          <span className="truncate">{summary}</span>
        </PopoverTrigger>
        <PopoverPopup align="end" width="md" side="bottom" padding="compact" data-keybinding-modal="">
          <div className="mb-1 flex items-center justify-between gap-2 text-xs">
            <span className="font-medium">{t("Checks", "チェック")}</span>
            <span className="text-muted-foreground">{summary}</span>
          </div>
          <Checks key={detail.headSha} {...props} />
        </PopoverPopup>
      </Popover>}
      {tab === "timeline" && <div className="ml-auto flex h-6 shrink-0 items-center gap-2.5 text-xs text-muted-foreground tabular-nums">
        <span className="inline-flex items-center gap-1" title={t("Comments", "コメント")}>
          <MessageSquare className="size-3" role="img" aria-label={t("Comments", "コメント")}/>{counts ? counts.comments + (counts.partial ? "+" : "") : "…"}
        </span>
        {pr && <span className="inline-flex items-center gap-1" title={t("Commits", "コミット")}>
          <GitCommitHorizontal className="size-3" role="img" aria-label={t("Commits", "コミット")}/>{counts ? counts.commits + (counts.partial ? "+" : "") : "…"}
        </span>}
        {order}
      </div>}
    </div>
    <div className="gh-detail-scroll">
      {info.error && <Notice error={info.error} retry={refresh} />}
      {access.error && tab === "summary" && <Notice error={access.error} retry={refresh} />}
      {opened.has("summary") && <div role="tabpanel" hidden={tab !== "summary"}>
        <Summary {...props} activity={activity} order={order} newestFirst={newestFirst} />
      </div>}
      {opened.has("timeline") && <div role="tabpanel" hidden={tab !== "timeline"}>
        <Timeline {...props} feed={activity} anchor={location.anchor} visible={visible && tab === "timeline"} newestFirst={newestFirst} grouped />
      </div>}
      {pr && opened.has("code") && <div role="tabpanel" hidden={tab !== "code"}>
        <CodeView {...props} revision={revision} location={location} visible={visible && tab === "code"} onAsk={onAsk}
          renderComment={(done) => <CommentForm {...props} onDone={done} />}
          threads={activity.activity?.threads} renderThread={(thread) => <ReviewThread key={thread.id} thread={thread} {...props} />} />
      </div>}
      {pr && opened.has("guide") && <div role="tabpanel" hidden={tab !== "guide"}>
        <Guide {...props} value={guide.value} onAsk={onAsk} review={() => select("code")} />
      </div>}
    </div>
    {tab !== "code" && overview?.permissions.comment && <div className="gh-comment-dock">
      {commentOpen && <div className="gh-comment-popup"><CommentForm {...props} onDone={() => setCommentOpen(false)} /></div>}
      <Button size="icon-sm-pill" variant="outline" className="gh-comment-toggle" aria-expanded={commentOpen}
        aria-label={commentOpen ? t("Hide comment composer", "コメント入力欄を閉じる") : t("Write a comment", "コメントを書く")}
        title={commentOpen ? t("Hide comment composer", "コメント入力欄を閉じる") : t("Write a comment", "コメントを書く")}
        onClick={() => setCommentOpen(!commentOpen)}>{commentOpen ? <X /> : <MessageSquare />}</Button>
    </div>}
  </article>;
}

type ActivityFeed = { activity?: GithubActivity; revision: number; loading: boolean; error?: string; more?: () => void; busy: boolean; moreError?: string };
// Older pages append to the first page until the item is refreshed.
function useActivityFeed(base: ActivityResource, revision: number, load: (cursor: string) => Promise<GithubActivity>): ActivityFeed {
  const [pages, setPages] = useState<{ revision: number; activity: GithubActivity }>();
  const action = useAction();
  const currentRevision = useRef(revision);
  currentRevision.current = revision;
  const activity = pages?.revision === revision ? pages.activity : base.value?.activity;
  const cursor = activity?.nextCursor;
  const more = activity && cursor ? () => void action.run(async () => {
    const next = await load(cursor);
    if (currentRevision.current === revision) setPages({ revision, activity: {
      comments: [...activity.comments, ...next.comments], threads: [...activity.threads, ...next.threads],
      events: [...activity.events, ...next.events], nextCursor: next.nextCursor, viewer: activity.viewer,
    } });
  }, false) : undefined;
  return { activity, revision, loading: base.loading, error: base.error, more, busy: action.busy, moreError: action.error };
}

const expectedRevision = (detail: GithubDetail) => ({ expectedHeadSha: detail.headSha!, expectedBase: detail.baseBranch, expectedBaseSha: detail.baseSha });
type ActivityResource = { value?: Extract<GithubResponse, { type: "activity" }>; loading: boolean; error?: string };

function Summary({ detail, overview, scope, invoke, refresh, nav, activity, order, newestFirst }: DetailProps &
  { activity: ActivityFeed; order: ReactNode; newestFirst: boolean }) {
  const [editing, setEditing] = useState(false);
  const pr = detail.ref.kind === "pullRequest";
  const status = overview?.issueStatus;
  const action = useAction(refresh);
  const updateState = (state: string) => void action.run(async () => {
    await githubResult(invoke, { op: "updateIssue", scope, target: detail.ref.url, state }, "updated");
  });
  const reactions = useReactions({ detail, scope, invoke, refresh, groups: overview?.bodyReactions, enabled: overview?.canReact });
  return <div className="gh-summary">
    <div className="gh-meta">
      <Members {...{ detail, overview, scope, invoke, refresh, nav }} field={pr ? "reviewers" : "assignees"} />
      <Members {...{ detail, overview, scope, invoke, refresh, nav }} field="labels" />
      {!pr && overview && <div className="gh-meta-row">
        <span className="gh-meta-label"><CircleDot aria-hidden />{t("Status", "ステータス")}</span>
        <div className="gh-meta-value">
          {overview.permissions.close || overview.permissions.reopen || overview.permissions.update ? <FieldSelect aria-label={t("Issue status", "Issue のステータス")} className="justify-self-start"
            value={status?.value ?? detail.state} disabled={action.busy} onValueChange={picked => updateState(picked)}>
            {status && !overview.issueStates?.some((item) => item.value === status.value) && <SelectItem value={status.value}>{status.name}</SelectItem>}
            {overview.issueStates?.map((item) => <SelectItem value={item.value} key={item.value}>{issueStateLabel(item.name)}</SelectItem>)}
          </FieldSelect> : <span>{issueStateLabel(status?.name ?? stateName(detail.state))}</span>}
          {action.error && <Notice error={action.error} />}
        </div>
      </div>}
    </div>

    <section className="gh-section">
      <header className="gh-section-head">
        <h3>{t("Description", "説明")}</h3>
        <span className="gh-tools">
          {reactions.button}
          {overview?.permissions.update && <GithubIconButton aria-label={t("Edit title and description", "タイトルと説明を編集")}
            title={t("Edit title and description", "タイトルと説明を編集")} onClick={() => setEditing(!editing)}><Pencil /></GithubIconButton>}
        </span>
      </header>
      {editing ? <EditDescription key={detail.ref.url} detail={detail} scope={scope} invoke={invoke} refresh={refresh} onClose={() => setEditing(false)} />
        : detail.body ? <GithubMarkdown text={detail.body} base={detail.ref.url} nav={nav} detail={detail} scope={scope} invoke={invoke} />
          : <p className="gh-muted">{t("No description.", "説明がありません。")}</p>}
      {reactions.bar}
    </section>

    {!pr && overview && overview.linkedPullRequests.length > 0 && <section className="gh-section">
      <header className="gh-section-head"><h3>{t("Linked pull requests", "リンクされたプルリクエスト")}</h3></header>
      <div className="gh-link-list">{overview.linkedPullRequests.map((row) => <button className="gh-text-link" key={row.ref.url} onClick={() => nav.openLocation({ ref: row.ref, tab: "summary" })}>
        <StateIcon kind={row.ref.kind} state={row.state} /><span className="gh-muted">#{row.ref.number}</span><span>{row.title}</span>
      </button>)}</div>
    </section>}
    {pr && overview?.stack && <section className="gh-section">
      <header className="gh-section-head"><h3>{t(`Stack #${overview.stack.number}`, `スタック #${overview.stack.number}`)}</h3></header>
      <ol className="gh-link-list">{overview.stack.layers.map((row) => <li key={row.ref.url}>
        <button className="gh-text-link" aria-current={row.ref.url === detail.ref.url ? "true" : undefined}
          onClick={() => nav.openLocation({ ref: row.ref, tab: "summary" })}>
          <StateIcon kind="pullRequest" state={row.state} /><span className="gh-muted">#{row.ref.number}</span><span>{row.title}</span>
        </button>
      </li>)}</ol>
    </section>}
    <section className="gh-section">
      <header className="gh-section-head"><h3>{pr ? t("Discussion", "ディスカッション") : t("Activity", "アクティビティ")}</h3>{order}</header>
      <Timeline {...{ detail, overview, scope, invoke, refresh, nav }} feed={activity} visible newestFirst={newestFirst} />
    </section>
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
  const [adding, setAdding] = useState(false);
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
  const Glyph = field === "labels" ? Tag : Users;
  const add = t(`Add to ${item.toLowerCase()}`, `${item}に追加`);
  return <div className="gh-meta-row">
    <span className="gh-meta-label"><Glyph aria-hidden />{item}</span>
    <div className="gh-meta-value">
      <div className="gh-labels">
        {!detail[field].length && <span className="gh-muted">{t("None", "なし")}</span>}
        {detail[field].map((name, index) => <span className="gh-chip" key={name + index}>
          {field !== "labels" && "@"}{name}
          {editable && <GithubIconButton type="button" disabled={action.busy} onClick={() => save(name, false)}
            aria-label={t(`Remove ${name}`, `${name} を削除`)} title={t(`Remove ${name}`, `${name} を削除`)}><X /></GithubIconButton>}
        </span>)}
        {editable && <GithubIconButton type="button" aria-label={add} title={add} aria-expanded={adding} onClick={() => setAdding(!adding)}>
          {adding ? <X /> : <Plus />}
        </GithubIconButton>}
      </div>
      {editable && adding && <form className="gh-inline-form" onSubmit={(event) => { event.preventDefault(); if (value.trim()) save(value.trim(), true); }}>
        <Input nativeInput size="sm" autoFocus value={value} maxLength={256} onChange={(event) => setValue(event.target.value)}
          aria-label={add} placeholder={field === "labels" ? t("Label name", "ラベル名") : t("GitHub login", "GitHub ログイン名")} />
        <Button size="xs" variant="outline" type="submit" disabled={!value.trim() || action.busy}>{t("Add", "追加")}</Button>
      </form>}
      {action.error && <Notice error={action.error} />}
    </div>
  </div>;
}

function InlineMergeButton({ label, disabled, merging, onMerge }: {
  label: string; disabled: boolean; merging: boolean; onMerge: () => void;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const [deadline, setDeadline] = useState<number>();
  const armed = deadline !== undefined;
  const title = merging ? t("Merging...", "マージ中…") : armed ? t("Confirm merge?", "マージしますか？") : label;

  useEffect(() => {
    if (deadline === undefined) return;
    const cancel = () => setDeadline(undefined);
    const outside = (event: PointerEvent) => {
      if (!button.current || !event.composedPath().includes(button.current)) cancel();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        cancel();
      } else if (event.key === "Tab") cancel();
    };
    const timer = window.setTimeout(cancel, Math.ceil(deadline - performance.now()));
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("blur", cancel);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("blur", cancel);
    };
  }, [deadline]);

  const activate = () => {
    const now = performance.now();
    if (deadline === undefined || now >= deadline) {
      setDeadline(now + 3000);
      return;
    }
    setDeadline(undefined);
    onMerge();
  };
  const Icon = armed ? Check : GitMerge;
  return <Tooltip>
    <TooltipTrigger render={<Button ref={button} size="xs" disabled={disabled} aria-label={title} onClick={activate}
      onBlur={() => setDeadline(undefined)} onKeyDown={event => {
        if (event.key === "Enter" && event.repeat) event.preventDefault();
      }}/>}>
      <Icon className="size-3.5"/>
      <span className="grid place-items-center @max-[30rem]/pr-header:hidden">
        {title !== label && <span aria-hidden className="invisible col-start-1 row-start-1">{label}</span>}
        <span className="col-start-1 row-start-1">{title}</span>
      </span>
    </TooltipTrigger>
    <TooltipPopup>{title}</TooltipPopup>
  </Tooltip>;
}

function mergeBlockLabel(block: GithubMergeBlock) {
  switch (block) {
    case "permission": return t("No permission to merge", "マージする権限がありません");
    case "queued": return t("Waiting in the merge queue", "マージキューで待機中です");
    case "autoMerge": return t("Waiting to auto-merge", "自動マージを待っています");
    case "conflict": return t("Resolve conflicts to merge", "コンフリクトの解消が必要です");
    case "checking": return t("GitHub is checking mergeability", "マージできるか GitHub が確認中です");
    case "behind": return t("Update the branch to merge", "ブランチの更新が必要です");
    case "changesRequested": return t("Changes requested", "変更を求めるレビューがあります");
    case "review": return t("Approval required", "レビューの承認が必要です");
    case "checks": return t("Checks must pass to merge", "チェックが通るまでマージできません");
    case "rules": return t("Blocked by branch rules", "ブランチのルールでマージできません");
  }
}

function MergeBlockNote({ block }: { block: GithubMergeBlock }) {
  const label = mergeBlockLabel(block);
  const Icon = block === "queued" || block === "autoMerge" || block === "checking" ? Clock : CircleAlert;
  return <Tooltip>
    <TooltipTrigger render={<span tabIndex={0} role="note" aria-label={label}
      className="inline-flex h-6 min-w-0 items-center gap-1 px-1 text-xs text-muted-foreground"/>}>
      <Icon aria-hidden className="size-3.5 shrink-0"/><span className="truncate @max-[30rem]/pr-header:hidden">{label}</span>
    </TooltipTrigger>
    <TooltipPopup>{label}</TooltipPopup>
  </Tooltip>;
}

// The primary button and the overflow menu follow T3 Code v0.1.16's PullRequestDetailActions and PullRequestActionsMenu.
function PullActions({ detail, overview, scope, invoke, refresh, nav, merge, visible }: DetailProps & {
  overview: GithubOverview; merge: ReturnType<typeof useAction>; visible: boolean;
}) {
  const { permissions, stack } = overview;
  const [picked, setPicked] = useState(permissions.defaultMergeMethod ?? "squash");
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirm, setConfirm] = useState<{ label: string; request?: GithubRequest; base?: string; destructive?: boolean }>();
  const cancel = useRef<HTMLButtonElement>(null);
  const baseField = useRef<HTMLInputElement>(null);
  const action = useAction(refresh);
  const revision = expectedRevision(detail);
  const common = { scope, target: detail.ref.url, ...revision };
  const method = permissions.mergeMethods.includes(picked) ? picked : permissions.defaultMergeMethod;
  const methodLabel = { merge: t("Merge commit", "マージコミット"), squash: t("Squash and merge", "スカッシュしてマージ"),
    rebase: t("Rebase and merge", "リベースしてマージ") };
  const ask = (request: GithubRequest, label: string, destructive = false) => setConfirm({ request, label, destructive });
  const lifecycle = (name: Extract<GithubRequest, { op: "lifecycle" }>["action"], label: string, destructive = false) =>
    ask({ op: "lifecycle", ...common, action: name }, label, destructive);
  const update = (change: Pick<Extract<GithubRequest, { op: "updatePullRequest" }>, "state" | "ready">, label: string, destructive = false) =>
    ask({ op: "updatePullRequest", ...common, ...change }, label, destructive);
  const rebase = () => {
    const label = t("Rebase stack", "スタックをリベース");
    setConfirm({ label });
    void action.run(async () => {
      const result = await githubResult(invoke, { op: "previewStackRebase", ...common }, "stackRebasePreview");
      setConfirm({ label, request: { op: "rebaseStack", ...common, expected: result.preview } });
    }, false);
  };
  const selectedLayer = stack?.layers.findIndex((layer) => layer.ref.number === detail.ref.number) ?? -1;
  const layers = stack?.layers.slice(0, selectedLayer + 1).filter((layer) => layer.state !== "merged") ?? [];
  const canMerge = stack ? permissions.stackMerge && layers.length > 0 && layers.every((layer) => layer.state === "open" && layer.headSha) : permissions.merge;
  const canAutoMerge = stack ? permissions.stackAutoMerge && layers.length > 0 && layers.every((layer) => layer.state === "open" && layer.headSha) : permissions.autoMerge;
  const canAdminMerge = !stack && permissions.adminMerge === true;
  const mergeRequest = (auto = false): GithubRequest => ({ op: "merge", ...common, method, auto, stack: Boolean(stack),
    expectedStack: layers.length && layers.every((layer) => layer.headSha) ? layers.map((layer) => ({ number: layer.ref.number, head: layer.headSha! })) : undefined });
  const merging = (auto = false) => ask(mergeRequest(auto),
    auto ? t("Enable auto-merge", "自動マージを有効にする") : stack ? t("Merge through this layer", "このレイヤーまでマージ") : t("Merge pull request", "プルリクエストをマージ"));

  type Entry = { key: string; Icon: LucideIcon; label: string; run: () => void; destructive?: boolean };
  const entries = (...items: (Entry | false | undefined | "")[]) => items.filter((item): item is Entry => Boolean(item));
  const readyLabel = t("Mark ready for review", "レビュー可能にする");
  const [primary, ...secondary] = entries(
    permissions.ready && { key: "ready", Icon: GitPullRequestArrow, label: readyLabel, run: () => update({ ready: true }, readyLabel) },
    canMerge && { key: "merge", Icon: GitMerge, run: () => merging(),
      label: stack ? t("Merge through this layer", "このレイヤーまでマージ") : method ? methodLabel[method] : t("Merge pull request", "プルリクエストをマージ") },
    canAutoMerge && !detail.autoMerge && { key: "autoMerge", Icon: GitMerge, label: t("Enable auto-merge", "自動マージを有効にする"), run: () => merging(true) },
    permissions.queue && !permissions.inQueue && { key: "enqueue", Icon: ListPlus, label: t("Add to merge queue", "マージキューに追加"),
      run: () => lifecycle("enqueue", t("Add to merge queue", "マージキューに追加")) },
  );
  const entry = (key: string, Icon: LucideIcon, label: string, run: (label: string) => void, destructive = false): Entry =>
    ({ key, Icon, label, run: () => run(label), destructive });
  const groups = [
    entries(
      ...secondary,
      permissions.disableAutoMerge && detail.autoMerge && entry("disableAutoMerge", GitMerge, t("Disable auto-merge", "自動マージを無効にする"),
        label => lifecycle("disableAutoMerge", label)),
      permissions.queue && permissions.inQueue && entry("dequeue", ListMinus, t("Remove from merge queue", "マージキューから外す"), label => lifecycle("dequeue", label)),
      canAdminMerge && entry("adminMerge", GitMerge, t("Bypass rules and merge", "ルールを無視してマージ"),
        label => ask({ op: "merge", ...common, method, admin: true }, label, true), true),
      permissions.draft && entry("draft", GitPullRequestDraft, t("Convert to draft", "下書きに戻す"), label => update({ ready: false }, label)),
      permissions.workflowApproval && detail.checks.some((check) => check.phase === "actionRequired") &&
        entry("approveWorkflows", Play, t("Approve workflow runs", "ワークフローの実行を承認"), label => lifecycle("approveWorkflows", label)),
    ),
    entries(
      permissions.updateBranch && entry("updateBranch", RefreshCw, t("Update branch", "ブランチを更新"), label => lifecycle("updateBranch", label)),
      permissions.canRebaseBranch && entry("rebaseBranch", RefreshCw, t("Update with rebase", "リベースで更新"), label => lifecycle("rebaseBranch", label)),
      stack && permissions.stackRebase && entry("rebaseStack", Layers, t("Rebase stack", "スタックをリベース"), rebase),
      permissions.maintainerEdits && (detail.maintainerCanModify
        ? entry("maintainerEdits", UserX, t("Disallow maintainer edits", "メンテナーの編集を禁止"), label => lifecycle("disallowMaintainerEdits", label))
        : entry("maintainerEdits", UserCheck, t("Allow maintainer edits", "メンテナーの編集を許可"), label => lifecycle("allowMaintainerEdits", label))),
      permissions.update && detail.state === "open" && { key: "base", Icon: GitBranch, label: t("Change base branch…", "ベースブランチを変更…"),
        run: () => setConfirm({ label: t("Change base branch", "ベースブランチを変更"), base: detail.baseBranch ?? "" }) },
    ),
    entries(
      permissions.close && entry("close", GitPullRequestClosed, t("Close pull request", "プルリクエストを閉じる"), label => update({ state: "closed" }, label, true), true),
      permissions.reopen && entry("reopen", GitPullRequestArrow, t("Reopen pull request", "プルリクエストを再開"), label => update({ state: "open" }, label)),
      permissions.revert && entry("revert", RotateCcw, t("Create revert pull request", "取り消しのプルリクエストを作成"), label => lifecycle("revert", label)),
      permissions.deleteBranch && entry("deleteBranch", Trash2, t("Delete branch", "ブランチを削除"), label => lifecycle("deleteBranch", label, true), true),
    ),
  ].map((group) => group.map((item) => <MenuItem key={item.key} variant={item.destructive ? "destructive" : "default"} disabled={action.busy} onClick={item.run}>
    <item.Icon className="size-3.5"/>{item.label}
  </MenuItem>));
  if ((canMerge || canAutoMerge || canAdminMerge) && permissions.mergeMethods.length > 1) groups.splice(1, 0, [<MenuGroup key="mergeMethod">
    <MenuGroupLabel>{t("Merge method", "マージ方式")}</MenuGroupLabel>
    <MenuRadioGroup value={method} onValueChange={(choice: typeof picked) => setPicked(choice)}>
      {permissions.mergeMethods.map((choice) => <MenuRadioItem value={choice} key={choice} closeOnClick>
        <span className="flex min-w-0 items-center gap-2">
          <GitMerge className="size-3.5"/><span className="min-w-0 flex-1 truncate">{methodLabel[choice]}</span><MenuRadioItemIndicator/>
        </span>
      </MenuRadioItem>)}
    </MenuRadioGroup>
  </MenuGroup>]);
  const sections = groups.filter((group) => group.length > 0);

  const base = confirm?.base?.trim();
  const request: GithubRequest | undefined = confirm?.base === undefined ? confirm?.request
    : base && base !== detail.baseBranch ? { op: "updatePullRequest", ...common, base } : undefined;
  const dismiss = () => {
    if (action.busy) return;
    setConfirm(undefined);
    action.setError(undefined);
  };
  const apply = () => {
    if (!request) return;
    void action.run(async () => {
      const result = await githubResult(invoke, request, "updated");
      setConfirm(undefined);
      if (result.ref.url !== detail.ref.url) nav.openLocation({ ref: result.ref, tab: "summary" });
    });
  };
  const more = t("More pull request actions", "その他のプルリクエスト操作");
  const inline = primary?.key === "merge" && !stack ? mergeRequest() : undefined;
  const busy = action.busy || merge.busy;
  return <>
    {primary && (inline ? <InlineMergeButton key={JSON.stringify([inline, visible, action.busy])}
      label={primary.label} disabled={busy} merging={merge.busy}
      onMerge={() => void merge.run(async () => { await githubResult(invoke, inline, "updated"); })}/>
    : <Tooltip>
      <TooltipTrigger render={<Button size="xs" disabled={busy} aria-label={primary.label} onClick={primary.run}/>}>
        <primary.Icon className="size-3.5"/><span className="@max-[30rem]/pr-header:hidden">{primary.label}</span>
      </TooltipTrigger>
      <TooltipPopup>{primary.label}</TooltipPopup>
    </Tooltip>)}
    {!primary && permissions.mergeBlock && <MergeBlockNote block={permissions.mergeBlock}/>}
    {sections.length > 0 && <Menu open={menuOpen} onOpenChange={setMenuOpen}>
      <Tooltip disabled={menuOpen}>
        <TooltipTrigger render={<MenuTrigger disabled={merge.busy} render={<Button size="icon-xs" variant="ghost-muted" aria-label={more}/>}/>}>
          <Ellipsis className="size-4"/>
        </TooltipTrigger>
        <TooltipPopup>{more}</TooltipPopup>
      </Tooltip>
      <MenuPopup align="end" side="bottom" data-keybinding-modal="">
        {sections.map((section, index) => <Fragment key={index}>{index > 0 && <MenuSeparator/>}{section}</Fragment>)}
      </MenuPopup>
    </Menu>}
    {confirm && <AlertDialog open onOpenChange={(open) => { if (!open) dismiss(); }}>
      <AlertDialogPopup initialFocus={confirm.base === undefined ? cancel : baseField}>
        <form className="contents" onSubmit={(event) => { event.preventDefault(); apply(); }}>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirm.label}</AlertDialogTitle>
            <AlertDialogDescription render={<div/>} className="grid gap-1">
              <span>#{detail.ref.number} · <code>{detail.headSha?.slice(0, 12)}</code> · <code>{detail.baseBranch}</code></span>
              {confirm.request?.op === "merge" && confirm.request.method && <span>{t("Merge method", "マージ方式")} · {methodLabel[confirm.request.method]}</span>}
              {confirm.request?.op === "merge" && confirm.request.admin && <span>{t(
                "Merges even if the reviews and checks the branch rules require are missing.",
                "ブランチのルールが求めるレビューやチェックを満たしていなくてもマージします。")}</span>}
              {confirm.request?.op === "merge" && confirm.request.auto && <span>{t("GitHub may merge later pushes when requirements are met.", "条件を満たすと GitHub は後からプッシュされたコミットもマージできます。")}</span>}
              {confirm.request?.op === "rebaseStack" && <>
                <span>{t("Base revision", "ベースのリビジョン")} · <code>{confirm.request.expected.base.branch}@{confirm.request.expected.base.head.slice(0, 12)}</code></span>
                {confirm.request.expected.layers.map((layer) => <span key={layer.number}>#{layer.number} · <code>{layer.repository}:{layer.branch}@{layer.head.slice(0, 12)}</code></span>)}
                <span>{t("Rebase rewrites the listed branches. Each push checks the head shown here.", "リベースは表示したブランチを書き換えます。各プッシュは表示中の先端コミットを確認します。")}</span>
              </>}
              {confirm.request?.op === "merge" && layers.map((layer) => <span key={layer.ref.url}>#{layer.ref.number} · <code>{layer.headSha?.slice(0, 12)}</code> · {layer.title}</span>)}
              {!confirm.request && confirm.base === undefined && action.busy && <span role="status">{t("Checking the stack…", "スタックを確認中…")}</span>}
            </AlertDialogDescription>
            {confirm.base !== undefined && <Input ref={baseField} nativeInput value={confirm.base} maxLength={256} readOnly={action.busy}
              onChange={(event) => setConfirm({ ...confirm, base: event.target.value })} aria-label={t("Base branch", "ベースブランチ")} />}
            {action.error && <Notice error={action.error} />}
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button ref={cancel} type="button" variant="outline" disabled={action.busy} onClick={dismiss}>{t("Cancel", "キャンセル")}</Button>
            <Button type="submit" variant={confirm.destructive ? "destructive" : "default"} disabled={action.busy || !request}>
              {action.busy && request ? t("Applying…", "実行中…") : confirm.base === undefined ? t("Confirm", "確認") : t("Change base", "ベースを変更")}
            </Button>
          </AlertDialogFooter>
        </form>
      </AlertDialogPopup>
    </AlertDialog>}
  </>;
}

// The rail, the opening row and the folded comment groups follow the Swift pull request timeline.
function Timeline({ detail, overview, invoke, scope, refresh, nav, feed, anchor, visible, newestFirst, grouped = false }: DetailProps &
  { feed: ActivityFeed; anchor?: string; visible: boolean; newestFirst: boolean; grouped?: boolean }) {
  const { ref } = detail;
  const { activity, more } = feed;
  const pr = ref.kind === "pullRequest";
  const container = useRef<HTMLDivElement>(null);
  const deepLinkPages = useRef(0);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [folded, setFolded] = useState<string>();
  useEffect(() => {
    deepLinkPages.current = 0;
    setFolded(undefined);
  }, [anchor, feed.revision]);
  useEffect(() => {
    if (!anchor || !visible || !activity || !container.current) return;
    const item = Array.from(container.current.querySelectorAll<HTMLElement>("[data-gh-anchor]"))
      .find((node) => node.dataset.ghAnchor === anchor);
    if (!item) {
      if (!folded && more && deepLinkPages.current++ < 20) more();
      return;
    }
    const disclosure = item.closest("details");
    if (disclosure) disclosure.open = true;
    item.scrollIntoView?.({ block: "nearest" });
  }, [anchor, visible, activity]);

  const entries = useMemo(() => timelineEntries(activity), [activity]);
  const complete = Boolean(activity && !activity.nextCursor);
  const rows = useMemo(() => timelineRows(entries, { openedAt: complete ? detail.createdAt : undefined, newestFirst, grouped }),
    [entries, complete, detail.createdAt, newestFirst, grouped]);
  const props = { detail, overview, scope, invoke, refresh, nav };
  const older = more && <Button size="xs" variant="outline" className="gh-more" disabled={feed.busy} onClick={more}>
    {t("Load older activity", "以前のアクティビティを読み込む")}
  </Button>;

  function content(row: TimelineRow) {
    if (row.type === "opened") return <>
      <p className="gh-rail-title">{detail.author && <strong>{detail.author}</strong>}
        {pr ? t("opened the pull request", "プルリクエストを作成") : t("opened the issue", "Issue を作成")}</p>
      <RelativeTime className="gh-time" value={detail.createdAt} />
    </>;
    if (row.type === "group") {
      const count = row.comments.length;
      const authors = new Set(row.comments.map((comment) => comment.author)).size;
      const anchored = Boolean(anchor && row.comments.some((comment) => commentAnchor(comment) === anchor));
      const open = expanded.has(row.key) || anchored && folded !== row.key;
      return <>
        <button type="button" className="gh-group-toggle" aria-expanded={open} onClick={() => {
          const next = new Set(expanded);
          if (open) next.delete(row.key);
          else next.add(row.key);
          setExpanded(next);
          if (anchored) setFolded(open ? row.key : undefined);
        }}>
          <span>
            <strong>{count === 1 ? t("1 comment", "コメント 1 件") : t(count + " comments", "コメント " + count + " 件")}</strong>
            <span className="gh-time">{authors === 1 ? t("1 author", "投稿者 1 人") : t(authors + " authors", "投稿者 " + authors + " 人")}
              <span aria-hidden>·</span><RelativeTime value={row.comments[0]?.createdAt} /></span>
          </span>
          {open ? <ChevronUp aria-hidden /> : <ChevronDown aria-hidden />}
        </button>
        {open && <div className="gh-comment-list">{row.comments.map((comment) =>
          <CommentCard key={comment.id} comment={comment} highlighted={Boolean(anchor) && commentAnchor(comment) === anchor} {...props} />)}</div>}
      </>;
    }
    const { entry } = row;
    if (entry.type === "comment") return <CommentCard comment={entry.comment}
      highlighted={Boolean(anchor) && commentAnchor(entry.comment) === anchor} {...props} />;
    if (entry.type === "thread") return <ReviewThread thread={entry.thread} anchor={anchor} defaultOpen={!entry.thread.isResolved} {...props} />;
    const { event } = entry;
    if (event.commit) {
      const { sha, title } = event.commit;
      return <button type="button" className="gh-commit-row" onClick={() => nav.openLocation({ ref, tab: "code", commit: sha })}>
        <strong>{title}</strong>
        <span className="gh-time"><code>{sha.slice(0, 7)}</code>{event.author && <span>{event.author}</span>}<RelativeTime value={entry.date} /></span>
      </button>;
    }
    return <>
      <p className="gh-rail-title"><strong>{event.author ?? "GitHub"}</strong>{eventLabel(event.type)}</p>
      <RelativeTime className="gh-time" value={entry.date} />
    </>;
  }

  return <div className="gh-timeline" ref={container}>
    {feed.loading && <Notice>{t("Loading activity…", "アクティビティを読み込み中…")}</Notice>}
    {feed.error && <Notice error={feed.error} retry={refresh} />}
    {activity && !entries.length && <Notice>{t("No activity yet.", "アクティビティはありません。")}</Notice>}
    {!newestFirst && older}
    {entries.length > 0 && <ol className="gh-rail">{rows.map((row) => <li key={row.key}>
      <TimelineMarker row={row} pr={pr} />
      <div className="gh-rail-body">{content(row)}</div>
    </li>)}</ol>}
    {feed.moreError && <Notice error={feed.moreError} />}
    {newestFirst && older}
  </div>;
}

function eventIcon(event: TimelineEvent) {
  if (event.commit) return <GitCommitHorizontal />;
  switch (event.type) {
    case "ClosedEvent": return <GitPullRequestClosed />;
    case "ReopenedEvent": return <GitPullRequestArrow />;
    case "MergedEvent": return <GitMerge />;
    case "LabeledEvent": case "UnlabeledEvent": return <Tag />;
    case "AssignedEvent": case "UnassignedEvent": case "ReviewRequestedEvent": case "ReviewRequestRemovedEvent": return <Users />;
    case "RenamedTitleEvent": return <Pencil />;
    default: return <History />;
  }
}

function TimelineMarker({ row, pr }: { row: TimelineRow; pr: boolean }) {
  let author: string | undefined;
  let icon: ReactNode;
  let tone: string | undefined;
  if (row.type === "opened") icon = pr ? <GitPullRequestArrow /> : <CircleDot />;
  else if (row.type === "group") author = row.comments[0]?.author;
  else if (row.entry.type === "thread") author = row.entry.thread.comments[0]?.author;
  else if (row.entry.type === "event") icon = eventIcon(row.entry.event);
  else if (row.entry.comment.reviewState === "APPROVED") [icon, tone] = [<Check />, "approved"];
  else if (row.entry.comment.reviewState === "CHANGES_REQUESTED") [icon, tone] = [<CircleAlert />, "changes"];
  else author = row.entry.comment.author;
  const initial = author && Array.from(author)[0]?.toUpperCase();
  return <span className="gh-rail-marker" data-tone={tone} aria-hidden>
    {icon ?? (initial ? <span className="gh-avatar">{initial}</span> : <MessageSquare />)}
  </span>;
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

function CommentCard({ comment, highlighted, detail, overview, scope, invoke, refresh, nav }: DetailProps & { comment: GithubComment; highlighted?: boolean }) {
  const [edit, setEdit] = useState(false);
  const [body, setBody] = useState(comment.body);
  const action = useAction(refresh);
  const reactions = useReactions({ detail, scope, invoke, refresh, groups: comment.reactions,
    enabled: comment.canReact && overview?.permissions.comment, subject: { id: comment.id, kind: comment.kind } });
  return <article className="gh-comment" data-gh-anchor={commentAnchor(comment) || undefined} data-highlighted={highlighted || undefined}>
    <header>
      <span className="gh-byline">
        <strong>{comment.author ?? t("Unknown author", "不明な作成者")}</strong>
        {comment.reviewState && <span className="gh-chip" data-review={comment.reviewState}>{reviewLabel(comment.reviewState)}</span>}
        <RelativeTime className="gh-time" value={comment.createdAt} />
      </span>
      <span className="gh-tools">
        {reactions.button}
        {comment.url && <GithubIconButton aria-label={t("Open comment on GitHub", "GitHub でコメントを開く")}
          onClick={() => void nav.openExternal(comment.url!)}><ArrowUpRight /></GithubIconButton>}
        {comment.canEdit && <GithubIconButton title={t("Edit comment", "コメントを編集")} aria-label={t("Edit comment", "コメントを編集")}
          onClick={() => { setBody(comment.body); setEdit(!edit); }}><Pencil /></GithubIconButton>}
      </span>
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
      <div className="gh-actions"><Button size="xs" variant="outline" type="button" onClick={() => setEdit(false)}>{t("Cancel", "キャンセル")}</Button>
        <Button size="xs" type="submit" disabled={action.busy || !body.trim() || body === comment.body}>{t("Save", "保存")}</Button></div>
    </form> : comment.body && (comment.minimized
      ? <details><summary>{t("Minimized comment", "非表示のコメント")}</summary><GithubMarkdown text={comment.body} base={detail.ref.url} nav={nav} detail={detail} scope={scope} invoke={invoke} /></details>
      : <GithubMarkdown text={comment.body} base={detail.ref.url} nav={nav} detail={detail} scope={scope} invoke={invoke} />)}
    {reactions.bar}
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
// The add button sits with the other tools of a comment. The bar appears once there is a reaction to show or pick.
function useReactions({ detail, scope, invoke, refresh, groups = [], enabled, subject }:
  Pick<DetailProps, "detail" | "scope" | "invoke" | "refresh"> & {
    groups?: GithubReactionGroup[]; enabled?: boolean; subject?: Extract<GithubRequest, { op: "react" }>["subject"];
  }) {
  const [open, setOpen] = useState(false);
  const action = useAction(refresh);
  const shown = groups.filter((group) => group.count > 0);
  function toggle(reaction: GithubReaction) {
    void action.run(async () => {
      const selected = groups.some((group) => group.reaction === reaction && group.selected);
      await githubResult(invoke, { op: "react", scope, kind: detail.ref.kind, target: detail.ref.url, subject, reaction,
        selected: !selected, expectedHeadSha: detail.headSha }, "updated");
      setOpen(false);
    });
  }
  const button = enabled ? <GithubIconButton title={t("Add reaction", "リアクションを追加")} aria-label={t("Add reaction", "リアクションを追加")}
    aria-expanded={open} onClick={() => setOpen(!open)}><SmilePlus /></GithubIconButton> : null;
  const bar = shown.length > 0 || enabled && open || action.error ? <>
    {(shown.length > 0 || enabled && open) && <div className="gh-reactions">
      {shown.map((group) => <button className="gh-chip" key={group.reaction}
        disabled={!enabled || action.busy} aria-pressed={group.selected} aria-label={reactionLabel(group.reaction)} onClick={() => toggle(group.reaction)}>
        {emoji[group.reaction]} {group.count}
      </button>)}
      {enabled && open && <div className="gh-reaction-picker" aria-label={t("Reactions", "リアクション")}>
        {githubReaction.options.map((reaction) => <GithubIconButton key={reaction} disabled={action.busy}
          title={reactionLabel(reaction)} aria-pressed={groups.some((group) => group.reaction === reaction && group.selected)}
          aria-label={reactionLabel(reaction)} onClick={() => toggle(reaction)}>{emoji[reaction]}</GithubIconButton>)}
      </div>}
    </div>}
    {action.error && <Notice error={action.error} />}
  </> : null;
  return { button, bar };
}

function reviewLabel(state: string) {
  if (state === "APPROVED") return t("Approved", "承認済み");
  if (state === "CHANGES_REQUESTED") return t("Changes requested", "修正要求");
  if (state === "COMMENTED") return t("Commented", "コメント済み");
  if (state === "DISMISSED") return t("Dismissed", "却下済み");
  return state;
}

export function ReviewThread({ thread, anchor, defaultOpen, ...props }: DetailProps & { thread: GithubReviewThread; anchor?: string; defaultOpen?: boolean }) {
  const { detail, invoke, scope, refresh } = props;
  const action = useAction(refresh);
  const [reply, setReply] = useState(false);
  const shouldOpen = Boolean(anchor && thread.comments.some((comment) => commentAnchor(comment) === anchor));
  return <details className="gh-review-thread" open={shouldOpen || defaultOpen || undefined}>
    <summary><MessageSquare aria-hidden />
      <span className="gh-thread-title"><code>{thread.path}{thread.line ? ":" + thread.line : ""}</code>
        {thread.isResolved ? <span className="gh-chip">{t("Resolved", "解決済み")}</span> : null}
        {thread.isOutdated ? <span className="gh-chip">{t("Outdated", "古い差分")}</span> : null}</span>
      <span className="gh-muted">{thread.comments.length}</span></summary>
    <div className="gh-thread-content">
      {thread.comments.map((comment) => <CommentCard key={comment.id} comment={comment}
        highlighted={Boolean(anchor) && commentAnchor(comment) === anchor} {...props} />)}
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

function phaseLabel(check: GithubCheck) {
  switch (check.phase) {
    case "passed": return t("Passed", "成功");
    case "failed": return t("Failed", "失敗");
    case "pending":
      if (isRunning(check)) return t("Running", "実行中");
      if (check.status === "QUEUED") return t("Queued", "キュー待ち");
      if (check.status === "WAITING") return t("Waiting", "待機中");
      return t("Pending", "保留中");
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
    {!detail.checks.length && <Notice>{detail.checksAvailable ? t("No checks reported for this commit.", "このコミットのチェック結果はありません。")
      : t("Check status is unavailable.", "チェックの状態を取得できません。")}</Notice>}
    {detail.checks.map((check, index) => {
      const job = Boolean(check.url && /^https:\/\/github\.com\/[^/]+\/[^/]+\/actions\/runs\/\d+\/job\/\d+/.test(check.url));
      const url = check.url;
      const content = <>
        {check.phase === "passed" ? <Check className="size-3.5 text-success-foreground"/>
          : check.phase === "failed" ? <X className="size-3.5 text-destructive"/>
          : isRunning(check) ? <RefreshIcon size="sm" refreshing/>
          : check.phase === "pending" ? <Clock className="size-3.5 text-muted-foreground"/>
          : <CircleAlert className="size-3.5 text-primary"/>}
        <span className="grid min-w-0 flex-1 gap-0.5 [overflow-wrap:anywhere]">
          <span className="font-medium">{check.name}</span>
          <span className="text-xs font-normal text-muted-foreground">{check.workflow ? `${check.workflow} · ` : ""}{phaseLabel(check)}</span>
        </span>
        {url && <ArrowUpRight className="size-3.5 text-muted-foreground"/>}
      </>;
      return <div className="gh-check-row" key={check.name + index}>
        {url ? <Button size="xs-multiline" variant="ghost" className="gh-check-content"
          title={t("Open check on GitHub", "GitHub でチェックを開く")} onClick={() => void nav.openExternal(url)}>{content}</Button>
          : <div className="gh-check-content">{content}</div>}
        {job && (check.phase === "failed" || check.phase === "actionRequired") && <Button size="xs" variant="outline" disabled={action.busy} onClick={() => load(check)}>{t("View log", "ログを表示")}</Button>}
        {job && check.phase === "failed" && overview?.permissions.triage && <Button size="xs" variant="outline" disabled={action.busy} onClick={() => setConfirm(check)}>{t("Rerun", "再実行")}</Button>}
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
