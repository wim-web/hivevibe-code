import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import type { AgentRuntime } from "../agent-adapter.ts";

/** Every public field the adapter reports must reach the app through the status worker. */
export function assertPublishedStatus(
  provider: string,
  { env, ...runtime }: AgentRuntime,
  reading: { email?: unknown; models: { isLegacy?: unknown }[] },
) {
  const output = execFileSync(process.execPath, [join(import.meta.dirname, "../agent-status.ts")], {
    env,
    encoding: "utf8",
    input: JSON.stringify({ type: "status", agents: [{ provider, ...runtime }] }) + "\n",
  });
  const events = output.trim().split("\n").map((line) => JSON.parse(line));
  // Claude's account email and the catalog's legacy markers are private to the adapter.
  const { email, models, ...fields } = reading;
  assert.deepEqual(events, [
    { type: "agentStatus", provider, ...fields, models: models.map(({ isLegacy, ...model }) => model) },
    { type: "done" },
  ]);
}
