// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLanguage } from "../i18n";
import { GithubPanel, type GithubPanelProps } from "./GithubPanel";
import { pullRequestSnapshot } from "./checks";
import { GithubMarkdown } from "./GithubMarkdown";
import {
  githubRef, parseGithubLocation, type GithubDetail, type GithubInvoke, type GithubOverview, type GithubPermissions, type GithubRequest,
} from "./contract";

const project = "octo/widget";
const pr = githubRef("pullRequest", project, 42);
const issue = githubRef("issue", project, 7);
const sha = "a".repeat(40);
const permissions: GithubPermissions = {
  update: true, comment: true, triage: true, close: true, reopen: false, review: true, approve: true,
  merge: true, autoMerge: false, ready: false, draft: true, queue: false, inQueue: false, updateBranch: false, canRebaseBranch: false,
  maintainerEdits: false, deleteBranch: false, revert: false, mergeMethods: ["squash"], defaultMergeMethod: "squash",
};
const detail: GithubDetail = {
  ref: pr, title: "Improve the widget", state: "open", draft: false, author: "octocat", labels: ["bug"], assignees: [],
  body: "**Widget** change", headSha: sha, baseBranch: "main", headBranch: "feature",
  checks: [], checksAvailable: true, reviewers: [], changedFiles: 1,
};
const issueDetail = { ...detail, ref: issue, title: "Open issue", body: "Issue text", headSha: undefined };
const activity = {
  threads: [], events: [], comments: [{ id: "c1", kind: "issue-comment" as const, body: "A discussion comment.", author: "user",
    canEdit: false, url: pr.url + "#issuecomment-5", createdAt: "2026-01-01T00:00:00Z" }],
};

let parent: HTMLDivElement;
let root: Root;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  parent = document.createElement("div");
  document.body.append(parent);
  root = createRoot(parent);
});
afterEach(async () => {
  await act(async () => root.unmount());
  parent.remove();
});

function TestPanel({invoke, ...props}: Partial<GithubPanelProps> & Pick<GithubPanelProps, "invoke">) {
  const [location, openLocation] = useState(props.location);
  return <GithubPanel scope={{threadId: "test"}} invoke={invoke} openExternal={() => {}} copyLink={() => {}}
    openLocation={openLocation} {...props} location={location}/>;
}

