import { fixturePi } from "../../../scripts/fixtures/pi-cli.mjs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, vi } from "vitest";
import type { Changes } from "../../src/bridge";
import type { ChatAction } from "../../src/chat/contract";
import { applyChanges } from "../../src/changes";
import { locate, type ComposerAttachment, type ModelSettings, type Snapshot, type Workspace } from "../../src/domain";
import type { DesktopHost, HostOptions, createHost as createDesktopHost } from "../../src/main/host";
import { storedFilePath } from "../../../Server/attachment-files";
import { WorkspaceStore } from "../../src/workspace/store";
import { compileClone } from "../clone";

const desktop = join(import.meta.dirname, "../..");
const server = join(desktop, "../Server");
const require = createRequire(import.meta.url);

function temporaryDirectory(prefix: string) {
  return mkdtempSync(join(realpathSync(tmpdir()), prefix));
}

export async function bundleHost() {
  const directory = temporaryDirectory("hvc-headless-host-");
  const close = () => rmSync(directory, { recursive: true, force: true });
  try {
    symlinkSync(join(desktop, "node_modules"), join(directory, "node_modules"), "dir");
    execFileSync(join(desktop, "node_modules/.bin/esbuild"), [
      "host=src/main/host.ts", "history-worker=src/sessions/history-worker.ts", "--bundle",
      "--packages=external", "--platform=node", "--format=cjs", "--target=node22",
      "--outdir=" + directory, "--out-extension:.js=.cjs", "--log-level=error",
    ], { cwd: desktop });
    compileClone(directory);
    const { createHost } = require(join(directory, "host.cjs")) as { createHost: typeof createDesktopHost };
    return { directory, createHost, close };
  } catch (error) {
    close();
    throw error;
  }
}

type HostBundle = Awaited<ReturnType<typeof bundleHost>>;
const model = { provider: "codex", model: "gpt-test", endpoint: "", contextWindow: 8192 } satisfies ModelSettings;
const id = () => randomUUID().toUpperCase();
const quote = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'";
const jsonLines = (records: unknown[]) => records.map(record => JSON.stringify(record)).join("\n") + "\n";

export function textAttachment(text: string, name = "notes.txt"): ComposerAttachment {
  return { id: id(), name, payload: { mimeType: "text/plain", data: Buffer.from(text).toString("base64") } };
}

