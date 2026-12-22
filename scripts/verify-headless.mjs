import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { serverTestFiles } from "./fixtures/server-files.mjs";

const usage = `Usage: node scripts/verify-headless.mjs
Runs Server fixtures, its type check and tests, then type checks, builds and tests for Remote and Desktop.
Requires macOS, Node.js 26 and the pinned dependencies. From the repository root:
npm --prefix Server ci --ignore-scripts --omit=optional --omit=peer
npm --prefix Remote ci --ignore-scripts
npm --prefix Desktop ci --ignore-scripts`;

if (process.argv.length > 2) {
  if (process.argv.length === 3 && process.argv[2] === "--help") console.log(usage);
  else {
    console.error(usage);
    process.exitCode = 2;
  }
} else {
  try {
    await verify();
  } catch (error) {
    console.error(`Headless verification failed. ${error.message}`);
    process.exitCode ||= 1;
  }
}

async function verify() {
  assert.equal(process.platform, "darwin", "Desktop tests require macOS.");
  const workspace = resolve(import.meta.dirname, "..");
  const serverDir = join(workspace, "Server");
  const sdk = "node_modules/@earendil-works/pi-coding-agent";
  const manifest = join(serverDir, sdk, "package.json");
  const locked = JSON.parse(readFileSync(join(serverDir, "package-lock.json"), "utf8")).packages[sdk].version;
  assert(existsSync(manifest) && JSON.parse(readFileSync(manifest, "utf8")).version === locked,
    "Install the pinned Pi SDK with npm --prefix Server ci --ignore-scripts --omit=optional --omit=peer from the repository root.");
  const remote = join(workspace, "Remote");
  const desktop = join(workspace, "Desktop");
  assert(existsSync(join(desktop, "node_modules/electron/package.json")),
    "Install the pinned Desktop dependencies with npm --prefix Desktop ci --ignore-scripts from the repository root.");
  const start = "node_modules/@tanstack/react-start";
  const startManifest = join(remote, start, "package.json");
  assert(existsSync(startManifest) && JSON.parse(readFileSync(startManifest, "utf8")).version ===
    JSON.parse(readFileSync(join(remote, "package-lock.json"), "utf8")).packages[start].version,
    "Install the pinned Remote dependencies with npm --prefix Remote ci --ignore-scripts from the repository root.");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-headless-")));
  const environment = {
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    HOME: root,
    PI_CODING_AGENT_DIR: join(root, "pi-agent"),
    TMPDIR: root,
    SHELL: "/bin/sh",
    LC_ALL: "C",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    ...(process.env.DEVELOPER_DIR && { DEVELOPER_DIR: process.env.DEVELOPER_DIR }),
  };

  async function run(label, executable, args, { env = environment, cwd = workspace } = {}) {
    console.log(`\n${label}`);
    const child = spawn(executable, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    const outputs = [[child.stdout, process.stdout], [child.stderr, process.stderr]];
    const logs = outputs.map(([source, destination]) => {
      let log = "";
      source.setEncoding("utf8").on("data", chunk => {
        log += chunk;
        destination?.write(chunk);
      });
      return () => log;
    });
    const [status, signal] = await once(child, "close");
    if (status !== 0) {
      process.exitCode = status ?? 128 + constants.signals[signal];
      throw new Error(`${label} exited with ${signal ?? status}.`);
    }
    return logs.map(read => read());
  }

  try {
    await run("Repository invariant checks", process.execPath, ["scripts/check-repo.mjs"]);
    await run("Repository guard tests", process.execPath, ["--test", "scripts/check-repo.test.mjs", "scripts/bundle.test.mjs"]);
    for (const fixture of ["server", "queued-server", "conversation-fork"]) {
      await run(`Pi ${fixture} fixture`, process.execPath, [`scripts/verify-${fixture}.mjs`]);
    }
    // Node runs Server's .ts files by stripping their types, so only this step checks them. It uses Desktop's compiler.
    await run("Server: TypeScript", process.execPath, ["Desktop/node_modules/typescript/bin/tsc", "-p", "Server/tsconfig.json"]);
    const [tap] = await run("Pi logins, tool approvals and questions", process.execPath,
      ["--test", "--test-reporter=tap", ...serverTestFiles(serverDir).map(name => `Server/${name}`)]);
    assert.match(tap, /^# pass [1-9]\d*$/m, "The Node test runner reported no passes.");
    assert.match(tap, /^# skipped 0$/m, "The Node test runner must report zero skips.");
    assert.match(tap, /^# todo 0$/m, "The Node test runner must report zero pending tests.");

    // The remote access page and its server: types, then the build, then the tests, which run the built page.
    const remoteTool = { cwd: remote, env: { ...environment, NO_COLOR: "1", PATH: `${dirname(process.execPath)}:${environment.PATH}` } };
    await run("Remote access: TypeScript", process.execPath, ["node_modules/typescript/bin/tsc", "--noEmit"], remoteTool);
    await run("Remote access: build", process.execPath, ["node_modules/vite/bin/vite.js", "build"], remoteTool);
    const [remoteTests] = await run("Remote access: tests", process.execPath,
      ["node_modules/vitest/vitest.mjs", "run", "--reporter=verbose"], remoteTool);
    assert.match(remoteTests, /Tests\s+[1-9]\d* passed \(\d+\)/, "The remote access tests reported no passes.");
    assert.doesNotMatch(remoteTests, /\bskipped\b|\btodo\b/, "The remote access tests must not skip.");

    const desktopTool = { ...remoteTool, cwd: desktop };
    await run("Electron desktop: TypeScript", process.execPath, ["node_modules/typescript/bin/tsc", "--noEmit"], desktopTool);
    await run("Electron desktop: build without launch", process.execPath, ["scripts/build.mjs"], desktopTool);
    const [desktopTests] = await run("Electron desktop: headless tests", process.execPath,
      ["node_modules/vitest/vitest.mjs", "run", "--reporter=verbose"], desktopTool);
    assert.match(desktopTests, /Tests\s+[1-9]\d* passed \(\d+\)/, "The desktop tests reported no passes.");
    assert.doesNotMatch(desktopTests, /\b\d+ (?:skipped|todo)\b/, "The desktop tests must not skip.");

    console.log("\nHeadless verification passed. GUI checks require a separate run.");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
