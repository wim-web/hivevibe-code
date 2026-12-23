// Buttons and approval layout adapted from T3 Code v0.1.16, ComposerPrimaryActions and TimelinePendingApprovalRow (MIT).
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ExternalLink, Eye, EyeOff, LockKeyhole, Shield } from "lucide-react";
import { t } from "../i18n";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import type { ChatProps } from "./Chat";
import { ComposerSurface, composerMainSurfaceClassName } from "./ComposerSurface";
import { enterAction } from "./logic";
import { PromptEditor, type PromptElement } from "./PromptEditor";
import { ApprovalText } from "./ApprovalText";
import { QuestionPanel } from "./QuestionPanel";
import type { ChatAction, QuestionAnswer, QuestionReply } from "./contract";
import type { AgentQuestion as AgentQuestionRequest, ToolApproval } from "../domain";

type AgentQuestion = AgentQuestionRequest["questions"][number];
type SecretRequest = NonNullable<AgentQuestionRequest["secret"]>;

type Invoke = (action: ChatAction) => Promise<unknown>;

function useResponse(invoke: Invoke, privateRequest = false) {
  const saving = useRef(false);
  const [status, setStatus] = useState<"idle" | "pending" | "sent">("idle");
  const [error, setError] = useState("");
  return {
    busy: status !== "idle", error,
    async send(action: ChatAction) {
      if (saving.current) return false;
      saving.current = true;
      setStatus("pending");
      setError("");
      try {
        await invoke(action);
        setStatus("sent");
        return true;
      } catch (failure) {
        saving.current = false;
        setStatus("idle");
        setError(privateRequest ? t("Could not save the secret. Try again.", "シークレットを保存できませんでした。もう一度お試しください。")
          : failure instanceof Error ? failure.message : t("Could not send the response.", "回答を送信できませんでした。"));
        return false;
      }
    },
  };
}

interface QuestionControls {
  chat: ChatProps;
  stop: ReactNode;
}

interface PendingCardsProps extends QuestionControls {
  approvals: readonly ToolApproval[];
  questions: readonly AgentQuestionRequest[];
  invoke: Invoke;
}

export function PendingCards({ approvals, questions, invoke, ...controls }: PendingCardsProps) {
  if (approvals.length + questions.length === 0) return null;
  return <div className="hvc-chat-pending-stack">
    {approvals.map((approval) => <ApprovalCard key={`${approval.turnID}/${approval.requestID}`} value={approval} invoke={invoke} />)}
    {questions.map((question) => question.secret
      ? <SecretCard key={`${question.scope.turnID}/${question.scope.requestID}`}
          value={question.secret} scope={question.scope} invoke={invoke} onExternalLink={controls.chat.onExternalLink} />
      : question.questions.length > 0 && <QuestionCard key={`${question.scope.turnID}/${question.scope.requestID}`}
          value={question} invoke={invoke} {...controls} />)}
  </div>;
}

function ApprovalCard({ value, invoke }: { value: ToolApproval; invoke: Invoke }) {
  const { busy, error, send } = useResponse(invoke);
  const command = value.tool === "bash";
  const title = value.title?.trim() || (command ? t("Command approval", "コマンドの承認")
    : value.tool === "edit" ? t("File change approval", "ファイル変更の承認")
    : t("Allow " + value.tool + "?", value.tool + " を許可しますか？"));
  const suffix = value.reason && "\n\n" + value.reason;
  const details = suffix && value.details.endsWith(suffix) ? value.details.slice(0, -suffix.length) : value.details;
  const decide = (decision: "approve" | "decline") =>
    void send({ action: "approval", requestID: value.requestID, turnID: value.turnID, decision });

  return <section role="group" aria-label={title} data-slot="tool-approval"
      className="my-1.5 flex min-w-0 flex-col gap-2.5 rounded-xl border border-border/60 bg-card p-3 text-xs">
    <div className="flex min-w-0 flex-1 items-start gap-2">
      <Shield aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
      <span className="min-w-0 text-sm font-medium text-foreground wrap-anywhere">
        {title}
      </span>
    </div>
    {details && <div className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-background px-2.5 py-2">
      <ApprovalText text={details} label={title} command={command} />
    </div>}
    {value.reason && <p className="text-muted-foreground select-text wrap-anywhere">{value.reason}</p>}
    {error && <p role="alert" className="text-destructive">{error}</p>}
    <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
      <Button size="sm-multiline" variant="outline" disabled={busy} onClick={() => decide("decline")}>{t("Decline", "拒否")}</Button>
      <Button size="sm-multiline" disabled={busy} onClick={() => decide("approve")}>{t("Approve", "承認")}</Button>
    </div>
  </section>;
}

