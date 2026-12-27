// @vitest-environment jsdom

import type { TiptapEditorHTMLElement } from "@tiptap/core";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { draftText, editPrompt } from "../prompt";
import { editorPosition, referenceIDs } from "../../src/chat/promptDocument";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { Desktop, Notifications, Startup } from "../../src/bridge";
import { DesktopRoot } from "../../src/renderer";
import { bundleHost, fixture, waitFor } from "./fixture";

vi.mock("../../src/terminal/TerminalPane", () => ({ TerminalPane: () => null }));
vi.mock(import("../../src/settings/FontPreviews"), async original => ({ ...await original(), TerminalFontPreview: () => <></> }));

let host: Awaited<ReturnType<typeof bundleHost>>;
let app: ReturnType<typeof fixture>;
let root: Root;
let container: HTMLDivElement;
let desktop: Desktop;
let menu: (action: Notifications["menu"]) => void;
let image: (data: Notifications["image"]) => void;
let update: (state: Notifications["update"]) => void;
let ready: Extract<Startup, { status: "ready" }>;

beforeAll(async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  host = await bundleHost();
});
afterAll(() => host?.close());

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} unobserve() {} });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLElement.prototype.scrollTo = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  app = fixture(host);
  await waitFor(() => expect(app.snapshot().threads[app.threadID]?.sessionReady).toBe(true));
  const events = new EventTarget();
  menu = action => events.dispatchEvent(new CustomEvent("menu", { detail: action }));
  image = detail => events.dispatchEvent(new CustomEvent("image", { detail }));
  update = detail => events.dispatchEvent(new CustomEvent("update", { detail }));
  ready = { status: "ready", machine: "Mac", name: "HiveVibe Code", version: "test", editors: [], snapshot: app.snapshot() };
  desktop = {
    ...app.api, load: vi.fn(async () => ({ ...ready, snapshot: structuredClone(app.snapshot()) })),
    browser: async request => request.type === "state"
      ? { type: "state", state: { threadID: request.threadID, revision: 0, tabs: [] } }
      : request.type === "servers" ? { type: "servers", servers: [] } : { type: "ok" },
    preview: vi.fn(), releasePreview: vi.fn(), droppedPaths: vi.fn(),
    ready: vi.fn(), finishClose: vi.fn(), startCapture: vi.fn(async () => {}),
    on(channel, callback) {
      const listener = (e: Event) => callback((e as CustomEvent).detail);
      events.addEventListener(channel, listener);
      return () => events.removeEventListener(channel, listener);
    },
  };
  app.subscribe(patch => events.dispatchEvent(new CustomEvent("changes", { detail: patch })));
});

afterEach(async () => {
  await act(async () => root.unmount());
  await app?.close();
  container.remove();
  vi.unstubAllGlobals();
});

function composer() {
  const input = container.querySelector<TiptapEditorHTMLElement>('[role="textbox"][aria-label="Message"]');
  if (!input) throw new Error("Composer is unavailable. " + container.textContent?.slice(0, 200));
  return input;
}

function enterText(text: string) {
  editPrompt(composer(), text);
}

async function clickControl(selector: string) {
  const control = document.querySelector<HTMLElement>(selector);
  if (!control) throw new Error("Missing control " + selector);
  await act(async () => control.click());
}

async function setField(selector: string, text: string) {
  const field = document.querySelector<HTMLInputElement>(selector)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return field;
}

test("a local preview shows its name and has no update action in the sidebar", async () => {
  ready.name = "HiveVibe Code Preview";
  await act(async () => root.render(<DesktopRoot bridge={desktop}/>));
  expect(document.title.endsWith(" – " + ready.name)).toBe(true);
  expect(container.querySelector(".hvc-sidebar-brand")?.textContent).toBe(ready.name);
  expect(container.querySelector(".hvc-sidebar-brand")?.getAttribute("aria-label")).toBe("HiveVibe Code Preview home");
  expect(ready.snapshot.workspace.projects.some(project => !project.kind)).toBe(true);
  const actions = [...container.querySelectorAll(".hvc-sidebar-footer button")];
  expect(actions.map(action => action.getAttribute("aria-label"))).toEqual(["Settings", "Usage", "Capture region"]);
  await clickControl('[data-testid="sidebar-capture"]');
  expect(desktop.startCapture).toHaveBeenCalledOnce();
});

