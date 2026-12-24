import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixturePi } from "../scripts/fixtures/pi-cli.mjs";
import { cliModel, preparePiLaunch } from "./pi-launch.ts";
import { piKeychainCommand } from "./pi-key-reference.ts";

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "pi-configuration-"));
  const service = "com.hivevibe.code.model-key." + "a".repeat(64);
  const prior = process.env;
  process.env = {
    HVC_PI_BINARY: fixturePi({ directory: home }).binary, HOME: home, PATH: "/usr/bin:/bin",
    HVC_LOGIN_DIR: home, HVC_PI_HOME: home, HVC_KEYCHAIN_SERVICE: service,
  };
  t.after(() => {
    process.env = prior;
    rmSync(home, { recursive: true, force: true });
  });
  const config = { provider: "openai", model: "gpt-5.4-mini", contextWindow: 8192 };
  const auth = join(home, "auth.json");
  const command = piKeychainCommand(service, "openai")!;
  return { home, config, command, auth };
}

test("only a matching Keychain reference is shared with Pi, and unrelated commands stay out", async t => {
  const { home, config, command, auth } = fixture(t);
  const other = { type: "api_key", key: "!unrelated" };
  const save = (key: string) => writeFileSync(auth, JSON.stringify({ openai: { type: "api_key", key }, other }));
  for (const key of [command + " extra", command.replace("-a openai", "-a anthropic"), "!unrelated", "fixture-secret"]) {
    save(key);
    const model = await cliModel(config);
    assert.equal(model.shared, undefined);
    const launch = preparePiLaunch(home, config, model, []);
    try {
      assert.equal(launch.initialization.credentialProvider, "openai");
      assert(!existsSync(join(launch.env.PI_CODING_AGENT_DIR, "auth.json")));
      assert(!JSON.stringify(launch).includes("fixture-secret"));
    } finally { launch.remove(); }
  }

  save(command);
  const original = readFileSync(auth, "utf8");
  const model = await cliModel(config);
  assert.equal(model.shared, command);
  const launch = preparePiLaunch(home, config, model, []);
  const dir = launch.env.PI_CODING_AGENT_DIR;
  try {
    assert.equal(launch.initialization.credentialProvider, undefined);
    assert.equal(launch.initialization.sharedCredentialProvider, "openai");
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "auth.json"), "utf8")), { openai: { type: "api_key", key: command } });
    assert(!JSON.stringify(launch.args).includes(command));
    // Exercise Pi's real command resolution with a disposable substitute. Never invoke macOS Keychain.
    const fake = join(home, "fake-key");
    const value = randomUUID();
    writeFileSync(fake, value, { mode: 0o600 });
    const reference = "!/bin/cat '" + fake.replaceAll("'", "'\\''") + "'";
    writeFileSync(join(dir, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: reference } }));
    const check = spawnSync(process.env.HVC_PI_BINARY!, ["auth", "check", "--provider", "openai", "--json"], {
      cwd: home, env: launch.env, encoding: "utf8", timeout: 8000,
    });
    assert.equal(check.status, 0);
    assert(!check.stdout.includes(value));
    assert(!readFileSync(join(dir, "auth.json"), "utf8").includes(value));
    assert.equal(readFileSync(auth, "utf8"), original);
  } finally { launch.remove(); }
  assert(!existsSync(dir));
});

test("HV settings and tool restrictions are scoped to the CLI invocation", async t => {
  const { home, config } = fixture(t);
  const file = join(home, "settings.json");
  const settings = { defaultModel: "untouched", compaction: { enabled: false }, retry: { enabled: true } };
  writeFileSync(file, JSON.stringify(settings));
  const session = join(home, "existing.jsonl");
  const launch = preparePiLaunch(home, config, await cliModel(config), ["--no-skills"], session);
  try {
    const view = JSON.parse(readFileSync(join(launch.env.PI_CODING_AGENT_DIR, "settings.json"), "utf8"));
    assert.equal(view.defaultModel, config.model);
    assert.equal(view.compaction.enabled, false);
    assert.equal(view.retry.enabled, false);
    assert.equal(launch.args[launch.args.indexOf("--session") + 1], session);
    assert(!launch.args.includes("--skill"));
    assert(launch.args.includes("--extension"));
  } finally { launch.remove(); }
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), settings);
});
