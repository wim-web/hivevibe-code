import { ScrollArea as ScrollAreaPrimitive } from "@base-ui/react/scroll-area";
import { ScrollBar } from "../ui/scroll-area";
import type { LegendListRef } from "@legendapp/list/react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ChevronDown, ChevronUp, History, LockKeyhole, X } from "lucide-react";
import type { ThreadEnvironment } from "../domain";
import { t } from "../i18n";
import { threadRunning } from "../details/model";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Button } from "../ui/button";
import { AttachmentPreview, type AttachmentPreviewItem } from "./AttachmentPreview";
import type { ChatInvoke, ChatProps } from "./Chat";
import { BackgroundControls, useBackgroundWork } from "./BackgroundWork";
import { ChatDialog } from "./ChatDialog";
import { Composer } from "./Composer";
import { DraftHero } from "./DraftHero";
import { findHits } from "./logic";
import type { MarkdownActions } from "./Markdown";
import type { PromptElement } from "./PromptEditor";
import { QuoteBar } from "./MessageQuote";
import { Timeline } from "./Timeline";
import { FOLLOWING, initialTimelineFollow, isTimelineScrollTarget, transitionTimelineFollow, type TimelineFollow } from "./timelineFollow";
import { visibleAnchor, type ScrollAnchor } from "./MessageList";
import { chatShortcutEvent } from "./shortcuts";

interface ScrollPosition { top: number; following: boolean; anchor?: ScrollAnchor }

const lastPositions = new Map<string, ScrollPosition>();

function gap(element: HTMLElement) {
  return element.scrollHeight - element.clientHeight - element.scrollTop;
}

