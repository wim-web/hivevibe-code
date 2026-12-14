import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { GithubCLI, GithubCommandError } from "./cli";
import { githubNumber, githubRepository, githubSha, type GithubItemRef, type GithubStackRebasePreview } from "./contract";
import { changed, repositoryVars } from "./read";
import { readStack, unavailable } from "./write";

const updatedElsewhere = "The GitHub stack changed. Refresh it and review the branches before retrying.";
type Branch = GithubStackRebasePreview["base"];
type Layer = GithubStackRebasePreview["layers"][number];
const branchAccess = z.object({
  number: githubNumber, state: z.literal("OPEN"), headRefOid: githubSha, headRefName: z.string().min(1), maintainerCanModify: z.boolean(),
  headRepository: z.object({ nameWithOwner: githubRepository, viewerPermission: z.string().nullish() }),
});
const stackRepository = z.object({
  nameWithOwner: githubRepository, viewerPermission: z.string().nullish(),
  base: z.object({ target: z.object({ oid: githubSha }) }),
}).loose();
const canWrite = (level: string | null | undefined) => ["WRITE", "MAINTAIN", "ADMIN"].includes(level ?? "");

export async function previewStackRebase(cli: GithubCLI, ref: GithubItemRef, selectedHead: string): Promise<GithubStackRebasePreview> {
  const stack = await readStack(cli, ref);
  if (!stack) throw new Error("This pull request is not part of a GitHub stack.");
  const selected = stack.pull_requests.find((layer) => layer.number === ref.number);
  const merged = (row: (typeof stack.pull_requests)[number]) => Boolean(row.merged_at || row.state?.toUpperCase() === "MERGED");
  const first = stack.pull_requests.findIndex((row) => !merged(row));
  const active = stack.pull_requests.slice(Math.max(0, first));
  if (!selected || selected.head.sha?.toLowerCase() !== selectedHead.toLowerCase() || first < 0 ||
    active.length > 100 || active.some((layer) => layer.state?.toUpperCase() !== "OPEN" || !layer.head.sha)) throw new Error(updatedElsewhere);
  const mergedHead = first > 0 ? stack.pull_requests[first - 1]?.head.sha ?? undefined : undefined;
  if (first > 0 && !mergedHead) throw new Error(updatedElsewhere);
  const base = (typeof stack.base === "string" ? stack.base : stack.base.ref).replace(/^refs\/heads\//, "");
  const branchFields = active.map((layer) => `layer${layer.number}:pullRequest(number:${layer.number}) {
    number state headRefOid headRefName maintainerCanModify headRepository { nameWithOwner viewerPermission }
  }`).join("\n");
  const info = await cli.graphql<{ repository: unknown }>(
    `query NativeStackBranchAccess($owner:String!,$name:String!,$base:String!) {
      repository(owner:$owner,name:$name) {
        nameWithOwner viewerPermission base:ref(qualifiedName:$base) { target { oid } }
        ${branchFields}
      }
    }`, { ...repositoryVars(ref.repository), base: fullRef(base) },
  );
  const rows = stackRepository.parse(info.repository);
  if (rows.nameWithOwner.toLowerCase() !== ref.repository || !canWrite(rows.viewerPermission)) throw new Error(unavailable);
  const layers: Layer[] = active.map((layer) => {
    const access = branchAccess.parse(rows["layer" + layer.number]);
    if (access.number !== layer.number || access.headRefName !== layer.head.ref ||
        access.headRefOid.toLowerCase() !== layer.head.sha?.toLowerCase()) throw new Error(updatedElsewhere);
    if (!access.maintainerCanModify && !canWrite(access.headRepository.viewerPermission)) {
      throw new Error("Your GitHub CLI account cannot update every branch in this stack.");
    }
    return { number: layer.number, repository: access.headRepository.nameWithOwner.toLowerCase(),
      branch: access.headRefName, head: access.headRefOid.toLowerCase() };
  });
  const preview: GithubStackRebasePreview = {
    stackNumber: stack.number, base: { repository: ref.repository, branch: base, head: rows.base.target.oid.toLowerCase() }, layers,
    mergedHead: mergedHead?.toLowerCase(),
  };
  assertUniqueBranches(preview);
  return preview;
}

function fullRef(branch: string) { return "refs/heads/" + branch; }
function remote(branch: Branch) { return "https://github.com/" + branch.repository + ".git"; }
function assertUniqueBranches(preview: GithubStackRebasePreview) {
  const branches = [preview.base, ...preview.layers];
  const identity = branches.map((branch) => branch.repository + "\0" + branch.branch);
  if (new Set(identity).size !== branches.length || new Set(preview.layers.map((layer) => layer.number)).size !== preview.layers.length ||
    branches.some((branch) => !branch.branch || branch.branch.includes("\0"))) throw new Error(updatedElsewhere);
}
function planKey(preview: GithubStackRebasePreview) {
  const branch = (item: Branch) => [item.repository, item.branch, item.head];
  return JSON.stringify([preview.stackNumber, branch(preview.base), preview.layers.map((layer) => [layer.number, ...branch(layer)]), preview.mergedHead]);
}
export function sameStackRebase(left: GithubStackRebasePreview, right: GithubStackRebasePreview) {
  return planKey(left) === planKey(right);
}

export async function rebaseStack(
  cli: GithubCLI,
  preview: GithubStackRebasePreview,
  verify: () => Promise<void>,
  validate: () => void,
): Promise<number> {
  assertUniqueBranches(preview);
  const credential = (await cli.exec("gh", ["auth", "token", "--hostname", "github.com"])).stdout.trim();
  if (!credential || !/^[\x21-\x7e]+$/.test(credential) || credential.length > 4096) throw new Error("GitHub CLI login is required to update the stack.");
  const directory = await mkdtemp(join(tmpdir(), "hvc-stack-rebase-"));
  const git = new GithubCLI(directory, {
    PATH: "/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_EDITOR: "true",
    GIT_SEQUENCE_EDITOR: "true",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraHeader",
    GIT_CONFIG_VALUE_0: "Authorization: Basic " + Buffer.from("x-access-token:" + credential).toString("base64"),
  }, cli.run, cli.signal);
  const command = (...args: string[]) => git.git(
    "-c", "http.followRedirects=false", "-c", "core.hooksPath=/dev/null",
    "-c", "protocol.file.allow=never", "-c", "protocol.ext.allow=never", "-c", "commit.gpgSign=false",
    "-c", "user.name=HiveVibe Code", "-c", "user.email=noreply@hvc.local", ...args,
  );
  async function fetch(branch: Branch, destination: string) {
    await command("fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--", remote(branch), "+" + fullRef(branch.branch) + ":" + destination);
    const fetched = await command("rev-parse", "--verify", destination);
    if (fetched.toLowerCase() !== branch.head.toLowerCase()) throw new Error(updatedElsewhere);
  }
  let current = preview.layers[0]!.number;
  let updated = 0;
  let didAttemptPush = false;
  try {
    for (const branch of [preview.base, ...preview.layers]) await command("check-ref-format", fullRef(branch.branch));
    await command("init", "--quiet", "--template=");
    await fetch(preview.base, "refs/hvc/stack/base");
    for (const layer of preview.layers) {
      current = layer.number;
      await fetch(layer, "refs/hvc/stack/layer-" + layer.number);
    }
    current = preview.layers[0]!.number;
    let nextParent = preview.base.head;
    const first = preview.layers[0]!;
    const mergedHead = preview.mergedHead;
    let priorParent: string | undefined;
    if (mergedHead) {
      try {
        await command("merge-base", "--is-ancestor", mergedHead, first.head);
        priorParent = mergedHead;
      } catch (error) {
        if (!(error instanceof GithubCommandError) || error.exitCode !== 1 && error.exitCode !== 128) throw error;
      }
    }
    priorParent ??= githubSha.parse(await command("merge-base", nextParent, first.head));
    const staged: { layer: Layer; head: string }[] = [];
    for (const layer of preview.layers) {
      current = layer.number;
      await command("checkout", "--quiet", "--detach", layer.head);
      await command("rebase", "--quiet", "--onto", nextParent, priorParent);
      const head = githubSha.parse(await command("rev-parse", "--verify", "HEAD"));
      if (head !== layer.head) staged.push({ layer, head });
      priorParent = layer.head;
      nextParent = head;
    }
    await verify();
    for (const { layer, head } of staged) {
      validate();
      current = layer.number;
      const ref = fullRef(layer.branch);
      didAttemptPush = true;
      await command("push", "--quiet", "--no-follow-tags", "--recurse-submodules=no", "--force-with-lease=" + ref + ":" + layer.head,
        "--", remote(layer), head + ":" + ref);
      updated++;
    }
    return updated;
  } catch (error) {
    if (!didAttemptPush && (cli.signal?.aborted || error instanceof Error && [changed, updatedElsewhere].includes(error.message))) throw error;
    if (!didAttemptPush) throw new Error(`Stack rebase stopped while preparing PR #${current}. No branches were updated.`);
    throw new Error(`Stack rebase stopped at PR #${current}. Git confirmed ${updated} branch updates. Check the remote heads before retrying.`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
