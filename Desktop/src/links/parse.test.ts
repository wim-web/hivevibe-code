import { expect, test } from "vitest";
import { linkRequest } from "./contract";
import { parseLink, parseWorkspaceLink, shareablePromptURL, workspaceLinkText } from "./parse";

const projectID = "ABCDABCD-0000-0000-0000-000011112222";
const threadID = "11111111-2222-3333-4444-555566667777";
const workspace = "0a".repeat(32);

const prompt = (query: string) => parseLink("hvc://new/v1?" + query);

test("native and preview thread and draft links use the same IDs and case rules", () => {
  const thread = { kind: "thread", workspace, projectID, threadID } as const;
  expect(workspaceLinkText(thread)).toBe(`hvc-preview://thread/v1/${workspace}/${projectID}/${threadID}`);
  expect(parseWorkspaceLink(`  HVC://THREAD/v1/${workspace}/${projectID.toLowerCase()}/${threadID}\n`)).toEqual(thread);
  expect(parseWorkspaceLink(workspaceLinkText({ kind: "draft", workspace, threadID }, "hvc"))).toEqual({ kind: "draft", workspace, threadID });
  for (const text of [
    `hvc://thread/v2/${workspace}/${projectID}/${threadID}`,
    `hvc://thread/v1/${workspace.toUpperCase()}/${projectID}/${threadID}`,
    `hvc://thread/v1/${workspace}/${projectID}/${threadID}?repo=elsewhere`,
    `hvc://thread/v1/${workspace}/${projectID}/%2e%2e/${threadID}`,
    `hvc://draft/v1/${workspace}/${threadID}/`,
    `hvc://user@thread/v1/${workspace}/${projectID}/${threadID}`,
    `hvc://thread:13/v1/${workspace}/${projectID}/${threadID}`,
    `hvc://draft/v1/${workspace}/${threadID}#part`,
    "hvc://new/v1?prompt=ok",
  ]) expect(() => parseWorkspaceLink(text), text).toThrow();
  expect(parseLink("https://hvc-electron/new/v1?prompt=ok")).toBeUndefined();
});

test("settings links resolve pages, anchors and a scoped project", () => {
  expect(parseLink("HVC-PREVIEW://SETTINGS")).toEqual({ type: "settings", page: "general" });
  expect(parseLink("hvc://usage/")).toEqual({ type: "settings", page: "usage" });
  expect(parseLink("hvc://settings/appearance#word-wrap")).toEqual({ type: "settings", page: "appearance", anchor: "word-wrap" });
  expect(parseLink("hvc://settings/open-source-licenses")).toEqual({ type: "settings", page: "about", anchor: "licenses-search" });
  expect(parseLink(`hvc://projects/${projectID}`)).toEqual({ type: "settings", page: "project", projectID });
  expect(parseLink(`hvc://settings/projects?project=${projectID}`)).toEqual({ type: "settings", page: "project", projectID });
  expect(parseLink(`hvc://settings/threads?project=${projectID}#project-permissions`)).toEqual({ type: "settings", page: "threads", projectID, anchor: "project-permissions" });
  for (const text of [
    "hvc://settings/threads#archive-confirmation", "hvc://settings/about?#app-version", "hvc://settings/constructor",
    "hvc://settings/../appearance", "hvc://settings/%61ppearance", "hvc://settings:1/about#app-version",
    "hvc://user@settings/about#app-version", "hvc://usage?machine=remote", "hvc://settings/scheduled-tasks",
    `hvc://projects/${projectID}/extra`, `hvc://settings/projects?project=${projectID}&machine=remote`,
  ]) expect(() => parseLink(text), text).toThrow();
});

test("prompt sharing retains the original encoded text and sanitizes it for review", () => {
  const raw = " \u202Ehello\u200Dthere\r\n🧑‍💻\u2028日本語 + %= & #literal\u{E0061} ";
  const link = shareablePromptURL(raw);
  expect(link).toBeDefined();
  expect(link).toContain("hvc-preview://new/v1?prompt=%20");
  expect(parseLink(link!)).toMatchObject({ kind: "new", prompt: "hellothere\n🧑‍💻\n日本語 + %= & #literal", removedHiddenCharacters: true });
  expect(shareablePromptURL(" \r\t\u200B\u202E\u200D ")).toBeUndefined();
  expect(shareablePromptURL("🌱".repeat(4_001))).toBeUndefined();
  expect(parseLink(shareablePromptURL("🌱".repeat(4_000))!)).toMatchObject({ prompt: "🌱".repeat(4_000) });
});

test("prompt destinations accept only a repository or pull request in the native format", () => {
  expect(prompt("prompt=123+%2B+%25%0A%F0%9F%8C%B1&repo=https%3A%2F%2Fwww.github.com%2FOwner%2FRepo.Git%2F&provider=OpenAI&model=gpt-5-mini")).toEqual({
    kind: "new", prompt: "123 + %\n🌱", removedHiddenCharacters: false, repository: "owner/repo", modelHint: { provider: "openai", model: "gpt-5-mini" },
  });
  for (const pr of ["Owner/Repo/42", "owner/repo%2342", "https%3A%2F%2Fwww.github.com%2FOwner%2FRepo.git%2Fpull%2F42%2Ffiles%23diff"]) {
    expect(prompt(`pr=${pr}&prompt=Inspect+this&repo=other/repo&provider=openai`)).toEqual({
      kind: "pullRequest", repository: "owner/repo", number: 42, url: "https://github.com/owner/repo/pull/42",
      prompt: "Inspect this", removedHiddenCharacters: false,
    });
  }
  expect(prompt("pr=owner/repo/42&prompt=+")).toMatchObject({ prompt: "" });
  for (const query of [
    "repo=owner/repo", "prompt=%20", "prompt=%E2%80%8B", "prompt=%FF", "prompt=%C0%AF", "prompt=%",
    "prompt=one&prompt=two", "prompt=one&%70rompt=two", "prompt=one&broken", "prompt=ok&repo=../repo",
    "prompt=ok&repo=owner/...", "prompt=ok&repo=file:///tmp/repo", "prompt=ok&repo=https://github.com.invalid/a/b",
    "pr=owner/repo/0", "pr=owner/repo/9007199254740992", "pr=https://github.com.invalid/owner/repo/pull/42",
    "pr=owner/repo/42&pr=other/repo/42", "pr=owner/repo/42&prompt=%E2%80%8B", "pr=--owner/repo/42",
    "prompt=valid#fragment", "prompt=" + "x".repeat(8_001),
  ]) expect(() => prompt(query), query.slice(0, 120)).toThrow();
  expect(() => parseLink("hvc://new/v2?prompt=ok")).toThrow();
  expect(() => parseLink("hvc://user@new/v1?prompt=ok")).toThrow();
});

test("IPC confirmation actions accept scoped tokens only", () => {
  expect(linkRequest.parse({ action: "checkout", reviewID: projectID, confirmationID: threadID })).toEqual({ action: "checkout", reviewID: projectID, confirmationID: threadID });
  for (const action of [
    { action: "checkout", reviewID: projectID },
    { action: "checkout", reviewID: projectID, confirmationID: threadID, cwd: "/tmp" },
    { action: "project", reviewID: threadID, projectID: "/tmp", confirmationID: threadID },
    { action: "clone", reviewID: threadID, confirmationID: threadID, remote: "ssh://example.test/repo" },
    { action: "open", url: "hvc:\0//usage" },
    { action: "copyThread", threadID, draft: false },
  ]) expect(linkRequest.safeParse(action).success).toBe(false);
});