async function render(invoke: GithubInvoke, props: Partial<GithubPanelProps> = {}) {
  await act(async () => { root.render(<TestPanel invoke={invoke} {...props}/>); });
}
async function clickText(text: string) {
  const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === text);
  expect(button, text).toBeTruthy();
  await act(async () => button!.click());
}
async function clickLabel(label: string) {
  const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.getAttribute("aria-label") === label);
  expect(button, label).toBeTruthy();
  await act(async () => button!.click());
}
async function setText(selector: string, value: string) {
  const field = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
  const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")!.set!;
  await act(async () => {
    setter.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function clickMenu(role: string, text: string) {
  const item = [...document.querySelectorAll<HTMLElement>(`[role="${role}"]`)].find((node) => node.textContent?.trim() === text);
  expect(item, text).toBeTruthy();
  await act(async () => item!.click());
}
function requestStub(granted: Partial<GithubPermissions> = {}, stack?: GithubOverview["stack"]) {
  return vi.fn<GithubInvoke>(async (request: GithubRequest) => {
    const selected = "target" in request && request.target === issue.url ? issueDetail : detail;
    switch (request.op) {
      case "repository": return {type: "repository", repository: project};
      case "viewPullRequest": return {type: "updated", ref: selected.ref};
      case "link": return {type: "updated", ref: selected.ref, detail: selected};
      case "list": return { type: "list", repository: project, items: request.kind === "issue" ? [issueDetail] : [detail] };
      case "links": return { type: "links", links: {
        pullRequests: [{ reference: pr.url, title: detail.title }], issues: [{ reference: issue.url, title: issueDetail.title }],
      } };
      case "detail": return { type: "detail", detail: selected };
      case "overview": return { type: "overview", overview: { detail: selected, permissions: { ...permissions, ...granted }, linkedPullRequests: [], stack } };
      case "activity": return { type: "activity", activity };
      case "files": return { type: "files", files: [{ path: "widget.txt", status: "modified", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-old\n+new", digest: "f".repeat(64), legacyDigest: "b".repeat(32) }] };
      case "review": return { type: "updated", ref: pr, detail };
      case "merge": return { type: "updated", ref: pr, detail: { ...detail, state: "merged" } };
      case "updatePullRequest": return { type: "updated", ref: pr, detail };
      case "pendingComment": return { type: "commentReceipt" };
      case "prepareComment": return { type: "commentBaseline", baseline: { viewer: "user", previousId: 12 } };
      case "comment": return { type: "commentPending", ref: issue, body: request.body, baseline: { viewer: "user", previousId: 12 }, message: "Unconfirmed" };
      case "checkComment": return { type: "commentCheck", found: true };
      default: throw new Error("Unexpected operation: " + request.op);
    }
  });
}

it("uses only the conversation's linked items and never fetches repository lists", async () => {
  const invoke = requestStub();
  await render(invoke);
  expect(invoke.mock.calls.map(([request]) => request.op)).toEqual(["links"]);
  expect(parent.textContent).toContain(detail.title);
  expect(parent.textContent).toContain(issueDetail.title);
  expect(parent.textContent).not.toContain("Pull requests");
  expect(parent.textContent).not.toContain("Issues");
});

function linkButton(text: string) {
  const button = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
    .find(item => item.textContent?.trim() === text);
  expect(button, text).toBeDefined();
  return button!;
}

it("validates link kind and target in the dialog and cancels without requesting a link", async () => {
  const invoke = requestStub();
  await render(invoke);
  await clickText("Link pull request");
  expect(linkButton("Link").disabled).toBe(true);
  for (const value of ["#0", "not-a-url", issue.url]) {
    await setText('[role="dialog"] input', value);
    expect(document.querySelector('[role="dialog"] [role=alert]')?.textContent).toContain("pull request URL");
    expect(linkButton("Link").disabled).toBe(true);
  }
  await setText('[role="dialog"] input', pr.url);
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("github.com/octo/widget #42");
  expect(linkButton("Link").disabled).toBe(false);
  await act(async () => linkButton("Cancel").click());
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(invoke.mock.calls.map(([request]) => request.op)).toEqual(["links"]);
});

it("resolves a numbered pull request in this thread's repository before accepting Enter", async () => {
  const invoke = requestStub();
  await render(invoke);
  await clickText("Link pull request");
  await setText('[role="dialog"] input', " #42 ");
  const input = document.querySelector<HTMLInputElement>('[role="dialog"] input')!;
  expect(linkButton("Link").disabled).toBe(false);
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("github.com/octo/widget #42");
  const enter = (isComposing: boolean) => input.dispatchEvent(new KeyboardEvent("keydown", {key: "Enter", bubbles: true, isComposing}));
  await act(async () => { enter(true); });
  expect(invoke.mock.calls.map(([request]) => request.op)).toEqual(["links", "repository"]);
  await act(async () => { enter(false); });
  expect(invoke).toHaveBeenCalledWith({op: "link", scope: {threadId: "test"}, kind: "pullRequest", target: "#42"});
  expect(parent.querySelector(".gh-detail h2")?.textContent).toBe(detail.title);
});

it("allows an explicit issue URL even when there is no local GitHub remote", async () => {
  const invoke = requestStub();
  await render(invoke);
  await clickText("Link issue");
  invoke.mockRejectedValueOnce(new Error("Missing repository"));
  await setText('[role="dialog"] input', "#7");
  expect(linkButton("Link").disabled).toBe(true);
  expect(document.querySelector('[role="dialog"] [role=alert]')?.textContent).toContain("full issue URL");
  await setText('[role="dialog"] input', issue.url);
  await act(async () => linkButton("Link").click());
  expect(invoke).toHaveBeenCalledWith({op: "link", scope: {threadId: "test"}, kind: "issue", target: issue.url});
  expect(parent.querySelector(".gh-detail h2")?.textContent).toBe(issueDetail.title);
});

it("copies a linked URL from the row menu without making a GitHub request", async () => {
  const invoke = requestStub();
  const copyLink = vi.fn();
  await render(invoke, {copyLink});
  await clickLabel("Actions for #42");
  const copy = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(item => item.textContent === "Copy link");
  expect(copy).toBeDefined();
  await act(async () => copy!.click());
  expect(copyLink).toHaveBeenCalledWith(pr.url);
  expect(invoke.mock.calls.map(([request]) => request.op)).toEqual(["links"]);
});

it("marks an item linked elsewhere, and offers to link it only while it is not", async () => {
  const invoke = requestStub();
  const respond = invoke.getMockImplementation()!;
  let linked = true;
  invoke.mockImplementation(async (request) => {
    if (request.op === "link") linked = true;
    if (request.op === "links" && !linked) return {type: "links", links: {pullRequests: [], issues: []}};
    return respond(request);
  });
  const mark = () => parent.querySelector('[role="note"][aria-label="Linked to thread"]');
  const button = () => parent.querySelector('[aria-label="Link to thread"]');
  const location = {ref: pr, tab: "summary" as const};
  await render(invoke, {location, trackingRevision: 1});
  expect(mark()).toBeTruthy();
  expect(button()).toBeNull();

  linked = false;
  await render(invoke, {location, trackingRevision: 2});
  expect(mark()).toBeNull();
  await clickLabel("Link to thread");
  expect(invoke).toHaveBeenCalledWith({op: "link", scope: {threadId: "test"}, kind: "pullRequest", target: pr.url});
  expect(mark()).toBeTruthy();
  expect(button()).toBeNull();
});

it("opens a checks deep link from the selected Summary tab", async () => {
  const invoke = requestStub();
  await render(invoke, {location: {ref: pr, tab: "checks"}});
  const segments = Array.from(parent.querySelectorAll("[data-slot=toggle]"));
  expect(segments.map(item => item.textContent)).toEqual(["Summary", "Timeline", "Code"]);
  expect(segments[0]?.getAttribute("aria-pressed")).toBe("true");
  expect(document.querySelector(".gh-checks")?.textContent).toContain("No checks reported");
  await clickText("Code");
  expect(document.querySelector(".gh-checks")).toBeNull();
});

it.each([
  ["en", "1 running", "Running", "Queued", "Pending"],
  ["ja", "1 件実行中", "実行中", "キュー待ち", "保留中"],
] as const)("opens checks from the summary text and distinguishes running jobs in %s", async (language, summary, running, queued, pending) => {
  setLanguage(language);
  try {
    const url = "https://github.com/octo/widget/actions/runs/1/job/2";
    const invoke = requestStub();
    invoke.mockResolvedValueOnce({type: "detail", detail: {...detail, checks: [
      {name: "Build", workflow: "CI", phase: "pending", status: "IN_PROGRESS", url},
      {name: "Tests", phase: "pending", status: "QUEUED"},
      {name: "External", phase: "pending", status: "PENDING"},
    ]}});
    const openExternal = vi.fn();
    await render(invoke, {location: {ref: pr, tab: "summary"}, openExternal});
    await clickText(summary);
    const rows = document.querySelectorAll<HTMLElement>(".gh-check-row");
    expect([...rows].map(row => row.textContent)).toEqual(["BuildCI · " + running, "Tests" + queued, "External" + pending]);
    expect(rows[1]?.querySelector("button")).toBeNull();
    const name = [...rows[0]!.querySelectorAll("span")].find(node => node.textContent === "Build");
    await act(async () => name!.click());
    expect(openExternal).toHaveBeenCalledWith(url);
  } finally {
    setLanguage(navigator.language);
  }
});

it("updates an open checks popup from tracking without fetching the detail or timeline again", async () => {
  const invoke = requestStub();
  const location = {ref: pr, tab: "checks" as const};
  const show = (value: GithubDetail) => render(invoke, {location, observation: {detail: value, snapshot: pullRequestSnapshot(value, 1)}});
  await show({...detail, checks: [{ name: "Build", status: "IN_PROGRESS", phase: "pending" }]});
  expect(invoke).toHaveBeenCalledWith({op: "viewPullRequest", scope: {threadId: "test"}, target: pr.url, visible: true});
  expect(document.querySelector(".gh-checks")?.textContent).toContain("Running");
  invoke.mockClear();
  await show({...detail, checks: [{ name: "Build", status: "SUCCESS", phase: "passed" }]});
  expect(parent.textContent).toContain("1/1 passed");
  expect(document.querySelector(".gh-checks")?.textContent).toContain("Passed");
  expect(invoke).not.toHaveBeenCalled();
  await render(invoke, {location, visible: false});
  expect(invoke).toHaveBeenCalledWith({op: "viewPullRequest", scope: {threadId: "test"}, target: pr.url, visible: false});
});

it("keeps log and rerun actions separate from opening a failed check", async () => {
  const invoke = requestStub();
  const url = "https://github.com/octo/widget/actions/runs/1/job/2";
  invoke.mockResolvedValueOnce({type: "detail", detail: {...detail, checks: [
    {name: "Build", phase: "failed", status: "FAILURE", url},
  ]}});
  const openExternal = vi.fn();
  await render(invoke, {location: {ref: pr, tab: "checks"}, openExternal});
  invoke.mockResolvedValueOnce({type: "log", text: "Build error", truncated: false});
  await clickText("View log");
  expect(document.querySelector(".gh-log")?.textContent).toContain("Build error");
  await clickText("Rerun");
  expect(document.querySelector(".gh-confirm")?.textContent).toContain("Rerun Build?");
  expect(openExternal).not.toHaveBeenCalled();
});

it("lets the user retry a failed request without losing the selected item", async () => {
  const invoke = requestStub();
  invoke.mockRejectedValueOnce(new Error("Error invoking remote method 'hvc:github': Error: Host unavailable"));
  await render(invoke, {location: {ref: pr, tab: "summary"}});
  expect(parent.querySelector('[data-slot="empty-description"]')?.textContent).toBe("Host unavailable");
  await clickText("Retry");
  expect(parent.querySelector(".gh-detail h2")?.textContent).toBe(detail.title);
});

it("opens a linked pull request and submits a line review on the displayed commit", async () => {
  const invoke = requestStub();
  await render(invoke);
  const row = parent.querySelector<HTMLButtonElement>(".gh-result-row")!;
  expect(row.textContent).toContain("Improve the widget");
  await act(async () => row.click());
  expect(parent.querySelector(".gh-detail h2")?.textContent).toBe(detail.title);
  await clickText("Code");
  await clickText("widget.txt");
  await clickLabel("Comment on new line 1");
  await setText(".gh-inline-note textarea", "Please add a test.");
  await clickText("Queue comment");
  await clickText("Submit review");
  expect(invoke.mock.calls.map(([request]) => request).find((request) => request.op === "review")).toMatchObject({
    scope: { threadId: "test" }, target: pr.url, expectedHeadSha: sha, verdict: "comment",
    comments: [{ path: "widget.txt", line: 1, side: "new", body: "Please add a test." }],
  });
});

it("opens a discussion anchor and confirms a merge on the same button", async () => {
  const invoke = requestStub();
  await render(invoke, { location: parseGithubLocation(pr.url + "#issuecomment-5") });
  expect(parent.querySelector('[data-gh-anchor="issuecomment-5"]')?.textContent).toContain("A discussion comment.");
  const button = parent.querySelector<HTMLButtonElement>('[aria-label="Squash and merge"]')!;
  await act(async () => button.click());
  expect(invoke.mock.calls.some(([request]) => request.op === "merge")).toBe(false);
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  expect(button.getAttribute("aria-label")).toBe("Confirm merge?");
  expect(button.querySelector(".lucide-check")).toBeTruthy();
  await act(async () => button.click());
  expect(invoke.mock.calls.map(([request]) => request).find((request) => request.op === "merge")).toMatchObject({
    target: pr.url, expectedHeadSha: sha, expectedBase: "main", method: "squash",
  });
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
});

it("expires inline merge confirmation after three seconds and requires a fresh confirmation", async () => {
  const invoke = requestStub();
  setLanguage("ja");
  vi.useFakeTimers();
  try {
    await render(invoke, { location: { ref: pr, tab: "summary" } });
    await clickLabel("スカッシュしてマージ");
    await act(async () => { vi.advanceTimersByTime(2999); });
    expect(parent.querySelector('[aria-label="マージしますか？"]')).toBeTruthy();
    await act(async () => { vi.advanceTimersByTime(1); });
    await clickLabel("スカッシュしてマージ");
    expect(invoke.mock.calls.some(([request]) => request.op === "merge")).toBe(false);
    await clickLabel("マージしますか？");
    expect(invoke.mock.calls.filter(([request]) => request.op === "merge")).toHaveLength(1);
  } finally {
    vi.useRealTimers();
    setLanguage(navigator.language);
  }
});

it("cancels inline confirmation on escape, tab, outside press, loss of focus or a new revision", async () => {
  const invoke = requestStub();
  const location = { ref: pr, tab: "summary" as const };
  await render(invoke, { location });
  const button = parent.querySelector<HTMLButtonElement>('[aria-label="Squash and merge"]')!;
  for (const cancel of [
    () => button.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
    () => button.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true })),
    () => document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })),
    () => button.blur(),
    () => window.dispatchEvent(new Event("blur")),
  ]) {
    await act(async () => { button.focus(); button.click(); });
    expect(button.getAttribute("aria-label")).toBe("Confirm merge?");
    await act(async () => { cancel(); });
    expect(button.getAttribute("aria-label")).toBe("Squash and merge");
  }
  await clickLabel("Squash and merge");
  const changed = { ...detail, headSha: "b".repeat(40) };
  await render(invoke, { location, observation: { detail: changed, snapshot: pullRequestSnapshot(changed, 2) } });
  await clickLabel("Squash and merge");
  expect(invoke.mock.calls.some(([request]) => request.op === "merge")).toBe(false);
});

