import assert from "node:assert/strict";
import { readdirSync } from "node:fs";

export function serverRuntimeFiles(serverDir) {
  const files = readdirSync(serverDir)
    .filter(name => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .sort();
  assert(files.includes("worker.ts"), `Expected worker.ts in ${serverDir}.`);
  return files;
}

export function serverTestFiles(serverDir) {
  const files = readdirSync(serverDir)
    .filter(name => name.endsWith(".test.ts"))
    .sort();
  assert(files.length > 0, `Expected Server/*.test.ts files in ${serverDir}.`);
  return files;
}
