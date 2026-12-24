import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { SessionManager } from "../pi-session.ts";

// Simulate another process appending a Pi JSONL record on the selected branch.
export function fixtureHistory(session: SessionManager) {
  function append(entry: object) {
    const id = randomUUID().slice(0, 8);
    const row = { ...entry, id, parentId: session.getLeafId(), timestamp: new Date().toISOString() };
    appendFileSync(session.getSessionFile()!, JSON.stringify(row) + "\n");
    session.reload();
    return id;
  }
  return Object.assign(session, {
    appendMessage: (message: Record<string, unknown>) => append({ type: "message", message }),
    appendSessionInfo: (name: string) => append({ type: "session_info", name }),
  });
}

export function createHistory(cwd: string, directory: string, options: { id: string }) {
  return fixtureHistory(SessionManager.create(cwd, directory, options));
}