it("disables the merge button while writing and shows failures in the panel", async () => {
  const invoke = requestStub();
  await render(invoke, { location: { ref: pr, tab: "summary" } });
  const pending = Promise.withResolvers<never>();
  invoke.mockReturnValueOnce(pending.promise);
  await clickLabel("Squash and merge");
  await clickLabel("Confirm merge?");
  expect(parent.querySelector<HTMLButtonElement>('[aria-label="Merging..."]')?.disabled).toBe(true);
  await act(async () => pending.reject(new Error("Head changed")));
  expect(parent.querySelector('[role="alert"]')?.textContent).toContain("Head changed");
  await clickLabel("Squash and merge");
  expect(invoke.mock.calls.filter(([request]) => request.op === "merge")).toHaveLength(1);
});

it("keeps the list of affected pull requests in the stack merge dialog", async () => {
  const invoke = requestStub({ stackMerge: true }, { number: 1, layers: [
    { ref: githubRef("pullRequest", project, 41), title: "First layer", headSha: "b".repeat(40), state: "open" },
    { ref: pr, title: detail.title, headSha: sha, state: "open" },
  ] });
  await render(invoke, { location: { ref: pr, tab: "summary" } });
  await clickLabel("Merge through this layer");
  const dialog = document.querySelector('[role="alertdialog"]');
  expect(dialog?.textContent).toContain("First layer");
  expect(dialog?.textContent).toContain(detail.title);
  expect(invoke.mock.calls.some(([request]) => request.op === "merge")).toBe(false);
});

