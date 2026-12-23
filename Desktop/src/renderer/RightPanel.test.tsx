// @vitest-environment jsdom
import { act, useState, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Desktop } from "../bridge";
import type { Conversation as Thread, Project, Snapshot } from "../domain";
import type { FilesPanel } from "../files/FilesPanel";
import { parseGithubLocation } from "../github/contract";
import type { GithubPanel } from "../github/GithubPanel";
import { setLanguage } from "../i18n";
import { defaultDeviceSettings } from "../settings/contract";
import type { Conversation } from "./Conversation";
import { usePanels } from "./panels";
import { RightPanel } from "./RightPanel";

const parent: Thread = { id: "parent", title: "Parent", archived: false };
const child: Thread = { id: "child", title: "Child", archived: false, location: { worktree: { path: "/fixture/child" } } };
const project: Project = { id: "project", title: "Project", path: "/fixture/parent", conversations: [parent, child] };
const sideChat = { id: "A0000000-0000-0000-0000-000000000001", title: "Side chat", draft: "", hasStarted: true,
  model: { model: "fixture", provider: "codex", endpoint: "", contextWindow: 1024 } };
parent.sideChats = [sideChat];
const snapshot: Snapshot = { workspace: { projects: [project], model: { model: "fixture", provider: "codex", endpoint: "", contextWindow: 1024 } },
  threads: {}, revision: 0 };
const location = parseGithubLocation("https://github.com/example/project/pull/42");

vi.mock("./Conversation", () => ({
  Conversation: ({ show }: ComponentProps<typeof Conversation>) => <>
    <button onClick={() => show({ kind: "files", location: { path: "README.md", line: 9 } })}>Child file</button>
    <button onClick={() => show({ kind: "github", location })}>Child pull request</button>
  </>,
}));
vi.mock("../files/FilesPanel", () => ({
  FilesPanel: ({ threadID, workingDirectoryKey, requestedPath }: ComponentProps<typeof FilesPanel>) =>
    <output aria-label="Files scope">{[threadID, workingDirectoryKey, requestedPath?.path, requestedPath?.line].join(" ")}</output>,
}));
vi.mock("../github/GithubPanel", () => ({
  GithubPanel: ({ scope, location, visible }: ComponentProps<typeof GithubPanel>) =>
    <output hidden={!visible} data-url={location?.ref.url} aria-label="GitHub scope">{scope.threadId} {location ? "" : "linked"}</output>,
}));
vi.mock("../browser/BrowserPanel", () => ({ BrowserPanel: () => null }));
vi.mock("../terminal/TerminalDrawer", () => ({ TerminalDrawer: () => null }));

const terminal = vi.fn<Desktop["terminal"]>(async () => ({ kind: "ok" }));
const browser = vi.fn<Desktop["browser"]>(async () => ({ type: "ok" }));
const bridge = { browser, workspace: async () => ({ type: "done" }), on: () => () => {}, terminal } as unknown as Desktop;
const report = vi.fn();

function Fixture() {
  const panels = usePanels(parent.id);
  const [openMenu, setOpenMenu] = useState(false);
  return <>
    <button onClick={() => panels.show({ kind: "thread", id: child.id })}>Open child</button>
    <button onClick={() => panels.show({ kind: "files" })}>Open parent files</button>
    {["example/project/pull/42", "example/project/issues/42", "another/project/pull/42", "example/project/pull/42/files"].map(path =>
      <button key={path} onClick={() => panels.show({kind: "github", location: parseGithubLocation("https://github.com/" + path)})}>
        {path}
      </button>)}
    <button onClick={() => panels.show({ kind: "attachment", threadID: child.id, messageID: "front",
      attachmentID: "same", name: "note.txt" })}>Child attachment</button>
    {["front", "back"].map(id => <button key={id} onClick={() => panels.show({ kind: "attachment",
      threadID: parent.id, sideChatID: sideChat.id, messageID: id, attachmentID: "same", name: "note.txt" })}>
      Open {id}
    </button>)}
    <button onClick={() => panels.show({ kind: "terminal", surface: "terminal-one" })}>Open terminal tab</button>
    <button onClick={() => panels.show({ kind: "side", id: sideChat.id })}>Open existing side chat</button>
    <RightPanel canMaximize bridge={bridge} snapshot={snapshot} project={project} thread={parent} device={defaultDeviceSettings}
      report={report} show={panels.show} panels={panels} newPanel={panels.show} closeTab={panels.close}
      openMenu={openMenu} setOpenMenu={setOpenMenu} openThread={() => {}} settings={() => {}} suspended={false}
      miniContainer={{ current: null }} />
  </>;
}

