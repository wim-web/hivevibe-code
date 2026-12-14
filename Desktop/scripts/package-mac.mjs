import { execFileSync, spawnSync } from "node:child_process";
import { accessSync, constants, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { flipFuses, FuseV1Options, FuseVersion } from "@electron/fuses";
import { product as appName, releaseID, validBuild } from "../src/update/release.ts";
import { appID } from "../src/keychain/protocol.ts";
import { signMacApp, signingIdentity, signingTool } from "./keychain.mjs";
import { buildRuntime, electronBundle } from "./runtime.mjs";
import { sidecarRuntimeFiles } from "../../scripts/fixtures/sidecar-files.mjs";
import { desktopRuntimePackages, nativePackages, sidecarRuntimePackages } from "./notices.mjs";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));

const entries = ["main.cjs", "preload.cjs", "file-analysis-worker.cjs", "history-worker.cjs", "ui"];
const readJSON = path => JSON.parse(readFileSync(path, "utf8"));
const command = (program, args) => execFileSync(program, args, { encoding: "utf8" });

function copy(source, destination, options) {
  mkdirSync(dirname(destination), { recursive: true });
  cpSync(source, destination, { recursive: true, verbatimSymlinks: true, ...options });
}

function copyPackages(root, destination, paths) {
  for (const path of paths) {
    const source = join(root, path);
    copy(source, join(destination, path), {
      filter(file) {
        const trail = relative(source, file).split("/");
        if (trail.some(part => /^(node_modules|__tests__|test|tests|\.git|\.github|\.cache)$/.test(part))) return false;
        if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(basename(file))) return false;
        const prebuilds = trail.indexOf("prebuilds");
        return prebuilds < 0 || prebuilds === trail.length - 1 || trail[prebuilds + 1] === `${process.platform}-${process.arch}`;
      },
    });
  }
}

export function stageRuntime({ repository = repositoryRoot, contents, release }) {
  const desktop = join(repository, "Desktop");
  const sidecar = join(repository, "Sidecar");
  const remoteDist = join(repository, "Remote/dist");
  const resources = join(contents, "Resources");
  const app = join(resources, "app");
  const packagedSidecar = join(resources, "Sidecar");
  const electron = join(desktop, "node_modules/electron/dist");
  const version = release?.version ?? readJSON(join(desktop, "package.json")).version;

  for (const entry of entries) copy(join(desktop, "dist", entry), join(app, "dist", entry));
  writeFileSync(join(app, "package.json"), `${JSON.stringify({
    name: release ? "hivevibe-code" : "hivevibe-code-preview", productName: appName, version, main: "dist/main.cjs",
  }, null, 2)}\n`);
  copyPackages(desktop, app, desktopRuntimePackages(desktop));

  for (const file of sidecarRuntimeFiles(sidecar)) copy(join(sidecar, file), join(packagedSidecar, file));
  copy(join(sidecar, "package.json"), join(packagedSidecar, "package.json"));
  copy(join(sidecar, "package-lock.json"), join(packagedSidecar, "package-lock.json"));
  copyPackages(sidecar, packagedSidecar, sidecarRuntimePackages(sidecar));

  for (const folder of ["server", "client"]) copy(join(remoteDist, folder), join(resources, "Remote", folder));
  copy(join(desktop, "dist/ThirdPartyNotices.json"), join(resources, "ThirdPartyNotices.json"));
  copy(join(electron, "LICENSES.chromium.html"), join(resources, "LICENSES.chromium.html"));
  return version;
}

function replacePlistFields(plist, strings) {
  for (const [key, value] of Object.entries(strings)) {
    command("/usr/bin/plutil", ["-replace", key, "-string", value, plist]);
  }
}

