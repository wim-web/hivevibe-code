import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { connectMcpTools } from "./mcp-bridge.ts";
import { createAutomationTools } from "./automation-tools.ts";
import type { AutomationToolsOptions } from "./automation-tools.ts";
import { visualizationInstructions } from "./chat-instructions.ts";
import { createDelegationTools } from "./delegation-tools.ts";
import type { DelegationToolsOptions } from "./delegation-tools.ts";
import { createPullRequestTools } from "./pull-request-tools.ts";
import type { PullRequestToolsOptions } from "./pull-request-tools.ts";
import { createSecretRequests } from "./secret-requests.ts";
import type { SecretRequestsOptions } from "./secret-requests.ts";
import { startThreadMcpServers } from "./thread-mcp-servers.ts";
import { createThreadReader } from "./thread-reader.ts";
import type { ThreadReaderOptions } from "./thread-reader.ts";
import { createVisualizeTools } from "./visualize-tools.ts";
import type { VisualizeToolsOptions } from "./visualize-tools.ts";

async function catalog(t: TestContext, options: { enabled: boolean; context?: { url: string } }) {
  const servers = await startThreadMcpServers({
    threadReader: createThreadReader({} as ThreadReaderOptions),
    secrets: createSecretRequests({} as SecretRequestsOptions),
    pullRequests: createPullRequestTools(options as PullRequestToolsOptions),
    delegation: createDelegationTools(options as DelegationToolsOptions),
    automations: createAutomationTools(options as AutomationToolsOptions),
    visualize: createVisualizeTools({} as VisualizeToolsOptions),
  });
  t.after(() => servers.forEach((server) => server.close()));
  const groups = new Map<string, Awaited<ReturnType<typeof connectMcpTools>>>();
  for (const { config } of servers) {
    const client = await connectMcpTools({ server: config.name, config });
    t.after(() => client.close());
    assert.ok(client.instructions, config.name);
    groups.set(config.name, client);
  }
  return groups;
}

test("a thread advertises its tools once under purpose-specific MCP names with discovery instructions", async (t) => {
  const groups = await catalog(t, { enabled: true });
  const expected: Record<string, [number, string]> = {
    hvc_threads: [1, "read_thread"],
    hvc_secrets: [1, "request_secret"],
    hvc_pull_requests: [16, "pull_request_review"],
    hvc_issues: [8, "read_issue"],
    hvc_ci: [2, "ci_logs"],
    hvc_delegation: [4, "delegate_task"],
    hvc_automations: [4, "schedule_task"],
    hvc_visualize: [2, "show_widget"],
  };
  assert.deepEqual([...groups.keys()].sort(), Object.keys(expected).sort());
  const seen = new Set();
  for (const [name, { tools }] of groups) {
    const [count, example] = expected[name];
    assert.equal(tools.length, count, name);
    assert.ok(tools.some((tool) => tool.name === `mcp__${name}__${example}`));
    for (const tool of tools) {
      const bareName = tool.name.split("__").at(-1);
      assert.ok(!seen.has(bareName), bareName);
      seen.add(bareName);
    }
  }
  assert.equal(groups.get("hvc_visualize")!.instructions, visualizationInstructions);
});

test("disabled groups disappear while an event-only automation still describes its one tool", async (t) => {
  const base = ["hvc_secrets", "hvc_threads", "hvc_visualize"];
  const disabled = await catalog(t, { enabled: false });
  assert.deepEqual([...disabled.keys()].sort(), base);
  const onEvent = await catalog(t, { enabled: false, context: { url: "https://example.com" } });
  assert.deepEqual([...onEvent.keys()].sort(), ["hvc_automations", ...base]);
  const automation = onEvent.get("hvc_automations")!;
  assert.deepEqual(automation.tools.map((tool) => tool.name), ["mcp__hvc_automations__read_automation_event"]);
  assert.match(automation.instructions!, /event that triggered/);
  assert.doesNotMatch(automation.instructions!, /schedule/i);
});
