import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const server = resolve(import.meta.dirname, "../../Server");
const packagePath = "node_modules/@earendil-works/pi-coding-agent";
const packageDir = join(server, packagePath);
const cli = join(packageDir, "dist/bundle/cli.js");
const readJSON = path => JSON.parse(readFileSync(path, "utf8"));
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";

export function fixturePi({ directory, preload, env = {} }) {
  const manifest = join(packageDir, "package.json");
  const locked = readJSON(join(server, "package-lock.json")).packages[packagePath].version;
  const install = "Install the pinned Pi CLI fixture with npm --prefix Server ci --ignore-scripts --omit=optional --omit=peer.";
  assert(existsSync(cli) && existsSync(manifest), install);
  const { version } = readJSON(manifest);
  assert.equal(version, locked, install);

  // The normal executable resolver rejects programs in Git checkouts. The fixture owns this launcher.
  const binary = join(mkdtempSync(join(realpathSync(directory), "pi-cli-")), "pi");
  const exports = Object.entries(env).map(([key, value]) => {
    assert.match(key, /^[A-Za-z_][A-Za-z0-9_]*$/);
    return "export " + key + "=" + quote(value);
  });
  const command = [process.execPath, ...(preload ? ["--import", preload] : []), cli].map(quote).join(" ");
  writeFileSync(binary, ["#!/bin/sh", ...exports, 'exec ' + command + ' "$@"', ""].join("\n"), { mode: 0o700 });
  return { binary, version, packageDir };
}
