import { GripVertical, MessageSquare, Quote, SquarePen, X } from "lucide-react";
import { createContext, useContext, useEffect, useMemo, useState, type DragEvent, type ReactNode } from "react";
import type { WorkspaceInvoke, WorkspaceResponse } from "../commands";
import { newID, type Conversation, type Workspace } from "../domain";
import { t } from "../i18n";
import { canReceiveQuote, draftListing } from "../threads";
import { MenuSearchInput } from "../ui/menu";
import { Popover, PopoverPopup } from "../ui/popover";
import { useStableCallback } from "../ui/useStableCallback";
import type { QuoteSource } from "./contract";

const dragType = "application/x-hvc-message-quote";
type Drag = { source: QuoteSource; token: string };
type Picker = { anchor: HTMLElement; source: QuoteSource };
type Receipt = Extract<WorkspaceResponse, { type: "quoted" }>;

const Quotes = createContext<{
  choose: (picker: Picker) => void;
  drag?: Drag;
  setDrag: (drag?: Drag) => void;
  add: (source: QuoteSource, targetID: string | null) => void;
} | null>(null);

export function QuoteButton({ source }: { source: QuoteSource }) {
  const quotes = useContext(Quotes);
  if (!quotes) return null;
  return <button type="button" draggable className="tn-chat-quote" aria-haspopup="dialog"
    title={t("Choose a draft or drag to a thread in the sidebar", "引用先を選択、またはサイドバーのスレッドへドラッグ")}
    onClick={event => quotes.choose({ anchor: event.currentTarget, source })}
    onDragStart={event => {
      // The message and its source stay inside this window. Only the drag token leaves it.
      const token = newID();
      event.dataTransfer.setData(dragType, token);
      event.dataTransfer.effectAllowed = "copy";
      quotes.setDrag({ source, token });
    }}
    onDragEnd={() => quotes.setDrag()}>
    <GripVertical size={12} /><Quote size={13} />{t("Quote", "引用")}
  </button>;
}

export function useQuoteDrop(blocked?: boolean) {
  const quotes = useContext(Quotes);
  const drag = quotes?.drag;
  return (target: Conversation | null) => {
    if (!quotes || !drag || blocked || (target && !canReceiveQuote(target, drag.source.sideChatID ?? drag.source.threadID))) return;
    return {
      onDragOver(event: DragEvent) {
        if (!event.dataTransfer.types.includes(dragType)) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = "copy";
      },
      onDrop(event: DragEvent) {
        event.preventDefault();
        event.stopPropagation();
        quotes.setDrag();
        if (event.dataTransfer.getData(dragType) === drag.token) quotes.add(drag.source, target?.id ?? null);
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
      <div className="px-3 pt-2 text-xs font-medium text-muted-foreground">{label}</div>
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
        <button type="button" className="flex w-full cursor-pointer items-center gap-2 rounded-md p-2 text-sm hover:bg-accent"
          onClick={() => add(null)}><SquarePen size={15}/>{t("New thread", "新しいスレッド")}</button>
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
  const [receipt, setReceipt] = useState<Receipt>();
  const [follow, setFollow] = useState(false);
  const add = useStableCallback((source: QuoteSource, targetID: string | null) => {
    choose(undefined);
    setReceipt(undefined);
    void invoke({ action: "quoteMessage", source, targetID }).then(response => {
      if (response.type !== "quoted") return;
      if (follow) openThread(response.threadID);
      setReceipt(response);
    }).catch(report);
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
      close={() => choose(undefined)} add={id => add(picker.source, id)} />}
    {receipt && <div className="tn-toast" role="status">
      <Quote size={14} className="shrink-0"/>
      <span className="truncate">{t("Quoted in ", "引用を追加 · ")}{receipt.title}</span>
      {!follow && <button type="button" className="shrink-0 text-(--link)" onClick={() => {
        openThread(receipt.threadID);
        setReceipt(undefined);
      }}>{t("Open", "開く")}</button>}
      <button type="button" className="shrink-0 text-(--link)" onClick={() => {
        void invoke({ action: "removeQuote", threadID: receipt.threadID, attachmentID: receipt.attachmentID }).catch(report);
        setReceipt(undefined);
      }}>{t("Undo", "元に戻す")}</button>
      <button type="button" className="icon" aria-label={t("Dismiss", "閉じる")} onClick={() => setReceipt(undefined)}><X size={14}/></button>
    </div>}
  </Quotes.Provider>;
}
