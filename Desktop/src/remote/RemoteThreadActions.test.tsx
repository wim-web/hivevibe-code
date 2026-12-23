// @vitest-environment jsdom
import type { TiptapEditorHTMLElement } from "@tiptap/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Outcome, ThreadState } from "../../../Remote/src/shared/protocol";
import { answerQuestion, changeQueuedMessage, fork, forkWorkspace, github, interruptQueued, navigate, QuoteMenu, QuoteScreen, send, start, ThreadActions } from "../../../Remote/test/ThreadActions";
import { attachments } from "../../../Remote/src/ui/attachments";
import { draftText, editPrompt } from "../../test/prompt";
import { githubRef, type GithubOverview, type GithubPermissions } from "../github/contract";

const pr = githubRef("pullRequest", "acme/app", 42);
const issue = githubRef("issue", "acme/app", 7);
const sha = "a".repeat(40);
const revision = { target: pr.url, expectedHeadSha: sha, expectedBaseSha: "b".repeat(40), expectedBase: "main" };
let container: HTMLDivElement;
let root: Root;
let permissions: Partial<GithubPermissions>;
let stack: GithubOverview["stack"];

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  permissions = {};
  stack = undefined;
  github.mockImplementation(async ({ data: { request } }) => {
    const ref = "kind" in request && request.kind === "issue" ? issue : pr;
    const item = { ref, title: "Improve search", state: "open" as const, draft: false, labels: [], assignees: [] };
    switch (request.op) {
      case "list": return { ok: true, github: { type: "list", repository: pr.repository, items: [item] } };
      case "overview": return { ok: true, github: { type: "overview", overview: {
        detail: { ...item, body: "Details", headSha: sha, headBranch: "feature", baseBranch: "main", baseSha: revision.expectedBaseSha,
          checksAvailable: true, checks: [{ name: "TypeScript", status: "SUCCESS", phase: "passed" }], reviewers: [], changedFiles: 1 },
        permissions: { review: true, approve: false, merge: true, defaultMergeMethod: "squash", mergeMethods: ["squash"],
          update: true, close: true, ...permissions } as GithubPermissions, linkedPullRequests: [], stack,
      } } };
      case "files": return { ok: true, github: { type: "files", files: [{ path: "search.ts", status: "modified", additions: 1,
        deletions: 1, digest: "id", legacyDigest: "old", patch: "@@ -1 +1 @@\n-old text\n+new text" }] } };
      case "preparePullRequest": return { ok: true, github: { type: "creation", target: {
        repository: pr.repository, remote: "origin", branch: "feature", base: "main", headSha: sha,
      } } };
      default: return { ok: true, github: { type: "updated", ref: request.op === "updateIssue" ? issue : pr } };
    }
  });
  await act(async () => root.render(<ThreadActions />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

async function click(label: string) {
  const button = Array.from(container.querySelectorAll("button")).find(item =>
    item.getAttribute("aria-label") === label || item.textContent.trim() === label);
  expect(button, label).toBeTruthy();
  expect(button!.disabled, label).toBe(false);
  await act(async () => button!.click());
}

async function fill(selector: string, value: string) {
  const field = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(".thread-sheet " + selector)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const buttons = () => Array.from(container.querySelectorAll("button"), item => item.textContent.trim());
const requests = () => github.mock.calls.map(([{ data }]) => data.request);
const prompt = () => container.querySelector<TiptapEditorHTMLElement>('[role="textbox"]')!;

test("the phone offers Interrupt alongside Queue during a steerable turn and keeps the draft on rejection", async () => {
  send.mockResolvedValueOnce({ ok: false, error: "Too late" }).mockResolvedValue({ ok: true });
  await act(async () => { await import("../../../Remote/src/ui/Prompt"); });
  const working = { phase: "running", interruptTurnID: "turn" } as const;
  await act(async () => root.render(<ThreadActions state={working} />));
  expect(container.querySelector('button[aria-label="Stop"]')).toBeTruthy();
  await act(async () => editPrompt(prompt(), "Check now"));
  await click("Interrupt");
  expect(send.mock.calls[0]![0].data).toMatchObject({ text: "Check now", threadID: "SOURCE", interruptTurnID: "turn" });
  expect(draftText(prompt())).toBe("Check now");
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("Too late");
  await click("Interrupt");
  expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
  expect(draftText(prompt())).toBe("");
  await act(async () => editPrompt(prompt(), "Later"));
  await click("Queue");
  expect(send.mock.calls[2]![0].data.interruptTurnID).toBeUndefined();
  await act(async () => editPrompt(prompt(), "Still here"));
  await act(async () => root.render(<ThreadActions state={{ phase: "running" }} />));
  expect(container.querySelector(".interrupt")).toBeNull();
  await click("Queue");
  expect(send.mock.calls[3]![0].data.text).toBe("Still here");
});

test("a queued interruption uses the saved row once and shows the pending delivery", async () => {
  const working = { phase: "running", interruptTurnID: "turn" } as const;
  const item = { id: "q", text: "Waiting" };
  const result = Promise.withResolvers<Outcome>();
  interruptQueued.mockReturnValue(result.promise);
  await act(async () => root.render(<ThreadActions state={{ ...working, queued: [{ ...item, canInterrupt: true }] }} />));
  await click("Interrupt");
  expect(interruptQueued).toHaveBeenCalledExactlyOnceWith({ data: { threadID: "SOURCE", interruptTurnID: "turn", queuedID: "q" } });
  expect(container.querySelector<HTMLButtonElement>(".queued button")?.disabled).toBe(true);
  await act(async () => result.resolve({ ok: true }));
  await act(async () => root.render(<ThreadActions state={{ ...working, queued: [{ ...item, delivery: "accepted" }] }} />));
  expect(container.querySelector(".queued button")).toBeNull();
  expect(container.querySelector(".queued")?.textContent).toContain("Waiting for the agent");
  expect(send).not.toHaveBeenCalled();
});

test("sending before the phone keyboard finishes composition clears the message and starts a fresh draft", async () => {
  send.mockResolvedValue({ ok: true });
  await act(async () => { await import("../../../Remote/src/ui/Prompt"); });
  const field = prompt();
  await act(async () => field.focus());
  await act(async () => field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
  await act(async () => editPrompt(field, "調べて"));
  await click("Send");
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0]![0].data.text).toBe("調べて");
  await act(async () => field.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "調べて" })));
  expect(draftText(prompt())).toBe("");
  expect(prompt().textContent).toBe("");
  await act(async () => prompt().editor!.commands.insertContent("次"));
  await click("Send");
  expect(send.mock.calls[1]![0].data.text).toBe("次");
});

