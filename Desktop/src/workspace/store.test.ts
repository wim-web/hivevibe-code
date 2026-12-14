import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { Workspace } from "../domain";
import { WorkspaceStore } from "./store";

const projectID = "819D9B8C-81B0-4FEB-8699-59BB363C4013";
const threadID = "069B76AF-EB4A-4720-9E2B-217513ED14AD";
const requestID = "CFA791D4-EAF7-4F0B-85DA-6AC4D0927944";
const otherID = "EA89D072-F63C-4A88-BFC1-28FDC1AEA80C";
const indexName = "workspace.json";
const previousName = "workspace.previous.json";
let temporary: string;
let stores: WorkspaceStore[];

beforeEach(() => {
  temporary = realpathSync(mkdtempSync(join(tmpdir(), "hvc-workspace-")));
  stores = [];
});

afterEach(() => {
  for (const store of stores) store.close();
  rmSync(temporary, { recursive: true, force: true });
});

function openStore(root = join(temporary, "workspace")): WorkspaceStore {
  const store = new WorkspaceStore(root);
  stores.push(store);
  return store;
}

function write(file: string, bytes: string | Uint8Array): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, bytes);
}

function fixture(store: WorkspaceStore): Workspace {
  const workspace = store.load();
  workspace.projects = [{
    id: projectID, title: "Fixture project", path: "/fixture", selectedConversation: threadID,
    conversations: [{ id: threadID, title: "Fixture thread", archived: false }],
  }];
  workspace.selectedProject = projectID;
  return workspace;
}

test("the lock is process-wide, private, and released by close", () => {
  const owner = openStore();
  const lock = join(owner.root, ".lock");
  expect(statSync(lock).mode & 0o777).toBe(0o600);
  expect(() => new WorkspaceStore(owner.root)).toThrow(expect.objectContaining({ kind: "inUse" }));
  const require = createRequire(import.meta.url);
  const check = (expected: string) => execFileSync(process.execPath, ["-e", `
    const { openSync, constants, closeSync } = require("node:fs");
    const koffi = require(process.argv[2]);
    const fd = openSync(process.argv[1], constants.O_WRONLY);
    try {
      const flock = koffi.load(null).func("int flock(int, int)");
      const result = flock(fd, 2 | 4);
      const actual = result === 0 ? "free" : koffi.errno() === require("node:os").constants.errno.EWOULDBLOCK ? "held" : "error";
      process.exitCode = actual === process.argv[3] ? 0 : 1;
    } finally {
      closeSync(fd);
    }
  `, lock, require.resolve("koffi"), expected], { timeout: 5000 });
  check("held");
  owner.close();
  owner.close();
  check("free");
  expect(openStore(owner.root).load().projects).toEqual([]);
  expect(() => owner.load()).toThrow("The workspace is closed");
});

test("no-op legacy loads preserve bytes and edits retain unknown fields and migrate permissions", () => {
  const store = openStore();
  const index = join(store.root, indexName);
  const previous = join(store.root, previousName);
  const workspace = fixture(store);
  const project = { ...workspace.projects[0]!, permission: "shellAndEdits", futureProject: { values: [1, "two"] } };
  const legacy = JSON.stringify({
    ...workspace,
    projects: [project],
    model: { provider: "codex-app-server", model: "auto", futureModel: { option: true } },
    providers: { codex: { toolPermission: "auto" } },
    defaultToolPermission: "supervised",
    futureWorkspace: { "日本語": true },
  }, null, 2);
  write(index, legacy);

  const loaded = store.load();
  expect(loaded.model).toMatchObject({ provider: "pi:openai-codex", model: "gpt-6.2-sol", contextWindow: 8192 });
  expect(loaded.defaultToolPermission).toBeUndefined();
  expect(loaded.providers?.opencode?.toolPermission).toBe("supervised");
  expect(loaded.projects[0]?.permission).toBeUndefined();
  expect(loaded.projects[0]?.toolPermissions).toMatchObject({ opencode: "fullAccess" });
  expect(loaded.projects[0]?.toolPermissions?.codex).toBeUndefined();
  store.save(loaded);
  expect(readFileSync(index, "utf8")).toBe(legacy);
  expect(existsSync(previous)).toBe(false);

  loaded.projects[0]!.title = "Renamed";
  store.save(loaded);
  expect(readFileSync(previous, "utf8")).toBe(legacy);
  const rewritten = store.load();
  expect(rewritten.futureWorkspace).toEqual({ "日本語": true });
  expect(rewritten.projects[0]?.futureProject).toEqual(project.futureProject);
  expect(rewritten.model.futureModel).toEqual({ option: true });
  expect(rewritten.projects[0]?.title).toBe("Renamed");
});

