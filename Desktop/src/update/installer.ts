import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { requirement, serviceID } from "../keychain/protocol.ts";
import { product, releaseID, releaseSigner, validBuild, type Build } from "./release.ts";

const run = promisify(execFile);

export async function verifyBundle(app: string, version: string, signer = releaseSigner) {
  if (!(await lstat(app)).isDirectory()) throw new Error("Invalid application bundle.");
  const rule = requirement(releaseID, signer) + ` and info[HVCKeychainService] = "${serviceID}"`;
  await run("/usr/bin/codesign", ["--verify", "--strict", "--deep", "-R=" + rule, app]);
  await run("/usr/bin/codesign", ["--verify", "--strict", "-R=" + requirement(serviceID, signer),
    join(app, "Contents/XPCServices", serviceID + ".xpc")]);
  const {stdout} = await run("/usr/bin/plutil", ["-convert", "json", "-o", "-", join(app, "Contents/Info.plist")]);
  const info = JSON.parse(stdout);
  const build: Build = JSON.parse(await readFile(join(app, "Contents/Resources/release.json"), "utf8"));
  if (!validBuild(build) || build.version !== version || info.CFBundleShortVersionString !== version ||
      info.CFBundleIdentifier !== releaseID || info.HVCCommit !== build.commit ||
      info.HVCCommitTime !== build.time || info.HVCKeychainSigner !== signer) {
    throw new Error("Invalid release version or identity.");
  }
  return build;
}

export async function stageArchive(zip: string, target: string, version: string, signer = releaseSigner) {
  const parent = dirname(target);
  if (target.includes("/AppTranslocation/") || !basename(target).endsWith(".app") ||
      !(await lstat(target)).isDirectory()) throw new Error("Move the app to a writable Applications folder.");
  await access(parent, constants.W_OK);
  const work = await mkdtemp(join(parent, ".hivevibe-update-"));
  try {
    const folder = join(work, "unpacked");
    await mkdir(folder);
    await run("/usr/bin/ditto", ["-x", "-k", zip, folder]);
    const app = join(folder, product + ".app");
    if (dirname(await realpath(app)) !== await realpath(folder)) throw new Error("Invalid update path.");
    await verifyBundle(app, version, signer);
    return {work, app, target, version};
  } catch (error) {
    await rm(work, {recursive: true, force: true});
    throw error;
  }
}

export type Staged = Awaited<ReturnType<typeof stageArchive>>;

// Separate process, same-volume renames. Only remove a backup after a successful
// launch request. If rollback fails, retain the backup for recovery.
const installScript = `
pid=$1 target=$2 next=$3 work=$4 opener=$5 rule=$6
tries=0
while kill -0 "$pid" 2>/dev/null; do
  tries=$((tries+1))
  [ "$tries" -le 600 ] || exit 1
  /bin/sleep 0.1
done
old="$work/previous.app"
if ! /usr/bin/codesign --verify --deep --strict -R="$rule" "$next" || ! /bin/mv "$target" "$old"; then
  "$opener" "$target"
  exit 1
fi
if /bin/mv "$next" "$target" && "$opener" "$target"; then
  /bin/rm -rf "$old"
  /bin/rmdir "$work/unpacked" "$work" 2>/dev/null || :
  exit 0
fi
if [ -e "$target" ]; then /bin/mv "$target" "$work/failed.app" || exit 1; fi
/bin/mv "$old" "$target" && "$opener" "$target"
exit 1
`;

export function launchInstaller(stage: Staged, pid = process.pid, opener = "/usr/bin/open", signer = releaseSigner) {
  const rule = requirement(releaseID, signer) + ` and info[CFBundleShortVersionString] = "${stage.version}"`;
  return spawn("/bin/sh", ["-c", installScript, "update", String(pid), stage.target, stage.app, stage.work, opener, rule],
    { detached: true, stdio: "ignore", cwd: "/", env: {PATH: "/usr/bin:/bin"} });
}
