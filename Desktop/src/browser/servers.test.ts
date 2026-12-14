import { spawn } from "node:child_process";
import { once } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { createLocalServerSystem, parseDarwinLaunch, parseListeners, parseProcesses, ThreadServerScanner, type ServerSystem } from "./servers";

function processRow(pid: number, parent: number, group: number, identity = `fixture-${pid}`) {
  return { pid, parent, group, uid: 501, identity };
}

function system(): ServerSystem {
  const processes = [
    processRow(3, 1, 3), processRow(100, 3, 3), processRow(101, 100, 101), processRow(102, 101, 102),
    processRow(106, 102, 102), processRow(103, 100, 103), processRow(104, 103, 104), processRow(105, 1, 105),
    processRow(107, 1, 107), processRow(108, 1, 108), processRow(109, 1, 109),
  ];
  return {
    appPID: 100, uid: 501,
    processes: vi.fn(async () => new Map(processes.map(row => [row.pid, row]))),
    listeners: vi.fn(async () => [
      { pid: 102, port: 3000, processName: "vite" }, { pid: 102, port: 3000 },
      { pid: 104, port: 5173 }, { pid: 105, port: 4100 }, { pid: 107, port: 4100 },
      { pid: 108, port: 9212 }, { pid: 103, port: 3001 }, { pid: 109, port: 4000 },
    ]),
    launch: vi.fn(async (pid: number) => {
      if (pid === 103) return { helper: true, threadID: "first" };
      if (pid === 104 || pid === 105 || pid === 109) return { threadID: "first" };
      if (pid === 108) return { threadID: "first", devTools: true };
      return { threadID: "other" };
    }),
    signal: vi.fn(() => true),
    pause: vi.fn(async () => {}),
  };
}

const runningShells = () => [{ pid: 101, threadID: "first" }];

describe("thread port discovery", () => {
  it("parses lsof loopback listeners and drops non-local or out-of-range endpoints", () => {
    expect(parseListeners("p11\ncvite\nn[::1]:5173\nn*:3100\nn192.168.2.3:1000\nnlocalhost:0\np13\nn127.0.0.1:5000 (LISTEN)\nn*:65536\n"))
      .toEqual([
        { pid: 11, port: 5173, processName: "vite" },
        { pid: 11, port: 3100, processName: "vite" },
        { pid: 13, port: 5000 },
      ]);
    expect([...parseProcesses(
      " 5   1   3 501 Ss Sat Dec 12 01:01:00 2026 /bin/zsh\n 7 1 3 501 Z Sat Dec 12 01:01:00 2026 dead\n",
    ).values()]).toEqual([processRow(5, 1, 3, "Sat Dec 12 01:01:00 2026 /bin/zsh")]);
  });

  it("extracts the first thread marker and devtools/helper flags from Darwin launch bytes", () => {
    const argc = Buffer.alloc(4);
    argc.writeInt32LE(3);
    const launch = parseDarwinLaunch(Buffer.concat([argc, Buffer.from(
      "/bin/node\0\0\0node\0/path/agent-worker.mjs\0--remote-debugging-port=9222\0OTHER=hidden\0T3CODE_THREAD_ID=first\0T3CODE_THREAD_ID=other\0\0",
    )]));
    expect(launch).toEqual({ threadID: "first", helper: true, devTools: true });
    expect(parseDarwinLaunch(Buffer.from([0, 0, 0]))).toEqual({});
  });

  it("reads the launch marker of a synthetic subprocess using the native process API", async () => {
    if (process.platform !== "darwin" && process.platform !== "linux") return;
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"],
      { env: { T3CODE_THREAD_ID: "fixture-thread" }, stdio: "ignore" });
    const exited = once(child, "exit");
    try {
      await once(child, "spawn");
      const pid = child.pid;
      if (!pid) throw new Error("Fixture did not start");
      expect(await createLocalServerSystem().launch(pid)).toEqual({
        threadID: "fixture-thread", helper: false, devTools: false,
      });
    } finally {
      child.kill();
      await exited;
    }
  });

  it("prefers terminal ancestry, ignores launchers and DevTools, hides ambiguous ports", async () => {
    const os = system();
    const scanner = new ThreadServerScanner(runningShells, id => ["first", "other"].includes(id), os);
    const [servers, other] = await Promise.all([scanner.list("first"), scanner.list("other")]);
    expect(servers.map(({ id, owner }) => [id, owner])).toEqual([["102:3000", "terminal"], ["109:4000", "agent"]]);
    expect(other).toEqual([]);
    expect(os.listeners).toHaveBeenCalledTimes(1);
    expect(os.launch).not.toHaveBeenCalledWith(102);
    await scanner.list("first");
    expect(os.listeners).toHaveBeenCalledTimes(2);
  });

  it("rejects a cross-thread or shared process group stop", async () => {
    const os = system();
    const scanner = new ThreadServerScanner(runningShells, id => id === "first", os);
    await expect(scanner.stop("other", "102:3000")).rejects.toThrow("no longer running");
    vi.mocked(os.processes).mockImplementation(async () => new Map([
      [100, processRow(100, 3, 3)],
      [101, processRow(101, 100, 102)],
      [102, processRow(102, 101, 102)],
    ]));
    await expect(scanner.stop("first", "102:3000")).rejects.toThrow("shares a process group");
    expect(os.signal).not.toHaveBeenCalled();
  });

  it("escalates a verified live group, and avoids signaling a reused PID", async () => {
    const os = system();
    const scanner = new ThreadServerScanner(runningShells, id => id === "first", os);
    await scanner.stop("first", "102:3000");
    expect(os.signal).toHaveBeenNthCalledWith(1, 102, "SIGTERM");
    expect(os.signal).toHaveBeenNthCalledWith(2, 102, "SIGKILL");

    const refreshed = await os.processes();
    refreshed.set(102, processRow(102, 101, 102, "replacement"));
    vi.mocked(os.processes).mockClear().mockResolvedValueOnce(await system().processes()).mockResolvedValueOnce(refreshed);
    vi.mocked(os.signal).mockClear();
    await scanner.stop("first", "102:3000");
    expect(os.signal).not.toHaveBeenCalled();
  });

  it("does not escalate after a server leaves its process group", async () => {
    const os = system();
    const before = await os.processes();
    const after = new Map(before);
    after.delete(102);
    after.delete(106);
    vi.mocked(os.processes).mockResolvedValueOnce(before).mockResolvedValueOnce(before).mockResolvedValueOnce(after);
    const scanner = new ThreadServerScanner(runningShells, id => id === "first", os);
    await scanner.stop("first", "102:3000");
    expect(os.signal).toHaveBeenCalledExactlyOnceWith(102, "SIGTERM");
  });
});