test.each(["success", "failure"])("reopening a phone thread during send keeps the draft in sync on %s", async result => {
  const answer = Promise.withResolvers<Outcome>();
  send.mockReturnValueOnce(answer.promise).mockResolvedValue({ ok: true });
  await act(async () => { await import("../../../Remote/src/ui/Prompt"); });
  await act(async () => editPrompt(prompt(), "Check this"));
  await click("Send");
  await act(async () => root.render(null));
  await act(async () => root.render(<ThreadActions />));
  expect(prompt().textContent).toBe("");
  expect(prompt().getAttribute("aria-readonly")).toBe("true");
  await act(async () => answer.resolve(result === "success" ? { ok: true } : { ok: false, error: "network" }));
  if (result === "failure") {
    expect(draftText(prompt())).toBe("Check this");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Mac");
    await click("Send");
    expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
  }
  expect(draftText(prompt())).toBe("");
});

test("paused phone messages can be sent or removed independently without resubmitting the draft", async () => {
  const queued = [{ id: "1", text: "check" }, { id: "2", text: "check" }];
  const show = (state: Partial<ThreadState>) => act(async () => root.render(
    <ThreadActions state={{ queued, queuePaused: true, ...state }} />));
  await show({ readOnly: "Read only" });
  expect(container.textContent).not.toContain("Send this message");
  await show({ phase: "running" });
  await act(async () => { await import("../../../Remote/src/ui/Prompt"); });
  await act(async () => editPrompt(prompt(), "Draft"));
  const submitLabel = () => container.querySelector('button[type="submit"]')?.getAttribute("aria-label");
  expect(submitLabel()).toBe("Queue");
  await show({ phase: "stopping" });
  expect(container.textContent).not.toContain("Send this message");
  expect(submitLabel()).toBe("Send");
  await show({ phase: "ready" });
  const answer = Promise.withResolvers<Outcome>();
  changeQueuedMessage.mockReturnValueOnce(answer.promise).mockResolvedValue({ ok: true });
  const actions = () => Array.from(container.querySelectorAll<HTMLButtonElement>(".queued-actions button"));
  expect(actions().map(b => b.textContent)).toEqual(["Remove", "Send this message", "Remove", "Send this message"]);
  await act(async () => actions()[3]!.click());
  expect(actions().every(button => button.disabled)).toBe(true);
  await act(async () => answer.resolve({ ok: false, error: "network" }));
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Mac");
  await click("Remove");
  expect(changeQueuedMessage.mock.calls).toEqual([
    [{ data: { threadID: "SOURCE", queuedID: "2", action: "send" } }],
    [{ data: { threadID: "SOURCE", queuedID: "1", action: "remove" } }],
  ]);
  expect(send).not.toHaveBeenCalled();
  expect(draftText(prompt())).toBe("Draft");
  await act(async () => editPrompt(prompt(), ""));
});

