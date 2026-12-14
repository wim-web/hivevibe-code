// Asking the GitHub service, from the window or from the main process.
import { t } from "../i18n";
import type { GithubInvoke, GithubRequest, GithubResponse, GithubScope, GithubState } from "./contract";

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

export async function findGithubPullRequests(invoke: GithubInvoke, scope: GithubScope, query: string) {
  const text = query.trim();
  if (/^#?[1-9][0-9]*$/.test(text)) {
    const number = Number(text.replace(/^#/, ""));
    if (!Number.isSafeInteger(number) || number > 2_147_483_647) return [];
    const result = await githubResult(invoke, { op: "detail", scope, target: number, kind: "pullRequest" }, "detail");
    const { detail } = result;
    return [{ number: detail.ref.number, title: detail.title, url: detail.ref.url, state: stateName(detail.state), isDraft: detail.draft }];
  }
  const result = await githubResult(invoke, { op: "list", scope, state: text ? "all" : "open", kind: "pullRequest", order: "updated", query: text.slice(0, 200), limit: 14 }, "list");
  return result.items.map((item) => ({
    number: item.ref.number, title: item.title, url: item.ref.url, state: stateName(item.state), isDraft: item.draft,
  }));
}
