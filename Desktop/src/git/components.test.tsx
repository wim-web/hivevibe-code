// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLanguage } from "../i18n";
import { CommitDialog } from "./CommitDialog";
import { GitActionsControl } from "./GitActionsControl";
import { GitWorkspacePicker, openGitBranchPicker } from "./GitWorkspacePicker";
import { parseReview } from "./DiffView";
import { announceGitChange } from "./rendererState";
import { SourceControl } from "./SourceControl";
import type { GitBranchChoices, GitInvoke, GitRequest, GitResponse, GitStatus } from "./contract";

const threadID = "test-thread";
const revision = "a".repeat(64);
const main = { id: "refs/heads/main", name: "main", current: true, isDefault: true, isRemote: false };
const release = { id: "refs/heads/release", name: "release", current: false, isDefault: false, isRemote: false };
const topic = { id: "refs/remotes/origin/topic", name: "origin/topic", current: false, isDefault: false, isRemote: true };
const status: GitStatus = {
  isRepo: true, revision, branch: "main", head: "b".repeat(40), directoryPrefix: "",
  files: [
    { id: "keep.txt", path: "keep.txt", indexStatus: " ", worktreeStatus: "M" },
    { id: "skip.txt", path: "skip.txt", indexStatus: "M", worktreeStatus: " " },
  ],
  refs: [main, release, topic], remotes: ["origin"],
  isDefaultRef: true, hasUpstream: true, aheadCount: 0, behindCount: 0, aheadOfDefaultCount: 0,
  insertions: 2, deletions: 1, canCreatePullRequest: true, canPublishRepository: false, canGenerateCommit: true,
};

let container: HTMLDivElement;
let root: Root;

function button(text: string) {
  const node = [...document.querySelectorAll<HTMLElement>('button, [role="menuitemradio"], [role="menuitem"], [role="option"]')].find((item) =>
    item.getAttribute("aria-label") === text || item.textContent?.trim() === text);
  expect(node, text).toBeDefined();
  return node!;
}

async function click(element: HTMLElement) {
  await act(async () => { element.click(); });
}

async function render(element: ReactNode) {
  await act(async () => { root.render(element); });
}

function input(label: string) {
  const node = [...document.querySelectorAll<HTMLInputElement>("input")].find((item) => item.getAttribute("aria-label") === label ||
    item.closest("label")?.textContent?.trim() === label);
  expect(node, label).toBeDefined();
  return node!;
}

beforeEach(() => {
  setLanguage("en");
  Object.defineProperty(Element.prototype, "getAnimations", { configurable: true, value: () => [] });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, "getAnimations");
});