test("applies the sidebar editor to the live thread list and restores it from device settings", async () => {
  await act(async () => root.render(<DesktopRoot bridge={desktop}/>));
  await act(async () => menu("appearance"));
  await act(async () => { await vi.dynamicImportSettled(); });
  await clickControl('#boring-sidebar [role="switch"]');
  await act(async () => { await waitFor(() => expect(app.snapshot().deviceSettings?.groupThreadsByProject).toBe(true)); });
  await clickControl('#boring-sidebar-multiline [role="switch"]');
  await act(async () => { await waitFor(() => expect(app.snapshot().deviceSettings?.sidebarFolderRowsMultiline).toBe(true)); });

  const row = () => container.querySelector<HTMLElement>(`[data-thread-row="${app.otherID}"]`)!;
  const side = () => row().querySelector(".hvc-sidebar-folder-strip")?.getAttribute("data-side");
  const option = async (name: string) => {
    const control = [...document.querySelectorAll<HTMLButtonElement>("#sidebar-row-layout button")]
      .find(button => button.textContent === name);
    if (!control) throw new Error("Missing layout option " + name);
    await act(async () => control.click());
  };
  await option("One line");
  await option("Hover actions");
  await option("Left");
  await clickControl('#sidebar-row-layout [aria-label="Move Menu up"]');
  const display = document.querySelector<HTMLSelectElement>('#sidebar-row-layout [aria-label="Show Settle"]')!;
  await act(async () => {
    display.value = "hidden";
    display.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(side()).toBe("right");
  expect(row().querySelector(".hvc-sidebar-settle")).not.toBeNull();
  await option("Apply layout");
  await act(async () => { await waitFor(() => expect(app.snapshot().deviceSettings?.sidebarRowLayout.actionSide).toBe("left")); });
  const check = () => {
    expect(side()).toBe("left");
    expect(row().closest<HTMLElement>(".hvc-sidebar")!.style.getPropertyValue("--folder-lines")).toBe("1");
    expect([...row().querySelectorAll(".hvc-sidebar-row-actions [data-row-item]")].map(el => el.getAttribute("data-row-item")))
      .toEqual(["quote", "menu"]);
    expect(row().querySelector(".hvc-sidebar-settle")).toBeNull();
  };
  check();
  await act(async () => root.render(null));
  await app.stop();
  app.start();
  await act(async () => root.render(<DesktopRoot bridge={{ ...desktop, ...app.api }}/>));
  check();
}, 20_000);

test("the open diff refreshes once when work ends and stays put while sending", async () => {
  await app.send("first");
  const state = () => app.snapshot().threads[app.threadID]!;
  await waitFor(() => expect(state()).toMatchObject({ phase: "idle", lastFinishedTurnID: expect.any(String) }));
  const path = join(app.projectPath, "README.md");
  writeFileSync(path, "# Fixture repository\nbefore\n");
  const git = vi.fn(desktop.git);
  desktop.git = git;
  const reads = () => git.mock.calls.map(([request]) => request.action).filter(action => action !== "branches" && action !== "progress");
  async function finishDiff() {
    for (const action of ["status", "changes", "patch"]) {
      const index = git.mock.calls.findIndex(([request]) => request.action === action);
      expect(index, action).toBeGreaterThanOrEqual(0);
      await act(async () => { await git.mock.results[index]!.value; });
    }
    expect(reads()).toEqual(["status", "changes", "patch"]);
    git.mockClear();
  }
  await act(async () => root.render(<DesktopRoot bridge={desktop}/>));
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "d", metaKey: true, bubbles: true })));
  await act(async () => { await vi.dynamicImportSettled(); });
  await finishDiff();
  const view = container.querySelector(".hvc-diff-view");
  expect(view).not.toBeNull();
  await act(async () => {
    await app.send("wait");
    await waitFor(() => expect(state().partial).toBe("partial"));
  });
  expect(reads()).toEqual([]);
  expect(container.querySelector(".hvc-diff-view")).toBe(view);
  writeFileSync(path, "# Fixture repository\nbefore\nduring\n");
  await act(async () => {
    await app.chat({ action: "stop" });
    await waitFor(() => expect(state().phase).toBe("idle"));
  });
  expect(container.querySelector(".hvc-diff-view")).toBe(view);
  await finishDiff();
  expect(container.querySelector(".hvc-diff-view")).toBe(view);
  expect(container.querySelector('.git-comparison [aria-label="2 additions, 0 deletions"]')).not.toBeNull();
}, 20_000);

