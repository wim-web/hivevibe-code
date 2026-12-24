import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { hasOtherAgentProjectSkills, otherAgentSkillDirs } from "./agent-skills.ts";
import { fixturePi } from "../scripts/fixtures/pi-cli.mjs";
import { cliModel, preparePiLaunch } from "./pi-launch.ts";
import { connectPi } from "./pi-client.ts";

function skill(dir: string, name: string, description = `${name} skill`) {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\nDo ${name}.\n`);
}

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hvc-agent-skills-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const repo = join(home, "src", "repo");
  const cwd = join(repo, "app");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  // Pi finds ~/.agents/skills through HOME.
  const env = { HOME: home, HVC_PI_HOME: join(home, ".pi", "agent"), HVC_PI_BINARY: fixturePi({ directory: root }).binary };
  for (const [key, value] of Object.entries(env)) {
    const original = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
  }
  return { root, home, repo, cwd };
}

async function loadedSkills({ cwd, root }: ReturnType<typeof fixture>, projectTrusted: boolean) {
  const config = { provider: "local", model: "fixture", contextWindow: 8192, endpoint: "http://127.0.0.1:9/v1" };
  const launch = preparePiLaunch(cwd, config, await cliModel(config), [projectTrusted ? "--approve" : "--no-approve"],
    join(root, "test.jsonl"));
  const session = connectPi({
    ...launch, cwd, tools: [], initialization: { ...launch.initialization, permission: "supervised", chatInstructions: "" },
    approve: async () => false, emit() {}, onSessionEvent() {}, onExit() {},
  });
  try {
    const { commands } = await session.initialize("local", config.model, "off");
    return commands.filter(command => command.source === "skill").map(({ name, description }) =>
      ({ name: name.replace(/^skill:/, ""), description })).sort((a, b) => a.name.localeCompare(b.name));
  } finally {
    await session.close();
    launch.remove();
  }
}

test("project folders stop at the Git root and leave out the home folder's own", (t) => {
  const { home, repo, cwd } = fixture(t);
  const dirs = otherAgentSkillDirs(cwd, home);
  assert.deepEqual(dirs.user, [join(home, ".claude", "skills"), join(home, ".codex", "skills")]);
  assert.deepEqual(dirs.project, [
    join(cwd, ".claude", "skills"), join(cwd, ".codex", "skills"),
    join(repo, ".claude", "skills"), join(repo, ".codex", "skills"),
  ]);
  assert.equal(hasOtherAgentProjectSkills(cwd, home), false);
  skill(join(home, ".claude", "skills"), "mine");
  assert.equal(hasOtherAgentProjectSkills(cwd, home), false);
  skill(join(repo, ".claude", "skills"), "deploy");
  assert.equal(hasOtherAgentProjectSkills(cwd, home), true);
});

test("Claude Code's and Codex's personal skills appear beside Pi's", async (t) => {
  const paths = fixture(t);
  const { home } = paths;
  skill(join(home, ".pi", "agent", "skills"), "pi-own");
  skill(join(home, ".claude", "skills"), "claude-own");
  skill(join(home, ".claude", "skills", "synced", "bucket"), "synced-own");
  skill(join(home, ".codex", "skills"), "codex-own");
  assert.deepEqual(await loadedSkills(paths, true), [
    { name: "claude-own", description: "claude-own skill" },
    { name: "codex-own", description: "codex-own skill" },
    { name: "pi-own", description: "pi-own skill" },
    { name: "synced-own", description: "synced-own skill" },
  ]);
});

test("project skills load only in a trusted folder", async (t) => {
  const paths = fixture(t);
  const { home, repo } = paths;
  skill(join(repo, ".claude", "skills"), "deploy");
  skill(join(repo, ".codex", "skills"), "release");
  skill(join(home, ".codex", "skills"), "mine");
  assert.deepEqual(await loadedSkills(paths, false), [{ name: "mine", description: "mine skill" }]);
  assert.deepEqual(await loadedSkills(paths, true), [
    { name: "deploy", description: "deploy skill" },
    { name: "mine", description: "mine skill" },
    { name: "release", description: "release skill" },
  ]);
});

test("a skill Pi already has keeps Pi's copy, by name or through a link", async (t) => {
  const paths = fixture(t);
  const { home, repo } = paths;
  skill(join(home, ".pi", "agent", "skills"), "review", "Pi's review");
  skill(join(home, ".claude", "skills"), "review", "Claude's review");
  skill(join(repo, ".claude", "skills"), "dev-build");
  mkdirSync(join(repo, ".agents"), { recursive: true });
  symlinkSync("../.claude/skills", join(repo, ".agents", "skills"));
  assert.deepEqual(await loadedSkills(paths, true), [
    { name: "dev-build", description: "dev-build skill" },
    { name: "review", description: "Pi's review" },
  ]);
});