function setBundleIdentity(contents, version, bundleID, release) {
  const scheme = release ? "hvc" : "hvc-preview";
  const plist = join(contents, "Info.plist");
  const frameworks = join(contents, "Frameworks");
  const versionFields = { CFBundleShortVersionString: version, CFBundleVersion: release ? String(release.time) : version };
  replacePlistFields(plist, {
    CFBundleName: appName,
    CFBundleDisplayName: appName,
    CFBundleExecutable: appName,
    CFBundleIdentifier: bundleID,
    LSMinimumSystemVersion: "14.0",
    ...versionFields,
  });
  command("/usr/bin/plutil", ["-replace", "CFBundleURLTypes", "-json", JSON.stringify([{
    CFBundleURLName: `${bundleID}.thread-link`, CFBundleTypeRole: "Viewer", CFBundleURLSchemes: [scheme],
  }]), plist]);
  command("/usr/bin/plutil", ["-remove", "ElectronAsarIntegrity", plist]);
  if (release) {
    command("/usr/bin/plutil", ["-insert", "HVCCommit", "-string", release.commit, plist]);
    command("/usr/bin/plutil", ["-insert", "HVCCommitTime", "-integer", String(release.time), plist]);
    writeFileSync(join(contents, "Resources/release.json"), JSON.stringify(release));
  }
  rmSync(join(contents, "Resources/default_app.asar"));
  renameSync(join(contents, "MacOS/Electron"), join(contents, "MacOS", appName));

  for (const name of readdirSync(frameworks)) {
    const helper = /^Electron Helper(?: \((\w+)\))?\.app$/.exec(name);
    if (!helper) continue;
    const original = name.slice(0, -4);
    const displayName = original.replace(/^Electron/, appName);
    const helperContents = join(frameworks, name, "Contents");
    replacePlistFields(join(helperContents, "Info.plist"), {
      CFBundleName: displayName,
      CFBundleDisplayName: displayName,
      CFBundleExecutable: displayName,
      CFBundleIdentifier: `${bundleID}.helper${helper[1] ? `.${helper[1].toLowerCase()}` : ""}`,
      ...versionFields,
    });
    renameSync(join(helperContents, "MacOS", original), join(helperContents, "MacOS", displayName));
    renameSync(join(frameworks, name), join(frameworks, `${displayName}.app`));
  }
  command("/usr/bin/plutil", ["-lint", plist]);
}

function verifyRuntime(contents) {
  const resources = join(contents, "Resources");
  const app = join(resources, "app");
  const node = join(contents, "Helpers/node");
  for (const path of [
    ...entries.filter(entry => entry !== "ui").map(entry => `app/dist/${entry}`),
    "app/dist/ui/index.html", "Remote/server/server.js", "Sidecar/worker.mjs", "Sidecar/agent-worker.mjs",
    "Sidecar/package-lock.json", "ThirdPartyNotices.json", "LICENSES.chromium.html",
  ]) {
    if (!statSync(join(resources, path)).isFile()) throw new Error(`Expected a bundled file at ${path}.`);
  }
  for (const folder of ["app/dist/ui/assets", "app/dist/ui/pdfjs/cmaps", "app/dist/ui/pdfjs/standard_fonts", "app/dist/ui/pdfjs/wasm", "Remote/client/assets"]) {
    if (!readdirSync(join(resources, folder)).length) throw new Error(`Empty bundle directory ${folder}.`);
  }
  const noticeIDs = new Set(readJSON(join(resources, "ThirdPartyNotices.json")).map(entry => entry.id));
  if (!noticeIDs.has("node") || !noticeIDs.has("t3code") || ![...noticeIDs].some(id => id.startsWith("remote/"))) {
    throw new Error("Expected T3 Code and Remote notices. Build Remote before Desktop.");
  }
  accessSync(join(app, "node_modules/node-pty/prebuilds", `${process.platform}-${process.arch}`, "spawn-helper"), constants.X_OK);
  accessSync(join(contents, "MacOS", appName), constants.X_OK);
  accessSync(node, constants.X_OK);
  if (!command("/usr/bin/otool", ["-L", node]).includes("@rpath/Electron Framework.framework/Electron Framework")) {
    throw new Error("The Sidecar and Remote launcher must use the app's Electron Framework.");
  }

  command(node, ["--input-type=module", "-e", `
    import { realpathSync } from 'node:fs';
    import { createRequire } from 'node:module';
    import { join } from 'node:path';
    import { pathToFileURL } from 'node:url';
    const [app, sidecar, server, ...externals] = process.argv.slice(1);
    if (!process.versions.cldr || !new Intl.DateTimeFormat("ja-JP").format(0)) throw Error("Missing Electron ICU data");
    const require = createRequire(join(app, 'package.json'));
    const bundled = realpathSync(join(app, 'node_modules')) + '/';
    for (const name of externals) {
      if (!require.resolve(name).startsWith(bundled)) throw Error('Unbundled package ' + name);
      require(name);
    }
    await import(pathToFileURL(sidecar));
    await import(pathToFileURL(server));
  `, app, join(resources, "Sidecar/opencode-agent.mjs"), join(resources, "Remote/server/server.js"), ...nativePackages]);
}