interface AnswerDraft {
  text: string;
  selected: number[];
}

const noAnswer: AnswerDraft = { text: "", selected: [] };

function answerFor(question: AgentQuestion, draft: AnswerDraft = noAnswer): QuestionAnswer | undefined {
  const text = draft.text.trim();
  if (text) return text.length <= 4_000 ? { questionID: question.id, kind: "text", text } : undefined;
  if (draft.selected.length) return { questionID: question.id, kind: "options", selected: draft.selected };
}

function QuestionCard({ value, invoke, chat, stop }: QuestionControls & { value: AgentQuestionRequest; invoke: Invoke }) {
  const { busy, error, send } = useResponse(invoke);
  const [index, setIndex] = useState(0);
  const [expanded, setExpanded] = useState(true);
  const [drafts, setDrafts] = useState(() => new Map<string, AnswerDraft>());
  const timer = useRef<number | undefined>(undefined);
  const input = useRef<PromptElement>(null);
  const caret = useRef<number | undefined>(undefined);
  const [focused, setFocused] = useState(false);
  const question = value.questions[index]!;
  const draft = drafts.get(question.id) ?? noAnswer;
  const last = index === value.questions.length - 1;
  const shortcut = chat.sendShortcut === "modEnter" ? "mod-enter" : chat.sendShortcut ?? "enter";
  const canAdvance = last ? value.questions.every(item => answerFor(item, drafts.get(item.id))) : !!answerFor(question, draft);
  const cancel = () => window.clearTimeout(timer.current);
  useEffect(() => {
    if (chat.focusComposer ?? !chat.compact) input.current?.focus({ preventScroll: true });
    return cancel;
  }, [question.id, chat.focusComposer, chat.compact]);
  const submit = (reply: QuestionReply) => {
    cancel();
    void send({ action: "question", requestID: value.scope.requestID, turnID: value.scope.turnID, reply });
  };
  const page = (next: number) => {
    cancel();
    setExpanded(true);
    setIndex(next);
  };
  const advance = (values = drafts) => {
    if (busy || !answerFor(question, values.get(question.id))) return;
    if (!last) return page(index + 1);
    const answers = value.questions.map(item => answerFor(item, values.get(item.id)));
    if (answers.every((item): item is QuestionAnswer => item !== undefined)) submit({ decision: "answer", answers });
  };
  const update = (next: AnswerDraft) => {
    cancel();
    const values = new Map(drafts).set(question.id, next);
    setDrafts(values);
    return values;
  };
  const choose = (option: number) => {
    if (busy) return;
    const selected = !question.multiSelect ? [option] : draft.selected.includes(option)
      ? draft.selected.filter(item => item !== option) : [...draft.selected, option].sort((a, b) => a - b);
    const values = update({ text: "", selected });
    if (value.responseMode === "message" && !question.multiSelect) {
      timer.current = window.setTimeout(() => advance(values), 200);
    }
  };

  return <ComposerSurface.Shell role="group" className="hvc-chat-question" aria-label={t("Agent question", "エージェントの質問")}
    onKeyDown={event => {
      if (!expanded || event.nativeEvent.isComposing || event.metaKey || event.ctrlKey || event.shiftKey ||
          !/^Digit[1-9]$/.test(event.code)) return;
      const editing = event.target === input.current;
      const panel = (event.target as Element).closest("[data-slot=question-option], [data-pending-user-input-toggle]");
      if (editing ? !event.altKey : !panel || event.altKey) return;
      const option = Number(event.code.slice(-1)) - 1;
      if (!question.options[option]) return;
      event.preventDefault();
      if (!event.repeat) choose(option);
    }}>
    <QuestionPanel actions={chat} question={question} index={index} total={value.questions.length} disabled={busy}
      expanded={expanded} focused={focused} toggle={open => { cancel(); setExpanded(open); }} dismiss={() => submit({ decision: "decline" })}
      selected={draft.selected} choose={choose} />
    <ComposerSurface.Host>
      <div className={composerMainSurfaceClassName("hvc-chat-composer")} data-composer-surface>
        <PromptEditor key={question.id} field={input} caret={caret} project={chat.project} references={[]} plainText
          onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} label={t("Type an answer", "回答を入力")}
          placeholder={question.options.length
            ? t("Type your own answer, or leave blank to use the selected option", "独自の回答を入力するか、空欄のままにして選択したオプションを使用します")
            : t("Type an answer", "回答を入力")}
          value={draft.text} readOnly={busy} onCompositionChange={active => { if (active) cancel(); }}
          onChange={text => update({ text, selected: [] })}
          onKeyDown={event => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey) return;
            if (enterAction(shortcut, draft.text, { modifier: event.metaKey || event.ctrlKey, shift: event.shiftKey, followUp: false })) {
              event.preventDefault();
              if (!event.repeat) advance();
            }
          }} />
        {draft.text.trim().length > 4000 ? <p role="alert" className="px-1 text-xs text-destructive">
          {t("Shorten your answer to 4,000 characters or fewer.", "回答は4,000文字以内にしてください。")}
        </p> : error && <p role="alert" className="px-1 text-xs text-destructive">{error}</p>}
        <div className="hvc-chat-composer-controls">
          <div className="hvc-chat-model-slot">{chat.modelPicker}</div>
          <div className="hvc-chat-composer-actions">
            {chat.permissionPicker}
            {index > 0 && <Button size="sm" variant="outline" disabled={busy} onClick={() => page(index - 1)}>
              {t("Previous", "前へ")}
            </Button>}
            {stop}
            <button type="button" data-slot="question-submit" disabled={busy || !canAdvance} onClick={() => advance()}
              className="inline-flex h-8 sm:h-7 px-3 shrink-0 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-full bg-message-action font-medium text-base text-message-action-foreground shadow-xs shadow-message-action/24 outline-none hover:bg-message-action-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-64 disabled:shadow-none sm:text-sm">
              {last ? t("Submit", "送信") : t("Next", "次へ")}
            </button>
          </div>
        </div>
      </div>
    </ComposerSurface.Host>
  </ComposerSurface.Shell>;
}

