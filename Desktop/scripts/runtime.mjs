import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

export function electronBundle(desktop) {
  const app = join(desktop, "node_modules/electron/dist/Electron.app");
  if (!existsSync(app)) {
    execFileSync(process.execPath, [join(desktop, "node_modules/electron/install.js")], {stdio: "inherit"});
  }
  if (!existsSync(app)) throw new Error("The pinned Electron.app could not be installed.");
  return app;
}

function compile(source, output, args = []) {
  mkdirSync(dirname(output), {recursive: true});
  execFileSync("/usr/bin/clang++", [
    "-std=c++17", "-Os", "-mmacosx-version-min=14.0", "-arch", process.arch === "x64" ? "x86_64" : process.arch,
    source, ...args, "-o", output,
  ]);
}

export function compileClone(desktop, output) {
  compile(join(desktop, "native/clone.cc"), output);
}

export function compileLauncher(desktop, launcher, contents) {
  const frameworks = join(contents ?? join(electronBundle(desktop), "Contents"), "Frameworks");
  mkdirSync(dirname(launcher), {recursive: true});
  compile(join(desktop, "native/runtime.cc"), launcher, ["-F", frameworks, "-framework", "Electron Framework",
    "-Xlinker", "-rpath", "-Xlinker", "@executable_path/" + relative(realpathSync(dirname(launcher)), realpathSync(frameworks)),
  ]);
}

// Both npm start and the packaged app run the same stdio workers. Keep the
// basename "node" for CLIs using "#!/usr/bin/env node" next to process.execPath.
export function buildRuntime(desktop, contents) {
  const output = contents ?? join(desktop, "dist");
  const helpers = { node: join(output, "Helpers/node"), clone: join(output, "Helpers/clone") };
  compileLauncher(desktop, helpers.node, contents);
  compileClone(desktop, helpers.clone);
  return helpers;
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildRuntime(fileURLToPath(new URL("..", import.meta.url)));
}