it("keeps the warning about future pushes in the auto-merge dialog", async () => {
  const invoke = requestStub({ merge: false, autoMerge: true });
  await render(invoke, { location: { ref: pr, tab: "summary" } });
  await clickLabel("Enable auto-merge");
  expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain("GitHub may merge later pushes");
  expect(invoke.mock.calls.some(([request]) => request.op === "merge")).toBe(false);
});

it("shows why a blocked pull request cannot be merged instead of a merge button", async () => {
  const invoke = requestStub({ merge: false, mergeBlock: "review" });
  await render(invoke, { location: { ref: pr, tab: "summary" } });
  expect(parent.querySelector('[role="note"][aria-label="Approval required"]')).toBeTruthy();
  expect(parent.querySelector('[aria-label="Squash and merge"]')).toBeNull();
  await clickLabel("More pull request actions");
  expect([...document.querySelectorAll('[role="menuitem"]')].map((node) => node.textContent)).not.toContain("Bypass rules and merge");
});

it("confirms an admin bypass merge in a dialog before sending it", async () => {
  const invoke = requestStub({ merge: false, adminMerge: true, mergeBlock: "review" });
  await render(invoke, { location: { ref: pr, tab: "summary" } });
  expect(parent.querySelector('[role="note"][aria-label="Approval required"]')).toBeTruthy();
  await clickLabel("More pull request actions");
  await clickMenu("menuitem", "Bypass rules and merge");
  expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain("Merges even if the reviews and checks");
  expect(invoke.mock.calls.some(([request]) => request.op === "merge")).toBe(false);
  await clickText("Confirm");
  expect(invoke.mock.calls.map(([request]) => request).find((request) => request.op === "merge")).toMatchObject({
    target: pr.url, expectedHeadSha: sha, method: "squash", admin: true,
  });
});

