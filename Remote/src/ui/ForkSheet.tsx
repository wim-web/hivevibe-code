import { useRouter } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useEffect, useRef, useState } from "react";
import { forkThread, forkWorkspace } from "../api";
import type { Message, WorkspaceChoice, WorkspacePicker } from "../shared/protocol";
import { attempt, keyFor, problem } from "./Composer";
import { Icon } from "./icons";
import { Sheet } from "./Sheet";
import { useText } from "./text";
import { WorkspaceChoices } from "./ThreadOptions";

export function ForkSheet({ threadID, title, message, valid, close }: {
  threadID: string; title: string; message: Message; valid: boolean; close: () => void;
}) {
  const t = useText();
  const router = useRouter();
  const fork = useServerFn(forkThread);
  const places = useServerFn(forkWorkspace);
  const heading = t("Fork from this response", "この回答から分岐");
  const [name, setName] = useState(() => title.replace(/\s+/g, " ").slice(0, 190) + t(" fork", " · 分岐"));
  const [picker, setPicker] = useState<WorkspacePicker | null>(null);
  const [chosen, setChosen] = useState<WorkspaceChoice | null>(null);
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  const asked = useRef<ReturnType<typeof keyFor> | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    let current = true;
    void attempt(() => places({ data: { threadID } })).then(outcome => {
      // A fork already asked for keeps its key, so that trying again cannot make a second one.
      if (current && !asked.current && outcome.ok && outcome.workspace) setPicker(outcome.workspace);
    });
    return () => { current = false; };
  }, [threadID, places]);
  // Until the Mac names the places, and where it has one alone, the fork starts where the Mac puts it by default.
  const place = picker && picker.choices.length > 1 ? chosen ?? picker.selected : undefined;
  const placeLabel = t("Workspace", "作業場所");

  const submit = async () => {
    if (!valid || !name.trim() || busy) return;
    setBusy(true);
    setFailure("");
    asked.current = keyFor(asked.current, JSON.stringify([name.trim(), place]));
    const key = asked.current.key;
    const result = await attempt(() => fork({ data: { threadID, messageID: message.id, title: name.trim(), workspace: place, key } }));
    if (!mounted.current) return;
    setBusy(false);
    if (!result.ok || !result.threadID) return setFailure(problem(result.ok ? "server" : result.error, t));
    close();
    void router.navigate({ to: "/t/$threadId", params: { threadId: result.threadID }, replace: true });
  };

  return <Sheet label={heading} close={() => { if (!busy) close(); }} className="thread-sheet">
    <h2>{heading}</h2>
    <div className="thread-sheet-body">
      <p className="fork-excerpt">{message.text.slice(0, 300)}</p>
      <label>{t("New thread name", "新しいスレッド名")}
        <input maxLength={200} value={name} disabled={busy} onChange={event => setName(event.target.value)} />
      </label>
      {picker && place && <>
        <h3 className="sheet-label">{placeLabel}</h3>
        <WorkspaceChoices picker={picker} chosen={place} pick={setChosen} label={placeLabel} className="fork-places" disabled={busy} />
      </>}
      <p className="muted">{picker && !place
        ? t("Keep the conversation through this reply. The original thread stays open and both share the same files.",
          "この回答までの会話を引き継ぎます。元のスレッドは残り、作業ファイルは共有されます。")
        : t("Keep the conversation through this reply. The original thread stays open.",
          "この回答までの会話を引き継ぎます。元のスレッドは残ります。")}
        {place && place !== "local" && t(" Uncommitted changes stay with it.", "未コミットの変更は引き継ぎません。")}</p>
      {(!valid || failure) && <p className="error" role="alert">{valid ? failure
        : t("This response can no longer be forked.", "この回答からは分岐できなくなりました。")}</p>}
    </div>
    <div className="thread-sheet-actions">
      <button type="button" disabled={busy} onClick={close}>{t("Cancel", "キャンセル")}</button>
      <button type="button" className="primary" disabled={!name.trim() || !valid || busy} onClick={() => void submit()}>
        <Icon name="fork" />{busy ? t("Forking…", "分岐中…") : t("Fork and open", "分岐して開く")}
      </button>
    </div>
  </Sheet>;
}
