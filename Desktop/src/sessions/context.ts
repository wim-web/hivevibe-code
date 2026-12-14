import { fromUnixMillis } from "../workspace/time";
import type { SessionEvent } from "./protocol";

export type ContextUsage = NonNullable<Extract<SessionEvent, { type: "contextUsage" }>["usage"]>;
export type IdleCompactionMode = "onReturn" | "beforeCacheExpires" | "off";

export interface ThreadContextRecord {
  provider: string;
  reading?: { usage: ContextUsage; at: number };
  compaction?: { afterTokens?: number; at: number };
}

export interface IdleCompactionState {
  archived?: boolean;
  settled?: boolean;
  snoozed?: boolean;
  child?: boolean;
  busy?: boolean;
  waitingOnUser?: boolean;
  pendingMergeBack?: boolean;
  backgroundWork?: boolean;
  onClaude: boolean;
}

const minimumTokens = 200_000;
const cacheLeadSeconds = 120;
const unknownCacheSeconds = 70 * 60;
const isClaude = (provider: string) => provider === "claude" || provider.startsWith("claude:");

export const compactionCommand = "/compact";

export function isCompactionCommand(text: string, attachments = 0): boolean {
  return attachments === 0 && text.trim().toLowerCase() === compactionCommand;
}

export function startsWithCompaction(text: string): boolean {
  return /^\/compact(?:\s|$)/i.test(text);
}

// Record dates use the same epoch as context-usage.json.
function nextTime(record: ThreadContextRecord, at: number): number {
  return Math.max(at, Math.max(record.reading?.at ?? -Infinity, record.compaction?.at ?? -Infinity) + 0.001);
}

export function recordContextUsage(
  previous: ThreadContextRecord | undefined, provider: string, usage: ContextUsage | null | undefined, at: number,
): ThreadContextRecord | undefined {
  if (!usage) return;
  const record = previous?.provider === provider ? previous : { provider };
  return { ...record, reading: { usage, at: nextTime(record, at) } };
}

export function recordContextCompaction(
  previous: ThreadContextRecord | undefined, provider: string, afterTokens: number | undefined, at: number,
): ThreadContextRecord {
  const record = previous?.provider === provider ? previous : { provider };
  return { ...record, compaction: { afterTokens, at: nextTime(record, at) } };
}

function latestCompaction(record: ThreadContextRecord) {
  const compaction = record.compaction;
  if (compaction && compaction.at > (record.reading?.at ?? -Infinity)) return compaction;
}

export function reportedContextUsage(record: ThreadContextRecord | undefined): ContextUsage | undefined {
  if (!record) return;
  const usage = record.reading?.usage;
  const compaction = latestCompaction(record);
  if (compaction) {
    if (compaction.afterTokens !== undefined && compaction.afterTokens >= 0) {
      return { usedTokens: compaction.afterTokens, maxTokens: usage?.maxTokens };
    }
    return;
  }
  if (usage) return {
    usedTokens: Math.max(0, usage.usedTokens),
    maxTokens: usage.maxTokens,
    autoCompactThreshold: usage.autoCompactThreshold,
  };
}

export function returnCompactionTokens(record: ThreadContextRecord | undefined, mode: IdleCompactionMode, at: number): number | undefined {
  if (mode === "off" || !record || !isClaude(record.provider)) return;
  const usedTokens = reportedContextUsage(record)?.usedTokens;
  const updated = latestCompaction(record)?.at ?? record.reading?.at;
  if (usedTokens === undefined || usedTokens < minimumTokens || updated === undefined) return;
  const ttl = record.reading?.usage.promptCacheTtlMs;
  if (at - updated >= (ttl === undefined ? unknownCacheSeconds : ttl / 1000)) return usedTokens;
}

export function cacheCompactionWindow(
  record: ThreadContextRecord | undefined, state: IdleCompactionState, at: number,
): { start: number; end: number } | undefined {
  if (!state.onClaude || state.archived || state.settled || state.snoozed || state.child || state.busy ||
      state.waitingOnUser || state.pendingMergeBack || state.backgroundWork) return;
  if (!record || !isClaude(record.provider) || latestCompaction(record)) return;
  const usage = record.reading?.usage;
  if (!usage || usage.usedTokens < minimumTokens || usage.promptCacheExpiresAt === undefined) return;
  const end = fromUnixMillis(usage.promptCacheExpiresAt);
  if (at < end) return { start: end - cacheLeadSeconds, end };
}