function webURL(value: string | undefined) {
  if (!value) return;
  try {
    const url = new URL(value);
    if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password) return url.href;
  } catch {}
}

function SecretCard({ value, scope, invoke, onExternalLink }: {
  value: SecretRequest;
  scope: AgentQuestionRequest["scope"];
  invoke: Invoke;
  onExternalLink?: (url: string) => void;
}) {
  const { busy, error, send } = useResponse(invoke, true);
  const [values, setValues] = useState(() => new Map<string, string>());
  const [visible, setVisible] = useState(() => new Map<string, boolean>());
  const fields = value.fields ?? [{
    name: "", label: value.label, secret: true,
    placeholder: value.placeholder || t("Paste the secret", "シークレットを貼り付け"),
  }];
  const answer = fields.map(({ name }) => values.get(name)?.trim() ?? "");
  const canSave = answer.length > 0 && answer.every(Boolean);
  const url = webURL(value.url);
  const respond = async (reply: QuestionReply) => {
    if (await send({ action: "question", turnID: scope.turnID, requestID: scope.requestID, reply })) {
      setValues(new Map());
      setVisible(new Map());
    }
  };

  return <section role="group" className="hvc-chat-request hvc-chat-secret" aria-label={t("Secret request", "シークレットの要求")}>
    <div className="hvc-chat-request-heading"><LockKeyhole size={15} aria-hidden="true" /><strong>{value.label}</strong></div>
    <p>{value.reason}</p>
    {url && onExternalLink && <a href={url} onClick={(event) => { event.preventDefault(); onExternalLink(url); }}>
      {t("Open setup page", "設定ページを開く")} <ExternalLink size={12} />
    </a>}
    <form onSubmit={(event) => {
      event.preventDefault();
      if (canSave && !busy) void respond({ decision: "save", values: answer });
    }}>
      {fields.map(({ name, label, placeholder, secret = true }) => <label key={name} className="hvc-chat-secret-field">
        <span>{label}</span>
        <span className="hvc-chat-secret-input">
          <Input type={secret && !visible.get(name) ? "password" : "text"} value={values.get(name) ?? ""} maxLength={65_536}
            disabled={busy} placeholder={placeholder} autoComplete="off" spellCheck={false}
            onChange={(event) => setValues(new Map(values).set(name, event.target.value))} />
          {secret && <Button type="button" size="icon-sm" variant="ghost-muted"
            aria-label={visible.get(name) ? t("Hide secret", "シークレットを隠す") : t("Show secret", "シークレットを表示")}
            onClick={() => setVisible(new Map(visible).set(name, !visible.get(name)))}>
            {visible.get(name) ? <EyeOff size={15} /> : <Eye size={15} />}
          </Button>}
        </span>
      </label>)}
      <small><LockKeyhole size={12} />{t(
        "Stored outside the chat in private files accessible to this agent for 24 hours.",
        "チャットの外にある非公開ファイルに保存され、エージェントは24時間アクセスできます。",
      )}</small>
      {error && <p role="alert">{error}</p>}
      <div className="hvc-chat-request-actions">
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void respond({ decision: "decline" })}>{t("Decline", "拒否")}</Button>
        <Button size="sm" type="submit" disabled={busy || !canSave}>{t("Save securely", "安全に保存")}</Button>
      </div>
    </form>
  </section>;
}