it("keeps secondary pull request actions in the overflow menu and confirms each in a dialog", async () => {
  const invoke = requestStub({ mergeMethods: ["squash", "merge"] });
  await render(invoke, { location: { ref: pr, tab: "summary" } });
  const updates = () => invoke.mock.calls.map(([request]) => request).filter((request) => request.op === "updatePullRequest");

  await clickLabel("More pull request actions");
  expect([...document.querySelectorAll('[role="menuitem"]')].map((node) => node.textContent)).toEqual([
    "Convert to draft", "Change base branch…", "Close pull request",
  ]);
  await clickMenu("menuitemradio", "Merge commit");
  await clickLabel("Merge commit");
  await clickLabel("Confirm merge?");
  expect(invoke.mock.calls.map(([request]) => request).find((request) => request.op === "merge")).toMatchObject({ method: "merge" });

  await clickLabel("More pull request actions");
  await clickMenu("menuitem", "Convert to draft");
  expect(updates()).toEqual([]);
  await clickText("Confirm");
  expect(updates()).toMatchObject([{ target: pr.url, expectedHeadSha: sha, ready: false }]);

  await clickLabel("More pull request actions");
  await clickMenu("menuitem", "Change base branch…");
  const change = () => [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].find((node) => node.textContent === "Change base")!;
  expect(change().disabled).toBe(true);
  await setText('[role="alertdialog"] input', " develop ");
  await act(async () => change().click());
  expect(updates()[1]).toMatchObject({ target: pr.url, expectedBase: "main", base: "develop" });
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
});