test("the phone keeps answers on retry, clears them for a new request and can decline", async () => {
  const questions = [
    { id: "1", header: "Color", prompt: "Which color?", options: [{ label: "Red" }, { label: "Blue", description: "Ocean" }], multiSelect: false },
    { id: "2", header: "Targets", prompt: "Where?", options: [{ label: "Web" }, { label: "App" }], multiSelect: true },
    { id: "3", header: "Name", prompt: "Project name?", options: [], multiSelect: false },
  ];
  const show = (requestID: string) => act(async () => root.render(<ThreadActions question={{ requestID, questions }} />));
  await show("first");
  await click("Answer");
  expect(container.textContent).toContain("Ocean");
  const choose = async (index: number) => {
    const input = container.querySelectorAll<HTMLInputElement>(".question-option input")[index]!;
    await act(async () => input.click());
  };
  const submit = () => container.querySelector<HTMLButtonElement>(".thread-sheet-actions .primary")!;
  await choose(0);
  await fill("textarea", "Custom");
  expect(container.querySelector<HTMLInputElement>("input[type=radio]")!.checked).toBe(false);
  await choose(1);
  expect(container.querySelector("textarea")!.value).toBe("");
  await choose(3);
  await choose(2);
  expect(container.querySelector(".question-head")?.textContent).toContain("2/3");
  await fill("fieldset:last-child textarea", "  ");
  expect(submit().disabled).toBe(true);
  await fill("fieldset:last-child textarea", "  開発  ");
  await click("Close");
  expect(answerQuestion).not.toHaveBeenCalled();
  await click("Answer");
  answerQuestion.mockResolvedValueOnce({ ok: false, error: "network" }).mockResolvedValue({ ok: true });
  await click("Send answers");
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Mac");
  await click("Send answers");
  expect(answerQuestion.mock.calls[1]).toEqual(answerQuestion.mock.calls[0]);
  expect(answerQuestion).toHaveBeenCalledWith({ data: { threadID: "SOURCE", requestID: "first", reply: {
    decision: "answer", answers: [{ questionID: "1", kind: "options", selected: [1] },
      { questionID: "2", kind: "options", selected: [0, 1] }, { questionID: "3", kind: "text", text: "開発" }],
  } } });
  await show("second");
  await click("Answer");
  expect(submit().disabled).toBe(true);
  expect(container.querySelector("input:checked")).toBeNull();
  await click("Decline");
  expect(answerQuestion).toHaveBeenLastCalledWith({ data: { threadID: "SOURCE", requestID: "second", reply: { decision: "decline" } } });
});

test("canceling quote selection preserves the phone's typed text and attached file", async () => {
  const upload = vi.spyOn(attachments, "upload").mockResolvedValue({ ok: true, id: "file" });
  try {
    await act(async () => {
      attachments.add("EDIT", [new File(["draft"], "plan.txt", { type: "text/plain" })], text => text);
      root.render(<QuoteScreen id="EDIT" />);
      await import("../../../Remote/src/ui/Prompt");
    });
    const prompt = container.querySelector<TiptapEditorHTMLElement>('[role="textbox"]')!;
    await act(async () => editPrompt(prompt, "Keep this text"));
    await click("Quote");
    await click("Select multiple");
    expect(container.querySelector(".dock[data-quoting] .composer")).toBeTruthy();
    await click("Cancel selection");
    expect(draftText(prompt)).toBe("Keep this text");
    expect(container.querySelector(".attachments")?.textContent).toContain("plan.txt");
    expect(attachments.ready("EDIT")).toEqual([{ id: "file", name: "plan.txt" }]);
    await act(async () => editPrompt(prompt, ""));
  } finally {
    upload.mockRestore();
    await act(async () => attachments.sent("EDIT"));
  }
});

test("the phone row menu quotes a whole thread into a writable draft without opening the source", async () => {
  await act(async () => root.render(<QuoteMenu />));
  await click("Quote this thread");
  expect(container.textContent).not.toContain("Select multiple");
  expect(Array.from(container.querySelectorAll(".sheet-list .option-name"), el => el.textContent)).toEqual(["Settings"]);
  await click("SettingsCode");
  expect(navigate).toHaveBeenCalledExactlyOnceWith({ to: "/t/$threadId", params: { threadId: "TARGET" } });
  expect(send).not.toHaveBeenCalled();
  await click("SettingsCode");
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("already");
  await act(async () => root.render(<QuoteScreen id="TARGET" />));
  expect(container.querySelector(".quote-card")?.textContent).toContain("Quote · Search · Entire thread");
  send.mockResolvedValue({ ok: true });
  await click("Send");
  expect(send.mock.calls[0]?.[0].data).toMatchObject({ text: "", quotes: [{ threadID: "SOURCE", messageID: null }] });
  expect(container.querySelector(".quote-card")).toBeNull();
});

