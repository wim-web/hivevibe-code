import { spawn } from "node:child_process";

export type GithubCommand = {
  program: "git" | "gh";
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  input?: string;
  signal?: AbortSignal;
  tailLimit?: number;
};
export type GithubCommandResult = { stdout: string; truncated?: boolean };
export type GithubRunner = (command: GithubCommand) => Promise<GithubCommandResult>;

export class GithubCommandError extends Error {
  constructor(message: string, readonly status?: number, readonly exitCode?: number) {
    super(message);
  }
}

const maximumOutput = 16 * 1024 * 1024;
const ansi = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|[\x00-\x08\x0b-\x1f\x7f]/g;
export function safeTerminalText(text: string): string {
  return text.replaceAll("\r\n", "\n").replace(ansi, "");
}

export function runGithubCommand(command: GithubCommand): Promise<GithubCommandResult> {
  command.signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(command.program, [...command.args], {
      cwd: command.cwd,
      env: command.env,
      stdio: [command.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      signal: command.signal,
      timeout: 60_000,
      windowsHide: true,
    });
    let output: Buffer<ArrayBufferLike>[] = [];
    let length = 0;
    let truncated = false;
    let stderr = "";
    child.stdout?.on("data", (buffer: Buffer<ArrayBufferLike>) => {
      output.push(buffer);
      length += buffer.length;
      if (!command.tailLimit && length > maximumOutput) {
        child.kill();
        reject(new Error("GitHub response exceeded its size limit."));
      } else if (command.tailLimit && length > command.tailLimit) {
        truncated = true;
        while (output.length > 0 && length > command.tailLimit) {
          const first = output[0]!;
          const drop = Math.min(first.length, length - command.tailLimit);
          length -= drop;
          if (drop === first.length) output.shift();
          else output[0] = first.subarray(drop);
        }
      }
    });
    child.stderr?.on("data", (buffer: Buffer<ArrayBufferLike>) => {
      stderr = (stderr + buffer.toString("utf8")).slice(-8192);
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(command.input);
    child.on("error", (error: NodeJS.ErrnoException) => {
      reject(error.code === "ENOENT" && command.program === "gh"
        ? new GithubCommandError("GitHub CLI (gh) is unavailable. Install gh and sign in from Terminal.")
        : error);
    });
    child.on("close", (status) => {
      if (status === 0) {
        const stdout = Buffer.concat(output, length).toString("utf8");
        resolve({ stdout: truncated ? stdout.replace(/^\ufffd+/, "") : stdout, truncated });
      } else {
        const message = safeTerminalText(stderr).trim();
        const http = /\bHTTP\s+(\d{3})\b/.exec(message)?.[1];
        reject(new GithubCommandError(message || `${command.program} exited with ${status ?? "a signal"}.`, http ? Number(http) : undefined, status ?? undefined));
      }
    });
  });
}

export class GithubCLI {
  readonly env: NodeJS.ProcessEnv;
  constructor(readonly cwd: string, env: NodeJS.ProcessEnv, readonly run: GithubRunner, readonly signal?: AbortSignal) {
    this.env = {
      ...env,
      GH_HOST: "github.com",
      GH_REPO: undefined,
      GH_PROMPT_DISABLED: "1",
      GH_NO_UPDATE_NOTIFIER: "1",
      GH_NO_EXTENSION_UPDATE_NOTIFIER: "1",
      GH_PAGER: "cat",
      GIT_TERMINAL_PROMPT: "0",
    };
  }
  exec(program: GithubCommand["program"], args: readonly string[], options: { input?: string; tailLimit?: number } = {}) {
    this.signal?.throwIfAborted();
    return this.run({ program, args, cwd: this.cwd, env: this.env, signal: this.signal, ...options });
  }
  async git(...args: string[]): Promise<string> {
    return (await this.exec("git", args)).stdout.trim();
  }
  async gh<T>(args: readonly string[], input?: object): Promise<T> {
    const result = await this.exec("gh", args, { input: input === undefined ? undefined : JSON.stringify(input) });
    return decodeJSON<T>(result.stdout);
  }
  async api<T>(path: string, method = "GET", body?: object): Promise<T> {
    return this.gh<T>(["api", path, "--hostname", "github.com", "--method", method, ...(body ? ["--input", "-"] : [])], body);
  }
  async graphql<T>(query: string, variables: Record<string, string | number | boolean | null | undefined>): Promise<T> {
    const fields = Object.entries(variables).flatMap(([key, value]) =>
      value == null ? [] : [typeof value === "string" ? "--raw-field" : "--field", `${key}=${value}`]);
    const result = await this.gh<{ data?: T; errors?: { message?: string }[] }>([
      "api", "graphql", "--hostname", "github.com", "--raw-field", `query=${query}`, ...fields,
    ]);
    if (result.errors?.length || !result.data) {
      throw new Error(safeTerminalText(result.errors?.map((error) => error.message).filter(Boolean).join("\n") || "GitHub returned an incomplete response."));
    }
    return result.data;
  }
}

export function decodeJSON<T>(text: string): T {
  if (!text.trim()) return undefined as T;
  try { return JSON.parse(text) as T; }
  catch { throw new Error("GitHub returned an invalid JSON response."); }
}