export function ChatPane(chat: ChatProps) {
  const { state, thread, project, sideChatID, compact, findMessageID } = chat;
  const currentChat = useRef(chat);
  currentChat.current = chat;
  const scope = sideChatID ? `${thread.id}/${sideChatID}` : thread.id;
  const hideComposer = !!chat.readOnly
    || !sideChatID && !!(thread.archived || thread.importedPiSessionID || thread.providerSubagent);
  const tasks = state.backgroundTasks ?? [];
  const work = useBackgroundWork({ tasks, readOutput: chat.onReadBackgroundOutput, onStop: chat.onStopBackgroundWork });
  const background = tasks.length > 0 && <BackgroundControls tasks={tasks} work={work} />;
  const useDraftLayout = thread.isDraft ?? (state.phase === "idle" && !state.messages.length);
  const hero = useDraftLayout && !tasks.length && !thread.queuedMessages?.length && !thread.worktreeLaunch && !state.messages.length
    && !state.partial && !compact && !hideComposer && !sideChatID && state.phase !== "running" && !findMessageID;
  const main = useRef<HTMLElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const list = useRef<LegendListRef>(null);
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const attach = useCallback((element: HTMLDivElement | null) => {
    scroller.current = element;
    setViewport(element);
  }, []);
  const savedPosition = useRef(lastPositions.get(scope)).current;
  const timeline = useRef<HTMLDivElement>(null);
  const [queueHost, setQueueHost] = useState<HTMLDivElement | null>(null);
  const composer = useRef<PromptElement>(null);
  const findField = useRef<HTMLInputElement>(null);
  const follow = useRef<TimelineFollow>(FOLLOWING);
  const releaseFollow = () => {
    follow.current = transitionTimelineFollow(follow.current, {type: "navigated"});
  };
  const disclosure = useRef<{button: Element; top: number} | null>(null);
  const findOpen = useRef(false);
  const [offBottom, setOffBottom] = useState(false);
  const [hasDraft, setHasDraft] = useState(false);
  const externalTarget = useRef<string>(undefined);
  const [search, setSearch] = useState<{ query: string; index: number }>();
  const [preview, setPreview] = useState<AttachmentPreviewItem>();
  const [rewind, setRewind] = useState<{ id: string; resend: boolean }>();
  const [rewinding, setRewinding] = useState(false);
  const [actionError, setActionError] = useState("");
  const [rewindError, setRewindError] = useState("");
  const canRewind = !hideComposer && !sideChatID && chat.canRewind !== false && !hasDraft
    && !thread.composerText?.trim() && !thread.composerAttachments?.length && !state.partial
    && !thread.worktreeLaunch && !thread.composerSubmission && (state.phase === "idle" || state.phase === "failed");
  const query = search?.query ?? "";
  const hits = useMemo(() => findHits(state.messages, query), [state.messages, query]);
  const matchIndex = search && hits.length ? Math.min(search.index, hits.length - 1) : 0;
  const matchID = hits[matchIndex]?.id;
  const occurrence = hits[matchIndex]?.occurrence;
  const files = !!chat.onFileLink;
  const external = !!chat.onExternalLink;
  const run = !!chat.onRunCode;
  const images = !!chat.onLoadMarkdownImage;
  const visualizations = !!chat.onLoadVisualization;
  const actions = useMemo<MarkdownActions>(() => ({
    onFileLink: files ? (location, href, external) => currentChat.current.onFileLink?.(location, href, external) : undefined,
    onExternalLink: external ? (url, external) => currentChat.current.onExternalLink?.(url, external) : undefined,
    onRunCode: run ? (command) => currentChat.current.onRunCode?.(command) : undefined,
    onLoadMarkdownImage: images ? async (href) => currentChat.current.onLoadMarkdownImage?.(href) : undefined,
    onLoadVisualization: visualizations ? async (path) => currentChat.current.onLoadVisualization?.(path) : undefined,
  }), [files, external, run, images, visualizations]);
  const invoke = useCallback<ChatInvoke>((action) =>
    currentChat.current.invoke({ ...action, threadID: thread.id, sideChatID }), [thread.id, sideChatID]);

  const previewSent = useCallback((item: AttachmentPreviewItem) => {
    const open = currentChat.current.onPreviewFile;
    if (item.source && open) open(item.source.messageID, item.source.attachmentID, item.name);
    else setPreview(item);
  }, []);

  const goLatest = useCallback(() => {
    disclosure.current = null;
    follow.current = transitionTimelineFollow(follow.current, {type: "followEnd"});
    if (scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
    setOffBottom(false);
  }, []);

  useLayoutEffect(() => {
    const viewport = scroller.current;
    if (!viewport) return;
    const previous = lastPositions.get(scope);
    follow.current = initialTimelineFollow(previous?.following ?? true);
    if (follow.current.mode === "following") goLatest();
    else {
      viewport.scrollTop = previous?.top ?? 0;
      setOffBottom(gap(viewport) > 48);
    }
    return () => {
      lastPositions.delete(scope);
      const following = follow.current.mode === "following";
      lastPositions.set(scope, { top: viewport.scrollTop, following,
        anchor: following ? undefined : visibleAnchor(viewport) });
      if (lastPositions.size > 100) {
        const oldest = lastPositions.keys().next().value;
        if (oldest) lastPositions.delete(oldest);
      }
    };
  }, [scope, hero, goLatest]);

  useLayoutEffect(() => {
    if (follow.current.mode === "following" && !findOpen.current) goLatest();
  }, [state.messages, state.partial, state.activity, state.notices, state.backgroundTasks, goLatest]);

  useEffect(() => {
    if (!timeline.current || typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(() => {
      // Expanding an earlier update is a reading gesture. Keep the control
      // under the pointer instead of treating the extra lines as a new reply.
      const anchor = disclosure.current;
      const viewport = scroller.current;
      disclosure.current = null;
      if (anchor && viewport?.contains(anchor.button)) {
        viewport.scrollTop += anchor.button.getBoundingClientRect().top - anchor.top;
        const atBottom = gap(viewport) <= 48;
        follow.current = initialTimelineFollow(atBottom && !findOpen.current);
        setOffBottom(!atBottom);
        return;
      }
      if (follow.current.mode === "following" && !findOpen.current) goLatest();
      else if (viewport) setOffBottom(gap(viewport) > 48);
    });
    observer.observe(timeline.current);
    if (scroller.current) observer.observe(scroller.current);
    return () => observer.disconnect();
  }, [goLatest, hero]);

  function jumpTo(id: string, hit?: number) {
    follow.current = initialTimelineFollow(false);
    let stopped = false;
    let highlighted: Element | undefined;
    const reveal = () => {
      if (stopped) return;
      const row = Array.from(timeline.current?.querySelectorAll<HTMLElement>("[data-message-id]") ?? [])
        .find(element => element.dataset.messageId === id);
      if (!row) return;
      highlighted = hit === undefined ? row : row.querySelectorAll("mark")[hit] ?? row;
      highlighted.scrollIntoView?.({ block: "center" });
      if (hit !== undefined) highlighted.classList.add("is-current-match");
    };
    if (list.current) {
      const index = state.messages.findIndex(message => message.id === id);
      const current = list.current;
      if (index >= 0) void current.scrollToIndex({ animated: false, index, viewPosition: 0.5 }).then(() => {
        if (stopped || current !== list.current) return;
        current.anchorVisibleContent({ key: id });
        requestAnimationFrame(reveal);
      });
    } else reveal();
    return () => {
      stopped = true;
      highlighted?.classList.remove("is-current-match");
    };
  }

  useLayoutEffect(() => {
    if (matchID) return jumpTo(matchID, occurrence);
  }, [matchID, occurrence, query]);

  useLayoutEffect(() => {
    if (!findMessageID) externalTarget.current = undefined;
    else if (viewport && findMessageID !== externalTarget.current && state.messages.some(({ id }) => id === findMessageID)) {
      externalTarget.current = findMessageID;
      jumpTo(findMessageID);
    }
  }, [findMessageID, state.messages, viewport]);

  function closeFind() {
    findOpen.current = false;
    setSearch(undefined);
    composer.current?.focus();
  }

  useEffect(() => {
    function openFind(event: Event) {
      const active = document.activeElement;
      const compactChat = active?.closest(".hvc-chat[data-compact='true']");
      if (event.defaultPrevented || chat.background || active?.closest("[role='dialog']")
        || (compact ? !main.current?.contains(active) : compactChat)) return;
      event.preventDefault();
      findOpen.current = true;
      setSearch((current) => current ?? { query: "", index: 0 });
      findField.current?.focus();
    }
    function keydown(event: globalThis.KeyboardEvent) {
      if (event.key.toLowerCase() === "f" && (event.metaKey || event.ctrlKey)
        && !event.shiftKey && !event.altKey && !event.isComposing) openFind(event);
    }
    function shortcut(event: Event) {
      if ((event as CustomEvent).detail === "find") openFind(event);
    }
    if (!chat.managedShortcuts) window.addEventListener("keydown", keydown);
    window.addEventListener(chatShortcutEvent, shortcut);
    return () => {
      window.removeEventListener("keydown", keydown);
      window.removeEventListener(chatShortcutEvent, shortcut);
    };
  }, [chat.managedShortcuts, chat.background, compact]);

  const showSearch = !!search;
  useEffect(() => {
    if (showSearch) {
      findField.current?.focus();
      findField.current?.select();
    }
  }, [showSearch]);

  function moveSearch(delta: number) {
    if (hits.length) setSearch((current) => current && ({
      ...current, index: (Math.min(current.index, hits.length - 1) + delta + hits.length) % hits.length,
    }));
  }

  function dismissNotice(noticeID: string) {
    setActionError("");
    void invoke({ action: "dismissNotice", noticeID }).catch((failure) => {
      setActionError(failure instanceof Error ? failure.message : t("Could not dismiss the notice.", "通知を閉じられませんでした。"));
    });
  }
  const fork = useCallback((id: string, workspace?: ThreadEnvironment) => {
    setActionError("");
    return invoke({ action: "fork", messageID: id, workspace }).catch((failure) => {
      setActionError(failure instanceof Error ? failure.message : t("Could not fork the conversation.", "会話を分岐できませんでした。"));
    });
  }, [invoke]);
  const askRewind = useCallback((id: string, resend: boolean) => {
    setRewindError("");
    setRewind({ id, resend });
  }, []);

  const readOnly = chat.readOnlyFooter ?? <div className="hvc-chat-read-only">
    <LockKeyhole size={14} />
    {thread.providerSubagent ? t("This thread is controlled by its parent agent.", "このスレッドは親エージェントが操作しています。")
      : thread.importedPiSessionID ? t("Imported Pi session · Read only", "インポートしたPiセッション · 読み取り専用")
        : thread.archived ? t("Archived thread", "アーカイブしたスレッド") : t("Read-only conversation", "読み取り専用の会話")}
  </div>;
  const footer = hideComposer ? readOnly : <Composer chat={chat} invoke={invoke} field={composer} draftLayout={hero} queueHost={queueHost}
    onSend={goLatest} onDraftPresence={setHasDraft}
    onPreview={(attachment, remove) => setPreview({ name: attachment.name, payload: attachment.payload, storedFile: attachment.storedFile, remove, draft: true,
      save: (attachment.storedFile || attachment.payload?.mimeType === "text/plain") && chat.onSaveDraftFile
        ? () => chat.onSaveDraftFile!(attachment.id) : undefined })} />;

  return <section ref={main} className={`hvc-chat ${compact ? "is-compact" : ""}`} data-compact={!!compact}
    aria-label={sideChatID ? t("Side chat", "サイドチャット") : t("Conversation", "会話")}>
    {search && <div data-thread-find-bar className="hvc-chat-find absolute top-3 right-3 z-40 w-[min(var(--thread-details-panel-width),calc(100%-1.5rem))]">
      <InputGroup variant="popover" size="lg" onContextMenu={event => event.stopPropagation()}
        role="search" aria-label={t("Find in conversation", "スレッド内を検索")} className="w-full">
        <InputGroupInput ref={findField} nativeInput size="sm" type="search" spellCheck={false} autoComplete="off"
          value={query} placeholder={t("Find in conversation", "スレッド内を検索")}
          aria-label={t("Find in conversation", "スレッド内を検索")} onChange={event => setSearch({ query: event.target.value, index: 0 })}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeFind(); }
          if (event.key === "Enter") { event.preventDefault(); moveSearch(event.shiftKey ? -1 : 1); }
        }} />
        <InputGroupAddon align="inline-end" inset="pill">
          <span aria-live="polite" className={"min-w-10 text-center text-xs tabular-nums " +
            (query.trim() && !hits.length ? "text-destructive" : "text-muted-foreground")}>
            {query.trim() && (hits.length ? (matchIndex + 1) + "/" + hits.length : "0/0")}
          </span>
          <Button size="icon-xs" variant="ghost" aria-label={t("Previous match", "前の一致")}
            disabled={!hits.length} onClick={() => moveSearch(-1)}><ChevronUp /></Button>
          <Button size="icon-xs" variant="ghost" aria-label={t("Next match", "次の一致")}
            disabled={!hits.length} onClick={() => moveSearch(1)}><ChevronDown /></Button>
          <Button size="icon-xs" variant="ghost" aria-label={t("Close find", "検索を閉じる")} onClick={closeFind}><X /></Button>
        </InputGroupAddon>
      </InputGroup>
    </div>}
    {hero ? <div className="hvc-chat-hero">
      <div className="hvc-chat-width">
        <div className="hvc-chat-draft-heading">
          {chat.draftHeading ?? <DraftHero project={project} workspace={chat.workspace} />}
        </div>
        {footer}
      </div>
    </div> : <>
      <ScrollAreaPrimitive.Root className="hvc-chat-scroll relative min-h-0 min-w-0 flex-1 overflow-hidden"
        onPointerDownCapture={event => {
          if (event.target instanceof Element && event.target.closest("[data-slot=scroll-area-scrollbar]")) releaseFollow();
        }}>
      <ScrollAreaPrimitive.Viewport ref={attach} className="hvc-chat-viewport size-full" tabIndex={-1} aria-label={t("Conversation history", "会話履歴")}
        onWheelCapture={event => {
          if (event.deltaY < 0 && event.currentTarget.scrollTop > 0 &&
            isTimelineScrollTarget(event.target, event.currentTarget, event.deltaY, event)) releaseFollow();
        }}
        onTouchMove={event => { if (event.currentTarget.scrollTop > 0) releaseFollow(); }}
        onKeyDown={event => {
          if (event.defaultPrevented || event.nativeEvent.isComposing || event.currentTarget.scrollTop <= 0) return;
          const target = event.target;
          if (target instanceof Element && target.closest("input,textarea,[contenteditable=true]")) return;
          const pageUp = event.key === " " && event.shiftKey && !(target instanceof Element && target.closest("button,summary"));
          if ((pageUp || ["PageUp", "Home", "ArrowUp"].includes(event.key)) &&
            isTimelineScrollTarget(target, event.currentTarget, -1)) releaseFollow();
        }}
        onScroll={event => {
          const viewport = event.currentTarget;
          const distance = gap(viewport);
          const selection = viewport.ownerDocument.getSelection();
          if (distance > 48 && selection && !selection.isCollapsed && viewport.contains(selection.anchorNode)) releaseFollow();
          if (!findOpen.current) {
            follow.current = transitionTimelineFollow(follow.current, {type: distance <= 1 ? "reachedEnd" : "leftEnd"});
          }
          setOffBottom(distance > 48 && follow.current.mode === "released");
        }}>
        <div className="hvc-chat-width hvc-chat-timeline" ref={timeline} onClickCapture={event => {
          const button = event.target instanceof Element && event.target.closest("[data-slot=progress-toggle]");
          if (button) disclosure.current = {button, top: button.getBoundingClientRect().top};
        }}>
          <Timeline chat={chat} background={background} actions={actions} query={query} activeMessage={matchID}
            onDismissNotice={dismissNotice}
            scroll={{ viewport, list, anchor: savedPosition?.anchor, initialOffset: savedPosition?.following === false ? savedPosition.top : undefined }}
            onAttachment={previewSent} onFork={fork} onRewind={askRewind} canRewind={canRewind} hideComposer={hideComposer} />
          <div ref={setQueueHost} className="empty:hidden" />
          {actionError && <p className="hvc-chat-action-error" role="alert">{actionError}</p>}
        </div>
      </ScrollAreaPrimitive.Viewport>
      <ScrollBar />
      </ScrollAreaPrimitive.Root>
      <div className="hvc-chat-dock">
        {offBottom && <button type="button" className="icon hvc-chat-latest" title={t("Scroll to latest", "最新のメッセージへ")}
          aria-label={t("Scroll to latest", "最新のメッセージへ")} onClick={() => { closeFind(); goLatest(); }}>
          <ArrowDown size={16} />
        </button>}
        <div className="hvc-chat-width">
          {!threadRunning(state) && background && <div className="hvc-chat-composer-banner mb-2">{background}</div>}
          {work.error && <p className="hvc-chat-action-error" role="alert">{work.error}</p>}
          {hideComposer && <QuoteBar threadID={thread.id} sideChatID={sideChatID} detached />}
          {footer}
        </div>
      </div>
    </>}
    {work.dialog}
    {preview && <AttachmentPreview item={preview} copy={chat.onCopy} close={() => setPreview(undefined)} />}
    {rewind && <ChatDialog title={rewind.resend ? t("Run this message again?", "このメッセージを再実行しますか？")
        : t("Edit from this message?", "このメッセージから編集しますか？")}
      onClose={() => { if (!rewinding) setRewind(undefined); }}
      actions={<>
        <Button type="button" variant="outline" disabled={rewinding} onClick={() => setRewind(undefined)}>{t("Cancel", "キャンセル")}</Button>
        <Button type="button" disabled={rewinding || !canRewind} onClick={async () => {
          setRewindError("");
          setRewinding(true);
          try {
            await invoke({ action: "rewind", messageID: rewind.id, resend: rewind.resend });
            setRewind(undefined);
            goLatest();
            composer.current?.focus();
          } catch (failure) {
            setRewindError(failure instanceof Error ? failure.message : t("Could not rewind the conversation.", "会話を巻き戻せませんでした。"));
          } finally { setRewinding(false); }
        }}><History size={14} />{rewind.resend ? t("Run again", "再実行") : t("Edit from here", "ここから編集")}</Button>
      </>}>
      <p>{t("This removes the selected message and everything after it from the conversation. Your working files stay as they are.",
        "選んだメッセージとそれ以降の履歴を会話から削除します。作業中のファイルには影響しません。")}</p>
      {rewindError && <p role="alert">{rewindError}</p>}
    </ChatDialog>}
  </section>;
}
