import { z } from "zod";
import { WorkspaceDirectory } from "../workspace/io";
import { githubRepository } from "./contract";
import type { GithubIssueCreationReceipt, GithubServiceOptions } from "./service";

const filename = "pending-issue-creations.json";
const input = z.object({
  title: z.string(), body: z.string(), labels: z.array(z.string()), assignees: z.array(z.string()),
});
const nativeReceipt = z.object({ input, viewerID: z.string().min(1), previousNumber: z.number().int().nonnegative() });
const contents = z.record(z.string(), z.unknown());
const invalidReceipt = "The saved GitHub issue submission receipt is unreadable.";

function receiptKey(key: string) {
  const match = /^(.+)\/([a-f0-9]{64})$/.exec(key);
  if (!match || !githubRepository.safeParse(match[1]).success) throw new Error(invalidReceipt);
  return key;
}

function read(directory: WorkspaceDirectory, name = filename) {
  const file = directory.read(name);
  if (!file) return {};
  if (file.length > 16 * 1024 * 1024) throw new Error(invalidReceipt);
  try { return contents.parse(JSON.parse(file.toString("utf8"))); }
  catch { throw new Error(invalidReceipt); }
}

export function createIssueReceiptStore(root: string): NonNullable<GithubServiceOptions["issueReceipts"]> {
  return {
    load(key: string): GithubIssueCreationReceipt | undefined {
      const name = receiptKey(key);
      const directory = WorkspaceDirectory.open(root);
      try {
        const row = read(directory)[name];
        if (row === undefined) return;
        const data = nativeReceipt.safeParse(row);
        if (!data.success) throw new Error(invalidReceipt);
        return { input: data.data.input, viewerId: data.data.viewerID, previousNumber: data.data.previousNumber };
      } finally { directory.close(); }
    },
    save(key: string, receipt: GithubIssueCreationReceipt | undefined): void {
      const name = receiptKey(key);
      const directory = WorkspaceDirectory.open(root);
      try {
        const rows = read(directory);
        if (receipt) rows[name] = nativeReceipt.parse({ input: receipt.input, viewerID: receipt.viewerId, previousNumber: receipt.previousNumber });
        else delete rows[name];
        directory.write(filename, JSON.stringify(rows));
      } finally { directory.close(); }
    },
  };
}

const issueCommentsFilename = "pending-issue-comments.json";
const pullCommentsFilename = "pending-pull-request-comments.json";
const nativeComment = z.object({
  body: z.string(), issueID: z.string(), viewerID: z.string(), previousIDs: z.array(z.string()),
  previousId: z.number().int().nonnegative().optional(), viewer: z.string().optional(),
});

export function createCommentReceiptStore(root: string): NonNullable<GithubServiceOptions["commentReceipts"]> {
  return {
    load(ref) {
      const directory = WorkspaceDirectory.open(root);
      try {
        const raw = read(directory, ref.kind === "issue" ? issueCommentsFilename : pullCommentsFilename)[ref.url];
        if (!raw) return;
        const data = nativeComment.parse(raw);
        return { body: data.body, baseline: { viewer: data.viewer ?? "", previousId: data.previousId ?? 0,
          targetId: data.issueID || undefined, viewerId: data.viewerID || undefined, previousNodeIds: data.previousIDs } };
      } finally { directory.close(); }
    },
    save(ref, receipt) {
      const directory = WorkspaceDirectory.open(root);
      const filename = ref.kind === "issue" ? issueCommentsFilename : pullCommentsFilename;
      try {
        const entries = read(directory, filename);
        if (receipt) entries[ref.url] = nativeComment.parse({ body: receipt.body, issueID: receipt.baseline.targetId ?? "",
          viewerID: receipt.baseline.viewerId ?? "", previousIDs: receipt.baseline.previousNodeIds ?? [],
          previousId: receipt.baseline.previousId, viewer: receipt.baseline.viewer });
        else delete entries[ref.url];
        directory.write(filename, JSON.stringify(entries));
      } finally { directory.close(); }
    },
  };
}
