// Linked rows adapted from T3 Code v0.1.16 ThreadPullRequestsPanel.tsx (MIT).
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { LinkItemDialog, linkTitle } from "./LinkItemDialog";
import { useEffect, useState } from "react";
import { ArrowUpRight, Link, Link2, MoreHorizontal, Plus, RefreshCw, Unlink2, Eye, EyeOff } from "lucide-react";
import { t } from "../i18n";
import {
  parseGithubLocation, type GithubInvoke, type GithubKind, type GithubLink, type GithubLocation, type GithubObservation,
} from "./contract";
import { ItemDetail } from "./ItemDetail";
import { Notice, StateIcon, githubResult, useAction, useResource } from "./ui";
import "./github.css";

export type GithubPanelProps = {
  scope: { threadId: string };
  invoke: GithubInvoke;
  openExternal: (url: string) => void | Promise<void>;
  location?: GithubLocation;
  visible?: boolean;
  openLocation: (location: GithubLocation) => void;
  copyLink: (url: string) => void;
  onAsk?: (prompt: string) => void;
  showGuide?: boolean;
  trackingRevision?: number;
  observation?: GithubObservation;
};

export function GithubPanel(props: GithubPanelProps) {
  const {scope, location, invoke, openExternal, openLocation, onAsk, showGuide, visible = true} = props;
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision(previous => previous + 1);
  const target = visible && location?.ref.kind === "pullRequest" ? location.ref.url : undefined;
  const threadId = scope.threadId;
  useEffect(() => {
    if (!target) return;
    const view = (visible: boolean) => invoke({ op: "viewPullRequest", scope: {threadId}, target, visible }).catch(() => {});
    void view(true);
    return () => { void view(false); };
  }, [invoke, target, threadId]);
  const live = target && props.observation?.detail.ref.url === target ? props.observation.detail : undefined;
  return <section className="gh-panel" hidden={!visible} aria-label={t("GitHub", "GitHub")}>
    {location ? <ItemDetail live={live} key={location.ref.url} location={location} scope={scope} threadScope={scope}
      trackingRevision={props.trackingRevision} invoke={invoke} revision={revision} refresh={refresh} showGuide={showGuide} visible={visible}
      nav={{openExternal, openLocation}} onAsk={onAsk} />
      : <LinkedItems {...props} revision={revision} refresh={refresh} />}
  </section>;
}

function LinkedItems({scope, invoke, revision, trackingRevision, refresh, openLocation, copyLink, openExternal}:
  GithubPanelProps & {revision: number; refresh: () => void}) {
  const [adding, setAdding] = useState<GithubKind>();
  const action = useAction(refresh);
  const result = useResource(JSON.stringify([scope.threadId, revision, trackingRevision]), () => githubResult(invoke, { op: "links", scope }, "links"));
  const links = result.value?.links;
  const all = [...(links?.pullRequests ?? []), ...(links?.issues ?? [])];
  const linkButtons = (empty: boolean) => (["issue", "pullRequest"] as const).map(kind =>
    <Button key={kind} size={empty ? "sm" : "xs"} variant={empty ? "outline" : "ghost"} onClick={() => setAdding(kind)}>
      <Plus className="size-3.5" />{linkTitle(kind)}
    </Button>);
  return <div className="gh-links flex flex-col">
    {adding && <LinkItemDialog scope={scope} kind={adding} invoke={invoke} close={() => setAdding(undefined)} onLinked={openLocation} />}
    {action.error && <Notice error={action.error} />}
    {result.error && <Notice error={result.error} retry={refresh} />}
    {!result.loading && !result.error && !all.length && <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
      <Link2 aria-hidden className="size-6 text-muted-foreground/60" />
      <p className="text-sm font-medium">{t("No linked pull requests or issues", "リンクされたプルリクエストや Issue はありません")}</p>
      <p className="max-w-60 text-xs text-muted-foreground">
        {t("Link a GitHub URL or a number in this thread’s repository.", "GitHub の URL またはこのスレッドのリポジトリでの番号を指定してリンクできます。")}
      </p>
      <div className="flex flex-wrap items-center justify-center gap-2">{linkButtons(true)}</div>
    </div>}
    <ul hidden={!all.length} className="gh-linked-list min-h-0 flex-1 overflow-auto overscroll-contain p-1.5">
      {all.map(link => {
        const ref = parseGithubLocation(link.reference)?.ref;
        if (!ref) return null;
        const watch = Boolean(link.pendingAutomaticWatch || links?.watches?.some(item => item.reference === ref.url));
        return <LinkedRow key={ref.url} link={link} item={ref} watch={watch} busy={action.busy}
          open={() => openLocation({ref, tab: "summary"})} copy={() => copyLink(ref.url)}
          external={() => void openExternal(ref.url)}
          toggle={() => void action.run(async () => { await invoke({op: watch ? "unwatch" : "watch", scope, target: ref.url}); })}
          unlink={() => void action.run(async () => { await invoke({op: "unlink", scope, kind: ref.kind, target: ref.url}); })} />;
      })}
    </ul>
    <footer className="flex shrink-0 flex-wrap items-center justify-between gap-1 border-t border-border/60 px-2 py-1.5 text-2xs text-muted-foreground">
      <span className="inline-flex items-center gap-1">
        <Tooltip>
          <TooltipTrigger render={<Button size="icon-micro" variant="ghost-muted" aria-label={t("Refresh", "更新")} onClick={refresh} />}>
            <RefreshCw className="size-3.5" />
          </TooltipTrigger>
          <TooltipPopup>{t("Refresh", "更新")}</TooltipPopup>
        </Tooltip>
        {all.length > 0 && t(all.length + " linked", all.length + " 件をリンク済み")}
      </span>
      {(!!all.length || result.error) && <span className="flex flex-wrap items-center gap-1">{linkButtons(false)}</span>}
    </footer>
  </div>;
}

