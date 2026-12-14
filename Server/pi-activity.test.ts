import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { createPiActivity, piActivityLabel, piThoughtTitle } from "./pi-activity.ts";

test("a Pi tool call is labelled by its command, file or pattern", () => {
  assert.equal(piActivityLabel("bash", { command: "node scripts/build.mjs --watch" }), "node scripts/build.mjs --watch");
  assert.equal(piActivityLabel("read", { path: "Server/worker.ts", offset: 10 }), "Server/worker.ts");
  assert.equal(piActivityLabel("edit", { path: "README.md", edits: [] }), "README.md");
  assert.equal(piActivityLabel("write", { path: "notes.txt", content: "text" }), "notes.txt");
  assert.equal(piActivityLabel("grep", { pattern: "TODO", path: "src" }), "TODO");
  assert.equal(piActivityLabel("find", { pattern: "**/*.ts" }), "**/*.ts");
});

test("a long or multi-line command is cut to one short line", () => {
  assert.equal(piActivityLabel("bash", { command: "  set -e\nmake all\n" }), "set -e");
  const label = piActivityLabel("bash", { command: "x".repeat(300) });
  assert.equal(label.length, 200);
  assert.ok(label.endsWith("…"));
});

test("a call without a detail keeps the tool's name", () => {
  assert.equal(piActivityLabel("ls", {}), "ls");
  assert.equal(piActivityLabel("bash", { command: "  \n" }), "bash");
  assert.equal(piActivityLabel("bash", { command: 42 }), "bash");
  assert.equal(piActivityLabel("bash", undefined), "bash");
  assert.equal(piActivityLabel("bash", null), "bash");
  assert.equal(piActivityLabel("mcp__hvc_issues__read_issue", { path: "#42", command: "ignored" }), "mcp__hvc_issues__read_issue");
  assert.equal(piActivityLabel("toString", { command: "ls" }), "toString");
  assert.equal(piActivityLabel("", {}), "tool");
});

const thinking = (...texts: string[]) =>
  ({ role: "assistant", content: texts.map((text) => ({ type: "thinking", thinking: text })) }) as AgentMessage;
const thought = (type: string, ...texts: string[]) =>
  ({ type: "message_update", message: thinking(...texts), assistantMessageEvent: { type } }) as AgentSessionEvent;
const started = (role: string) => ({ type: "message_start", message: { role, content: [] } }) as unknown as AgentSessionEvent;
const call = (toolName: string, args: unknown) =>
  ({ type: "tool_execution_start", toolCallId: "call", toolName, args }) as AgentSessionEvent;

test("a thought is titled by its newest finished heading", () => {
  assert.equal(piThoughtTitle(thinking("**Finding Session Logs**\n\nI'm searching the sessions folder.\n\n")), "Finding Session Logs");
  assert.equal(piThoughtTitle(thinking("**First**\n\nBody.\n\n**Second**\n\nBody.", "  **Third**  \nBody.")), "Third");
  assert.equal(piThoughtTitle(thinking("**First**\n\nBody with **bold** words.\n\n**Unfinis")), "First");
  assert.equal(piThoughtTitle(thinking("**" + "x".repeat(100) + "**"))?.length, 80);
});

test("thinking without a heading has no title", () => {
  assert.equal(piThoughtTitle(thinking("The user wants the logs. Let me look.")), undefined);
  assert.equal(piThoughtTitle({ role: "assistant", content: [{ type: "text", text: "**Done**" }] } as AgentMessage), undefined);
  assert.equal(piThoughtTitle({ role: "user", content: "**Heading**" } as AgentMessage), undefined);
  assert.equal(piThoughtTitle(undefined), undefined);
});

test("the row follows each new thought, then names the tool call it led to", () => {
  const activity = createPiActivity();
  assert.equal(activity.label(started("assistant")), undefined);
  assert.equal(activity.label(thought("thinking_start", "")), undefined);
  assert.equal(activity.label(thought("thinking_delta", "**Testing Eight")), undefined);
  assert.equal(activity.label(thought("thinking_delta", "**Testing Eight Pilots**\n\nI'm starting")), "Testing Eight Pilots");
  assert.equal(activity.label(thought("thinking_delta", "**Testing Eight Pilots**\n\nI'm starting the tests.")), undefined);
  assert.equal(activity.label(thought("thinking_end", "**Testing Eight Pilots**\n\nI'm starting the tests.\n\n**Checking Speed**\n")),
    "Checking Speed");
  assert.equal(activity.label(thought("text_delta", "**Other**")), undefined);
  assert.equal(activity.label({ type: "message_end", message: thinking("**Checking Speed**") } as AgentSessionEvent), undefined);
  assert.equal(activity.label(call("bash", { command: "python3 pilot.py", timeout: 300 })), "Checking Speed · python3 pilot.py");
  assert.equal(activity.label(started("toolResult")), undefined);
  assert.equal(activity.label(call("read", { path: "out.jsonl" })), "Checking Speed · out.jsonl");
});

test("a tool call after a message without a titled thought is named alone", () => {
  const activity = createPiActivity();
  activity.label(started("assistant"));
  activity.label(thought("thinking_delta", "**Planning**\n"));
  activity.label(call("bash", { command: "make" }));
  assert.equal(activity.label(started("assistant")), undefined);
  assert.equal(activity.label(thought("thinking_delta", "Now run the tests.")), undefined);
  assert.equal(activity.label(call("bash", { command: "make test" })), "make test");
  assert.equal(createPiActivity().label(call("ls", {})), "ls");
});
