import { useEffect, useEffectEvent, useId, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import {
  Ban, Check, CornerUpRight, FileText,
  History, ListPlus, LoaderCircle, Paperclip, Play, Quote, RefreshCw, X,
} from "lucide-react";
import type { ComposerAttachment, QueuedMessage } from "../domain";
import { fileMentionDragType, parseFileMentionDrag, serializeFileMention } from "../files/links";
import { t } from "../i18n";
import { actionError } from "../ui/actionError";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { PromptEditor, promptSelection, type PromptElement } from "./PromptEditor";
import { isQuoteDrag, QuoteBar, useQuoteDrop, useQuoteSelection } from "./MessageQuote";
import { ComposerStash } from "./ComposerStash";
import { ComposerSurface, composerMainSurfaceClassName } from "./ComposerSurface";
import { inlineAttachment, appendAttachments, attachmentImage, attachmentText, cloudAttachmentError, pastedText, prepareAttachment } from "./attachments";
import type { ChatInvoke, ChatProps } from "./Chat";
import { maxAttachmentCount, maxDraftLength } from "./contract";
import {
  compactTokens, continuingMention, detectTrigger, enterAction, followUpAction, replaceRange, replaceTrigger,
  sameTrigger, sideQuestion, type ComposerTrigger,
} from "./logic";
import { QueuedRunsControl } from "./QueuedRunsControl";
import { PendingCards } from "./PendingCards";
import { Suggestions, useSuggestions } from "./Suggestions";
import { chatShortcutEvent } from "./shortcuts";
import { emptyDraft, useDraft, type Draft } from "./useDraft";

interface ComposerProps {
  chat: ChatProps;
  invoke: ChatInvoke;
  field: RefObject<PromptElement | null>;
  draftLayout: boolean;
  queueHost: HTMLDivElement | null;
  onPreview: (attachment: ComposerAttachment, remove?: () => void) => void;
  onSend: () => void;
  onDraftPresence: (hasDraft: boolean) => void;
}

function errorText(error: unknown) {
  return error instanceof Error ? actionError(error) : t("The action could not be completed.", "操作を完了できませんでした。");
}

// Shared send control and arrow from T3 Code v0.1.16, ComposerPrimaryActions.tsx (MIT).
const sendButton = "hvc-chat-send relative isolate flex h-9 w-9 items-center justify-center overflow-hidden rounded-full shadow-xs transition-all duration-150 enabled:cursor-pointer enabled:inset-shadow-control-highlight hover:scale-105 active:inset-shadow-control-pressed active:shadow-none disabled:pointer-events-none disabled:shadow-none disabled:hover:scale-100 sm:h-8 sm:w-8 [&_svg]:pointer-events-none bg-message-action text-message-action-foreground enabled:shadow-message-action/24 hover:bg-message-action-hover disabled:bg-foreground/12 disabled:text-muted-foreground";

const freshSessionThreads = new Set<string>();

function hasContent(draft: Draft) { return !!draft.text.trim() || draft.attachments.length > 0; }

function DraftQuote({ attachment, preview, remove }: {
  attachment: ComposerAttachment; preview: () => void; remove?: () => void;
}) {
  const data = attachment.payload?.data;
  const text = useMemo(() => data ? attachmentText({ mimeType: "text/plain", data }) : "", [data]);
  return <div className="flex w-full min-w-0 items-start gap-1 rounded-md border-s-2 border-(--link) bg-muted/60 px-2 py-1.5">
    <button type="button" className="min-w-0 flex-1 cursor-pointer flex-col items-start! text-left"
      aria-label={t("Preview " + attachment.name, attachment.name + " をプレビュー")} onClick={preview}>
      <span className="flex w-full items-center gap-1.5 text-xs font-medium text-(--link)">
        <Quote size={13}/><span className="truncate">{attachment.name}</span>
      </span>
      <span className="line-clamp-2 w-full text-sm whitespace-pre-wrap wrap-anywhere">{text}</span>
    </button>
    <Button size="icon-xs" variant="ghost-muted" type="button" disabled={!remove} onClick={remove}
      aria-label={t("Remove " + attachment.name, attachment.name + " を削除")}><X/></Button>
  </div>;
}

export function Composer({ chat, invoke, field, draftLayout, queueHost, onPreview, onSend, onDraftPresence }: ComposerProps) {
  const { thread, state, workspace, compact, sideChatID } = chat;
  const selecting = useQuoteSelection();
  const child = thread.sideChats?.find(({ id }) => id === sideChatID);
  const persisted = child
    ? { text: child.draft, attachments: child.attachments ?? [] }
    : { text: thread.composerText ?? "", attachments: thread.composerAttachments ?? [] };
  const storage = useDraft(sideChatID ?? thread.id, persisted, invoke, chat.revision);
  const [editing, setEditing] = useState<(Draft & { id: string })>();
  const editRef = useRef(editing);
  const activeDraft = () => editRef.current ?? storage.current.current;
  const launch = sideChatID ? undefined : thread.worktreeLaunch;
  const launched = useRef<{ working: boolean; failure?: string; freshSession: boolean; edited?: boolean }>(undefined);
  const lockedDraft = sideChatID ? !!child?.submissionID : !!(launch || thread.composerSubmission);
  // The submission ID can arrive after the user has started the next draft.
  // Keep sending locked until the first message is recorded, but let them keep typing.
  const lockedEditor = lockedDraft && (!!launch || !launched.current?.edited);
  const sending = useRef(false);
  const [pendingAction, setPendingAction] = useState<"send" | "other">();
  const busy = !!pendingAction;
  // Keep the recoverable draft in storage, including attachments, until the host records the message.
  const draft = editing ?? (lockedEditor || pendingAction === "send" ? emptyDraft : storage.draft);
  const [importing, setImporting] = useState(false);
  const importCount = useRef(0);
  const [error, setError] = useState("");
  const [dropping, setDropping] = useState<"file" | "quote">();
  const quoteDrop = useQuoteDrop(!!sideChatID || !!editing || busy || lockedDraft, true)(thread);
  const takesQuote = !!quoteDrop;
  // A drag that moves from here to the edge of the window's split ends without leaving the composer.
  useEffect(() => { if (!takesQuote) setDropping(undefined); }, [takesQuote]);
  const [cursor, setCursor] = useState(draft.text.length);
  const [focused, setFocused] = useState(false);
  const [composing, setComposing] = useState(false);
  const composition = useRef(false);
  const plainPaste = useRef(false);
  const [dismissed, setDismissed] = useState<ComposerTrigger>();
  const previousMention = useRef<ComposerTrigger>(undefined);
  const caret = useRef<number>(undefined);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [freshSession, setFresh] = useState(() => !sideChatID && freshSessionThreads.has(thread.id));
  function setFreshSession(value: boolean) {
    if (value) freshSessionThreads.add(thread.id);
    else freshSessionThreads.delete(thread.id);
    setFresh(value);
  }
  const [keepFullHistory, setKeepFullHistory] = useState(false);
  const [showStash, setShowStash] = useState(false);

  const [modifierHeld, setModifierHeld] = useState(false);
  const listbox = useId();
  const menu = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const queueLock = useRef<{ id: string; invoke: ChatInvoke }>(undefined);
  const mounted = useRef(true);
  const queue = sideChatID ? [] : (thread.queuedMessages ?? []).filter(({ id }) =>
    !state.messages.some(({ queuedID }) => queuedID === id));
  const hasQuestion = !!state.agentQuestions?.length;
  const backgroundOnly = state.inputMode === "background" && !sideChatID && !hasQuestion && !state.toolApprovals?.length;
  const isRunning = state.phase === "running" && !backgroundOnly;
  const isWorking = isRunning || state.phase === "stopping" || state.phase === "starting";
  const isFollowing = isRunning && !sideChatID;
  const answering = state.agentQuestions?.some(card => !card.secret && card.questions.length > 0) ?? false;
  const canSteer = isFollowing && state.inputMode === "steer" && !hasQuestion;
  const canSendNow = !isWorking || canSteer || (isRunning && state.inputMode === "compacting" &&
    !Object.values(state.queueDelivery ?? {}).includes("skipping"));
  const hasHistory = state.messages.some(({ role }) => role === "user");
  const canSide = !sideChatID && !!chat.onSideChat && (chat.canSideChat ?? true) && hasHistory && !hasQuestion && !editing;
  const canClear = !sideChatID && hasHistory && !hasQuestion && !state.toolApprovals?.length && !editing;
  const side = canSide ? sideQuestion(draft.text) : undefined;
  const canCompact = !!state.compactBeforeSendTokens && !isWorking && !editing && side === undefined && !freshSession;
  const supportsImages = state.supportsImages !== false;
  const incompatibleImage = !supportsImages && draft.attachments.some(({ payload }) => payload?.mimeType.startsWith("image/"));
  const missingAttachment = draft.attachments.some(({ payload, storedFile }) => !payload && !storedFile);
  const cloudError = cloudAttachmentError(thread, draft.attachments);
  const hasDraft = hasContent(draft);
  const visibleAttachments = draft.attachments.filter(item => !inlineAttachment(item));
  const references = draft.attachments.filter(inlineAttachment);
  const canSubmit = !busy && !importing && !lockedDraft && !incompatibleImage && !missingAttachment && !cloudError &&
    (hasDraft || side !== undefined) && (editing || side !== undefined || !isWorking || isFollowing);
  const shortcut = chat.sendShortcut === "modEnter" ? "mod-enter" : chat.sendShortcut ?? "enter";
  const followUp = chat.followUp ?? "steer";
  const primaryFollowUp = followUpAction(canSteer, followUp, modifierHeld);
  const currentTrigger = detectTrigger(draft.text, cursor) ?? continuingMention(draft.text, cursor, previousMention.current);
  const trigger = focused && !composing && currentTrigger && !sameTrigger(currentTrigger, dismissed) ? currentTrigger : undefined;
  const { items, loading, error: searchError } = useSuggestions({
    trigger, text: draft.text, state, workspace, thread, sources: chat,
    canModel: !!chat.onModelPicker, canSide, canClear,
  });
  const activeIndex = Math.min(selectedIndex, Math.max(0, items.length - 1));

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const lock = queueLock.current;
      if (lock) void lock.invoke({ action: "endQueueEdit", queuedID: lock.id }).catch(() => {});
    };
  }, []);

  useEffect(() => {
    const pending = launched.current;
    if (!pending) return;
    if (isWorking) {
      pending.working = true;
      return;
    }
    if (pending.working || (state.phase === "failed" && state.error !== pending.failure)) {
      launched.current = undefined;
      if (!pending.edited && hasContent(persisted) && !hasContent(storage.current.current)) {
        storage.adopt();
        if (pending.freshSession) setFreshSession(true);
      }
    }
  });

  useEffect(() => {
    onDraftPresence(hasContent(storage.draft) || !!editing);
  }, [onDraftPresence, storage.draft, editing]);

  useEffect(() => {
    if (!answering && (chat.focusComposer ?? !compact)) field.current?.focus({ preventScroll: true });
  }, [chat.focusComposer, compact, field, answering]);

  useEffect(() => {
    if (!trigger) return;
    function close(event: MouseEvent) {
      const target = event.target as Node;
      if (trigger && !menu.current?.contains(target) && !field.current?.contains(target)) setDismissed(trigger);
    }
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [trigger, field]);

  useEffect(() => {
    const update = (event: globalThis.KeyboardEvent) => setModifierHeld(event.metaKey || event.ctrlKey);
    const reset = () => setModifierHeld(false);
    window.addEventListener("keydown", update);
    window.addEventListener("keyup", update);
    window.addEventListener("blur", reset);
    return () => {
      window.removeEventListener("keydown", update);
      window.removeEventListener("keyup", update);
      window.removeEventListener("blur", reset);
    };
  }, []);

  function update(value: Draft) {
    if (editRef.current) {
      const next = { ...value, id: editRef.current.id };
      editRef.current = next;
      setEditing(next);
    } else {
      if (launched.current) launched.current.edited = true;
      storage.save(value);
    }
  }

  function updateText(text: string, position: number, references?: ComposerAttachment[]) {
    if (text.length > maxDraftLength) {
      setError(t("The draft exceeds 120,000 characters.", "下書きが120,000文字を超えています。"));
      return;
    }
    const current = activeDraft();
    const previous = current.attachments.filter(inlineAttachment);
    const changed = references && (previous.length !== references.length || references.some((item, i) => previous[i]?.id !== item.id));
    const attachments = changed ? [...current.attachments.filter(item => !inlineAttachment(item)), ...references] : current.attachments;
    update({ text, attachments });
    trackCursor(text, position);
    setError("");
  }

  function trackCursor(text: string, position: number) {
    const next = detectTrigger(text, position) ?? continuingMention(text, position, previousMention.current);
    previousMention.current = next?.kind === "path" ? next : undefined;
    if (!sameTrigger(next, dismissed)) setDismissed(undefined);
    setCursor(position);
    // Chromium also fires select on keyup after a handled arrow. Keep the highlighted
    // suggestion until the trigger or its query actually changes.
    if (!sameTrigger(next, currentTrigger) || next?.query !== currentTrigger?.query) setSelectedIndex(0);
  }

  function insertText(text: string, selection?: { start: number; end: number }) {
    const current = activeDraft().text;
    const range = selection ?? promptSelection(field.current);
    const start = range?.start ?? current.length;
    const end = range?.end ?? start;
    const next = replaceRange(current, start, end, text);
    caret.current = next.cursor;
    updateText(next.text, next.cursor);
    field.current?.focus();
  }

  function useSuggestion(item: (typeof items)[number]) {
    if (!trigger) return;
    const next = replaceTrigger(activeDraft().text, trigger, item.replacement);
    const text = item.operation && !next.text.trim() ? "" : next.text;
    caret.current = Math.min(text.length, next.cursor);
    updateText(text, caret.current);
    setDismissed(trigger);
    field.current?.focus();
    if (item.operation === "model") chat.onModelPicker?.();
    if (item.operation === "clear") setFreshSession(true);
  }

  function addAttachments(items: ComposerAttachment[]) {
    try {
      const current = activeDraft();
      update({ ...current, attachments: appendAttachments(current.attachments, items) });
    } catch (failure) { setError(errorText(failure)); }
  }

  async function importFiles(files: readonly File[]) {
    if (!files.length || sending.current || lockedDraft) return;
    if (files.length + activeDraft().attachments.length > maxAttachmentCount) {
      setError(t("Attach up to 100 files.", "添付できるファイルは100個までです。"));
      return;
    }
    const target = editRef.current?.id;
    importCount.current++;
    setImporting(true);
    setError("");
    try {
      const accepted: ComposerAttachment[] = [];
      let failure = "";
      for (const file of files) {
        try {
          const attachment = await prepareAttachment(file, supportsImages, chat.storeAttachment);
          appendAttachments(activeDraft().attachments, [...accepted, attachment]);
          accepted.push(attachment);
        } catch (problem) { failure ||= `${file.name} · ${errorText(problem)}`; }
      }
      if (target === editRef.current?.id && (!target || mounted.current)) {
        if (failure) setError(failure);
        if (accepted.length) addAttachments(accepted);
      }
    } finally {
      importCount.current--;
      setImporting(importCount.current > 0);
    }
  }

  async function action(work: () => Promise<unknown>, kind: "send" | "other" = "other") {
    if (sending.current) return;
    sending.current = true;
    setPendingAction(kind);
    setError("");
    try { await work(); }
    catch (failure) { setError(errorText(failure)); }
    finally { sending.current = false; setPendingAction(undefined); }
  }

  async function endEdit() {
    const lock = queueLock.current;
    if (!lock) return;
    await lock.invoke({ action: "endQueueEdit", queuedID: lock.id });
    queueLock.current = undefined;
    editRef.current = undefined;
    setEditing(undefined);
  }

  function beginEdit(item: QueuedMessage) {
    void action(async () => {
      await invoke({ action: "beginQueueEdit", queuedID: item.id });
      if (!mounted.current) {
        await invoke({ action: "endQueueEdit", queuedID: item.id });
        return;
      }
      queueLock.current = { id: item.id, invoke };
      const next = { id: item.id, text: item.text, attachments: item.attachments ?? [] };
      editRef.current = next;
      setEditing(next);
      setCursor(next.text.length);
      caret.current = next.text.length;
      field.current?.focus();
    });
  }

  function submit(alternate = false) {
    if (!canSubmit || importCount.current > 0 || composition.current) return;
    const value = activeDraft();
    const text = value.text.trim();
    const attachments = value.attachments;
    const editingID = editRef.current?.id;
    const mode = isFollowing ? followUpAction(canSteer, followUp, alternate) : "send";
    const question = canSide ? sideQuestion(text) : undefined;
    void action(async () => {
      setDismissed(currentTrigger);
      await storage.flush();
      if (editingID) {
        await invoke({ action: "queueEdit", queuedID: editingID, text, attachments });
        await endEdit();
      } else if (question !== undefined && chat.onSideChat) {
        const files = attachments.filter((item) => !item.sideChatReference);
        await chat.onSideChat(question, files);
        if (question || files.length) storage.adopt({
          text: "", attachments: attachments.filter((item) => item.sideChatReference),
        });
      } else if (text === "/clear" && !attachments.length && canClear) {
        setFreshSession(true);
        storage.save(emptyDraft);
        await storage.flush();
      } else {
        const pending = mode === "send" ? { working: false, failure: state.error, freshSession } : undefined;
        launched.current = pending;
        try {
          await invoke({
            action: "send", text, attachments, mode,
            newSession: freshSession || undefined, keepFullHistory: canCompact ? keepFullHistory : undefined,
          });
        } catch (failure) {
          launched.current = undefined;
          throw failure;
        }
        if (!pending || launched.current === pending) {
          storage.adopt(emptyDraft);
          setFreshSession(false);
          setKeepFullHistory(false);
          onSend();
        }
      }
    }, "send");
  }

  const stashes = !sideChatID ? workspace.stashedPrompts ?? [] : [];
  const canStash = !sideChatID && !editing && !lockedDraft && !busy && !importing && !hasQuestion;
  function stash() {
    if (!canStash) return;
    if (!hasDraft) {
      if (stashes.length === 1 && stashes[0]) restoreStash(stashes[0].id);
      else setShowStash(!showStash);
      return;
    }
    if (missingAttachment) {
      setError(t("Remove unavailable attachments before stashing.", "スタッシュする前に利用できない添付を削除してください。"));
      return;
    }
    if (stashes.length >= 100) {
      setError(t("The stash is full. Restore or delete a prompt first.", "スタッシュがいっぱいです。先にプロンプトを復元または削除してください。"));
      return;
    }
    void action(async () => {
      await storage.flush();
      await invoke({ action: "stash", ...activeDraft() });
      storage.adopt(emptyDraft);
      setShowStash(false);
    });
  }

  function restoreStash(stashID: string) {
    void action(async () => {
      await storage.flush();
      await invoke({ action: "unstash", stashID });
      storage.adopt();
      setShowStash(false);
      field.current?.focus();
    });
  }

  function unsettle() {
    setError("");
    // The button goes away with the settled state.
    field.current?.focus({ preventScroll: true });
    void chat.onUnsettle?.().catch(failure => setError(errorText(failure)));
  }

  const handleShortcut = useEffectEvent((event: Event) => {
    if (event.defaultPrevented || composition.current) return;
    const shortcut = (event as CustomEvent).detail;
    if (shortcut === "stash" && canStash) {
      event.preventDefault();
      stash();
    } else if (shortcut === "sendAlternate" && canSubmit && isFollowing) {
      event.preventDefault();
      submit(true);
    }
  });

  useEffect(() => {
    const input = field.current;
    const listener = (event: Event) => handleShortcut(event);
    input?.addEventListener(chatShortcutEvent, listener);
    return () => input?.removeEventListener(chatShortcutEvent, listener);
  }, [field, answering]);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (composition.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
    const modifier = event.metaKey || event.ctrlKey;
    if (modifier && event.key.toLowerCase() === "v") plainPaste.current = event.shiftKey;
    if (!chat.managedShortcuts && modifier && event.key.toLowerCase() === "s" && canStash) {
      event.preventDefault();
      stash();
      return;
    }
    if (event.key === "Escape" && (trigger || showStash || editing)) {
      event.preventDefault();
      event.stopPropagation();
      if (trigger) setDismissed(trigger);
      else if (showStash) setShowStash(false);
      else void action(endEdit);
      return;
    }
    if (trigger && items.length) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        setSelectedIndex((activeIndex + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length);
        return;
      }
      const item = items[activeIndex];
      if ((event.key === "Tab" || event.key === "Enter") && !event.shiftKey && !modifier && item) {
        event.preventDefault();
        useSuggestion(item);
        return;
      }
    }
    if (event.key === "Enter" && !event.altKey) {
      const submission = enterAction(shortcut, draft.text, { modifier, shift: event.shiftKey, followUp: isFollowing });
      if (submission && !(chat.managedShortcuts && submission === "alternate")) {
        event.preventDefault();
        if (!event.repeat) submit(submission === "alternate");
      }
    }
  }

  const cancelSetup = launch && !launch.failure ? chat.onWorktreeAction : undefined;
  const showStop = !!cancelSetup || isWorking && (!isFollowing || !hasDraft || hasQuestion);
  const stopLabel = state.phase === "stopping" ? t("Stopping", "停止中")
    : cancelSetup ? t("Return to draft", "下書きに戻る") : t("Stop generation", "生成を停止");
  const showResume = state.queuePaused && !isWorking && !hasDraft && queue.length > 0;
  const statuses = Object.values(state.extensionStatuses ?? {}).filter(Boolean);
  const submitLabel = editing ? t("Update queued message", "キュー内のメッセージを更新")
    : side !== undefined ? t("Send to side chat", "サイドチャットに送信")
    : !isFollowing ? (canCompact && !keepFullHistory ? t("Compact and send", "圧縮して送信") : t("Send message", "メッセージを送信"))
    : primaryFollowUp === "steer" ? t("Steer message", "メッセージで軌道修正") : t("Queue message", "メッセージをキューに追加");

  const stopControl = showStop && <Tooltip>
    <TooltipTrigger render={<button data-slot="composer-stop" type="button"
      className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-destructive/90 text-white shadow-xs shadow-destructive/24 inset-shadow-control-highlight transition-colors duration-150 hover:bg-destructive active:inset-shadow-control-pressed active:shadow-none disabled:cursor-default disabled:opacity-64 disabled:hover:bg-destructive/90 [&_svg]:pointer-events-none"
      aria-label={stopLabel}
      disabled={busy || state.phase === "stopping" || (!cancelSetup && state.stoppable === false)}
      onClick={() => void action(async () => cancelSetup ? cancelSetup("cancel") : invoke({ action: "stop" }))} />}>
      <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true"><rect x="2" y="2" width="8" height="8" rx="1.5" /></svg>
    </TooltipTrigger>
    <TooltipPopup>{state.phase === "stopping" ? t("Stopping…", "停止中…") : cancelSetup ? stopLabel : t("Interrupt", "中断")}</TooltipPopup>
  </Tooltip>;

  return <div className="hvc-chat-composer-shell">
    {state.error && state.error !== launch?.failure && <div className="hvc-chat-composer-banner hvc-chat-error" role="alert">
      <Ban size={15} /><span>{state.error}</span>
      {state.phase === "failed" && <button disabled={busy} onClick={() => void action(() => invoke({ action: "retry" }))}>
        <RefreshCw size={13} />{t("Retry", "再試行")}
      </button>}
    </div>}
    <PendingCards approvals={state.toolApprovals ?? []} questions={state.agentQuestions ?? []}
      invoke={invoke} chat={chat} stop={stopControl} />
    {queueHost && queue.length > 0 && createPortal(<QueuedRunsControl items={queue} delivery={state.queueDelivery} editing={editing?.id}
      busy={busy} canSend={canSendNow} paused={!!state.queuePaused} canEdit={!busy && !importing && !hasQuestion}
      open={attachment => onPreview(attachment)} edit={beginEdit} cancel={() => void action(endEdit)}
      change={(operation, queuedID) => void action(() => invoke({ action: operation, queuedID }))} />, queueHost)}
    {answering && <QuoteBar threadID={thread.id} sideChatID={sideChatID} detached />}
    {!answering && <ComposerSurface.Shell contextRow={draftLayout}>
      {selecting ? <QuoteBar threadID={thread.id} sideChatID={sideChatID} /> : !trigger && <ComposerStash entries={stashes} statuses={statuses} limits={chat.limits} anchor={field.current}
        unsettle={chat.onUnsettle && unsettle}
        open={showStash} enabled={canStash} setOpen={setShowStash} restore={restoreStash}
        remove={stashID => void action(() => invoke({ action: "deleteStash", stashID }))} />}
      <ComposerSurface.Host>
    <div className={composerMainSurfaceClassName(`hvc-chat-composer ${dropping ? "is-dropping" : ""}`)} data-composer-surface data-takes-quote={takesQuote || undefined}
      onDragOver={(event) => {
        if (quoteDrop && isQuoteDrag(event)) {
          quoteDrop.onDragOver(event);
          setDropping("quote");
          return;
        }
        if (busy || lockedDraft || (!event.dataTransfer.types.includes("Files") && !event.dataTransfer.types.includes(fileMentionDragType))) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = event.dataTransfer.types.includes(fileMentionDragType) ? "link" : "copy";
        setDropping("file");
      }}
      onDragLeave={(event) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDropping(undefined);
      }}
      onDrop={(event) => {
        setDropping(undefined);
        if (quoteDrop && isQuoteDrag(event)) { quoteDrop.onDrop(event); return; }
        if (busy || lockedDraft) return;
        const path = parseFileMentionDrag(event.dataTransfer.getData(fileMentionDragType), thread.id);
        const files = Array.from(event.dataTransfer.files);
        if (!files.length && !path) return;
        event.preventDefault();
        if (path) {
          const current = activeDraft().text;
          const end = current.length;
          insertText((current && !/\s$/.test(current) ? " " : "") + serializeFileMention(path) + " ", { start: end, end });
        } else {
          field.current?.focus({ preventScroll: true });
          void importFiles(files);
        }
      }}>
      {dropping === "quote" && quoteDrop && <div className="hvc-chat-quote-drop"><Quote size={15} aria-hidden="true" />{t("Drop here to quote", "ここに落として引用")}</div>}
      {trigger && <Suggestions anchor={field.current} id={listbox} menu={menu} items={items} index={activeIndex}
        select={useSuggestion} setIndex={setSelectedIndex} loading={loading} error={searchError} />}
      {freshSession && <div className="hvc-chat-composer-banner">
        <History size={14} /><span>{t("The next message starts a fresh session.", "次のメッセージは新しいセッションで送信します。")}</span>
        <button className="icon" aria-label={t("Keep current session", "現在のセッションを保持")} onClick={() => setFreshSession(false)}><X size={14} /></button>
      </div>}
      {visibleAttachments.length > 0 && <div className="hvc-chat-draft-attachments mx-1 mb-2 mt-1 flex max-h-52 max-w-full flex-wrap gap-2 overflow-y-auto">
        {visibleAttachments.map(attachment => {
          const src = attachment.payload && attachmentImage(attachment.payload);
          const remove = () => {
            const current = activeDraft();
            update({ ...current, attachments: current.attachments.filter(({ id }) => id !== attachment.id) });
          };
          if (attachment.messageQuote) {
            const discard = lockedDraft || busy ? undefined : remove;
            return <DraftQuote key={attachment.id} attachment={attachment} remove={discard}
              preview={() => onPreview(attachment, discard)} />;
          }
          return <div key={attachment.id} className="group/attachment relative size-16 shrink-0 snap-start overflow-hidden rounded-lg border border-border/80 bg-background">
            <button type="button" data-slot="media-preview" className="size-full cursor-zoom-in"
              aria-label={t("Preview " + attachment.name, attachment.name + " をプレビュー")}
              onClick={() => onPreview(attachment, lockedDraft || busy ? undefined : remove)}>
              {src ? <img src={src} className="size-full object-cover" alt={attachment.name} /> :
                <span className="flex size-full flex-col items-center justify-center text-xs text-secondary-label" title={attachment.name}>
                  <FileText size={14} /><span className="max-w-full truncate">{attachment.name}</span>
                </span>}
            </button>
            <span className="absolute right-1 top-1 flex">
              <Button type="button" variant="media-close" size="icon-xs" disabled={busy || lockedDraft} onClick={remove}
                aria-label={t("Remove " + attachment.name, attachment.name + " を削除")}><X /></Button>
            </span>
          </div>;
        })}
      </div>}
      <PromptEditor field={field} caret={caret} value={draft.text} references={references} commands={state.commands}
        project={chat.project} readOnly={busy || lockedEditor} label={t("Message", "メッセージ")}
        placeholder={state.toolApprovals?.length ? t("Waiting for approval…", "承認待ち…")
          : t("Ask anything, @ for files, $ for skills, / for commands", "何でも聞いてください。@ でファイル、$ でスキル、/ でコマンド")}
        controls={trigger ? listbox : undefined} activeOption={trigger && items.length ? listbox + "-" + activeIndex : undefined}
        onFocus={() => setFocused(true)} onBlur={() => { setFocused(false); setModifierHeld(false); }}
        onChange={updateText} onSelect={trackCursor}
        onCompositionChange={next => { composition.current = next; setComposing(next); }}
        open={(token, external) => {
          if (token.kind === "side" || token.kind === "file") {
            const item = references.find(entry => entry.id === token.target);
            if (item) onPreview(item, lockedDraft || busy ? undefined : () => {
              const current = activeDraft();
              update({ ...current, attachments: current.attachments.filter(entry => entry.id !== item.id) });
            });
          } else if (token.kind === "mention") {
            const href = token.source.slice(token.source.lastIndexOf("](") + 2, -1);
            chat.onFileLink?.({ path: token.target }, href, external || undefined);
          } else if (token.kind !== "skill") chat.onExternalLink?.(token.target, external || undefined);
        }}
        onKeyDown={onKeyDown} onKeyUp={(event) => { if (event.key.toLowerCase() === "v") plainPaste.current = false; }}
        onPaste={(event) => {
          if (busy || lockedDraft || composition.current) return;
          const inline = plainPaste.current;
          plainPaste.current = false;
          const files = Array.from(event.clipboardData.files);
          if (files.length && !inline) { event.preventDefault(); void importFiles(files); return; }
          const text = event.clipboardData.getData("text/plain");
          const current = activeDraft();
          const range = promptSelection(field.current);
          const length = text.length + current.text.length - (range ? range.end - range.start : 0);
          const attachment = inline ? undefined : pastedText(text);
          if (attachment) {
            try {
              const attachments = appendAttachments(current.attachments, [attachment]);
              event.preventDefault();
              update({ ...current, attachments });
              return;
            } catch (failure) {
              if (length > maxDraftLength) {
                event.preventDefault();
                setError(errorText(failure));
                return;
              }
            }
          }
          if (length > maxDraftLength) {
            event.preventDefault();
            setError(t("The pasted text exceeds the remaining draft space.", "貼り付けたテキストが下書きの残り容量を超えています。"));
          }
        }}
      />
      <input ref={fileInput} type="file" multiple hidden onChange={(event) => {
        const files = Array.from(event.target.files ?? []);
        event.target.value = "";
        void importFiles(files);
      }} />
      <div className="hvc-chat-composer-controls">
        <Tooltip>
          <TooltipTrigger render={<Button className="hvc-chat-attach" variant="ghost-muted" size="icon-sm"
            type="button" aria-label={t("Attach files", "ファイルを添付")} disabled={busy || lockedDraft || importing}
            onClick={() => fileInput.current?.click()}/>}>
            {importing ? <LoaderCircle className="hvc-chat-spin" /> : <Paperclip className="translate-y-px" />}
          </TooltipTrigger>
          <TooltipPopup side="top">{t("Attach files", "ファイルを添付")}</TooltipPopup>
        </Tooltip>
        <div className="hvc-chat-model-slot">{chat.modelPicker}</div>
        <div className="hvc-chat-composer-actions">
          {!draftLayout && chat.permissionPicker}
          {canCompact && <button type="button" className="hvc-chat-compact-toggle" aria-pressed={!keepFullHistory}
            title={t("Compact context before sending", "送信前にコンテキストを圧縮")}
            onClick={() => setKeepFullHistory(!keepFullHistory)}>
            <History size={14} />{keepFullHistory ? t("Keep", "保持") : t("Compact", "圧縮")} {compactTokens(state.compactBeforeSendTokens ?? 0)}
          </button>}
          {stopControl}
          {showResume ? <button data-slot="composer-send" className={sendButton} type="button" aria-label={t("Resume thread", "スレッドを再開")}
            title={t("Resume thread", "スレッドを再開")} disabled={busy}
            onClick={() => void action(() => invoke({ action: "resume" }))}><Play size={16} fill="currentColor" /></button>
            : !cancelSetup && (!isWorking || isFollowing && hasDraft || editing || side !== undefined) &&
              <button data-slot="composer-send" className={sendButton} type="button" title={submitLabel} aria-label={submitLabel}
                disabled={!canSubmit} onClick={(event) => submit(event.metaKey || event.ctrlKey)}>
                {pendingAction === "send" ? <LoaderCircle size={16} className="hvc-chat-spin" />
                  : editing ? <Check size={16} /> : isFollowing && side === undefined
                  ? primaryFollowUp === "steer" ? <CornerUpRight size={16} /> : <ListPlus size={16} /> : <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
          <path
            d="M7 11.5V2.5M7 2.5L3 6.5M7 2.5L11 6.5"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>}
              </button>}
        </div>
      </div>
      {(error || storage.saveError || cloudError || incompatibleImage || missingAttachment) && <div className="hvc-chat-composer-error" role="alert">
        {error || storage.saveError || cloudError || (incompatibleImage ? t("This model does not accept images.", "このモデルは画像を受け付けません。")
          : t("Remove unavailable attachments before sending.", "送信前に利用できない添付を削除してください。"))}
        {storage.saveError && <button type="button" disabled={busy} onClick={() => void storage.save(storage.current.current)}>
          {t("Retry Saving", "保存を再試行")}
        </button>}
      </div>}
    </div>
      </ComposerSurface.Host>
      {draftLayout && (chat.workspacePicker || chat.permissionPicker) && <ComposerSurface.ContextStrip className="hvc-chat-context-row">
        <div className="hvc-chat-workspace-picker">{chat.workspacePicker}</div>
        <div className="hvc-chat-context-actions">{chat.permissionPicker}</div>
      </ComposerSurface.ContextStrip>}
    </ComposerSurface.Shell>}
    {!answering && !draftLayout && chat.workspacePicker}
  </div>;
}
