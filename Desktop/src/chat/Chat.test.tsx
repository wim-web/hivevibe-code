// @vitest-environment jsdom

import type { TiptapEditorHTMLElement } from "@tiptap/core";
import { editPrompt, draftText } from "../../test/prompt";
import { act, startTransition } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Conversation, ModelSettings, Project, ThreadState, Workspace } from "../domain";
import { ComposerProviderLimits } from "../providers/LimitIndicators";
import { setLanguage } from "../i18n";
import { Chat, dispatchChatShortcut, type ChatProps, type ChatRequest } from "./Chat";
import type { WorkspaceInvoke } from "../commands";
import { MessageQuotes } from "./MessageQuote";

const model: ModelSettings = { provider: "codex", model: "gpt-5", endpoint: "", contextWindow: 0 };
const thread: Conversation = { id: "thread", title: "Thread", archived: false };
const project: Project = { id: "project", path: "/synthetic/project", title: "Project", conversations: [thread] };
const workspace: Workspace = { projects: [project], model };
const idle: ThreadState = { messages: [], phase: "idle" };

let container: HTMLDivElement;
let root: Root;
let request: ReturnType<typeof vi.fn<(value: ChatRequest) => Promise<void>>>;

beforeEach(() => {
  setLanguage("en");
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  request = vi.fn(async () => {});
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

async function render(props: Partial<ChatProps> = {}) {
  await act(async () => root.render(<Chat workspace={workspace} project={project} thread={thread}
    state={idle} invoke={request} {...props} />));
}

function prompt() {
  return container.querySelector<TiptapEditorHTMLElement>('[role="textbox"][aria-label="Message"]')!;
}

async function input(element: HTMLInputElement | HTMLTextAreaElement | TiptapEditorHTMLElement, value: string, position = value.length) {
  if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)) {
    await act(async () => { editPrompt(element, value, position); });
    return;
  }
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")?.set?.call(element, value);
    element.setSelectionRange(position, position);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function key(target: EventTarget, name: string, options: KeyboardEventInit = {}) {
  await act(async () => target.dispatchEvent(new KeyboardEvent("keydown", {
    bubbles: true, cancelable: true, key: name, ...options,
  })));
}

function button(name: string, scope: ParentNode = container) {
  const found = Array.from(scope.querySelectorAll<HTMLButtonElement>("button")).find(
    (candidate) => (candidate.getAttribute("aria-label") || candidate.textContent?.trim()) === name);
  if (!found) throw new Error(`Could not find button: ${name}`);
  return found;
}

async function click(element: HTMLElement) { await act(async () => element.click()); }

function calls(action: ChatRequest["action"]) {
  return request.mock.calls.map(([value]) => value).filter((value) => value.action === action);
}

it("dismisses the selected notice in the current chat even when two warnings match", async () => {
  const warning = { type: "notice", level: "warning", text: "Delivery unconfirmed" } as const;
  await render({ sideChatID: "side", state: { ...idle, notices: [{ ...warning, id: "first" }, { ...warning, id: "second" }] } });
  const rows = container.querySelectorAll(".hvc-chat-notice");
  expect(rows).toHaveLength(2);
  await click(button("Dismiss notice", rows[1]));
  expect(calls("dismissNotice")).toEqual([{ action: "dismissNotice", threadID: thread.id, sideChatID: "side", noticeID: "second" }]);
});

describe("background work in chat", () => {
  const task = { id: "build", kind: "command", label: "Build", command: "npm run build",
    outputFile: "/private/build.output" } as const;

  it("sends a normal message once only background work remains", async () => {
    const state: ThreadState = { phase: "running", inputMode: "background", backgroundTasks: [task],
      messages: [{ id: "a", role: "assistant", text: "Build started." }] };
    await render({ state, followUp: "queue", onStopBackgroundWork: vi.fn() });
    expect(container.textContent).toContain("Running in the background");
    expect(container.textContent).not.toContain("Thinking");
    expect(button("Stop background work")).toBeDefined();
    await input(prompt(), "How long?");
    await click(button("Send message"));
    expect(calls("send")).toMatchObject([{ text: "How long?", mode: "send" }]);
  });

  it("shows details and stops just the background work while the turn continues", async () => {
    const onStopBackgroundWork = vi.fn();
    const onReadBackgroundOutput = vi.fn(async () => ({ type: "output" as const, text: "Compiling..." }));
    const props = { onStopBackgroundWork, onReadBackgroundOutput };
    const state: ThreadState = { ...idle, phase: "running", backgroundTasks: [{ ...task, startedAt: Date.now() - 65000 }] };
    await render({ state, ...props });
    const row = container.querySelector(".hvc-chat-timeline")!;
    expect(row.textContent).toContain("Build");
    await click(button("Stop background work", row));
    expect(onStopBackgroundWork).toHaveBeenCalledOnce();
    expect(request).not.toHaveBeenCalled();
    await click(button("Show background work details", row));
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("npm run build");
    expect(dialog.textContent).toContain("Running · 1m");
    expect(dialog.textContent).toContain("Compiling...");
    expect(dialog.textContent).not.toContain(task.outputFile);
    expect(onReadBackgroundOutput).toHaveBeenCalledWith(task.id);

    await render({ ...props, state: { ...state, phase: "idle" } });
    expect(document.querySelector('[role="dialog"]')).toBe(dialog);
    expect(button("Show background work details").closest(".hvc-chat-dock")).not.toBeNull();
    await click(button("Stop background work", dialog));
    expect(onStopBackgroundWork).toHaveBeenCalledTimes(2);
    await render({ ...props, state: { ...state, backgroundTasks: [] } });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(container.querySelector('[aria-label="Stop background work"]')).toBeNull();
    await render({ ...props, state });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("lists multiple tasks in Japanese and keeps stop failures visible", async () => {
    setLanguage("ja");
    const state: ThreadState = { ...idle, backgroundTasks: [
      { ...task, outputFile: undefined }, { id: "watch", kind: "monitor", label: "Watch", outputFile: undefined },
    ] };
    await render({ state, onStopBackgroundWork: async () => { throw new Error("停止失敗"); } });
    const dock = container.querySelector(".hvc-chat-dock")!;
    expect(dock.textContent).toContain("2件");
    await click(button("バックグラウンド作業を停止", dock));
    expect(container.textContent).toContain("停止失敗");
    await click(button("バックグラウンド作業の詳細を表示", dock));
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("Watch");
    expect(dialog.textContent).toContain("npm run build");
  });
});

describe("chat composer", () => {
  it("places model and permission pickers in the draft and thread composer rows", async () => {
    const controls = {
      modelPicker: <span data-testid="model-picker" />,
      permissionPicker: <span data-testid="permission-picker" />,
      workspacePicker: <span data-testid="workspace-picker" />,
    };
    await render({ ...controls, thread: { ...thread, isDraft: true } });
    expect(container.querySelector("[data-testid='model-picker']")?.closest(".hvc-chat-composer-controls")).not.toBeNull();
    expect(container.querySelector("[data-testid='permission-picker']")?.closest(".hvc-chat-context-actions")).not.toBeNull();
    expect(container.querySelector("[data-testid='workspace-picker']")?.closest(".hvc-chat-workspace-picker")).not.toBeNull();

    await render({ ...controls, thread: { ...thread, isDraft: false }, state: {
      ...idle, messages: [{ id: "first", role: "user", text: "hello" }],
    } });
    expect(container.querySelector("[data-testid='model-picker']")?.closest(".hvc-chat-composer-controls")).not.toBeNull();
    expect(container.querySelector("[data-testid='permission-picker']")?.closest(".hvc-chat-composer-actions")).not.toBeNull();
  });

  it("persists the draft and submits once after composition ends", async () => {
    await render();
    expect(document.activeElement).toBe(prompt());
    await act(async () => prompt().dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
    await input(prompt(), "日本語");
    await key(prompt(), "Enter", { isComposing: true });
    expect(calls("send")).toEqual([]);
    await act(async () => prompt().dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "日本語" })));
    await key(prompt(), "Enter", { shiftKey: true });
    expect(calls("send")).toEqual([]);
    await key(prompt(), "Enter");
    expect(calls("draft").at(-1)).toMatchObject({ text: "日本語\n" });
    expect(calls("send")).toEqual([expect.objectContaining({ text: "日本語", threadID: thread.id, mode: "send" })]);
    expect(draftText(prompt())).toBe("");
  });

  it("keeps unsent text when a submission fails and allows retry", async () => {
    request.mockImplementation(async (value) => {
      if (value.action === "send") throw new Error("Connection failed");
    });
    await render({ thread: { ...thread, composerText: "Previous draft" } });
    await click(button("Send message"));
    expect(container.textContent).toContain("Connection failed");
    expect(draftText(prompt())).toBe("Previous draft");
    request.mockResolvedValue(undefined);
    await click(button("Send message"));
    expect(calls("send")).toHaveLength(2);
    expect(draftText(prompt())).toBe("");
  });

  it("moves the first worktree message and attachments out of the editor until returning to the draft", async () => {
    const file = { id: "file", name: "notes.txt", payload: { mimeType: "text/plain" as const, data: "eA==" } };
    const draft = { ...thread, isDraft: true, composerText: "New search", composerAttachments: [file],
      location: { newWorktree: { branch: "feature/search", base: "main" } } };
    const sent = Promise.withResolvers<void>();
    const onWorktreeAction = vi.fn();
    request.mockImplementation(async req => { if (req.action === "send") await sent.promise; });
    await render({ thread: draft });
    await click(button("Send message"));
    expect(calls("send")[0]).toMatchObject({ text: draft.composerText, attachments: [file] });
    expect(draftText(prompt())).toBe("");
    expect(prompt().querySelector("[data-slot='context-chip']")).toBeNull();

    const launch = { id: "first", prompt: draft.composerText, stage: "createCheckout" as const };
    const state: ThreadState = { ...idle, phase: "starting" };
    await render({ thread: { ...draft, worktreeLaunch: launch }, state, onWorktreeAction });
    await act(async () => sent.resolve());
    expect(container.querySelectorAll(".hvc-chat-message.is-user")).toHaveLength(1);
    expect(container.querySelector(".hvc-chat-user-bubble")?.textContent).toContain("New search");
    expect(button("Preview notes.txt")).toBeTruthy();
    expect(container.querySelector(".hvc-chat-worktree")?.textContent).toContain("feature/search");
    expect(container.querySelector(".hvc-chat-timeline [role=status]")?.textContent).toBe("Creating worktree…");
    expect(container.textContent).not.toContain("Connecting…");
    const checkout = { path: "/worktree", branch: "feature/search", head: "", owner: "", shared: ["node_modules"] };
    await render({ thread: { ...draft, worktreeLaunch: { ...launch, checkout } }, state, onWorktreeAction });
    expect(container.querySelector(".hvc-chat-timeline [role=status]")?.textContent).toBe("Sharing dependencies and other ignored files…");
    expect(draftText(prompt())).toBe("");
    expect(prompt().getAttribute("aria-readonly")).toBe("true");
    expect(calls("draft")).toEqual([]);
    await click(button("Return to draft"));
    expect(onWorktreeAction).toHaveBeenCalledWith("cancel");
    await render({ thread: draft });
    expect(draftText(prompt())).toBe("New search");
    expect(prompt().textContent).toContain("notes.txt");
  });

  it("shows one worktree status and one set of recovery actions across launch stages", async () => {
    const onWorktreeAction = vi.fn();
    const launch = { id: "receipt", prompt: "Run tests", stage: "openThread" as const };
    const draft = { ...thread, isDraft: true, composerText: launch.prompt };
    await render({ thread: { ...draft, worktreeLaunch: launch }, state: { ...idle, phase: "starting" }, onWorktreeAction });
    expect(container.textContent).toContain("Opening thread…");
    const sending = { ...launch, stage: "sendPrompt" as const };
    const failure = "Connection failed";
    await render({ thread: { ...draft, worktreeLaunch: { ...sending, failure } },
      state: { ...idle, phase: "failed", error: failure }, onWorktreeAction });
    expect(container.querySelectorAll("[role=alert]")).toHaveLength(1);
    expect(container.querySelector("[role=alert]")?.textContent).toBe(failure);
    expect(draftText(prompt())).toBe("");
    await click(button("Retry"));
    await click(button("Work locally"));
    await click(button("Return to draft"));
    expect(onWorktreeAction.mock.calls).toEqual([["retry"], ["workLocally"], ["cancel"]]);
    const recording: ThreadState = { phase: "running", messages: [
      { id: "msg", role: "user", text: "Run tests", submissionID: launch.id },
    ] };
    await render({ thread: { ...draft, worktreeLaunch: sending }, state: recording, onWorktreeAction });
    expect(container.textContent).toContain("Sending first message…");
    expect(container.querySelectorAll(".hvc-chat-message.is-user")).toHaveLength(1);
    expect(container.textContent).not.toContain("Thinking");
    await render({ thread: { ...thread, isDraft: false }, state: recording });
    expect(container.querySelector(".hvc-chat-worktree")).toBeNull();
    expect(container.textContent).toContain("Thinking");
    expect(draftText(prompt())).toBe("");
    expect(prompt().hasAttribute("aria-readonly")).toBe(false);
  });

  it("restores an optimistic draft if the launched turn fails before recording it", async () => {
    const draft = { ...thread, composerText: "Keep until accepted" };
    await render({ thread: draft });
    await click(button("Send message"));
    expect(draftText(prompt())).toBe("");
    await render({ thread: draft, state: { ...idle, phase: "starting", turnID: "new-turn" } });
    await render({ thread: draft, state: { ...idle, phase: "failed", error: "Cannot connect" } });
    expect(draftText(prompt())).toBe("Keep until accepted");
    expect(button("Retry")).toBeTruthy();
  });

  it("keeps a follow-up typed while the first message is connecting", async () => {
    const first = { ...thread, isDraft: true, composerText: "最初の依頼" };
    await render({ thread: first });
    await key(prompt(), "Enter");
    await render({ thread: first, state: { ...idle, phase: "starting" } });
    await input(prompt(), "追加の");
    const running: ThreadState = { ...idle, phase: "running" };
    await render({ thread: { ...first, composerSubmission: { id: "first" } }, state: running });
    expect(draftText(prompt())).toBe("追加の");
    expect(prompt().hasAttribute("aria-readonly")).toBe(false);
    await act(async () => { prompt().editor!.commands.insertContent("依頼"); });
    await render({ thread: { ...thread, composerText: "追加の" }, state: { ...running, messages: [
      { id: "one", role: "user", text: "最初の依頼", submissionID: "first" },
    ] } });
    expect(draftText(prompt())).toBe("追加の依頼");
    expect(calls("send")).toHaveLength(1);
  });

  it("does not flash a stale saved draft while a newer edit is waiting", async () => {
    let release: (() => void) | undefined;
    request.mockImplementation(async (value) => {
      if (value.action === "draft" && value.text === "old") {
        await new Promise<void>((resolve) => { release = resolve; });
      }
    });
    await render();
    await input(prompt(), "old");
    await input(prompt(), "");
    await render({ thread: { ...thread, composerText: "old" } });
    expect(draftText(prompt())).toBe("");
    await act(async () => { release?.(); });
    expect(calls("draft").at(-1)).toMatchObject({ text: "" });
  });

  it("keeps the current text when a save completes before React finishes rendering the edit", async () => {
    const { flushComposerEdits } = await import("./useDraft");
    await render();
    const editor = prompt().editor!;
    await act(async () => {
      startTransition(() => { editor.commands.insertContent("書きかけ"); });
      flushSync(() => {});
      expect(draftText(prompt())).toBe("書きかけ");
      await flushComposerEdits();
      flushSync(() => {});
      expect(draftText(prompt())).toBe("書きかけ");
      editor.commands.insertContent("の文章");
    });
    expect(draftText(prompt())).toBe("書きかけの文章");
  });

  it("ignores an older deletion when the latest edit matches the original text", async () => {
    const { flushComposerEdits } = await import("./useDraft");
    const original = { ...thread, composerText: "文章" };
    let revision = 10;
    const invoke = async () => ({ draftRevision: ++revision });
    await render({ thread: original, revision, invoke });
    await input(prompt(), "");
    await input(prompt(), "文章");
    await act(async () => flushComposerEdits());
    expect(revision).toBe(12);
    await render({ thread, revision: 11, invoke });
    expect(draftText(prompt())).toBe("文章");
    await render({ thread: original, revision: 12, invoke });
    await render({ thread: { ...thread, composerText: "別のウィンドウから" }, revision: 13, invoke });
    expect(draftText(prompt())).toBe("別のウィンドウから");
  });

  it("keeps the active IME and caret when the timeline appears before the saved draft arrives", async () => {
    await render({ thread: { ...thread, isDraft: true } });
    const field = prompt();
    await input(field, "続きを", 2);
    expect(calls("draft").at(-1)).toMatchObject({ text: "続きを" });
    await act(async () => field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
    const state: ThreadState = { phase: "running", messages: [{ id: "one", role: "user", text: "Previous" }] };
    await render({ state });
    expect(prompt()).toBe(field);
    expect(document.activeElement).toBe(field);
    const node = field.querySelector("p")!.firstChild as Text;
    await act(async () => {
      node.insertData(2, "のぶん");
      document.getSelection()!.collapse(node, 5);
      field.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertCompositionText", data: "のぶん", isComposing: true }));
    });
    await render({ thread: { ...thread, composerText: "続きを" }, state });
    await key(field, "Enter", { isComposing: true });
    await act(async () => {
      node.replaceData(2, 3, "の文章");
      document.getSelection()!.collapse(node, 5);
      field.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "の文章" }));
    });
    await act(async () => { field.editor!.commands.insertContent("だけ"); });
    expect(draftText(field)).toBe("続きの文章だけを");
    expect(calls("send")).toHaveLength(0);
  });

  it("queries file mentions and replaces a partial word at the caret", async () => {
    const files = vi.fn(async () => [{ kind: "file" as const, name: "main.swift", path: "src/main.swift" }]);
    await render({ onFindFiles: files });
    await input(prompt(), "Open @maiZZ please", 9);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 130)); });
    expect(files).toHaveBeenCalledWith("mai");
    expect(document.getElementById(prompt().getAttribute("aria-activedescendant")!)?.textContent).toContain("main.swift");
    await key(prompt(), "Tab");
    expect(draftText(prompt())).toBe("Open [main.swift](src/main.swift) please");
    expect(prompt().querySelector("[data-composer-mention-chip]")?.textContent).toBe("main.swift");
    expect(calls("send")).toHaveLength(0);
  });

  it("offers issues after #, inserts one as a chip, and hides IPC details when the search fails", async () => {
    const find = vi.fn(async () => [{ kind: "issue" as const, number: 30, title: "Broken link", url: "https://github.com/acme/app/issues/30", state: "Open" }]);
    const onExternalLink = vi.fn();
    await render({ onFindGithubItems: find, onExternalLink });
    await input(prompt(), "Fix #30");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 130)); });
    expect(find).toHaveBeenCalledWith("30");
    expect(document.getElementById(prompt().getAttribute("aria-activedescendant")!)?.textContent).toContain("#30 Broken link");
    await key(prompt(), "Tab");
    expect(draftText(prompt())).toBe("Fix [#30 Broken link](https://github.com/acme/app/issues/30) ");
    const chip = prompt().querySelector<HTMLElement>('[data-slot="context-chip"]')!;
    expect(chip.textContent).toBe("#30 Broken link");
    await click(chip);
    expect(onExternalLink).toHaveBeenCalledWith("https://github.com/acme/app/issues/30", undefined);

    find.mockRejectedValueOnce(new Error("Error invoking remote method 'hvc:github': Error: Host unavailable"));
    await input(prompt(), "Then fix #31");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 130)); });
    expect(document.body.textContent).toContain("Host unavailable");
    expect(document.body.textContent).not.toContain("hvc:github");
  });

  it("round trips file tokens before emoji, newlines and another file without changing their paths", async () => {
    const { editorPosition, promptText } = await import("./promptDocument");
    const { serializeFileMention } = await import("../files/links");
    const source = serializeFileMention("src/a_[b] (c) & #11.ts");
    const other = serializeFileMention("日本語/🐋.md");
    const draft = source + " 🐳\n\n" + other + " end";
    await render({ thread: { ...thread, composerText: draft } });
    expect(draftText(prompt())).toBe(draft);
    expect(prompt().querySelectorAll("[data-composer-mention-chip]")).toHaveLength(2);
    const { doc } = prompt().editor!.state;
    for (const prefix of ["", source, source + " 🐳", source + " 🐳\n", source + " 🐳\n\n", draft]) {
      expect(promptText(doc, editorPosition(doc, prefix.length))).toEqual(prefix);
    }
    await key(prompt(), "Enter");
    expect(calls("send").at(-1)).toMatchObject({ text: draft, attachments: [] });
  });

  it("treats arbitrary links, code-like text and malformed local paths as plain draft text", async () => {
    const draft = "[take](../file.md) [external](https://example.test) [x.ts](src/%zz) [x](hvc://thread/bad) $HOME";
    await render({ thread: { ...thread, composerText: draft } });
    expect(draftText(prompt())).toEqual(draft);
    expect(prompt().querySelector("[data-node-view-wrapper]")).toBeNull();
  });

  it("highlights references only when the selection includes the chip, including after undo", async () => {
    const attachment = { id: "8c20d22e-47a9-4925-a459-85f17a19395d", name: "notes.txt",
      payload: { mimeType: "text/plain" as const, data: "eA==" } };
    await render({ thread: { ...thread, composerText: "Notes", composerAttachments: [attachment] } });
    const editor = prompt().editor!;
    const chipHighlight = () => prompt().querySelector(".composer-chip-range-selected");
    await act(async () => { editor.commands.setTextSelection({from: 2, to: 7}); });
    expect(chipHighlight()).toBeNull();
    await act(async () => { editor.commands.selectAll(); });
    expect(chipHighlight()?.textContent).toContain("notes.txt");
    await act(async () => { editor.commands.deleteSelection(); });
    expect(chipHighlight()).toBeNull();
    await act(async () => { editor.commands.undo(); });
    expect(chipHighlight()?.textContent).toContain("notes.txt");
    expect(draftText(prompt())).toBe("Notes");
    await act(async () => { editor.commands.setTextSelection(7); });
    expect(chipHighlight()).toBeNull();
  });

  it("keeps deletion separate from typing when undo is pressed quickly", async () => {
    await render();
    const editor = prompt().editor!;
    await act(async () => { editor.commands.insertContent("hello"); });
    await act(async () => { editor.commands.deleteRange({from: 5, to: 6}); });
    expect(draftText(prompt())).toBe("hell");
    await act(async () => { editor.commands.undo(); });
    expect(draftText(prompt())).toBe("hello");
    await act(async () => { editor.commands.undo(); });
    expect(draftText(prompt())).toBe("");
  });

  it("selects multiple messages, cancels, and opens one new draft without sending", async () => {
    const state: ThreadState = { ...idle, messages: [
      { id: "one", role: "user", text: "first" }, { id: "skip", role: "assistant", text: "looking", isProgress: true },
      { id: "two", role: "assistant", text: "second" },
    ] };
    const invoke = vi.fn<WorkspaceInvoke>(async () => ({
      type: "quoted", threadID: "fresh", attachmentIDs: ["f1", "f2"], title: "New thread",
    }));
    const openThread = vi.fn();
    await act(async () => root.render(<MessageQuotes workspace={workspace} invoke={invoke} openThread={openThread} report={vi.fn()}>
      <Chat workspace={workspace} project={project} thread={{ ...thread, composerText: "Keep me" }} state={state} invoke={request} />
    </MessageQuotes>));
    await click(button("Quote"));
    await click(button("Select multiple", document));
    expect(container.querySelectorAll(".hvc-quote-check")).toHaveLength(2);
    expect(container.textContent).toContain("1 selected");
    await click(button("Cancel selection"));
    expect(draftText(prompt())).toBe("Keep me");
    await click(button("Quote"));
    await click(button("Select multiple", document));
    await click(container.querySelector<HTMLElement>(".hvc-chat-markdown p")!);
    expect(container.textContent).toContain("2 selected");
    await click(button("New thread"));
    expect(invoke).toHaveBeenCalledExactlyOnceWith({ action: "quoteMessages", threadID: thread.id, messageIDs: ["one", "two"], targetID: null });
    expect(openThread).toHaveBeenCalledExactlyOnceWith("fresh");
    expect(container.querySelector(".hvc-quote-check")).toBeNull();
    expect(calls("send")).toHaveLength(0);
    await click(button("Quote"));
    await click(button("Start a new thread", document));
    expect(invoke).toHaveBeenLastCalledWith({ action: "quoteMessages", threadID: thread.id, messageIDs: ["one"], targetID: null });
    expect(openThread).toHaveBeenCalledTimes(2);
  });

  it("offers quotes for user and assistant messages and keeps quote cards separate from editable text", async () => {
    const one = { id: "one", name: "Quote · Autosave · Assistant", messageQuote: { threadID: "other", messageID: "reply" },
      payload: { mimeType: "text/plain" as const, data: btoa("800ms") } };
    const two = { ...one, id: "two", name: "Quote · Other · You", messageQuote: { threadID: "other", messageID: "next" } };
    const state: ThreadState = { ...idle, messages: [
      { id: "prompt", role: "user", text: "when?" }, { id: "reply", role: "assistant", text: "now" },
    ] };
    await act(async () => root.render(<MessageQuotes workspace={workspace} invoke={vi.fn()} openThread={vi.fn()} report={vi.fn()}>
      <Chat workspace={workspace} project={project} thread={{ ...thread, composerText: "Notes", composerAttachments: [one, two] }}
        state={state} invoke={request} />
    </MessageQuotes>));
    expect(container.querySelectorAll(".hvc-chat-message-actions button[draggable=true]")).toHaveLength(2);
    expect(button("Preview " + one.name).textContent).toContain("800ms");
    expect(draftText(prompt())).toBe("Notes");
    await click(button("Remove " + two.name));
    expect(calls("draft").at(-1)).toMatchObject({ text: "Notes", attachments: [one] });
    await input(prompt(), "implement");
    await key(prompt(), "Enter");
    expect(calls("send").at(-1)).toMatchObject({ text: "implement", attachments: [one] });
  });

  it("deletes and restores an attachment chip with the rest of the draft", async () => {
    const reference = { id: "8c20d22e-47a9-4925-a459-85f17a19395d", name: "Side chat: Draft",
      payload: { mimeType: "text/plain" as const, data: "eA==" }, sideChatReference: true };
    await render({ thread: { ...thread, composerText: "Notes", composerAttachments: [reference] } });
    expect(prompt().querySelector("[data-node-view-wrapper]")?.textContent).toContain("Draft");
    const editor = prompt().editor!;
    await act(async () => { editor.chain().selectAll().deleteSelection().run(); });
    expect(calls("draft").at(-1)).toMatchObject({ text: "", attachments: [] });
    await act(async () => { editor.commands.undo(); });
    expect(calls("draft").at(-1)).toMatchObject({ text: "Notes", attachments: [reference] });
    expect(prompt().querySelector("[data-node-view-wrapper]")?.textContent).toContain("Draft");
    await key(prompt(), "Enter");
    expect(calls("send").at(-1)).toMatchObject({ text: "Notes", attachments: [reference] });
    await act(async () => { editor.commands.undo(); });
    expect(draftText(prompt())).toBe("");
  });

  it("shows the parent context before the first side chat message", async () => {
    await render({ sideChatID: "aside", compact: true, thread: { ...thread, title: "Original discussion",
      sideChats: [{ id: "aside", draft: "", title: "Aside", model, hasStarted: false }] } });
    const timeline = container.querySelector(".hvc-chat-timeline");
    expect(timeline?.textContent).toContain("Context from");
    expect(timeline?.textContent).toContain("Original discussion");
    expect(timeline?.querySelector(".hvc-chat-empty")).toBeNull();
  });

  it("keeps the highlighted completion through select and keyup before accepting /model", async () => {
    const open = vi.fn();
    await render({ onModelPicker: open, state: { ...idle, commands: [
      { source: "skill", name: "mosaic", description: "A sample command" },
    ] } });
    await input(prompt(), "/mo");
    const active = () => document.getElementById(prompt().getAttribute("aria-activedescendant")!)?.textContent;
    const arrow = async (name: string) => {
      await key(prompt(), name);
      await act(async () => {
        document.dispatchEvent(new Event("selectionchange"));
        prompt().dispatchEvent(new KeyboardEvent("keyup", { key: name, bubbles: true }));
      });
    };
    expect(active()).toContain("/model");
    await arrow("ArrowDown");
    expect(active()).toContain("mosaic");
    await arrow("ArrowUp");
    expect(active()).toContain("/model");
    await key(prompt(), "Tab");
    expect(open).toHaveBeenCalledOnce();
    expect(calls("send")).toHaveLength(0);
  });

  it.each(["/skill:review-ch", "$review-ch", "$変更"])("uses the display name for %s, keeping the same skill token", async query => {
    await render({ state: { ...idle, commands: [
      { source: "skill", name: "skill:review-changes", displayName: "変更を確認", scope: "user" },
      { source: "skill", name: "skill:other", description: "r e v i e w - c h, 変 更" },
    ] } });
    await input(prompt(), query);
    const active = document.getElementById(prompt().getAttribute("aria-activedescendant")!);
    expect(active?.textContent).toContain("変更を確認");
    expect(active?.parentNode?.querySelectorAll('[role="option"]')).toHaveLength(1);
    await key(prompt(), "Tab");
    expect(prompt().querySelector("[data-node-view-wrapper]")?.textContent).toBe("変更を確認");
    expect(draftText(prompt())).toBe("$review-changes ");
    expect(calls("send")).toHaveLength(0);
  });

  it("decorates a restored skill after commands arrive without moving the caret to the end", async () => {
    const draft = { ...thread, composerText: "$review next" };
    await render({ thread: draft });
    await act(async () => { prompt().editor!.commands.setTextSelection(10); });
    await render({ thread: draft, state: { ...idle, commands: [
      { source: "skill", name: "skill:review", displayName: "Review Changes" },
    ] } });
    expect(prompt().querySelector("[data-node-view-wrapper]")?.textContent).toBe("Review Changes");
    expect(draftText(prompt())).toBe("$review next");
    expect(prompt().editor!.state.selection.from).toBe(4);
  });

  it("arms /clear and submits the next prompt with a fresh session", async () => {
    await render({ state: { ...idle, messages: [{ id: "first", role: "user", text: "initial message" }] } });
    await input(prompt(), "/clear");
    await key(prompt(), "Enter");
    expect(calls("send")).toHaveLength(0);
    expect(container.textContent).toContain("The next message starts a fresh session.");
    await input(prompt(), "Hello again");
    await key(prompt(), "Enter");
    expect(calls("send")).toEqual([expect.objectContaining({ text: "Hello again", newSession: true })]);
  });

  it("routes a /btw question to its side chat", async () => {
    const start = vi.fn(async () => {});
    await render({ onSideChat: start, state: { ...idle, messages: [{ id: "first", role: "user", text: "hello" }] } });
    await input(prompt(), "/btw why does it do this?");
    await key(prompt(), "Enter");
    expect(start).toHaveBeenCalledWith("why does it do this?", []);
    expect(calls("send")).toHaveLength(0);
  });

  it("lets workspace keybindings route alternate send and find to the active chat", async () => {
    await render({ managedShortcuts: true, state: { ...idle, phase: "running", inputMode: "steer" } });
    await input(prompt(), "Wait for the remapped shortcut.");
    await key(prompt(), "Enter", { metaKey: true });
    expect(calls("send")).toHaveLength(0);
    await act(async () => expect(dispatchChatShortcut("sendAlternate")).toBe(true));
    expect(calls("send")).toEqual([expect.objectContaining({ mode: "queue" })]);
    await key(window, "f", { metaKey: true });
    expect(container.querySelector(".hvc-chat-find")).toBeNull();
    await act(async () => expect(dispatchChatShortcut("find")).toBe(true));
    expect(container.querySelector(".hvc-chat-find")).not.toBeNull();
  });

  it("lets the configured opposite Enter stroke reach the workspace before splitting a paragraph", async () => {
    const { compiledDefaults } = await import("../keys/config");
    const { dispatchKeybinding } = await import("../keys/useKeybindings");
    const listen = (event: KeyboardEvent) => dispatchKeybinding(event, compiledDefaults, {
      context: { turnRunning: true, platform: "Mac" },
      onCommand: command => command === "composer.sendAlternate" && dispatchChatShortcut("sendAlternate"),
    });
    await render({ managedShortcuts: true, state: { ...idle, phase: "running", inputMode: "steer" } });
    document.addEventListener("keydown", listen);
    try {
      await input(prompt(), "Queue this");
      await key(prompt(), "Enter", { metaKey: true });
      expect(calls("send")).toEqual([expect.objectContaining({ mode: "queue", text: "Queue this" })]);
      expect(draftText(prompt())).toBe("");
    } finally { document.removeEventListener("keydown", listen); }
  });

  it("keeps long queues in the timeline with the pending editor's cancel action", async () => {
    const queuedMessages = Array.from({ length: 4 }, (_, index) => ({ id: "q" + index, text: "Pending " + index }));
    await render({ thread: { ...thread, isDraft: false, queuedMessages }, state: { ...idle, queuePaused: true } });
    const rows = () => container.querySelectorAll(".hvc-chat-timeline .hvc-chat-queue ol > li");
    expect(rows()).toHaveLength(2);
    await click(button("Show all 4 queued"));
    expect(rows()).toHaveLength(4);
    await click(button("Edit queued message", rows()[3]!));
    expect(draftText(prompt())).toBe("Pending 3");
    await click(button("Cancel editing queued message"));
    expect(calls("endQueueEdit").at(-1)).toMatchObject({ queuedID: "q3" });
    await click(button("Show fewer"));
    await click(button("Resume thread"));
    expect(calls("resume")).toHaveLength(1);
  });

  it.each([
    ["en", "Sending…", "Accepted · Waiting for the agent", "Send now"],
    ["ja", "送信中…", "受付済み・エージェントの処理待ち", "今すぐ送信"],
  ] as const)("only offers queue actions on waiting rows (%s)", async (language, sending, accepted, sendNow) => {
    setLanguage(language);
    const queuedMessages = ["a", "b", "c"].map(id => ({ id, text: id }));
    await render({ thread: { ...thread, queuedMessages }, state: { ...idle, phase: "running", inputMode: "steer",
      queueDelivery: { a: "sending", b: "accepted" } } });
    const rows = container.querySelectorAll(".hvc-chat-queue ol > li");
    for (const [index, label] of [sending, accepted].entries()) {
      expect(rows[index]!.getAttribute("aria-label")).toBe(label);
      expect(rows[index]!.querySelector('[role="status"]')?.textContent).toBe(label);
      expect(rows[index]!.querySelector("button")).toBeNull();
    }
    await click(button(sendNow, rows[2]!));
    expect(calls("queueSendNow")).toEqual([expect.objectContaining({ queuedID: "c" })]);
  });

  it("queues or steers follow-ups and scopes side chat drafts separately", async () => {
    await render({ state: { ...idle, phase: "running", inputMode: "steer" } });
    await input(prompt(), "This is a follow-up.");
    await key(prompt(), "Enter", { metaKey: true });
    expect(calls("send")).toEqual([expect.objectContaining({ mode: "queue" })]);
    await input(prompt(), "Steer instead.");
    await key(prompt(), "Enter");
    expect(calls("send").at(-1)).toMatchObject({ mode: "steer" });
    await render({ sideChatID: "side", thread: { ...thread, sideChats: [
      { id: "side", draft: "Saved side draft", title: "Aside", model, hasStarted: true },
    ] } });
    expect(draftText(prompt())).toBe("Saved side draft");
    await input(prompt(), "New side draft");
    expect(calls("draft").at(-1)).toMatchObject({ threadID: "thread", sideChatID: "side", text: "New side draft" });
  });

  it("keeps the draft and hides IPC details if delivery starts before the edit lock", async () => {
    await render({ thread: { ...thread, composerText: "Draft", queuedMessages: [{ id: "a", text: "Pending" }] } });
    request.mockRejectedValueOnce(new Error("Error invoking remote method 'hvc:chat': Error: This message can no longer be edited."));
    await click(button("Edit queued message"));
    expect(draftText(prompt())).toBe("Draft");
    expect(container.textContent).toContain("This message can no longer be edited.");
    expect(container.textContent).not.toContain("hvc:chat");
  });

  it("locks a queued edit, saves it, and returns to the main draft", async () => {
    await render({ thread: { ...thread, composerText: "Main draft", queuedMessages: [{ id: "queued", text: "Pending" }] } });
    await click(button("Edit queued message"));
    expect(draftText(prompt())).toBe("Pending");
    await input(prompt(), "Revised");
    await click(button("Update queued message"));
    expect(request.mock.calls.map(([value]) => value.action)).toEqual(["beginQueueEdit", "queueEdit", "endQueueEdit"]);
    expect(calls("queueEdit")).toEqual([expect.objectContaining({ text: "Revised", queuedID: "queued" })]);
    expect(draftText(prompt())).toBe("Main draft");
  });

  it("drops and sends a ZIP on its own after the copy is ready", async () => {
    const storedFile = { key: crypto.randomUUID() + ".zip", sizeBytes: 5 };
    const storeAttachment = vi.fn(async () => storedFile);
    await render({ storeAttachment });
    const file = new File([new Uint8Array([80, 75, 3, 4, 0])], "archive.zip", { type: "application/zip" });
    await act(async () => {
      const drop = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(drop, "dataTransfer", { value: { files: [file], types: ["Files"], getData: () => "" } });
      prompt().closest("[data-composer-surface]")!.dispatchEvent(drop);
      await vi.waitFor(() => expect(storeAttachment).toHaveBeenCalled());
    });
    expect(storeAttachment).toHaveBeenCalledWith(file);
    expect(button("Attached file, archive.zip, 1 KB")).toBeTruthy();
    await click(button("Send message"));
    expect(calls("send").at(-1)).toMatchObject({ text: "", attachments: [{ name: file.name, storedFile }] });
  });

  it("attaches a large paste and previews and removes the attachment", async () => {
    await render();
    const text = "sample\n".repeat(5_000);
    await act(async () => {
      const paste = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(paste, "clipboardData", { value: { files: [], getData: () => text } });
      prompt().dispatchEvent(paste);
      expect(paste.defaultPrevented).toBe(true);
    });
    expect(draftText(prompt())).toBe("");
    expect(calls("draft").at(-1)).toMatchObject({ attachments: [expect.objectContaining({ name: "Pasted text" })] });
    expect(prompt().querySelector('[data-slot="context-chip-label"]')?.textContent).toBe("Pasted text");
    await click(button("Attached file, Pasted text, 35 KB"));
    expect(document.querySelector('[role="dialog"] pre')?.textContent).toBe(text);
    await click(button("Remove from Draft", document));
    expect(calls("draft").at(-1)).toMatchObject({ attachments: [] });
  });
});

