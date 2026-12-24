import assert from "node:assert/strict";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { existsSync, globSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archives, releaseBuild } from "./release.mjs";
import { signingIdentity } from "./keychain.mjs";
import { asset, product } from "../src/update/release.ts";
import { launchInstaller, stageArchive, verifyBundle } from "../src/update/installer.ts";

const root = mkdtempSync(join(tmpdir(), "hvc-release-"));
try {
  const dir = join(root, "identity");
  const {fingerprint} = signingIdentity(dir);
  const certificate = join(dir, "identity.p12");
  const password = join(dir, "password");
  writeFileSync(password, "fixture", {mode: 0o600});
  execFileSync("/usr/bin/openssl", ["pkcs12", "-export", "-out", certificate,
    "-inkey", join(dir, "signing.key"), "-in", join(dir, "signing.crt"), "-passout", "file:" + password]);
  const build = releaseBuild();
  const output = join(root, "release");
  const app = await archives(output, {fingerprint, args: ["--p12-file", certificate, "--p12-password-file", password]}, build);
  const archive = join(output, asset);
  const documents = execFileSync("/usr/bin/plutil", ["-extract", "CFBundleDocumentTypes", "json", "-o", "-",
    join(app, "Contents", "Info.plist")], { encoding: "utf8" });
  assert.deepEqual(JSON.parse(documents)[0].LSItemContentTypes, ["public.png", "public.jpeg"]);
  assert.deepEqual(readdirSync(output).filter(name => name.endsWith(".zip")), [asset]);
  assert.deepEqual(await verifyBundle(app, build.version, fingerprint), build);
  assert.deepEqual(globSync("**/node_modules/@{earendil-works,mariozechner}/pi-*", {
    cwd: join(app, "Contents/Resources"),
  }), [], "The released app must use an external Pi CLI.");
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    await import("./pi-providers.ts");
    await import("./pi-extension.ts");
    await import("./mcp-server.ts");
  `], { cwd: join(app, "Contents/Resources/Server") });
  await assert.rejects(verifyBundle(app, build.version));
  await assert.rejects(verifyBundle(app, "2020.01.01-1111111", fingerprint));
  console.log("PASS release metadata, P12 signing, reject wrong signer and wrong version");

  const target = join(root, product + ".app");
  mkdirSync(target);
  writeFileSync(join(target, "previous"), "previous");
  const stage = await stageArchive(archive, target, build.version, fingerprint);
  const install = async opener => {
    // The probe never launches a GUI. Its old bundle and both replacements live under root.
    const [code] = await once(launchInstaller(stage, 2147483647, opener, fingerprint), "exit");
    return code;
  };
  assert.equal(await install("/usr/bin/false"), 1);
  assert.equal(readFileSync(join(target, "previous"), "utf8"), "previous");
  assert(existsSync(join(stage.work, "failed.app")));
  console.log("PASS rollback on launch failure");
  const next = await stageArchive(archive, target, build.version, fingerprint);
  const [code] = await once(launchInstaller(next, 2147483647, "/usr/bin/true", fingerprint), "exit");
  assert.equal(code, 0);
  assert.deepEqual(await verifyBundle(target, build.version, fingerprint), build);
  assert(!existsSync(join(target, "previous")));
  console.log("PASS archived update and same-volume replacement", build.version);
} finally {
  rmSync(root, {recursive: true, force: true});
}
