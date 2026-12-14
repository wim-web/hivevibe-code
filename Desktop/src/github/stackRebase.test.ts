import { describe, expect, it, vi } from "vitest";
import { GithubCLI, GithubCommandError, type GithubCommand } from "./cli";
import { rebaseStack, sameStackRebase } from "./stackRebase";
import type { GithubStackRebasePreview } from "./contract";

const base = "b".repeat(40);
const oldFirst = "1".repeat(40);
const oldSecond = "2".repeat(40);
const newFirst = "3".repeat(40);
const newSecond = "4".repeat(40);
const parent = "a".repeat(40);
const preview: GithubStackRebasePreview = {
  stackNumber: 9, base: { repository: "octo/widget", branch: "main", head: base },
  layers: [
    { number: 40, repository: "octo/widget", branch: "feature", head: oldFirst },
    { number: 41, repository: "fork/widget", branch: "feature/next", head: oldSecond },
  ],
};
function setup(fail?: "conflict" | "fetch" | "push") {
  let current = "";
  let staged = 0;
  const operations: GithubCommand[] = [];
  const original = "/test/original-checkout";
  const run = vi.fn(async (command: GithubCommand) => {
    operations.push(command);
    if (command.program === "gh") return { stdout: "fake-token" };
    expect(command.cwd).not.toBe(original);
    const args = command.args.slice(14);
    switch (args[0]) {
      case "merge-base": return { stdout: parent };
      case "rebase":
        if (fail === "conflict" && current === oldSecond) throw new GithubCommandError("conflict");
        staged++;
        break;
      case "checkout": current = String(args.at(-1)); break;
      case "rev-parse": {
        const ref = args.at(-1);
        return { stdout: ref === "HEAD" ? current === oldFirst ? newFirst : newSecond
          : ref === "refs/hvc/stack/base" ? base
          : ref?.endsWith("-40") ? oldFirst
          : fail === "fetch" ? "f".repeat(40) : oldSecond };
      }
      case "push":
        expect(staged).toBe(2);
        if (fail === "push" && args.some((arg) => arg.includes("feature/next"))) throw new GithubCommandError("lease failed");
        break;
    }
    return { stdout: "" };
  });
  return { cli: new GithubCLI(original, {}, run), operations };
}

describe("stack rebase", () => {
  it("compares the complete planned layer and base revisions", () => {
    expect(sameStackRebase(preview, structuredClone(preview))).toBe(true);
    expect(sameStackRebase(preview, { ...preview, base: { ...preview.base, head: "c".repeat(40) } })).toBe(false);
    expect(sameStackRebase(preview, { ...preview, layers: preview.layers.toReversed() })).toBe(false);
  });

  it("stages every layer outside the checkout before pushing with leases", async () => {
    const { cli, operations } = setup();
    const verify = vi.fn(async () => {
      expect(operations.filter((command) => command.args.includes("rebase"))).toHaveLength(2);
      expect(operations.filter((command) => command.args.includes("push"))).toHaveLength(0);
    });
    const validate = vi.fn();
    await expect(rebaseStack(cli, preview, verify, validate)).resolves.toBe(2);
    expect(verify).toHaveBeenCalledOnce();
    expect(validate).toHaveBeenCalledTimes(2);
    const pushes = operations.filter((command) => command.args.includes("push"));
    expect(pushes[0]?.args).toEqual(expect.arrayContaining(["--force-with-lease=refs/heads/feature:" + oldFirst, newFirst + ":refs/heads/feature"]));
    expect(pushes[1]?.args).toEqual(expect.arrayContaining([
      "--force-with-lease=refs/heads/feature/next:" + oldSecond, "https://github.com/fork/widget.git", newSecond + ":refs/heads/feature/next",
    ]));
    expect(operations.every((operation) => operation.args.every((arg) => !arg.includes("fake-token")))).toBe(true);
  });

  it.each(["conflict", "fetch"] as const)("does not push when staging fails with %s", async (kind) => {
    const { cli, operations } = setup(kind);
    await expect(rebaseStack(cli, preview, async () => {}, () => {})).rejects.toThrow(kind === "conflict" ? /No branches were updated/ : /stack changed/);
    expect(operations.some((command) => command.args.includes("push"))).toBe(false);
  });

  it("reports partial updates when a later branch rejects its lease", async () => {
    const { cli } = setup("push");
    await expect(rebaseStack(cli, preview, async () => {}, () => {})).rejects.toThrow(/confirmed 1 branch updates/);
  });
});
