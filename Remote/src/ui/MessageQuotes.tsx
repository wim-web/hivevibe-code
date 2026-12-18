import { useRouter } from "@tanstack/react-router";
import { useCallback, useEffect, useState } from "react";
import { maxFilesPerMessage, type Message, type ThreadList, type ThreadRow } from "../shared/protocol";
import { attachments } from "./attachments";
import { messageKey } from "./Composer";
import { Icon } from "./icons";
import type { ThreadView } from "./live";
import { Sheet } from "./Sheet";
import { useText } from "./text";

export function canQuote(message: Message) {
  return !message.progress && !message.widget && !!message.text.trim();
}

export function quoteTargets(list: ThreadList, source: string) {
  const rows: ThreadRow[] = [
    ...list.pinned ?? [], ...list.active ?? [],
    ...list.projects.flatMap(project => project.threads.map(row => ({ ...row, project: project.title }))),
    ...list.snoozed, ...list.settled,
  ];
  return rows.filter(row => !row.readOnly && row.id.toUpperCase() !== source.toUpperCase())
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}

type Selection = { ids: Set<string>; multiple: boolean; menu: boolean };

function useQuoteDestination() {
  const t = useText();
  const router = useRouter();
  return (source: string, title: string, project: string | null | undefined, messages: Message[] | null, target?: string) => {
    const token = target ? undefined : messageKey();
    const draft = target?.toUpperCase() ?? "new-" + token;
    const problem = attachments.quote(draft, source.toUpperCase(), title, messages, t);
    if (problem) return problem;
    if (target) void router.navigate({ to: "/t/$threadId", params: { threadId: target } });
    else void router.navigate({ to: "/new", search: { project, draft: token } });
  };
}

export function ThreadQuoteSheet({ list, row, close }: { list: ThreadList; row: ThreadRow; close: () => void }) {
  const [error, setError] = useState("");
  const quote = useQuoteDestination();
  const add = (target?: string) => {
    const project = list.projects.find(folder => row.projectID ? folder.id === row.projectID : folder.threads.some(item => item.id === row.id));
    const problem = quote(row.id, row.title, project?.scratch ? null : project?.id, null, target);
    if (problem) setError(problem);
    else close();
  };
  return <QuoteSheet list={list} source={row.id} close={close} add={add} error={error} />;
}

export function useMessageQuotes(view: ThreadView | null, list: ThreadList | null) {
  const t = useText();
  const quote = useQuoteDestination();
  const [selection, setSelection] = useState<Selection>();
  const [error, setError] = useState("");
  const cancel = () => { setSelection(undefined); setError(""); };
  const select = useCallback((id: string) => {
    setError("");
    setSelection(previous => {
      if (!previous?.multiple) return { ids: new Set([id]), multiple: false, menu: true };
      const ids = new Set(previous.ids);
      if (ids.has(id)) ids.delete(id);
      else ids.add(id);
      return { ...previous, ids };
    });
  }, []);
  const multiple = selection?.multiple;
  const menu = selection?.menu;
  useEffect(() => {
    if (!multiple || menu) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing && !event.defaultPrevented) cancel();
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [multiple, menu]);

  const available = view && !view.state.missing && !view.state.worktree;
  if (!available || !selection) return { select: available ? select : undefined };
  const { ids } = selection;
  const count = ids.size;
  const closeMenu = () => {
    setError("");
    setSelection(multiple ? { ...selection, menu: false } : undefined);
  };
  const add = (target?: string) => {
    const messages = view.messages.filter(message => ids.has(message.id) && canQuote(message));
    if (!count || messages.length !== count) {
      setError(t("Select the messages again.", "メッセージを選び直してください。"));
      return;
    }
    const problem = quote(view.id, view.state.title ?? "", view.state.projectID, messages, target);
    if (problem) { setError(problem); return; }
    cancel();
  };
  const tooMany = count > maxFilesPerMessage;
  const warning = tooMany ? t(`Choose up to ${maxFilesPerMessage} messages.`, `選択できるのは${maxFilesPerMessage}件までです。`) : error;
  return {
    select, cancel, selected: multiple ? ids : undefined,
    bar: multiple && <div className="quote-bar">
      {!menu && warning && <p className="error" role="alert">{warning}</p>}
      <button className="icon-button" type="button" onClick={cancel} aria-label={t("Cancel selection", "複数選択をキャンセル")}><Icon name="x" /></button>
      <output>{t(`${count} selected`, `${count}件を選択中`)}</output>
      <button type="button" disabled={!count || tooMany} aria-haspopup="dialog"
        onClick={() => { setError(""); setSelection({ ...selection, menu: true }); }}>
        {t("Existing thread", "既存に引用")}<Icon name="down" size={13}/>
      </button>
      <button type="button" disabled={!count || tooMany} onClick={() => add()}>
        <Icon name="squarePen" size={15}/>{t("New thread", "新しいスレッド")}
      </button>
    </div>,
    picker: menu && <QuoteSheet list={list} source={view.id} count={multiple ? count : undefined} close={closeMenu} add={add} error={error}
      begin={multiple ? undefined : () => { setError(""); setSelection({ ...selection, multiple: true, menu: false }); }} />,
  };
}

function QuoteSheet({ list, source, count, begin, add, close, error }: {
  list: ThreadList | null; source: string; count?: number; begin?: () => void;
  add: (target?: string) => void; close: () => void; error: string;
}) {
  const t = useText();
  const [query, setQuery] = useState("");
  const term = query.trim().toLocaleLowerCase();
  const rows = list ? quoteTargets(list, source).filter(row =>
    (row.title + " " + (row.project ?? "")).toLocaleLowerCase().includes(term)) : [];
  return <Sheet label={t("Quote in another thread", "別のスレッドに引用")} close={close}>
    {count === undefined && <div className="quote-options">
      <button type="button" className="option" onClick={() => add()}>
        <Icon name="squarePen"/>{t("Start a new thread", "新しいスレッドで始める")}
      </button>
      {begin && <button type="button" className="option" onClick={begin}><Icon name="listChecks"/>{t("Select multiple", "複数選択")}</button>}
    </div>}
    <h3 className="sheet-label">{count === undefined ? t("Quote in an existing thread", "既存のスレッドに引用")
      : t(`Quote ${count} in an existing thread`, `${count}件を既存のスレッドに引用`)}</h3>
    <label className="sheet-search"><Icon name="search"/>
      <input type="search" value={query} placeholder={t("Search threads…", "スレッドを検索…")}
        aria-label={t("Search threads", "スレッドを検索")} onChange={event => setQuery(event.target.value)} />
    </label>
    {error && <p className="error" role="alert">{error}</p>}
    <div className="sheet-list">
      {rows.map(row => <button key={row.id} className="option" type="button" onClick={() => add(row.id)}>
        <Icon name="message"/><span className="option-name">{row.title}</span><small className="muted quote-project">{row.project}</small>
      </button>)}
      {!rows.length && <p className="notice">{list ? t("No matching threads", "一致するスレッドがありません") : t("Loading…", "読み込み中…")}</p>}
    </div>
  </Sheet>;
}
