import { vi } from "vitest";
import type { Outcome, RemoteGithub, RemoteQuestion, RemoteQuestionReply } from "../src/shared/protocol";
import { ThreadScreenView } from "../src/ui/ThreadScreen";

// Exercise the paired page in the desktop jsdom suite, with no live device or GitHub account.
const { navigate, github, fork, answerQuestion } = vi.hoisted(() => ({
  navigate: vi.fn(),
  github: vi.fn<(input: { data: { threadID: string; request: RemoteGithub; key: string } }) => Promise<Outcome>>(),
  fork: vi.fn<() => Promise<Outcome>>(),
  answerQuestion: vi.fn<(input: { data: RemoteQuestionReply }) => Promise<Outcome>>(),
}));
export { navigate, github, fork, answerQuestion };
vi.mock("@tanstack/react-router", () => ({
  Link: () => null, useRouter: () => ({ navigate }), ClientOnly: () => null,
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (call: unknown) => call }));
vi.mock("../src/api", () => ({
  threadGithub: github, forkThread: fork, discardUpload: vi.fn(), sendMessage: vi.fn(), stopTurn: vi.fn(),
  threadModel: vi.fn(), threadPermission: vi.fn(), threadSuggestions: vi.fn(), answerApproval: vi.fn(), answerQuestion,
}));

export function ThreadActions({ question }: { question?: RemoteQuestion }) {
  return <ThreadScreenView threadID="SOURCE" list={null} online thread={{
    id: "SOURCE", loaded: true, messages: [{ role: "assistant", id: "cut", text: "Done", canFork: true }], partial: "",
    state: { title: "Search", phase: "ready", github: [],
      question: question && { questions: question.questions.map(q => q.prompt), form: question } },
  }} />;
}
