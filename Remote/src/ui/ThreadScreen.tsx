import { Link, useRouter } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { Fragment, memo, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { answerApproval, changeQueuedMessage, interruptQueued, sendMessage, stopTurn, threadModel, threadPermission, threadSuggestions } from "../api";
import type { Message, RemoteQueueAction, ThreadList, ThreadState } from "../shared/protocol";
import { attempt, Composer, problem } from "./Composer";
import { ForkSheet } from "./ForkSheet";
import { GithubSheet, PullRequestButton, type GithubTarget } from "./GithubSheet";
import { Icon } from "./icons";
import { emptyLive, live, type ThreadView } from "./live";
import { canQuote, useMessageQuotes } from "./MessageQuotes";
import { Markdown } from "./Markdown";
import { ModelSheet, useModelSheet } from "./ModelSheet";
import { QuestionCard } from "./QuestionCard";
import { useText, type Text } from "./text";
import { ThreadImage } from "./ThreadImage";
import { ThreadPreview } from "./ThreadPreview";
import { ContextStrip, PermissionSheet, usePermissionSheet } from "./ThreadOptions";
import { elapsed, useNow } from "./time";
import { UserBubble, WorktreeLaunch } from "./WorktreeLaunch";

// One thread, as the Mac app's chat shows it: the user's messages in bubbles at the right, the agent's replies as
// prose, its updates on the way folded under "Progress updates", a working row while a turn runs, then the composer.

const runningPhases = new Set(["running", "stopping", "stopTimedOut", "connecting"]);

export function ThreadScreen({ threadID }: { threadID: string }) {
  const { thread, list, online } = useSyncExternalStore(live.subscribe, live.snapshot, () => emptyLive);
  useEffect(() => live.connect(threadID), [threadID]);
  return <ThreadScreenView key={threadID} threadID={threadID} thread={thread} list={list} online={online} />;
}

/** The thread as it looks for what the Mac sent. */
export function ThreadScreenView({ threadID, thread, list, online, now }: {
  threadID: string; thread: ThreadView | null; list: ThreadList | null; online: boolean;
  /** A fixed time for the working row, where no clock ticks: a preview or a test. */
  now?: number;
}) {
  const t = useText();
  const router = useRouter();
  const view = thread?.id === threadID.toUpperCase() ? thread : null;
  const state = view?.state;
  const quotes = useMessageQuotes(view, list);
  const [fork, setFork] = useState<Message>();
  const [github, setGithub] = useState<GithubTarget>();
  const linked = state?.github;
  const pull = linked?.find(item => item.ref.kind === "pullRequest");
  const canFork = !state?.readOnly && !state?.worktree && !state?.missing;

  // Until the thread arrives, the list already names it.
  let title = state?.title;
  let project = state?.project;
  let monogram = state?.monogram;
  if (title === undefined && list) {
    for (const folder of list.projects) {
      const row = folder.threads.find((candidate) => candidate.id.toUpperCase() === threadID.toUpperCase());
      if (row) [title, project, monogram] = [row.title, folder.title, folder.monogram];
    }
  }

  return (
    <div className="screen">
      <header className="bar thread-bar">
        <Link to="/" replace className="icon-button" aria-label={t("Threads", "スレッド")} onClick={(event) => {
          if (quotes.selected) {
            event.preventDefault();
            quotes.cancel?.();
            return;
          }
          // Back to where the list was left, when the thread was opened from it.
          if (!router.history.canGoBack()) return;
          event.preventDefault();
          router.history.back();
        }}><Icon name="back" size={20} /></Link>
        {monogram ? <span className="monogram" aria-hidden="true">{monogram}</span> : null}
        {project ? <span className="bar-project">{project}</span> : null}
        {project ? <span className="bar-slash">/</span> : null}
        <span className="bar-title">{title ?? ""}</span>
        {linked && <PullRequestButton pull={pull} open={setGithub} />}
      </header>
      {state?.forkOrigin && <Link className="fork-origin" to="/t/$threadId" params={{ threadId: state.forkOrigin }} replace>
        <Icon name="fork" size={14} />{t("Open original thread", "分岐元の会話を開く")}<Icon name="right" size={13} />
      </Link>}
      {online ? null : <div className="banner" role="status">{t("Reconnecting…", "再接続中…")}</div>}
      {view ? <Conversation key={view.id} view={view} t={t} now={now} onFork={canFork && !quotes.selected ? setFork : undefined} selected={quotes.selected} onQuote={quotes.select}
        openGithub={setGithub} /> : <main className="transcript" />}
      {view && state && (view.loaded || state.worktree) && !state.missing ? <Dock threadID={view.id} state={state} t={t} selecting={!!quotes.selected} /> : null}
      {quotes.bar}
      {quotes.picker}
      {fork && canFork && <ForkSheet threadID={threadID} title={title ?? ""} message={fork}
        valid={!!view?.messages.some(m => m.id === fork.id && m.canFork && m.text === fork.text)}
        close={() => setFork(undefined)} />}
      {github && linked && <GithubSheet threadID={threadID} initial={github} linked={linked} close={() => setGithub(undefined)} />}
    </div>
  );
}

function Conversation({ view, t, now, onFork, openGithub, selected, onQuote }: {
  selected?: Set<string>; onQuote?: (id: string) => void;
  view: ThreadView; t: Text; now?: number; onFork?: (message: Message) => void; openGithub: (target: GithubTarget) => void;
}) {
  const { messages, partial, state } = view;
  const scroller = useRef<HTMLElement>(null);
  const lane = useRef<HTMLDivElement>(null);
  /** Whether the newest message is in view, so the next one keeps it there. */
  const follows = useRef(true);
  useLayoutEffect(() => {
    const element = scroller.current;
    if (element && follows.current) element.scrollTop = element.scrollHeight;
  }, [messages, partial, state, view.loaded]);
  useLayoutEffect(() => {
    const element = scroller.current;
    const content = lane.current;
    if (!element || !content) return;
    const observer = new ResizeObserver(() => {
      if (follows.current) element.scrollTop = element.scrollHeight;
    });
    observer.observe(content);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const running = runningPhases.has(state.phase);
  const pull = state.github?.find(item => item.ref.kind === "pullRequest");
  const quiet = view.loaded && !state.missing && !state.worktree && !state.queued?.length && messages.length === 0 && partial === "" && !running;
  return (
    <main className="transcript" ref={scroller} onScroll={(event) => {
      const element = event.currentTarget;
      follows.current = element.scrollHeight - element.scrollTop - element.clientHeight < 160;
    }}>
      <div className="lane" ref={lane}>
        {view.loaded || state.worktree ? null : <p className="notice">{t("Loading…", "読み込み中…")}</p>}
        {state.missing ? <p className="notice">{t("This thread is no longer available.", "このスレッドは利用できなくなりました。")}</p> : null}
        {quiet ? <p className="notice">{t("No messages yet.", "メッセージはまだありません。")}</p> : null}
        {messages.map((message, index) => (
          <MessageRow key={`${message.id}:${index}`} threadID={view.id} message={message} onFork={onFork}
            onQuote={canQuote(message) ? onQuote : undefined} checked={selected?.has(message.id)}
            endsTurn={message.role === "user" || messages[index + 1]?.role === "user" || (index === messages.length - 1 && !running)} />
        ))}
        {partial ? <div className="reply"><Markdown text={partial} /></div> : null}
        {pull && !running && <PullRequestButton card pull={pull} open={openGithub} />}
        {state.worktree ? <WorktreeLaunch progress={state.worktree} t={t} />
          : running ? <WorkingRow state={state} t={t} fixed={now} /> : null}
        {!!state.queued?.length && <QueuedMessages threadID={view.id} items={state.queued} t={t}
          interruptTurnID={selected ? undefined : state.interruptTurnID}
          paused={!!state.queuePaused && state.phase === "ready" && !state.worktree && !state.readOnly && !state.missing && !selected} />}
      </div>
    </main>
  );
}

function QueuedMessages({ threadID, items, paused, interruptTurnID, t }: {
  threadID: string; items: NonNullable<ThreadState["queued"]>; paused: boolean; interruptTurnID?: string; t: Text;
}) {
  const change = useServerFn(changeQueuedMessage);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = async (queuedID: string, action: RemoteQueueAction["action"]) => {
    setError("");
    setBusy(true);
    const outcome = await attempt(() => change({ data: { threadID, queuedID, action } }));
    setBusy(false);
    if (!outcome.ok) setError(problem(outcome.error, t));
  };
  return <>
    {items.map(item => (
      <Fragment key={item.id}>
        <div className="queued">
          {item.attachments?.map((name, index) => <span key={index} className="attachment">{name}</span>)}
          {item.text}
          {item.delivery ? (
            <span className="delivery" role="status">{item.delivery === "accepted" ? t("Waiting for the agent", "受付済み・処理待ち")
              : item.delivery === "skipping" ? t("Skipping compaction…", "圧縮をスキップ中…") : t("Sending…", "送信中…")}</span>
          ) : item.canInterrupt && interruptTurnID ? (
            <InterruptQueued key={interruptTurnID} threadID={threadID} queuedID={item.id} interruptTurnID={interruptTurnID} />
          ) : null}
        </div>
        {paused && !item.delivery && <div className="queued-actions">
          <span>{t("Not sent", "未送信")}</span>
          <button type="button" disabled={busy} onClick={() => void run(item.id, "remove")}>{t("Remove", "削除")}</button>
          <button type="button" disabled={busy} onClick={() => void run(item.id, "send")}>
            <Icon name="up" size={14} />{t("Send this message", "この1件を送信")}
          </button>
        </div>}
      </Fragment>
    ))}
    {error && <p className="error" role="alert">{error}</p>}
  </>;
}

function InterruptQueued({ threadID, queuedID, interruptTurnID }: { threadID: string; queuedID: string; interruptTurnID: string }) {
  const t = useText();
  const interrupt = useServerFn(interruptQueued);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function send() {
    setBusy(true);
    setError("");
    const result = await attempt(() => interrupt({ data: { threadID, queuedID, interruptTurnID } }));
    if (!result.ok) setError(problem(result.error, t));
    setBusy(false);
  }
  return <>
    <button type="button" className="interrupt" disabled={busy} onClick={() => void send()}>{t("Interrupt", "割り込む")}</button>
    {error && <p className="error" role="alert">{error}</p>}
  </>;
}

const MessageRow = memo(function MessageRow({ threadID, message, endsTurn, onFork, checked, onQuote }: {
  checked?: boolean; onQuote?: (id: string) => void;
  threadID: string; message: Message; endsTurn: boolean; onFork?: (message: Message) => void;
}) {
  const t = useText();
  const choosing = onQuote && checked !== undefined;
  const spacing = (endsTurn ? "row-gap-wide" : "row-gap") + (choosing ? " choosing-quote" : "");
  const toggle = () => onQuote?.(message.id);
  const selectRow = choosing ? (event: React.MouseEvent) => {
    if (!(event.target as Element).closest("button, a, input, summary") && !window.getSelection()?.toString()) toggle();
  } : undefined;
  const quote = onQuote && (choosing
    ? <button type="button" className="quote-check" aria-pressed={checked}
        aria-label={t("Quote ", "引用する ") + message.text.slice(0, 80)} onClick={toggle}>
        <span>{checked && <Icon name="check" size={14} />}</span>
      </button>
    : <button type="button" className="fork-reply quote-link" aria-haspopup="dialog" onClick={toggle}>
        <Icon name="quote" size={15} />{t("Quote", "引用")}
      </button>);
  const imageMessage = { threadID, messageID: message.id };
  if (message.role === "user") {
    return (
      <div className={`sent ${spacing}`} onClick={selectRow}>
        {(message.attachments ?? []).map((name, index) => {
          const image = message.imageAttachments?.find((attachment) => attachment.index === index);
          return image ? <ThreadImage key={index} message={imageMessage} source={{ attachmentID: image.id }} alt={name} />
            : <span key={index} className="attachment">{name}</span>;
        })}
        {message.text ? <UserBubble text={message.text} t={t} /> : null}
        {quote}
      </div>
    );
  }
  const content = message.widget
    ? <ThreadPreview {...imageMessage} source={{ kind: "widget" }} title={message.text} />
    : <Markdown text={message.text} imageMessage={imageMessage} visualizations={message.visualizations} />;
  if (message.progress) {
    return (
      <details className={`progress ${spacing}`}>
        <summary><Icon name="right" size={11} />{t("Progress updates", "作業の経過")}</summary>
        {content}
      </details>
    );
  }
  return (
    <div className={`reply ${spacing}`} onClick={selectRow}>
      {content}
      {message.incomplete ? (
        <span className="capsule">{message.incomplete === "interrupted" ? t("interrupted", "中断") : t("truncated", "切り詰め")}</span>
      ) : null}
      {onFork && message.canFork && !message.incomplete && !message.widget &&
        <button type="button" className="fork-reply" onClick={() => onFork(message)}>
          <Icon name="fork" size={15} />{t("Fork from this response", "この回答から分岐")}
        </button>}
      {quote}
    </div>
  );
});

function WorkingRow({ state, t, fixed }: { state: ThreadState; t: Text; fixed?: number }) {
  const ticking = useNow(1000);
  const now = fixed ?? ticking;
  let label: string;
  if (state.approval) label = t("Waiting for approval…", "承認を待っています…");
  else if (state.question) label = t("Waiting for answers…", "回答を待っています…");
  else if (state.workingSince !== undefined && now !== null) {
    const time = elapsed(now - state.workingSince, t);
    label = t(`Working for ${time}`, `作業中 ${time}`);
  } else label = t("Working...", "作業中...");
  const waiting = Boolean(state.approval || state.question);
  return (
    <div className="working-row" role="status">
      <span>{label}</span>
      {state.activity && !waiting ? <span className="activity">{state.activity}</span> : null}
    </div>
  );
}

/** What sits under the conversation: a request waiting for the user, what went wrong, and the composer. */
function Dock({ threadID, state, t, selecting }: { threadID: string; state: ThreadState; t: Text; selecting: boolean }) {
  const [failure, setFailure] = useState("");
  useEffect(() => setFailure(""), [threadID]);
  return (
    <div className="dock" data-quoting={selecting || undefined}>
      {state.approval ? <ApprovalCard threadID={threadID} approval={state.approval} t={t} fail={setFailure} /> : null}
      {state.question?.form && !state.readOnly ? (
        <QuestionCard key={state.question.form.requestID} threadID={threadID} request={state.question.form} />
      ) : state.question && (
        <section className="card">
          <h2>{t("The agent is asking you", "エージェントからの質問")}</h2>
          {state.question.questions.map((question, index) => <p key={index}>{question}</p>)}
          <p className="muted">{t("Answer on your Mac.", "Mac で回答してください。")}</p>
        </section>
      )}
      {state.error || failure ? <p className="error" role="alert">{failure || state.error}</p> : null}
      {state.worktree?.failure
        ? <p className="muted">{t("Retry or return to the draft on your Mac.", "Mac で再試行するか、下書きに戻ってください。")}</p>
        : state.readOnly
        ? <div className="read-only">{state.readOnly}</div>
        : <ThreadComposer threadID={threadID} state={state} t={t} fail={setFailure} />}
    </div>
  );
}

function ApprovalCard({ threadID, approval, t, fail }: {
  threadID: string; approval: NonNullable<ThreadState["approval"]>; t: Text; fail: (message: string) => void;
}) {
  const answer = useServerFn(answerApproval);
  const [busy, setBusy] = useState(false);
  useEffect(() => setBusy(false), [approval.id]);
  const decide = async (approve: boolean) => {
    setBusy(true);
    fail("");
    const outcome = await attempt(() => answer({ data: { threadID, approvalID: approval.id, approve } }));
    if (!outcome.ok) {
      setBusy(false);
      fail(problem(outcome.error, t));
    }
  };
  return (
    <section className="card approval">
      <h2><Icon name="shieldCheck" size={13} />{approval.title}</h2>
      {approval.directory ? <p className="directory">{approval.directory}</p> : null}
      <pre>{approval.details}</pre>
      <div className="card-actions">
        <button type="button" disabled={busy} onClick={() => void decide(false)}>{t("Decline", "拒否")}</button>
        <button type="button" className="primary" disabled={busy} onClick={() => void decide(true)}>{t("Approve", "承認")}</button>
      </div>
    </section>
  );
}

function ThreadComposer({ threadID, state, t, fail }: { threadID: string; state: ThreadState; t: Text; fail: (message: string) => void }) {
  const send = useServerFn(sendMessage);
  const stop = useServerFn(stopTurn);
  const model = useServerFn(threadModel);
  const suggestions = useServerFn(threadSuggestions);
  // The Mac saves each pick for the thread, and the thread's news then names the model it runs on.
  const sheet = useModelSheet(threadID, (change) => model({ data: { threadID, change } }), t);
  // Whether the Mac takes a pick depends on what the thread is doing, an agent that opens for a message takes
  // none: an open sheet asks again when that changes.
  const { refresh } = sheet;
  useEffect(() => refresh(), [state.phase]);
  const permission = useServerFn(threadPermission);
  // The Mac saves a pick in the setting the thread's mode comes from, and the thread's news then names the mode.
  const modes = usePermissionSheet(threadID, (change) => permission({ data: { threadID, change } }), t);
  return (
    <>
      <Composer draft={threadID} running={!state.worktree && runningPhases.has(state.phase)} disabled={!!state.worktree}
        stopping={state.phase === "stopping"} interruptTurnID={state.interruptTurnID}
        send={(text, attachments, key, quotes, interruptTurnID) => send({ data: { threadID, text, attachments, key, quotes, interruptTurnID } })}
        stop={() => stop({ data: { threadID } })} suggest={(trigger) => suggestions({ data: { threadID, trigger } })}
        chooseModel={sheet.show} fail={fail} t={t} />
      <ContextStrip model={state.model} chooseModel={state.worktree ? undefined : sheet.show} permission={state.permission}
        choosePermission={state.worktree ? undefined : modes.show} t={t} />
      {sheet.open ? (
        <ModelSheet picker={sheet.picker} failure={sheet.failure} busy={sheet.busy} change={sheet.change} close={sheet.close} t={t} />
      ) : null}
      {modes.open ? (
        <PermissionSheet picker={modes.picker} failure={modes.failure} busy={modes.busy} change={modes.change} close={modes.close} t={t} />
      ) : null}
    </>
  );
}
