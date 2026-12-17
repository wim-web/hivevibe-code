import { vi } from "vitest";
import type { Outcome, RemoteGithub } from "../src/shared/protocol";
import { ThreadScreenView } from "../src/ui/ThreadScreen";

// Exercise the paired page in the desktop jsdom suite, with no live device or GitHub account.
const { navigate, github, fork } = vi.hoisted(() => ({
  navigate: vi.fn(),
  github: vi.fn<(input: { data: { threadID: string; request: RemoteGithub; key: string } }) => Promise<Outcome>>(),
  fork: vi.fn<() => Promise<Outcome>>(),
}));
export { navigate, github, fork };
vi.mock("@tanstack/react-router", () => ({
  Link: () => null, useRouter: () => ({ navigate }), ClientOnly: () => null,
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (call: unknown) => call }));
vi.mock("../src/api", () => ({
  threadGithub: github, forkThread: fork, discardUpload: vi.fn(), sendMessage: vi.fn(), stopTurn: vi.fn(),
  threadModel: vi.fn(), threadPermission: vi.fn(), threadSuggestions: vi.fn(), answerApproval: vi.fn(),
}));

export function ThreadActions() {
  return <ThreadScreenView threadID="SOURCE" list={null} online thread={{
    id: "SOURCE", loaded: true, messages: [{ role: "assistant", id: "cut", text: "Done", canFork: true }], partial: "",
    state: { title: "Search", phase: "ready", github: [] },
  }} />;
}
