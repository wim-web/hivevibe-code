import { randomUUID } from "node:crypto";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { afterEach, beforeEach, expect, test } from "vitest";
import { newID, type Workspace } from "../domain";
import { findPiProjects, snapshotPiHistory } from "./pi-history";
import { parseGhqRemote, projectQuery, searchRepositories } from "./project-search";
import { createProjectService } from "./projects";
import { WorkspaceStore } from "./store";

let temporary: string;
let store: WorkspaceStore;
let workspace: Workspace;
const registered: string[] = [];
const browseStart: string[] = [];
const candidateID = "819D9B8C-81B0-4FEB-8699-59BB363C4013";
const messageRecords = [
  { type: "message", id: "user", parentId: null, message: { role: "user", content: "Read fixture" } },
  { type: "message", id: "assistant", parentId: "user", message: { role: "assistant", content: [{ type: "text", text: "Fixture reply" }] } },
];

beforeEach(() => {
  temporary = realpathSync(mkdtempSync(join(tmpdir(), "hvc-projects-")));
  store = new WorkspaceStore(join(temporary, "workspace"));
  workspace = store.load();
  registered.length = 0;
  browseStart.length = 0;
});

afterEach(() => {
  store.close();
  rmSync(temporary, { recursive: true, force: true });
});

function write(file: string, data: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
}

function folder(name: string): string {
  const path = join(temporary, name);
  mkdirSync(path, { recursive: true });
  return path;
}

function service(env: NodeJS.ProcessEnv, browse?: string) {
  return createProjectService({
    store, env: { HOME: temporary, PATH: "", ...env },
    workspace: () => workspace,
    edit(change) {
      const updated = structuredClone(workspace);
      change(updated);
      store.save(updated);
      workspace = updated;
    },
    chooseFolder: async (initial) => { if (initial) browseStart.push(initial); return browse; },
    addProject: async (path) => { registered.push(path); },
  });
}

function piFile(
  agent: string, name: string, cwd: string, records: unknown[] = messageRecords, version = 3, id = candidateID,
): string {
  const file = join(agent, "sessions", "--bucket--", name + ".jsonl");
  write(file, [{ type: "session", id, cwd, version }, ...records].map((value) => JSON.stringify(value)).join("\n") + "\n");
  return file;
}

test("Pi projects use the session's existing folder and deduplicate aliases and session IDs", () => {
  const agent = folder("pi-agent");
  const alpha = folder("Alpha");
  const beta = folder("Beta");
  const alias = join(temporary, "Alpha alias");
  symlinkSync(alpha, alias);
  const chosen = piFile(agent, "preferred", alpha, [...messageRecords, { type: "session_info", name: "Named fixture" }]);
  const duplicate = piFile(agent, "older", alias);
  utimesSync(duplicate, 1, 1);
  piFile(agent, "second", beta);
  piFile(agent, "invalid-folder", join(temporary, "Missing"));
  piFile(agent, "relative-folder", "relative");
  symlinkSync(chosen, join(dirname(chosen), "linked.jsonl"));

  const results = findPiProjects(agent);
  expect(results).toMatchObject({ skipped: 3, limited: false });
  expect(results.projects).toHaveLength(2);
  expect(results.projects.find(({ title }) => title === "Alpha")).toMatchObject({
    path: alpha, sessions: [{ id: candidateID, title: "Named fixture", firstMessage: "Read fixture" }],
  });
  expect(results.projects.find(({ title }) => title === "Beta")?.sessions[0]?.title).toBe("Read fixture");
});

test("Pi import revalidates the selected inode, version, branch, and visible history", () => {
  const agent = folder("pi-agent");
  const alpha = folder("Alpha");
  const source = piFile(agent, "original", alpha);
  piFile(agent, "cycle", alpha, [{ type: "message", id: "leaf", parentId: "leaf" }], 3, randomUUID().toUpperCase());
  piFile(agent, "old-version", alpha, messageRecords, 2, randomUUID().toUpperCase());
  piFile(agent, "hidden", alpha, [{ type: "message", id: "leaf", parentId: null, message: { role: "toolResult" } }],
    3, randomUUID().toUpperCase());
  const candidate = findPiProjects(agent).projects[0]!;
  const selected = candidate.sessions.find(({ fileName }) => fileName === "original.jsonl")!;
  const original = readFileSync(source);
  const importedID = newID();
  const snapshot = snapshotPiHistory(agent, candidate, selected, importedID);
  expect(JSON.parse(snapshot.subarray(0, snapshot.indexOf(10)).toString("utf8")).id).toBe(importedID);
  expect(snapshot.subarray(snapshot.indexOf(10) + 1)).toEqual(original.subarray(original.indexOf(10) + 1));

  renameSync(source, source + ".holding");
  piFile(agent, "original", alpha);
  expect(() => snapshotPiHistory(agent, candidate, selected, importedID)).toThrow(/changed or is unavailable/);
  for (const [name, error] of [["cycle", /invalid or incomplete/], ["old-version", /version 3/], ["hidden", /no messages/]] as const) {
    const session = candidate.sessions.find(({ fileName }) => fileName === name + ".jsonl")!;
    expect(() => snapshotPiHistory(agent, candidate, session, importedID)).toThrow(error);
  }
});

