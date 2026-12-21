import type { Changes } from "./bridge";
import type { Snapshot, ThreadState } from "./domain";

export function changes(from: Snapshot, next: Snapshot): Changes {
  const result: Changes = { from: from.revision, revision: next.revision };
  for (const key of ["workspace", "draftListing", "panes", "threadLinkScope", "githubLinkRevision", "githubPullRequest", "terminalJobs", "snoozeUndoCount", "error", "deviceSettings"] as const) {
    if (next[key] !== from[key]) Object.assign(result, { [key]: next[key] });
  }
  if (from.threads !== next.threads) {
    result.threads = {};
    for (const [id, current] of Object.entries(next.threads)) {
      const previous = from.threads[id];
      if (current === previous) continue;
      if (!previous) result.threads[id] = current;
      else {
        const delta: Partial<ThreadState> = {};
        for (const key of new Set([...Object.keys(current), ...Object.keys(previous)])) {
          if (Reflect.get(previous, key) !== Reflect.get(current, key)) {
            Object.assign(delta, { [key]: Reflect.get(current, key) });
          }
        }
        result.threads[id] = delta;
      }
    }
  }
  return result;
}

/** A revision gap requests a new snapshot. Events already included in a reload are ignored. */
export function applyChanges(snapshot: Snapshot, update: Changes): Snapshot | undefined {
  if (update.revision <= snapshot.revision) return snapshot;
  const { from, threads: changed, ...values } = update;
  if (from !== snapshot.revision) return;
  const threads = changed ? { ...snapshot.threads } : snapshot.threads;
  for (const [id, delta] of Object.entries(changed ?? {})) {
    threads[id] = { phase: "idle", messages: [], ...threads[id], ...delta };
  }
  return { ...snapshot, ...values, threads };
}
