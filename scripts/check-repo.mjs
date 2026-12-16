import { globSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";

const usage = `Usage: node scripts/check-repo.mjs [--root PATH]
Runs fast static repository checks that enforce project invariants.
Wired into scripts/verify-headless.mjs and CI.`;

function stripJSComments(source) {
  let out = "";
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    if (ch === "/" && source[i + 1] === "/") {
      while (i < n && source[i] !== "\n") {
        out += " ";
        i += 1;
      }
    } else if (ch === "/" && source[i + 1] === "*") {
      out += "  ";
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) {
        out += source[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      if (i < n) {
        out += "  ";
        i += 2;
      }
    } else if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < n && source[i] !== quote) {
        if (source[i] === "\\" && i + 1 < n) {
          out += source.slice(i, i + 2);
          i += 2;
        } else {
          out += source[i];
          i += 1;
        }
      }
      if (i < n) {
        out += source[i];
        i += 1;
      }
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

function checkDesktopScripts(root, errors) {
  const dir = join(root, "scripts");
  const appOrDesktopRe = /Contents\/MacOS\/HiveVibe Code|HiveVibe Code(?: Preview)?\.app|\/usr\/bin\/open\b|AXUIElement|\bexecFileSync\(\s*(?:ax|driver)\b|\brun\(\s*ax\b|\bexec\(\s*driver\b/;

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".mjs") || entry.name === "check-repo.mjs") continue;
    const fullPath = join(dir, entry.name);
    const cleaned = stripJSComments(readFileSync(fullPath, "utf8"));
    if (!appOrDesktopRe.test(cleaned)) continue;

    const importsGuard = /import\s*\{[^}]*\brequireDedicatedDesktop\b[^}]*\}\s*from\s*["']\.\/fixtures\/desktop-session\.mjs["']/.test(cleaned);
    const unconditionalCall = /^requireDedicatedDesktop\(\s*\)\s*;?\s*$/m.test(cleaned);
    if (!importsGuard || !unconditionalCall) {
      errors.push(
        `${relative(root, fullPath)}: macOS UI scripts must import requireDedicatedDesktop from scripts/fixtures/desktop-session.mjs and call it at the top level.`
      );
    }
  }
}

export function checkRepo(root = resolve(import.meta.dirname, "..")) {
  const errors = [];
  checkDesktopScripts(root, errors);
  for (const path of globSync("Server/*/**/*.ts", { cwd: root, exclude: ["Server/node_modules/**"] })) {
    if (dirname(path) === "Server/fixtures" && !path.endsWith(".test.ts")) continue;
    errors.push(`${path}: put runtime and *.test.ts files directly in Server/ and test helpers in Server/fixtures/.`);
  }
  return errors;
}

if (import.meta.url === `file://${process.argv[1]}` || basename(process.argv[1] ?? "") === "check-repo.mjs") {
  const args = process.argv.slice(2);
  let root = resolve(import.meta.dirname, "..");
  if (args.includes("--help") || args.includes("-h")) {
    console.log(usage);
    process.exit(0);
  }
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--root" && args[i + 1]) {
      root = resolve(args[i + 1]);
      i += 1;
    } else {
      console.error(usage);
      process.exit(2);
    }
  }
  const errors = checkRepo(root);
  if (errors.length > 0) {
    console.error(`Repository invariant check failed (${errors.length} issue${errors.length === 1 ? "" : "s"}):`);
    for (const error of errors) console.error(`- ${error}`);
    process.exit(1);
  }
  console.log("Repository invariant checks passed.");
}
