// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BrowserPanel } from "./BrowserPanel";
import { BrowserSettings } from "./BrowserSettings";
import { ThreadServers } from "./ThreadServers";
import type { BrowserEvent, BrowserInvoke, BrowserState, BrowserTab } from "./contract";

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function render(node: ReactNode) {
  await act(async () => root.render(node));
}

async function click(button: HTMLElement) {
  await act(async () => button.click());
}

function button(label: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(`button[aria-label="${label}"]`);
  if (!found) throw new Error(`Missing button ${label}`);
  return found;
}

function browserTab(overrides: Partial<BrowserTab> = {}): BrowserTab {
  return {
    id: "tab", address: "", title: "", profile: "standard", surface: "panel", loading: false,
    zoom: 100, canGoBack: false, canGoForward: false, ...overrides,
  };
}

it("shows each preview once in the panel tab strip and delegates tab selection and closing", async () => {
  const strip = document.createElement("div");
  const state: BrowserState = { threadID: "thread", revision: 1, selectedTabID: "first",
    tabs: [browserTab({ id: "first", title: "Docs" }), browserTab({ id: "other", title: "Settings", profile: "alternate" })] };
  const invoke = vi.fn<BrowserInvoke>(async () => ({ type: "state", state }));
  const onOpen = vi.fn();
  await render(<BrowserPanel threadID="thread" invoke={invoke} subscribe={() => () => {}}
    onClose={vi.fn()} onOpen={onOpen} tabContainer={strip} />);
  expect(host.querySelector('[role="tab"]')).toBeNull();
  expect(strip.querySelectorAll('[role="tab"]')).toHaveLength(2);
  expect(strip.querySelector('[aria-selected="true"]')?.textContent).toContain("Docs");
  await click(strip.querySelector<HTMLElement>('[aria-selected="false"]')!);
  expect(invoke).toHaveBeenCalledWith({ type: "selectTab", threadID: "thread", tabID: "other" });
  expect(onOpen).toHaveBeenCalledOnce();
  await click(strip.querySelector<HTMLElement>('[aria-label="Close Docs"]')!);
  expect(invoke).toHaveBeenCalledWith({ type: "closeTab", threadID: "thread", tabID: "first" });
});

it("runs browser controls and sends the page slot geometry separately from chrome", async () => {
  const listeners = new Set<(event: BrowserEvent) => void>();
  const subscribe = (callback: (event: BrowserEvent) => void) => {
    listeners.add(callback);
    return () => { listeners.delete(callback); };
  };
  const sendState = (state: BrowserState) => {
    for (const callback of listeners) callback({ type: "state", state });
  };
  let state: BrowserState = { revision: 1, threadID: "thread", selectedTabID: "tab", tabs: [browserTab()] };
  const invoke = vi.fn<BrowserInvoke>(async request => {
    if (request.type === "bounds") return { type: "ok" };
    if (request.type === "navigate" || request.type === "action") {
      let tabs = state.tabs;
      if (request.type === "navigate") tabs = [browserTab({ address: request.address })];
      if (request.type === "action" && request.action === "mini") {
        tabs = tabs.map(tab => tab.id === request.tabID ? { ...tab, surface: "mini", address: "http://localhost:3000/" } : tab);
      }
      state = {
        ...state, revision: state.revision + 1, tabs,
        selectedTabID: state.selectedTabID,
      };
      sendState(state);
    }
    return { type: "state", state };
  });
  const onClose = vi.fn();
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return this.className === "browser-viewport" ? new DOMRect(13, 72, 300, 400) : new DOMRect();
  });

  await render(<BrowserPanel threadID="thread" invoke={invoke} subscribe={subscribe} onClose={onClose} />);
  expect(host.textContent).toContain("No preview yet");
  expect(invoke).toHaveBeenCalledWith({ type: "ensureTab", threadID: "thread" });
  expect(invoke).toHaveBeenCalledWith({
    type: "bounds", threadID: "thread", tabID: "tab", surface: "panel", bounds: { x: 13, y: 72, width: 300, height: 400 },
  });

  const address = host.querySelector<HTMLInputElement>('input[aria-label="Search or enter URL"]')!;
  expect(document.activeElement).toBe(address);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(address, "localhost:3000");
    address.dispatchEvent(new Event("input", { bubbles: true }));
    address.form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(invoke).toHaveBeenCalledWith({ type: "navigate", threadID: "thread", tabID: "tab", address: "localhost:3000" });
  await click(button("Open Mini Player"));
  expect(onClose).toHaveBeenCalledOnce();
  expect(document.querySelector(".browser-mini")).toBeTruthy();
  expect(invoke).toHaveBeenCalledWith({ type: "bounds", threadID: "thread", tabID: "tab", surface: "panel", bounds: null });

  await act(async () => sendState({
    threadID: "thread", revision: 30, selectedTabID: "second",
    tabs: [browserTab({ surface: "mini" }), browserTab({ id: "second", profile: "alternate" })],
  }));
  expect(host.querySelector(".browser-alt-profile")?.textContent).toBe("Alternate");

  await render(<BrowserPanel threadID="thread" invoke={invoke} subscribe={subscribe} onClose={onClose} visible suspended />);
  expect(invoke).toHaveBeenCalledWith({ type: "bounds", threadID: "thread", tabID: "tab", surface: "mini", bounds: null });
  expect((document.querySelector(".browser-mini") as HTMLElement).style.display).toBe("none");
});

