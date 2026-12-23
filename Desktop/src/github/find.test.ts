import { expect, test, vi } from "vitest";
import { githubRef, type GithubInvoke, type GithubKind, type GithubListItem, type GithubResponse } from "./contract";
import { findGithubItems } from "./find";

const scope = { threadId: "thread" };
const item = (kind: GithubKind, number: number, updatedAt: string, draft = false): GithubListItem => ({
  ref: githubRef(kind, "acme/app", number), title: `Item ${number}`, state: "open", draft, labels: [], assignees: [], updatedAt,
});
// As the window receives them: `gh pr view` and `gh api graphql` word a missing number differently.
const missing = {
  pullRequest: "Error invoking remote method 'hvc:github': Error: GraphQL: Could not resolve to a PullRequest with the number of 30. (repository.pullRequest)",
  issue: "Error invoking remote method 'hvc:github': Error: gh: Could not resolve to an Issue with the number of 30.",
};

function answering(answers: Record<GithubKind, GithubListItem[] | Error>) {
  return vi.fn<GithubInvoke>(async (request) => {
    if (request.op !== "list" && request.op !== "detail") throw new Error("Unexpected " + request.op);
    const answer = answers[request.kind];
    if (answer instanceof Error) throw answer;
    return (request.op === "list" ? { type: "list", repository: "acme/app", items: answer } : { type: "detail", detail: answer[0] }) as GithubResponse;
  });
}

test("lists pull requests and issues together, the latest updated first", async () => {
  const invoke = answering({
    pullRequest: [item("pullRequest", 9, "2026-12-20T00:00:00Z", true), item("pullRequest", 4, "2026-12-01T00:00:00Z")],
    issue: [item("issue", 7, "2026-12-10T00:00:00Z")],
  });
  expect((await findGithubItems(invoke, scope, "")).map(({ kind, number, url, isDraft }) => [kind, number, url, isDraft])).toEqual([
    ["pullRequest", 9, "https://github.com/acme/app/pull/9", true],
    ["issue", 7, "https://github.com/acme/app/issues/7", false],
    ["pullRequest", 4, "https://github.com/acme/app/pull/4", false],
  ]);
  expect(invoke.mock.calls.map(([request]) => request)).toEqual(["pullRequest", "issue"].map((kind) =>
    expect.objectContaining({ op: "list", kind, state: "open", order: "updated" })));
  await findGithubItems(invoke, scope, "plan");
  expect(invoke).toHaveBeenLastCalledWith(expect.objectContaining({ op: "list", kind: "issue", state: "all", query: "plan" }));
});

test("finds a number whichever kind it is, and nothing when it is neither", async () => {
  const issue = answering({ pullRequest: new Error(missing.pullRequest), issue: [item("issue", 30, "2026-12-10T00:00:00Z")] });
  expect(await findGithubItems(issue, scope, "30")).toMatchObject([{ kind: "issue", number: 30 }]);
  expect(issue.mock.calls.map(([request]) => request)).toEqual(["pullRequest", "issue"].map((kind) => ({ op: "detail", scope, target: 30, kind })));
  const pull = answering({ pullRequest: [item("pullRequest", 30, "2026-12-10T00:00:00Z")], issue: new Error(missing.issue) });
  expect(await findGithubItems(pull, scope, "30")).toMatchObject([{ kind: "pullRequest", number: 30 }]);
  expect(await findGithubItems(answering({ pullRequest: new Error(missing.pullRequest), issue: new Error(missing.issue) }), scope, "30")).toEqual([]);
  expect(await findGithubItems(issue, scope, "99999999999")).toEqual([]);
  expect(issue).toHaveBeenCalledTimes(2);
});

test("reports a failed lookup only when nothing was found", async () => {
  const offline = new Error("offline");
  expect(await findGithubItems(answering({ pullRequest: offline, issue: [item("issue", 7, "2026-12-10T00:00:00Z")] }), scope, "")).toHaveLength(1);
  await expect(findGithubItems(answering({ pullRequest: offline, issue: [] }), scope, "")).rejects.toThrow("offline");
  await expect(findGithubItems(answering({ pullRequest: new Error(missing.pullRequest), issue: offline }), scope, "30")).rejects.toThrow("offline");
  const repository = new Error("gh: Could not resolve to a Repository with the name 'acme/app'.");
  await expect(findGithubItems(answering({ pullRequest: repository, issue: repository }), scope, "30")).rejects.toThrow("Repository");
});
