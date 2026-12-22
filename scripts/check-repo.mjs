import { globSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";

const { parseSync, Visitor } = createRequire(new URL("../Desktop/package.json", import.meta.url))("vite");

const usage = `Usage: node scripts/check-repo.mjs [--root PATH]
Runs fast static repository checks that enforce project invariants.
Wired into scripts/verify-headless.mjs and CI.`;

function guarded(body, guard) {
  const first = body.find(node => node.type !== "ImportDeclaration" && !node.directive);
  const call = first?.expression;
  return first?.type === "ExpressionStatement" && call.type === "CallExpression" &&
    call.callee.type === "Identifier" && !call.optional && !call.arguments.length &&
    guard.specifiers.some(spec => spec.type === "ImportSpecifier" && spec.importKind !== "type" &&
      spec.imported.name === "requireDedicatedDesktop" && spec.local.name === call.callee.name);
}

function desktopCommand(node) {
  while (node?.type === "BinaryExpression" && node.operator === "+") node = node.left;
  const text = node?.value ?? node?.quasis?.[0].value.cooked;
  return typeof text === "string" &&
    /^(?:.*\/)?(?:open|osascript|screencapture|cliclick|(?:npx )?electron)(?:\s|$)|(?:^|\/)Electron$/.test(text);
}

function desktopAccess(program) {
  const desktopPath = /Contents\/MacOS\/HiveVibe Code|HiveVibe Code(?: Preview)?\.app|\/usr\/bin\/(?:open|osascript|screencapture)\b|AXUIElement/;
  const launcher = /^(?:exec(?:File)?|spawn|run|execa)(?:Sync)?$/;
  const aliases = new Set();
  const commands = new Set(["ax", "driver", "electron"]);
  let found = false;
  let bypass = false;
  const desktopFlag = key => (key?.name ?? key?.value) === "TNCODE_TEST_DESKTOP";
  new Visitor({
    AssignmentExpression({left}) {
      if (desktopFlag(left.property)) bypass = true;
    },
    ObjectExpression({properties}) {
      if (properties.some(entry => desktopFlag(entry.key))) bypass = true;
    },
    ImportDeclaration(node) {
      if (node.importKind === "type") return;
      if (node.source.value === "electron" &&
          (!node.specifiers.length || node.specifiers.some(spec => spec.importKind !== "type"))) found = true;
      if (/^(node:)?child_process$/.test(node.source.value)) {
        for (const spec of node.specifiers) {
          if (launcher.test(spec.imported?.name)) aliases.add(spec.local.name);
        }
      }
    },
    ImportExpression(node) {
      if (node.source.value === "electron") found = true;
    },
    VariableDeclarator({ id, init }) {
      if (id.type === "Identifier" && desktopCommand(init)) commands.add(id.name);
    },
    Identifier(node) {
      if (/^AXUIElement/.test(node.name)) found = true;
    },
    Literal(node) {
      if (typeof node.value === "string" && desktopPath.test(node.value)) found = true;
    },
    TemplateElement(node) {
      if (desktopPath.test(node.value.cooked)) found = true;
    },
    CallExpression({ callee, arguments: [command, args] }) {
      const name = callee.name ?? callee.property?.name;
      if (name === "require" && command?.value === "electron") found = true;
      if (name === "launch" && /^(?:_?electron|electronLauncher)$/.test(callee.object?.name)) found = true;
      if (launcher.test(name) || aliases.has(name)) {
        const setsFlag = arg => /\bTNCODE_TEST_DESKTOP=/.test(arg?.value ?? arg?.quasis?.[0].value.cooked);
        if (setsFlag(command) || args?.elements?.some(setsFlag)) bypass = true;
        if (commands.has(command?.name) || desktopCommand(command)) found = true;
      }
    },
  }).visit(program);
  return {found, bypass};
}

function checkDesktopScripts(root, errors) {
  const ext = ".{js,mjs,cjs,jsx,ts,mts,cts,tsx}";
  const files = globSync(["**/{scripts,test,tests,__tests__}/**/*" + ext, "**/*.{test,spec}" + ext, "**/verify-*" + ext], {
    cwd: root, exclude: ["**/node_modules/**", "**/dist/**"],
  });
  for (const file of files) {
    const path = join(root, file);
    const { program, errors: syntaxErrors } = parseSync(file, readFileSync(path, "utf8"));
    if (syntaxErrors.length) {
      errors.push(file + ": " + syntaxErrors[0].message);
      continue;
    }
    const guard = program.body.find(node => node.type === "ImportDeclaration" && node.importKind !== "type" &&
      node.source.value.startsWith(".") &&
      resolve(dirname(path), node.source.value) === resolve(root, "scripts/fixtures/desktop-session.mjs"));
    const {found, bypass} = desktopAccess(program);
    if (bypass) {
      errors.push(file + ": leave TNCODE_TEST_DESKTOP to the desktop operator and use requireDedicatedDesktop().");
    } else if (guard ? !guarded(program.body, guard) : found) {
      errors.push(file + ": import requireDedicatedDesktop from scripts/fixtures/desktop-session.mjs " +
        "and call requireDedicatedDesktop() as the first statement after imports.");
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