it("folds timeline comments until they are expanded and remembers the chosen order", async () => {
  const invoke = requestStub();
  await render(invoke, { location: { ref: pr, tab: "timeline" } });
  const timeline = () => parent.querySelector(".gh-timeline")?.textContent;
  expect(timeline()).toContain("1 comment");
  expect(timeline()).not.toContain("A discussion comment.");
  const group = parent.querySelector<HTMLButtonElement>(".gh-group-toggle")!;
  expect(group.getAttribute("aria-expanded")).toBe("false");
  await act(async () => group.click());
  expect(group.getAttribute("aria-expanded")).toBe("true");
  expect(timeline()).toContain("A discussion comment.");
  await clickText("Newest first");
  expect(parent.textContent).toContain("Oldest first");
  expect(localStorage.getItem("hvc:github:timeline-newest-first")).toBe("false");
  await clickText("Summary");
  expect(parent.querySelector(".gh-summary .gh-timeline")?.textContent).toContain("A discussion comment.");
});

it("retains an unconfirmed comment across remount and checks it before allowing another", async () => {
  const invoke = requestStub();
  const location = parseGithubLocation(issue.url);
  await render(invoke, { location });
  await clickLabel("Write a comment");
  await setText(".gh-comment-form textarea", "A comment to recover.");
  await clickText("Submit");
  const posts = () => invoke.mock.calls.map(([request]) => request).filter((request) => request.op === "comment");
  expect(posts()).toMatchObject([{ body: "A comment to recover.", baseline: { viewer: "user", previousId: 12 } }]);
  await act(async () => { root.unmount(); });
  root = createRoot(parent);
  await render(invoke, { location });
  await clickLabel("Write a comment");
  expect(parent.querySelector<HTMLTextAreaElement>(".gh-comment-form textarea")?.value).toBe("A comment to recover.");
  await clickText("Check result");
  expect(posts()).toHaveLength(1);
  expect(invoke.mock.calls.map(([request]) => request).find((request) => request.op === "checkComment")).toMatchObject({
    target: issue.url, body: "A comment to recover.", baseline: { viewer: "user", previousId: 12 },
  });
});

