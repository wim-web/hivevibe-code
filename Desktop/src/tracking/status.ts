import { type Conversation, type Snapshot, type Workspace } from "../domain";
import type { GithubDetail, GithubLink, GithubLinkSnapshot } from "../github/contract";
import { needsDelivery, terminal as finishedDelegation } from "../tasks/contract";
import { githubTime } from "./watch";

type Preferences = Workspace["threadPullRequestPreferences"];
export const isTerminal = (snapshot?: GithubLinkSnapshot) => snapshot?.state === "closed" || snapshot?.state === "merged";
export const automaticSettlement = (preferences: Preferences) => preferences?.settleOnMerge !== false || preferences?.inactivityDays != null;

export function pullRequestSnapshot(detail: GithubDetail, time: number): GithubLinkSnapshot {
  const head = /^[a-f0-9]{40}$/.test(detail.headSha ?? "") ? detail.headSha : undefined;
  const state = detail.state === "open" && detail.draft ? "draft" : detail.state;
  let checks: GithubLinkSnapshot["checks"] = "unknown";
  if (head && detail.checksAvailable) {
    if (!detail.checks.length) checks = "none";
    else if (detail.checks.some(check => check.phase === "failed" || check.phase === "actionRequired")) checks = "failed";
    else if (detail.checks.some(check => check.phase === "pending")) checks = "pending";
    else if (detail.checks.every(check => ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(check.status))) checks = "passed";
  }
  return {
    title: detail.title, state, head, checks, headBranch: detail.headBranch, baseBranch: detail.baseBranch,
    terminalAt: githubTime(state === "merged" ? detail.mergedAt : state === "closed" ? detail.closedAt : undefined), readAt: time,
  };
}

export function ownsBranchPullRequest(thread: Conversation, snapshot: GithubLinkSnapshot) {
  const started = thread.sidebarAnchorAt ?? thread.lastActiveAt;
  return !isTerminal(snapshot) || started === undefined || (snapshot.terminalAt ?? -Infinity) >= started;
}

export function sameStatus(previous: GithubLinkSnapshot | undefined, next: GithubLinkSnapshot) {
  return previous?.title === next.title && previous.state === next.state && previous.head === next.head
    && previous.checks === next.checks && previous.headBranch === next.headBranch
    && previous.baseBranch === next.baseBranch && previous.terminalAt === next.terminalAt;
}

export function canSettle(thread: Conversation, app: Snapshot, time: number) {
  const active = (id: string) => {
    const state = app.threads[id];
    return state && (["starting", "running", "stopping"].includes(state.phase)
      || state.agentQuestions?.length || state.toolApprovals?.length);
  };
  if (thread.archived || thread.isDraft || thread.shelf && thread.shelf !== "active" || thread.importedPiSessionID
    || thread.providerSubagent || thread.location && "newWorktree" in thread.location || thread.worktreeLaunch || thread.composerSubmission
    || (thread.snoozedUntil ?? -Infinity) > time || thread.composerText || thread.composerAttachments?.length
    || thread.queuedMessages?.length || thread.pullRequestWatches?.length || thread.pullRequestWakes?.length
    || thread.linkedPullRequests?.some(link => link.pendingAutomaticWatch) || active(thread.id)
    || app.terminalJobs?.[thread.id] || thread.sideChats?.some(side => side.draft || side.attachments?.length || side.submissionID || active(side.id))
    || app.workspace.delegatedTasks?.some(task => task.parentThreadID === thread.id && (!finishedDelegation(task.status) || needsDelivery(task)))) {
    return false;
  }
  const stage = thread.automationRun?.stage;
  return !stage || "finished" in stage || "declined" in stage || "failed" in stage;
}

export function shouldSettle(
  thread: Conversation, preferences: Preferences, observed: ReadonlyMap<string, GithubLinkSnapshot>, time: number,
) {
  const links = thread.linkedPullRequests ?? [];
  const snapshots = links.map(link => observed.get(link.reference));
  if (snapshots.some(snapshot => !snapshot || snapshot.state === "unknown")) return false;
  const activity = Math.max(thread.lastActiveAt ?? -Infinity, thread.sidebarAnchorAt ?? -Infinity, thread.snoozedUntil ?? -Infinity);
  if (automaticSettlement(preferences) && snapshots.every(snapshot => isTerminal(snapshot) && snapshot?.terminalAt !== undefined)) {
    let latest: { link: GithubLink; snapshot: GithubLinkSnapshot } | undefined;
    links.forEach((link, index) => {
      const snapshot = snapshots[index]!;
      if (!latest || snapshot.terminalAt! > latest.snapshot.terminalAt!) latest = { link, snapshot };
    });
    if (latest) {
      const { link, snapshot } = latest;
      const terminalAt = snapshot.terminalAt!;
      if ((snapshot.state === "closed" || preferences?.settleOnMerge !== false)
        && (link.source === "branch" || link.linkedAt !== undefined && terminalAt > link.linkedAt)
        && terminalAt > activity && terminalAt <= time) return true;
    }
  }
  const days = preferences?.inactivityDays;
  return days !== undefined && Number.isInteger(days) && days >= 1 && days <= 90 && Number.isFinite(activity)
    && (!preferences?.keepPullRequests || !links.length) && time - activity > days * 86_400;
}
