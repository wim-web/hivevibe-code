import { execFile } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { constants, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "vitest";
import { compileClone } from "../../test/clone";
import type { PendingCheckout } from "./contract";
import type { GitContext } from "./repository";
import { ignoredPaths, shareIgnoredFiles, type SharedFiles } from "./sharedFiles";
import { discardPendingCheckout, prepareWorktree } from "./worktree";

const exec = promisify(execFile);
const threadID = "12345678-4444-4444-4444-444444444444";
const plan = { threadID, owner: "launch-owner" };
let tools: string;
let program: string;
let fixture: string;
let root: string;
let context: GitContext;

const git = async (args: string[], cwd = root) =>
  (await exec("/usr/bin/git", args, { cwd, env: context.env })).stdout;

async function write(path: string, body = path, cwd = root) {
  await mkdir(dirname(join(cwd, path)), { recursive: true });
  await writeFile(join(cwd, path), body);
}

async function commit(files: Record<string, string>) {
  for (const [path, body] of Object.entries(files)) await write(path, body);
  await git(["add", "--", ...Object.keys(files)]);
  await git(["commit", "-m", "Files"]);
}

/** Creates the CoW worktree as a launch does, keeping what the app saves between attempts. */
async function create(options: { checkout?: PendingCheckout; clone?: string; fail?: Error } = {}) {
  let checkout = options.checkout;
  let result: SharedFiles | undefined;
  const ready = prepareWorktree(context, { ...plan, checkout }, {
    onPinned: pinned => { checkout = pinned; },
    async onCreated(repo, project, worktree) {
      const paths = await ignoredPaths(repo, project);
      checkout!.shared = paths;
      result = await shareIgnoredFiles(repo, options.clone ?? program, project, worktree, paths);
      if (options.fail) throw options.fail;
    },
  });
  await (options.fail ? expect(ready).rejects.toBe(options.fail) : ready);
  return { checkout: checkout!, path: checkout!.path, ...result! };
}

beforeAll(async () => {
  tools = await mkdtemp(join(tmpdir(), "hvc-clone-tool-"));
  program = compileClone(tools);
});
afterAll(() => rm(tools, { recursive: true, force: true }));

beforeEach(async () => {
  fixture = await realpath(await mkdtemp(join(tmpdir(), "hvc-clone-")));
  root = join(fixture, "repo");
  await mkdir(root);
  context = {
    cwd: root, projectPath: root, projectID: "project", worktreesRoot: join(fixture, "worktrees"), startFromRemote: false,
    env: { PATH: "/usr/bin:/bin", HOME: fixture, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.test",
      GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.test" },
  };
  await git(["init", "-b", "main"]);
  await commit({ ".gitignore": "node_modules/\n.env\nbuild/\n.venv/\nrun/\n/worktrees/\n", "app/package-lock.json": "v1", "app/index.js": "1" });
});
afterEach(() => rm(fixture, { recursive: true, force: true }));

test("a CoW worktree has the ignored files, without a change to commit or a link back to the project", async () => {
  await write("app/node_modules/dep/index.js", "original");
  await mkdir(join(root, "app/node_modules/.bin"));
  await symlink("../dep/index.js", join(root, "app/node_modules/.bin/dep"));
  await write(".env", "SETTING=1");
  await write("build/日本語 file.o");
  await write("draft.txt", "not ignored");
  await appendFile(join(root, "app/index.js"), "\nuncommitted");
  const { path, failed, outdated } = await create();
  expect({ failed, outdated }).toEqual({ failed: [], outdated: [] });
  expect(await readFile(join(path, "app/node_modules/dep/index.js"), "utf8")).toBe("original");
  expect(await readlink(join(path, "app/node_modules/.bin/dep"))).toBe("../dep/index.js");
  expect(await readFile(join(path, ".env"), "utf8")).toBe("SETTING=1");
  expect(await readdir(join(path, "build"))).toEqual(["日本語 file.o"]);
  expect(existsSync(join(path, "draft.txt"))).toBe(false);
  expect(await readFile(join(path, "app/index.js"), "utf8")).toBe("1");
  expect(await git(["status", "--porcelain"], path)).toBe("");
  expect(await readdir(dirname(path))).toEqual([threadID]);

  await writeFile(join(path, "app/node_modules/dep/index.js"), "changed here");
  await writeFile(join(root, ".env"), "SETTING=2");
  expect(await readFile(join(root, "app/node_modules/dep/index.js"), "utf8")).toBe("original");
  expect(await readFile(join(path, ".env"), "utf8")).toBe("SETTING=1");
});

test("leaves out what would still use the project folder, and keeps the files around it", async () => {
  await write(".venv/pyvenv.cfg", "home = /usr/bin");
  await write("build/native/CMakeCache.txt", `# Cache\nCMAKE_HOME_DIRECTORY:INTERNAL=${root}/app\n`);
  await write("build/crate/out/CMakeCache.txt", "CMAKE_HOME_DIRECTORY:INTERNAL=/registry/crate\n");
  await write("build/result.txt");
  await write("build/swift/debug/ModuleCache/1/SwiftShims.pcm");
  await write("build/swift/debug/App.build/main.o");
  await write("app/node_modules/addon/build/CMakeCache.txt", `CMAKE_HOME_DIRECTORY:INTERNAL=${root}/app/node_modules/addon\n`);
  await write("run/server.pid", "42");
  // A socket's address must be short, so it moves to its place afterwards.
  const server = createServer().listen(join(fixture, "s"));
  await once(server, "listening");
  await rename(join(fixture, "s"), join(root, "run/server.sock"));
  try {
    const { path, failed } = await create();
    expect(failed).toEqual([]);
    expect((await readdir(path)).sort()).toEqual([".git", ".gitignore", "app", "build"]);
    expect((await readdir(join(path, "build"))).sort()).toEqual(["crate", "result.txt", "swift"]);
    expect(await readdir(join(path, "build/swift/debug"))).toEqual(["App.build"]);
    expect(existsSync(join(path, "build/crate/out/CMakeCache.txt"))).toBe(true);
    expect(existsSync(join(path, "app/node_modules/addon/build/CMakeCache.txt"))).toBe(true);
  } finally { server.close(); }
});

test("does not copy worktrees kept inside the project, or another repository", async () => {
  context = { ...context, worktreesRoot: join(root, "worktrees") };
  await git(["worktree", "add", "-b", "other", join(root, "worktrees/other"), "HEAD"]);
  await mkdir(join(root, "build"));
  await git(["init"], join(root, "build"));
  const { path, failed } = await create();
  expect(failed).toEqual([]);
  expect((await readdir(path)).sort()).toEqual([".git", ".gitignore", "app"]);
});

test("follows the branch where it differs from the project folder", async () => {
  await git(["switch", "-c", "old"]);
  await commit({ ".gitignore": "node_modules/\n", "app/package-lock.json": "v0", "build/tracked.txt": "from the branch" });
  await git(["switch", "main"]);
  await commit({ "extra/index.js": "only on main" });
  await write("app/node_modules/dep/index.js");
  await write("extra/node_modules/dep/index.js");
  await write("build/output.txt");
  await write(".env");
  context = { ...context, baseRef: "refs/heads/old" };
  const { path, failed, outdated } = await create();
  expect({ failed, outdated }).toEqual({ failed: [], outdated: ["app/package-lock.json"] });
  expect(await readdir(join(path, "build"))).toEqual(["tracked.txt"]);
  expect(existsSync(join(path, "extra"))).toBe(false);
  // This branch would list the file as a change, ready to commit.
  expect(existsSync(join(path, ".env"))).toBe(false);
  expect(await git(["status", "--porcelain"], path)).toBe("");
});

test("continues an interrupted launch, and removes the worktree with what it shared but nothing else", async () => {
  await write("app/node_modules/dep/index.js");
  await write(".env");
  const { checkout, path } = await create({ fail: new Error("interrupted") });
  // The app quit after one of the files was in place.
  await rm(join(path, ".env"));
  await write("0/partial", "", path + ".hvc-clone");
  const again = await create({ checkout });
  expect(again.failed).toEqual([]);
  expect(existsSync(join(path, ".env"))).toBe(true);
  expect(await readdir(dirname(path))).toEqual([threadID]);

  await write("build/new.txt", "made in the worktree", path);
  await discardPendingCheckout(context, checkout, true);
  expect(existsSync(join(path, "build/new.txt"))).toBe(true);
  await rm(join(path, "build"), { recursive: true });
  await discardPendingCheckout(context, checkout, true);
  expect(existsSync(path)).toBe(false);
  expect(await git(["branch", "--list", checkout.branch])).toBe("");
  expect(existsSync(join(root, "app/node_modules/dep/index.js"))).toBe(true);
});

test("names each file it could not share and still shares the rest", async () => {
  await write(".env");
  await write("build/private/file");
  await exec("/bin/chmod", ["000", join(root, "build/private")]);
  try {
    const { path, failed } = await create();
    expect(failed).toEqual([{ path: "build", errno: constants.errno.EACCES }]);
    expect(existsSync(join(path, ".env"))).toBe(true);
    expect(existsSync(join(path, "build"))).toBe(false);
    expect(await readdir(dirname(path))).toEqual([threadID]);
  } finally { await exec("/bin/chmod", ["700", join(root, "build/private")]); }
});
