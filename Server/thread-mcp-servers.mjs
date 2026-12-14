import { visualizationInstructions } from "./chat-instructions.mjs";
import { startMcpServer } from "./mcp-server.mjs";
import { visualizeServerName } from "./visualize-tools.mjs";

export async function startThreadMcpServers({ threadReader, secrets, pullRequests, delegation, automations, visualize }) {
  const groups = [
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
  const servers = [];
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
