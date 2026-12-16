import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import { serviceID } from "../src/keychain/protocol.ts";
import { previewID } from "../src/update/release.ts";
import { signClient, signingIdentity, signingTool, signMacApp } from "./keychain.mjs";
import { compileLauncher } from "./runtime.mjs";

const root = mkdtempSync(join(tmpdir(), "hvc-xpc-"));
const desktop = fileURLToPath(new URL("..", import.meta.url));
const account = "hvc-test-" + randomUUID();
const service = app => join(app, "Contents/XPCServices", serviceID + ".xpc");

function build(version, identity, rcodesign) {
  const staging = join(root, String(version));
  const app = join(staging, "Fixture.app");
  const contents = join(app, "Contents");
  compileLauncher(desktop, join(contents, "MacOS/Probe"));
  writeFileSync(join(contents, "Info.plist"), `<plist version="1.0"><dict>
    <key>CFBundleIdentifier</key><string>${previewID}</string>
    <key>CFBundleExecutable</key><string>Probe</string>
    <key>CFBundlePackageType</key><string>APPL</string>
    <key>CFBundleVersion</key><string>${version}</string>
    <key>LSBackgroundOnly</key><true/>
  </dict></plist>`);
  for (const name of ["koffi", "@koromix/koffi-darwin-" + process.arch]) {
    cpSync(join(desktop, "node_modules", name), join(contents, "Resources/node_modules", name), {recursive: true});
  }
  buildSync({
    absWorkingDir: desktop, entryPoints: ["test/keychain-probe.ts"], platform: "node",
    external: ["koffi", "@napi-rs/keyring"], bundle: true, outfile: join(contents, "Resources/probe.cjs"),
  });
  signMacApp({app, identity, rcodesign, staging, test: true});
  return app;
}

function hash(path) {
  const result = spawnSync("/usr/bin/codesign", ["-dvvv", path], {encoding: "utf8"});
  const digest = /^CDHash=(\w+)$/m.exec(result.stderr)?.[1];
  assert.ok(digest);
  return digest;
}

function run(app, op, name = op) {
  execFileSync(join(app, "Contents/MacOS/Probe"), [join(app, "Contents/Resources/probe.cjs"), op, account],
    {stdio: "inherit", timeout: 45000});
  console.log("PASS", name);
}

try {
  const identity = signingIdentity(join(root, "identity"));
  const tool = signingTool(root);
  const first = build(1, identity, tool);
  const second = build(2, identity, tool);
  assert.notEqual(hash(first), hash(second));
  assert.equal(hash(service(first)), hash(service(second)));
  console.log("PASS distinct clients, stable helper CDHash", hash(service(first)));
  try {
    run(first, "create");
    run(second, "upgrade");
    const changed = join(root, "2/Changed.app");
    cpSync(second, changed, {recursive: true});
    execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", service(changed)]);
    // Keep the outer signature valid so only the client's peer check can reject the helper.
    signClient({app: changed, identity, rcodesign: tool, staging: root});
    run(changed, "reject", "reject independently re-signed helper");
    writeFileSync(join(second, "Contents/Resources/probe.cjs"), "\n", {flag: "a"});
    run(second, "reject", "reject modified JavaScript");
    execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", second]);
    run(second, "reject", "reject independently re-signed client");
  } finally { run(first, "remove"); }
} finally { rmSync(root, {recursive: true, force: true}); }
