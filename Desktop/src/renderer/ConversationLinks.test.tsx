// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Desktop } from "../bridge";
import { workspaceRequest } from "../commands";
import type { Conversation as Thread, Project, Snapshot, ThreadState } from "../domain";
import { defaultDeviceSettings } from "../settings/contract";
import { Conversation } from "./Conversation";

vi.mock("../providers/ComposerControls", () => ({
  ComposerModelPicker: () => null, ComposerPermissions: () => null, ModelPicker: () => null,
}));
vi.mock("../providers/LimitIndicators", () => ({ ComposerProviderLimits: () => null }));
vi.mock("../git/GitWorkspacePicker", () => ({ GitWorkspacePicker: () => null }));
vi.mock("../tasks/Tasks", () => ({ AutomationFixApproval: () => null, DelegatedChildren: () => null }));

const thread: Thread = { id: "11111111-2222-3333-4444-555566667777", title: "Thread", archived: false };
const project: Project = { id: "22222222-3333-4444-5555-666677778888", title: "Project", path: "/synthetic/project", conversations: [thread] };
const scope = "01".repeat(32);

let container: HTMLElement;
let root: Root;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function render(assistant: string, user = "", options: {
  sideChatID?: string; state?: Partial<ThreadState>;
  pullRequestLinksOpenInApp?: boolean; compact?: boolean; thread?: Partial<Thread>; files?: Desktop["files"];
} = {}) {
  const activeThread = { ...thread, ...options.thread };
  const methods = {
    chat: vi.fn<Desktop["chat"]>(async () => {}),
    files: vi.fn<Desktop["files"]>(options.files),
    link: vi.fn<Desktop["link"]>(async () => ({ type: "ignored" })),
    workspace: vi.fn<Desktop["workspace"]>(async () => ({ type: "done" })),
    browser: vi.fn<Desktop["browser"]>(async request => request.type === "newTab"
      ? { type: "state", state: { threadID: thread.id, revision: 1, tabs: [], selectedTabID: "browser-tab" } }
      : { type: "ok" }),
    terminal: vi.fn<Desktop["terminal"]>(async () => ({ kind: "ok" })),
  };
  const show = vi.fn();
  const openThread = vi.fn();
  const report = vi.fn();
  const snapshot: Snapshot = {
    workspace: { projects: [project], model: { provider: "codex", model: "fixture", endpoint: "", contextWindow: 0 } },
    threads: { [options.sideChatID ?? thread.id]: { phase: "idle", messages: [
      { id: "prompt", role: "user", text: user },
      { id: "answer", role: "assistant", text: assistant },
    ], ...options.state } },
    revision: 0,
    threadLinkScope: scope,
  };
  await act(async () => root.render(<Conversation bridge={methods as unknown as Desktop} {...{ snapshot, project, show, openThread, report }}
    thread={activeThread} compact={options.compact} sideChatID={options.sideChatID}
    device={{ ...defaultDeviceSettings, pullRequestLinksOpenInApp: options.pullRequestLinksOpenInApp ?? true }} settings={vi.fn()} />));
  return { ...methods, show, openThread, report };
}

function anchor(label: string) {
  return Array.from(container.querySelectorAll("a")).find(link => link.textContent === label);
}

async function click(label: string, options?: MouseEventInit) {
  const element = anchor(label);
  expect(element, label).toBeDefined();
  await act(async () => { element!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...options })); });
}

test("assistant and user messages pass valid native and Electron links to the scoped link service", async () => {
  const threadURL = `hvc-preview://thread/v1/${scope}/${project.id}/${thread.id}`;
  const foreignURL = `hvc://thread/v1/${"02".repeat(32)}/${project.id}/${thread.id}`;
  const draftURL = `hvc-preview://draft/v1/${scope}/${thread.id}`;
  const settingsURL = "hvc-preview://settings/appearance#word-wrap";
  const promptURL = "hvc-preview://new/v1?prompt=Inspect%20this";
  const { link, openThread, workspace } = await render([
    `[Thread](${threadURL}) [Draft](${draftURL}) [Preferences](${settingsURL})`,
    "[Invalid](hvc-preview://thread/v2/anything)",
    "[Bad](javascript:alert%281%29)",
  ].join("\n"), `[Prompt](${promptURL}) [Other workspace](${foreignURL})`);
  for (const label of ["Thread", "Draft", "Preferences", "Prompt", "Other workspace"]) await click(label);
  expect(link.mock.calls.map(([request]) => request)).toEqual(
    [threadURL, draftURL, settingsURL, promptURL, foreignURL].map(url => ({ action: "open", url })),
  );
  expect(workspace).not.toHaveBeenCalled();
  expect(openThread).not.toHaveBeenCalled();
  expect(anchor("Invalid")).toBeUndefined();
  expect(anchor("Bad")).toBeUndefined();
});

