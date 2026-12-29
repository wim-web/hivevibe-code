import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { appIdentity } from "../src/update/release";

const piSdk = "@earendil-works/pi-coding-agent";
const piSdkPath = "Server/node_modules/" + piSdk;
let repository: string;

function write(path: string, value: string | object = "fixture") {
  const file = join(repository, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
}

function dependency(root: string, path: string, dependencies = {}) {
  write(`${root}/${path}/package.json`, { name: path.split("node_modules/").at(-1), version: "1.0.0", ...dependencies });
}

function stage(release = false) {
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { join } from 'node:path';
    import { stageRuntime } from ${JSON.stringify(new URL("../scripts/package-mac.mjs", import.meta.url).href)};
    const repository = process.argv[1];
    const contents = join(repository, 'Test.app/Contents');
    const release = process.argv[2] === 'release' ? { version: '2026.12.16-aaaaaaa' } : undefined;
    stageRuntime({ repository, contents, release });
  `, repository, release ? "release" : "preview"], { stdio: "pipe" });
}

beforeEach(() => {
  repository = mkdtempSync(join(tmpdir(), "hvc-package-test-"));
  const nestedPath = "node_modules/koffi/node_modules/nested";
  const nativePath = "node_modules/@napi-rs/native-optional";
  const foreignPath = "node_modules/@napi-rs/other-platform";
  const optionalDependencies = { "@napi-rs/native-optional": "1.0.0", "@napi-rs/other-platform": "1.0.0" };
  const desktopPackages = {
    "node_modules/koffi": { version: "1.0.0", dependencies: { nested: "1.0.0" } },
    [nestedPath]: { version: "1.0.0" },
    "node_modules/node-pty": { version: "1.0.0" },
    "node_modules/@resvg/resvg-js": { version: "1.0.0" },
    "node_modules/@napi-rs/keyring": { version: "1.0.0", optionalDependencies },
    [nativePath]: { version: "1.0.0", os: [process.platform], cpu: [process.arch] },
    [foreignPath]: { version: "1.0.0", os: [`!${process.platform}`] },
  };
  const serverDependencies = {
    "ajv": "1.0.0",
    "zod": "1.0.0",
    "proper-lockfile": "1.0.0",
  };
  const serverPackages = {
    "node_modules/ajv": { version: "1.0.0", optionalDependencies: { "unused-agent": "1.0.0" } },
    "node_modules/zod": { version: "1.0.0" },
    "node_modules/proper-lockfile": { version: "1.0.0" },
    ["node_modules/" + piSdk]: { version: "1.0.0", dev: true },
  };
  const remotePackages = {
    "node_modules/cf": {
      version: "1.4.0", dev: true,
      dependencies: {
        "@cloudflare/build-output-utils": "1.0.0",
        "@cloudflare/config": "1.0.0",
        "@cloudflare/runtime-types": "1.0.0",
        miniflare: "1.0.0",
      },
    },
    "node_modules/@cloudflare/build-output-utils": { version: "1.0.0", dependencies: { "@cloudflare/config": "1.0.0" } },
    "node_modules/@cloudflare/config": { version: "1.0.0", dependencies: { zod: "1.0.0" } },
    "node_modules/@cloudflare/config/node_modules/zod": { version: "1.0.0" },
    "node_modules/@cloudflare/runtime-types": { version: "1.0.0" },
    "node_modules/miniflare": { version: "1.0.0", dependencies: { workerd: "1.0.0" } },
    "node_modules/workerd": { version: "1.0.0" },
    "node_modules/zod": { version: "2.0.0" },
  };
  write("Desktop/package.json", { version: "3.2.1", scripts: { test: "excluded" }, devDependencies: { vitest: "excluded" } });
  write("Desktop/package-lock.json", { packages: desktopPackages });
  write("Server/package.json", { dependencies: serverDependencies, devDependencies: { [piSdk]: "1.0.0" } });
  write("Server/package-lock.json", { packages: serverPackages });
  write("Remote/package-lock.json", { packages: remotePackages });
  for (const [path, pinned] of Object.entries(desktopPackages)) dependency("Desktop", path, pinned);
  for (const [path, pinned] of Object.entries(serverPackages)) dependency("Server", path, pinned);
  for (const [path, pinned] of Object.entries(remotePackages)) dependency("Remote", path, pinned);
  dependency("Server", "node_modules/unused-agent");
  dependency("Desktop", "node_modules/bundled-ui");
  write("LICENSE-T3-Code", "T3 Code license fixture");

  for (const path of [
    "Desktop/dist/main.cjs", "Desktop/dist/preload.cjs", "Desktop/dist/rtc-preload.cjs", "Desktop/dist/file-analysis-worker.cjs", "Desktop/dist/history-worker.cjs",
    "Desktop/dist/ui/index.html", "Desktop/dist/ui/assets/index.js", "Desktop/dist/test/unused.cjs",
    "Desktop/node_modules/koffi/tests/unused.js", "Desktop/node_modules/koffi/module.test.js",
    `Desktop/node_modules/node-pty/prebuilds/${process.platform}-${process.arch}/pty.node`,
    "Desktop/node_modules/node-pty/prebuilds/different-platform/pty.node",
    "Server/worker.ts", "Server/provider.ts", "Server/provider.test.ts",
    "Remote/dist/server/server.js", "Remote/dist/client/assets/index.js", "Remote/worker/worker.mjs",
    "Remote/node_modules/cf/bin/cf", "Remote/node_modules/cf/LICENSE-APACHE", "Remote/node_modules/cf/LICENSE-MIT",
  ]) write(path);
});

afterEach(() => rmSync(repository, { recursive: true, force: true }));

test("gives the release and preview distinct macOS names and bundle IDs", () => {
  expect(appIdentity(true)).toEqual({ name: "HiveVibe Code", bundleID: "com.hivevibe.code" });
  expect(appIdentity(false)).toEqual({ name: "HiveVibe Code Preview", bundleID: "com.hivevibe.code.preview" });
});

test("stages the compiled application and pinned runtime dependencies", () => {
  stage();

  const contents = join(repository, "Test.app/Contents");
  const resources = join(contents, "Resources");
  const app = join(resources, "app");
  expect(readFileSync(join(resources, "LICENSE-T3-Code"), "utf8")).toBe("T3 Code license fixture");
  expect(JSON.parse(readFileSync(join(app, "package.json"), "utf8"))).toEqual({
    name: "hivevibe-code-preview", productName: "HiveVibe Code Preview", version: "3.2.1", main: "dist/main.cjs",
  });
  expect(readdirSync(join(app, "dist")).sort()).toEqual([
    "file-analysis-worker.cjs", "history-worker.cjs", "main.cjs", "preload.cjs", "rtc-preload.cjs", "ui",
  ]);
  for (const path of [
    "app/dist/ui/assets/index.js", "app/node_modules/koffi/node_modules/nested/package.json",
    "app/node_modules/@napi-rs/native-optional/package.json",
    `app/node_modules/node-pty/prebuilds/${process.platform}-${process.arch}/pty.node`,
    "Server/worker.ts", "Server/provider.ts", "Server/package-lock.json",
    "Server/node_modules/ajv/package.json", "Server/node_modules/zod/package.json",
    "Server/node_modules/proper-lockfile/package.json",
    "Remote/server/server.js", "Remote/client/assets/index.js", "Remote/worker/worker.mjs",
    "Remote/node_modules/cf/bin/cf", "Remote/node_modules/cf/LICENSE-APACHE", "Remote/node_modules/cf/LICENSE-MIT",
    "Remote/node_modules/@cloudflare/build-output-utils/package.json",
    "Remote/node_modules/@cloudflare/config/package.json",
    "Remote/node_modules/@cloudflare/config/node_modules/zod/package.json",
  ]) expect(existsSync(join(resources, path)), path).toBe(true);
  for (const path of [
    "app/node_modules/bundled-ui", "app/node_modules/@napi-rs/other-platform",
    "app/node_modules/node-pty/prebuilds/different-platform", "app/node_modules/koffi/tests", "app/node_modules/koffi/module.test.js",
    "Server/provider.test.ts", "Server/node_modules/unused-agent", piSdkPath,
    "Remote/node_modules/@cloudflare/runtime-types", "Remote/node_modules/miniflare",
    "Remote/node_modules/workerd", "Remote/node_modules/zod",
  ]) expect(existsSync(join(resources, path)), path).toBe(false);
  expect(existsSync(join(contents, "Helpers/node"))).toBe(false);
});

test("stages the release without Server development dependencies", () => {
  rmSync(join(repository, piSdkPath), { recursive: true });
  stage(true);
  const resources = join(repository, "Test.app/Contents/Resources");
  const manifest = join(resources, "app/package.json");
  expect(JSON.parse(readFileSync(manifest, "utf8"))).toMatchObject({
    name: "hivevibe-code", productName: "HiveVibe Code", version: "2026.12.16-aaaaaaa",
  });
  expect(existsSync(join(resources, piSdkPath))).toBe(false);
});

test("rejects dependencies whose installed versions differ from the lock", () => {
  write("Desktop/node_modules/koffi/node_modules/nested/package.json", { name: "nested", version: "2.0.0" });
  expect(stage).toThrow(/nested@1\.0\.0/);
  expect(existsSync(join(repository, "Test.app"))).toBe(false);
});

test("keeps Pi SDK packages out of development and production dependency trees", () => {
  for (const project of ["Server", "Desktop", "Remote"]) {
    const lock = JSON.parse(readFileSync(join(import.meta.dirname, "../..", project, "package-lock.json"), "utf8"));
    expect(Object.keys(lock.packages).filter(path => /node_modules\/@(?:earendil-works|mariozechner)\/pi-/.test(path))).toEqual([]);
  }
});

test.each(["@earendil-works/pi-ai", "@earendil-works/pi-mcp", "@mariozechner/pi-coding-agent"])(
  "rejects a nested Pi dependency %s", name => {
    const lock = JSON.parse(readFileSync(join(repository, "Server/package-lock.json"), "utf8"));
    const nested = "node_modules/ajv/node_modules/" + name;
    lock.packages["node_modules/ajv"].dependencies = { [name]: "1.0.0" };
    lock.packages[nested] = { version: "1.0.0" };
    write("Server/package-lock.json", lock);
    dependency("Server", nested);
    expect(stage).toThrow(/Pi packages must stay outside the app/);
  });
