import { useEffect, useState } from "react";
import type { Outcome, RemoteArrangement, RowAction, SnoozeOption, ThreadList, ThreadRow } from "../shared/protocol";
import { attempt, problem } from "./Composer";
import { Icon, type IconName } from "./icons";
import { ThreadQuoteSheet } from "./MessageQuotes";
import { folderOf } from "./projects";
import { Sheet } from "./Sheet";
import type { Text } from "./text";
import { GroupNameForm } from "./ThreadGroups";
import type { RowKind } from "./ThreadRows";

// What the Mac's sidebar offers on a row under the pointer and in its menu, as a sheet: settle, snooze, pin, the
// group it is in and the thread it sits under, and their ways back.

/** What the list asks the Mac to do to a thread from its row. */
export interface RowActions {
  run: (threadID: string, action: RowAction) => Promise<Outcome>;
  /** The Mac's Snooze menu for the thread. */
  snoozes: (threadID: string) => Promise<Outcome>;
  snooze: (threadID: string, preset: string) => Promise<Outcome>;
  /** Changes the folder's groups, or what a thread sits under. */
  arrange: (request: RemoteArrangement) => Promise<Outcome>;
}

/** The step of the sheet: the row's choices, the Snooze menu, the groups to add it to, or a new group's name. */
export type RowMenuStep = "menu" | "snooze" | "groups" | "newGroup";

interface Item {
  icon: IconName;
  label: string;
  /** Left out for Snooze, which opens its presets. */
  action?: RowAction;
}

/** The row's choices, in the order the Mac's row shows its controls: Woke first, then Snooze, Settle and the pin. */
export function rowMenuItems(row: ThreadRow, kind: RowKind, t: Text): Item[] {
  const settle: Item = { icon: "check", label: t("Settle thread", "スレッドを対応済みにする"), action: "settle" };
  if (kind === "settled") return [{ icon: "undo", label: t("Un-settle thread", "スレッドの対応済みを解除"), action: "unsettle" }];
  if (kind === "snoozed") return [{ icon: "alarm", label: t("Wake thread now", "スレッドを今すぐ再開"), action: "wake" }, settle];
  return [
    ...(row.status === "woke" ? [{ icon: "alarm", label: t("Dismiss Woke notification", "再開の通知を閉じる"), action: "dismissWoke" } satisfies Item] : []),
    ...(row.canSnooze ? [{ icon: "clock", label: t("Snooze thread", "スレッドをスヌーズ") } satisfies Item] : []),
    settle,
    row.pinned ? { icon: "pinOff", label: t("Unpin thread", "スレッドのピン留めを解除"), action: "unpin" }
      : { icon: "pin", label: t("Pin thread", "スレッドをピン留め"), action: "pin" },
  ];
}

