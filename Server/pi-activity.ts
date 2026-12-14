import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";

// The argument of each of Pi's own tools that says what a call does.
const detailKeys: Record<string, string> = {
  bash: "command", read: "path", edit: "path", write: "path", ls: "path", grep: "pattern", find: "pattern",
};

const short = (line: string, limit: number) => (line.length > limit ? line.slice(0, limit - 1) + "…" : line);

/** A short line for what a Pi tool call does: its command, file or pattern, else the tool's name. */
export function piActivityLabel(name: string, args: unknown): string {
  const tool = name || "tool";
  const value = Object.hasOwn(detailKeys, tool) && typeof args === "object" && args !== null
    ? (args as Record<string, unknown>)[detailKeys[tool]] : undefined;
  const line = (typeof value === "string" ? value.trim() : "").split("\n", 1)[0] || tool;
  return short(line, 200);
}

/**
 * The newest heading in an assistant message's thinking. Gemini and OpenAI models summarize each step of their
 * reasoning under a `**Heading**` line; thinking without one, such as Claude's, has no title.
 */
export function piThoughtTitle(message: AgentMessage | undefined): string | undefined {
  if (message?.role !== "assistant") return undefined;
  const thinking = message.content.flatMap((block) => (block.type === "thinking" ? [block.thinking] : [])).join("\n");
  const title = [...thinking.matchAll(/^[ \t]*\*\*([^*\n]+)\*\*[ \t]*$/gm)].at(-1)?.[1].trim();
  return title ? short(title, 80) : undefined;
}

/**
 * What the working row says through a Pi turn. A model that calls tools without writing to the user shows its
 * progress only here: the heading of its newest thought, then that heading with each tool call the thought led to.
 * `label(event)` takes a Pi session event and returns the row's new text, or nothing when it stays as it is.
 */
export function createPiActivity() {
  let thought: string | undefined;
  return {
    label(event: AgentSessionEvent): string | undefined {
      if (event.type === "message_start" && event.message.role === "assistant") thought = undefined;
      if (event.type === "message_update") {
        if (!["thinking_delta", "thinking_end"].includes(event.assistantMessageEvent.type)) return undefined;
        const title = piThoughtTitle(event.message);
        if (!title || title === thought) return undefined;
        thought = title;
        return title;
      }
      if (event.type !== "tool_execution_start") return undefined;
      const call = piActivityLabel(event.toolName, event.args);
      return thought ? `${thought} · ${call}` : call;
    },
  };
}
