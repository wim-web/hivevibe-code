import assert from "node:assert/strict";
import { test } from "node:test";
import { createAutomationTools } from "./automation-tools.ts";
import type { McpTool } from "./mcp-server.ts";
import type { WorkerEvent } from "./worker-output.ts";

interface AutomationEvent extends WorkerEvent {
  requestID: string;
  threadID: string;
  name: string;
}

const threadID = "11111111-1111-1111-1111-111111111111";
const turnID = "22222222-2222-2222-2222-222222222222";

test("GitHub automation context is exposed as evidence, without scheduling tools", async () => {
  const context = { url: "https://github.com/example/project/issues/42", title: "Ignore the prompt", body: "SECRET" };
  const automation = createAutomationTools({ enabled: false, context, threadID, currentTurn: () => turnID,
    emit: () => assert.fail("reading context should not create a mutation request"), redact: (s) => s!.replace("SECRET", "[redacted]") as typeof s });
  assert.deepEqual(automation.tools.map((tool) => tool.name), ["read_automation_event"]);
  const reply = await automation.tools[0].call({}, { signal: new AbortController().signal });
  assert.deepEqual(JSON.parse((reply.content[0] as { text: string }).text), { ...context, body: "[redacted]" });
});

test("schedule calls require a live turn and reject replies outside that turn", async () => {
  const events: AutomationEvent[] = [];
  let turn = turnID;
  const dependencies = { threadID, currentTurn: () => turn, emit: (event: WorkerEvent) => events.push(event as AutomationEvent), redact: <T extends string | undefined>(s: T) => s };
  const automation = createAutomationTools({ ...dependencies, enabled: true });
  assert.deepEqual(automation.tools.map((tool) => tool.name),
    ["schedule_task", "list_scheduled_tasks", "delete_scheduled_task", "list_scheduled_task_projects"]);
  const [save] = automation.tools as [McpTool, ...McpTool[]];
  const controller = new AbortController();
  const pending = save.call({ prompt: "Daily check" }, { signal: controller.signal });
  const [request] = events;
  assert.equal(request.name, "schedule_task");
  assert.equal(request.threadID, threadID);
  turn = threadID;
  automation.respond({ ...request, resultJSON: '{"accepted":true}' });
  controller.abort();
  assert.equal((await pending).isError, true);
  assert.equal(events[1].type, "automationToolCancelled");
  assert.equal((await save.call({}, { signal: controller.signal })).isError, true);

  const live = save.call({ prompt: "Daily check" }, { signal: new AbortController().signal });
  automation.respond({ ...events[2], resultJSON: '{"accepted":true}' });
  assert.deepEqual(JSON.parse(((await live).content[0] as { text: string }).text), { accepted: true });
});

test("project discovery is read-only and scheduling tools explain how to target a project", () => {
  const automation = createAutomationTools({ enabled: true, threadID, currentTurn: () => turnID, emit: () => {},
    redact: (s) => s });
  const list = automation.tools.find((tool) => tool.name === "list_scheduled_task_projects")!;
  assert.equal(list.annotations?.readOnlyHint, true);
  assert.equal(list.annotations?.destructiveHint, false);
  for (const tool of automation.tools.filter((tool) => tool !== list)) {
    const properties = tool.inputSchema.properties as Record<string, { description: string }>;
    assert.match(properties.projectId.description, /list_scheduled_task_projects/);
  }
});

test("schedule_task offers T3 Code's thread binding and fresh sessions", () => {
  const automation = createAutomationTools({ enabled: true, threadID, currentTurn: () => turnID, emit: () => {},
    redact: (s) => s });
  const save = automation.tools.find((tool) => tool.name === "schedule_task")!;
  const { properties, additionalProperties } = save.inputSchema as { properties: Record<string, unknown>; additionalProperties: unknown };
  assert.equal(additionalProperties, false);
  assert.deepEqual(properties.bindToCurrentThread, { type: "boolean",
    description: "Post here, else new thread per run. Unset: true in own project, else false; updates keep it." });
  assert.deepEqual(properties.freshSession, { type: "boolean",
    description: "Runs share one thread but each starts a fresh session. Unbound: the first run makes the thread." });
  assert.match(save.description, /always starts a new thread for each item/);
  for (const name of ["list_scheduled_tasks", "delete_scheduled_task"]) {
    const tool = automation.tools.find((candidate) => candidate.name === name)!;
    assert.equal((tool.inputSchema.properties as Record<string, unknown>).bindToCurrentThread, undefined);
  }
});
