import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createHistoryReader } from "./history";

const requireFromSource = createRequire(import.meta.url);
const sidecarPath = join(import.meta.dirname, "../../../Sidecar");
let root: string;
let reader: ReturnType<typeof createHistoryReader>;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "hvc-history-reader-"));
  const workerPath = join(root, "history-worker.cjs");
  await build({
    entryPoints: [join(import.meta.dirname, "history-worker.ts")], outfile: workerPath,
    platform: "node", bundle: true, format: "cjs", target: "node22",
    plugins: [{
      name: "resolve-installed-koffi",
      setup(plugin) {
        plugin.onResolve({ filter: /^koffi$/ }, () => ({ path: requireFromSource.resolve("koffi"), external: true }));
      },
    }],
  });
  reader = createHistoryReader(workerPath);
});

afterAll(async () => {
  await reader?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

const lines = (entries: unknown[]) => entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";

async function historyFolder() {
  const id = randomUUID();
  const dir = join(root, id);
  const timestamp = new Date().toISOString();
  await mkdir(dir);
  return { id, dir, timestamp, header: { type: "session", id, version: 3, cwd: dir, timestamp } };
}

test("reads saved native messages and real attachments without opening an agent", async () => {
  const { dir } = await historyFolder();
  const id = randomUUID();
  const widget = randomUUID();
  const data = Buffer.from("saved note").toString("base64");
  await writeFile(join(dir, "messages.ndjson"), lines([
    { id: "prompt", role: "user", text: "Review this", attachments: [
      { id, name: "note.txt", mimeType: "text/plain", textData: data },
    ] },
    { id: "widget", kind: "visualization", turn: "prompt", widget, title: "Preview" },
    { id: "reply", role: "assistant", text: "Reviewed" },
  ]) + '{"incomplete-line":');
  const [history, attachment] = await Promise.all([
    reader.readHistory(sidecarPath, dir),
    reader.readAttachment(sidecarPath, dir, "prompt", id.toUpperCase()),
  ]);
  expect(history.map(({ id, text }) => ({ id, text }))).toEqual([
    { id: "prompt", text: "Review this" }, { id: "widget", text: "Preview" }, { id: "reply", text: "Reviewed" },
  ]);
  expect(history[1]?.widget?.id).toBe(widget.toUpperCase());
  expect(attachment).toEqual({ mimeType: "text/plain", data });
  expect(await reader.readAttachment(sidecarPath, dir, "reply", id)).toBeUndefined();
});

test("reads Pi history with mixed native records, attachments, queue receipts, and a side chat cutoff", async () => {
  const { dir, header, timestamp } = await historyFolder();
  const id = randomUUID();
  const queuedID = randomUUID();
  const data = Buffer.from("Pi note").toString("base64");
  const savedNative = { id: "native", role: "assistant", text: "Native history" };
  await writeFile(join(dir, "messages.ndjson"), lines([savedNative]));
  await writeFile(join(dir, "recorded.jsonl"), lines([
    header,
    { type: "custom", customType: "hvc.agentHistory", id: "agent", parentId: null, timestamp, data: { records: [savedNative] } },
    { type: "message", id: "parent", parentId: "agent", timestamp, message: {
      role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Inherited" }],
    } },
    { type: "message", id: "child", parentId: "parent", timestamp, message: {
      role: "user", content: "Internal file injection",
      workspaceQueuedID: queuedID,
      workspaceInput: { text: "Visible question", attachments: [{ id, name: "file.txt", mimeType: "text/plain", textData: data }] },
    } },
    { type: "message", id: "reply", parentId: "child", timestamp, message: {
      role: "assistant", stopReason: "length", content: [{ type: "text", text: "Truncated answer" }],
    } },
  ]));
  const history = await reader.readHistory(sidecarPath, dir);
  expect(history.map(({ text }) => text)).toEqual(["Native history", "Inherited", "Visible question", "Truncated answer"]);
  expect(history[2]?.queuedID).toBe(queuedID);
  expect(history[3]?.incompleteReply).toBe("truncated");
  const cutoff = await reader.readHistory(sidecarPath, dir, { piCutoff: "parent" });
  expect(cutoff.map(({ id }) => id)).toEqual(["native", "child", "reply"]);
  expect(await reader.readAttachment(sidecarPath, dir, "child", id)).toEqual({ mimeType: "text/plain", data });
  expect((await reader.readHistory(sidecarPath, dir, { imported: true })).map(({ id }) => id)).toEqual(["parent", "child", "reply"]);
  await expect(reader.readHistory(sidecarPath, dir, { piCutoff: "unknown" })).rejects.toThrow("starting history is incomplete");
});

test("rejects symlinks to both final files and history directories", async () => {
  const external = await historyFolder();
  const native = join(external.dir, "messages.ndjson");
  await writeFile(native, lines([{ id: "private", role: "assistant", text: "Outside the requested history" }]));
  const linked = await historyFolder();
  await symlink(native, join(linked.dir, "messages.ndjson"));
  await expect(reader.readHistory(sidecarPath, linked.dir)).rejects.toThrow(/ELOOP|ENOTDIR/);
  const directoryLink = join(root, randomUUID());
  await symlink(external.dir, directoryLink);
  await expect(reader.readHistory(sidecarPath, directoryLink)).rejects.toThrow(/ELOOP|ENOTDIR/);
  const pi = await historyFolder();
  await symlink(native, join(pi.dir, "conversation.jsonl"));
  await expect(reader.readHistory(sidecarPath, pi.dir)).rejects.toThrow(/ELOOP|ENOTDIR/);
  expect(await reader.readHistory(sidecarPath, join(root, randomUUID()))).toEqual([]);
});

test("rejects a cyclic Pi branch and still serves another request afterward", async () => {
  const { dir, header, timestamp } = await historyFolder();
  await writeFile(join(dir, "cycle.jsonl"), lines([
    header,
    { type: "message", id: "a", parentId: "b", timestamp, message: { role: "user", content: "A" } },
    { type: "message", id: "b", parentId: "a", timestamp, message: { role: "user", content: "B" } },
  ]));
  await expect(reader.readHistory(sidecarPath, dir)).rejects.toThrow("invalid branch");
  expect(await reader.readHistory(sidecarPath, join(root, randomUUID()))).toEqual([]);
});
