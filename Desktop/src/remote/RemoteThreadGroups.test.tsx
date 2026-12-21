// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { arrange, Phone } from "../../../Remote/test/ThreadGroups";
import type { Conversation, Snapshot } from "../domain";
import { buildThreadList } from "./RemoteThreadFeed";
import { serverEvent } from "./serverEvents";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [group, empty] = [id(90), id(91)];
let container: HTMLDivElement;
let root: Root;
let workspace: Snapshot["workspace"];

const thread = (n: number, title: string, fields: Partial<Conversation> = {}): Conversation =>
  ({ id: id(n), title, archived: false, lastActiveAt: 100 - n, ...fields });
const forkOf = (n: number) => ({ forkOrigin: { threadID: id(n) } }) as Partial<Conversation>;
const list = (layout = { grouped: true, multiline: true }) => buildThreadList({ revision: 1, workspace, threads: {
  [id(3)]: { phase: "running", messages: [] },
} } as Snapshot, 0, { ...layout, machine: { kind: "laptop", label: "MacBook Pro" } });
const render = (shown = list()) => act(async () => root.render(<Phone list={shown} />));

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  arrange.mockResolvedValue({ ok: true });
  workspace = {
    model: { provider: "codex", model: "fixture" },
    threadGroups: [{ id: group, name: "スマホ対応", folder: id(80) }, { id: empty, name: "済んだグループ", folder: id(80) }],
    projects: [{ id: id(80), title: "Fixture", path: "/fixture", conversations: [
      thread(1, "一番新しい"),
      thread(2, "孫", { ...forkOf(3), threadGroupID: group }),
      thread(3, "子", { quotedFrom: id(4), threadGroupID: group }),
      thread(4, "親", { threadGroupID: group }),
      thread(5, "親が済んだ", forkOf(6)),
      thread(6, "済んだ親", { shelf: "settled", threadGroupID: empty }),
      thread(7, "切り離した", { ...forkOf(4), separateFromParent: true }),
    ] }],
  } as Snapshot["workspace"];
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  arrange.mockReset();
});

const titles = () => Array.from(container.querySelectorAll(".folder .row-title"), item => item.textContent);
const row = (title: string) => Array.from(container.querySelectorAll<HTMLElement>(".row"))
  .find(item => item.querySelector(".row-title")?.textContent === title)!;
const heading = () => container.querySelector<HTMLButtonElement>("button.group-head")!;
const options = () => Array.from(container.querySelectorAll(".sheet .option-name"), item => item.textContent);
const press = (target: HTMLElement) => act(async () => target.click());
const choose = (label: string) => press(Array.from(container.querySelectorAll<HTMLButtonElement>(".sheet button"))
  .find(item => item.textContent === label)!);
