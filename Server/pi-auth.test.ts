import { spawn } from "node:child_process";
import { once } from "node:events";
import { fixturePi } from "../scripts/fixtures/pi-cli.mjs";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { FileAuthStorageBackend } from "./pi-auth.ts";

test("Auth changes through a symlink serialize with Pi and preserve both updates", { timeout: 5_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "hvc-pi-auth-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "auth.json");
  const alias = join(root, "alias.json");
  await writeFile(path, JSON.stringify({ openai: { type: "api_key", key: "pi-fixture" } }), { mode: 0o600 });
  await symlink(path, alias);

  const { binary } = fixturePi({ directory: root });
  const pi = await new FileAuthStorageBackend(alias).withLockAsync(async contents => {
    const child = spawn(binary, ["auth", "logout", "openai"], {
      cwd: root, env: { HOME: root, PI_CODING_AGENT_DIR: root, PI_OFFLINE: "1" },
    });
    const exited = once(child, "close");
    assert.equal(await Promise.race([exited.then(() => false), delay(500, true)]), true);
    return { result: { exited }, next: JSON.stringify({ ...JSON.parse(contents!), hvc: { type: "api_key", key: "hvc-fixture" } }) };
  });
  assert.deepEqual(await pi.exited, [0, null]);

  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), {
    hvc: { type: "api_key", key: "hvc-fixture" },
  });
  assert.deepEqual(await readFile(alias), await readFile(path));
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.deepEqual((await readdir(root)).filter(name => !name.startsWith("pi-cli-") && name !== "models-store.json").sort(), ["alias.json", "auth.json"]);
});
