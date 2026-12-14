import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import koffi from "koffi";
import type { ThreadLocalServer } from "./contract";
import { t } from "../i18n";

export interface RunningShell {
  threadID: string;
  pid: number;
}

interface Listener { pid: number; port: number; processName?: string }

interface ProcessRow {
  pid: number;
  parent: number;
  group: number;
  uid: number;
  identity: string;
}

interface Launch { threadID?: string; helper?: boolean; devTools?: boolean }

export interface ServerSystem {
  appPID: number;
  uid: number;
  listeners(): Promise<Listener[]>;
  processes(): Promise<Map<number, ProcessRow>>;
  launch(pid: number): Promise<Launch>;
  signal(group: number, signal: "SIGTERM" | "SIGKILL"): boolean;
  pause(ms: number): Promise<void>;
}

// From packages/shared/src/preview.ts, T3 Code v0.1.12 (MIT).
const localHosts = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1", "*", "[::]", "[::1]"]);
const threadMarker = "T3CODE_THREAD_ID=";

export function parseListeners(output: string): Listener[] {
  const rows: Listener[] = [];
  let pid = 0;
  let processName: string | undefined;
  for (const field of output.split("\n")) {
    const data = field.slice(1);
    switch (field[0]) {
      case "p":
        pid = /^\d+$/.test(data) ? Number(data) : 0;
        processName = undefined;
        break;
      case "c":
        processName = data.trim() || undefined;
        break;
      case "n": {
        const endpoint = data.split(" ", 1)[0] ?? "";
        const colon = endpoint.lastIndexOf(":");
        const portText = endpoint.slice(colon + 1);
        const port = Number(portText);
        if (pid > 0 && colon > 0 && localHosts.has(endpoint.slice(0, colon))
          && /^\d+$/.test(portText) && port > 0 && port < 65536) rows.push({ pid, port, processName });
        break;
      }
    }
  }
  return rows;
}

export function parseProcesses(output: string): Map<number, ProcessRow> {
  const table = new Map<number, ProcessRow>();
  for (const line of output.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!match || match[5]?.startsWith("Z")) continue;
    const [, pid, parent, group, uid, , identity] = match;
    if (!pid || !identity) continue;
    const row = { pid: Number(pid), parent: Number(parent), group: Number(group), uid: Number(uid), identity };
    table.set(row.pid, row);
  }
  return table;
}

function describeLaunch(args: readonly string[], threadID?: string): Launch {
  return {
    threadID: threadID?.trim() || undefined,
    devTools: args.some(arg => arg === "--remote-debugging-port" || arg.startsWith("--remote-debugging-port=")),
    helper: args.slice(1).some(arg => arg.endsWith("/agent-worker.mjs")),
  };
}

// KERN_PROCARGS2 is argc, then executable path and padding, argc arguments, then the environment.
export function parseDarwinLaunch(buffer: Buffer): Launch {
  if (buffer.length < 5) return {};
  const count = buffer.readInt32LE();
  if (count < 0 || count > buffer.length) return {};
  let cursor = buffer.indexOf(0, 4) + 1;
  if (!cursor) return {};
  while (buffer[cursor] === 0) cursor++;
  const args: string[] = [];
  for (let index = 0; index < count; index++) {
    const end = buffer.indexOf(0, cursor);
    if (end < 0) return {};
    args.push(buffer.toString("utf8", cursor, end));
    cursor = end + 1;
  }
  let threadID: string | undefined;
  while (cursor < buffer.length && buffer[cursor] !== 0) {
    const end = buffer.indexOf(0, cursor);
    if (end < 0) break;
    if (buffer.subarray(cursor, cursor + threadMarker.length).toString() === threadMarker) {
      threadID = buffer.toString("utf8", cursor + threadMarker.length, end);
      break;
    }
    cursor = end + 1;
  }
  return describeLaunch(args, threadID);
}

const exec = promisify(execFile);
async function command(path: string, args: string[], emptyStatus?: number): Promise<string> {
  try {
    return (await exec(path, args, {
      timeout: 5000, maxBuffer: 1 << 20, env: { LC_ALL: "C" }, encoding: "utf8",
    })).stdout;
  } catch (error) {
    if (emptyStatus !== undefined && (error as { code?: unknown }).code === emptyStatus) return "";
    throw error;
  }
}