export function RowMenu({ row, kind, actions, close, t, list, step: first = "menu", presets: fixed }: {
  row: ThreadRow; kind: RowKind; actions: RowActions; close: () => void; t: Text;
  list: ThreadList | null;
  /** Where it opens: the row's Snooze button asks for the Snooze menu. */
  step?: RowMenuStep;
  /** The Snooze menu open on these presets, for a preview or a test. */
  presets?: SnoozeOption[];
}) {
  const [busy, setBusy] = useState(false);
  const [quoting, setQuoting] = useState(false);
  const [failure, setFailure] = useState("");
  const [step, setStep] = useState<RowMenuStep>(fixed ? "snooze" : first);
  /** The Snooze menu: null while the Mac's presets are on their way. */
  const [presets, setPresets] = useState<SnoozeOption[] | null>(fixed ?? null);
  const run = async (work: () => Promise<Outcome>) => {
    setBusy(true);
    setFailure("");
    const outcome = await attempt(work);
    setBusy(false);
    if (outcome.ok) close();
    else setFailure(problem(outcome.error, t));
  };
  const openSnooze = async () => {
    setStep("snooze");
    setFailure("");
    const outcome = await attempt(() => actions.snoozes(row.id));
    if (outcome.ok && outcome.snoozes) return setPresets(outcome.snoozes);
    // Asked for from the row's Snooze button, the sheet has nothing else to fall back to: it stays, saying why.
    if (first !== "snooze") setStep("menu");
    setPresets([]);
    setFailure(problem(outcome.ok ? "server" : outcome.error, t));
  };
  useEffect(() => {
    if (first === "snooze" && !fixed) void openSnooze();
  }, []);
  if (quoting && list) return <ThreadQuoteSheet list={list} row={row} close={close} />;
  const arrange = (request: RemoteArrangement) => void run(() => actions.arrange(request));
  const go = (next: RowMenuStep) => {
    setFailure("");
    setStep(next);
  };
  // A Mac that lists no folders has no groups to add to.
  const groups = list ? folderOf(list, row)?.threadGroups : undefined;
  const { origin } = row;
  const headings: Record<RowMenuStep, string> = { menu: row.title, snooze: t("Snooze thread", "スレッドをスヌーズ"),
    groups: t("Add to group", "グループに追加"), newGroup: t("New group", "新しいグループ") };
  const option = (icon: IconName, label: string, choose: () => void, opens = false) => (
    <button key={label} type="button" className="option" role="menuitem" aria-haspopup={opens ? "dialog" : undefined} disabled={busy} onClick={choose}>
      <Icon name={icon} size={16} /><span className="option-name">{label}</span>{opens ? <Icon name="right" size={14} /> : null}
    </button>
  );
  return (
    <Sheet label={row.title} close={close}>
      <h3 className="sheet-label sheet-heading">{headings[step]}</h3>
      {failure ? <p className="error" role="alert">{failure}</p> : null}
      {step === "newGroup" ? (
        <GroupNameForm submit={t("Create", "作成")} busy={busy} cancel={close} t={t}
          save={(name) => arrange({ op: "createGroup", threadID: row.id, name })} />
      ) : (
        <div className="sheet-list" role="menu">
          {step === "menu" ? (
            <>
              {list ? option("quote", t("Quote this thread", "このスレッドを引用"), () => setQuoting(true), true) : null}
              {rowMenuItems(row, kind, t).map(({ icon, label, action }) =>
                option(icon, label, () => (action ? void run(() => actions.run(row.id, action)) : void openSnooze())))}
              {groups ? option("layers", headings.groups, () => go("groups"), true) : null}
              {groups && row.groupID ? option("x", t("Remove from group", "グループから外す"),
                () => arrange({ op: "moveToGroup", threadID: row.id, groupID: null })) : null}
              {origin ? option("cornerLeftUp", origin.separated ? t("Put back under parent thread", "親スレッドの下に戻す")
                : t("Separate from parent thread", "親スレッドから切り離す"),
                () => arrange({ op: origin.separated ? "attach" : "separate", threadID: row.id })) : null}
            </>
          ) : step === "groups" ? (
            <>
              {option("back", t("Back", "戻る"), () => go("menu"))}
              {groups?.filter(({ id }) => id !== row.groupID).map(({ id, name }) => (
                <button key={id} type="button" className="option" role="menuitem" disabled={busy}
                  onClick={() => arrange({ op: "moveToGroup", threadID: row.id, groupID: id })}>
                  <Icon name="layers" size={16} /><span className="option-name">{name}</span>
                </button>
              ))}
              {option("plus", t("New group…", "新しいグループ…"), () => go("newGroup"))}
            </>
          ) : presets === null ? <p className="notice">{t("Loading…", "読み込み中…")}</p> : presets.map((preset) => (
            <button key={preset.id} type="button" className="option" role="menuitem" disabled={busy}
              onClick={() => void run(() => actions.snooze(row.id, preset.id))}>
              <Icon name="clock" size={16} />
              <span className="option-name">{preset.label}</span>
              <span className="option-detail">{preset.detail}</span>
            </button>
          ))}
        </div>
      )}
    </Sheet>
  );
}
