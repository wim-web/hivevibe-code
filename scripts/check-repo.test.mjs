import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { checkRepo } from "./check-repo.mjs";

function check(t, scripts) {
  const root = mkdtempSync(join(tmpdir(), "hvc-check-repo-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, source] of Object.entries(scripts)) {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, Array.isArray(source) ? source.join("\n") : source);
  }
  return checkRepo(root);
}

const guard = 'import { requireDedicatedDesktop } from "./fixtures/desktop-session.mjs";';
const call = "requireDedicatedDesktop();";
const drive = "execFileSync(ax, []);";

function expectGuardErrors(t, scripts) {
  const errors = check(t, scripts);
  assert.deepEqual(errors.map(error => error.split(":")[0]).sort(), Object.keys(scripts).sort());
  for (const error of errors) assert.match(error, /requireDedicatedDesktop/);
}

test("only a real guard call before any work protects the desktop", t => {
  expectGuardErrors(t, {
    "scripts/late.mjs": [guard, drive, call],
    "scripts/conditional.mjs": [guard, "if (enabled)", call, drive],
    "scripts/nested.mjs": [guard, "function protect() {", call, "}", drive],
    "scripts/string.mjs": ["const example = `", guard, call, "`;", drive],
    "scripts/wrong.mjs": [guard.replace("fixtures", "other"), call, drive],
    "scripts/type.ts": [guard.replace("import", "import type"), call, drive],
    "scripts/fake.mjs": ["function requireDedicatedDesktop() {}", call, drive],
    "scripts/unused.mjs": [guard, "probe();"],
  });
});

test("finds unguarded desktop commands in nested scripts and tests", t => {
  expectGuardErrors(t, {
    "scripts/ui/open.js": 'spawn("open", ["-a", name]);',
    "Desktop/scripts/probe.ts": 'import electron from "electron"; spawn(electron, ["."]);',
    "Remote/test/phone.test.tsx": 'execSync("osascript -e " + command);',
    "Server/ui.test.ts": "childProcess.execFile(driver, []);",
    "scripts/launch.mts": "_electron.launch();",
    "scripts/alias.mjs": 'import { spawn as start } from "node:child_process"; start("electron", ["."]);',
    "scripts/tool.mjs": 'const tool = "open"; execFileSync(tool, [target]);',
    "scripts/cli.cjs": 'require("child_process").execSync("npx electron .");',
  });
});

test("a script cannot grant itself or its children a dedicated desktop", t => {
  expectGuardErrors(t, {
    "scripts/write.mjs": 'process.env.TNCODE_TEST_DESKTOP = "dedicated";',
    "scripts/brackets.ts": 'process.env["TNCODE_TEST_DESKTOP"] = value;',
    "scripts/child.mjs": 'spawn(node, args, {env: {TNCODE_TEST_DESKTOP: "dedicated"}});',
    "scripts/env.mjs": 'execFileSync("/usr/bin/env", ["TNCODE_TEST_DESKTOP=dedicated", node, file]);',
    "scripts/shell.mjs": 'execSync("TNCODE_TEST_DESKTOP=dedicated node ui.mjs");',
  });
  assert.deepEqual(check(t, {
    "scripts/read.mjs": "const mode = process.env.TNCODE_TEST_DESKTOP;",
    "scripts/destructure.mjs": "const {TNCODE_TEST_DESKTOP} = process.env;",
  }), []);
});

test("accepts guarded scripts and ignores headless operations", t => {
  assert.deepEqual(check(t, {
    "scripts/valid.mjs": ["#!/usr/bin/env node", guard, "import fs from 'node:fs';", call, drive],
    "scripts/alias.mjs": [guard.replace("Desktop }", "Desktop as protect }"), "protect();", drive],
    "Desktop/scripts/ui/valid.ts": [
      guard.replace("./fixtures", "../../../scripts/fixtures"),
      "requireDedicatedDesktop(\n);",
      'spawn("open", [target]);',
    ],
    "scripts/server.mjs": '// execFileSync(ax)\nspawn(process.execPath, ["worker.ts"]);',
    "Desktop/test/window.test.ts": 'import type { BrowserWindow } from "electron"; const status = "open";',
  }), []);
});
