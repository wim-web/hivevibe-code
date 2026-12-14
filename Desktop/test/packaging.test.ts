import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";

let repository: string;

function write(path: string, value: string | object = "fixture") {
  const file = join(repository, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
}

function dependency(root: string, path: string, dependencies = {}) {
  write(`${root}/${path}/package.json`, { name: path.split("node_modules/").at(-1), version: "1.0.0", license: "MIT", ...dependencies });
  write(`${root}/${path}/LICENSE`, `License for ${path}`);
}

function stage() {
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { join } from 'node:path';
    import { addNodeNotice, writeNotices } from ${JSON.stringify(new URL("../scripts/notices.mjs", import.meta.url).href)};
    import { stageRuntime } from ${JSON.stringify(new URL("../scripts/package-mac.mjs", import.meta.url).href)};
    const repository = process.argv[1];
    const input = 'node_modules/bundled-ui/index.js';
    writeNotices({ repository, desktopPackages: [input, '\\0' + join(repository, 'Desktop', input) + '?commonjs-entry'] });
    const contents = join(repository, 'Test.app/Contents');
    stageRuntime({ repository, contents });
    const licenses = join(contents, 'Resources/LICENSES.chromium.html');
    const notices = join(contents, 'Resources/ThirdPartyNotices.json');
    addNodeNotice(notices, licenses, '24.0.0');
    addNodeNotice(notices, licenses, '24.22.1');
  `, repository], { stdio: "pipe" });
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
  const serverPackages = { "node_modules/pi": { version: "1.0.0", optionalDependencies: { "unused-agent": "1.0.0" } } };
  write("Desktop/package.json", { version: "3.2.1", scripts: { test: "excluded" }, devDependencies: { vitest: "excluded" } });
  write("Desktop/package-lock.json", { packages: desktopPackages });
  write("Server/package.json", { dependencies: { pi: "1.0.0" } });
  write("Server/package-lock.json", { packages: serverPackages });
  for (const [path, pinned] of Object.entries(desktopPackages)) dependency("Desktop", path, pinned);
  for (const [path, pinned] of Object.entries(serverPackages)) dependency("Server", path, pinned);
  dependency("Server", "node_modules/unused-agent");
  dependency("Desktop", "node_modules/electron");
  dependency("Desktop", "node_modules/bundled-ui");
  dependency("Desktop", "node_modules/pdfjs-dist");
  dependency("Remote", "node_modules/bundled-remote");

  for (const path of [
    "ThirdPartyNotices/T3-Code.txt",
    "Desktop/dist/main.cjs", "Desktop/dist/preload.cjs", "Desktop/dist/file-analysis-worker.cjs", "Desktop/dist/history-worker.cjs",
    "Desktop/dist/ui/index.html", "Desktop/dist/ui/assets/index.js", "Desktop/dist/test/unused.cjs",
    "Desktop/node_modules/koffi/tests/unused.js", "Desktop/node_modules/koffi/module.test.js",
    `Desktop/node_modules/node-pty/prebuilds/${process.platform}-${process.arch}/pty.node`,
    "Desktop/node_modules/node-pty/prebuilds/different-platform/pty.node",
    "Server/worker.ts", "Server/provider.ts", "Server/provider.test.ts",
    "Remote/dist/server/server.js", "Remote/dist/client/assets/index.js",
  ]) write(path);
  write("Desktop/node_modules/electron/dist/LICENSES.chromium.html",
    '<span class="title">Node.js</span><div class="license"><pre>Node &amp; contributors</pre></div>');
  write("Remote/dist/bundled-packages.json", ["node_modules/bundled-remote", "../Desktop/node_modules/bundled-ui"]);
});

afterEach(() => rmSync(repository, { recursive: true, force: true }));

test("stages the compiled application, pinned runtime dependencies, and license notices", () => {
  stage();

  const contents = join(repository, "Test.app/Contents");
  const resources = join(contents, "Resources");
  const app = join(resources, "app");
  expect(JSON.parse(readFileSync(join(app, "package.json"), "utf8"))).toEqual({
    name: "hivevibe-code-preview", productName: "HiveVibe Code", version: "3.2.1", main: "dist/main.cjs",
  });
  expect(readdirSync(join(app, "dist")).sort()).toEqual([
    "file-analysis-worker.cjs", "history-worker.cjs", "main.cjs", "preload.cjs", "ui",
  ]);
  for (const path of [
    "app/dist/ui/assets/index.js", "app/node_modules/koffi/node_modules/nested/package.json",
    "app/node_modules/@napi-rs/native-optional/package.json",
    `app/node_modules/node-pty/prebuilds/${process.platform}-${process.arch}/pty.node`,
    "Server/worker.ts", "Server/provider.ts", "Server/package-lock.json", "Server/node_modules/pi/package.json",
    "Remote/server/server.js", "Remote/client/assets/index.js", "LICENSES.chromium.html",
  ]) expect(existsSync(join(resources, path)), path).toBe(true);
  for (const path of [
    "app/node_modules/bundled-ui", "app/node_modules/@napi-rs/other-platform",
    "app/node_modules/node-pty/prebuilds/different-platform", "app/node_modules/koffi/tests", "app/node_modules/koffi/module.test.js",
    "Server/provider.test.ts", "Server/node_modules/unused-agent", "Remote/node_modules",
  ]) expect(existsSync(join(resources, path)), path).toBe(false);
  expect(existsSync(join(contents, "Helpers/node"))).toBe(false);
  const notices = JSON.parse(readFileSync(join(resources, "ThirdPartyNotices.json"), "utf8")) as { id: string; texts: { text: string }[] }[];
  for (const id of [
    "t3code", "desktop/node_modules/bundled-ui", "desktop/node_modules/koffi/node_modules/nested",
    "desktop/node_modules/@napi-rs/native-optional", "server/node_modules/pi", "remote/node_modules/bundled-remote",
  ]) expect(notices.find(entry => entry.id === id)?.texts[0]?.text, id).toBeTruthy();
  expect(notices.filter(entry => entry.id === "desktop/node_modules/bundled-ui")).toHaveLength(1);
  // The remote page's build of the composer's parts uses the desktop's packages, which are listed once.
  expect(notices.filter(entry => entry.id.startsWith("remote/"))).toHaveLength(1);
  expect(notices.filter(entry => entry.id === "node")).toMatchObject([
    { version: "24.22.1", texts: [{text: "Node & contributors"}] },
  ]);
});

test("rejects dependencies whose installed versions differ from the lock", () => {
  write("Desktop/node_modules/koffi/node_modules/nested/package.json", { name: "nested", version: "2.0.0" });
  expect(stage).toThrow(/nested@1\.0\.0/);
  expect(existsSync(join(repository, "Test.app"))).toBe(false);
});