test("quoting a shelf thread starts a new phone draft in its project and allows removal", async () => {
  await act(async () => root.render(<QuoteMenu shelf />));
  await click("Quote this thread");
  await click("Start a new thread");
  const route = navigate.mock.calls[0]![0];
  expect(route).toMatchObject({ to: "/new", search: { project: "project", draft: expect.any(String) } });
  await act(async () => root.render(<QuoteScreen id={"new-" + route.search.draft}/>));
  expect(container.querySelector(".quote-card")).toBeTruthy();
  await act(async () => container.querySelector<HTMLButtonElement>(".quote-card button")!.click());
  expect(container.querySelector(".quote-card")).toBeNull();
  expect(start).not.toHaveBeenCalled();
});

test("phone selection hides the composer, preserves the source draft and opens a separate new draft", async () => {
  await act(async () => root.render(<QuoteScreen id="SOURCE" />));
  const composer = container.querySelector(".composer");
  expect(container.querySelectorAll(".quote-link")).toHaveLength(2);
  await click("Quote");
  await click("Select multiple");
  expect(container.querySelector(".dock[data-quoting] .composer")).toBe(composer);
  expect(container.querySelector(".quote-bar")?.textContent).toContain("1 selected");
  await click("Cancel selection");
  expect(container.querySelector(".dock[data-quoting]")).toBeNull();
  expect(container.querySelector(".composer")).toBe(composer);
  await act(async () => container.querySelectorAll<HTMLButtonElement>(".quote-link")[1]!.click());
  await click("Select multiple");
  await click("Quote Find it");
  expect(container.querySelector(".quote-bar")?.textContent).toContain("2 selected");
  await click("New thread");
  const route = navigate.mock.calls[0]![0];
  expect(route).toMatchObject({ to: "/new", search: { project: "project", draft: expect.any(String) } });
  expect(start).not.toHaveBeenCalled();
  await act(async () => root.render(<QuoteScreen id={"new-" + route.search.draft}/>));
  expect(Array.from(container.querySelectorAll(".quote-card summary span:last-child"), el => el.textContent)).toEqual(["Find it", "Done"]);
  await act(async () => container.querySelector<HTMLButtonElement>(".quote-card button")!.click());
  start.mockResolvedValue({ ok: true, threadID: "newTarget" });
  await act(async () => container.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
  expect(start.mock.calls[0]?.at(-1)).toEqual([{ threadID: "SOURCE", messageID: "a" }]);
  expect(container.querySelector(".quote-card")).toBeNull();
});

test("phone quote picker filters targets and retries a quote-only send with the same key", async () => {
  await act(async () => root.render(<QuoteScreen id="SOURCE" />));
  await click("Quote");
  expect(Array.from(container.querySelectorAll(".sheet-list .option-name"), el => el.textContent)).toEqual(["Settings"]);
  await click("SettingsCode");
  expect(navigate).toHaveBeenCalledWith({ to: "/t/$threadId", params: { threadId: "TARGET" } });
  await act(async () => root.render(<QuoteScreen id="TARGET" />));
  send.mockResolvedValueOnce({ ok: false, error: "network" }).mockResolvedValue({ ok: true });
  await click("Send");
  expect(container.querySelector(".quote-card")).toBeTruthy();
  await click("Send");
  expect(send.mock.calls[0]).toEqual(send.mock.calls[1]);
  expect(send.mock.calls[0]?.[0].data).toMatchObject({ text: "", attachments: [], quotes: [{ threadID: "SOURCE", messageID: "u" }] });
  expect(container.querySelector(".quote-card")).toBeNull();
});

test("a fork retries with the original key, then opens the returned thread", async () => {
  fork.mockResolvedValueOnce({ ok: false, error: "network" }).mockResolvedValue({ ok: true, threadID: "CHILD" });
  await click("Fork from this response");
  await fill("input", "Alternate");
  await click("Fork and open");
  expect(navigate).not.toHaveBeenCalled();
  await click("Fork and open");
  expect(fork.mock.calls[1]).toEqual(fork.mock.calls[0]);
  expect(fork).toHaveBeenCalledWith({ data: { threadID: "SOURCE", messageID: "cut", title: "Alternate", key: expect.any(String) } });
  expect(navigate).toHaveBeenCalledWith({ to: "/t/$threadId", params: { threadId: "CHILD" }, replace: true });
});

test("a fork sheet offers the Mac's places and forks into the chosen one", async () => {
  const choices = [{ id: "local" as const, label: "Same place", detail: "Shares files" }, { id: "worktree" as const, label: "New worktree" },
    { id: "cow" as const, label: "New worktree (CoW)" }];
  forkWorkspace.mockResolvedValueOnce({ ok: true, workspace: { choices, selected: "worktree" } });
  fork.mockResolvedValue({ ok: true, threadID: "CHILD" });
  await click("Fork from this response");
  const places = () => Array.from(container.querySelectorAll('[role="radio"]'), el => el.getAttribute("aria-checked"));
  expect(places()).toEqual(["false", "true", "false"]);
  expect(container.textContent).toContain("Uncommitted changes stay with it.");
  await click("New worktree (CoW)");
  expect(places()).toEqual(["false", "false", "true"]);
  await click("Fork and open");
  expect(fork).toHaveBeenCalledWith({ data: expect.objectContaining({ messageID: "cut", workspace: "cow" }) });
});

test("the phone reviews and confirms a merge against the exact revision displayed in Diff", async () => {
  await click("Pull requests and issues");
  await click("Improve search#42 Open");
  await click("Diff 1");
  expect(requests().at(-1)).toEqual({ op: "files", ...revision, page: 1 });
  expect(container.querySelector(".addition")?.textContent).toContain("new text");
  await click("CI 1/1");
  expect(container.textContent).toContain("TypeScript");
  await click("Review");
  expect(container.querySelector('[value="approve"]')).toBeNull();
  await fill("textarea", "Looks good");
  await click("Submit review");
  expect(requests()).toContainEqual({ op: "review", ...revision, verdict: "comment", body: "Looks good" });
  await click("Merge…");
  expect(requests().some(r => r.op === "merge")).toBe(false);
  await click("Confirm merge");
  expect(requests()).toContainEqual({ op: "merge", ...revision, method: "squash" });
});

test("the phone bypasses branch rules only after a warning that names what is missing", async () => {
  permissions = { merge: false, adminMerge: true, mergeBlock: "review" };
  await click("Pull requests and issues");
  await click("Improve search#42 Open");
  expect(buttons()).not.toContain("Merge…");
  await click("Bypass rules and merge…");
  expect(container.querySelector(".merge-warning")?.textContent).toContain("Approval required");
  expect(requests().some(r => r.op === "merge")).toBe(false);
  await click("Cancel");
  await click("Bypass rules and merge…");
  await click("Bypass rules and merge");
  expect(requests().filter(r => r.op === "merge")).toEqual([{ op: "merge", ...revision, method: "squash", admin: true }]);
});

test.each<[string, Partial<GithubPermissions>, GithubOverview["stack"]?]>([
  ["the pull request can merge normally", { adminMerge: true }],
  ["GitHub does not let the viewer bypass the rules", { merge: false, adminMerge: false, mergeBlock: "review" }],
  ["the pull request is in a stack", { merge: false, adminMerge: true, mergeBlock: "review" },
    { number: 1, layers: [{ ref: pr, title: "Improve search", headSha: sha, state: "open" }] }],
])("the phone does not offer to bypass branch rules when %s", async (_, access, layers) => {
  permissions = access;
  stack = layers;
  await click("Pull requests and issues");
  await click("Improve search#42 Open");
  expect(buttons()).toContain("Review");
  expect(buttons()).not.toContain("Bypass rules and merge…");
  expect(buttons().includes("Merge…")).toBe(access.merge !== false);
});

test("issue updates change only edited fields and PR creation confirms the Mac checkout", async () => {
  await click("Pull requests and issues");
  await click("Issue");
  await click("Improve search#7 Open");
  await click("Edit");
  await fill("input", "Changed");
  await click("Save");
  expect(requests()).toContainEqual({ op: "updateIssue", title: "Changed", target: issue.url });
  await click("Close issue…");
  await click("Close issue");
  expect(requests()).toContainEqual({ op: "updateIssue", target: issue.url, state: "closed" });
  await click("List");
  await click("Pull requests");
  await click("Create pull request");
  await fill("input", "New pull request");
  await click("Push and create");
  expect(requests()).toContainEqual({ op: "createPullRequest", expectedBranch: "feature", expectedHeadSha: sha, base: "main",
    expectedRepository: pr.repository, title: "New pull request", body: "", draft: false });
});