describe("Changes panel", () => {
  const patch = "diff --git a/keep.txt b/keep.txt\n--- a/keep.txt\n+++ b/keep.txt\n@@ -1 +1 @@\n-before\n+after\n";
  const readDiff: GitInvoke = async request => {
    switch (request.action) {
      case "status": return { action: "status", status };
      case "changes": return { action: "changes", comparisonRevision: revision, before: status.head!,
        insertions: 1, deletions: 1, files: [{ id: "keep.txt", path: "keep.txt", status: "M" }] };
      case "patch": return { action: "patch", patch: { text: patch, truncated: false } };
      case "progress": return { action: "progress" };
      default: throw new Error("Unexpected Git action");
    }
  };

  it("keeps the diff mounted across refreshes and ignores a superseded patch", async () => {
    const delayed = Promise.withResolvers<GitResponse>();
    const pending = Promise.withResolvers<GitResponse>();
    const invoke = vi.fn(readDiff);
    const panel = (turn: string) => <SourceControl threadID={threadID} invoke={invoke} revision={turn} />;
    await render(panel("first"));
    await click(button("Expand all files"));
    const view = container.querySelector(".hvc-diff-view");
    expect(view).not.toBeNull();
    invoke.mockClear();
    invoke.mockImplementationOnce(() => delayed.promise);
    await render(panel("second"));
    expect(container.querySelector(".hvc-diff-view")).toBe(view);
    expect(invoke.mock.calls.map(([r]) => r.action)).toEqual(["status"]);
    await act(async () => delayed.resolve({ action: "status", status }));
    expect(invoke.mock.calls.map(([r]) => r.action)).toEqual(["status", "changes", "patch"]);
    expect(container.querySelector(".hvc-diff-view")).toBe(view);
    expect(button("Collapse all files")).toBeDefined();

    invoke.mockClear();
    invoke.mockImplementation(request => request.action === "patch" ? pending.promise : readDiff(request));
    await click(button("Refresh Git changes"));
    expect(container.querySelector(".hvc-diff-view")).toBe(view);
    invoke.mockImplementation(readDiff);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await act(async () => pending.resolve({ action: "patch", patch: { text: "stale", truncated: false } }));
    expect(container.querySelector(".hvc-diff-view")).toBe(view);
    await act(async () => announceGitChange("another thread"));
    await act(async () => announceGitChange(threadID));
    expect(invoke.mock.calls.map(([r]) => r.action)).toEqual(Array(3).fill(["status", "changes", "patch"]).flat());
  });

  it("counts untracked additions from all hunks and preserves the bounded fallback", () => {
    const added = "diff --git a/./abc.md b/./abc.md\nnew file mode 100644\n--- /dev/null\n+++ b/./abc.md\n@@ -0,0 +1,3 @@\n+# title\n+\n+line\n";
    const parsed = parseReview({ text: patch + added, truncated: false });
    expect(parsed?.files.map(file => [file.fileDiff.name, file.additions, file.deletions]))
      .toEqual([["abc.md", 3, 0], ["keep.txt", 1, 1]]);
    expect(parsed).toMatchObject({ additions: 4, deletions: 1 });
    expect(parseReview({ text: patch, truncated: true })).toBeUndefined();
    expect(parseReview({ text: "invalid patch", truncated: false })).toBeUndefined();
  });

  it("clears the previous diff without loading an empty patch", async () => {
    const invoke = vi.fn(readDiff);
    await render(<SourceControl threadID={threadID} invoke={invoke} />);
    expect(container.querySelector(".hvc-diff-view")).not.toBeNull();
    invoke.mockClear().mockResolvedValueOnce({ action: "status", status: { ...status, files: [] } })
      .mockResolvedValueOnce({ action: "changes", comparisonRevision: revision, before: status.head!,
        insertions: 0, deletions: 0, files: [] });
    await click(button("Refresh Git changes"));
    expect(container.querySelector(".hvc-diff-view")).toBeNull();
    expect(container.textContent).toContain("No changes to display");
    await click(button("Diff scope: Changes"));
    await click(button("Uncommitted"));
    expect(container.textContent).toContain("Working tree clean");
    expect(invoke.mock.calls.map(([r]) => r.action)).toEqual(["status", "changes"]);
  });

  it("selects files, changes patch stage, and commits only the included files", async () => {
    const invoke = vi.fn<GitInvoke>(async (request) => {
      if (request.action === "commit") return { action: "commit" };
      return readDiff(request);
    });
    const openFile = vi.fn();
    await render(<SourceControl threadID={threadID} invoke={invoke} onOpenFile={openFile} />);
    expect(container.querySelector(".hvc-diff-view")).not.toBeNull();
    expect(container.querySelector(".git-commit-bar")).toBeNull();
    await click(button("Expand all files"));
    await click(button("Collapse all files"));
    await click(button("Diff scope: Changes"));
    await click(button("Uncommitted"));
    const row = [...container.querySelectorAll<HTMLButtonElement>(".git-file-select")].find((item) => item.textContent?.includes("skip.txt"));
    expect(row).toBeDefined();
    await click(row!);
    expect(invoke).toHaveBeenCalledWith(expect.objectContaining({ action: "patch", stage: "staged", fileID: "skip.txt" }));
    await click(button("skip.txt"));
    expect(openFile).toHaveBeenCalledWith("skip.txt");
    await click(document.querySelector<HTMLElement>('[role="checkbox"][aria-label="Include skip.txt"]')!);
    await click(button("Commit"));
    expect(invoke).toHaveBeenCalledWith(expect.objectContaining({ action: "commit", fileIDs: ["keep.txt"], message: "" }));
  });

  it("switches comparison refs, toggles whitespace, and opens a historical commit", async () => {
    const invoke = vi.fn<GitInvoke>(async (request) => {
      if (request.action === "history") return { action: "history", commits: [{ id: status.head!, subject: "Earlier change" }] };
      return readDiff(request);
    });
    await render(<SourceControl threadID={threadID} invoke={invoke} ignoreWhitespaceDefault={false} />);
    await click(button("Change comparison target"));
    await click(button("release"));
    await click(button("Hide whitespace changes"));
    expect(invoke).toHaveBeenCalledWith(expect.objectContaining({
      action: "patch", scope: { kind: "changes", baseRef: release.id }, ignoreWhitespace: true,
    }));
    await click(button("Diff scope: Changes"));
    await click(button("Commits"));
    const earlier = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((item) => item.title === "Earlier change");
    expect(earlier).toBeDefined();
    await click(earlier!);
    expect(invoke).toHaveBeenCalledWith(expect.objectContaining({ action: "patch", scope: { kind: "commit", commit: status.head } }));
    expect(container.querySelector(".git-commit-bar")).toBeNull();
  });

  it("cancels the active writer by its operation ID", async () => {
    let finish: ((error: Error) => void) | undefined;
    const invoke = vi.fn<GitInvoke>(async (request) => {
      if (request.action === "commit") return new Promise<GitResponse>((_resolve, reject) => { finish = reject; });
      if (request.action === "cancelCommit") {
        finish?.(new Error("Commit message generation cancelled."));
        return { action: "cancelCommit" };
      }
      return readDiff(request);
    });
    await render(<SourceControl threadID={threadID} invoke={invoke} />);
    await click(button("Diff scope: Changes"));
    await click(button("Uncommitted"));
    await click(button("Commit"));
    expect(container.textContent).toContain("Generating commit message");
    await click(button("Cancel"));
    const commit = invoke.mock.calls.map(([request]) => request).find((request) => request.action === "commit");
    expect(commit && "operationID" in commit && commit.operationID).toEqual(expect.any(String));
    expect(invoke).toHaveBeenCalledWith({ action: "cancelCommit", threadID, operationID: commit?.operationID });
    expect(container.textContent).not.toContain("generation cancelled");
  });
});

