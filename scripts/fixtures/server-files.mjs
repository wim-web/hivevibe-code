import assert from "node:assert/strict";
import { readdirSync } from "node:fs";

export function serverRuntimeFiles(serverDir) {
  const files = readdirSync(serverDir)
    .filter(name => name.endsWith(".mjs") && !name.endsWith(".test.mjs"))
    .sort();
  assert(files.includes("worker.mjs"), `Expected worker.mjs in ${serverDir}.`);
  return files;
}

export function serverTestFiles(serverDir) {
  const files = readdirSync(serverDir)
    .filter(name => name.endsWith(".test.mjs"))
    .sort();
  assert(files.length > 0, `Expected Server/*.test.mjs files in ${serverDir}.`);
  return files;
}
