import { realpath } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { GithubCommandError, type GithubCLI } from "../github/cli";
import { githubNumber, githubRef, githubRepository, githubSha, type GithubDetail } from "../github/contract";
import { checkedIdentity, readDetail, remoteRepository } from "../github/read";

type Branch = { localRef: string; remote: string; branch: string; trackingHead: string; repository: string };
const headPrefix = "refs/heads/";
const repositoryMetadata = z.object({
  full_name: z.string(), fork: z.boolean(), parent: z.object({ full_name: z.string() }).nullish(),
  default_branch: z.string().nullish(),
});
const branchPulls = z.array(z.object({
  number: githubNumber, html_url: z.string(), state: z.string(), updated_at: z.string().nullish(),
  head: z.object({ ref: z.string(), repo: z.object({ full_name: z.string() }).nullish() }),
}));

async function trackedBranch(cli: GithubCLI): Promise<Branch | undefined> {
  let localRef: string;
  try { localRef = await cli.git("symbolic-ref", "--quiet", "HEAD"); }
  catch (error) {
    cli.signal?.throwIfAborted();
    if (error instanceof GithubCommandError) return;
    throw error;
  }
  if (!localRef.startsWith(headPrefix)) return;
  const output = await cli.git("for-each-ref", "--format=%(refname)%00%(upstream)%00%(upstream:remotename)%00%(upstream:remoteref)", "--", localRef);
  const values = output.split("\n").map(row => row.split("\0")).find(row => row[0] === localRef && row.length === 4);
  if (!values) return;
  const [, upstream, remoteName, remoteRef] = values;
  if (!upstream) {
    const remotes = (await cli.git("remote")).split("\n").filter(Boolean);
    const remote = remotes.includes("origin") ? "origin" : remotes.length === 1 ? remotes[0] : undefined;
    if (!remote) return;
    const repository = remoteRepository(await cli.git("remote", "get-url", "--", remote));
    if (repository) return { localRef, remote, branch: localRef.slice(headPrefix.length), trackingHead: "", repository };
    return;
  }
  if (!remoteName || remoteName === "." || !remoteRef?.startsWith(headPrefix)) return;
  const resolved = await cli.git("rev-parse", "--verify", "--quiet", "--end-of-options", upstream);
  if (!githubSha.safeParse(resolved).success) return;
  const repository = remoteRepository(await cli.git("remote", "get-url", "--", remoteName));
  if (repository) return { localRef, remote: remoteName, branch: remoteRef.slice(headPrefix.length), trackingHead: resolved, repository };
}

async function branchPullRequests(cli: GithubCLI, repository: string, branch: Branch) {
  const query = new URLSearchParams({
    state: "all", head: branch.repository.split("/")[0] + ":" + branch.branch, sort: "updated", direction: "desc", per_page: "20",
  });
  return branchPulls.parse(await cli.api("repos/" + repository + "/pulls?" + query)).flatMap(item => {
    if (item.head.ref !== branch.branch || item.head.repo?.full_name.toLowerCase() !== branch.repository) return [];
    const ref = githubRef("pullRequest", repository, item.number);
    checkedIdentity(item.html_url, ref);
    return [{ ref, open: item.state === "open", updated: item.updated_at ?? "" }];
  });
}

export async function readBranchPullRequest(cli: GithubCLI, exactCheckout: boolean, load = readDetail): Promise<GithubDetail | undefined> {
  if (exactCheckout) {
    const root = (await cli.exec("git", ["rev-parse", "--show-toplevel"])).stdout.replace(/\r?\n$/, "");
    if (await realpath(root) !== await realpath(cli.cwd)) return;
  }
  const branch = await trackedBranch(cli);
  if (!branch) return;
  const metadata = repositoryMetadata.parse(await cli.api("repos/" + branch.repository));
  if (metadata.full_name.toLowerCase() !== branch.repository || !metadata.fork && metadata.default_branch === branch.branch) return;
  const parent = metadata.fork && githubRepository.safeParse(metadata.parent?.full_name.toLowerCase());
  if (metadata.fork && (!parent || !parent.success)) return;
  const repositories = parent && parent.success ? [branch.repository, parent.data] : [branch.repository];
  const candidates = (await Promise.all(repositories.map(repository => branchPullRequests(cli, repository, branch)))).flat();
  const open = candidates.filter(item => item.open);
  const candidate = open.length === 1 ? open[0] : open.length > 1 ? undefined
    : candidates.sort((a, b) => b.updated.localeCompare(a.updated))[0];
  if (!candidate) return;
  const detail = await load(cli, candidate.ref);
  if (detail.headBranch !== branch.branch || detail.headRepository && detail.headRepository !== branch.repository) return;
  if (!isDeepStrictEqual(await trackedBranch(cli), branch)) return;
  cli.signal?.throwIfAborted();
  return detail;
}
