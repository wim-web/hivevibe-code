// Asking the GitHub service, from the window or from the main process.
import { t } from "../i18n";
import type { GithubInvoke, GithubKind, GithubListItem, GithubRequest, GithubResponse, GithubScope, GithubState } from "./contract";

export async function githubResult<T extends GithubResponse["type"]>(
  invoke: GithubInvoke, request: GithubRequest, type: T,
): Promise<Extract<GithubResponse, { type: T }>> {
  const result = await invoke(request);
  if (result.type !== type) throw new Error(t("GitHub returned an unexpected response.", "GitHub の応答が予期した形式ではありません。"));
  return result as Extract<GithubResponse, { type: T }>;
}

export function stateName(state: GithubState | "all" | "draft", draft?: boolean) {
  if (draft && state === "open") return t("Draft", "下書き");
  switch (state) {
    case "open": return t("Open", "オープン");
    case "closed": return t("Closed", "クローズ済み");
    case "merged": return t("Merged", "マージ済み");
    case "draft": return t("Draft", "下書き");
    case "all": return t("All", "すべて");
  }
}

const missingNumber = /Could not resolve to an? (?:PullRequest|Issue) with the number of \d/;

/**
 * The pull requests and issues `#` offers, the latest updated first. GitHub numbers both in one sequence, so a number
 * is looked up as each kind and at most one of them exists. A kind that failed is reported only when nothing was found.
 */
export async function findGithubItems(invoke: GithubInvoke, scope: GithubScope, query: string) {
  const text = query.trim();
  const target = /^#?[1-9][0-9]*$/.test(text) ? Number(text.replace(/^#/, "")) : undefined;
  if (target !== undefined && target > 2_147_483_647) return [];
  const find = async (kind: GithubKind): Promise<GithubListItem[]> => target === undefined
    ? (await githubResult(invoke, { op: "list", scope, state: text ? "all" : "open", kind, order: "updated", query: text.slice(0, 200), limit: 14 }, "list")).items
    : [(await githubResult(invoke, { op: "detail", scope, target, kind }, "detail")).detail];
  const results = await Promise.allSettled([find("pullRequest"), find("issue")]);
  const items = results.flatMap((result) => result.status === "fulfilled" ? result.value : []);
  if (!items.length) {
    for (const result of results) {
      if (result.status === "rejected" && !missingNumber.test(String(result.reason))) throw result.reason;
    }
  }
  return items.sort((left, right) => (right.updatedAt ?? "").localeCompare(left.updatedAt ?? "")).map((item) => ({
    kind: item.ref.kind, number: item.ref.number, title: item.title, url: item.ref.url, state: stateName(item.state), isDraft: item.draft,
  }));
}
