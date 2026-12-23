import { ChevronDown, GripVertical, ListChecks, MessageSquare, Quote, SquarePen, X } from "lucide-react";
import { createContext, useContext, useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from "react";
import type { WorkspaceInvoke, WorkspaceRequest, WorkspaceResponse } from "../commands";
import { newID, type Conversation, type Workspace } from "../domain";
import { t } from "../i18n";
import { canReceiveQuote, draftListing } from "../threads";
import { MenuSearchInput } from "../ui/menu";
import { Popover, PopoverPopup } from "../ui/popover";
import { useStableCallback } from "../ui/useStableCallback";
import { maxAttachmentCount, type QuoteSource } from "./contract";
import { ComposerBanner as Banner } from "./ComposerBanner";

const dragType = "application/x-hvc-message-quote";
/** One message, or the whole thread when there is no message ID. */
type DragSource = QuoteSource | { threadID: string; sideChatID?: undefined; messageID?: undefined };
type Drag = { source: DragSource; token: string };
type Batch = Omit<QuoteSource, "messageID"> & { messageIDs: string[] };
type Picker = { anchor: HTMLElement; source: Batch; select?: () => void; done?: () => void };
const single = ({ messageID, ...scope }: QuoteSource): Batch => ({ ...scope, messageIDs: [messageID] });
type Receipt = Extract<WorkspaceResponse, { type: "quoted" }>;
type QuoteRequest = Extract<WorkspaceRequest, { action: "quoteMessages" | "quoteThread" }>;

const Quotes = createContext<{
  choose: (picker: Picker) => void;
  drag?: Drag;
  setDrag: (drag?: Drag) => void;
  add: (request: QuoteRequest, options?: { start?: boolean; done?: () => void }) => void;
} | null>(null);

const Selection = createContext<{
  ids?: Set<string>;
  begin: (id: string) => void;
  toggle: (id: string) => void;
  cancel: () => void;
} | null>(null);

export function QuoteSelection({ children }: { children: ReactNode }) {
  const [ids, set] = useState<Set<string>>();
  const value = useMemo(() => ({
    ids,
    begin: (id: string) => set(new Set([id])),
    cancel: () => set(undefined),
    toggle: (id: string) => set(previous => {
      if (!previous) return;
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else if (next.size < maxAttachmentCount) next.add(id);
      return next;
    }),
  }), [ids]);
  return <Selection.Provider value={value}>{children}</Selection.Provider>;
}

export function useQuoteSelection() {
  const selection = useContext(Selection);
  return selection?.ids ? selection : undefined;
}

export function QuoteBar({ threadID, sideChatID, detached }: { threadID: string; sideChatID?: string; detached?: boolean }) {
  const quotes = useContext(Quotes);
  const selection = useQuoteSelection();
  const cancel = selection?.cancel;
  useEffect(() => {
    if (!cancel) return;
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing &&
        !document.querySelector('[role="dialog"], [data-keybinding-modal]')) cancel?.();
    }
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [cancel]);
  if (!quotes || !selection?.ids) return null;
  const source = { threadID, sideChatID, messageIDs: [...selection.ids] };
  const count = selection.ids.size;
  const bar = <Banner.Root detached={detached} className="w-full">
    <div className="flex flex-wrap items-center gap-1 px-1 text-muted-foreground">
      <button type="button" className="icon" onClick={cancel} aria-label={t("Cancel selection", "複数選択をキャンセル")}><X size={15}/></button>
      <span className="mr-auto text-foreground" aria-live="polite">{t(`${count} selected`, `${count}件を選択中`)}
        {count === maxAttachmentCount && t(" (limit)", "（上限）")}</span>
      <button type="button" disabled={!count} aria-haspopup="dialog"
        onClick={event => quotes.choose({ anchor: event.currentTarget, source, done: cancel })}>
        {t("Existing thread", "既存に引用")}<ChevronDown size={13}/>
      </button>
      <button type="button" className="text-(--link)" disabled={!count}
        onClick={() => quotes.add({ action: "quoteMessages", ...source, targetID: null }, { start: true, done: cancel })}>
        <SquarePen size={15}/>{t("New thread", "新しいスレッド")}
      </button>
    </div>
  </Banner.Root>;
  return detached ? bar : <Banner.Dock>{bar}</Banner.Dock>;
}

