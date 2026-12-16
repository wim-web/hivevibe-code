import { vi } from "vitest";
import type { Outcome, WorkspacePicker } from "../src/shared/protocol";
import { NewThreadView } from "../src/ui/NewThread";

// Run the phone's draft screen in the Desktop jsdom tests without a server or browser navigation.
vi.mock("@tanstack/react-router", () => ({
  Link: () => null, useRouter: () => ({ navigate: vi.fn() }), ClientOnly: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: () => vi.fn() }));
vi.mock("../src/api", () => ({ discardUpload: vi.fn() }));

export function WorktreeDraft({ start }: { start: () => Promise<Outcome> }) {
  const workspace: WorkspacePicker = { choices: [{ id: "worktree", label: "New worktree" }], selected: "worktree" };
  const list = { projects: [{ id: "project", title: "Test", monogram: "T", threads: [] }], settled: [], snoozed: [] };
  return <NewThreadView list={list} online start={start} project="project" shown={{ workspace }} />;
}