// ThreadPullRequestsPanel and PullRequestRowLines, with HiveVibe Code's Issue rows.
function LinkedRow({link, item, watch, busy, open, copy, external, toggle, unlink}: {
  link: GithubLink; item: GithubLocation["ref"]; watch: boolean; busy: boolean;
  open: () => void; copy: () => void; external: () => void; toggle: () => void; unlink: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [point, setPoint] = useState<{x: number; y: number}>();
  const anchor = point ? {getBoundingClientRect: () => new DOMRect(point.x, point.y, 0, 0)} : undefined;
  const status = link.snapshot;
  const title = status?.title || link.title || item.repository;
  const watched = link.pendingAutomaticWatch ? t("Watch pending", "監視の開始待ち") : t("Watching", "監視中");
  return <li className="group/pr-row relative flex w-full items-center gap-2 rounded-md py-1 pr-1 pl-2 text-left hover:bg-accent/60"
    onContextMenu={event => {
      event.preventDefault();
      event.stopPropagation();
      setPoint({x: event.clientX, y: event.clientY});
      setMenuOpen(true);
    }}>
    <StateIcon kind={item.kind} state={knownState(link)} draft={status?.state === "draft"} />
    <button type="button" data-slot="linked-item" className="gh-result-row flex min-w-0 flex-1 text-left" onClick={open}>
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">#{item.number}</span>
          <span className="min-w-0 truncate text-sm" dir="auto">{title}</span>
          {watch && <Eye role="img" aria-label={watched} className="size-3.5 shrink-0" />}
        </span>
        <span className="flex min-w-0 items-center gap-1.5 overflow-hidden text-2xs text-muted-foreground">
          <span className="truncate font-mono">{status?.headBranch ? item.repository : "github.com/" + item.repository}</span>
          {status?.headBranch && <span className="truncate font-mono">{status.headBranch} → {status.baseBranch}</span>}
          {link.status === "stale" && <span>{t("Status may be out of date", "状態が古い可能性があります")}</span>}
          {link.status === "unavailable" && <span>{t("Status unavailable", "状態を取得できません")}</span>}
        </span>
      </span>
    </button>
    <span className="pointer-events-none absolute right-0 bottom-0.5 flex items-center rounded-r-md bg-background pr-1 pl-5 opacity-0 [mask-image:linear-gradient(to_right,transparent,black_1rem)] group-hover/pr-row:pointer-events-auto group-hover/pr-row:opacity-100 has-[[data-popup-open]]:pointer-events-auto has-[[data-popup-open]]:opacity-100 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100">
      <span aria-hidden className="absolute inset-0 bg-accent/60" />
      <Menu open={menuOpen} onOpenChange={value => { setMenuOpen(value); if (!value) setPoint(undefined); }}>
        <MenuTrigger render={<Button variant="ghost" size="icon-micro" className="relative"
          aria-label={t("Actions for #" + item.number, "#" + item.number + " の操作")} />}>
          <MoreHorizontal className="size-3.5" />
        </MenuTrigger>
        <MenuPopup anchor={anchor} align={point ? "start" : "end"} side="bottom" sideOffset={point ? 0 : 4} data-keybinding-modal="">
          <MenuItem onClick={copy}><Link className="size-3.5" />{t("Copy link", "リンクをコピー")}</MenuItem>
          <MenuItem onClick={external}><ArrowUpRight className="size-3.5" />{t("Open", "開く")}</MenuItem>
          {item.kind === "pullRequest" && (watch || !["closed", "merged"].includes(status?.state ?? "")) &&
            <MenuItem disabled={busy} onClick={toggle}>
              {watch ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
              {watch ? t("Stop watching", "監視を停止") : t("Watch for changes", "変更を監視")}
            </MenuItem>}
          <MenuItem disabled={busy} onClick={unlink}><Unlink2 className="size-3.5" />{t("Unlink from thread", "スレッドからリンクを解除")}</MenuItem>
        </MenuPopup>
      </Menu>
    </span>
  </li>;
}
function knownState(link: GithubLink) {
  return link.snapshot?.state === "closed" || link.snapshot?.state === "merged" ? link.snapshot.state : "open";
}
