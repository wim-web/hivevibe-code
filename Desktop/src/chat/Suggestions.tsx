import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { Blocks, CircleDot, Folder, GitPullRequest, MessagesSquare, Package, Settings, UserRound } from "lucide-react";
import type { Conversation, ThreadState, Workspace } from "../domain";
import { t } from "../i18n";
import { actionError } from "../ui/actionError";
import { Badge } from "../ui/badge";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { PierreEntryIcon } from "../ui/PierreEntryIcon";
import { ScrollArea } from "../ui/scroll-area";
import { ComposerBanner } from "./ComposerBanner";
import { ComposerCommandMenuLayer } from "./ComposerCommandMenuLayer";
import type { ComposerTrigger } from "./logic";
import { foundItems, githubItems, slashItems, threadItems, type MentionFile, type MentionGithubItem, type Suggestion } from "./suggestionItems";

export interface SuggestionSources {
  threadLinkScope?: string;
  onFindFiles?: (query: string) => Promise<readonly MentionFile[]>;
  onFindGithubItems?: (query: string) => Promise<readonly MentionGithubItem[]>;
}

function SkillSourceBadge({ skill, slash }: { skill: NonNullable<Suggestion["skill"]>; slash: boolean }) {
  const app = skill.path?.replaceAll("\\", "/").match(/\/\.(codex|agents)\/plugins\//);
  const [Icon, name, full] = (() => {
    if (app) return [Blocks, t("App", "アプリ"), t("App Skill", "アプリのスキル")] as const;
    switch (skill.scope?.trim().toLowerCase()) {
      case "repo": case "repository": return [Folder, t("Repo", "リポジトリ"), t("Repo Skill", "リポジトリのスキル")] as const;
      case "project": case "local": case "workspace": return [Folder, t("Project", "プロジェクト"), t("Project Skill", "プロジェクトのスキル")] as const;
      case "user": case "personal": case "global": return [UserRound, t("Personal", "個人"), t("Personal Skill", "個人のスキル")] as const;
      case "system": return [Settings, t("System", "システム"), t("System Skill", "システムのスキル")] as const;
      default: return [Package, t("Provider", "プロバイダー"), t("Provider Skill", "プロバイダーのスキル")] as const;
    }
  })();
  return <Badge className="ms-auto" variant="secondary"><Icon aria-hidden="true" className="text-current" />{slash ? name : full}</Badge>;
}

function Description({ active, children }: { active: boolean; children: string }) {
  const field = useRef<HTMLSpanElement>(null);
  const [truncated, setTruncated] = useState(false);
  useLayoutEffect(() => {
    const node = field.current;
    if (!active || !node) return;
    const measure = () => setTruncated(node.scrollWidth > node.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [active, children]);
  return <Tooltip open={active && truncated}>
    <TooltipTrigger tabIndex={-1} render={<span ref={field} className="min-w-0 flex-1 truncate text-left text-secondary-label text-xs" />}>
      {children}
    </TooltipTrigger>
    <TooltipPopup>{children}</TooltipPopup>
  </Tooltip>;
}

export function useSuggestions({
  trigger, text, state, workspace, thread, sources, canModel, canSide, canClear,
}: {
  trigger?: ComposerTrigger; text: string; state: ThreadState; workspace: Workspace; thread: Conversation;
  sources: SuggestionSources; canModel: boolean; canSide: boolean; canClear: boolean;
}) {
  const { onFindFiles, onFindGithubItems, threadLinkScope } = sources;
  const [remote, setRemote] = useState<{ key: string; items: Suggestion[]; error?: string }>();
  const kind = trigger?.kind;
  const query = trigger?.query ?? "";
  const key = `${kind}:${query}`;
  const load = kind === "path" ? onFindFiles : kind === "pull-request" ? onFindGithubItems : undefined;
  const loadRef = useRef(load);
  loadRef.current = load;
  const canLoad = !!load;
  useEffect(() => {
    if (!canLoad) return;
    let active = true;
    const timer = setTimeout(() => {
      void loadRef.current?.(query).then((entries) => {
        if (!active) return;
        const items = foundItems(entries);
        setRemote({ key, items });
      }, (failure) => {
        if (active) setRemote({
          key, items: [], error: failure instanceof Error ? actionError(failure) : t("Search failed", "検索に失敗しました"),
        });
      });
    }, 100);
    return () => { active = false; clearTimeout(timer); };
  }, [canLoad, query, key]);

  if (!trigger) return { items: [], loading: false, error: undefined };
  const remoteItems = remote?.key === key ? remote.items : [];
  const items = kind === "path"
    ? [...remoteItems, ...threadItems(workspace, thread.id, query, threadLinkScope)]
    : kind === "pull-request" ? githubItems(thread, query, remoteItems)
    : slashItems(trigger, state.commands, !text.slice(0, trigger.rangeStart).trim(), canModel, canSide, canClear);
  return { items, loading: !!load && remote?.key !== key, error: remote?.key === key ? remote.error : undefined };
}

// T3 Code v0.1.16 ComposerCommandMenu.tsx, using HiveVibe Code's existing completion sources.
export function Suggestions({ anchor, id, menu, items, index, select, setIndex, loading, error }: {
  anchor: HTMLElement | null; id: string; menu: RefObject<HTMLDivElement | null>; items: readonly Suggestion[]; index: number;
  select: (item: Suggestion) => void; setIndex: (index: number) => void; loading: boolean; error?: string;
}) {
  useEffect(() => {
    menu.current?.querySelector("[aria-selected='true']")?.scrollIntoView?.({ block: "nearest" });
  }, [index, menu, items.length]);
  return <ComposerCommandMenuLayer anchor={anchor}>
    <ComposerBanner.Surface className="flex min-h-0 w-full flex-col overflow-hidden pb-(--chat-composer-attachment-overlap)">
      <ScrollArea scrollFade observeContent className="min-h-0 max-h-72" scrollFadePadding={false} focusRing={false}>
        <div className="scroll-py-2 p-2" role="listbox" id={id} ref={menu}
          aria-label={t("Composer suggestions", "入力候補")} data-slot="command-list">
          {items.map((item, position) => {
            const file = item.kind === "file" || item.kind === "directory";
            const detail = file ? item.detail?.slice(0, Math.max(0, item.detail.lastIndexOf("/"))) : item.detail;
            const slashSkill = item.label.startsWith("/skill:");
            return <div role="option" aria-selected={position === index} key={item.id} id={id + "-" + position}
              data-slot="command-item" className="flex min-h-7 cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-sm aria-selected:bg-(--t3-accent) aria-selected:text-(--accent-foreground) pointer-coarse:min-h-11"
              onMouseMove={() => setIndex(position)} onMouseDown={event => event.preventDefault()}
              onClick={() => select(item)}>
              {file && <PierreEntryIcon pathValue={item.detail ?? item.label} kind={item.kind === "directory" ? "directory" : "file"}/>}
              {item.kind === "thread" && <MessagesSquare className="size-4 shrink-0 text-secondary-label"/>}
              {item.kind === "pull-request" && <GitPullRequest className="size-4 shrink-0 text-secondary-label"/>}
              {item.kind === "issue" && <CircleDot className="size-4 shrink-0 text-secondary-label"/>}
              <span className="flex min-w-0 flex-1 items-center gap-2">
                <span className="min-w-0 max-w-[45%] shrink-0 truncate font-sans text-xs font-medium">
                  {slashSkill ? <><span className="text-secondary-label">/skill:</span>{item.label.slice(7)}</> : item.label}
                </span>
                {detail && <Description active={position === index}>{detail}</Description>}
                {item.skill && <SkillSourceBadge skill={item.skill} slash={slashSkill} />}
                {item.badge && <Badge className="ms-auto" variant="secondary">{item.badge}</Badge>}
              </span>
            </div>;
          })}
          {!items.length && <div className="px-3 py-2 text-secondary-label text-xs" role="status">
            {loading ? t("Searching…", "検索中…") : error || t("No matches", "一致する候補がありません")}
          </div>}
        </div>
      </ScrollArea>
    </ComposerBanner.Surface>
  </ComposerCommandMenuLayer>;
}
