import { vi } from "vitest";
import type { Outcome, RemoteGithub, RemoteQuestion, RemoteQuestionReply } from "../src/shared/protocol";
import { NewThreadView } from "../src/ui/NewThread";
import { ThreadScreenView } from "../src/ui/ThreadScreen";

// Exercise the paired page in the desktop jsdom suite, with no live device or GitHub account.
const { navigate, github, fork, answerQuestion, send, start } = vi.hoisted(() => ({
  navigate: vi.fn(),
  send: vi.fn(), start: vi.fn(),
  github: vi.fn<(input: { data: { threadID: string; request: RemoteGithub; key: string } }) => Promise<Outcome>>(),
  fork: vi.fn<() => Promise<Outcome>>(),
  answerQuestion: vi.fn<(input: { data: RemoteQuestionReply }) => Promise<Outcome>>(),
}));
export { navigate, github, fork, answerQuestion, send, start };
vi.mock("@tanstack/react-router", () => ({
  Link: () => null, useRouter: () => ({ navigate }), ClientOnly: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (call: unknown) => call }));
vi.mock("../src/api", () => ({
  threadGithub: github, forkThread: fork, discardUpload: vi.fn(), sendMessage: send, stopTurn: vi.fn(),
  threadModel: vi.fn(), threadPermission: vi.fn(), threadSuggestions: vi.fn(), answerApproval: vi.fn(), answerQuestion,
}));

export function ThreadActions({ question }: { question?: RemoteQuestion }) {
  return <ThreadScreenView threadID="SOURCE" list={null} online thread={{
    id: "SOURCE", loaded: true, messages: [{ role: "assistant", id: "cut", text: "Done", canFork: true }], partial: "",
    state: { title: "Search", phase: "ready", github: [],
      question: question && { questions: question.questions.map(q => q.prompt), form: question } },
  }} />;
}

const list = { projects: [{ id: "project", title: "Code", monogram: "C", threads: [
  { id: "SOURCE", title: "Search" }, { id: "TARGET", title: "Settings" }, { id: "READ", title: "Locked", readOnly: true },
] }], settled: [], snoozed: [] };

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
