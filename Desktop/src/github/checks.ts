import type { GithubCheck, GithubDetail, GithubLinkSnapshot, GithubMergeBlock } from "./contract";

export function isRunning(check: GithubCheck) {
  return check.status === "IN_PROGRESS";
}

export function checkSummary({ checks, checksAvailable }: Pick<GithubDetail, "checks" | "checksAvailable">) {
  const failed = checks.filter(check => check.phase === "failed" || check.phase === "actionRequired").length;
  const running = checks.filter(isRunning).length;
  const passing = checks.filter(check => check.phase === "passed").length;
  const state = !checksAvailable ? "unknown" : !checks.length ? "none"
    : failed ? "failed" : running ? "running" : checks.some(check => check.phase === "pending") ? "pending"
    : passing === checks.length ? "passed" : "unknown";
  return { state, failed, running, passing } as const;
}

export function githubTime(value?: string | null): number | undefined {
  if (!value) return;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? (parsed - Date.UTC(2001, 0, 1)) / 1000 : undefined;
}

export function pullRequestSnapshot(detail: GithubDetail, time: number): GithubLinkSnapshot {
  const head = /^[a-f0-9]{40}$/.test(detail.headSha ?? "") ? detail.headSha : undefined;
  const state = detail.state === "open" && detail.draft ? "draft" : detail.state;
  const summary = checkSummary(detail);
  const checks = head ? summary.state : "unknown";
  return {
    title: detail.title, state, head, headBranch: detail.headBranch, baseBranch: detail.baseBranch,
    stats: { files: detail.changedFiles, additions: detail.additions, deletions: detail.deletions,
      passing: summary.passing, total: detail.checks.length },
    // Keep the stored watch baseline compatible. Running jobs are still unfinished.
    checks: checks === "running" ? "pending" : checks,
    ...(checks === "running" && { running: true }),
    terminalAt: githubTime(state === "merged" ? detail.mergedAt : state === "closed" ? detail.closedAt : undefined), readAt: time,
  };
}

export function mergeBlockLabel(block: GithubMergeBlock, t: (english: string, japanese: string) => string) {
  switch (block) {
    case "permission": return t("No permission to merge", "マージする権限がありません");
    case "queued": return t("Waiting in the merge queue", "マージキューで待機中です");
    case "autoMerge": return t("Waiting to auto-merge", "自動マージを待っています");
    case "conflict": return t("Resolve conflicts to merge", "コンフリクトの解消が必要です");
    case "checking": return t("GitHub is checking mergeability", "マージできるか GitHub が確認中です");
    case "behind": return t("Update the branch to merge", "ブランチの更新が必要です");
    case "changesRequested": return t("Changes requested", "変更を求めるレビューがあります");
    case "review": return t("Approval required", "レビューの承認が必要です");
    case "checks": return t("Checks must pass to merge", "チェックが通るまでマージできません");
    case "rules": return t("Blocked by branch rules", "ブランチのルールでマージできません");
  }
}
