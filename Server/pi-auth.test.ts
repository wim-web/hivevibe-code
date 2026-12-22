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
  await writeFile(path, "{}", { mode: 0o600 });
  await symlink(path, alias);

  const sdk = import.meta.resolve("@earendil-works/pi-coding-agent");
  const { FileAuthStorageBackend: PiAuth }: { FileAuthStorageBackend: typeof FileAuthStorageBackend } =
    await import(new URL("./core/auth-storage.js", sdk).href);
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const pi = new PiAuth(path).withLockAsync(async contents => {
    entered.resolve();
    await resume.promise;
    return { result: undefined, next: JSON.stringify({ ...JSON.parse(contents!), pi: { type: "api_key", key: "pi-fixture" } }) };
  });
  await Promise.race([entered.promise, pi]);
  const hvc = new FileAuthStorageBackend(alias).withLockAsync(contents => ({
    result: undefined,
    next: JSON.stringify({ ...JSON.parse(contents!), hvc: { type: "api_key", key: "hvc-fixture" } }),
  }));
  const blocked = await Promise.race([hvc.then(() => false), delay(60, true)]).finally(() => resume.resolve());
  await Promise.all([pi, hvc]);
  assert(blocked);

  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), {
    pi: { type: "api_key", key: "pi-fixture" },
    hvc: { type: "api_key", key: "hvc-fixture" },
  });
  assert.deepEqual(await readFile(alias), await readFile(path));
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.deepEqual((await readdir(root)).sort(), ["alias.json", "auth.json"]);
});
