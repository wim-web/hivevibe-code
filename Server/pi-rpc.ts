import { spawn } from "node:child_process";
import { closeSync, openSync, readSync } from "node:fs";
import { delimiter, isAbsolute } from "node:path";
import type { Duplex, Readable, Writable } from "node:stream";
import { AgentError, agentEnvironment, findAgent } from "./agent-exec.ts";

export interface PiEvent {
  type: string;
  [key: string]: any;
}

interface PiRpcOptions {
  cwd: string;
  project?: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  onEvent(event: PiEvent): void;
  onExit(error: Error): void;
  onBridge?(event: PiEvent): void;
}

export interface PiRpc {
  request<T = any>(command: PiEvent, timeoutMs?: number): Promise<T>;
  extensionResponse(id: string, response: object): void;
  bridge(data: object): void;
  close(): Promise<void>;
}

interface PendingRequest {
  type: string;
  resolve(data: any): void;
  reject(error: Error): void;
  timer?: NodeJS.Timeout;
}

// Npm's Pi executable is JavaScript with this shebang. Resolve its interpreter with the same
// trust checks as Pi itself. The Node running this server can interpret it if PATH has no Node.
function usesEnvNode(path: string) {
  try {
    const fd = openSync(path, "r");
    try {
      const header = Buffer.alloc(128);
      const count = readSync(fd, header, 0, header.length, 0);
      return /^#![ \t]*\/usr\/bin\/env[ \t]+node[ \t]*\r?\n/.test(header.toString("utf8", 0, count));
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

function disconnectError() {
  return new AgentError("unavailable", "Pi CLI disconnected.");
}

function readLines(
  stream: Readable,
  isStopped: () => boolean,
  onMessage: (message: PiEvent) => void,
  onError: (error: Error) => void,
) {
  let remainder = "";
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const consume = (text: string) => {
    let start = 0;
    for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", start)) {
      const message: unknown = JSON.parse(remainder + text.slice(start, end));
      if (!message || typeof message !== "object" || !("type" in message) || typeof message.type !== "string") {
        throw new Error("Invalid Pi RPC message.");
      }
      remainder = "";
      start = end + 1;
      onMessage(message as PiEvent);
      if (isStopped()) return;
    }
    remainder += text.slice(start);
  };
  const fail = () => {
    remainder = "";
    onError(new AgentError("protocol_error", "Pi CLI sent invalid JSONL."));
  };
  stream.on("data", (chunk: Buffer) => {
    if (isStopped()) return;
    try {
      consume(decoder.decode(chunk, { stream: true }));
    } catch {
      fail();
    }
  });
  stream.once("end", () => {
    if (isStopped()) return;
    try {
      consume(decoder.decode());
      if (remainder.length) fail();
    } catch {
      fail();
    }
  });
}

export function startPiRpc({ cwd, project = cwd, args, env, onEvent, onExit, onBridge }: PiRpcOptions): PiRpc {
  const binaryPath = env.HVC_PI_BINARY;
  if (binaryPath && !isAbsolute(binaryPath)) {
    throw new AgentError("invalid_executable", "HVC_PI_BINARY must be an absolute path to the Pi CLI.");
  }
  const { path, folders } = findAgent("pi", { binaryPath, cwd: project, env, label: "Pi CLI" });
  const childEnv = agentEnvironment({
    env,
    extra: {
      PATH: folders.join(delimiter),
      PI_CODING_AGENT_DIR: env.PI_CODING_AGENT_DIR,
      PI_OFFLINE: env.PI_OFFLINE,
      PI_TELEMETRY: env.PI_TELEMETRY,
    },
  });
  const startError = () => new AgentError("unavailable", "Could not start Pi CLI.");
  const launch = () => {
    let executable = path;
    const rpcArgs = ["--mode", "rpc", ...args];
    if (usesEnvNode(path)) {
      try {
        executable = findAgent("node", { cwd: project, env: childEnv }).path;
      } catch (error) {
        if (!(error instanceof AgentError) || error.code !== "not_installed" || process.versions.electron) throw error;
        executable = process.execPath;
      }
      rpcArgs.unshift(path);
    }
    return spawn(executable, rpcArgs, {
      cwd, env: childEnv, detached: true, stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
  };
  const child = (() => {
    try { return launch(); }
    catch { throw startError(); }
  })();
  const stdin = child.stdin!;
  const stdout = child.stdout!;
  const bridge = child.stdio[3] as Duplex;
  const pending = new Map<string, PendingRequest>();
  let nextId = 0;
  let stopped: Error | undefined;
  let force: NodeJS.Timeout | undefined;
  let drain: NodeJS.Timeout | undefined;
  let started = false;

  const signal = (name: NodeJS.Signals) => {
    if (!child.pid) return;
    try { process.kill(-child.pid, name); } catch { /* The group may have already exited. */ }
  };
  const killGroup = () => signal("SIGKILL");
  process.once("exit", killGroup);

  const stop = (error: Error, notify: boolean) => {
    if (stopped) return;
    stopped = error;
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    pending.clear();
    if (child.exitCode === null && child.signalCode === null && child.pid) {
      stdin.end();
      signal("SIGTERM");
      force = setTimeout(killGroup, 1000).unref();
    }
    if (notify) {
      try { onExit(error); } catch { /* Teardown has already started. */ }
    }
  };
  // A CLI diagnostic may contain credentials. Only surface a flag name
  // already present in the supplied arguments, never the line itself.
  let unknownOption: string | undefined;
  child.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
    const flag = /^Error: Unknown option: (--[a-zA-Z0-9_-]+)$/m.exec(chunk)?.[1];
    if (flag && args.includes(flag)) unknownOption = flag;
  });
  const disconnect = () => stop(unknownOption
    ? new AgentError("invalid_arguments", "Pi launch arguments: Unknown option: " + unknownOption)
    : started ? disconnectError() : startError(), true);
  child.once("spawn", () => { started = true; });
  child.on("error", disconnect);
  for (const stream of [stdin, stdout, bridge]) stream.on("error", disconnect);
  child.once("exit", () => {
    clearTimeout(force);
    killGroup();
    // Leave time for the CLI's final records. A descendant can keep inherited pipes open.
    drain = setTimeout(() => {
      stdin.destroy();
      stdout.destroy();
      bridge.destroy();
    }, 200).unref();
  });
  const exited = new Promise<void>((resolve) => child.once("close", () => {
    process.removeListener("exit", killGroup);
    clearTimeout(force);
    clearTimeout(drain);
    disconnect();
    resolve();
  }));

  const protocolError = (error: Error) => stop(error, true);
  const dispatch = (handler: ((event: PiEvent) => void) | undefined, message: PiEvent) => {
    try { handler?.(message); }
    catch { protocolError(new AgentError("protocol_error", "Could not handle a Pi CLI event.")); }
  };
  readLines(stdout, () => stopped !== undefined, (message) => {
    if (message.type !== "response") return dispatch(onEvent, message);
    const request = pending.get(message.id);
    if (!request) return;
    if (message.command !== request.type || typeof message.success !== "boolean") {
      protocolError(new AgentError("protocol_error", "Pi CLI sent an invalid response."));
      return;
    }
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.success) request.resolve(message.data);
    else request.reject(new AgentError("rpc_error",
      typeof message.error === "string" && message.error ? message.error : "Pi CLI rejected the request."));
  }, protocolError);
  readLines(bridge, () => stopped !== undefined, (message) => dispatch(onBridge, message), protocolError);

  const write = (stream: Writable, data: object) => {
    if (stopped) throw stopped;
    let line: string;
    try {
      const json = JSON.stringify(data);
      if (json === undefined) throw new Error();
      line = json + "\n";
    } catch {
      throw new AgentError("protocol_error", "Could not encode the Pi CLI message.");
    }
    stream.write(line, (error) => { if (error) disconnect(); });
  };

  return {
    request(command, timeoutMs = 30_000) {
      if (stopped) return Promise.reject(stopped);
      const id = String(++nextId);
      return new Promise((resolve, reject) => {
        const timer = timeoutMs > 0 ? setTimeout(() => {
          pending.delete(id);
          reject(new AgentError("timeout", "Pi CLI did not answer in time."));
        }, timeoutMs).unref() : undefined;
        pending.set(id, { type: command.type, resolve, reject, timer });
        try {
          write(stdin, { ...command, id });
        } catch (error) {
          pending.delete(id);
          clearTimeout(timer);
          reject(error);
        }
      });
    },
    extensionResponse(id, response) {
      write(stdin, { ...response, type: "extension_ui_response", id });
    },
    bridge(data) {
      write(bridge, data);
    },
    close() {
      stop(new AgentError("closed", "The Pi CLI connection was closed."), false);
      return exited;
    },
  };
}