export function QuoteButton({ source }: { source: QuoteSource }) {
  const quotes = useContext(Quotes);
  const selection = useContext(Selection);
  const drag = useQuoteDrag();
  if (!quotes) return null;
  return <button type="button" draggable className="hvc-chat-quote" aria-haspopup="dialog"
    title={t("Choose a draft or drag to a thread in the sidebar", "引用先を選択、またはサイドバーのスレッドへドラッグ")}
    onClick={event => quotes.choose({ anchor: event.currentTarget, source: single(source),
      select: selection ? () => selection.begin(source.messageID) : undefined })}
    onDragStart={event => {
      event.dataTransfer.effectAllowed = "copy";
      drag?.start(event, source);
    }}
    onDragEnd={drag?.end}>
    <GripVertical size={12} /><Quote size={13} />{t("Quote", "引用")}
  </button>;
}

export function useThreadQuote() {
  const quotes = useContext(Quotes);
  return quotes && ((threadID: string, targetID: string) => quotes.add({ action: "quoteThread", threadID, targetID }));
}

export const isQuoteDrag = (event: DragEvent) => event.dataTransfer.types.includes(dragType);

export function useQuoteDrag() {
  const setDrag = useContext(Quotes)?.setDrag;
  return setDrag && {
    start(event: DragEvent, source: DragSource) {
      // The message and its source stay inside this window. Only the drag token leaves it.
      const token = newID();
      event.dataTransfer.setData(dragType, token);
      setDrag({ source, token });
    },
    end: () => setDrag(),
  };
}

/** Sidebar rows take only messages, because dropping a thread on them reorders it. The composer also takes threads. */
export function useQuoteDrop(blocked?: boolean, acceptThreads = false) {
  const quotes = useContext(Quotes);
  const drag = quotes?.drag;
  return (target: Conversation | null) => {
    if (!quotes || !drag || blocked || (target && !canReceiveQuote(target, drag.source.sideChatID ?? drag.source.threadID))) return;
    const { source } = drag;
    const whole = source.messageID === undefined;
    if (whole && (!acceptThreads || !target)) return;
    return {
      onDragOver(event: DragEvent) {
        if (!isQuoteDrag(event)) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = "copy";
      },
      onDrop(event: DragEvent) {
        event.preventDefault();
        event.stopPropagation();
        quotes.setDrag();
        if (event.dataTransfer.getData(dragType) !== drag.token) return;
        if (source.messageID !== undefined) quotes.add({ action: "quoteMessages", ...single(source), targetID: target?.id ?? null });
        else if (target) quotes.add({ action: "quoteThread", threadID: source.threadID, targetID: target.id });
      },
    };
  };
}

function QuotePicker({ picker, workspace, previousID, add, close, follow, setFollow }: {
  picker: Picker; workspace: Workspace; add: (id: string | null) => void; close: () => void;
  previousID?: string;
  follow: boolean; setFollow: (value: boolean) => void;
}) {
  const [query, setQuery] = useState("");
  const { threadID, sideChatID } = picker.source;
  const filter = query.trim().toLocaleLowerCase();
  const targets = useMemo(() => workspace.projects.flatMap(project => project.detached ? [] : project.conversations
    .flatMap(thread => {
      if (!canReceiveQuote(thread, sideChatID ?? threadID)) return [];
      const draft = draftListing(thread);
      if (draft && !draft.listed && thread.id !== previousID) return [];
      return [{ thread, title: draft?.title ?? thread.title, project: project.title }];
    })).sort((a, b) => Number(b.thread.id === previousID) - Number(a.thread.id === previousID)
      || (b.thread.lastActiveAt ?? 0) - (a.thread.lastActiveAt ?? 0)), [workspace, threadID, sideChatID, previousID]);
  const rows = targets.filter(({ title, project }) => (title + " " + project).toLocaleLowerCase().includes(filter));
  const label = t("Quote in another thread", "別のスレッドに引用");
  return <Popover open onOpenChange={open => { if (!open) close(); }}>
    <PopoverPopup width="md" padding="none" align="start" anchor={picker.anchor} data-keybinding-modal="" aria-label={label}>
      {!picker.done && <div className="m-1 border-b border-border pb-1">
        <button type="button" className="flex w-full cursor-pointer items-center gap-2 rounded-md p-2 text-sm hover:bg-accent"
          onClick={() => add(null)}><SquarePen size={15}/>{t("Start a new thread", "新しいスレッドで始める")}</button>
        {picker.select && <button type="button" className="flex w-full cursor-pointer items-center gap-2 rounded-md p-2 text-sm hover:bg-accent"
          onClick={() => { close(); picker.select?.(); }}><ListChecks size={16}/>{t("Select multiple", "複数選択")}</button>}
      </div>}
      <div className="px-3 pt-2 text-xs font-medium text-muted-foreground">{picker.done
        ? t(`Quote ${picker.source.messageIDs.length} in an existing thread`, `${picker.source.messageIDs.length}件を既存のスレッドに引用`)
        : t("Quote in an existing thread", "既存のスレッドに引用")}</div>
      <MenuSearchInput autoFocus placeholder={t("Search threads…", "スレッドを検索…")} aria-label={t("Search threads", "スレッドを検索")}
        value={query} onChange={event => setQuery(event.target.value)}
        onKeyDown={event => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing && rows[0]) {
            event.preventDefault();
            add(rows[0].thread.id);
          }
        }} />
      <div className="max-h-64 overflow-y-auto px-1">
        {rows.map(({ thread, title, project }) => <button key={thread.id} type="button" title={title} onClick={() => add(thread.id)}
          className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-2 text-left text-sm hover:bg-accent focus-visible:bg-accent">
          <MessageSquare className="size-4 shrink-0 text-muted-foreground"/>
          <span className="min-w-0 flex-1 truncate">{title}</span>
          {thread.id === previousID && <span className="text-xs text-(--link)">{t("Previous", "直前")}</span>}
          <span className="max-w-[35%] truncate text-xs text-muted-foreground">{project}</span>
        </button>)}
        {!rows.length && <div className="p-2 text-xs text-muted-foreground">{t("No matching threads", "一致するスレッドがありません")}</div>}
      </div>
      <div className="m-1 border-t border-border pt-1">
        <label className="flex cursor-pointer items-center gap-2 p-2 text-xs text-muted-foreground">
          <input type="checkbox" checked={follow} onChange={event => setFollow(event.target.checked)} />
          {t("Open destination after quoting", "引用後に引用先を開く")}
        </label>
      </div>
    </PopoverPopup>
  </Popover>;
}