test("damaged indexes require explicit restore and exact bytes survive recovery retries", () => {
  const store = openStore();
  const index = join(store.root, indexName);
  const previous = join(store.root, previousName);
  const workspace = fixture(store);
  store.save(workspace);
  const backup = readFileSync(index);
  const corrupt = Buffer.from([0xff, 1, 0]);
  write(previous, backup);
  write(index, corrupt);
  const archive = join(store.root, `workspace.corrupt-${createHash("sha256").update(corrupt).digest("hex")}.json`);

  expect(() => store.load()).toThrow(expect.objectContaining({ kind: "invalidIndex", canRestore: true }));
  expect(() => store.save(workspace)).toThrow("The workspace index is damaged");
  expect(existsSync(archive)).toBe(false);

  write(archive, "wrong bytes");
  expect(() => store.load(true)).toThrow("The archive already contains different data");
  expect(readFileSync(index)).toEqual(corrupt);
  write(archive, corrupt);
  expect(store.load(true)).toEqual(workspace);
  expect(readFileSync(index)).toEqual(backup);
  expect(readFileSync(previous)).toEqual(backup);
  expect(readFileSync(archive)).toEqual(corrupt);

  rmSync(index);
  expect(() => store.load()).toThrow(expect.objectContaining({ kind: "invalidIndex", missing: true, canRestore: true }));
  expect(store.load(true)).toEqual(workspace);
  expect(readdirSync(store.root).filter((name) => name.startsWith("workspace.corrupt-"))).toHaveLength(1);
});

test("a failed backup leaves the index readable and a linked index remains an access error", () => {
  const store = openStore();
  const index = join(store.root, indexName);
  const external = join(temporary, "external.json");
  const workspace = fixture(store);
  store.save(workspace);
  const current = readFileSync(index);
  mkdirSync(join(store.root, previousName));
  workspace.model.model = "changed";
  expect(() => store.save(workspace)).toThrow(expect.objectContaining({ kind: "access" }));
  expect(readFileSync(index)).toEqual(current);

  renameSync(index, external);
  symlinkSync(external, index);
  expect(() => store.load(true)).toThrow(expect.objectContaining({ kind: "access", code: "ELOOP" }));
  expect(() => store.save(workspace)).toThrow(expect.objectContaining({ kind: "access", code: "ELOOP" }));
  const another = join(temporary, "linked-lock");
  mkdirSync(another);
  symlinkSync(external, join(another, ".lock"));
  expect(() => new WorkspaceStore(another)).toThrow(expect.objectContaining({ kind: "access", code: "ELOOP" }));
  expect(readFileSync(external)).toEqual(current);
});

test("history and side chats use UUID paths and reject traversal and linked directories", () => {
  const store = openStore();
  const history = store.history(projectID.toLowerCase(), threadID.toLowerCase());
  expect(history).toBe(join(store.root, "sessions", projectID, threadID));
  expect(store.hasSavedHistory(projectID, threadID)).toBe(false);
  expect(() => store.history(projectID, "../../outside")).toThrow("Expected a UUID");
  const scope = { projectID, parentID: threadID, id: otherID };
  const side = join(history, "side-chats", otherID);
  expect(store.sideChatHistory(scope)).toBe(side);
  const outside = join(temporary, "outside");
  mkdirSync(outside);
  mkdirSync(history, { recursive: true });
  const outsideHistory = join(outside, "external.jsonl");
  write(outsideHistory, "untouched");
  symlinkSync(outsideHistory, join(history, "messages.ndjson"));
  expect(() => store.history(projectID, threadID)).toThrow(expect.objectContaining({ kind: "access" }));
  symlinkSync(outside, join(history, "side-chats"));
  expect(() => store.sideChatHistory(scope)).toThrow(expect.objectContaining({ kind: "access" }));
  symlinkSync(outside, join(dirname(history), otherID));
  expect(() => store.history(projectID, otherID)).toThrow(expect.objectContaining({ kind: "access" }));
  expect(readdirSync(outside)).toEqual(["external.jsonl"]);
  expect(readFileSync(outsideHistory, "utf8")).toBe("untouched");
});

test("a published fork keeps its imported history while abandoned history cleanup is scoped", () => {
  const store = openStore();
  const workspace = fixture(store);
  store.save(workspace);
  const pending = { projectID, threadID: otherID };
  store.prepareHistory(pending, workspace);
  expect(store.forkHasHistory(pending)).toBe(false);
  store.writeImportedHistory(Buffer.from("fixture session"), pending);
  expect(store.forkHasHistory(pending)).toBe(true);
  const imported = join(store.history(projectID, otherID), otherID + ".jsonl");
  expect(() => store.writeImportedHistory(Buffer.from("second copy"), pending)).toThrow(/EEXIST/);
  workspace.projects[0]!.conversations.push({ id: otherID, title: "Fork", archived: false });
  store.save(workspace);
  store.close();
  const reopened = openStore(store.root);
  reopened.load();
  expect(readFileSync(imported, "utf8")).toBe("fixture session");
  expect(existsSync(join(store.root, ".pending-fork.json"))).toBe(false);

  const abandoned = { projectID: requestID, threadID };
  reopened.prepareHistory(abandoned, workspace);
  const history = reopened.history(abandoned.projectID, abandoned.threadID);
  const protectedFile = join(history, "keep.txt");
  write(join(history, "messages.ndjson"), "partial agent messages");
  write(join(history, "agent-thread.json"), "partial agent session");
  write(protectedFile, "unrecognized");
  expect(reopened.forkHasHistory(abandoned)).toBe(true);
  expect(() => reopened.recoverHistory(workspace)).toThrow(/ENOTEMPTY/);
  expect(readFileSync(protectedFile, "utf8")).toBe("unrecognized");
  rmSync(protectedFile);
  reopened.recoverHistory(workspace);
  expect(existsSync(dirname(history))).toBe(false);
  expect(readFileSync(imported, "utf8")).toBe("fixture session");
});

