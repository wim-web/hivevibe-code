import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { asset, releaseSigner } from "../src/update/release.ts";
import { packageMac } from "./package-mac.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const git = (...args) => execFileSync("/usr/bin/git", args, {cwd: root, encoding: "utf8"}).trim();

export function releaseBuild() {
  const [commit, time, date] = git("show", "-s", "--format=%H %ct %cd", "--date=format:%Y.%m.%d", "HEAD").split(" ");
  return {commit, time: Number(time), version: date + "-" + commit.slice(0, 7)};
}

export async function archives(output, identity, release = releaseBuild()) {
  const app = await packageMac(root, {release, identity, output});
  const folder = mkdtempSync(join(output, ".archive-"));
  try {
    const archive = join(folder, asset);
    execFileSync("/usr/bin/ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", app, archive]);
    renameSync(archive, join(output, asset));
  } finally { rmSync(folder, {recursive: true, force: true}); }
  return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const output = join(root, "dist/release");
  mkdirSync(output, {recursive: true});
  const dir = process.argv[2];
  if (!dir || !process.env.GITHUB_SHA || process.env.GITHUB_SHA !== git("rev-parse", "HEAD")) {
    throw new Error("Missing release identity or mismatched checkout.");
  }
  // Signing and verification both pin the existing distribution certificate.
  const identity = { fingerprint: releaseSigner, args: ["--p12-file", join(dir, "identity.p12"),
    "--p12-password-file", join(dir, "password")] };
  await archives(output, identity);
}