test("the release sidebar follows update events through download and restart", async () => {
  desktop.update = vi.fn(async () => {});
  ready.update = {status: "idle"};
  await act(async () => root.render(<DesktopRoot bridge={desktop}/>));
  expect(document.title.endsWith(" – HiveVibe Code")).toBe(true);
  expect(container.querySelector(".hvc-sidebar-brand")?.textContent).toBe("HiveVibe Code");
  const version = "2026.12.14-aaaaaaa";
  const action = () => container.querySelector<HTMLButtonElement>('[data-testid="sidebar-update"]')!;
  const label = () => action().getAttribute("aria-label");
  expect(action().parentElement?.lastElementChild).toBe(action());
  expect(label()).toBe("Check for updates");
  await act(async () => action().click());
  expect(desktop.update).toHaveBeenCalledWith("check");
  await act(async () => update({status: "checking"}));
  expect(label()).toBe("Checking for updates…");
  expect(action().getAttribute("aria-disabled")).toBe("true");
  await act(async () => action().click());
  expect(desktop.update).toHaveBeenCalledTimes(1);
  await act(async () => update({status: "current"}));
  expect(label()).toBe("Check for updates: Up to date");
  expect(action().hasAttribute("aria-disabled")).toBe(false);
  await act(async () => action().click());
  await act(async () => update({status: "checking"}));
  await act(async () => update({status: "error", error: "Error: GitHub HTTP 403"}));
  expect(label()).toBe("Check for updates");
  const toast = () => container.querySelector(".hvc-toast")?.textContent;
  expect(toast()).toBe("Could not check for updates: GitHub HTTP 403");
  await act(async () => update({status: "checking"}));
  await act(async () => update({status: "error", error: "Error: GitHub HTTP 500"}));
  expect(toast()).toBe("Could not check for updates: GitHub HTTP 403");
  await act(async () => update({status: "available", version, changes: ["Fix"]}));
  expect(label()).toBe("Update " + version + " ready to download");
  expect(action().textContent).toBe("");
  await act(async () => action().click());
  expect(desktop.update).toHaveBeenLastCalledWith("download");
  await act(async () => update({status: "downloading", version, percent: 37}));
  expect(label()).toContain("37%");
  expect(action().getAttribute("aria-disabled")).toBe("true");
  await act(async () => update({status: "ready", version}));
  await act(async () => action().click());
  expect(desktop.update).toHaveBeenCalledTimes(3);
  const dialog = document.querySelector('[role="alertdialog"]')!;
  expect(dialog.textContent).toContain("Install update " + version + " and restart HiveVibe Code?");
  await act(async () => [...dialog.querySelectorAll("button")].find(button => button.textContent === "Confirm")!.click());
  expect(desktop.update).toHaveBeenLastCalledWith("install");
});

test("the sidebar uses the actual build version and confines Dev artwork to the title bar", async () => {
  ready.version = "0.1.0";
  await act(async () => root.render(<DesktopRoot key="release" bridge={desktop}/>));
  expect(container.querySelector(".hvc-sidebar-chrome")).not.toBeNull();
  expect(container.querySelector(".hvc-sidebar .on-artwork, .hvc-sidebar-stage")).toBeNull();
  ready.version = "0.1.0-dev.1";
  await act(async () => root.render(<DesktopRoot key="dev" bridge={desktop}/>));
  expect(container.querySelector(".hvc-sidebar-chrome.on-artwork")).not.toBeNull();
  expect(container.querySelector(".hvc-sidebar-stage")).toBeNull();
});

test("the timer navigates task pages above the current draft and the sidebar returns without opening Settings", async () => {
  const snapshot = structuredClone(app.snapshot());
  snapshot.workspace.automationTasks = [{
    id: "EF439610-A649-4F12-AF04-F97363DFBC65", title: "Example task", prompt: "Example",
    projectID: snapshot.workspace.selectedProject!, trigger: { interval: { seconds: 900 } },
    enabled: false, threadMode: "continue", threadID: app.threadID,
  }];
  vi.mocked(desktop.load).mockResolvedValueOnce({ ...ready, snapshot });
  await act(async () => root.render(<DesktopRoot bridge={desktop}/>));
  const original = composer();
  const timer = '[data-testid="sidebar-scheduled-tasks"]';
  const page = '[data-testid="scheduled-tasks-page"]';
  const back = '[data-testid="sidebar-back"]';
  await clickControl(timer);
  expect(container.querySelector(timer)?.getAttribute("aria-pressed")).toBe("true");
  expect(container.querySelector('[data-testid="model-settings"], [data-testid="sidebar-usage"]')).toBeNull();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(container.querySelector(page)?.textContent).toContain("Example task");
  await clickControl(page + " .tasks-entry");
  expect(container.querySelector(page)?.textContent).toContain("Run history");
  await clickControl(timer);
  expect(container.querySelector(page)?.textContent).toContain("New task");
  await clickControl(timer);
  expect(container.querySelector(page)).toBeNull();
  expect(composer()).toBe(original);
  expect(draftText(composer())).toBe(app.draft);
  expect(referenceIDs(composer().editor!.state.doc)).toEqual([app.attachment.id]);
  await clickControl(timer);
  await clickControl(back);
  expect(container.querySelector('[data-testid="model-settings"]')).not.toBeNull();
  await clickControl(timer);
  await clickControl('[data-testid="thread-' + app.threadID + '"]');
  expect(container.querySelector(page)).toBeNull();
});