export function MessageQuotes({ workspace, previousID, invoke, openThread, report, children }: {
  workspace: Workspace; invoke: WorkspaceInvoke; openThread: (id: string) => void;
  previousID?: string;
  report: (error: unknown) => void; children: ReactNode;
}) {
  const [picker, choose] = useState<Picker>();
  const [drag, setDrag] = useState<Drag>();
  const [receipt, setReceipt] = useState<Receipt & { showOpen: boolean }>();
  const [follow, setFollow] = useState(false);
  const pending = useRef(false);
  const add = useStableCallback((request: QuoteRequest, options?: { start?: boolean; done?: () => void }) => {
    if (pending.current) return;
    pending.current = true;
    choose(undefined);
    setReceipt(undefined);
    void invoke(request).then(response => {
      if (response.type !== "quoted") return;
      options?.done?.();
      if (options?.start || (request.action === "quoteMessages" && follow)) openThread(response.threadID);
      if (!options?.start) setReceipt({ ...response, showOpen: request.action === "quoteMessages" && !follow });
    }).catch(report).finally(() => { pending.current = false; });
  });
  useEffect(() => {
    if (!receipt) return;
    const timer = setTimeout(() => setReceipt(undefined), 7000);
    return () => clearTimeout(timer);
  }, [receipt]);
  const value = useMemo(() => ({ choose, drag, setDrag, add }), [drag, add]);
  return <Quotes.Provider value={value}>
    {children}
    {picker && <QuotePicker workspace={workspace} previousID={previousID} picker={picker} follow={follow} setFollow={setFollow}
      close={() => choose(undefined)} add={id => add({ action: "quoteMessages", ...picker.source, targetID: id },
        { start: id === null, done: picker.done })} />}
    {receipt && <div className="hvc-toast" role="status">
      <Quote size={14} className="shrink-0"/>
      <span className="truncate">{t("Quoted in ", "引用を追加 · ")}{receipt.title}</span>
      {receipt.showOpen && <button type="button" className="shrink-0 text-(--link)" onClick={() => {
        openThread(receipt.threadID);
        setReceipt(undefined);
      }}>{t("Open", "開く")}</button>}
      <button type="button" className="shrink-0 text-(--link)" onClick={() => {
        void invoke({ action: "removeQuotes", threadID: receipt.threadID, attachmentIDs: receipt.attachmentIDs }).catch(report);
        setReceipt(undefined);
      }}>{t("Undo", "元に戻す")}</button>
      <button type="button" className="icon" aria-label={t("Dismiss", "閉じる")} onClick={() => setReceipt(undefined)}><X size={14}/></button>
    </div>}
  </Quotes.Provider>;
}
