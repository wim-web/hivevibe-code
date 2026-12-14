import { visualizationInstructions } from "./chat-instructions.ts";
import { startMcpServer } from "./mcp-server.ts";
import type { McpTool, RunningMcpServer } from "./mcp-server.ts";
import type { createAutomationTools } from "./automation-tools.ts";
import type { createDelegationTools } from "./delegation-tools.ts";
import type { createPullRequestTools } from "./pull-request-tools.ts";
import type { createSecretRequests } from "./secret-requests.ts";
import type { createThreadReader } from "./thread-reader.ts";
import type { createVisualizeTools } from "./visualize-tools.ts";
import { visualizeServerName } from "./visualize-tools.ts";

export interface ThreadMcpServersOptions {
  threadReader: ReturnType<typeof createThreadReader>;
  secrets: ReturnType<typeof createSecretRequests>;
  pullRequests: ReturnType<typeof createPullRequestTools>;
  delegation: ReturnType<typeof createDelegationTools>;
  automations: ReturnType<typeof createAutomationTools>;
  visualize: ReturnType<typeof createVisualizeTools>;
}

export async function startThreadMcpServers(
  { threadReader, secrets, pullRequests, delegation, automations, visualize }: ThreadMcpServersOptions
) {
  const groups: [name: string, tools: McpTool[], instructions: string][] = [
    ["hvc_threads", [threadReader.tool],
      "Read the conversation of a HiveVibe Code thread attached by the user."],
    ["hvc_secrets", [secrets.tool],
      "Ask the user for a password, token or other secret through a private input card."],
    ["hvc_pull_requests", pullRequests.pullRequestTools,
      "Create, read, review, update, merge or watch GitHub pull requests. Manage thread links and PR review guides."],
    ["hvc_issues", pullRequests.issueTools,
      "Find, read, create, comment on or change the state of GitHub issues. Manage their links to HiveVibe Code threads."],
    ["hvc_ci", pullRequests.ciTools,
      "Read GitHub Actions check logs and rerun failed jobs or a named check on a pull request."],
    ["hvc_delegation", delegation.tools,
      "Delegate work to a child agent now. Discover providers, models and machines, check progress or cancel the task."],
    ["hvc_automations", automations.tools, automations.instructions],
    [visualizeServerName, visualize.tools, visualizationInstructions],
  ];
  const servers: RunningMcpServer[] = [];
  try {
    for (const [name, tools, instructions] of groups) {
      if (tools.length) servers.push(await startMcpServer({ name, tools, instructions }));
    }
    return servers;
  } catch (error) {
    for (const server of servers) server.close();
    throw error;
  }
}
