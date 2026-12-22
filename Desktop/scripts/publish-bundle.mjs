import childProcess, { execFileSync } from "node:child_process";
import fs, { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";

function existingBundle(target, { name, bundleID }) {
  const stat = lstatSync(target, { throwIfNoEntry: false });
  if (!stat) return false;
  const plist = join(target, "Contents/Info.plist");
  if (!stat.isDirectory() ||
      execFileSync("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", plist], {encoding: "utf8"}).trim() !== bundleID) {
    throw new Error(`Cannot replace a different bundle at ${target}.`);
  }
  const binary = join(realpathSync(target), "Contents/MacOS", name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const {status, error} = childProcess.spawnSync("/usr/bin/pgrep", ["-f", `^${binary}( |$)`]);
  if (status === 0) throw new Error(`Ask the user to quit ${name}, then retry.`);
  if (status !== 1) throw error ?? new Error(`Cannot determine whether ${name} is running.`);
  return true;
}

export async function publishBundle(output, bundle, prepare) {
  mkdirSync(output, {recursive: true});
  const target = join(output, bundle.name + ".app");
  const work = mkdtempSync(join(output, ".hivevibe-"));
  const previous = join(work, "previous.app");
  let keepBackup = false;
  try {
    const app = await prepare(work);
    if (existingBundle(target, bundle)) {
      fs.renameSync(target, previous);
      keepBackup = true;
    }
    try {
      fs.renameSync(app, target);
      keepBackup = false;
      return target;
    } catch (error) {
      if (!keepBackup) throw error;
      try {
        fs.renameSync(previous, target);
        keepBackup = false;
      } catch (restoreError) {
        throw new AggregateError([error, restoreError], `Previous bundle kept at ${previous}.`);
      }
      throw error;
    }
  } finally {
    if (!keepBackup) rmSync(work, {recursive: true, force: true});
  }
}