test("New thread → Back → Add project and the group editor persist the added folder and its membership", async () => {
  const base = dirname(app.projectPath);
  const otherFolder = join(base, "Other");
  const addedFolder = join(base, "Added");
  mkdirSync(otherFolder);
  mkdirSync(addedFolder);
  await desktop.project({ op: "addFolder", path: otherFolder });
  await act(async () => root.render(<DesktopRoot bridge={desktop}/>));
  await clickControl('[data-testid="new-conversation"]');
  await clickControl('[data-palette-mode="projects"] [data-slot="command-back"]');
  const add = [...document.querySelectorAll<HTMLElement>('[data-palette-mode="default"] [role="option"]')]
    .find(option => option.textContent?.includes("Add project"));
  expect(add).toBeDefined();
  await act(async () => add!.click());
  const input = await setField('.hvc-project-picker input[role="combobox"]', addedFolder);
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await waitFor(() => expect(app.snapshot().workspace.projects).toHaveLength(3));
  });
  const added = app.snapshot().workspace.projects.find(project => project.path === addedFolder)!;
  expect(app.snapshot().workspace.selectedProject).toBe(added.id);
  await clickControl('[data-testid="thread-filters"]');
  await clickControl('[data-testid="project-filter-new"]');
  await setField('input[aria-label="Group name"]', "My projects");
  await clickControl('[role="checkbox"][aria-label="Added"]');
  await clickControl('.hvc-sidebar-group-editor button[aria-label="Back"]');
  const group = app.snapshot().workspace.projectGroups![0]!;
  expect(group).toMatchObject({ name: "My projects", projectIDs: [added.id] });
  await clickControl('[data-testid="project-filter-group-' + group.id + '"]');
  expect(container.querySelector('[data-testid="thread-filters"]')?.textContent).toBe("My projects");
  await act(async () => root.unmount());
  root = createRoot(container);
  await app.stop();
  app.start();
  expect(app.snapshot().workspace.projectGroups).toEqual([group]);
  expect(app.snapshot().workspace.projects.filter(project => project.inSidebarScope).map(project => project.path)).toEqual([addedFolder]);
  expect(app.savedTranscript()).toBe(app.oldTranscript);
}, 20_000);

test("the Codex destination menu switches a draft and shows the Cloud destination after sending", async () => {
  const provider = vi.fn(desktop.provider);
  desktop.provider = provider;
  async function waitForCatalog() {
    const index = provider.mock.calls.findLastIndex(([request]) => request.type === "codexEnvironments");
    expect(index).toBeGreaterThanOrEqual(0);
    await act(async () => { await provider.mock.results[index]!.value; });
  }
  await act(async () => root.render(<DesktopRoot bridge={desktop}/>));
  async function choose(from: string, to: string) {
    await clickControl(`[aria-label="Run in: ${from}"]`);
    const item = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).find(row => row.textContent === to);
    expect(item).toBeDefined();
    await act(async () => {
      item!.click();
      await waitFor(() => {
        expect(app.thread().location).toHaveProperty(to === "Codex Cloud" ? "codexCloud" : "project");
        expect(app.snapshot().threads[app.threadID]).toMatchObject({ phase: "idle", sessionReady: true });
      });
    });
  }
  await choose("This Mac", "Codex Cloud");
  const retry = () => Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(item => item.textContent === "Retry");
  await waitForCatalog();
  expect(retry()).toBeDefined();
  expect(document.body.textContent).toContain("Sign in to Codex with ChatGPT.");
  app.mockCloudEnvironments();
  await act(async () => retry()!.click());
  async function pickEnvironment(name: string, id?: string) {
    const option = () => Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'))
      .find(item => item.textContent?.startsWith(name));
    await waitForCatalog();
    expect(option()).toBeDefined();
    await act(async () => {
      option()!.click();
      await waitFor(() => {
        const location = app.thread().location;
        expect(location && "codexCloud" in location && location.codexCloud.environment?.id).toBe(id);
      });
    });
    expect(container.querySelector(`[aria-label="Cloud environment: ${name}"]`)).not.toBeNull();
  }
  await pickEnvironment("frontend-dev", "asenvcfg_frontend");
  await clickControl('[aria-label="Cloud environment: frontend-dev"]');
  await pickEnvironment("Default environment");
  expect(container.querySelector(".git-workspace-picker")).toBeNull();
  expect(container.querySelector(".provider-permission-chip")).toBeNull();
  await clickControl(".provider-model-chip");
  expect(document.querySelector(".provider-picker-footer")).toBeNull();
  expect(document.querySelector(".provider-traits")).toBeNull();
  await clickControl(".provider-model-chip");
  await choose("Codex Cloud", "This Mac");
  expect(container.querySelector(".provider-permission-chip")).not.toBeNull();
  await choose("This Mac", "Codex Cloud");
  await pickEnvironment("backend-dev", "ws~asenvcfg_backend");
  expect(draftText(composer())).toBe(app.draft);
  await act(async () => {
    composer().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" }));
    await waitFor(() => expect(app.messages().at(-1)?.text).toBe("Cloud reply"));
  });
  expect(container.querySelector('[aria-label^="Run in:"]')).toBeNull();
  expect(container.querySelector('[aria-label^="Cloud environment:"]')).toBeNull();
  expect(container.querySelector(".hvc-chat")?.textContent).toContain("Codex Cloud · backend-dev");
  expect(app.wire("cloud/exec")[0]).toMatchObject({
    argv: ["exec", "--cloud", "--json", "--skip-git-repo-check", "--model", "gpt-test", "--env", "ws~asenvcfg_backend", "-"],
    prompt: expect.stringContaining("移行したメモ"),
  });
}, 20_000);

