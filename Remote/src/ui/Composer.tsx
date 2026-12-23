import { ClientOnly } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { discardUpload } from "../api";
import type { Outcome, QuoteRef, SuggestionTrigger, Upload } from "../shared/protocol";
import { attachments, sizeLabel, type Attachment } from "./attachments";
import { Icon } from "./icons";
import type { Text } from "./text";

// A send can outlive the screen. Reopening the thread must see the same pending send and its result.
interface Draft {
  text: string;
  sending?: boolean;
  retry?: ReturnType<typeof keyFor>;
  error?: string;
}

const drafts = new Map<string, Draft>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function saveDraft(id: string, value?: Draft) {
  if (value) drafts.set(id, value);
  else drafts.delete(id);
  for (const listener of listeners) listener();
}

/** The Mac composer's prompt editor and menu. It works in a browser alone, and is the larger part of the page's script. */
const Prompt = lazy(() => import("./Prompt"));

/** Says why something the page asked for did not happen. Anything the Mac app said is shown as it said it. */
export function problem(error: string, t: Text) {
  switch (error) {
    case "timeout": return t("Your Mac didn’t answer. Check that HiveVibe Code is open.", "Mac から応答がありません。HiveVibe Code が開いているか確かめてください。");
    case "pending": return t("Your Mac is still working on this. Send again to see how it went; it won’t be sent twice.",
      "Mac がまだ処理しています。もう一度送信すると結果を確かめられます。二重には送られません。");
    case "unpaired": return t("This device is no longer paired.", "このデバイスはペアリングされていません。");
    case "network": return t("Can’t reach your Mac.", "Mac に接続できません。");
    case "attachment": return t("A file is no longer on your Mac. Remove it and attach it again.", "ファイルが Mac に残っていません。外してから、もう一度添付してください。");
    case "closed": case "thread": case "project": case "empty": case "server": return t("That didn’t go through. Try again.", "送れませんでした。もう一度試してください。");
    default: return error;
  }
}

