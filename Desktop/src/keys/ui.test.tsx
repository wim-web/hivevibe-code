// @vitest-environment jsdom
import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MessageHit } from "../commands";
import { workspaceSchema, type Snapshot } from "../domain";
import type { FileInvoker } from "../files/contract";
import { CommandPalette } from "./CommandPalette";
import { KeySettings } from "./KeySettings";
import type { KeyCommand, KeyInvoke } from "./contract";
import { compiledDefaults } from "./config";
import { dispatchKeybinding } from "./useKeybindings";

const alpha = "00000000-0000-0000-0000-000000000001";
const beta = "00000000-0000-0000-0000-000000000002";
const main = "00000000-0000-0000-0000-000000000003";
const target = "00000000-0000-0000-0000-000000000004";
const snapshot: Snapshot = {
  revision: 0, threads: {},
  workspace: workspaceSchema.parse({
    selectedProject: alpha, model: {},
    projects: [
      { id: alpha, title: "Alpha", path: "/example/alpha", selectedConversation: main,
        conversations: [{ id: main, title: "Main thread", archived: false }] },
      { id: beta, title: "Crème", path: "/example/creme",
        conversations: [{ id: target, title: "Background work", archived: false }] },
    ],
  }),
};

let view: HTMLDivElement;
let root: Root;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  view = document.createElement("div");
  document.body.append(view);
  root = createRoot(view);
});
afterEach(async () => {
  await act(async () => root.unmount());
  view.remove();
  vi.useRealTimers();
});