const hold = (target: HTMLElement) => act(async () =>
  target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
async function type(text: string) {
  const input = container.querySelector<HTMLInputElement>(".name-form input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

test("the phone lists a folder as the Mac does: groups first, and threads under the one they were started from", async () => {
  await render();
  expect(titles()).toEqual(["親", "孫", "子", "一番新しい", "親が済んだ", "切り離した"]);
  expect(Array.from(container.querySelectorAll(".nested .row-title"), item => item.textContent)).toEqual(["孫", "子"]);
  expect(heading().textContent).toBe("スマホ対応3");
  expect(container.querySelector(".group-head.plain")?.textContent).toBe("グループなし");
  expect(row("子").querySelector(".origin-mark")?.getAttribute("aria-label")).toBe("引用から作成");
  expect(row("子").querySelector(".row-details")?.textContent).toBe("MacBook Pro");
  // A parent that is not right above is named where the machine would be.
  expect(row("親が済んだ").querySelector(".row-details")?.textContent).toBe("済んだ親（対応済み）");
  expect(row("切り離した").querySelector(".origin-mark")).toBeNull();
  expect(row("切り離した").querySelector(".row-details")?.textContent).toBe("MacBook Pro");

  await render(list({ grouped: true, multiline: false }));
  expect(row("親が済んだ").querySelector(".origin-mark")?.getAttribute("aria-label")).toBe("フォーク：済んだ親（対応済み）");
});

test("the Mac takes only a well-formed change to a folder's groups from the phone's server", () => {
  const event = { type: "arrange", id: id(70), device: id(71), request: { op: "moveToGroup", threadID: id(1), groupID: group } };
  expect(serverEvent(JSON.stringify(event))).toEqual(event);
  for (const request of [{ op: "moveToGroup", threadID: id(1) }, { op: "createGroup", threadID: id(1), name: "" },
    { op: "ungroup", groupID: group, threadID: id(1) }, { op: "delete", threadID: id(1) }]) {
    expect(serverEvent(JSON.stringify({ ...event, request }))).toBeUndefined();
  }
});

test("a folder without groups has no headings, and a Mac that lists no folders offers no groups", async () => {
  workspace.threadGroups = undefined;
  await render();
  expect(container.querySelector(".group-head")).toBeNull();
  await hold(row("子"));
  expect(options()).toContain("グループに追加");
  expect(options()).not.toContain("グループから外す");
  await choose("親スレッドから切り離す");
  expect(arrange).toHaveBeenLastCalledWith({ op: "separate", threadID: id(3) });

  await render(list({ grouped: false, multiline: true }));
  await hold(Array.from(container.querySelectorAll<HTMLElement>(".card-row")).find(item => item.textContent.includes("一番新しい"))!);
  expect(options()).not.toContain("グループに追加");
});

test("arrows close a family and a group on this phone, and leave the count and what runs in view", async () => {
  await render();
  const toggle = container.querySelector<HTMLButtonElement>(".row-toggle")!;
  expect(toggle.getAttribute("aria-label")).toBe("「親」の子スレッドを閉じる");
  await press(toggle);
  expect(titles()).toEqual(["親", "一番新しい", "親が済んだ", "切り離した"]);
  expect(row("親").querySelector(".family-count")?.textContent).toBe("2");
  expect(row("親").querySelector(".family-count .dot.info")).toBeTruthy();
  await press(heading());
  expect(titles()).toEqual(["一番新しい", "親が済んだ", "切り離した"]);
  expect(heading().getAttribute("aria-expanded")).toBe("false");
  expect(heading().querySelector(".dot.info")).toBeTruthy();
  expect(arrange).not.toHaveBeenCalled();

  // Kept on the phone for its next visit.
  await act(async () => root.unmount());
  root = createRoot(container);
  await render();
  expect(titles()).toEqual(["一番新しい", "親が済んだ", "切り離した"]);
  await press(heading());
  await press(container.querySelector<HTMLButtonElement>(".row-toggle")!);
  expect(titles()).toHaveLength(6);
});

test("a row's menu adds it to a group, makes a new one, takes it out and puts it back under its parent", async () => {
  await render();
  await hold(row("一番新しい"));
  expect(options().slice(-1)).toEqual(["グループに追加"]);
  await choose("グループに追加");
  // A group whose threads are all settled has no heading, so it is not offered.
  expect(options()).toEqual(["戻る", "スマホ対応", "新しいグループ…"]);
  await choose("戻る");
  await choose("グループに追加");
  await choose("スマホ対応");
  expect(arrange).toHaveBeenLastCalledWith({ op: "moveToGroup", threadID: id(1), groupID: group });
  expect(container.querySelector(".sheet")).toBeNull();

  await hold(row("親"));
  expect(options().slice(-2)).toEqual(["グループに追加", "グループから外す"]);
  await choose("グループに追加");
  expect(options()).toEqual(["戻る", "新しいグループ…"]);
  await choose("新しいグループ…");
  expect(Array.from(container.querySelectorAll<HTMLButtonElement>(".name-form button"), item => item.disabled)).toEqual([false, true]);
  await type("  通知  ");
  arrange.mockResolvedValueOnce({ ok: false, error: "timeout" });
  await choose("作成");
  expect(arrange).toHaveBeenLastCalledWith({ op: "createGroup", threadID: id(4), name: "通知" });
  // The name stays to try again.
  expect(container.querySelector('.sheet [role="alert"]')?.textContent).toContain("応答がありません");
  await choose("作成");
  expect(container.querySelector(".sheet")).toBeNull();

  await hold(row("子"));
  expect(options().slice(-2)).toEqual(["グループから外す", "親スレッドから切り離す"]);
  await choose("グループから外す");
  expect(arrange).toHaveBeenLastCalledWith({ op: "moveToGroup", threadID: id(3), groupID: null });
  await hold(row("切り離した"));
  await choose("親スレッドの下に戻す");
  expect(arrange).toHaveBeenLastCalledWith({ op: "attach", threadID: id(7) });
});

test("holding a group's heading renames or removes it without closing the group", async () => {
  vi.useFakeTimers();
  await render();
  const touch = (name: string, y = 10) => act(async () => heading().dispatchEvent(Object.assign(
    new Event(name, { bubbles: true, cancelable: true }), { touches: name === "touchend" ? [] : [{ clientX: 10, clientY: y }] })));
  // A finger that scrolls past the heading opens nothing.
  await touch("touchstart");
  await touch("touchmove", 40);
  await act(async () => vi.advanceTimersByTime(600));
  expect(container.querySelector(".sheet")).toBeNull();
  await touch("touchend");

  await touch("touchstart");
  await act(async () => vi.advanceTimersByTime(500));
  await touch("touchend");
  await press(heading());
  expect(heading().getAttribute("aria-expanded")).toBe("true");
  expect(options()).toEqual(["グループ名を変更", "グループを解除（スレッドは残る）"]);
  await choose("グループ名を変更");
  await type("通知");
  await choose("保存");
  expect(arrange).toHaveBeenLastCalledWith({ op: "renameGroup", groupID: group, name: "通知" });
  await hold(heading());
  await choose("グループを解除（スレッドは残る）");
  expect(arrange).toHaveBeenLastCalledWith({ op: "ungroup", groupID: group });
});
