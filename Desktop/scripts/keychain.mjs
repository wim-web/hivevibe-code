import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, X509Certificate } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import { requirement, serviceID } from "../src/keychain/protocol.ts";
import { previewID } from "../src/update/release.ts";

const desktop = fileURLToPath(new URL("..", import.meta.url));
const command = (program, args, options) => execFileSync(program, args, {stdio: "pipe", ...options});
const servicePath = `Contents/XPCServices/${serviceID}.xpc`;

// Same archive and digest as the release workflow. Only extract a verified archive.
export function signingTool(staging) {
  if (process.env.HVC_RCODESIGN) return process.env.HVC_RCODESIGN;
  if (process.arch !== "arm64") return "rcodesign";
  const archive = "apple-codesign-0.29.0-aarch64-apple-darwin";
  const cache = join(desktop, "../.build", archive + ".tar.gz");
  if (!existsSync(cache)) {
    const temp = join(staging, "rcodesign.tar.gz");
    command("/usr/bin/curl", ["--fail", "--silent", "--show-error", "--location", "--retry", "3", "-o", temp,
      `https://github.com/indygreg/apple-platform-rs/releases/download/apple-codesign/0.29.0/${archive}.tar.gz`]);
    mkdirSync(dirname(cache), {recursive: true});
    renameSync(temp, cache);
  }
  const bytes = readFileSync(cache);
  if (createHash("sha256").update(bytes).digest("hex") !== "d1a532150adaf90048260d76359261aa716abafc45c53c5dc18845029184334a") {
    throw new Error("Unexpected signing tool digest: " + cache);
  }
  command("/usr/bin/tar", ["-xzf", "-", "--strip-components", "1", archive + "/rcodesign"], {cwd: staging, input: bytes});
  return join(staging, "rcodesign");
}

const certificateConfig = `[req]
distinguished_name=dn
x509_extensions=ext
prompt=no
[dn]
CN=HiveVibe Code local signing
[ext]
keyUsage=critical,digitalSignature
extendedKeyUsage=critical,codeSigning
`;

// Never put a reusable signing key inside a checkout, build output or app bundle.
export function signingIdentity(directory = join(homedir(), "Library/Application Support/HiveVibe Code Signing")) {
  const key = "signing.key";
  const cert = "signing.crt";
  if (!existsSync(directory)) {
    mkdirSync(dirname(directory), {recursive: true});
    const staging = mkdtempSync(directory + "-");
    try {
      const {privateKey} = generateKeyPairSync("rsa", {modulusLength: 2048});
      writeFileSync(join(staging, key), privateKey.export({type: "pkcs8", format: "pem"}), {mode: 0o600});
      command("/usr/bin/openssl", ["req", "-new", "-x509", "-days", "3650", "-config", "/dev/stdin",
        "-key", join(staging, key), "-out", join(staging, cert)], {input: certificateConfig});
      renameSync(staging, directory);
    } finally { rmSync(staging, {recursive: true, force: true}); }
  }
  for (const path of [directory, join(directory, key), join(directory, cert)]) {
    const stat = lstatSync(path);
    if (stat.uid !== process.getuid() || (path === directory ? !stat.isDirectory() : !stat.isFile()) ||
        (stat.mode & (path === join(directory, cert) ? 0o022 : 0o077))) throw new Error(`Unsafe signing path: ${path}`);
  }
  const fingerprint = new X509Certificate(readFileSync(join(directory, cert))).fingerprint.replaceAll(":", "");
  return { fingerprint, args: ["--pem-file", join(directory, key), "--pem-file", join(directory, cert)] };
}

function sign({staging, rcodesign, identity}, path, name, rule, options = []) {
  const req = join(staging, name + ".req");
  command("/usr/bin/csreq", ["-r", "=" + rule, "-b", req]);
  command(rcodesign, ["--config-file", "/dev/null", "sign", "--timestamp-url", "none",
    "--code-signature-flags", "runtime", ...identity.args, "--code-requirements-file", req, ...options, path]);
}

const clientRule = (fingerprint, id) => `${requirement(id, fingerprint)} and info[HVCKeychainService] = "${serviceID}"`;

export function signClient(options) {
  const {app, identity, staging, bundleID = previewID} = options;
  const entitlements = join(staging, "app-entitlements.plist");
  writeFileSync(entitlements, `<plist version="1.0"><dict>
    <key>com.apple.security.cs.allow-jit</key><true/>
    <key>com.apple.security.cs.disable-library-validation</key><true/>
  </dict></plist>`);
  sign(options, app, "app", requirement(bundleID, identity.fingerprint),
    ["--exclude", "**", "--entitlements-xml-file", entitlements]);
  command("/usr/bin/codesign", ["--verify", "--strict", "--deep", "-R=" + clientRule(identity.fingerprint, bundleID), app]);
}

export function signMacApp(options) {
  const {app, identity, staging, test = false, bundleID = previewID} = options;
  const helper = join(app, servicePath);
  const executable = join(helper, "Contents/MacOS/hvc-keychain");
  const plist = join(app, "Contents/Info.plist");
  const { fingerprint } = identity;
  const serviceRule = requirement(serviceID, fingerprint);
  mkdirSync(dirname(executable), {recursive: true});
  writeFileSync(join(helper, "Contents/Info.plist"), `<plist version="1.0"><dict>
    <key>CFBundleIdentifier</key><string>${serviceID}</string>
    <key>CFBundleExecutable</key><string>hvc-keychain</string>
    <key>CFBundleName</key><string>HiveVibe Code Keychain</string>
    <key>CFBundlePackageType</key><string>XPC!</string>
    <key>CFBundleVersion</key><string>1</string>
    <key>XPCService</key><dict>
      <key>ServiceType</key><string>Application</string>
      <key>JoinExistingSession</key><true/>
    </dict>
  </dict></plist>`);
  for (const [name, value] of [["HVCKeychainService", serviceID], ["HVCKeychainSigner", fingerprint]]) {
    command("/usr/bin/plutil", ["-insert", name, "-string", value, plist]);
  }

  // Compile the TS into a signed, read-only section. No Node binary, version
  // strings, build paths or external scripts are part of the XPC service.
  const script = join(staging, "keychain.js");
  buildSync({
    absWorkingDir: desktop, entryPoints: ["src/keychain/service.ts"], outfile: script,
    platform: "neutral", format: "iife", globalName: "HVCKeychain", target: "safari17", bundle: true, minify: true,
  });
  command("/usr/bin/clang", [
    "-mmacosx-version-min=14.0", "-Os", "-fobjc-arc", "-framework", "Foundation",
    "-framework", "JavaScriptCore", "-framework", "Security",
    "-DCLIENT_REQUIREMENT=" + JSON.stringify(clientRule(fingerprint, bundleID)),
    ...(test ? ["-DHVC_KEYCHAIN_TEST", "-Wno-deprecated-declarations"] : []),
    "-Wl,-sectcreate,__TEXT,__hvc_keychain", "-Xlinker", script,
    join(desktop, "native/keychain.m"), "-o", executable,
  ]);

  sign(options, helper, "service", serviceRule);
  signClient(options);
  command("/usr/bin/codesign", ["--verify", "--strict", "-R=" + serviceRule, helper]);
}
