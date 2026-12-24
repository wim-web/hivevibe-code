import { fixturePi } from "../scripts/fixtures/pi-cli.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { piKeychainCommand } from "./pi-key-reference.ts";

const helper = fileURLToPath(new URL("./pi-key-share.ts", import.meta.url));
const service = "com.hivevibe.code.model-key";

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "hvc-pi-key-share-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "auth.json");
  async function request(action: "share" | "unshare", provider: string | undefined, account: string) {
    const child = spawn(process.execPath, [helper], {
      env: { HVC_PI_BINARY: fixturePi({ directory }).binary, HOME: directory, HVC_LOGIN_DIR: directory, PATH: "/usr/bin:/bin" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
    child.stdin.end(JSON.stringify({ type: "piKeyShare", action, provider, service, account }) + "\n");
    assert.equal((await once(child, "close"))[0], 0);
    const { type, status } = JSON.parse(output);
    assert.equal(type, "piKeyShare");
    return status;
  }
  return { directory, path, request, read: async () => JSON.parse(await readFile(path, "utf8")) };
}

test("creates owner-only auth.json and keeps concurrent edits", async t => {
  const { path, read, request } = await fixture(t);
  assert.deepEqual(await Promise.all([
    request("share", "openai", "openai"),
    request("share", "anthropic", "anthropic"),
  ]), ["ok", "ok"]);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.deepEqual(await read(), {
    openai: { type: "api_key", key: piKeychainCommand(service, "openai") },
    anthropic: { type: "api_key", key: piKeychainCommand(service, "anthropic") },
  });
});

test("shares a custom key under its original Pi id and checks the configured endpoint", async t => {
  const { directory, path, read, request } = await fixture(t);
  const provider = "my.gateway";
  const endpoint = "https://custom.example/v1";
  const account = "pi-key:custom-" + createHash("sha256").update(provider + "\0" + endpoint).digest("hex").slice(0, 32);
  const other = { type: "api_key", key: "!untrusted-placeholder", future: { preserve: true } };
  await writeFile(path, JSON.stringify({ other }));
  const configure = (baseUrl: string) => writeFile(join(directory, "models.json"), JSON.stringify({
    providers: { [provider]: { baseUrl, api: "openai-completions", models: [{ id: "fixture" }] } },
  }));

  await configure("https://changed.example/v1");
  assert.equal(await request("share", provider, account), "unavailable");
  assert.deepEqual(await read(), { other });
  await configure(endpoint);
  assert.equal(await request("share", provider, account), "ok");
  assert.deepEqual(await read(), {
    other, [provider]: { type: "api_key", key: piKeychainCommand(service, account) },
  });
  await configure("https://changed-again.example/v1");
  assert.equal(await request("unshare", undefined, account), "ok");
  assert.deepEqual(await read(), { other });
});

test("refuses malformed auth without replacing it and refuses command interpolation", async t => {
  const { path, request } = await fixture(t);
  const current = '{ "openai": ';
  await writeFile(path, current);
  assert.equal(await request("share", "openai", "openai"), "unavailable");
  assert.equal(await readFile(path, "utf8"), current);
  assert.equal(piKeychainCommand(service + " ; dummy", "openai"), undefined);
  assert.equal(piKeychainCommand("dev.hivevibe.code.model-key", "openai"), undefined);
  assert.equal(piKeychainCommand(service, "pi-key:`dummy`"), undefined);
});
