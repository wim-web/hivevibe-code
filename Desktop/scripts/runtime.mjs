import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { addNodeNotice } from "./notices.mjs";

export function electronBundle(desktop) {
  const app = join(desktop, "node_modules/electron/dist/Electron.app");
  if (!existsSync(app)) {
    execFileSync(process.execPath, [join(desktop, "node_modules/electron/install.js")], {stdio: "inherit"});
  }
  if (!existsSync(app)) throw new Error("The pinned Electron.app could not be installed.");
  return app;
}

export function compileLauncher(desktop, launcher, contents) {
  const frameworks = join(contents ?? join(electronBundle(desktop), "Contents"), "Frameworks");
  mkdirSync(dirname(launcher), {recursive: true});
  execFileSync("/usr/bin/clang++", [
    "-std=c++17", "-Os", "-mmacosx-version-min=14.0", "-arch", process.arch === "x64" ? "x86_64" : process.arch,
    join(desktop, "native/runtime.cc"), "-F", frameworks, "-framework", "Electron Framework",
    "-Xlinker", "-rpath", "-Xlinker", "@executable_path/" + relative(realpathSync(dirname(launcher)), realpathSync(frameworks)),
    "-o", launcher,
  ]);
}

// Both npm start and the packaged app run the same stdio workers. Keep the
// basename "node" for CLIs using "#!/usr/bin/env node" next to process.execPath.
export function buildRuntime(desktop, contents) {
  const output = contents ?? join(desktop, "dist");
  const launcher = join(output, "Helpers/node");
  compileLauncher(desktop, launcher, contents);
  const version = execFileSync(launcher, ["-p", "process.versions.node"], {encoding: "utf8"}).trim();
  const license = join(desktop, "node_modules/electron/dist/LICENSES.chromium.html");
  const notices = contents ? join(contents, "Resources/ThirdPartyNotices.json") : join(output, "ThirdPartyNotices.json");
  addNodeNotice(notices, license, version);
  return launcher;
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildRuntime(fileURLToPath(new URL("..", import.meta.url)));
}