describe("transcript and requests", () => {
  it("centers handoffs outside the user bubble and names both ends, including previous accounts", async () => {
    const models = [{ id: "opus", name: "Opus 5.5" }];
    await render({
      workspace: { ...workspace, providers: { "claude:work": { displayName: "Work Claude" } } },
      providerEntries: [{ id: "claude", name: "Claude", models }, { id: "claude:work", name: "Claude", models }],
      state: { ...idle, messages: [{ id: "first", role: "user", text: "next", handoffs: [
        { fromProvider: "codex", fromModel: "old-model", provider: "claude", model: "opus" },
        { fromProvider: "claude", fromModel: "opus", provider: "claude:work", model: "opus" },
      ] }] },
    });
    const rows = container.querySelectorAll(".hvc-chat-timeline-entry > div");
    expect(rows[0]?.textContent).toBe("Context handoff, old-model → Opus 5.5");
    expect(rows[1]?.textContent).toBe("Context handoff, Claude · Opus 5.5 → Work Claude · Opus 5.5");
    expect(rows[1]?.nextElementSibling?.getAttribute("data-message-id")).toBe("first");
    setLanguage("ja");
    await render({ state: { ...idle, messages: [{ id: "next", role: "user", text: "続き",
      handoffs: [{ provider: "codex", model: "gpt-6.2-sol" }] }] } });
    expect(container.textContent).toContain("コンテキストの引き継ぎ、Codex → gpt-6.2-sol");
  });

  it("renders GFM, opens references, and runs only completed shell fences on demand", async () => {
    const run = vi.fn(async () => {});
    const open = vi.fn();
    await render({
      onRunCode: run, onFileLink: open, state: { ...idle, messages: [{
        id: "answer", role: "assistant", text: [
          "## Result", "", "| Name | Status |", "| ---- | ------ |", "| demo | OK |", "",
          "- [x] Done", "", "[source](src/main.swift#L12)", "", "[unsafe](javascript:bad)", "",
          "```sh", "printf hello", "```",
        ].join("\n"),
      }], partial: "```bash\nprintf still-streaming" },
    });
    expect(container.querySelector("table td")?.textContent).toBe("demo");
    expect(container.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(true);
    expect(container.querySelector('a[href^="javascript"]')).toBeNull();
    await click(container.querySelector("a.hvc-chat-file-link")!);
    expect(open).toHaveBeenCalledWith({ path: "src/main.swift", line: 12 }, "src/main.swift#L12", undefined);
    expect(run).not.toHaveBeenCalled();
    expect(container.querySelectorAll('[aria-label="Run in terminal"]')).toHaveLength(1);
    await click(button("Run in terminal"));
    expect(run).toHaveBeenCalledWith("printf hello");
  });

  it("keeps preview HTML in an opaque offline iframe", async () => {
    const widget = vi.fn(async () => "<h1>Chart</h1><script>document.title = 'inside'</script>");
    await render({ onLoadWidget: widget, state: { ...idle, messages: [{
      id: "chart-row", role: "assistant", text: "Chart", widget: { id: "widget", title: "Chart" },
    }] } });
    expect(widget).toHaveBeenCalledExactlyOnceWith("widget");
    const frame = container.querySelector<HTMLIFrameElement>('iframe[title="Chart"]')!;
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.srcdoc).toContain("default-src 'none'");
    expect(frame.srcdoc).toContain("connect-src 'none'");
    expect(frame.srcdoc).toContain("<h1>Chart</h1>");
  });

  it("sizes a preview to the height its own document reports", async () => {
    const widget = vi.fn(async () => "<h1>Chart</h1>");
    const messages = [{ id: "chart-row", role: "assistant" as const, text: "Chart", widget: { id: "sized", title: "Chart" } }];
    await render({ onLoadWidget: widget, state: { ...idle, messages } });
    const frame = () => container.querySelector<HTMLIFrameElement>('iframe[title="Chart"]')!;
    expect(frame().srcdoc).toContain("hvc-preview-height");
    expect(frame().style.height).toBe("");
    const report = async (source: MessageEventSource | null, origin: string, data: unknown) =>
      act(async () => { window.dispatchEvent(new MessageEvent("message", { source, origin, data })); });
    await report(window, "null", { type: "hvc-preview-height", height: 900 });
    await report(frame().contentWindow, "https://example.test", { type: "hvc-preview-height", height: 900 });
    await report(frame().contentWindow, "null", { type: "hvc-preview-height", height: "900" });
    expect(frame().style.height).toBe("");
    await report(frame().contentWindow, "null", { type: "hvc-preview-height", height: 611.2 });
    expect(frame().style.height).toBe("612px");
    await render({ state: idle });
    await render({ onLoadWidget: widget, state: { ...idle, messages } });
    expect(frame().style.height).toBe("612px");
  });

  it("copies a shareable prompt and toggles code wrapping", async () => {
    const copy = vi.fn(async (_text: string) => {});
    await render({ onCopy: copy, state: { ...idle, messages: [
      { id: "prompt", role: "user", text: "Hello world" },
      { id: "code", role: "assistant", text: "```ts\nconst count = 4;\n```" },
    ] } });
    await click(button("Copy prompt link"));
    const copied = copy.mock.calls.at(0)?.[0];
    expect(copied && new URL(copied).searchParams.get("prompt")).toBe("Hello world");
    const workspace = vi.fn(async () => ({}));
    vi.stubGlobal("hvc", { workspace });
    try { await click(button("Copy code")); } finally { vi.unstubAllGlobals(); }
    expect(workspace).toHaveBeenCalledExactlyOnceWith({ action: "copy", text: "const count = 4;" });
    expect(button("Copied")).toBeTruthy();
    const keyword = container.querySelector(".hvc-chat-code-block code span");
    expect(keyword?.textContent?.trim()).toBe("const");
    expect(keyword?.matches(".hvc-chat-token-keyword, [style*='color']")).toBe(true);
    expect(button("Disable line wrap").getAttribute("aria-pressed")).toBe("true");
    await click(button("Disable line wrap"));
    expect(button("Wrap lines").getAttribute("aria-pressed")).toBe("false");
  });

  it("folds progress separately from the answer and reveals a search result inside the fold", async () => {
    await render({state: {...idle, messages: [
      {id: "progress", role: "assistant", text: "Examining **buttons**", isProgress: true},
      {id: "reply", role: "assistant", text: "Finished."},
    ]}});
    expect(button("Progress updates").getAttribute("aria-expanded")).toBe("false");
    expect(container.textContent).toContain("Finished.");
    expect(container.textContent).not.toContain("Examining");
    await click(button("Progress updates"));
    expect(container.querySelector(".hvc-chat-progress strong")?.textContent).toBe("buttons");
    await click(button("Progress updates"));
    await key(window, "f", {metaKey: true});
    const find = container.querySelector<HTMLInputElement>('input[aria-label="Find in conversation"]')!;
    await input(find, "buttons");
    expect(container.querySelector(".hvc-chat-progress mark.is-current-match")?.textContent).toBe("buttons");
    await key(find, "Escape");
    expect(button("Progress updates").getAttribute("aria-expanded")).toBe("false");
  });

  it("follows layout growth, suspends on an upward wheel gesture, and follows again after scrolling down", async () => {
    const state: ThreadState = {...idle, messages: [{id: "head", role: "user", text: "First turn"}]};
    await render({state});
    const viewport = container.querySelector<HTMLElement>(".hvc-chat-viewport")!;
    let height = 1000;
    let top = 600;
    Object.defineProperties(viewport, {
      clientHeight: {value: 400},
      scrollHeight: {get: () => height},
      scrollTop: {get: () => top, set: value => { top = Math.min(value, height - 400); }},
    });
    const scroll = async (to: number) => act(async () => {
      top = to;
      viewport.dispatchEvent(new Event("scroll"));
    });
    const wheel = async (deltaY: number, deltaX = 0) => act(async () => {
      viewport.dispatchEvent(new WheelEvent("wheel", {bubbles: true, deltaX, deltaY}));
    });
    await scroll(600);
    // The browser adjusted scrollTop by a few pixels while the new rows grew.
    await wheel(-2, 42);
    height += 83;
    await scroll(609);
    await render({state: {...state, partial: "In progress"}});
    expect(top).toBe(683);
    await wheel(-180);
    await scroll(503);
    height += 40;
    await render({state: {...state, partial: "In progress…"}});
    expect(top).toBe(503);
    expect(button("Scroll to latest")).toBeDefined();
    await wheel(220);
    await scroll(723);
    height += 55;
    await render({state: {...state, partial: "Ready"}});
    expect(top).toBe(778);
    expect(container.querySelector('[aria-label="Scroll to latest"]')).toBeNull();
  });

  it("keeps the progress toggle in view while reading older work, then resumes following at the bottom", async () => {
    let resize: (() => void) | undefined;
    vi.stubGlobal("ResizeObserver", class {
      constructor(private callback: () => void) {}
      observe(node: Element) {
        if (node.matches(".hvc-chat-timeline")) resize = this.callback;
      }
      unobserve() {}
      disconnect() {}
    });
    try {
      const state: ThreadState = {...idle, messages: [
        {id: "progress", role: "assistant", text: "Some progress", isProgress: true},
        {id: "reply", role: "assistant", text: "Finished."},
      ]};
      await render({state});
      const viewport = container.querySelector<HTMLElement>(".hvc-chat-viewport")!;
      let height = 600;
      Object.defineProperties(viewport, {
        scrollHeight: {get: () => height},
        clientHeight: {value: 400},
      });
      viewport.scrollTop = 200;
      expect(resize).toBeDefined();
      await click(button("Progress updates"));
      height += 160;
      await act(async () => { resize!(); });
      expect(viewport.scrollTop).toBe(200);
      expect(button("Scroll to latest")).toBeDefined();
      await click(button("Progress updates"));
      height -= 160;
      await act(async () => { resize!(); });
      expect(container.querySelector('[aria-label="Scroll to latest"]')).toBeNull();
      await render({state: {...state, partial: "New reply"}});
      expect(viewport.scrollTop).toBe(height);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("finds and cycles through visible occurrences", async () => {
    await render({ state: { ...idle, messages: [
      { id: "user", role: "user", text: "Find Alpha" },
      { id: "assistant", role: "assistant", text: "Found **alpha** again." },
    ] } });
    await key(window, "f", { metaKey: true });
    const find = container.querySelector<HTMLInputElement>('input[aria-label="Find in conversation"]')!;
    await input(find, "alpha");
    expect(container.querySelector(".hvc-chat-find")?.textContent).toBe("1/2");
    expect(container.querySelector("mark.is-current-match")?.textContent).toBe("Alpha");
    await key(find, "Enter");
    expect(container.querySelector(".hvc-chat-find")?.textContent).toBe("2/2");
    expect(container.querySelector("mark.is-current-match")?.textContent).toBe("alpha");
    await key(find, "Escape");
    expect(container.querySelector(".hvc-chat-find")).toBeNull();
    expect(document.activeElement).toBe(prompt());
  });

  it("requires confirmation to rewind and forks a completed reply", async () => {
    await render({ state: { ...idle, messages: [
      { id: "user", role: "user", text: "Prompt" },
      { id: "assistant", role: "assistant", text: "Reply", canFork: true },
    ] } });
    await click(button("Fork from this response"));
    expect(calls("fork")).toEqual([expect.objectContaining({ messageID: "assistant" })]);
    await click(button("Edit from here"));
    expect(calls("rewind")).toHaveLength(0);
    const dialog = document.querySelector('[role="dialog"]')!;
    await click(button("Edit from here", dialog));
    expect(calls("rewind")).toEqual([expect.objectContaining({ messageID: "user", resend: false })]);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("forks into the default place at once, or into one picked next to it", async () => {
    const state: ThreadState = { ...idle, messages: [{ id: "assistant", role: "assistant", text: "Reply", canFork: true }] };
    await render({ state });
    expect(() => button("Choose where to fork")).toThrow();
    await render({ state, forkPlace: "worktree" });
    expect(button("Fork from this response").title).toBe("Fork from this response · New worktree");
    let finish = () => {};
    request.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    await click(button("Fork from this response"));
    expect(calls("fork")[0]).toEqual({ action: "fork", threadID: thread.id, messageID: "assistant" });
    expect(button("Fork from this response").disabled).toBe(true);
    await act(async () => finish());
    expect(button("Fork from this response").disabled).toBe(false);
    await click(button("Choose where to fork"));
    const items = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'));
    expect(items.map(item => item.textContent)).toEqual([
      expect.stringMatching(/^Same place(?!Default)/), expect.stringMatching(/^New worktreeDefault/), expect.stringMatching(/^New worktree \(CoW\)(?!Default)/),
    ]);
    await click(items[2]!);
    expect(calls("fork")[1]).toMatchObject({ messageID: "assistant", workspace: "cow" });
  });

  it("shows the sent file as a card and an inline reference to the same scoped preview", async () => {
    const open = vi.fn();
    const save = vi.fn(async () => {});
    const load = vi.fn(async () => undefined);
    await render({ onPreviewFile: open, onLoadAttachment: load, onSaveAttachment: save, state: { ...idle, messages: [
      { id: "message", role: "user", text: "Read it", attachments: [
        { id: "file", name: "ocean.txt", hasText: true, mimeType: "text/plain", sizeBytes: 19 },
      ] },
    ] } });
    expect(button("Preview ocean.txt").textContent).toContain("TXT · 19 B");
    expect(load).not.toHaveBeenCalled();
    await click(button("Preview ocean.txt"));
    await click(button("File attachment, ocean.txt, 1 KB"));
    expect(open.mock.calls).toEqual([["message", "file", "ocean.txt"], ["message", "file", "ocean.txt"]]);
    expect(save).not.toHaveBeenCalled();
    await click(button("Download ocean.txt"));
    expect(save).toHaveBeenCalledWith("message", "file");
    expect(document.querySelector("[role=dialog]")).toBeNull();
  });

  it("distinguishes a steer from a queued message without offering a rewind from mid-turn", async () => {
    await render({ state: { ...idle, messages: [
      { id: "first", role: "user", text: "Hello", queuedID: "one" },
      { id: "follow", role: "user", text: "Update", queuedID: "two", steered: true },
    ] } });
    expect(container.querySelectorAll("[data-user-message-intent=steer]")).toHaveLength(1);
    expect(container.querySelector('[data-message-id="first"] button[aria-label="Edit from here"]')).not.toBeNull();
    expect(container.querySelector('[data-message-id="follow"] button[aria-label="Edit from here"]')).toBeNull();
  });

  it("keeps the command intact, separates its reason, and declines only the displayed request", async () => {
    const command = "printf 'line 1\\n'\n\nprintf 'line 2'\u200b\ncwd /fixture";
    const reason = "Test approval";
    await render({ state: { ...idle, phase: "running", toolApprovals: [{
      type: "toolApproval", tool: "bash", details: command + "\n\n" + reason, reason,
      requestID: "only", turnID: "here", threadID: "thread",
    }] } });
    expect(container.querySelector("[data-approval-detail=complete]")?.textContent).toBe(command.replace("\u200b", "U+200B"));
    expect(container.textContent?.split(reason)).toHaveLength(2);
    expect(button("Approve").disabled).toBe(false);
    await click(button("Decline"));
    expect(calls("approval")).toEqual([expect.objectContaining({ requestID: "only", turnID: "here", decision: "decline" })]);
    expect(button("Approve").disabled).toBe(true);
  });

  it("sends scoped approvals and answers multi-page questions", async () => {
    await render({ state: { ...idle, phase: "running", toolApprovals: [{
      type: "toolApproval", tool: "Write", details: "notes.md", requestID: "approval", turnID: "turn", threadID: "thread",
    }], agentQuestions: [{
      type: "agentQuestion", scope: { requestID: "question", turnID: "turn", threadID: "thread" },
      questions: [
        { id: "region", header: "Region", prompt: "Where?", multiSelect: true, options: [{ label: "East" }, { label: "West" }] },
        { id: "name", header: "Name", prompt: "What name?", multiSelect: false, options: [] },
      ],
    }] } });
    await click(button("Approve"));
    expect(calls("approval")).toEqual([expect.objectContaining({ requestID: "approval", turnID: "turn", decision: "approve" })]);
    expect(button("Approve").disabled).toBe(true);
    expect(button("Next").disabled).toBe(true);
    expect(prompt()).toBeNull();
    await click(container.querySelector('[data-slot="question-option"]')!);
    await click(button("Next"));
    await input(container.querySelector<TiptapEditorHTMLElement>('[role=textbox][aria-label="Type an answer"]')!, "Second answer");
    await click(button("Submit"));
    expect(calls("question")).toEqual([expect.objectContaining({ requestID: "question", reply: { decision: "answer", answers: [
      { questionID: "region", kind: "options", selected: [0] },
      { questionID: "name", kind: "text", text: "Second answer" },
    ] } })]);
  });

  it("advances a message choice once, cancels on typing and keeps the normal draft untouched", async () => {
    const state: ThreadState = { ...idle, agentQuestions: [{
      type: "agentQuestion", responseMode: "message", scope: { requestID: "async", turnID: "turn", threadID: "thread" },
      questions: [{ id: "color", header: "Question", prompt: "Color?", multiSelect: false,
        options: [{ label: "Ocean" }, { label: "Ember" }] }],
    }] };
    const draft = { ...thread, composerText: "Later" };
    await render({ thread: draft, state });
    expect(prompt()).toBeNull();
    const answer = container.querySelector<TiptapEditorHTMLElement>('[role=textbox][aria-label="Type an answer"]')!;
    const choices = container.querySelectorAll<HTMLButtonElement>('[data-slot="question-option"]');
    const toggle = container.querySelector<HTMLButtonElement>("[data-pending-user-input-toggle]")!;
    await click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("Color?");
    await click(toggle);
    await click(container.querySelector('[data-slot="question-option"]')!);
    await input(answer, "Other");
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 230)); });
    expect(calls("question")).toHaveLength(0);
    expect(calls("draft")).toHaveLength(0);
    await key(answer, "Enter", { isComposing: true });
    expect(calls("question")).toHaveLength(0);
    await key(answer, "2", { altKey: true, code: "Digit2" });
    expect(choices.length).toBe(2);
    expect(draftText(answer)).toBe("");
    expect(container.querySelector('[data-slot="question-option"][aria-pressed=true]')?.textContent).toContain("Ember");
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 230)); });
    expect(calls("question")).toEqual([expect.objectContaining({ requestID: "async", reply: { decision: "answer", answers: [
      { questionID: "color", kind: "options", selected: [1] },
    ] } })]);
    await render({ thread: draft });
    expect(draftText(prompt())).toBe("Later");
    expect(calls("send")).toHaveLength(0);
  });

  it("does not submit an in-flight choice after the user dismisses the question", async () => {
    await render({ state: { ...idle, agentQuestions: [{
      type: "agentQuestion", responseMode: "message", scope: { requestID: "choice", turnID: "turn", threadID: "thread" },
      questions: [{ id: "option", header: "Question", prompt: "Pick one", multiSelect: false, options: [{ label: "A" }] }],
    }] } });
    await click(container.querySelector('[data-slot="question-option"]')!);
    await click(container.querySelector("[data-pending-user-input-dismiss]")!);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 230)); });
    expect(calls("question")).toEqual([expect.objectContaining({ requestID: "choice", reply: { decision: "decline" } })]);
  });

  it("keeps secret values out of drafts and errors", async () => {
    request.mockRejectedValueOnce(new Error("server echoed private-value"));
    await render({ state: { ...idle, phase: "running", agentQuestions: [{
      type: "agentQuestion", scope: { requestID: "secret", turnID: "turn", threadID: "thread" }, questions: [],
      secret: { label: "API token", reason: "Authenticate", url: "javascript:invalid",
        fields: [{ name: "toString", label: "Token", secret: true }] },
    }] } });
    const secret = container.querySelector<HTMLInputElement>('input[type="password"]')!;
    await input(secret, "private-value");
    await click(button("Save securely"));
    expect(container.textContent).toContain("Could not save the secret.");
    expect(container.textContent).not.toContain("private-value");
    expect(secret.value).toBe("private-value");
    await click(button("Save securely"));
    expect(calls("question").at(-1)).toMatchObject({ requestID: "secret", reply: { decision: "save", values: ["private-value"] } });
    expect(calls("draft")).toHaveLength(0);
    expect(secret.value).toBe("");
    expect(container.querySelector('a[href^="javascript"]')).toBeNull();
  });
});

