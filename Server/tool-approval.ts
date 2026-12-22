import { randomUUID } from "node:crypto";

export const toolPermissions = ["supervised", "autoAcceptEdits", "auto", "fullAccess"];

interface Approval {
  threadID: string;
  turnID: string;
  requestID: string;
  tool: string;
}

// Only the extension knows which registration owns a tool. It sends just
// calls requiring a decision. A response belongs to exactly one live turn.
export function createToolApprovals(
  threadID: string, currentTurn: () => string | undefined, show: (request: Approval, args: unknown) => void
) {
  const pending = new Map<string, { request: Approval; resolve: (approved: boolean) => void }>();
  return {
    async ask(tool: string, args: unknown) {
      const turnID = currentTurn();
      if (!turnID) return false;
      const request = { threadID, turnID, requestID: randomUUID(), tool };
      const approved = await new Promise<boolean>(resolve => {
        pending.set(request.requestID, { request, resolve });
        show(request, args);
      });
      return approved && currentTurn() === turnID;
    },
    respond({ threadID: thread, turnID, requestID, decision }: Omit<Approval, "tool"> & { decision: string }) {
      const item = pending.get(requestID);
      if (item && thread === threadID && turnID === item.request.turnID && currentTurn() === turnID &&
          (decision === "approve" || decision === "decline")) {
        pending.delete(requestID);
        item.resolve(decision === "approve");
      }
    },
    cancel() {
      for (const item of pending.values()) item.resolve(false);
      pending.clear();
    },
  };
}