test("plain typing keeps every character and the caret while desktop autosaves arrive", async () => {
  await app.chat({ action: "draft", text: "[]", attachments: [] });
  await waitFor(() => expect(app.thread().composerText).toBe("[]"));
  await act(async () => root.render(<DesktopRoot bridge={desktop}/>));
  const field = composer();
  await act(async () => { field.editor!.commands.setTextSelection(2); });
  using reconfigure = vi.spyOn(field.editor!, "setOptions");
  const selection = document.getSelection()!;
  const english = "quick brown fox";
  let typed = "";
  for (const character of english + " 日本語の入力") {
    await act(async () => {
      const event = { bubbles: true, inputType: "insertText", data: character };
      expect(field.dispatchEvent(new KeyboardEvent("keydown", { key: character, bubbles: true, cancelable: true }))).toBe(true);
      expect(field.dispatchEvent(new InputEvent("beforeinput", { ...event, cancelable: true }))).toBe(true);
      const node = selection.focusNode as Text;
      const at = selection.focusOffset;
      node.insertData(at, character);
      selection.collapse(node, at + character.length);
      field.dispatchEvent(new InputEvent("input", event));
      field.dispatchEvent(new KeyboardEvent("keyup", { key: character, bubbles: true }));
    });
    typed += character;
    if (typed === english) await act(async () => waitFor(() => expect(app.thread().composerText).toBe("[" + typed + "]")));
    expect(composer()).toBe(field);
    expect(document.activeElement).toBe(field);
    expect(field.textContent).toBe("[" + typed + "]");
    expect(draftText(field)).toBe(field.textContent);
    expect(selection.isCollapsed).toBe(true);
    expect(selection.focusOffset).toBe(typed.length + 1);
  }
  await act(async () => waitFor(() => expect(app.thread().composerText).toBe("[" + typed + "]")));
  expect(draftText(field)).toBe("[" + typed + "]");
  expect(selection.focusOffset).toBe(typed.length + 1);
  expect(reconfigure).not.toHaveBeenCalled();
}, 20_000);

test("a saved draft reaches the Server through the mounted renderer and comes back as a saved response", async () => {
  await act(async () => root.render(<DesktopRoot bridge={desktop}/>));
  expect(draftText(composer())).toBe(app.draft);
  expect(desktop.ready).toHaveBeenCalledOnce();
  const prompt = "会話を引き継ぐ";
  const editor = composer().editor!;
  expect(referenceIDs(editor.state.doc)).toEqual([app.attachment.id]);
  // Select the restored text only. Select-all also selects the attachment chip.
  await act(async () => {
    const {doc, tr} = editor.state;
    editor.view.dispatch(tr.insertText(prompt, editorPosition(doc, 0), editorPosition(doc, app.draft.length)));
  });
  expect(draftText(composer())).toBe(prompt);
  expect(referenceIDs(editor.state.doc)).toEqual([app.attachment.id]);
  await act(async () => {
    composer().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" }));
    await waitFor(() => expect(app.messages().at(-1)?.role).toBe("assistant"));
  });
  expect(draftText(composer())).toBe("");
  expect(app.messages()[0]).toMatchObject({
    text: prompt, role: "user", attachments: [{id: app.attachment.id, hasText: true}],
  });
  const reply = app.messages().at(-1)!.text;
  expect(reply).toContain("echo " + prompt);
  expect(reply).toContain("移行したメモ");
  expect(container.textContent?.replace(/\s+/g, " ")).toContain(reply.trim().replace(/\s+/g, " "));
  await act(async () => {
    enterText("続きの下書き");
    menu("shutdown");
    await waitFor(() => expect(desktop.finishClose).toHaveBeenCalledWith(true));
  });
  await act(async () => root.unmount());
  root = createRoot(container);
  await app.stop();
  app.start();
  expect(app.thread().composerText).toBe("続きの下書き");
  expect(app.savedTranscript()).toBe(app.oldTranscript);
}, 25_000);

