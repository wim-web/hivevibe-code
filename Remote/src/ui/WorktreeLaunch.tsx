import { useLayoutEffect, useRef, useState } from "react";
import { worktreeLabel, type WorktreeProgress } from "../../../Desktop/src/chat/worktreeLaunch";
import { Icon, StatusIcon } from "./icons";
import type { Text } from "./text";

export function WorktreeLaunch({ progress, t }: { progress: WorktreeProgress; t: Text }) {
  const { message, branch, failure } = progress;
  return <>
    {message ? (
      <div className="sent row-gap-wide">
        {message.attachments?.map((name, index) => <span key={index} className="attachment">{name}</span>)}
        {message.text ? <UserBubble text={message.text} t={t} /> : null}
      </div>
    ) : null}
    <div className="working-row worktree-row" role="status" data-failed={failure ? "" : undefined}>
      <StatusIcon status={failure ? "failed" : "preparing"} size={14} />
      <span>{worktreeLabel(progress, t)}</span>
      {branch ? <span className="worktree-branch"><Icon name="branch" size={12} /><span>{branch}</span></span> : null}
    </div>
    {failure ? <p className="error" role="alert">{failure}</p> : null}
  </>;
}

/** A long message shows its start, with a way to read all of it, as on the Mac. */
export function UserBubble({ text, t }: { text: string; t: Text }) {
  const bubble = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    if (bubble.current) setLong(bubble.current.scrollHeight > 352);
  }, [text]);
  return (
    <>
      <div ref={bubble} className={long && !open ? "bubble folded" : "bubble"}>{text}</div>
      {long ? (
        <button type="button" className="link" onClick={() => setOpen(!open)}>
          {open ? t("Show less", "表示を減らす") : t("Show full message", "メッセージ全体を表示")}
        </button>
      ) : null}
    </>
  );
}