it("opens preview actions in a keyboard-dismissible menu and returns focus to its trigger", async () => {
  const subscribe = () => () => {};
  const invoke = vi.fn<BrowserInvoke>(async request => request.type === "bounds"
    ? { type: "ok" }
    : { type: "state", state: { revision: 1, threadID: "thread", selectedTabID: "tab", tabs: [browserTab()] } });
  await render(<BrowserPanel threadID="thread" invoke={invoke} subscribe={subscribe} onClose={vi.fn()} />);
  const trigger = button("Preview menu");
  await click(trigger);

  const popup = document.querySelector('[role="menu"]');
  expect(popup).not.toBeNull();
  expect(popup?.textContent).toContain("Find on page");
  expect(popup?.textContent).toContain("Clear cookies");
  expect([...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    .find(item => item.textContent?.includes("Hard reload"))?.getAttribute("data-disabled")).not.toBeNull();

  const focused = document.activeElement;
  await act(async () => focused?.dispatchEvent(new KeyboardEvent("keydown", {
    key: "Escape", bubbles: true, cancelable: true,
  })));
  expect(document.querySelector('[role="menu"]')).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

it("opens servers in the appropriate browser, pages the panel, and stops a selected row", async () => {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  let rows = Array.from({ length: 5 }, (_, index) => ({
    id: `${index + 100}:${index + 3000}`, threadID: "thread", pid: index + 100,
    port: index + 3000, owner: "terminal" as const, processName: "vite",
  }));
  const onOpen = vi.fn();
  const invoke = vi.fn<BrowserInvoke>(async request => {
    if (request.type === "servers") return { type: "servers", servers: rows };
    if (request.type === "stopServer") rows = rows.filter(row => row.id !== request.serverID);
    if (request.type === "openServer") return { type: "state", state: { threadID: "thread", revision: 1, tabs: [] } };
    return { type: "ok" };
  });
  await render(<ThreadServers threadID="thread" invoke={invoke} onOpen={onOpen} />);
  expect(host.querySelectorAll(".browser-server-row")).toHaveLength(4);
  await click(host.querySelector<HTMLElement>(".browser-server-more")!);
  expect(host.querySelectorAll(".browser-server-row")).toHaveLength(5);

  const first = host.querySelector<HTMLButtonElement>(".browser-server-open")!;
  await act(async () => first.dispatchEvent(new MouseEvent("auxclick", { button: 1, bubbles: true })));
  expect(invoke).toHaveBeenCalledWith({ type: "openServer", threadID: "thread", serverID: "100:3000", external: true });
  expect(onOpen).not.toHaveBeenCalled();
  await click(first);
  expect(invoke).toHaveBeenCalledWith({ type: "openServer", threadID: "thread", serverID: "100:3000", external: false });
  expect(onOpen).toHaveBeenCalledOnce();
  await click(button("Stop localhost:3000"));
  expect(invoke).toHaveBeenCalledWith({ type: "stopServer", threadID: "thread", serverID: "100:3000" });
  expect(host.textContent).not.toContain("localhost:3000");
});

it("loads device search preferences and resets unfinished custom settings", async () => {
  const invoke = vi.fn<BrowserInvoke>(async request => {
    if (request.type === "searchSettings") return {
      type: "searchSettings", settings: { engine: "Custom", customURL: "https://example.test/?q=" },
    };
    if (request.type === "setSearchSettings") return { type: "searchSettings", settings: request.settings };
    return { type: "ok" };
  });
  await render(<BrowserSettings invoke={invoke} />);
  expect(host.querySelector<HTMLInputElement>("#browser-custom-url")?.value).toBe("https://example.test/?q=");
  expect(host.querySelector('[role="status"]')?.textContent).toContain("DuckDuckGo");
  await click(button("Reset search engine to default"));
  expect(invoke).toHaveBeenCalledWith({ type: "setSearchSettings", settings: { engine: "DuckDuckGo", customURL: "" } });
  expect(host.querySelector("#browser-custom-url")).toBeNull();
});