const render = async (node: ReactNode) => act(async () => root.render(node));
const click = async (node: HTMLElement) => act(async () => node.click());
async function typeText(input: HTMLInputElement, text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function press(node: EventTarget, key: string, options: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
  await act(async () => { node.dispatchEvent(event); });
  return event;
}
const input = () => document.querySelector<HTMLInputElement>('[role="combobox"]')!;
const choice = (name: string) => [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(row => row.querySelector('[dir="auto"]')?.textContent === name)!;
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find(row =>
  row.getAttribute("aria-label") === label || row.textContent?.trim() === label,
)!;

it("finds projects, threads and settings across search modes with keyboard navigation", async () => {
  const onAction = vi.fn();
  const close = vi.fn();
  await render(<CommandPalette mode="default" snapshot={snapshot} close={close} onAction={onAction}
    context={{ settings: [{ page: "appearance", title: "Chat width", anchor: "appearance-chat-width" }] }} />);
  expect(document.activeElement).toBe(input());
  await typeText(input(), "creme");
  expect(choice("Crème")).toBeDefined();
  expect(choice("Background work")).toBeDefined();
  await typeText(input(), "chat width");
  await press(input(), "Enter", { isComposing: true });
  expect(onAction).not.toHaveBeenCalled();
  await press(input(), "Enter");
  expect(onAction).toHaveBeenCalledWith({ kind: "settings", page: "appearance", anchor: "appearance-chat-width" });
  expect(close).toHaveBeenCalledTimes(1);
  await typeText(input(), ">creme");
  expect(document.querySelector('[role="option"]')).toBeNull();
});

it("returns from a directly opened New thread chooser to Add project by button or Backspace", async () => {
  const onAction = vi.fn();
  const close = vi.fn();
  await render(<CommandPalette mode="projects" snapshot={snapshot} close={close} onAction={onAction} />);
  expect(document.querySelector('[data-slot="command-back"]')?.closest('[aria-hidden="true"]')).toBeNull();
  expect(document.body.textContent).toContain("Backspace");
  await click(button("Back"));
  expect(document.activeElement).toBe(input());
  expect(choice("Add project")).toBeDefined();
  await click(choice("New thread in…"));
  await press(input(), "Backspace");
  expect(close).not.toHaveBeenCalled();
  await click(choice("Add project"));
  expect(onAction).toHaveBeenCalledWith({ kind: "addProject" });
  expect(close).toHaveBeenCalledOnce();
});

it("marks the current project in place and numbers shortcuts in the saved order", async () => {
  const ordered = structuredClone(snapshot);
  ordered.workspace.projectOrder = [beta, alpha];
  await render(<CommandPalette mode="projects" snapshot={ordered} close={vi.fn()} onAction={vi.fn()} />);
  const options = [...document.querySelectorAll('[role="option"]')];
  expect(options.slice(0, 2)).toEqual([choice("Crème"), choice("Alpha")]);
  expect(choice("Alpha").querySelector('[aria-label="Current"]')).not.toBeNull();
  expect(choice("Alpha").textContent).toContain("⌘2");
  await typeText(input(), "a");
  expect([...document.querySelectorAll('[role="option"]')].slice(0, 2)).toEqual([choice("Crème"), choice("Alpha")]);
});

it("keeps project shortcuts stable while filtering or pinning", async () => {
  const onAction = vi.fn();
  const state = { rules: [{ key: "mod+8", command: "thread.jump.2" as const }] };
  await render(<CommandPalette mode="projects" snapshot={snapshot} close={vi.fn()} onAction={onAction} state={state} />);
  await typeText(input(), "creme");
  expect(choice("Crème").textContent).toContain("⌘8");
  await press(input(), "p", { metaKey: true, shiftKey: true });
  expect(onAction).toHaveBeenCalledWith({ kind: "pinProject", projectID: beta, pinned: true });
  expect(input().value).toBe("creme");
  await press(input(), "2", { metaKey: true });
  expect(onAction).toHaveBeenCalledTimes(1);
  await press(input(), "8", { metaKey: true });
  expect(onAction).toHaveBeenLastCalledWith({ kind: "newThread", projectID: beta });
});

it("searches checkout contents and opens a match at its line", async () => {
  vi.useFakeTimers();
  const fileInvoke = vi.fn<FileInvoker>(async () => ({
    kind: "search", entries: [{ path: "lib/colors.ts", name: "colors.ts", kind: "file", line: 9, snippet: "return blue" }],
    invalidRegex: false, limited: false,
  }));
  const onAction = vi.fn();
  await render(<CommandPalette mode="default" snapshot={snapshot} close={vi.fn()} onAction={onAction} fileInvoke={fileInvoke} />);
  await typeText(input(), "search project contents");
  await press(input(), "Enter");
  await typeText(input(), "blue");
  await click(button("Match case"));
  await act(async () => vi.advanceTimersByTimeAsync(150));
  expect(fileInvoke).toHaveBeenCalledWith({
    action: "search", mode: "content", threadID: main, query: "blue", caseSensitive: true, wholeWord: false, regex: false,
  });
  expect(document.querySelector('[role="option"][aria-label="lib/colors.ts:9"]')?.textContent).toContain("return blue");
  await press(input(), "Enter");
  expect(onAction).toHaveBeenCalledWith({ kind: "file", threadID: main, path: "lib/colors.ts", line: 9 });
  await press(input(), "Escape");
  expect(input().value).toBe("search project contents");
});

it("discards a superseded message search and opens the selected message", async () => {
  vi.useFakeTimers();
  const requests = new Map<string, (hits: MessageHit[]) => void>();
  const searchMessages = vi.fn((query: string) => new Promise<MessageHit[]>(resolve => requests.set(query, resolve)));
  const onAction = vi.fn();
  await render(<CommandPalette mode="default" snapshot={snapshot} close={vi.fn()} onAction={onAction} searchMessages={searchMessages} />);
  await typeText(input(), "obsolete");
  await act(async () => vi.advanceTimersByTimeAsync(151));
  await typeText(input(), '"current phrase"');
  await act(async () => vi.advanceTimersByTimeAsync(151));
  expect(searchMessages).toHaveBeenLastCalledWith("current phrase", [main, target]);
  await act(async () => {
    requests.get("obsolete")?.([{ threadID: main, messageID: "old", excerpt: "Obsolete" }]);
  });
  expect(document.body.textContent).not.toContain("Obsolete");
  await act(async () => {
    requests.get("current phrase")?.([{ threadID: target, messageID: "latest", excerpt: "Current phrase here" }]);
  });
  expect(document.body.textContent).toContain("In messages");
  await press(input(), "Enter");
  expect(onAction).toHaveBeenCalledWith({ kind: "message", threadID: target, messageID: "latest", query: "current phrase" });
});

it("returns focus to the opener when a palette is dismissed", async () => {
  function App() {
    const [open, setOpen] = useState(false);
    return <>
      <button type="button" onClick={() => setOpen(true)}>Open</button>
      {open && <CommandPalette mode="default" snapshot={snapshot} close={() => setOpen(false)} onAction={() => {}} />}
    </>;
  }
  await render(<App />);
  button("Open").focus();
  await click(button("Open"));
  await press(input(), "Escape");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.activeElement).toBe(button("Open"));
});

it("records and saves a shortcut, while Escape cancels a second recording", async () => {
  const invoke = vi.fn<KeyInvoke>(async request => ({
    type: "state", state: { rules: request.action === "save" ? [request.rule] : [] },
  }));
  await render(<KeySettings invoke={invoke} />);
  const change = "Change shortcut for Sidebar: Toggle";
  await click(button(change));
  expect(document.activeElement?.getAttribute("placeholder")).toBe("Press shortcut");
  await press(document.activeElement!, "w", { metaKey: true });
  expect(view.querySelector(".hvc-key-editor [role=status]")?.textContent).toContain("Right Panel: Close");
  await click(button("Save"));
  expect(invoke).toHaveBeenLastCalledWith({
    action: "save", replacing: { command: "sidebar.toggle", key: "mod+b" },
    rule: { command: "sidebar.toggle", key: "mod+w" },
  });
  await click(button(change));
  await press(document.activeElement!, "Escape");
  expect(view.querySelector(".hvc-key-editor")).toBeNull();
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("edits the same condition from the NOT toggle and from the when expression", async () => {
  const invoke = vi.fn<KeyInvoke>(async request => ({
    type: "state", state: { rules: request.action === "save" ? [request.rule] : [] },
  }));
  await render(<KeySettings invoke={invoke} />);
  await click(button("Edit condition for Command Palette: Toggle"));
  const expression = document.querySelector<HTMLInputElement>('input[aria-label="When expression"]')!;
  expect(expression.value).toBe("!terminalFocus");
  await click(button("Negate terminalFocus"));
  expect(expression.value).toBe("terminalFocus");
  await typeText(expression, "terminalFocus &&");
  expect(expression.getAttribute("aria-invalid")).toBe("true");
  expect(button("Save").disabled).toBe(true);
  await typeText(expression, "terminalFocus && !composerFocus");
  expect(button("Negate composerFocus").getAttribute("aria-pressed")).toBe("true");
  await press(expression, "Escape");
  expect(document.querySelector('[data-slot="popover-popup"]')).toBeNull();
  await click(button("Save"));
  expect(invoke).toHaveBeenLastCalledWith({
    action: "save", replacing: { command: "commandPalette.toggle", key: "mod+k", when: "!terminalFocus" },
    rule: { command: "commandPalette.toggle", key: "mod+k", when: "terminalFocus && !composerFocus" },
  });
});

it("closes the keybinding actions popup with Escape before the containing dialog", async () => {
  await render(<div role="dialog" aria-modal="true" aria-label="Settings">
    <KeySettings invoke={vi.fn<KeyInvoke>(async () => ({ type: "state", state: { rules: [] } }))} />
  </div>);
  const trigger = button("Actions for Sidebar: Toggle");
  await click(trigger);
  expect(document.querySelector('[data-slot="menu-popup"]')?.textContent).toContain("Unassign");
  const event = await press(document.activeElement!, "Escape");
  expect(event.defaultPrevented).toBe(true);
  expect(document.querySelector('[data-slot="menu-popup"]')).toBeNull();
  expect(view.querySelector('[role="dialog"]')).not.toBeNull();
  expect(document.activeElement).toBe(trigger);
});

it("leaves typing, IME, focus traversal and modal keys with their owner", async () => {
  await render(<>
    <textarea data-keybinding-scope="composer" />
    <div className="terminal-viewport"><textarea aria-label="Terminal" /></div>
    <div hidden role="dialog" aria-modal="true"><input /></div>
  </>);
  const onCommand = vi.fn((_command: KeyCommand, _event: KeyboardEvent) => true);
  const listen = (event: KeyboardEvent) => dispatchKeybinding(event, compiledDefaults, {
    context: { turnRunning: true }, onCommand,
  });
  document.addEventListener("keydown", listen);
  try {
    const editor = view.querySelector("textarea")!;
    const terminal = view.querySelector('[aria-label="Terminal"]')!;
    await press(editor, "c");
    await press(editor, "Tab");
    await press(editor, "k", { metaKey: true, isComposing: true });
    expect(onCommand).not.toHaveBeenCalled();
    await press(editor, "Enter", { metaKey: true });
    expect(onCommand.mock.calls[0]?.[0]).toBe("composer.sendAlternate");
    await press(terminal, "k", { metaKey: true });
    expect(onCommand).toHaveBeenCalledTimes(1);
    await press(terminal, "j", { metaKey: true });
    expect(onCommand.mock.calls[1]?.[0]).toBe("terminal.toggle");
    view.querySelector<HTMLElement>('[role="dialog"]')!.hidden = false;
    await press(editor, "b", { metaKey: true });
    expect(onCommand).toHaveBeenCalledTimes(2);
    view.querySelector<HTMLElement>('[role="dialog"]')!.hidden = true;
    await press(editor, "Dead", { code: "KeyN", altKey: true });
    await press(editor, "Dead", { code: "KeyN", metaKey: true, altKey: true });
    expect(onCommand.mock.calls[2]?.[0]).toBe("chat.newWithoutProject");
  } finally { document.removeEventListener("keydown", listen); }
});