test("shows progress before the first workspace is ready, including on retry", async () => {
  const initial = Promise.withResolvers<Startup>();
  const retry = Promise.withResolvers<Startup>();
  vi.spyOn(desktop, "load").mockReturnValueOnce(initial.promise).mockReturnValueOnce(retry.promise);
  await act(async () => root.render(<DesktopRoot bridge={desktop}/>));
  expect(container.querySelector('[role="status"]')).toBeTruthy();
  expect(desktop.ready).not.toHaveBeenCalled();
  await act(async () => initial.resolve({ status: "failed", path: "/fixture", message: "Source changed", canRestore: false }));
  expect(container.textContent).toContain("Source changed");
  await act(async () => container.querySelector("button")!.click());
  expect(container.querySelector('[role="status"]')).toBeTruthy();
  expect(container.textContent).not.toContain("Source changed");
  await act(async () => retry.resolve(ready));
  expect(draftText(composer())).toBe(app.draft);
});

test("the recovery screen requests restoration only after confirmation and can load the existing workspace", async () => {
  const load = vi.spyOn(desktop, "load").mockResolvedValueOnce({
    status: "failed", path: "/fixture", message: "Invalid workspace", canRestore: true,
  });
  await act(async () => root.render(<DesktopRoot bridge={desktop}/>));
  expect(container.textContent).toContain("Invalid workspace");
  const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
  vi.stubGlobal("confirm", confirm);
  const button = [...container.querySelectorAll("button")].find(el => el.textContent?.includes("Restore previous"));
  expect(button).toBeDefined();
  await act(async () => button!.click());
  expect(load).toHaveBeenCalledTimes(1);
  await act(async () => button!.click());
  expect(load).toHaveBeenLastCalledWith("restore");
  expect(draftText(composer())).toBe(app.draft);
});

test("retry and quit waits for the previously failed draft to reach disk", async () => {
  const original = app.api.chat;
  let canWrite = false;
  desktop.chat = request => {
    if (request.action === "draft" && !canWrite) return Promise.reject(new Error("Disk full"));
    return original(request);
  };
  await act(async () => root.render(<DesktopRoot bridge={desktop}/>));
  await act(async () => enterText("書きかけの文章"));
  await act(async () => menu("shutdown"));
  expect(desktop.finishClose).toHaveBeenCalledWith(false);
  expect(draftText(composer())).toBe("書きかけの文章");
  const retry = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(b => b.textContent === "Retry and Close");
  expect(retry).toBeDefined();
  canWrite = true;
  await act(async () => {
    retry!.click();
    await waitFor(() => expect(desktop.finishClose).toHaveBeenLastCalledWith(true));
  });
  await act(async () => root.unmount());
  root = createRoot(container);
  await app.stop();
  app.start();
  expect(app.thread().composerText).toBe("書きかけの文章");
});