test("Pi registration is atomic, and a failed history publication retries without losing the existing draft", async () => {
  const agent = folder("pi-agent");
  const alpha = folder("Alpha");
  const beta = folder("Beta");
  const source = piFile(agent, "original", alpha);
  const original = readFileSync(source);
  piFile(agent, "beta", beta);
  const projectID = newID();
  const draftID = newID();
  workspace.projects.push({
    id: projectID, path: alpha, title: "Alpha project", selectedConversation: draftID,
    conversations: [{ id: draftID, title: "New thread", archived: false, isDraft: true, composerText: "Keep editing" }],
  });
  workspace.selectedProject = projectID;
  store.save(workspace);
  const api = service({ PI_CODING_AGENT_DIR: agent });
  const scan = await api.invoke({ op: "scanPi" });
  if (scan.type !== "pi") throw new Error("missing scan");
  const first = scan.projects.find(({ title }) => title === "Alpha")!;
  const second = scan.projects.find(({ title }) => title === "Beta")!;
  expect(first.registered).toBe(true);
  expect(first.sessions[0]).not.toHaveProperty("fileName");
  expect(first.sessions[0]).not.toHaveProperty("bucket");
  renameSync(beta, beta + ".moved");
  await expect(api.invoke({ op: "registerPi", candidateIDs: [first.id, second.id] })).rejects.toThrow(/changed or is unavailable/);
  expect(workspace.projects).toHaveLength(1);
  renameSync(beta + ".moved", beta);
  await api.invoke({ op: "registerPi", candidateIDs: [first.id, second.id, second.id] });
  expect(workspace.projects).toHaveLength(2);
  expect(workspace.selectedProject).toBe(projectID);
  expect(await api.invoke({ op: "openPiProject", candidateID: first.id })).toEqual({ type: "done", threadID: draftID });

  const previous = join(store.root, "workspace.previous.json");
  rmSync(previous);
  mkdirSync(previous);
  const before = readFileSync(join(store.root, "workspace.json"));
  const request = { op: "openPiSession", candidateID: first.id, sessionID: candidateID } as const;
  await expect(api.invoke(request)).rejects.toThrow(/workspace\.previous\.json/);
  expect(readFileSync(join(store.root, "workspace.json"))).toEqual(before);
  expect(workspace.projects[0]?.selectedConversation).toBe(draftID);
  expect(existsSync(join(store.root, ".pending-fork.json"))).toBe(false);
  expect(readdirSync(join(store.root, "sessions", projectID))).toEqual([]);
  rmSync(previous, { recursive: true });

  const opened = await api.invoke(request);
  if (opened.type !== "done" || !opened.threadID) throw new Error("missing import");
  const imported = workspace.projects[0]?.conversations[0];
  expect(imported).toMatchObject({ id: opened.threadID, importedPiSessionID: candidateID, isDraft: false });
  expect(workspace.projects[0]?.conversations[1]?.composerText).toBe("Keep editing");
  const history = join(store.history(projectID, imported!.id), imported!.id + ".jsonl");
  expect(JSON.parse(readFileSync(history, "utf8").split("\n")[0]!).id).toBe(imported!.id);
  expect(readFileSync(source)).toEqual(original);
  rmSync(source);
  expect(await api.invoke(request)).toEqual(opened);
  expect(workspace.projects[0]?.conversations).toHaveLength(2);
});

test("ghq URL routes reject helper, traversal, and password-bearing inputs and rank repository names", () => {
  for (const address of ["https://github.com/o/r.git", "git@github.com:o/r", "ssh://git@github.com/o/r",
    "github.com:o/r", "git://github.com/o/r"]) {
    expect(parseGhqRemote(address)?.relativePath).toBe("github.com/o/r");
  }
  for (const address of ["https://user:secret@github.com/o/r", "file:///tmp/repo", "https://github.com/o/../r",
    "https://github.com/o/%2e%2e/r", "--unsafe.example:o/r"]) {
    expect(() => parseGhqRemote(address)).toThrow();
  }
  expect(projectQuery("smart bk").kind).toBe("search");
  expect(projectQuery("~/fixture").kind).toBe("folder");
  const repos = ["smart-booking-api", "smartbukkaku", "smart-booking"].map((name) => ({
    id: name, name, location: "bitbucket.org/example", relativePath: "bitbucket.org/example/" + name,
    path: "/fixture/" + name, registered: false,
  }));
  const matches = searchRepositories("smbk", repos);
  expect(matches.map(({ repository }) => repository.name)).toEqual(["smart-booking", "smart-booking-api", "smartbukkaku"]);
  expect(matches[0]?.nameHighlights).toEqual([0, 1, 6, 9]);
});

