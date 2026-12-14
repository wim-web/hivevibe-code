import type { GithubCheck, GithubDetail, GithubLinkSnapshot } from "./contract";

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
  const checks = head ? checkSummary(detail).state : "unknown";
  return {
    title: detail.title, state, head, headBranch: detail.headBranch, baseBranch: detail.baseBranch,
    // Keep the stored watch baseline compatible. Running jobs are still unfinished.
    checks: checks === "running" ? "pending" : checks,
    ...(checks === "running" && { running: true }),
    terminalAt: githubTime(state === "merged" ? detail.mergedAt : state === "closed" ? detail.closedAt : undefined), readAt: time,
  };
}
