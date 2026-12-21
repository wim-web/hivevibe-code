import { useState, type FormEvent } from "react";
import type { Outcome, ProjectFolder, RemoteArrangement, ThreadGroup, ThreadRow } from "../shared/protocol";
import { attempt, problem } from "./Composer";
import { Icon } from "./icons";
import { Sheet } from "./Sheet";
import type { Text } from "./text";
import { useLongPress } from "./ThreadRows";

// The groups inside a project's folder, and the threads listed under the one they were started from. The Mac sorts
// them; this device keeps which of them are closed.

/** A thread and those listed one step under it. */
export interface ThreadNode {
  row: ThreadRow;
  children: ThreadRow[];
}

export interface ThreadSection {
  group?: ThreadGroup;
  nodes: ThreadNode[];
}

/** Reads the folder's groups and families back out of its rows, which the Mac lists in that order. */
export function threadSections({ threads, threadGroups }: ProjectFolder): ThreadSection[] {
  const sections: ThreadSection[] = [];
  for (const row of threads) {
    const group = threadGroups?.find(({ id }) => id === row.groupID);
    let section = sections.at(-1);
    if (!section || section.group !== group) sections.push(section = { group, nodes: [] });
    const above = section.nodes.at(-1);
    if (row.under !== undefined && above?.row.id === row.under) above.children.push(row);
    else section.nodes.push({ row, children: [] });
  }
  return sections;
}

/** A group's heading: a tap opens or closes it, and a press held for a moment asks for its menu. */
export function GroupHeading({ group, count, closed, urgent, toggle, menu }: {
  group: ThreadGroup; count: number; closed: boolean; urgent: string | null; toggle: () => void; menu?: (group: ThreadGroup) => void;
}) {
  const press = useLongPress();
  return (
    <button type="button" className="group-head" aria-expanded={!closed}
      onTouchStart={(event) => {
        const finger = event.touches[0];
        press.handled.current = false;
        press.cancel();
        if (menu && finger && event.touches.length === 1) press.begin(finger, () => menu(group));
      }}
      onTouchMove={(event) => {
        const finger = event.touches[0];
        if (finger) press.moved(finger);
      }}
      onTouchEnd={press.cancel} onTouchCancel={press.cancel}
      onContextMenu={(event) => {
        if (!menu) return;
        event.preventDefault();
        press.cancel();
        if (!press.handled.current) menu(group);
      }}
      onClick={() => {
        if (!press.handled.current) toggle();
        press.handled.current = false;
      }}>
      <span className={closed ? "chevron closed" : "chevron"}><Icon name="down" size={12} /></span>
      <Icon name="layers" size={12} />
      <span className="group-name">{group.name}</span>
      {urgent ? <span className={`dot ${urgent}`} /> : null}
      <span className="group-line" />
      <span className="count">{count}</span>
    </button>
  );
}

/** Asks for a group's name: a new one's, or another for one there is. */
export function GroupNameForm({ initial = "", submit, busy, save, cancel, t }: {
  initial?: string; submit: string; busy: boolean; save: (name: string) => void; cancel: () => void; t: Text;
}) {
  const [name, setName] = useState(initial);
  const label = t("Group name", "グループ名");
  const send = (event: FormEvent) => {
    event.preventDefault();
    if (name.trim() && !busy) save(name.trim());
  };
  return (
    <form className="name-form" onSubmit={send}>
      <input aria-label={label} placeholder={label} maxLength={512} value={name} disabled={busy} autoFocus enterKeyHint="done"
        onChange={(event) => setName(event.target.value)} />
      <div className="thread-sheet-actions">
        <button type="button" disabled={busy} onClick={cancel}>{t("Cancel", "キャンセル")}</button>
        <button type="submit" className="primary" disabled={!name.trim() || busy}>{submit}</button>
      </div>
    </form>
  );
}

/** What a group's heading offers when it is pressed: another name, or no group. */
export function GroupMenu({ group, arrange, close, t }: {
  group: ThreadGroup; arrange: (request: RemoteArrangement) => Promise<Outcome>; close: () => void; t: Text;
}) {
  const [renaming, setRenaming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const run = async (request: RemoteArrangement) => {
    setBusy(true);
    setFailure("");
    const outcome = await attempt(() => arrange(request));
    setBusy(false);
    if (outcome.ok) close();
    else setFailure(problem(outcome.error, t));
  };
  const rename = t("Rename group", "グループ名を変更");
  return (
    <Sheet label={group.name} close={close}>
      <h3 className="sheet-label sheet-heading">{renaming ? rename : group.name}</h3>
      {failure ? <p className="error" role="alert">{failure}</p> : null}
      {renaming ? (
        <GroupNameForm initial={group.name} submit={t("Save", "保存")} busy={busy} cancel={close} t={t}
          save={(name) => (name === group.name ? close() : void run({ op: "renameGroup", groupID: group.id, name }))} />
      ) : (
        <div className="sheet-list" role="menu">
          <button type="button" className="option" role="menuitem" disabled={busy} onClick={() => setRenaming(true)}>
            <Icon name="penLine" size={16} /><span className="option-name">{rename}</span>
          </button>
          <button type="button" className="option" role="menuitem" disabled={busy}
            onClick={() => void run({ op: "ungroup", groupID: group.id })}>
            <Icon name="x" size={16} /><span className="option-name">{t("Ungroup (keeps threads)", "グループを解除（スレッドは残る）")}</span>
          </button>
        </div>
      )}
    </Sheet>
  );
}