function fakeGhq() {
  const bin = join(folder("bin"), "ghq");
  const primary = folder("ghq-primary");
  const secondary = folder("ghq-secondary");
  const existing = folder("ghq-secondary/github.com/example/existing");
  const fresh = join(primary, "github.com", "example", "fresh");
  const files = join(temporary, "fixture-ghq.json");
  const active = join(temporary, "started");
  const cancelled = join(temporary, "cancelled");
  write(files, JSON.stringify([existing]));
  write(bin, `#!${process.execPath}
const fs = require("node:fs");
const [, , command, argument] = process.argv;
if (process.env.GIT_DIR || process.env.GIT_WORK_TREE || process.env.GIT_TERMINAL_PROMPT !== "0") process.exit(2);
const file = ${JSON.stringify(files)};
if (command === "root") process.stdout.write(argument === "--all" ? ${JSON.stringify(primary + "\n" + secondary + "\n")} : ${JSON.stringify(primary + "\n")});
else if (command === "list" && argument === "--full-path") process.stdout.write(JSON.parse(fs.readFileSync(file)).join("\\n"));
else if (command === "get" && argument === "git@github.com:example/fresh.git") {
  fs.mkdirSync(${JSON.stringify(fresh)}, { recursive: true });
  fs.writeFileSync(file, JSON.stringify([...JSON.parse(fs.readFileSync(file)), ${JSON.stringify(fresh)}]));
} else if (command === "get" && argument === "https://github.com/example/slow") {
  process.on("SIGTERM", () => { fs.writeFileSync(${JSON.stringify(cancelled)}, "stopped"); process.exit(143); });
  fs.writeFileSync(${JSON.stringify(active)}, "active");
  setInterval(() => {}, 1000);
} else process.exit(3);
`);
  chmodSync(bin, 0o700);
  return { bin, primary, existing, fresh, active, cancelled };
}

test("project picker lists ghq roots, opens known repositories, clones, browses, and cancels a clone", async () => {
  const ghq = fakeGhq();
  const selected = folder("Chosen folder");
  workspace.addProjectBaseDirectory = "Chosen folder";
  const api = service({ PATH: dirname(ghq.bin), GIT_DIR: "/ignored", GIT_WORK_TREE: "/ignored" }, selected);
  try {
    const response = await api.invoke({ op: "catalog" });
    if (response.type !== "catalog" || !response.catalog) throw new Error("missing ghq catalog");
    expect(response.catalog.root).toBe(ghq.primary);
    const repository = response.catalog.repositories[0]!;
    expect(repository.relativePath).toBe("github.com/example/existing");
    await api.invoke({ op: "openRepository", repositoryID: repository.id });
    await api.invoke({ op: "clone", remote: "https://github.com/example/existing" });
    await api.invoke({ op: "clone", remote: "git@github.com:example/fresh.git" });
    await api.invoke({ op: "browse" });
    await api.invoke({ op: "addFolder", path: "~/Chosen folder" });
    expect(registered).toEqual([ghq.existing, ghq.existing, ghq.fresh, selected, selected]);
    expect(browseStart).toEqual([selected]);
    await expect(api.invoke({ op: "openRepository", repositoryID: "/tmp" })).rejects.toThrow(/unavailable/);
    await expect(api.invoke({ op: "openRepository", repositoryID: repository.id, path: "/tmp" })).rejects.toThrow();
    await expect(api.invoke({ op: "addFolder", path: "relative" })).rejects.toThrow(/absolute/);

    const cloning = api.invoke({ op: "clone", remote: "https://github.com/example/slow" });
    for (let attempt = 0; attempt < 100 && !existsSync(ghq.active); attempt++) await setTimeout(10);
    expect(existsSync(ghq.active)).toBe(true);
    await api.invoke({ op: "cancelClone" });
    expect(await cloning).toEqual({ type: "cancelled" });
    expect(readFileSync(ghq.cancelled, "utf8")).toBe("stopped");
    expect(registered).toHaveLength(5);
  } finally {
    api.close();
  }
});
