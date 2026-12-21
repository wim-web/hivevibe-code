import { useState } from "react";
import { newID } from "../domain";
import type { FileLocation } from "../files/contract";
import type { GithubLocation } from "../github/contract";
import { t } from "../i18n";

export type Panel =
  | { kind: "attachment"; threadID: string; sideChatID?: string; messageID: string; attachmentID: string; name: string }
  | { kind: "files"; location?: FileLocation; sourceThreadID?: string }
  | { kind: "changes" | "browser" }
  | { kind: "terminal"; surface: string }
  | { kind: "github"; location?: GithubLocation; sourceThreadID?: string }
  | { kind: "side"; id: string }
  | { kind: "thread"; id: string };

function key(panel: Panel) {
  if (panel.kind === "side" || panel.kind === "thread") return panel.kind + ":" + panel.id;
  if (panel.kind === "attachment") return ["attachment", panel.threadID, panel.sideChatID, panel.messageID, panel.attachmentID].join(":");
  if (panel.kind === "terminal") return "terminal:" + panel.surface;
  const kind = panel.kind === "github"
    ? panel.location ? "github:" + panel.location.ref.url : "linked-items"
    : panel.kind;
  return "sourceThreadID" in panel && panel.sourceThreadID ? kind + ":" + panel.sourceThreadID : kind;
}

export function panelTitle(panel: Panel) {
  switch (panel.kind) {
    case "attachment": return panel.name;
    case "files": return t("Files", "ファイル");
    case "changes": return t("Changes", "差分");
    case "browser": return t("Browser", "ブラウザー");
    case "terminal": return t("Terminal", "ターミナル");
    case "side": return t("Side chat", "サイドチャット");
    case "thread": return t("Thread", "スレッド");
    case "github": return panel.location ? "#" + panel.location.ref.number : t("Linked items", "リンクされた項目");
  }
}

interface Tabs { items: Panel[]; active?: Panel; open: boolean; maximized?: boolean }

export function usePanels(threadID: string | undefined) {
  const [tabs, setTabs] = useState<Record<string, Tabs>>({});
  const current = threadID && tabs[threadID] || { items: [], open: false };
  function change(edit: (group: Tabs) => Tabs, id = threadID) {
    if (!id) return;
    setTabs(groups => ({ ...groups, [id]: edit(groups[id] ?? { items: [], open: false }) }));
  }
  function showFor(id: string | undefined, panel: Panel) {
    change(group => {
      const items = [...group.items];
      const index = items.findIndex(item => key(item) === key(panel));
      if (index < 0) items.push(panel);
      else items[index] = panel;
      return { ...group, items, active: panel, open: true };
    }, id);
  }
  function show(panel: Panel) { showFor(threadID, panel); }
  function hide() { change(group => ({ ...group, open: false })); }
  function close(panel: Panel) {
    change(group => {
      const index = group.items.findIndex(item => key(item) === key(panel));
      const items = group.items.filter(item => key(item) !== key(panel));
      const active = group.active && key(group.active) !== key(panel) ? group.active : items[Math.min(index, items.length - 1)];
      return { ...group, items, active };
    });
  }
  function terminalFor(id: string) {
    const group = tabs[id];
    if (group?.active?.kind === "terminal") return group.active;
    return group?.items.find(item => item.kind === "terminal");
  }
  return {
    ...current, show, showFor, hide, close, key, terminalFor,
    visible: current.open ? current.active : undefined,
    toggleMaximized: () => change(group => ({ ...group, maximized: !group.maximized })),
    toggle: () => change(group => ({ ...group, open: !group.open })),
    openFor: (id: string) => change(group => ({ ...group, open: true }), id),
    terminal: () => ({ kind: "terminal", surface: newID() } as const),
  };
}
export type Panels = ReturnType<typeof usePanels>;
