import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** Compiles the app's clone helper into a folder and returns its path. */
export function compileClone(folder: string) {
  const program = join(folder, "clone");
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { compileClone } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, "../scripts/runtime.mjs")).href)};
    compileClone(process.argv[1], process.argv[2]);
  `, join(import.meta.dirname, ".."), program], { stdio: "pipe" });
  return program;
}
