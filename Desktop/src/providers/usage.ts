import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import type { Workspace } from "../domain";
import { type UsageRecord } from "./contract";
import { parseJSON } from "./sidecar";

const usage = z.object({
  totalTokens: z.number().nonnegative().optional(),
  input: z.number().nonnegative().optional(),
  output: z.number().nonnegative().optional(),
  cacheRead: z.number().nonnegative().optional(),
  cacheWrite: z.number().nonnegative().optional(),
  cost: z.object({total: z.number().nonnegative(), totalFromProvider: z.boolean().optional()}).optional(),
});
const message = z.object({
  type: z.literal("message"), id: z.string(), timestamp: z.string(),
  message: z.object({
    role: z.literal("assistant"), timestamp: z.number().optional(),
    provider: z.string().optional(), model: z.string().optional(), usage: usage.optional(),
  }),
});

const header = z.object({type: z.literal("session"), id: z.string(), version: z.number().min(2)});

export async function savedUsage(root: string, workspace: Workspace, since: number, projectID?: string): Promise<UsageRecord[]> {
  const entries = new Map<string, UsageRecord>();
  const sessions = join(root, "sessions");
  if (!(await lstat(sessions).catch(() => undefined))?.isDirectory()) return [];
  for (const project of workspace.projects) {
    if (projectID && project.id !== projectID || !/^[\da-z-]+$/i.test(project.id)) continue;
    const projectPath = join(sessions, project.id.toUpperCase());
    if (!(await lstat(projectPath).catch(() => undefined))?.isDirectory()) continue;
    for (const thread of project.conversations) {
      if (!/^[\da-z-]+$/i.test(thread.id)) continue;
      const directory = join(projectPath, thread.id.toUpperCase());
      if (!(await lstat(directory).catch(() => undefined))?.isDirectory()) continue;
      try {
        const files = await readdir(directory);
        const histories = files.filter((name) => name.endsWith(".jsonl"));
        const history = histories[0];
        if (histories.length !== 1 || !history) continue;
        const file = await open(join(directory, history), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const info = await file.stat();
          if (!info.isFile() || info.nlink !== 1) continue;
          const input = createInterface({input: file.createReadStream({autoClose: false}), crlfDelay: Infinity});
          let first = true;
          for await (const line of input) {
            if (!line) continue;
            const raw = parseJSON(line);
            if (first) {
              first = false;
              const start = header.safeParse(raw).data;
              if (start?.id.toUpperCase() !== thread.id.toUpperCase()) break;
              continue;
            }
            const result = message.safeParse(raw).data;
            if (!result) continue;
            const reply = result.message;
            const timestamp = reply.timestamp ?? Date.parse(result.timestamp);
            if (!Number.isFinite(timestamp) || timestamp < since || timestamp > Date.now()) continue;
            const fields = reply.usage;
            const parts = [fields?.input, fields?.output, fields?.cacheRead, fields?.cacheWrite];
            const priced = fields?.cost?.totalFromProvider === true || Boolean(fields?.cost?.total);
            const hasTokens = Boolean(fields?.totalTokens || parts.some((part) => part && part > 0));
            const total = hasTokens ? fields?.totalTokens ||
              (parts.every((part) => part != null) ? parts.reduce<number>((sum, value) => sum + value!, 0) : undefined) : undefined;
            const key = JSON.stringify([result.id, result.timestamp, reply.provider, reply.model]);
            if (!entries.has(key)) entries.set(key, {
              provider: reply.provider, model: reply.model ?? "", projectID: project.id,
              timestamp, tokens: total,
              input: hasTokens ? fields?.input : undefined, output: hasTokens ? fields?.output : undefined,
              cacheRead: hasTokens ? fields?.cacheRead : undefined, cacheWrite: hasTokens ? fields?.cacheWrite : undefined,
              cost: priced ? fields?.cost?.total : undefined, costFromProvider: priced ? fields?.cost?.totalFromProvider : undefined,
            });
          }
          input.close();
        } finally { await file.close(); }
      } catch {}
    }
  }
  return [...entries.values()];
}
