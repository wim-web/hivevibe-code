import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { githubRef } from "./contract";
import { createCommentReceiptStore, createIssueReceiptStore } from "./receipts";

it("opens native issue receipts and changes only the requested entry", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hvc-issue-receipt-test-"));
  try {
    const first = "octo/widget/" + "a".repeat(64);
    const second = "octo/widget/" + "b".repeat(64);
    const filename = join(directory, "pending-issue-creations.json");
    const native = {
      input: { title: "One", body: "Pending", labels: ["bug"], assignees: [] },
      viewerID: "USER_1", previousNumber: 18,
    };
    await writeFile(filename, JSON.stringify({ [first]: native, [second]: { ...native, extension: "retain" } }));
    const store = createIssueReceiptStore(directory);
    expect(await store.load(first)).toEqual({ input: native.input, viewerId: "USER_1", previousNumber: 18 });
    await store.save(first, { input: native.input, viewerId: "USER_1", previousNumber: 20 });
    expect(JSON.parse(await readFile(filename, "utf8"))).toMatchObject({
      [first]: { ...native, previousNumber: 20 }, [second]: { ...native, extension: "retain" },
    });
    await store.save(first, undefined);
    expect(JSON.parse(await readFile(filename, "utf8"))).toEqual({ [second]: { ...native, extension: "retain" } });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("loads a saved issue comment receipt with the original account and comment identifiers", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hvc-comment-receipt-test-"));
  try {
    const ref = githubRef("issue", "octo/widget", 7);
    const native = { body: "Awaiting result", issueID: "I-node", viewerID: "U-viewer", previousIDs: ["C-old"] };
    const filename = join(directory, "pending-issue-comments.json");
    await writeFile(filename, JSON.stringify({ [ref.url]: native }));
    const store = createCommentReceiptStore(directory);
    const receipt = await store.load(ref);
    expect(receipt).toEqual({
      body: native.body, baseline: { viewer: "", viewerId: native.viewerID, targetId: native.issueID, previousNodeIds: ["C-old"], previousId: 0 },
    });
    await store.save(ref, receipt);
    expect(JSON.parse(await readFile(filename, "utf8"))).toMatchObject({ [ref.url]: native });
    await store.save(ref, undefined);
    expect(JSON.parse(await readFile(filename, "utf8"))).toEqual({});
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