export function fixture(bundle: HostBundle) {
  const root = temporaryDirectory("hvc-desktop-flow-");
  const target = join(root, "workspace");
  const projectPath = join(root, "project");
  const home = join(root, "home");
  const bin = join(root, "bin");
  const binaryPath = join(bin, "codex");
  const logPath = join(root, "codex.ndjson");
  const projectID = id();
  const threadID = id();
  const otherID = id();
  const oldHistory = [
    { id: id(), role: "user", text: "移行前の質問", provider: model.provider, model: model.model },
    { id: id(), role: "assistant", text: "保存済みの返答", provider: model.provider, session: "fixture-session", cursor: "fixture-turn" },
  ];
  const oldTranscript = jsonLines(oldHistory);
  const draft = "下書きから続ける";
  const attachment = textAttachment("移行したメモ\nwith a second line\n");
  const env: NodeJS.ProcessEnv = {
    HVC_PI_BINARY: fixturePi({ directory: root }).binary,
    HOME: home, TMPDIR: root, PATH: `${bin}:/usr/bin:/bin`, XDG_CONFIG_HOME: join(home, ".config"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "file", GIT_TERMINAL_PROMPT: "0",
    CODEX_HOME: join(home, ".codex"), CODEX_FIXTURE_ACCOUNT: "apiKey", CODEX_FIXTURE_LOG: logPath,
  };
  function git(cwd: string, ...args: string[]) {
    return execFileSync("/usr/bin/git", args, { cwd, env, encoding: "utf8" }).trim();
  }

  const savedFiles: { name: string; bytes: Buffer }[] = [];
  const keys = new Map<string, string>();
  const readKey = vi.fn(async (account: string) => keys.get(account));
  const outside = async () => { throw new Error("The headless flow requested a system action."); };
  const initial: Workspace = {
    model, selectedProject: projectID, welcomeCompleted: true, newWorktreesStartFromRemote: false,
    threadTitles: { enabled: false, interval: 3 },
    threadPullRequestPreferences: { watchNewLinksEnabled: false, settleOnMerge: false },
    providers: {
      codex: { binaryPath, enabled: true }, claude: { enabled: false },
      copilot: { enabled: false }, opencode: { enabled: false }, local: { enabled: false },
    },
    projects: [{
      id: projectID, path: projectPath, title: "Fixture repository", selectedConversation: threadID,
      supervisedTools: true,
      conversations: [
        { id: threadID, title: "New thread", archived: false, isDraft: true,
          composerText: draft, composerAttachments: [attachment] },
        { id: otherID, title: "Saved history", archived: false, historyModel: model, modelSelection: model },
      ],
    }],
  };
  const originalIndex = JSON.stringify(initial, null, 2);
  const savedHistory = join(target, "sessions", projectID, otherID);
  let host: DesktopHost | undefined;
  let snapshot: Snapshot;
  let missedPatch: Changes | undefined;
  const updates = new Set<(change: Changes) => void>();

  function start() {
    expect(host).toBeUndefined();
    const store = new WorkspaceStore(target);
    try {
      const options: HostOptions = {
        nodePath: process.execPath, clonePath: join(bundle.directory, "clone"), server, env, language: "en", remoteEntry: join(bundle.directory, "unused-remote.cjs"),
        vault: {
          exists: async account => keys.has(account),
          get: readKey,
          set: async (account, value) => { keys.set(account, value); },
          remove: async account => { keys.delete(account); },
        },
        files: {}, chooseFolder: outside, openFolder: outside, openExternal: outside, copy: outside,
        readClipboard: () => "", onThreadClosed: () => {}, onSelection: () => {},
        async saveFile(name, bytes) {
          savedFiles.push({ name, bytes: bytes instanceof Uint8Array ? Buffer.from(bytes)
            : readFileSync(storedFilePath(join(target, "attachments"), bytes)) });
        },
        emit(channel, value) {
          if (channel !== "changes") return;
          const patch = structuredClone(value) as Changes;
          const next = applyChanges(snapshot, patch);
          if (next) {
            snapshot = next;
            for (const callback of updates) callback(structuredClone(patch));
          }
          else missedPatch = patch;
        },
      };
      host = bundle.createHost(store, store.load(), options);
      snapshot = structuredClone(host.state.snapshot());
      missedPatch = undefined;
      host.start();
    } catch (error) {
      store.close();
      throw error;
    }
  }

  async function stop() {
    await host?.dispose();
    host = undefined;
    expect(missedPatch, "desktop notification revisions").toBeUndefined();
  }

  try {
    for (const directory of [home, bin, projectPath, savedHistory]) mkdirSync(directory, { recursive: true });
    const fakeCodex = join(server, "fixtures/codex-app-server.ts");
    writeFileSync(binaryPath, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fakeCodex)} "$@"\n`, { mode: 0o700 });
    writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    writeFileSync(logPath, "");
    git(projectPath, "init", "-q", "-b", "main");
    writeFileSync(join(projectPath, "README.md"), "# Fixture repository\n");
    git(projectPath, "add", "README.md");
    git(projectPath, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture root");
    writeFileSync(join(target, "workspace.json"), originalIndex);
    writeFileSync(join(savedHistory, "agent-thread.json"), JSON.stringify({ agent: "codex", session: "fixture-session" }));
    writeFileSync(join(savedHistory, "messages.ndjson"), oldTranscript);
    start();
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }

  function chat(action: ChatAction, owner = threadID, sideChatID?: string) {
    return host!.api.chat({ ...action, threadID: owner, sideChatID });
  }
  function send(text: string, { owner = threadID, mode = "send", attachments = [] }: {
    owner?: string; mode?: "send" | "queue" | "steer"; attachments?: ComposerAttachment[];
  } = {}) {
    return chat({ action: "send", text, mode, attachments }, owner);
  }
  function messages(owner = threadID) { return snapshot.threads[owner]?.messages ?? []; }
  function thread(owner = threadID) { return locate(snapshot.workspace, owner).thread; }
  function wire(method: string) {
    return readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean)
      .flatMap(line => {
        const request = JSON.parse(line) as { method?: string; params?: unknown };
        return request.method === method ? [request.params] : [];
      });
  }
  return {
    threadID, otherID, projectPath, draft, attachment, oldHistory, savedFiles, readKey, workspaceRoot: target,
    start, stop, git, chat, send, messages, thread, wire,
    mockCloudEnvironments() {
      env.HVC_TEST_AGENT_STATUS = join(server, "fixtures/cloud-catalog.ts");
    },
    editWhileStopped(edit: (workspace: Workspace) => void) {
      if (host) throw new Error("Stop the fixture before editing its saved state.");
      const store = new WorkspaceStore(target);
      try {
        const data = store.load();
        edit(data);
        store.save(data);
      } finally { store.close(); }
    },
    savedTranscript: () => readFileSync(join(savedHistory, "messages.ndjson"), "utf8"),
    oldTranscript,
    get api() { return host!.api; },
    get host() { return host!; },
    subscribe(callback: (change: Changes) => void) {
      updates.add(callback);
      return () => { updates.delete(callback); };
    },
    snapshot: () => snapshot,
    async close() {
      try { await stop(); }
      finally {
        // A provider probe can append its last log entry while its subprocess exits.
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    },
  };
}

export const waitFor = <T>(assertion: () => T) => vi.waitFor(assertion, { timeout: 8_000, interval: 25 });
