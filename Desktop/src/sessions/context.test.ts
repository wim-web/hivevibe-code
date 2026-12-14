import { expect, test } from "vitest";
import {
  cacheCompactionWindow, isCompactionCommand, recordContextCompaction, recordContextUsage,
  reportedContextUsage, returnCompactionTokens, startsWithCompaction,
} from "./context";

const epoch = Date.UTC(2001, 0, 1);
const usage = {
  usedTokens: 220_000, maxTokens: 1_000_000, autoCompactThreshold: 900_000,
  promptCacheTtlMs: 600_000, promptCacheExpiresAt: epoch + 1_600_000,
};

test("plans Claude's idle compaction around cache expiry and app activity", () => {
  const record = recordContextUsage(undefined, "claude:account", usage, 1_000);
  expect(cacheCompactionWindow(record, { onClaude: true }, 1_479)).toEqual({ start: 1_480, end: 1_600 });
  expect(cacheCompactionWindow(record, { onClaude: true }, 1_600)).toBeUndefined();
  expect(cacheCompactionWindow(record, { onClaude: true, waitingOnUser: true }, 1_500)).toBeUndefined();
  expect(cacheCompactionWindow(record, { onClaude: false }, 1_500)).toBeUndefined();
  expect(returnCompactionTokens(record, "onReturn", 1_599)).toBeUndefined();
  expect(returnCompactionTokens(record, "onReturn", 1_600)).toBe(220_000);
  expect(returnCompactionTokens(record, "off", 10_000)).toBeUndefined();
  expect(returnCompactionTokens(recordContextUsage(undefined, "codex", usage, 1_000), "onReturn", 10_000)).toBeUndefined();
});

test("a newer compaction replaces the reading and a fresh context resets it", () => {
  const record = recordContextUsage(undefined, "claude", usage, 1_000);
  const compacted = recordContextCompaction(record, "claude", 14_000, 1_000);
  expect(reportedContextUsage(compacted)).toEqual({ usedTokens: 14_000, maxTokens: 1_000_000 });
  expect(cacheCompactionWindow(compacted, { onClaude: true }, 1_200)).toBeUndefined();
  expect(returnCompactionTokens(compacted, "onReturn", 10_000)).toBeUndefined();
  const uncounted = recordContextCompaction(compacted, "claude", undefined, 1_001);
  expect(reportedContextUsage(uncounted)).toBeUndefined();
  const next = recordContextUsage(uncounted, "claude", { usedTokens: 450_000 }, 1_100);
  expect(reportedContextUsage(next)?.usedTokens).toBe(450_000);
  expect(returnCompactionTokens(next, "onReturn", 5_300)).toBe(450_000);
  expect(recordContextUsage(next, "claude", null, 1_101)).toBeUndefined();
});

test("distinguishes a compact turn from an ordinary prompt", () => {
  expect(isCompactionCommand(" /Compact ")).toBe(true);
  expect(isCompactionCommand("/compact", 1)).toBe(false);
  expect(isCompactionCommand("/compact summarize this first")).toBe(false);
  expect(startsWithCompaction("/compact summarize this first")).toBe(true);
  expect(startsWithCompaction("/compactly")).toBe(false);
});