describe("Branch picker and Git actions", () => {
  it.each(["before", "after"])("unlocks the draft workspace when the first Git read finishes %s session startup", async order => {
    const choices: GitBranchChoices = {
      isRepo: true, revision, workspaceMode: "newWorktree", defaultBase: main.id, startFromRemote: true,
      canChangeWorkspace: true, refs: [main], worktrees: [],
    };
    const opening = Promise.withResolvers<GitResponse>();
    const finishOpeningRead = () => act(async () => opening.resolve({ action: "branches",
      choices: { ...choices, canChangeWorkspace: false, blockedReason: "Wait for this turn to finish." } }));
    const invoke = vi.fn<GitInvoke>(async request => {
      if (request.action === "branches") return { action: "branches", choices };
      if (request.action === "setWorkspace") return { action: "setWorkspace" };
      throw new Error("Unexpected action");
    }).mockReturnValueOnce(opening.promise);
    await render(<GitWorkspacePicker threadID={threadID} invoke={invoke} busy />);
    if (order === "before") {
      await finishOpeningRead();
      expect(button("Workspace").hasAttribute("disabled")).toBe(true);
    }
    await render(<GitWorkspacePicker threadID={threadID} invoke={invoke} />);
    if (order === "after") await finishOpeningRead();
    expect(button("Workspace").hasAttribute("disabled")).toBe(false);
    await click(button("Workspace"));
    await click(button("New worktree (CoW)"));
    expect(invoke).toHaveBeenCalledWith({ action: "setWorkspace", threadID, choice: { kind: "newWorktree", cow: true } });
  });

  it("switches a draft to a new worktree and picks its base by keyboard", async () => {
    let choices: GitBranchChoices = {
      isRepo: true, revision, workspaceMode: "local", canChangeWorkspace: true, current: "main",
      defaultBase: main.id, startFromRemote: true, refs: [main, release, topic], worktrees: [],
    };
    const invoke = vi.fn<GitInvoke>(async (request) => {
      if (request.action === "branches") return { action: "branches", choices };
      if (request.action === "setWorkspace") {
        const { choice } = request;
        choices = { ...choices, workspaceMode: "newWorktree", selectedBase: main.id, worktreeBranch: "thread-1",
          cow: choice.kind === "newWorktree" && choice.cow };
        return { action: "setWorkspace" };
      }
      if (request.action === "switchBranch") {
        choices = { ...choices, selectedBase: request.ref };
        return { action: "switchBranch" };
      }
      if (request.action === "setStartFromRemote") {
        choices = { ...choices, startFromRemote: request.enabled };
        return { action: "setStartFromRemote" };
      }
      throw new Error("Unexpected action");
    });
    await render(<GitWorkspacePicker threadID={threadID} invoke={invoke} />);
    await click(button("Workspace"));
    await click(button("New worktree"));
    expect(invoke).toHaveBeenCalledWith({ action: "setWorkspace", threadID, choice: { kind: "newWorktree" } });
    expect(button("Workspace").textContent).toBe("Worktree");
    expect(container.textContent).toContain("From main (remote)");
    await act(async () => { openGitBranchPicker(threadID); });
    const search = input("Search refs");
    await act(async () => {
      search.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    await act(async () => {
      search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(invoke).toHaveBeenCalledWith({ action: "switchBranch", threadID, revision, ref: release.id });
    await click(button("Branch: From release (remote)"));
    await click(document.querySelector<HTMLElement>('[role="switch"][aria-label="Start worktree from remote"]')!);
    expect(invoke).toHaveBeenCalledWith({ action: "setStartFromRemote", threadID, enabled: false });
    expect(container.textContent).toContain("From release");
    expect(container.textContent).not.toContain("From release (remote)");
    await click(button("Workspace"));
    await click(button("New worktree (CoW)"));
    expect(invoke).toHaveBeenCalledWith({ action: "setWorkspace", threadID,
      choice: { kind: "newWorktree", branch: "thread-1", base: release.id, cow: true } });
    expect(button("Workspace").textContent).toBe("Worktree (CoW)");
  });

  it("edits the file selection in the confirmation dialog without losing Git IDs", async () => {
    const submit = vi.fn();
    const close = vi.fn();
    await render(<CommitDialog status={status} operation="commit" folder="Docs" submit={submit} close={close} />);
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Docs");
    expect(document.querySelector('[role="checkbox"]')).toBeNull();
    await click(button("Edit"));
    const skip = document.querySelector<HTMLElement>('[role="checkbox"][aria-label="Include skip.txt"]')!;
    await click(skip);
    expect(skip.getAttribute("aria-checked")).toBe("false");
    expect(document.querySelector('[role="checkbox"][aria-label="Include all files"]')?.getAttribute("aria-checked")).toBe("mixed");
    await click(button("Done"));
    expect(submit).not.toHaveBeenCalled();
    await click(button("Commit on new branch"));
    expect(submit).toHaveBeenCalledExactlyOnceWith(["keep.txt"], "", true);
    await click(button("Cancel"));
    expect(close).toHaveBeenCalledOnce();
  });

  it("requires confirmation before sending a default-branch push", async () => {
    const calls: GitRequest[] = [];
    const invoke: GitInvoke = async (request) => {
      calls.push(request);
      if (request.action === "status") return { action: "status", status: { ...status, files: [], aheadCount: 1 } };
      if (request.action === "run") return { action: "run", pushed: "origin/main" };
      throw new Error("Unexpected action");
    };
    await render(<GitActionsControl threadID={threadID} invoke={invoke} />);
    await click(button("Push"));
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Push to default ref?");
    expect(calls.some((request) => request.action === "run")).toBe(false);
    await click(button("Abort"));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await click(button("Push"));
    await click(button("Push to main"));
    expect(calls).toContainEqual(expect.objectContaining({ action: "run", operation: "push", defaultBranch: "continue", revision }));
    expect(container.textContent).toContain("Pushed to origin/main");
  });

  it("runs the primary fast-forward pull for a branch behind upstream", async () => {
    const invoke = vi.fn<GitInvoke>(async (request) => {
      if (request.action === "status") return { action: "status", status: { ...status, files: [], behindCount: 2 } };
      if (request.action === "pull") return { action: "pull", pulled: true };
      throw new Error("Unexpected action");
    });
    await render(<GitActionsControl threadID={threadID} invoke={invoke} />);
    await click(button("Pull"));
    expect(invoke).toHaveBeenCalledWith({ action: "pull", threadID, revision });
    expect(container.textContent).toContain("Pulled");
  });
});
