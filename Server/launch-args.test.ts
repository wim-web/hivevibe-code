import { fixturePi } from "../scripts/fixtures/pi-cli.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { launchFlags } from "./launch-args.ts";

function skill(dir: string, name: string) {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} skill\n---\nDo ${name}.\n`);
}

test("Pi receives resource paths and extension flags as separate arguments", () => {
  const args = [
    "--approve", "--skill", "skills/extra", "-e", "npm:pi-thing", "--prompt-template", "~/prompts",
    "--no-context-files", "--no-mcp", "--append-system-prompt", "Be brief.", "--tools", "read,grep",
    "-xt", "bash", "--plan", "--mode-name=fast",
  ];
  assert.deepEqual(launchFlags(args), { args, canDefer: false });
  assert.deepEqual(launchFlags(undefined), { args: [], canDefer: true });
  assert.equal(launchFlags(["--no-tools"]).canDefer, false);
  assert.equal(launchFlags(["--exclude-tools", "tool_*"]).canDefer, false);
});

test("a Pi launch cannot override the worker's auth directory, mode or session", () => {
  for (const flag of ["--agent-dir", "--mode", "--session", "--session-id", "--fork", "--model", "--api-key"]) {
    assert.throws(() => launchFlags([flag, "other"]), /reserved/);
    assert.throws(() => launchFlags([flag + "=other"]), /reserved/);
  }
});

async function openCommands(t: TestContext, launchArgs?: string[]) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hvc-launch-args-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const piHome = join(home, ".pi", "agent");
  const repo = join(root, "repo");
  mkdirSync(piHome, { recursive: true });
  mkdirSync(join(repo, ".git"), { recursive: true });
  skill(join(home, ".claude", "skills"), "personal");
  skill(join(repo, ".agents", "skills"), "project-pi");
  skill(join(repo, ".claude", "skills"), "project-claude");
  skill(join(root, "extra"), "explicit");
  const child = spawn(process.execPath, [join(import.meta.dirname, "worker.ts")], {
    cwd: repo,
    env: {
      HOME: home, PATH: "/usr/bin:/bin", HVC_PI_BINARY: fixturePi({ directory: root }).binary, PI_CODING_AGENT_DIR: join(root, "config"), HVC_PI_HOME: piHome,
      PI_OFFLINE: "1", PI_TELEMETRY: "0",
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => child.kill());
  child.stdin.write(JSON.stringify({
    type: "open", cwd: repo, sessionDir: join(root, "session"), threadID: randomUUID().toUpperCase(),
    toolPermission: "fullAccess", launchArgs,
    config: { provider: "local", endpoint: "http://127.0.0.1:9/v1", model: "fixture", contextWindow: 64_000 },
  }) + "\n");
  for await (const line of createInterface({ input: child.stdout })) {
    const event = JSON.parse(line);
    if (event.type === "fatal") return { error: event.error };
    if (event.type === "ready") {
      return { skills: event.commands.filter(({ source }: { source: string }) => source === "skill").map(({ name }: { name: string }) => name).sort() };
    }
  }
  assert.fail("The worker closed before it was ready.");
}

test("a session applies its instance's Launch arguments", { timeout: 30_000 }, async (t) => {
  assert.deepEqual(await openCommands(t), { skills: ["skill:personal"] });
  assert.deepEqual(await openCommands(t, ["--approve"]),
    { skills: ["skill:personal", "skill:project-claude", "skill:project-pi"] });
  assert.deepEqual(await openCommands(t, ["--approve", "--no-skills", "--skill", "../extra"]),
    { skills: ["skill:explicit"] });
  assert.deepEqual(await openCommands(t, ["--unknown-flag"]),
    { error: "Pi launch arguments: Unknown option: --unknown-flag" });
});