describe("splitting the window by dragging", () => {
  const rect = (left: number, top: number, width: number, height: number) =>
    ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() {} });
  function transfer() {
    const payload = new Map<string, string>();
    return { setData: (k: string, v: string) => payload.set(k, v), getData: (k: string) => payload.get(k) ?? "", files: [], items: [],
      get types() { return [...payload.keys()]; }, effectAllowed: "", dropEffect: "" };
  }
  async function drag(target: Element, type: string, dataTransfer: ReturnType<typeof transfer>, clientX = 0, clientY = 0) {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY });
    Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
    await act(async () => { target.dispatchEvent(event); });
    return event.defaultPrevented;
  }
  const pane = (id: string) => container.querySelector<HTMLElement>(`[data-pane="${id}"]`)!;
  const row = (id: string) => container.querySelector(`[data-thread-row="${id}"]`)!;
  const grip = (id: string) => pane(id).querySelector("header")!;
  const layout = () => Object.fromEntries([...container.querySelectorAll<HTMLElement>("[data-pane]")].map(element =>
    [element.dataset.pane, [element.style.left, element.style.top, element.style.width, element.style.height].join(" ")]));
  const active = () => container.querySelector<HTMLElement>("[data-pane][data-active]")?.dataset.pane;
  const label = () => container.querySelector(".hvc-pane-drop")?.textContent;
  // React shows an update only after act ends, so each attempt needs its own.
  const settle = <T,>(check: () => T) => waitFor(async () => { await act(async () => {}); return check(); });
  /** Drags over a point of the 1000 × 800 area and drops there. Returns the label shown before the drop. */
  async function drop(source: Element, over: string, x: number, y: number) {
    const data = transfer();
    await drag(source, "dragstart", data);
    await drag(pane(over), "dragover", data, x, y);
    const shown = label();
    await drag(pane(over), "drop", data, x, y);
    await drag(source, "dragend", data);
    expect(label()).toBeUndefined();
    return shown;
  }

  beforeEach(async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("hvc-panes")) return rect(0, 0, 1000, 800);
      const pane = this.closest<HTMLElement>("[data-pane]");
      if (!pane || pane !== this && !this.matches("[data-composer-surface]")) return rect(0, 0, 0, 0);
      const [left, top, width, height] = [pane.style.left, pane.style.top, pane.style.width, pane.style.height].map(parseFloat) as [number, number, number, number];
      return pane === this ? rect(left * 10, top * 8, width * 10, height * 8) : rect(left * 10, (top + height) * 8 - 120, width * 10, 80);
    });
    await act(async () => root.render(<DesktopRoot bridge={desktop}/>));
  });
  afterEach(() => { vi.restoreAllMocks(); });

  test("a sidebar thread splits the window, and pane headers rearrange, swap and close the split", async () => {
    const { threadID, otherID } = app;
    expect(layout()).toEqual({ [threadID]: "0% 0% 100% 100%" });
    expect(grip(threadID).draggable).toBe(false);
    expect(container.querySelector('[aria-label="Close this split"]')).toBeNull();

    expect(await drop(row(otherID), threadID, 900, 400)).toBe("Place on the right");
    await settle(() => expect(layout()).toEqual({ [threadID]: "0% 0% 50% 100%", [otherID]: "50% 0% 50% 100%" }));
    expect(active()).toBe(otherID);
    expect(row(otherID).classList.contains("is-selected")).toBe(true);

    // The same two panes turn from side by side to stacked.
    expect(await drop(grip(otherID), threadID, 250, 780)).toBe("Place below");
    await settle(() => expect(layout()).toEqual({ [threadID]: "0% 0% 100% 50%", [otherID]: "0% 50% 100% 50%" }));
    // The area above the composer ends at 680, so its center is higher than the pane's.
    expect(await drop(grip(threadID), otherID, 500, 560)).toBe("Swap");
    await settle(() => expect(layout()).toEqual({ [threadID]: "0% 50% 100% 50%", [otherID]: "0% 0% 100% 50%" }));
    expect(active()).toBe(threadID);

    // A third thread takes the whole left side.
    await act(async () => { await app.api.workspace({ action: "new", projectID: app.snapshot().workspace.selectedProject! }); });
    const third = await settle(() => {
      const id = Object.keys(layout()).find(id => id !== threadID && id !== otherID);
      expect(id).toBeDefined();
      return id!;
    });
    await act(async () => { await app.api.workspace({ action: "select", threadID: otherID }); });
    await settle(() => expect(active()).toBe(otherID));
    expect(await drop(row(threadID), otherID, 5, 200)).toBe("Place left of everything");
    await settle(() => expect(layout()).toEqual({
      [threadID]: "0% 0% 50% 100%", [otherID]: "50% 0% 50% 50%", [third]: "50% 50% 50% 50%",
    }));

    const divider = container.querySelector<HTMLElement>('[role="separator"][aria-label="Resize panes"][aria-orientation="horizontal"]')!;
    await act(async () => { divider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
    await settle(() => expect(app.snapshot().panes).toMatchObject({ ratio: .5, second: { ratio: .52 } }));

    await act(async () => { grip(threadID).querySelector<HTMLElement>('[aria-label="Close this split"]')!.click(); });
    await settle(() => expect(layout()).toEqual({ [otherID]: "0% 0% 100% 52%", [third]: "0% 52% 100% 48%" }));
    const press = async () => {
      const event = new KeyboardEvent("keydown", { key: "w", metaKey: true, bubbles: true, cancelable: true });
      await act(async () => { document.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    expect(await press()).toBe(true);
    await settle(() => expect(Object.keys(layout())).toHaveLength(1));
    // With a single pane left, the shortcut goes on to close the window as before.
    expect(await press()).toBe(false);
    expect(desktop.finishClose).not.toHaveBeenCalled();
  }, 20_000);

  test("clicking a pane makes it active, and shortcuts and quotes go to the right conversation", async () => {
    const { threadID, otherID } = app;
    await drop(row(otherID), threadID, 100, 400);
    await settle(() => expect(active()).toBe(otherID));
    await act(async () => { pane(threadID).querySelector(".hvc-chat")!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); });
    await settle(() => expect(active()).toBe(threadID));
    // Clicking a message must not move the focus and drop the text selection.
    expect(pane(threadID).contains(document.activeElement)).toBe(false);
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "f", metaKey: true, bubbles: true })); });
    expect(pane(threadID).querySelector("[data-thread-find-bar]")).not.toBeNull();
    expect(pane(otherID).querySelector("[data-thread-find-bar]")).toBeNull();

    const composer = pane(threadID).querySelector("[data-composer-surface]")!;
    const data = transfer();
    await drag(grip(otherID), "dragstart", data);
    expect(await drag(composer, "dragover", data, 700, 700)).toBe(true);
    expect(composer.textContent).toContain("Drop here to quote");
    expect(label()).toBeUndefined();
    expect(await drag(composer, "dragover", data, 995, 700)).toBe(true);
    expect(label()).toBe("Place right of everything");
    await drag(composer, "dragover", data, 700, 700);
    await drag(composer, "drop", data, 700, 700);
    await drag(grip(otherID), "dragend", data);
    await settle(() => expect(app.thread().composerAttachments?.some(file => file.messageQuote?.threadID === otherID)).toBe(true));
    expect(Object.keys(layout())).toHaveLength(2);
    expect(composer.classList.contains("is-dropping")).toBe(false);
  }, 20_000);
});

