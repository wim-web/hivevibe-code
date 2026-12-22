// A stand-in for the Claude Agent SDK in claude-agent.test.ts. Each query() records its options and the user messages
// it reads; the test's `onPrompt` answers them with SDK messages through `emit`.
import type { AgentOpenOptions, AgentRuntime } from "../agent-adapter.ts";
import type {
  ClaudeInit, ClaudeMessage, ClaudeQuery, ClaudeQueryOptions, ClaudeSdk, ClaudeSettings, ClaudeUserMessage,
} from "../claude-agent.ts";

type McpServers = Parameters<ClaudeQuery["setMcpServers"]>[0];

/** What Claude Code's permission callback answers with, as far as the tests read it. */
export interface FakeDecision {
  behavior: string;
  message?: string;
  updatedInput?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface FakeDialogOutcome {
  behavior: string;
  result: string;
}

export type FakeQueryOptions = Omit<ClaudeQueryOptions, "canUseTool" | "onUserDialog"> & {
  env: Record<string, string | undefined>;
  canUseTool: (
    name: string, input: Record<string, unknown>, context: { toolUseID: string; signal?: AbortSignal; [key: string]: unknown },
  ) => Promise<FakeDecision>;
  onUserDialog: (request: { dialogKind: string; payload?: unknown }, context?: object) => Promise<FakeDialogOutcome>;
};

/** An SDK message as a test writes it: the members the adapter reads, and whatever else the scenario needs. */
export type FakeMessage = ClaudeMessage & { [key: string]: unknown };

/** What a fake query records of one `query()` call, and the handles a test answers it with. */
export interface FakeQuery {
  options: FakeQueryOptions;
  // Answers a test's onPrompt stores for its assertions.
  decision: FakeDecision;
  decisions: FakeDecision[];
  approval: FakeDecision;
  followUp: FakeDecision;
  unrelated: FakeDecision;
  editor: FakeDecision;
  prompts: ClaudeUserMessage[];
  mcp: McpServers | undefined;
  interrupts: number;
  stoppedTasks: string[];
  contextReads: number;
  closed: boolean;
  emit(...messages: FakeMessage[]): void;
  fail(error: Error): void;
  end(): void;
  nextPrompt(): Promise<ClaudeUserMessage>;
}

export interface FakeClaudeSdkOptions {
  init?: ClaudeInit | ((record: FakeQuery) => ClaudeInit | Promise<ClaudeInit>);
  settings?: ClaudeSettings;
  onPrompt?: (record: FakeQuery, message: ClaudeUserMessage) => unknown;
  // Claude Code's own reading of the context, for getContextUsage; without it the query has no getContextUsage.
  contextUsage?: (record: FakeQuery) => { rawMaxTokens?: number } | Promise<{ rawMaxTokens?: number }>;
}

export type FakeClaudeSdk = Pick<ClaudeSdk, "query" | "resolveSettings"> & { queries: FakeQuery[] };

export function fakeClaudeSdk({ init = {}, settings = {}, onPrompt, contextUsage }: FakeClaudeSdkOptions = {}): FakeClaudeSdk {
  const queries: FakeQuery[] = [];

  function query({ prompt, options }: Parameters<ClaudeSdk["query"]>[0]): ClaudeQuery {
    const outbox: (ClaudeMessage | Error)[] = [];
    let wake: (() => void) | undefined;
    let ended = false;
    const record = {
      options,
      prompts: [] as ClaudeUserMessage[],
      mcp: undefined,
      interrupts: 0,
      stoppedTasks: [] as string[],
      contextReads: 0,
      closed: false,
      emit(...messages: FakeMessage[]) {
        outbox.push(...messages);
        wake?.();
      },
      fail(error: Error) {
        outbox.push(error);
        wake?.();
      },
      end() {
        ended = true;
        wake?.();
      },
    } as FakeQuery;
    queries.push(record);
    const promptRead = new Set<(message: ClaudeUserMessage) => void>();
    record.nextPrompt = () => new Promise((resolve) => promptRead.add(resolve));
    void (async () => {
      for await (const message of prompt as AsyncIterable<ClaudeUserMessage>) {
        record.prompts.push(message);
        for (const resolve of promptRead) resolve(message);
        promptRead.clear();
        await onPrompt?.(record, message);
      }
    })();
    const messages = (async function* (): AsyncGenerator<ClaudeMessage> {
      while (true) {
        if (outbox.length) {
          const next = outbox.shift()!;
          if (next instanceof Error) throw next;
          yield next;
          continue;
        }
        if (ended) return;
        await new Promise<void>((resolve) => { wake = resolve; });
        wake = undefined;
      }
    })();
    return Object.assign(messages, {
      initializationResult: async () => (typeof init === "function" ? init(record) : init),
      ...(contextUsage && {
        getContextUsage: async () => {
          record.contextReads += 1;
          return contextUsage(record);
        },
      }),
      setMcpServers: async (servers: McpServers) => {
        record.mcp = servers;
        return { added: Object.keys(servers), removed: [], errors: {} };
      },
      interrupt: async () => { record.interrupts += 1; },
      stopTask: async (taskId: string) => { record.stoppedTasks.push(taskId); },
      close: () => {
        record.closed = true;
        record.end();
      },
    });
  }

  return { query, queries, resolveSettings: async () => ({ effective: settings }) as Awaited<ReturnType<ClaudeSdk["resolveSettings"]>> };
}

export async function status({ runtime, cwd }: { runtime: AgentRuntime & { env: NodeJS.ProcessEnv }; cwd: string }) {
  const claude = await import("../claude-agent.ts");
  const sdk = fakeClaudeSdk({ init: JSON.parse(runtime.env.CLAUDE_FIXTURE_INIT!) });
  return claude.status({ runtime, cwd }, {
    query: sdk.query,
    findAgent: () => ({ path: runtime.binaryPath!, folders: [] }),
    programVersion: () => runtime.env.CLAUDE_FIXTURE_VERSION,
  });
}

/** Exercise the real Claude adapter through agent-worker with a shell that outlives several replies. */
export async function open(options: AgentOpenOptions) {
  const claude = await import("../claude-agent.ts");
  const sdk = fakeClaudeSdk({
    onPrompt(record, { uuid, message }) {
      if (message.content === "serve") {
        record.emit(toolUse(uuid, ["Bash", { command: "serve" }]), {
          type: "system", subtype: "task_started", task_type: "local_bash", tool_use_id: "tool_0",
          task_id: "server", run_id: "server-run", is_backgrounded: true,
        }, ...reply(uuid, "Server started."), result(uuid, { result: "Server started." }));
      } else if (message.content === "port?") {
        record.emit(result(uuid, { result: "Port 8080." }));
      } else {
        record.emit(...reply(uuid, "Stopping."), result(uuid),
          { type: "system", subtype: "task_notification", run_id: "server-run", status: "completed" },
          result([], { origin: { kind: "task-notification", runId: "server-run" }, result: "Server stopped." }));
      }
    },
  });
  return claude.open(options, { query: sdk.query, resolveSettings: sdk.resolveSettings,
    findAgent: () => ({ path: "/opt/claude", folders: [] }) });
}

let messageNumber = 0;

/** A streamed assistant reply to the prompt `uuid`, split into deltas, then its full message. */
export function reply(uuid: string | undefined, text: string, { parent = null }: { parent?: string | null } = {}): FakeMessage[] {
  const id = `msg_${++messageNumber}`;
  const echo = { parent_tool_use_id: parent, user_message_uuid: uuid };
  const half = Math.ceil(text.length / 2);
  const delta = (part: string) => ({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: part } });
  return [
    { type: "stream_event", event: { type: "message_start", message: { id } }, ...echo },
    { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, ...echo },
    { type: "stream_event", event: delta(text.slice(0, half)), ...echo },
    { type: "stream_event", event: delta(text.slice(half)), ...echo },
    { type: "assistant", message: { id, content: [{ type: "text", text }] }, ...echo },
  ];
}

/** Claude calling tools, as the assistant message that carries the tool_use blocks. */
export function toolUse(uuid: string | undefined, ...calls: [name: string, input: Record<string, unknown>][]): FakeMessage {
  return {
    type: "assistant",
    message: {
      id: `msg_${++messageNumber}`,
      content: calls.map(([name, input], index) => ({ type: "tool_use", id: `tool_${index}`, name, input })),
    },
    parent_tool_use_id: null,
    user_message_uuid: uuid,
  };
}

/** The result that ends the native turn answering `uuids`. */
export function result(uuids: string | string[] | undefined, extra: FakeMessage = {}): FakeMessage {
  return {
    type: "result", subtype: "success", is_error: false, result: "", num_turns: 1,
    user_message_uuids: [uuids].flat(), ...extra,
  };
}
