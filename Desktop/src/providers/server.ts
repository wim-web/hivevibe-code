import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";

export type HelperScript = "agent-status.ts" | "pi-catalog.ts" | "limits.ts" | "login.ts" | "pi-key-share.ts";

export function parseJSON(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

export function serverTransport(nodePath: string, server: string, cwd: string, env: NodeJS.ProcessEnv) {
  type Helper = {send: (message: unknown) => void; close: () => void};
  const helpers = new Set<Helper>();

  function start(script: HelperScript, configure: NodeJS.ProcessEnv, receive: (event: unknown) => void, ended: () => void): Helper {
    const child = spawn(nodePath, [join(server, script)], {
      cwd, env: {...env, ...configure, NODE_OPTIONS: undefined, T3CODE_THREAD_ID: undefined},
      stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
    });
    const lines = createInterface({input: child.stdout, crlfDelay: Infinity});
    let closing = false;
    let terminal = false;
    const helper: Helper = {
      send(message) {
        if (!closing && !terminal && child.stdin.writable) child.stdin.write(JSON.stringify(message) + "\n");
      },
      close() {
        if (closing || terminal) return;
        closing = true;
        child.stdin.end();
        child.kill("SIGTERM");
        setTimeout(() => { if (!terminal) child.kill("SIGKILL"); }, 1500).unref();
      },
    };
    const finish = () => {
      if (terminal) return;
      terminal = true;
      lines.close();
      helpers.delete(helper);
      ended();
    };
    helpers.add(helper);
    lines.on("line", (line) => { if (!closing) receive(parseJSON(line)); });
    child.once("close", finish);
    child.once("error", finish);
    child.stdin.on("error", () => { helper.close(); finish(); });
    return helper;
  }

  function request(script: HelperScript, configure: NodeJS.ProcessEnv, command: unknown, isDone: (event: unknown) => boolean) {
    return new Promise<unknown[]>((resolve, reject) => {
      const events: unknown[] = [];
      let completed = false;
      const helper = start(script, configure, (event) => {
        if (event == null) return;
        events.push(event);
        if (!isDone(event)) return;
        completed = true;
        clearTimeout(timeout);
        helper.close();
        resolve(events);
      }, () => {
        clearTimeout(timeout);
        if (!completed) reject(new Error("The provider helper ended before returning a result."));
      });
      const timeout = setTimeout(() => {
        helper.close();
        reject(new Error("The provider helper did not answer in time."));
      }, 50_000);
      timeout.unref();
      helper.send(command);
    });
  }

  return {start, request, close: () => { for (const helper of helpers) helper.close(); }};
}
export type ProviderTransport = ReturnType<typeof serverTransport>;
