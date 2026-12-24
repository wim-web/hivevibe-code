import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const version = "1.11.0";
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";

// Exercise the published Node CLI (including --import for mock upstreams). Only extract
// its executable bundle and its extension loader into the disposable verification home.
export function prepareFixturePi(root) {
  function extract(spec, integrity, target, ...paths) {
    mkdirSync(target, { recursive: true });
    const archive = execFileSync("npm", ["pack", "--silent", "--prefer-offline", "--ignore-scripts", spec],
      { cwd: root, encoding: "utf8" }).trim();
    assert.equal(createHash("sha512").update(readFileSync(join(root, archive))).digest("base64"), integrity);
    execFileSync("/usr/bin/tar", ["-xzf", join(root, archive), "-C", target, "--strip-components=1", ...paths]);
  }
  const dir = join(root, "pi-fixture");
  extract("@earendil-works/pi-coding-agent@" + version,
    "fbrXgetaUwe5gn6rU4KUe5kzqZOzuupjmerbTNCa+0KPtkdJpVUkQEMC1WF93T1zT6qC+oOk961uUFKv24WbPA==",
    dir, "package/package.json", "package/dist/bundle");
  extract("jiti@2.7.0",
    "AC/7JofJvZGrrneWNaEnJeOLUx+JlGt7tNa0wZiRPT4MY1wmfKjt2+6O2p2uz2+skll8OZZmJMNqeke7kKbNgQ==",
    join(dir, "node_modules/jiti"));
  return join(dir, "dist/bundle/cli.js");
}

// The full suite provisions once. Individual test files can also run directly.
let standaloneCli;
export function fixtureCli() {
  if (process.env.HVC_TEST_PI_CLI) return process.env.HVC_TEST_PI_CLI;
  if (!standaloneCli) {
    const root = mkdtempSync(join(tmpdir(), "hvc-test-pi-"));
    process.once("exit", () => rmSync(root, { recursive: true, force: true }));
    standaloneCli = prepareFixturePi(root);
  }
  return standaloneCli;
}

export function fixturePi({ directory, preload, env = {} }) {
  const cli = fixtureCli();
  // The normal executable resolver rejects programs in Git checkouts. The fixture owns this launcher.
  const binary = join(mkdtempSync(join(realpathSync(directory), "pi-cli-")), "pi");
  const exports = Object.entries(env).map(([key, value]) => {
    assert.match(key, /^[A-Za-z_][A-Za-z0-9_]*$/);
    return "export " + key + "=" + quote(value);
  });
  const command = [process.execPath, ...(preload ? ["--import", preload] : []), cli].map(quote).join(" ");
  writeFileSync(binary, ["#!/bin/sh", ...exports, 'exec ' + command + ' "$@"', ""].join("\n"), { mode: 0o700 });
  return { binary, version };
}