function rewindFixture() {
  const store = openStore();
  const workspace = fixture(store);
  store.save(workspace);
  const history = store.history(projectID, threadID);
  const stage = join(history, ".rewind-" + requestID);
  const backup = join(history, ".rewind-backup-" + requestID);
  const journal = join(store.root, ".pending-rewind.json");
  mkdirSync(stage, { recursive: true });
  return { store, workspace, history, stage, backup, journal, piFile: threadID + ".jsonl" };
}

test("rewind commits history and the backup index together while preserving auxiliary files", () => {
  const { store, workspace, history, stage, journal, piFile } = rewindFixture();
  write(join(history, piFile), "old");
  write(join(history, "transcript-snapshot.json"), "snapshot");
  write(join(history, "side-chats", "note"), "side");
  write(join(stage, piFile), "prefix");
  const usage = join(store.root, "context-usage.json");
  write(usage, JSON.stringify({ [threadID]: { tokens: 10 }, [otherID]: { tokens: 20 } }));
  store.installRewind(projectID, threadID, requestID, () => {
    workspace.projects[0]!.conversations[0]!.lastRewindID = requestID;
    store.save(workspace);
  });

  expect(readFileSync(join(history, piFile), "utf8")).toBe("prefix");
  expect(readFileSync(join(history, "side-chats", "note"), "utf8")).toBe("side");
  expect(readdirSync(history).sort()).toEqual([piFile, "side-chats"]);
  expect(JSON.parse(readFileSync(usage, "utf8"))).toEqual({ [otherID]: { tokens: 20 } });
  expect(existsSync(journal)).toBe(false);
  rmSync(join(store.root, indexName));
  expect(store.load(true).projects[0]?.conversations[0]?.lastRewindID).toBe(requestID);
  expect(readFileSync(join(history, piFile), "utf8")).toBe("prefix");
});

test("a failed publication rolls back and startup resumes a partially moved rewind", () => {
  const { store, history, stage, backup, journal, piFile } = rewindFixture();
  write(join(history, piFile), "old");
  write(join(stage, "messages.ndjson"), "prefix");
  write(join(stage, "agent-thread.json"), "new session");
  expect(() => store.installRewind(projectID, threadID, requestID, () => {
    expect(readFileSync(join(history, "messages.ndjson"), "utf8")).toBe("prefix");
    throw new Error("publish failed");
  })).toThrow("publish failed");
  expect(readFileSync(join(history, piFile), "utf8")).toBe("old");
  expect(readdirSync(history)).toEqual([piFile]);
  expect(existsSync(journal)).toBe(false);

  write(join(stage, piFile), "prefix");
  write(journal, JSON.stringify({
    target: { project: projectID, thread: threadID, request: requestID }, original: [piFile], replacement: [piFile],
  }));
  mkdirSync(backup);
  renameSync(join(history, piFile), join(backup, piFile));
  store.close();
  expect(openStore(store.root).load().projects[0]?.conversations[0]?.lastRewindID).toBeUndefined();
  expect(readFileSync(join(history, piFile), "utf8")).toBe("old");
  expect(readdirSync(history)).toEqual([piFile]);
  expect(existsSync(journal)).toBe(false);
});

test("rewind rejects linked replacements and names outside the history directory", () => {
  const { store, history, stage, journal, piFile } = rewindFixture();
  const outside = join(temporary, "outside.jsonl");
  write(outside, "untouched");
  write(join(history, piFile), "old");
  symlinkSync(outside, join(stage, piFile));
  expect(() => store.installRewind(projectID, threadID, requestID, () => {
    throw new Error("unexpected persistence");
  })).toThrow(expect.objectContaining({ kind: "access", code: "ELOOP" }));
  store.discardStagedRewind(projectID, threadID, requestID);
  expect(readdirSync(history)).toEqual([piFile]);

  write(journal, JSON.stringify({
    target: { project: projectID, thread: threadID, request: requestID },
    original: ["../outside.jsonl"], replacement: [piFile],
  }));
  expect(() => store.load()).toThrow("Invalid rewind journal");
  expect(readFileSync(outside, "utf8")).toBe("untouched");
  expect(readFileSync(join(history, piFile), "utf8")).toBe("old");
});
