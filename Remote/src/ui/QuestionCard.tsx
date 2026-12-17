import { useServerFn } from "@tanstack/react-start";
import { useState } from "react";
import { answerQuestion } from "../api";
import type { RemoteQuestion, RemoteQuestionReply } from "../shared/protocol";
import { attempt, problem } from "./Composer";
import { Icon } from "./icons";
import { Markdown } from "./Markdown";
import { Sheet } from "./Sheet";
import { useText } from "./text";

type Reply = RemoteQuestionReply["reply"];
type Answer = Extract<Reply, { decision: "answer" }>["answers"][number];

export function QuestionCard({ threadID, request }: { threadID: string; request: RemoteQuestion }) {
  const t = useText();
  const send = useServerFn(answerQuestion);
  const { requestID, questions } = request;
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [drafts, setDrafts] = useState<Answer[]>(() =>
    questions.map(({ id }) => ({ questionID: id, kind: "text", text: "" })));
  const answers = drafts.map(draft => draft.kind === "text" ? { ...draft, text: draft.text.trim() } : draft);
  const answered = answers.filter(answer => answer.kind === "text" ? answer.text : answer.selected.length).length;
  const complete = answered === questions.length;
  const update = (index: number, answer: Answer) => setDrafts(current => current.map((item, i) => i === index ? answer : item));
  const close = () => { if (!busy) setOpen(false); };
  const submit = async (reply: Reply) => {
    if (busy) return;
    setBusy(true);
    setFailure("");
    const outcome = await attempt(() => send({ data: { threadID, requestID, reply } }));
    setBusy(false);
    if (outcome.ok) setOpen(false);
    else setFailure(problem(outcome.error, t));
  };

  const title = t("The agent is asking you", "エージェントからの質問");
  return <>
    <section className="card question-card">
      <div>
        <h2>{title}{questions.length > 1 && <span className="muted">({questions.length})</span>}</h2>
        <p>{questions[0]?.prompt}</p>
      </div>
      <button type="button" className="primary" onClick={() => setOpen(true)}>{t("Answer", "回答する")}</button>
    </section>
    {open && <Sheet label={title} close={close} className="thread-sheet">
      <div className="question-head">
        <h2>{title}{questions.length > 1 && <span className="muted"> {answered}/{questions.length}</span>}</h2>
        <button type="button" className="icon-button" aria-label={t("Close", "閉じる")} disabled={busy} onClick={close}>
          <Icon name="x" size={19} />
        </button>
      </div>
      <div className="thread-sheet-body">
        {questions.map(({ id, header, prompt, options, multiSelect }, index) => {
          const draft = drafts[index]!;
          const selected = draft.kind === "options" ? draft.selected : [];
          const choose = (option: number) => {
            const next = !multiSelect ? [option] : selected.includes(option)
              ? selected.filter(i => i !== option) : [...selected, option].sort((a, b) => a - b);
            update(index, { questionID: id, kind: "options", selected: next });
          };
          return <fieldset className="question" key={id} disabled={busy}>
            <legend>{questions.length > 1 && `${index + 1}/${questions.length} · `}{header || t("Question", "質問")}</legend>
            <Markdown text={prompt} />
            {options.map(({ label, description }, i) => (
              <label key={i} className="question-option">
                <input type={multiSelect ? "checkbox" : "radio"} name={`question-${index}`} checked={selected.includes(i)}
                  onChange={() => choose(i)} />
                <span>{label}{description && description !== label && <small>{description}</small>}</span>
              </label>
            ))}
            <label className="question-text">
              {options.length ? t("Or type your own answer", "または回答を入力") : t("Your answer", "回答")}
              <textarea rows={2} maxLength={4000} value={draft.kind === "text" ? draft.text : ""}
                onChange={event => update(index, { questionID: id, kind: "text", text: event.target.value })} />
            </label>
          </fieldset>;
        })}
      </div>
      {failure && <p className="error" role="alert">{failure}</p>}
      <div className="thread-sheet-actions">
        <button type="button" disabled={busy} onClick={() => void submit({ decision: "decline" })}>{t("Decline", "回答しない")}</button>
        <button type="button" className="primary" disabled={busy || !complete} onClick={() => void submit({ decision: "answer", answers })}>
          {t("Send answers", "回答を送信")}
        </button>
      </div>
    </Sheet>}
  </>;
}