function existingBundle(outputApp, bundleID) {
  if (!existsSync(outputApp)) return false;
  const plist = join(outputApp, "Contents/Info.plist");
  if (!lstatSync(outputApp).isDirectory() ||
      command("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", plist]).trim() !== bundleID) {
    throw new Error(`Cannot replace a different bundle at ${outputApp}.`);
  }
  const binary = join(outputApp, "Contents/MacOS", appName).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (spawnSync("/usr/bin/pgrep", ["-f", `^${binary}( |$)`]).status === 0) {
    throw new Error(`Quit ${appName} before rebuilding its bundle.`);
  }
  return true;
}

function installIcon(desktop, staging, contents) {
  const iconset = join(staging, "HiveVibe.iconset");
  mkdirSync(iconset);
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const pixels = String(size * scale);
      const file = "icon_" + size + "x" + size + (scale === 2 ? "@2x" : "") + ".png";
      command("/usr/bin/sips", ["-z", pixels, pixels, join(desktop, "assets/HiveVibe-Code-icon.png"), "--out", join(iconset, file)]);
    }
  }
  command("/usr/bin/iconutil", ["-c", "icns", iconset, "-o", join(contents, "Resources/electron.icns")]);
}

export async function packageMac(repository = repositoryRoot, {release, identity, output = join(repository, "dist")} = {}) {
  if (release && (!validBuild(release) || !identity)) throw new Error("Release metadata and signing identity are required.");
  const bundleID = release ? releaseID : appID;
  if (process.platform !== "darwin") throw new Error("package:mac requires macOS.");
  const desktop = join(repository, "Desktop");
  const electron = electronBundle(desktop);
  const arch = process.arch === "x64" ? "x86_64" : process.arch;
  command("/usr/bin/lipo", [join(electron, "Contents/MacOS/Electron"), "-verify_arch", arch]);

  mkdirSync(output, { recursive: true });
  const outputApp = join(output, `${appName}.app`);
  const staging = mkdtempSync(join(output, ".electron-package-"));
  const app = join(staging, `${appName}.app`);
  const contents = join(app, "Contents");
  const previous = join(staging, "previous.app");
  let preserveStaging = false;

  try {
    command("/usr/bin/ditto", ["--norsrc", "--noextattr", "--noqtn", electron, app]);
    const version = stageRuntime({ repository, contents, release });
    setBundleIdentity(contents, version, bundleID, release);
    installIcon(desktop, staging, contents);
    const node = buildRuntime(desktop, contents);
    await flipFuses(app, {
      version: FuseVersion.V1,
      [FuseV1Options.RunAsNode]: false,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
    });
    command("/usr/bin/codesign", ["--force", "--sign", "-", "--identifier", `${bundleID}.node`, node]);
    command("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", app]);
    signMacApp({ app, staging, rcodesign: signingTool(staging), bundleID, identity: identity ?? signingIdentity() });
    verifyRuntime(contents);

    if (existingBundle(outputApp, bundleID)) renameSync(outputApp, previous);
    try {
      renameSync(app, outputApp);
    } catch (error) {
      if (existsSync(previous)) {
        try {
          renameSync(previous, outputApp);
        } catch (restoreError) {
          preserveStaging = true;
          throw new AggregateError([error, restoreError], `Previous bundle kept at ${previous}.`);
        }
      }
      throw error;
    }
    console.log(outputApp);
    return outputApp;
  } finally {
    if (!preserveStaging) rmSync(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await packageMac();