test.each(["127.0.0.1", "localhost", "[::1]"])(
  "preview links on %s pass workspace validation with their port and query intact", async host => {
    const url = `http://${host}:8075/pathrig/index.html?fps=15`;
    const { workspace } = await render(`[Preview](${url})`);
    await click("Preview");
    expect(workspaceRequest.parse(workspace.mock.calls[0]?.[0])).toEqual({ action: "external", url });
  },
);

test("normal PR clicks open its panel and Command opens the unchanged URL externally", async () => {
  const url = "https://github.com/owner/repo/pull/42/files#diff-" + "0".repeat(64) + "R8";
  const web = "https://github.com/owner/repo/pull/42/conflicts";
  const { show, workspace, browser } = await render(`[Review](${url}) [Conflicts](${web})`, `See ${url}.`);
  await click("Review");
  expect(show).toHaveBeenCalledExactlyOnceWith({
    kind: "github", location: expect.objectContaining({ tab: "code", diff: expect.objectContaining({ start: 8 }) }),
  });
  await click("Review", { altKey: true });
  await click("Review", { shiftKey: true, metaKey: true });
  expect(show).toHaveBeenCalledTimes(1);
  expect(workspace).not.toHaveBeenCalled();
  await click(url, { metaKey: true });
  expect(workspace).toHaveBeenCalledExactlyOnceWith({ action: "external", url });
  await click("Conflicts");
  expect(browser.mock.calls.map(([request]) => request)).toEqual([
    { type: "newTab", threadID: thread.id, profile: "standard" },
    { type: "navigate", threadID: thread.id, tabID: "browser-tab", address: web },
  ]);
  expect(show).toHaveBeenLastCalledWith({ kind: "browser" });
});

test("PR links honor the preference to open externally even on a normal click", async () => {
  const url = "https://github.com/owner/repo/pull/42";
  const { show, workspace } = await render(`[Review](${url})`, "", { pullRequestLinksOpenInApp: false });
  await click("Review");
  expect(workspace).toHaveBeenCalledExactlyOnceWith({ action: "external", url });
  expect(show).not.toHaveBeenCalled();
});

test("file links and inline code set the modifier on one scoped gesture request", async () => {
  const { files, show, report } = await render("[Source](src/main.swift#L42) and `src/other.swift:8`");
  files.mockResolvedValueOnce({ kind: "location", location: { path: "src/main.swift", line: 42 }, entryKind: "file" });
  files.mockResolvedValueOnce({ kind: "ok" });
  files.mockResolvedValueOnce({ kind: "error", code: "unsupportedPath" });
  await click("Source");
  expect(show).toHaveBeenCalledExactlyOnceWith({ kind: "files", location: { path: "src/main.swift", line: 42 } });
  await click("src/other.swift:8", { metaKey: true });
  await click("Source", { metaKey: true });
  expect(files.mock.calls.map(([request]) => request)).toEqual([
    { action: "followLink", threadID: thread.id, path: "src/main.swift#L42", external: undefined },
    { action: "followLink", threadID: thread.id, path: "src/other.swift:8", external: true },
    { action: "followLink", threadID: thread.id, path: "src/main.swift#L42", external: true },
  ]);
  expect(show).toHaveBeenCalledTimes(1);
  expect(report).toHaveBeenCalledTimes(1);
});

test("inline filenames and short paths in tables are clickable without overriding explicit links", async () => {
  const { files, show } = await render([
    "| 処理 | 実装 |", "|---|---|", "| `selection-input.ts` | 選定 |",
    "| `summarization/write.ts` | 執筆 |", "| `ArticleReader.tsx` | 表示 |", "",
    "`selection-records.ts` と `editions/store.ts` と `store.ts`",
    "[`other.ts`](src/actual.ts#L4) `console.log` `process.env` `v1.2.3` `example.com`",
  ].join("\n"));
  expect(files).not.toHaveBeenCalled();
  const names = ["selection-input.ts", "summarization/write.ts", "ArticleReader.tsx",
    "selection-records.ts", "editions/store.ts", "store.ts"];
  expect(Array.from(container.querySelectorAll("a"), a => a.textContent)).toEqual([...names, "other.ts"]);
  files.mockResolvedValue({ kind: "ok" });
  for (const name of names) await click(name);
  await click("other.ts");
  expect(files.mock.calls.map(([request]) => request)).toEqual([...names, "src/actual.ts#L4"].map(path =>
    ({ action: "followLink", threadID: thread.id, path, external: undefined })));
  expect(show).not.toHaveBeenCalled();
});

