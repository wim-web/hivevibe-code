import type { Server } from "node:http";

export function localAccount(model: string, beforeReply?: (turn: number) => void | Promise<void>): Promise<{
  server: Server;
  key: string;
  turns: { model: string; prompts: string[] }[];
  settings: { provider: "local"; model: string; contextWindow: number; endpoint: string };
}>;