/** A key for one message, which the server knows it by when the page asks for it again. */
export function messageKey() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const hex = [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The key to ask for `message` with: the one it was last asked with, while it is the same message. */
export function keyFor(asked: { key: string; message: string } | null, message: string) {
  return asked?.message === message ? asked : { key: messageKey(), message };
}

export async function attempt(work: () => Promise<Outcome>): Promise<Outcome> {
  try {
    return await work();
  } catch {
    return { ok: false, error: "network" };
  }
}

export interface ComposerProps {
  /** What the text and the files are kept under: the thread, or the new thread being written. */
  draft: string;
  /** Where the message goes beyond that, when the draft does not say: a new thread's project. */
  target?: string;
  /** During a turn, Queue and supported interruptions are available. During Stop, Send waits for the turn to end. */
  running?: boolean;
  interruptTurnID?: string;
  stopping?: boolean;
  disabled?: boolean;
  /**
   * Sends the message with its files. A failed request restores the draft. The same message keeps its key
   * when retried so the Mac does not take it twice.
   */
  send: (text: string, files: Upload[], key: string, quotes: QuoteRef[], interruptTurnID?: string) => Promise<Outcome>;
  stop?: () => Promise<Outcome>;
  /** Asks the Mac what its composer's menu lists for what is typed after @, #, / or $. */
  suggest?: (trigger: SuggestionTrigger) => Promise<Outcome>;
  /** Opens the model sheet, which the menu's /model leads to. */
  chooseModel?: () => void;
  fail: (message: string) => void;
  t: Text;
}

export function Composer({ draft, target = "", running = false, interruptTurnID, stopping = false, disabled, send, stop, suggest, chooseModel, fail, t }: ComposerProps) {
  const discard = useServerFn(discardUpload);
  const saved = useSyncExternalStore(subscribe, () => drafts.get(draft), () => undefined);
  const { text = "", sending = false, error } = saved ?? {};
  const [stopPending, setStopPending] = useState(false);
  const busy = disabled || sending || stopPending;
  const picker = useRef<HTMLInputElement>(null);
  const files = useSyncExternalStore(attachments.subscribe, () => attachments.list(draft), () => attachments.list(draft));
  useEffect(() => {
    if (error) fail(problem(error, t));
  }, [error, fail, t]);
  useEffect(() => {
    attachments.discard = (id) => void discard({ data: { id } }).catch(() => {});
  }, [discard]);

  const typed = text.trim() !== "" || files.length > 0;
  const queue = running && !stopping;
  const ready = attachments.ready(draft);
  const change = (value: string) => {
    const current = drafts.get(draft);
    if (current?.sending) return;
    saveDraft(draft, value || files.length ? { text: value, retry: current?.retry } : undefined);
  };
  const submit = async (interrupt?: string) => {
    if (!typed || busy || !ready) return;
    fail("");
    // The same text and files for the same place are the same message, however often Send is tapped for it.
    const quotes = files.flatMap(file => file.quote ?? []);
    const asked = keyFor(saved?.retry ?? null, JSON.stringify([draft, target, text, ready.map((file) => file.id), quotes]));
    saveDraft(draft, { text: "", sending: true });
    const outcome = await attempt(() => send(text, ready, asked.key, quotes, interrupt));
    if (outcome.ok) {
      attachments.sent(draft);
      saveDraft(draft);
    } else {
      saveDraft(draft, { text, retry: asked, error: outcome.error });
    }
  };
  const halt = async () => {
    if (!stop) return;
    setStopPending(true);
    fail("");
    const outcome = await attempt(stop);
    setStopPending(false);
    if (!outcome.ok) fail(problem(outcome.error, t));
  };
  const choose = (chosen: FileList | null) => {
    const refused = chosen && chosen.length > 0 ? attachments.add(draft, [...chosen], t) : null;
    fail(refused ?? "");
    // The same file can be chosen again after it was removed.
    if (picker.current) picker.current.value = "";
  };

  const label = t("Message", "メッセージ");
  const placeholder = suggest ? t("Ask anything, @ for files, $ for skills, / for commands", "何でも聞いてください。@ でファイル、$ でスキル、/ でコマンド")
    : t("Ask anything...", "何でも聞いてください...");
  // Also use the placeholder while sending. A phone can finish IME composition after Send,
  // so retire that editor before accepting input for the next message.
  const waiting = <div className="prompt"><div className="hvc-chat-prompt" role="textbox" aria-label={label} aria-readonly="true"
    data-placeholder={text ? undefined : placeholder}>{text}</div></div>;

  return (
    <form className="composer" data-slot="composer-shell" onSubmit={(event) => {
      event.preventDefault();
      void submit();
    }}>
      {!sending && files.length > 0 ? <AttachmentList files={files} remove={(key) => attachments.remove(draft, key)} t={t} /> : null}
      <input ref={picker} className="file-input" type="file" multiple tabIndex={-1} aria-hidden="true"
        onChange={(event) => choose(event.target.files)} />
      <button type="button" className="ghost attach" aria-label={t("Attach files", "ファイルを添付")} disabled={busy}
        onClick={() => picker.current?.click()}>
        <Icon name="paperclip" size={19} />
      </button>
      <ClientOnly fallback={waiting}>
        <Suspense fallback={waiting}>
          {sending ? waiting : (
            <Prompt key={draft} value={text} change={change} suggest={suggest} chooseModel={chooseModel} readOnly={busy}
              label={label} placeholder={placeholder} t={t} />
          )}
        </Suspense>
      </ClientOnly>
      {running && !typed && stop ? (
        <button type="button" className="primary-round stop" aria-label={t("Stop", "停止")}
          disabled={busy || stopping} onClick={() => void halt()}>
          <span />
        </button>
      ) : (
        <div className="send-actions">
          {typed && queue && interruptTurnID && (
            <button type="button" className="interrupt" disabled={busy || !ready}
              onClick={() => void submit(interruptTurnID)}>{t("Interrupt", "割り込む")}</button>
          )}
          <button type="submit" className="primary-round" disabled={!typed || busy || !ready}
            aria-label={queue ? t("Queue", "キュー") : t("Send", "送信")}>
            <Icon name={queue ? "queue" : "up"} size={14} />
          </button>
        </div>
      )}
    </form>
  );
}

/** The Mac composer's attachments: pictures as tiles that wrap, then the other files a row each. */
export function AttachmentList({ files, remove, t }: { files: Attachment[]; remove: (key: string) => void; t: Text }) {
  const pictures = files.filter((file) => file.image);
  const others = files.filter((file) => !file.image && !file.quote);
  const removeLabel = (file: Attachment) => t(`Remove ${file.name}`, `${file.name} を削除`);
  return (
    <div className="attachments">
      {pictures.length > 0 ? (
        <div className="tiles">
          {pictures.map((file) => (
            <div key={file.key} className={`tile ${file.state}`} title={file.name}>
              {file.preview ? <img src={file.preview} alt={file.name} /> : <Icon name="image" size={16} />}
              <button type="button" className="tile-close" aria-label={removeLabel(file)} onClick={() => remove(file.key)}>
                <Icon name="x" size={14} />
              </button>
            </div>
          ))}
        </div>
      ) : null}
      {files.filter(file => file.quote).map(file => (
        <div key={file.key} className="file-row quote-card">
          <details>
            <summary><span>{file.name}</span><span>{file.excerpt}</span></summary>
          </details>
          <button type="button" className="ghost" aria-label={removeLabel(file)} onClick={() => remove(file.key)}>
            <Icon name="x" size={14} />
          </button>
        </div>
      ))}
      {others.map((file) => (
        <div key={file.key} className={`file-row ${file.state}`}>
          <Icon name="fileText" size={16} />
          <span className="file-name">{file.name}</span>
          <span className="file-size">{file.state === "sending" ? t("Sending…", "送信中…") : sizeLabel(file.size)}</span>
          <button type="button" className="ghost" aria-label={removeLabel(file)} onClick={() => remove(file.key)}>
            <Icon name="x" size={14} />
          </button>
        </div>
      ))}
      {files.filter((file) => file.error).map((file) => (
        <p key={file.key} className="error" role="alert">{file.name}: {file.error}</p>
      ))}
    </div>
  );
}
