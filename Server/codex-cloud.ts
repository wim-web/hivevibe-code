import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { stripVTControlCharacters } from "node:util";
import type { AgentOpenOptions, AgentSession, TurnInput, TurnResult } from "./agent-adapter.ts";
import { agentEnvironment, expandHome, spawnAgent, type AgentProcess } from "./agent-exec.ts";
import { findCodex } from "./codex-agent.ts";
import { validEnvironmentID } from "./codex-environments.ts";

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

// Cloud is a separate CLI transport. The local app-server's sandbox, MCP servers
// and config overrides don't apply. Only the first exec chooses a model.
export async function open({ cwd, model, runtime = {}, session, host }: AgentOpenOptions, environmentID?: string): Promise<AgentSession> {
  if (environmentID !== undefined && !validEnvironmentID(environmentID)) throw new Error("Invalid Codex Cloud environment ID.");
  const env = runtime.env ?? process.env;
  const { path, folders } = findCodex({ binaryPath: runtime.binaryPath, env, cwd });
  const childEnv = agentEnvironment({ env, folders, extra: runtime.home ? { CODEX_HOME: expandHome(runtime.home, env) } : {} });
  let active: AgentProcess | undefined;
  let closed = false;

  async function turn({ text, images = [], signal, onText, onActivity }: TurnInput): Promise<TurnResult> {
    if (closed || active) throw new Error("Codex Cloud is unavailable or busy.");
    if (signal.aborted) return { text: "" };
    if (session && !uuid.test(session)) throw new Error("Invalid Codex Cloud thread ID.");
    const args = ["exec", "--cloud", "--json", "--skip-git-repo-check"];
    if (session) args.push("resume", session);
    else {
      args.push("--model", model);
      if (environmentID) args.push("--env", environmentID);
    }
    const temp = images.length ? mkdtempSync(join(tmpdir(), "hvc-cloud-")) : undefined;
    try {
      for (const [index, image] of images.entries()) {
        const file = join(temp!, index + (image.mimeType === "image/png" ? ".png" : ".jpg"));
        writeFileSync(file, Buffer.from(image.data, "base64"), { mode: 0o600 });
        args.push("--image", file);
      }
      const proc = active = spawnAgent(path, [...args, "-"], { cwd, env: childEnv });
      let force: NodeJS.Timeout | undefined;
      const interrupt = () => {
        // Give exec time to send turn/interrupt to the Cloud service.
        proc.child.kill("SIGINT");
        force = setTimeout(() => void proc.kill(), 2000);
      };
      signal.addEventListener("abort", interrupt, { once: true });
      proc.child.on("error", () => {});
      proc.child.stdin.on("error", () => {});
      const lines = createInterface({ input: proc.child.stdout, crlfDelay: Infinity });
      const replies = new Map<string, string>();
      let started = false;
      let completed = false;
      let failure: string | undefined;
      try {
        proc.child.stdin.end(text || " ");
        for await (const line of lines) {
          if (signal.aborted || !line.trim()) continue;
          const event = JSON.parse(line);
          if (event.type === "thread.started") {
            const id = event.thread_id;
            if (typeof id !== "string" || !uuid.test(id) || (session && session !== id)) {
              throw new Error("Codex Cloud returned an unexpected thread ID.");
            }
            if (!session) host.saveSession(id);
            session = id;
            started = true;
          } else if (event.type === "item.completed" && event.item?.type === "agent_message") {
            const { id, text } = event.item;
            if (typeof text === "string" && text.trim()) {
              replies.set(id, text);
              onText(text);
            }
          } else if (event.type === "item.started" && event.item?.type === "command_execution") {
            onActivity(event.item.command);
          } else if (event.type === "turn.completed") {
            completed = true;
          } else if (event.type === "turn.failed" || event.type === "error") {
            failure = event.error?.message || event.message || "Codex Cloud could not complete the turn.";
          }
        }
        await proc.exited;
      } finally {
        signal.removeEventListener("abort", interrupt);
        clearTimeout(force);
        if (!proc.exit()) await proc.kill();
      }
      const messages = [...replies.values()];
      const reply = messages.pop() ?? "";
      if (!signal.aborted && (proc.exit()?.code !== 0 || !started || !completed || !reply)) {
        const detail = stripVTControlCharacters(proc.stderr()).trim();
        failure ??= /unexpected argument ['"]?--cloud/.test(detail)
          ? "Codex Cloud requires Codex CLI 0.175.0 or later."
          : detail || "Codex Cloud ended without a complete reply.";
      }
      return { text: reply, progress: messages.join("\n\n"), error: failure };
    } finally {
      active = undefined;
      if (temp) rmSync(temp, { recursive: true, force: true });
    }
  }

  return {
    supportsImages: true, turn,
    async freshSession() { session = undefined; },
    async close() {
      closed = true;
      await active?.kill();
    },
  };
}