it("renders safe Markdown media, including authenticated video bytes from the host", async () => {
  const mediaUrl = "https://github.com/user-attachments/assets/demo-clip";
  const invoke = vi.fn<GithubInvoke>(async () => ({ type: "media", data: {
    mimeType: "video/mp4", bytes: Uint8Array.of(1, 2, 3),
  } }));
  const create = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
  const revoke = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");
  Object.defineProperty(URL, "createObjectURL", { configurable: true, value: () => "blob:fixture-asset" });
  Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: () => {} });
  try {
    const text = "Inline <img src='img/widget.png' onclick='alert(1)' alt='Widget diagram'>.\n\n" +
      '<script src="https://attacker.example/script.js"></script>\n\n' +
      "<details>\n<summary>Demo</summary>\n" + "<video src='" + mediaUrl + "'></video>\n</details>";
    await act(async () => root.render(<GithubMarkdown text={text} base={pr.url} detail={detail} invoke={invoke} scope={{ threadId: "test" }}
      nav={{ openExternal: () => {}, openLocation: () => {} }} />));
    const image = parent.querySelector("img");
    expect(image?.src).toBe("https://raw.githubusercontent.com/octo/widget/" + sha + "/img/widget.png");
    expect(image?.hasAttribute("onclick")).toBe(false);
    expect(parent.querySelector("script")).toBeNull();
    expect(parent.querySelector("summary")?.textContent).toBe("Demo");
    await clickText("Preview");
    expect(invoke).toHaveBeenCalledWith({ op: "media", scope: { threadId: "test" }, target: pr.url,
      kind: "pullRequest", url: mediaUrl, mediaKind: "video" });
    expect(parent.querySelector("video")?.src).toBe("blob:fixture-asset");
    await act(async () => root.render(null));
  } finally {
    if (create) Object.defineProperty(URL, "createObjectURL", create);
    else Reflect.deleteProperty(URL, "createObjectURL");
    if (revoke) Object.defineProperty(URL, "revokeObjectURL", revoke);
    else Reflect.deleteProperty(URL, "revokeObjectURL");
  }
});
