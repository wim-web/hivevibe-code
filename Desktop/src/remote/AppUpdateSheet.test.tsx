// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { AppUpdate } from "../../../Remote/src/shared/protocol";
import { Live, live } from "../../../Remote/src/ui/live";
import { Phone, send } from "../../../Remote/test/AppUpdate";

const current = "2026.12.14-e628552";
const version = "2026.12.17-3155965";
const ready = { current, version, status: "ready" } as const;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  send.mockResolvedValue({ ok: true });
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  send.mockReset();
});

const render = (update?: AppUpdate, online = true) => act(async () => root.render(<Phone online={online} update={update} />));
const button = (text: string) => Array.from(container.querySelectorAll("button")).find(b => b.textContent.includes(text));
const click = async (text: string) => {
  const target = button(text);
  expect(target, container.textContent ?? "").toBeTruthy();
  expect(target!.disabled).toBe(false);
  await act(async () => target!.click());
};

test("the paired phone offers updates only on supported Macs, tracks a download and reopens the same update", async () => {
  await render();
  expect(button("アプリの更新")).toBeUndefined();
  await render({ current, status: "idle" });
  await click("アプリの更新");
  await click("更新を確認");
  expect(send).toHaveBeenCalledWith({ data: { action: "check" } });
  await render({ current, status: "available", version, changes: ["スマホから更新"] });
  expect(container.textContent).toContain("スマホから更新");
  await click("Mac にダウンロード");
  expect(send).toHaveBeenLastCalledWith({ data: { action: "download", version } });
  await render({ current, version, status: "downloading", percent: 53 });
  expect(container.querySelector("progress")?.value).toBe(53);
  await click("設定");
  await render(ready);
  await click("アプリの更新");
  await click("インストールに進む");
  await click("キャンセル");
  expect(send).toHaveBeenCalledTimes(2);
});

test("waiting never restarts automatically and a new turn cancels the confirmation", async () => {
  await render({ ...ready, busy: "agent" });
  await click("アプリの更新");
  await click("作業の完了を待つ");
  await render(ready);
  expect(button("更新してアプリを再起動")).toBeDefined();
  await render({ ...ready, busy: "terminal" });
  expect(button("更新してアプリを再起動")).toBeUndefined();
  await render(ready);
  expect(button("インストールに進む")).toBeDefined();
  expect(send).not.toHaveBeenCalled();
});

test("a dropped install reply only retries the connection and success requires the confirmed running version", async () => {
  vi.useFakeTimers();
  const retry = vi.spyOn(live, "reconnect").mockImplementation(() => {});
  send.mockRejectedValueOnce(new Error("disconnected"));
  await render(ready);
  await click("アプリの更新");
  await click("インストールに進む");
  await click("更新してアプリを再起動");
  expect(send).toHaveBeenCalledWith({ data: { action: "install", version, confirmRestart: true } });
  await render(ready, false);
  expect(container.textContent).toContain("Mac に再接続中");
  await act(async () => vi.advanceTimersByTime(60_000));
  await click("もう一度接続");
  expect(retry).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledOnce();
  await render({ ...ready, status: "restarting" });
  expect(container.textContent).not.toContain("更新が完了");
  await render({ current: version, status: "idle" });
  expect(container.textContent).toContain("更新が完了");
});

test("returning to the previous version never reports a successful install", async () => {
  await render(ready);
  await click("アプリの更新");
  await click("インストールに進む");
  await click("更新してアプリを再起動");
  await render({ ...ready, status: "restarting" }, false);
  await render({ current, status: "idle" });
  expect(container.textContent).not.toContain("更新が完了");
  expect(container.textContent).toContain("更新は適用されませんでした");
  expect(button("更新を確認")).toBeDefined();
});

test("the live stream can be refused during restart and receive the new version without a page reload", () => {
  vi.useFakeTimers();
  const streams: Source[] = [];
  class Source extends EventTarget {
    static CLOSED = 2;
    readyState = 1;
    onerror?: () => void;
    constructor() { super(); streams.push(this); }
    close() { this.readyState = 2; }
    publish(update: AppUpdate) { this.dispatchEvent(new MessageEvent("appUpdate", { data: JSON.stringify(update) })); }
  }
  vi.stubGlobal("EventSource", Source);
  const feed = new Live();
  try {
    feed.connect(null);
    streams[0]!.publish(ready);
    streams[0]!.close();
    streams[0]!.onerror!();
    expect(feed.snapshot().online).toBe(false);
    vi.advanceTimersByTime(5_000);
    streams[1]!.publish({ status: "idle", current: version });
    streams[0]!.publish(ready);
    expect(feed.snapshot()).toMatchObject({ online: true, appUpdate: { current: version } });
  } finally { feed.disconnect(); }
});