describe("draft lifetime across surfaces", () => {
  it("keeps a failed draft and its retry action after switching away and back", async () => {
    const { flushComposerEdits } = await import("./useDraft");
    request.mockRejectedValueOnce(new Error("Disk full"));
    await render({ thread: { ...thread, id: "failing-draft" } });
    await input(prompt(), "保存に失敗した文章");
    expect(container.textContent).toContain("Disk full");
    await render({ thread: { ...thread, id: "another-thread" } });
    expect(draftText(prompt())).toBe("");
    await expect(flushComposerEdits()).resolves.toBeUndefined();
    await expect(flushComposerEdits("quit")).rejects.toThrow("Disk full");
    await render({ thread: { ...thread, id: "failing-draft" } });
    expect(draftText(prompt())).toBe("保存に失敗した文章");
    await click(button("Retry Saving"));
    await act(async () => { await expect(flushComposerEdits("quit")).resolves.toBeUndefined(); });
    expect(calls("draft").at(-1)).toMatchObject({ threadID: "failing-draft", text: "保存に失敗した文章" });
  });

  it("combines rapid typing and sends the latest revision before the navigation flush finishes", async () => {
    const { flushComposerEdits } = await import("./useDraft");
    await render();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      for (const text of ["a", "ab", "abc", "abcd"]) await input(prompt(), text);
      expect(calls("draft")).toHaveLength(1);
      await act(async () => flushComposerEdits());
      expect(calls("draft")).toHaveLength(2);
      expect(calls("draft").at(-1)).toMatchObject({ text: "abcd" });
    } finally { vi.useRealTimers(); }
  });

  it("docks the limits badge on the right, next to the stash and after extension statuses", async () => {
    const limits = <ComposerProviderLimits provider="codex" invoke={async () => ({type: "providerLimits", limits: []})} />;
    await render({ limits });
    const dock = () => button("Limits").closest('[data-slot="composer-banner-attachment"]')!;
    expect(dock().lastElementChild?.contains(button("Limits"))).toBe(true);
    await render({ limits, state: {...idle, extensionStatuses: {example: "Running"}},
      workspace: {...workspace, stashedPrompts: [{id: "saved", prompt: "Later", attachments: [], createdAt: 0}]} });
    expect(dock().firstElementChild?.textContent).toContain("Running");
    expect([...dock().querySelectorAll("button")].map(el => el.dataset.slot)).toEqual(["limits-toggle", "stash-badge"]);
    await click(button("Limits"));
    const panel = dock().querySelector("[data-composer-limits-panel]");
    expect(panel?.parentElement).toBe(dock());
    expect(panel?.contains(button("Limits"))).toBe(false);
    await click(button("Limits"));
  });

  it("un-settles from above the composer and keeps the draft", async () => {
    const limits = <ComposerProviderLimits provider="codex" invoke={async () => ({ type: "providerLimits", limits: [] })} />;
    const onUnsettle = vi.fn(async () => {});
    const banner = () => container.querySelector('[data-testid="settled-banner"]');
    await render({ limits });
    expect(banner()).toBeNull();
    await render({ limits, onUnsettle, state: { ...idle, extensionStatuses: { example: "Running" } } });
    expect(banner()?.textContent).toContain("Settled");
    const dock = button("Limits").closest('[data-slot="composer-banner-attachment"]')!;
    expect(dock.firstElementChild?.textContent).toContain("Running");
    expect(dock.firstElementChild?.contains(banner())).toBe(true);
    await input(prompt(), "Not sent yet");
    await click(button("Un-settle"));
    expect(onUnsettle).toHaveBeenCalledOnce();
    expect(calls("send")).toEqual([]);
    expect(document.activeElement).toBe(prompt());
    await render({ limits });
    expect(banner()).toBeNull();
    expect(draftText(prompt())).toBe("Not sent yet");
  });

  it("shows why a thread could not be un-settled and leaves the button", async () => {
    await render({ onUnsettle: async () => { throw new Error("This thread is no longer available."); } });
    await click(button("Un-settle"));
    expect(container.querySelector('.hvc-chat-composer-error')?.textContent).toContain("This thread is no longer available.");
    expect(button("Un-settle")).toBeDefined();
  });

  it("remembers the Limits disclosure across threads", async () => {
    const limits = <ComposerProviderLimits provider="codex" invoke={async () => ({ type: "providerLimits", limits: [] })} />;
    await render({ limits });
    await click(button("Limits"));
    await render({ limits, thread: { ...thread, id: "second" } });
    expect(button("Limits").getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector('[aria-label="Provider limits"]')).toBeTruthy();
    expect(Array.from(container.querySelectorAll("button")).filter(b => b.textContent === "Limits")).toHaveLength(1);
    await click(button("Limits"));
  });
});
