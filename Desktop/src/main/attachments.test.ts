import { mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { prepareStoredFile, storedFilePath } from "../../../Server/attachment-files";
import { WorkspaceStore } from "../workspace/store";
import { exportAttachment, storeAttachment } from "./attachments";

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "hvc-attachments-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

test("copies large files unchanged and exports the same bytes before and after sending", async () => {
  const directory = join(root, "attachments");
  const original = join(root, "input.zip");
  const bytes = Buffer.alloc(21 * 1024 ** 2, 0x1b);
  bytes.write("PK\x03\x04");
  await writeFile(original, bytes);
  const file = await storeAttachment(root, "../input.zip", original);
  expect(file.sizeBytes).toBe(bytes.length);
  const destination = join(root, "output.zip");
  await exportAttachment(root, file, destination);
  expect(bytes.equals(await readFile(destination))).toBe(true);
  const path = join(directory, file.key);
  const sent = prepareStoredFile(directory, "id", "input.zip", file);
  expect(sent.prompt).toContain(JSON.stringify(path));
  expect(prepareStoredFile(directory, "id", "input.zip", file)).toEqual(sent);
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  await writeFile(original, "new version");
  await exportAttachment(root, file, original);
  expect(bytes.equals(await readFile(original))).toBe(true);
});

test("refuses missing or replaced attachments and paths outside the store", async () => {
  const directory = join(root, "attachments");
  const file = await storeAttachment(root, "input.zip", Buffer.from("data"));
  const draft = storedFilePath(directory, file);
  expect(() => storedFilePath(directory, { ...file, key: "../file" })).toThrow("unavailable");
  expect(() => storedFilePath(directory, { ...file, sizeBytes: 2 })).toThrow("unavailable");
  await rm(draft);
  expect(() => storedFilePath(directory, file)).toThrow("unavailable");
  const target = join(root, "target");
  await writeFile(target, "data");
  await symlink(target, draft);
  expect(() => prepareStoredFile(directory, "id", "x", file)).toThrow("unavailable");
  await expect(exportAttachment(root, file, join(root, "exported"))).rejects.toThrow("unavailable");
});

test("startup discards abandoned copies and keeps sent files and recoverable drafts", async () => {
  const store = new WorkspaceStore(root);
  try {
    const workspace = store.load();
    const directory = join(root, "attachments");
    const storeFile = () => storeAttachment(root, "x", Buffer.from("data"));
    const discarded = await storeFile();
    const saved = await storeFile();
    const sent = await storeFile();
    prepareStoredFile(directory, "id", "x", sent);
    const id = crypto.randomUUID().toUpperCase();
    workspace.stashedPrompts = [{ id, createdAt: 1, prompt: "", attachments: [{ id, name: "x", storedFile: saved }] }];
    store.save(workspace);
    workspace.stashedPrompts = [];
    store.save(workspace);
    store.clearAbandonedAttachments();
    expect(() => storedFilePath(directory, discarded)).toThrow("unavailable");
    expect(storedFilePath(directory, saved)).toContain(saved.key);
    expect(storedFilePath(directory, sent)).toContain(sent.key);
  } finally { store.close(); }
});
