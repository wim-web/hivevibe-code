import { spawn, type ChildProcessByStdio } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { ModelSettings } from "../domain";
import { wireEvent, type CredentialRequest, type WireCommand, type WireEvent } from "./protocol";

export interface WorkerOptions {
  nodePath: string;
  serverPath: string;
  env?: NodeJS.ProcessEnv;
  credential?: (model: ModelSettings, read: boolean) => Promise<CredentialResult>;
}

type CredentialResult = { key?: string; exists?: boolean; error?: boolean };
type WorkerChild = ChildProcessByStdio<Writable, Readable, null>;

export function credentialSecret(stored: string | undefined): string | undefined {
  if (!stored?.startsWith("{")) return stored;
  try {
    const record = JSON.parse(stored);
    if (record && typeof record.key === "string") return record.key;
  } catch { return stored; }
}

function nativeAgent(provider: string | undefined): boolean {
  return provider === "codex" || provider === "claude" || provider === "copilot" || provider === "opencode" ||
    /^(?:codex|claude):[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$/.test(provider ?? "");
}

export class WorkerTransport {
  readonly #child: WorkerChild;
  readonly #exited: Promise<void>;
  #ended = false;
  #stopping = false;
  #closePromise?: Promise<void>;

  constructor(
    options: WorkerOptions,
    cwd: string,
    model: ModelSettings | undefined,
    threadID: string | undefined,
    onEvent: (event: WireEvent) => void,
    onDisconnect: (error: Error) => void,
  ) {
    const env = { ...(options.env ?? process.env) };
    delete env.NODE_OPTIONS;
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.T3CODE_THREAD_ID;
    if (threadID) env.T3CODE_THREAD_ID = threadID;
    const script = nativeAgent(model?.provider) ? "agent-worker.mjs" : "worker.mjs";
    const child = spawn(options.nodePath, [join(options.serverPath, script)], {
      cwd, env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
    });
    this.#child = child;
    const disconnect = (message: string) => {
      if (this.#ended) return;
      this.#ended = true;
      if (!this.#stopping) onDisconnect(new Error(message));
    };
    // A folder that was deleted or moved fails the start the same way a missing program does.
    child.on("error", () => disconnect(existsSync(cwd)
      ? "Could not start the server."
      : `This thread’s folder is missing: ${cwd}. Restore it or move it back, or start a new thread in another folder.`));
    child.stdin.on("error", () => disconnect("The server disconnected while receiving a request."));
    child.stdout.on("error", () => disconnect("The server disconnected while sending a response."));
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("error", () => disconnect("The server output could not be read."));
    lines.on("line", (line) => {
      if (this.#ended || this.#stopping) return;
      let data: unknown;
      try { data = JSON.parse(line); } catch { return; }
      const parsed = wireEvent.safeParse(data);
      if (!parsed.success) return;
      const event = parsed.data;
      if (event.type === "credential") {
        void this.#credential(event, model, options.credential);
      } else {
        onEvent(event);
      }
    });
    this.#exited = new Promise((resolve) => {
      child.once("close", () => {
        lines.close();
        disconnect("The agent disconnected. Reconnect to this conversation.");
        resolve();
      });
    });
  }

  send(command: WireCommand): void {
    if (this.#ended || this.#stopping || !this.#child.stdin.writable) {
      throw new Error("The server is disconnected.");
    }
    this.#child.stdin.write(JSON.stringify(command) + "\n");
  }

  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#stopping = true;
    this.#child.stdin.end();
    const terminate = setTimeout(() => this.#child.kill("SIGTERM"), 3_000);
    const kill = setTimeout(() => this.#child.kill("SIGKILL"), 5_000);
    terminate.unref();
    kill.unref();
    this.#closePromise = this.#exited.finally(() => {
      clearTimeout(terminate);
      clearTimeout(kill);
    });
    return this.#closePromise;
  }

  async #credential(event: CredentialRequest, model: ModelSettings | undefined, credential: WorkerOptions["credential"]): Promise<void> {
    const command: WireCommand = { type: "credentialResult", requestID: event.requestID };
    try {
      const read = event.operation === "read";
      const result = model && credential ? await credential(model, read) : {};
      if (result.error) command.error = true;
      else if (read) command.key = result.key;
      else command.exists = result.exists ?? false;
    } catch {
      command.error = true;
    }
    if (!this.#ended && !this.#stopping && this.#child.stdin.writable) this.send(command);
  }
}
