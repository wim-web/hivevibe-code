import { parseGithubLocation, type GithubActivity, type GithubComment, type GithubReviewThread } from "./contract";

export type TimelineEvent = GithubActivity["events"][number];
export type TimelineEntry =
  | { type: "comment"; key: string; date: string; comment: GithubComment }
  | { type: "thread"; key: string; date: string; thread: GithubReviewThread }
  | { type: "event"; key: string; date: string; event: TimelineEvent };
export type TimelineRow =
  | { type: "opened"; key: string }
  | { type: "entry"; key: string; entry: TimelineEntry }
  | { type: "group"; key: string; comments: GithubComment[] };

export function commentAnchor(comment: GithubComment) {
  return comment.url ? parseGithubLocation(comment.url)?.anchor : undefined;
}

// Oldest first. Entries with the same time keep the order GitHub returned.
export function timelineEntries(activity: GithubActivity | undefined): TimelineEntry[] {
  if (!activity) return [];
  return [
    ...activity.comments.map((comment) => ({ type: "comment" as const, date: comment.createdAt, key: comment.id, comment })),
    ...activity.threads.map((thread) => ({ type: "thread" as const, date: thread.comments.at(-1)?.createdAt ?? "", key: thread.id, thread })),
    ...activity.events.map((event) => ({ type: "event" as const, date: event.createdAt, key: event.id, event })),
  ].sort((left, right) => left.date.localeCompare(right.date));
}

function conversational(entry: TimelineEntry) {
  return entry.type === "comment" && !["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(entry.comment.reviewState ?? "");
}

// Consecutive plain comments fold into one row. Verdicts, review threads, commits and events stay separate.
export function timelineRows(entries: TimelineEntry[], options: { openedAt?: string; newestFirst: boolean; grouped: boolean }): TimelineRow[] {
  const ordered: TimelineRow[] = entries.map((entry) => ({ type: "entry", key: entry.key, entry }));
  if (options.openedAt) {
    const index = entries.findIndex((entry) => entry.date >= options.openedAt!);
    ordered.splice(index < 0 ? ordered.length : index, 0, { type: "opened", key: "opened" });
  }
  if (options.newestFirst) ordered.reverse();
  if (!options.grouped) return ordered;
  const rows: TimelineRow[] = [];
  for (const row of ordered) {
    const previous = rows.at(-1);
    if (row.type === "entry" && row.entry.type === "comment" && conversational(row.entry)) {
      if (previous?.type === "group") previous.comments.push(row.entry.comment);
      else rows.push({ type: "group", key: "group-" + row.key, comments: [row.entry.comment] });
    } else rows.push(row);
  }
  return rows;
}

export function timelineCounts(activity: GithubActivity | undefined) {
  if (!activity) return;
  return {
    comments: activity.comments.filter((comment) => comment.kind === "issue-comment").length,
    commits: activity.events.filter((event) => event.commit).length,
    partial: Boolean(activity.nextCursor),
  };
}