let root: Root;
let container: HTMLDivElement;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  terminal.mockClear();
  browser.mockClear();
  report.mockClear();
  setLanguage("en");
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () => root.render(<Fixture />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function button(label: string) {
  const found = Array.from(container.querySelectorAll("button")).find(
    element => element.getAttribute("aria-label") === label || element.textContent?.trim() === label);
  if (!found) throw new Error("Missing button: " + label);
  return found;
}

async function click(label: string) {
  await act(async () => button(label).click());
}

async function press(key: string) {
  await act(async () => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
}

it("uses the child checkout for links opened in its right panel and keeps the parent Files tab", async () => {
  await click("Open parent files");
  await click("Open child");
  await click("Child file");
  expect(container.querySelector('[aria-label="Files scope"]')?.textContent).toEqual("child /fixture/child README.md 9");
  expect(Array.from(container.querySelectorAll('[role="tab"]')).map(tab => tab.textContent)).toEqual(["Files", "Thread", "Files · Child"]);
  await click("Open child");
  await click("Child pull request");
  expect(container.querySelector('[aria-label="GitHub scope"]')?.textContent?.trim()).toEqual("child");
  expect(report).not.toHaveBeenCalled();
});

it("opens one panel tab per GitHub item and reuses the same tab for other sections", async () => {
  await click("example/project/pull/42");
  await click("example/project/issues/42");
  await click("another/project/pull/42");
  await click("example/project/pull/42/files");
  const tabs = Array.from(container.querySelectorAll('[role="tab"]'));
  expect(tabs.map(tab => tab.getAttribute("aria-selected"))).toEqual(["true", "false", "false"]);
  const visible = () => Array.from(container.querySelectorAll('[aria-label="GitHub scope"]:not([hidden])'),
    panel => panel.getAttribute("data-url"));
  expect(visible()).toEqual(["https://github.com/example/project/pull/42"]);
  await act(async () => (tabs[1] as HTMLButtonElement).click());
  expect(visible()).toEqual(["https://github.com/example/project/issues/42"]);
  await act(async () => tabs[1]?.parentElement?.querySelector<HTMLButtonElement>("button.icon")?.click());
  expect(visible()).toEqual(["https://github.com/another/project/pull/42"]);
});

it("opens Linked items from the plus menu by keyboard and keeps focus in the panel", async () => {
  await click("Open parent files");
  const plus = button("Add panel surface");
  await click("Add panel surface");
  const choices = Array.from(document.querySelectorAll('[role="menuitem"]'), item => item.getAttribute("aria-label"));
  expect(choices).toContain("Linked items");
  expect(choices).not.toContain("Pull requests");
  expect(choices).not.toContain("Issues");
  expect(document.activeElement).toBe(document.querySelector('[role="menuitem"]'));
  await press("Escape");
  expect(document.activeElement).toBe(plus);
  await click("Add panel surface");
  await press("l");
  expect(document.querySelector('[role="menu"]')).toBeNull();
  expect(container.querySelector('[aria-label="GitHub scope"]')?.textContent).toEqual("parent linked");
  expect(document.activeElement).toBe(plus);
});

it("offers the existing alternate browser profile from the panel add menu", async () => {
  await click("Open parent files");
  await click("Add panel surface");
  await press("ArrowRight");
  const alternate = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(node => node.textContent === "Alternate");
  expect(alternate).toBeDefined();
  await act(async () => alternate!.click());
  expect(browser).toHaveBeenCalledExactlyOnceWith({ type: "newTab", threadID: "parent", profile: "alternate" });
});

it("refocuses a selected terminal tab through its existing host surface", async () => {
  await click("Open terminal tab");
  await click("Terminal");
  expect(terminal).toHaveBeenCalledExactlyOnceWith({ kind: "open", threadID: "parent", surface: "terminal-one" });
});

it("keeps an empty panel visible after its last tab closes and offers supported surfaces", async () => {
  await click("Open parent files");
  const tab = container.querySelector('[role="tab"]');
  const close = tab?.parentElement?.querySelector<HTMLButtonElement>("button.icon");
  expect(close).toBeTruthy();
  await act(async () => close?.click());
  expect(container.querySelector(".hvc-panel-empty h2")?.textContent).toEqual("Open a surface");
  expect(container.querySelector("aside.hvc-right")?.hasAttribute("hidden")).toBe(false);
  expect(container.querySelectorAll(".hvc-panel-launcher-options button")).toHaveLength(7);
  await click("Files");
  expect(container.querySelector('[aria-label="Files scope"]')?.textContent).toEqual("parent /fixture/parent  ");
});

it("keeps side-chat controls in the thread scoped panel header", async () => {
  await click("Open existing side chat");
  expect(container.querySelector(".hvc-side-actions h2")?.textContent).toEqual("Side chat");
  await click("Close side chat");
  expect(container.querySelector('[role="tab"]')).toBeNull();
  expect(container.querySelector(".hvc-panel-empty h2")?.textContent).toEqual("Open a surface");
});

it("scopes preview requests to the original side chat and keeps files of the same name separate", async () => {
  const workspace = vi.spyOn(bridge, "workspace").mockImplementation(async request =>
    request.action === "attachment" && !request.save
      ? { type: "attachment", payload: { mimeType: "text/plain", data: btoa(request.messageID) } }
      : { type: "done" });
  try {
    await click("Open front");
    expect(container.querySelector("[data-slot=attachment-preview]")?.textContent).toContain("front");
    await click("Open back");
    expect(container.querySelectorAll("[role=tab]")).toHaveLength(2);
    expect(container.querySelector("[data-slot=attachment-preview]")?.textContent).toContain("back");
    await click("Save File");
    expect(workspace).toHaveBeenLastCalledWith({ action: "attachment", threadID: parent.id, sideChatID: sideChat.id,
      messageID: "back", attachmentID: "same", save: true });
    await click("Child attachment");
    expect(workspace).toHaveBeenLastCalledWith({ action: "attachment", threadID: child.id, sideChatID: undefined,
      messageID: "front", attachmentID: "same" });
    await click("Open front");
    expect(container.querySelectorAll("[role=tab]")).toHaveLength(3);
    expect(container.querySelector("[data-slot=attachment-preview]")?.textContent).toContain("front");
    expect(workspace).toHaveBeenLastCalledWith({ action: "attachment", threadID: parent.id, sideChatID: sideChat.id,
      messageID: "front", attachmentID: "same" });
  } finally {
    workspace.mockRestore();
  }
});
