import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createDelegationTools } from "./delegation-tools.ts";
import type { WorkerEvent } from "./worker-output.ts";

interface DelegationEvent extends WorkerEvent {
  name: string;
  argumentsJSON: string;
  requestID: string;
}

test("delegation requires a live turn and matches its tool response", async () => {
  const threadID = randomUUID();
  let turnID: string | undefined;
  const events: DelegationEvent[] = [];
  const bridge = createDelegationTools({
    enabled: true, threadID, currentTurn: () => turnID, emit: (event) => events.push(event as DelegationEvent), redact: (text) => text,
  });
  assert.deepEqual(bridge.tools.map(({ name }) => name), [
    "orchestrator_capabilities", "delegate_task", "task_status", "task_cancel",
  ]);
  const tool = bridge.tools.find(({ name }) => name === "delegate_task")!;
  const { signal } = new AbortController();
  assert.equal((await tool.call({ task: "Review changes" }, { signal })).isError, true);
  turnID = randomUUID();
  const result = tool.call({
    task: "Review changes", target: { providerInstanceId: "codex", options: { reasoningEffort: "high" } },
  }, { signal });
  const [request] = events;
  assert.equal(request.name, "delegate_task");
  assert.equal(JSON.parse(request.argumentsJSON).target.options.reasoningEffort, "high");
  bridge.respond({ ...request, threadID: randomUUID(), error: "wrong thread" });
  bridge.respond({ ...request, turnID: randomUUID(), error: "wrong turn" });
  bridge.respond({ ...request, resultJSON: '{"taskId":"child","status":"starting"}' });
  assert.deepEqual(JSON.parse(((await result).content[0] as { text: string }).text), { taskId: "child", status: "starting" });
});

test("aborting a waiting call stops the call and leaves task cancellation to the app", async () => {
  const events: DelegationEvent[] = [];
  const turnID = randomUUID();
  const bridge = createDelegationTools({
    enabled: true, threadID: randomUUID(), currentTurn: () => turnID,
    emit: (event) => events.push(event as DelegationEvent), redact: (text) => text,
  });
  const controller = new AbortController();
  const tool = bridge.tools.find(({ name }) => name === "delegate_task")!;
  const pending = tool.call({ task: "Review", mode: "wait" }, { signal: controller.signal });
  controller.abort();
  assert.equal((await pending).isError, true);
  assert.deepEqual(events.map(({ type }) => type), ["delegationTool", "delegationToolCancelled"]);
  assert.equal(events[1].requestID, events[0].requestID);
});