function darwinLaunchReader(): (pid: number) => Launch {
  const sysctl = koffi.load(null).func("int sysctl(const int*, unsigned int, void*, void*, void*, size_t)");
  const size = Buffer.alloc(8);
  const argmax = Buffer.alloc(4);
  size.writeBigUInt64LE(4n);
  const length = sysctl(Int32Array.of(1, 8), 2, argmax, size, null, 0) === 0 ? argmax.readUInt32LE() : 1 << 20;
  const buffer = Buffer.alloc(length > 0 && length <= 1 << 24 ? length : 1 << 20);
  return pid => {
    size.writeBigUInt64LE(BigInt(buffer.length));
    try {
      if (sysctl(Int32Array.of(1, 49, pid), 3, buffer, size, null, 0) !== 0) return {};
      return parseDarwinLaunch(buffer.subarray(0, Number(size.readBigUInt64LE())));
    } finally {
      buffer.fill(0);
    }
  };
}

export function createLocalServerSystem(): ServerSystem {
  let readDarwin: ((pid: number) => Launch) | undefined;
  return {
    appPID: process.pid,
    uid: process.getuid?.() ?? -1,
    listeners: async () => parseListeners(await command(
      process.platform === "darwin" ? "/usr/sbin/lsof" : "/usr/bin/lsof",
      ["-iTCP", "-sTCP:LISTEN", "-P", "-n", "-F", "pcn"], 1,
    )),
    processes: async () => parseProcesses(await command("/bin/ps", [
      "-axww", "-o", "pid=", "-o", "ppid=", "-o", "pgid=", "-o", "uid=", "-o", "state=", "-o", "lstart=", "-o", "comm=",
    ])),
    async launch(pid) {
      try {
        if (process.platform === "darwin") return (readDarwin ??= darwinLaunchReader())(pid);
        if (process.platform === "linux") {
          const [args, env] = await Promise.all([
            readFile(`/proc/${pid}/cmdline`, "utf8"), readFile(`/proc/${pid}/environ`, "utf8"),
          ]);
          const marker = env.split("\0").find(entry => entry.startsWith(threadMarker));
          return describeLaunch(args.split("\0"), marker?.slice(threadMarker.length));
        }
      } catch {
        // A listener may exit before its launch data is read.
      }
      return {};
    },
    signal(group, signal) {
      try {
        return process.kill(-group, signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
        throw new Error(t("The server’s processes could not be signaled.", "サーバーのプロセスにシグナルを送信できませんでした。"));
      }
    },
    pause: delay,
  };
}

interface Discovery {
  servers: ThreadLocalServer[];
  processes: Map<number, ProcessRow>;
  guarded: Set<number>;
  launchers: Set<number>;
}

function terminalOwner(pid: number, processes: Map<number, ProcessRow>, terminals: Map<number, string>): string | undefined {
  const seen = new Set<number>();
  while (pid > 1 && !seen.has(pid)) {
    const owner = terminals.get(pid);
    if (owner) return owner;
    seen.add(pid);
    pid = processes.get(pid)?.parent ?? 0;
  }
}

function checkedGroup(pid: number, { processes, guarded, launchers }: Discovery, uid: number): number {
  const group = processes.get(pid)?.group;
  if (!group || group <= 1 || [...processes.values()].some(row => row.group === group
    && (row.uid !== uid || guarded.has(row.pid) || launchers.has(row.parent)))) {
    throw new Error(t(
      "This server shares a process group with HiveVibe Code, an agent, or a terminal shell and can’t be stopped on its own.",
      "このサーバーは HiveVibe Code、エージェント、またはターミナルとプロセスグループを共有しているため、単独では停止できません。",
    ));
  }
  return group;
}

export class ThreadServerScanner {
  private scanning?: Promise<Discovery>;
  private stopping = false;

  constructor(
    private readonly runningShells: () => RunningShell[],
    private readonly hasThread: (threadID: string) => boolean,
    private readonly system: ServerSystem = createLocalServerSystem(),
  ) {}

  async list(threadID: string): Promise<ThreadLocalServer[]> {
    this.scanning ??= this.discover().finally(() => { this.scanning = undefined; });
    return (await this.scanning).servers.filter(server => server.threadID === threadID);
  }

  async stop(threadID: string, serverID: string): Promise<void> {
    if (this.stopping) throw new Error(t("A server is already stopping.", "別のサーバーを停止しています。"));
    this.stopping = true;
    try {
      const discovery = await this.discover();
      const server = discovery.servers.find(row => row.threadID === threadID && row.id === serverID);
      if (!server) throw new Error(t("This server is no longer running.", "このサーバーはすでに停止しています。"));
      if (!discovery.processes.has(this.system.appPID)) {
        throw new Error(t("Could not verify the server’s process group.", "サーバーのプロセスグループを確認できませんでした。"));
      }
      const group = checkedGroup(server.pid, discovery, this.system.uid);
      const original = discovery.processes.get(server.pid);
      const latest = await this.system.processes();
      if (!latest.has(this.system.appPID) || latest.get(server.pid)?.identity !== original?.identity || latest.get(server.pid)?.group !== group) return;
      checkedGroup(server.pid, { ...discovery, processes: latest }, this.system.uid);
      const members = [...latest.values()].filter(row => row.group === group);
      if (!this.system.signal(group, "SIGTERM")) return;
      for (let attempt = 0; attempt < 12; attempt++) {
        await this.system.pause(250);
        const processes = await this.system.processes();
        const left = members.find(member => {
          const current = processes.get(member.pid);
          return current?.group === group && current.identity === member.identity;
        });
        if (!left) return;
        if (attempt === 11) {
          checkedGroup(left.pid, { ...discovery, processes }, this.system.uid);
          this.system.signal(group, "SIGKILL");
        }
      }
    } finally {
      this.stopping = false;
    }
  }

  private async discover(): Promise<Discovery> {
    const [listeners, processes] = await Promise.all([this.system.listeners(), this.system.processes()]);
    const shells = new Map(this.runningShells().filter(shell => this.hasThread(shell.threadID)).map(shell => [shell.pid, shell.threadID]));
    const launchers = new Set([this.system.appPID]);
    for (const row of processes.values()) {
      if (row.parent === this.system.appPID && row.uid === this.system.uid
        && (await this.system.launch(row.pid)).helper) launchers.add(row.pid);
    }
    const guarded = new Set([...launchers, ...shells.keys()]);
    for (let ancestor = processes.get(this.system.appPID)?.parent; ancestor && ancestor > 1 && !guarded.has(ancestor);) {
      guarded.add(ancestor);
      ancestor = processes.get(ancestor)?.parent;
    }

    const owned = new Map<number, ThreadLocalServer | undefined>();
    const launches = new Map<number, Launch>();
    for (const listener of listeners) {
      const { pid, port, processName } = listener;
      const row = processes.get(pid);
      let server: ThreadLocalServer | undefined;
      if (row?.uid === this.system.uid) {
        const terminal = terminalOwner(pid, processes, shells);
        let threadID = terminal;
        if (!threadID && !launchers.has(pid) && !launchers.has(row.parent)) {
          const launch = launches.get(pid) ?? await this.system.launch(pid);
          launches.set(pid, launch);
          if (!launch.devTools && !launch.helper && launch.threadID && this.hasThread(launch.threadID)) threadID = launch.threadID;
        }
        if (threadID) server = { id: `${pid}:${port}`, pid, port, processName, threadID, owner: terminal ? "terminal" : "agent" };
      }
      if (!owned.has(port)) owned.set(port, server);
      else if (owned.get(port)?.threadID !== server?.threadID) owned.set(port, undefined);
    }
    const servers = [...owned.values()].filter(row => row !== undefined).sort((a, b) => a.port - b.port);
    return { servers, processes, guarded, launchers };
  }
}

export const serverAddress = (server: ThreadLocalServer) => `localhost:${server.port}`;
export const serverURL = (server: ThreadLocalServer) => `http://${serverAddress(server)}/`;
