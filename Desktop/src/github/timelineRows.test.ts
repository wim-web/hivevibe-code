import { expect, it } from "vitest";
import type { GithubActivity, GithubComment } from "./contract";
import { timelineCounts, timelineEntries, timelineRows } from "./timelineRows";

const comment = (id: string, createdAt: string, extra: Partial<GithubComment> = {}): GithubComment =>
  ({ id, kind: "issue-comment", body: id, author: "octocat", createdAt, canEdit: false, ...extra });
const activity: GithubActivity = {
  comments: [
    comment("first", "2026-01-02T00:00:00Z"),
    comment("second", "2026-01-03T00:00:00Z", { author: "hubot" }),
    comment("approval", "2026-01-05T00:00:00Z", { kind: "review", reviewState: "APPROVED" }),
    comment("reviewed", "2026-01-06T00:00:00Z", { kind: "review", reviewState: "COMMENTED" }),
  ],
  threads: [{ id: "thread", path: "widget.txt", isResolved: false, isOutdated: false, canReply: true, canResolve: true, canUnresolve: false,
    comments: [comment("inline", "2026-01-04T00:00:00Z", { kind: "review-comment" })] }],
  events: [{ id: "commit", type: "PullRequestCommit", createdAt: "2026-01-01T00:00:00Z", commit: { sha: "a".repeat(40), title: "Fix widget" } }],
};
const shape = (rows: ReturnType<typeof timelineRows>) => rows.map((row) => row.type === "group" ? row.comments.map((item) => item.id) : row.key);

it("folds consecutive comments and keeps verdicts, threads and commits as their own rows", () => {
  const entries = timelineEntries(activity);
  expect(entries.map((entry) => entry.key)).toEqual(["commit", "first", "second", "thread", "approval", "reviewed"]);
  const oldestFirst = timelineRows(entries, { openedAt: "2026-01-01T12:00:00Z", newestFirst: false, grouped: true });
  expect(shape(oldestFirst)).toEqual(["commit", "opened", ["first", "second"], "thread", "approval", ["reviewed"]]);
  expect(oldestFirst[2]?.key).toBe("group-first");
  expect(shape(timelineRows(entries, { openedAt: "2026-01-01T12:00:00Z", newestFirst: true, grouped: true })))
    .toEqual([["reviewed"], "approval", "thread", ["second", "first"], "opened", "commit"]);
});

it("lists every entry separately in a discussion and omits the opening row until the history is complete", () => {
  const entries = timelineEntries(activity);
  expect(shape(timelineRows(entries, { newestFirst: false, grouped: false })))
    .toEqual(["commit", "first", "second", "thread", "approval", "reviewed"]);
  expect(shape(timelineRows(entries, { openedAt: "2027-01-01T00:00:00Z", newestFirst: false, grouped: false })).at(-1)).toBe("opened");
  expect(timelineEntries(undefined)).toEqual([]);
});

it("counts discussion comments and commits, and marks a partial history", () => {
  expect(timelineCounts(activity)).toEqual({ comments: 2, commits: 1, partial: false });
  expect(timelineCounts({ ...activity, nextCursor: "older" })?.partial).toBe(true);
  expect(timelineCounts(undefined)).toBeUndefined();
});
