import { vi } from "vitest";
import type { Outcome, RemoteGithub, RemoteQuestion, RemoteQuestionReply, ThreadState } from "../src/shared/protocol";
import { NewThreadView } from "../src/ui/NewThread";
import { RowMenu } from "../src/ui/RowMenu";
import { ThreadScreenView } from "../src/ui/ThreadScreen";

// Exercise the paired page in the desktop jsdom suite, with no live device or GitHub account.
const { navigate, github, fork, forkWorkspace, answerQuestion, send, interruptQueued, start, changeQueuedMessage } = vi.hoisted(() => ({
  navigate: vi.fn(),
  send: vi.fn(), interruptQueued: vi.fn(), start: vi.fn(), changeQueuedMessage: vi.fn(),
  github: vi.fn<(input: { data: { threadID: string; request: RemoteGithub; key: string } }) => Promise<Outcome>>(),
  fork: vi.fn<() => Promise<Outcome>>(),
  forkWorkspace: vi.fn<() => Promise<Outcome>>(async () => ({ ok: false, error: "offline" })),
  answerQuestion: vi.fn<(input: { data: RemoteQuestionReply }) => Promise<Outcome>>(),
}));
export { navigate, github, fork, forkWorkspace, answerQuestion, send, interruptQueued, start, changeQueuedMessage };
vi.mock("@tanstack/react-router", () => ({
  Link: () => null, useRouter: () => ({ navigate }), ClientOnly: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (call: unknown) => call }));
vi.mock("../src/api", () => ({
  threadGithub: github, forkThread: fork, forkWorkspace, discardUpload: vi.fn(), sendMessage: send, interruptQueued, stopTurn: vi.fn(), changeQueuedMessage,
  threadModel: vi.fn(), threadPermission: vi.fn(), threadSuggestions: vi.fn(), answerApproval: vi.fn(), answerQuestion,
}));

export function ThreadActions({ question, state }: { question?: RemoteQuestion; state?: Partial<ThreadState> }) {
  return <ThreadScreenView threadID="SOURCE" list={null} online thread={{
    id: "SOURCE", loaded: true, messages: [{ role: "assistant", id: "cut", text: "Done", canFork: true }], partial: "",
    state: { title: "Search", phase: "ready", github: [], ...state,
      question: question && { questions: question.questions.map(q => q.prompt), form: question } },
  }} />;
}

const list = { projects: [{ id: "project", title: "Code", monogram: "C", threads: [
  { id: "SOURCE", title: "Search" }, { id: "TARGET", title: "Settings" }, { id: "READ", title: "Locked", readOnly: true },
] }], settled: [], snoozed: [] };

export function QuoteMenu({ shelf = false }: { shelf?: boolean }) {
  const row = list.projects[0]!.threads[0]!;
  return <RowMenu list={list} row={shelf ? { ...row, projectID: "project" } : row} kind={shelf ? "settled" : "folder"}
    actions={{ run: vi.fn(), snoozes: vi.fn(), snooze: vi.fn(), arrange: vi.fn() }} close={vi.fn()} t={plain => plain} />;
}

export function QuoteScreen({ id }: { id: string }) {
  if (id.startsWith("new-")) return <NewThreadView list={list} online draft={id} start={start} project="project" />;
  return <ThreadScreenView key={id} threadID={id} list={list} online thread={{
    id, loaded: true, partial: "", state: { title: "Search", projectID: "project", phase: "ready" },
    messages: [
      { role: "user", id: "u", text: "Find it" },
      { role: "assistant", id: "p", text: "Working", progress: true },
      { role: "assistant", id: "a", text: "Done", canFork: true },
    ],
  }} />;
}