describe("attaching screenshots", () => {
  const png = { name: "Graph.png", bytes: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]) };
  const dialog = () => document.querySelector('[role="dialog"]');
  const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
    .find(el => el.textContent?.includes(text))!;
  beforeEach(async () => {
    vi.stubGlobal("createImageBitmap", async () => ({ width: 64, height: 48, close() {} }));
    await act(async () => root.render(<DesktopRoot bridge={desktop}/>));
  });

  test("a confirmed capture merges with an edited draft, focuses it and does not send", async () => {
    await act(async () => {
      const editor = composer().editor!;
      const { doc, tr } = editor.state;
      editor.view.dispatch(tr.insertText("keep this", editorPosition(doc, 0), editorPosition(doc, app.draft.length)));
      composer().blur();
      image({ ...png, target: { threadID: app.threadID } });
    });
    await waitFor(async () => {
      await act(async () => {});
      expect(app.thread().composerAttachments?.map(file => file.name)).toEqual([app.attachment.name, png.name]);
    });
    expect(draftText(composer())).toBe("keep this");
    expect(document.activeElement === composer()).toBe(true);
    expect(app.messages()).toHaveLength(0);
    expect(dialog()).toBeNull();
  });

  test("a capture for a new thread starts one in the project and attaches there", async () => {
    const before = app.snapshot().workspace.projects[0]!;
    const known = before.conversations.map(thread => thread.id);
    await act(async () => image({ ...png, target: { projectID: before.id } }));
    await waitFor(async () => {
      await act(async () => {});
      const { conversations, selectedConversation } = app.snapshot().workspace.projects[0]!;
      const created = conversations.find(thread => !known.includes(thread.id));
      expect(created).toMatchObject({ isDraft: true, composerAttachments: [{ name: png.name }] });
      expect(selectedConversation).toBe(created!.id);
    });
    expect(app.thread().composerAttachments).toHaveLength(1);
    expect(dialog()).toBeNull();
  });

  test("window and Dock drops wait for a choice, support cancel and attach to the requested thread", async () => {
    const drop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(drop, "dataTransfer", { value: { types: ["Files"], items: [{ kind: "file", type: "image/png" }],
      files: [new File([png.bytes], png.name, { type: "image/png" })] } });
    await act(async () => { container.querySelector(".hvc-layout")!.dispatchEvent(drop); });
    expect(drop.defaultPrevented).toBe(true);
    expect(button("Attach").disabled).toBe(true);
    await act(async () => button("Cancel").click());
    expect(dialog()).toBeNull();
    await act(async () => image(png));
    await act(async () => button("Saved history").click());
    expect(app.thread().composerAttachments).toHaveLength(1);
    await waitFor(async () => {
      await act(async () => {});
      expect(button("Attach").disabled).toBe(false);
    });
    await act(async () => button("Attach").click());
    expect(dialog()).toBeNull();
    await waitFor(async () => {
      await act(async () => {});
      expect(app.snapshot().workspace.projects[0]?.selectedConversation).toBe(app.otherID);
      expect(app.thread(app.otherID).composerAttachments).toMatchObject([{ name: png.name }]);
      expect(document.activeElement === composer()).toBe(true);
    });
  });

  test("a direct drop over a thread supersedes the window drop hint and bypasses the picker", async () => {
    const row = container.querySelector(`[data-thread-row="${app.otherID}"]`)!;
    const transfer = { types: ["Files"], items: [{ kind: "file", type: "image/png" }],
      files: [new File([png.bytes], png.name, { type: "image/png" })] };
    async function drag(target: Element, type: string) {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, "dataTransfer", { value: transfer });
      await act(async () => { target.dispatchEvent(event); });
    }
    await drag(container.querySelector(".hvc-layout")!, "dragover");
    expect(container.textContent).toContain("Drop to choose a thread");
    await drag(row, "dragover");
    expect(container.textContent).not.toContain("Drop to choose a thread");
    await drag(row, "drop");
    await waitFor(async () => {
      await act(async () => {});
      expect(app.thread(app.otherID).composerAttachments).toMatchObject([{ name: png.name }]);
    });
    expect(dialog()).toBeNull();
  });
});