test("choosing between matching files preserves the line and Command-click behavior", async () => {
  const locations = [{ path: "src/editions/store.ts", line: 12 }, { path: "src/selection/store.ts", line: 12 }];
  const { files, show } = await render("`store.ts:12`");
  files.mockResolvedValue({ kind: "linkChoices", locations });
  await click("store.ts:12");
  expect(show).not.toHaveBeenCalled();
  const choices = () => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] [data-slot="dialog-action"]'));
  expect(choices().map(button => button.textContent)).toEqual(locations.map(location => location.path));
  await act(async () => choices()[1]!.click());
  expect(show).toHaveBeenCalledExactlyOnceWith({ kind: "files", location: locations[1] });
  await click("store.ts:12", { metaKey: true });
  files.mockResolvedValue({ kind: "ok" });
  await act(async () => choices()[0]!.click());
  expect(files).toHaveBeenLastCalledWith({ action: "open", threadID: thread.id, path: locations[0]!.path });
  expect(show).toHaveBeenCalledTimes(1);
});

test("Markdown images render only returned bitmaps and linked images retain their destinations", async () => {
  const remote = "https://example.test/chart";
  const href = "https://example.test/full-size";
  const { files, workspace } = await render([
    `[![Chart](${remote})](${href}) ![](local%20chart.png)`,
    "![No inline payload](data:image/png;base64,aaaa) ![No credentials](https://user:pass@example.test/a.png)",
  ].join("\n"), "", { files: async () => ({
    kind: "markdownImage", mimeType: "image/png", bytes: new Uint8Array([1, 2, 3]),
  }) });
  const images = Array.from(container.querySelectorAll("img.hvc-chat-markdown-image"));
  expect(images.map(image => image.getAttribute("alt"))).toEqual(["Chart", "local chart.png"]);
  expect(images.map(image => image.getAttribute("src"))).toEqual(["data:image/png;base64,AQID", "data:image/png;base64,AQID"]);
  expect(files.mock.calls.map(([request]) => request)).toEqual([
    { action: "markdownImage", threadID: thread.id, href: remote },
    { action: "markdownImage", threadID: thread.id, href: "local%20chart.png" },
  ]);
  await act(async () => images[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
  expect(workspace).toHaveBeenCalledExactlyOnceWith({ action: "external", url: href });
  expect(document.querySelector('[data-slot="expanded-image"]')).toBeNull();
  expect(images[0]!.closest("button")).toBeNull();
});

test("an unlinked Markdown image opens an enlarged preview that zooms and closes", async () => {
  const { workspace } = await render("![Diagram](diagram.png)", "", { files: async () => ({
    kind: "markdownImage", mimeType: "image/png", bytes: new Uint8Array([1, 2, 3]),
  }) });
  const thumbnail = container.querySelector<HTMLImageElement>("img.hvc-chat-markdown-image")!;
  await act(async () => thumbnail.closest("button")!.click());
  const viewport = document.querySelector<HTMLElement>('[data-slot="expanded-image"]')!;
  const enlarged = viewport.querySelector("img")!;
  expect(enlarged.getAttribute("src")).toBe("data:image/png;base64,AQID");
  expect(enlarged.getAttribute("alt")).toBe("Diagram");
  expect(viewport.hasAttribute("data-zoomed")).toBe(false);
  await act(async () => enlarged.click());
  expect(viewport.hasAttribute("data-zoomed")).toBe(true);
  const fit = document.querySelector<HTMLButtonElement>('button[aria-label="Fit to screen"]')!;
  await act(async () => fit.click());
  expect(viewport.hasAttribute("data-zoomed")).toBe(false);
  expect(document.querySelector('button[aria-label="Zoom in"]')).not.toBeNull();
  await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Close image preview"]')!.click());
  expect(document.querySelector('[data-slot="expanded-image"]')).toBeNull();
  expect(workspace).not.toHaveBeenCalled();
});

test("a compact thread becomes the selected thread before running code", async () => {
  const { workspace, terminal } = await render("```sh\nprintf ready\n```", "", { compact: true });
  const run = container.querySelector<HTMLButtonElement>('button[aria-label="Run in terminal"]');
  await act(async () => run!.click());
  expect(workspace).toHaveBeenCalledExactlyOnceWith({ action: "select", threadID: thread.id });
  expect(terminal).toHaveBeenCalledExactlyOnceWith({ kind: "run", threadID: thread.id, command: "printf ready" });
  expect(workspace.mock.invocationCallOrder[0]).toBeLessThan(terminal.mock.invocationCallOrder[0]!);
});

test("read-only and pending worktree chats do not offer Run", async () => {
  const code = "```sh\nprintf ready\n```";
  await render(code, "", { thread: { importedPiSessionID: "imported" } });
  expect(container.querySelector('button[aria-label="Run in terminal"]')).toBeNull();
  await render(code, "", { thread: { location: { newWorktree: { branch: "fixture", base: "main" } } } });
  expect(container.querySelector('button[aria-label="Run in terminal"]')).toBeNull();
});

test("prose paths are clickable without looking up outside files before a click", async () => {
  const { files } = await render("See **/tmp/report.txt#L5**, or [linked label](https://example.test/path).\n\n"
    + "```text\n/tmp/code.txt\n```\n\n//server.test/note.txt", "See (~/user.md).");
  expect(anchor("/tmp/report.txt#L5")).toBeDefined();
  expect(anchor("~/user.md")).toBeDefined();
  expect(anchor("~/user.md")?.querySelector("svg")).toBeNull();
  expect(anchor("~/user.md")?.classList.contains("hvc-chat-prose-path")).toBe(true);
  expect(anchor("/tmp/code.txt")).toBeUndefined();
  expect(anchor("//server.test/note.txt")).toBeUndefined();
  expect(files).not.toHaveBeenCalled();
  files.mockResolvedValue({ kind: "ok" });
  await click("/tmp/report.txt#L5", { metaKey: true });
  await click("~/user.md");
  expect(files.mock.calls.map(([request]) => request)).toEqual([
    { action: "followLink", threadID: thread.id, path: "/tmp/report.txt#L5", external: true },
    { action: "followLink", threadID: thread.id, path: "~/user.md", external: undefined },
  ]);
});

test("background output and stop target the side chat that owns the command", async () => {
  const sideChatID = "aaaa1111-2222-3333-4444-555566667777";
  const { workspace, chat } = await render("", "", {
    compact: true, sideChatID,
    thread: { sideChats: [{ id: sideChatID, draft: "", title: "Aside", hasStarted: true,
      model: { provider: "claude", model: "fixture", endpoint: "", contextWindow: 0 } }] },
    state: { phase: "running", backgroundTasks: [
      { id: "build", label: "Build", kind: "command", outputFile: "/synthetic/build.output" },
    ] },
  });
  const row = container.querySelector(".hvc-chat-timeline")!;
  await act(async () => row.querySelector<HTMLButtonElement>('[aria-label="Stop background work"]')!.click());
  expect(workspace).toHaveBeenCalledWith({ action: "stopBackground", threadID: sideChatID });
  await act(async () => row.querySelector<HTMLButtonElement>('[aria-label="Show background work details"]')!.click());
  expect(workspace).toHaveBeenCalledWith({ action: "backgroundOutput", threadID: sideChatID, taskID: "build" });
  expect(chat).not.toHaveBeenCalled();
});

test("only a settled thread's own composer offers to un-settle it", async () => {
  const button = () => container.querySelector<HTMLButtonElement>('[data-testid="settled-banner"] button');
  await render("Done");
  expect(button()).toBeNull();
  const sideChatID = "33333333-4444-5555-6666-777788889999";
  await render("Done", "", { sideChatID, thread: { shelf: "settled", sideChats: [{ id: sideChatID, title: "Side", draft: "" }] as Thread["sideChats"] } });
  expect(button()).toBeNull();
  const { workspace } = await render("Done", "", { thread: { shelf: "settled" } });
  await act(async () => button()!.click());
  expect(workspaceRequest.parse(workspace.mock.calls[0]?.[0])).toEqual({ action: "row", threadID: thread.id, operation: "unsettle" });
});
