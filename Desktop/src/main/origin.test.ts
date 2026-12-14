import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { allowLocalFonts, appURL, desktopCSP, externalURL, Previews, serveUI, trustedURL } from "./origin";
import { launchOptions, loginEnvironment, mergeLoginEnvironment } from "./launch";

test("local fonts are visible only to a request from the main desktop document", () => {
  const main = { isMainFrame: true, requestingUrl: appURL };
  expect(allowLocalFonts("local-fonts", appURL, main)).toBe(true);
  expect(allowLocalFonts("clipboard-read", appURL, main)).toBe(false);
  expect(allowLocalFonts("local-fonts", appURL, { ...main, isMainFrame: false })).toBe(false);
  expect(allowLocalFonts("local-fonts", appURL, { isMainFrame: true })).toBe(false);
  for (const url of [undefined, "hvc-frame://frame/one", "https://example.com/", appURL + ".evil"]) {
    expect(allowLocalFonts("local-fonts", url, main)).toBe(false);
    expect(allowLocalFonts("local-fonts", appURL, { ...main, requestingUrl: url })).toBe(false);
  }
});

test("only the desktop document has the command bridge and static assets use the app policy", async () => {
  const root = mkdtempSync(join(tmpdir(), "hvc-origin-"));
  try {
    mkdirSync(join(root, "assets"));
    writeFileSync(join(root, "index.html"), "<main>fixture</main>");
    writeFileSync(join(root, "assets", "app.js"), "fixture");
    const document = await serveUI(root, new Request(appURL));
    expect(document.status).toBe(200);
    expect(document.headers.get("content-security-policy")).toBe(desktopCSP);
    expect(await document.text()).toContain("fixture");
    expect(trustedURL(appURL + "#settings")).toBe(true);
    const script = new URL("assets/app.js", appURL).href;
    expect(trustedURL(script)).toBe(false);
    expect((await serveUI(root, new Request(script))).headers.get("content-type")).toBe("text/javascript");
    for (const raw of ["hvc-app://other/index.html", "hvc-frame://frame/page", "hvc-app://desktop/assets/%ZZ.js"]) {
      expect(trustedURL(raw)).toBe(false);
      expect((await serveUI(root, new Request(raw))).status).toBe(404);
    }
    expect((await serveUI(root, new Request(appURL, { method: "POST" }))).status).toBe(404);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a widget lives in a separate origin and its document is released on unmount or navigation", async () => {
  const previews = new Previews();
  const content = "<strong>Test</strong>";
  const url = previews.create(content);
  expect(trustedURL(url)).toBe(false);
  const response = previews.serve(new Request(url));
  expect(await response.text()).toBe(content);
  const policy = response.headers.get("content-security-policy");
  expect(policy).toContain("sandbox allow-scripts");
  expect(policy).toContain("default-src 'none'");
  expect(policy).not.toContain("allow-same-origin");
  previews.release(url);
  expect(previews.serve(new Request(url)).status).toBe(404);
  const newURL = previews.create(content);
  previews.clear();
  expect(previews.serve(new Request(newURL)).status).toBe(404);
});

test("external navigation is limited to ordinary web URLs", () => {
  expect(externalURL("https://example.test/guide")).toBe("https://example.test/guide");
  expect(() => externalURL("file:///sample")).toThrow();
  expect(() => externalURL("https://user:pass@example.test/")).toThrow();
  expect(() => externalURL("hvc-preview://settings/general")).toThrow();
});

test("custom workspaces keep login-shell tools without inheriting an old thread", () => {
  expect(launchOptions([], "/example")).toMatchObject({
    root: "/example/.hvc-preview", custom: false,
  });
  expect(launchOptions(["hvc://settings/about"], "/example", true)).toEqual({
    root: "/example/.hvc", project: undefined, pair: undefined, custom: false, url: "hvc://settings/about",
  });
  expect(launchOptions(["tncode://settings/about"], "/example", true).url).toBeUndefined();
  const url = "hvc-preview://settings/general";
  expect(launchOptions(["--workspace", "/isolated", "--project", "/project", url], "/example")).toMatchObject({
    root: "/isolated", project: "/project", url, custom: true,
  });
  expect(() => launchOptions(["--workspace", "--project"], "/example")).toThrow();
  const env = mergeLoginEnvironment({ PATH: "/usr/local/bin", HVC_PRIVATE: "private", TNCODE_PRIVATE: "private", T3CODE_THREAD_ID: "previous", ELECTRON_RUN_AS_NODE: "1" },
    "shell startup\n__HVC_ENV__PATH=/tools:/usr/local/bin:.\0LANG=ja_JP.UTF-8\0NODE_OPTIONS=old\0__HVC_ENV__");
  expect(env.PATH?.split(":").slice(0, 2)).toEqual(["/tools", "/usr/local/bin"]);
  expect(env.PATH?.split(":")).not.toContain(".");
  expect(env.LANG).toBe("ja_JP.UTF-8");
  for (const variable of ["HVC_PRIVATE", "TNCODE_PRIVATE", "T3CODE_THREAD_ID", "NODE_OPTIONS", "ELECTRON_RUN_AS_NODE"]) expect(env[variable]).toBeUndefined();
});

test("a login shell whose config asks a question, leaves a program running or never ends does not hold the app's start", async () => {
  const home = mkdtempSync(join(tmpdir(), "hvc-login-shell-"));
  try {
    // The config waits for an answer and leaves a program running that keeps the shell's output open.
    const shell = join(home, "shell");
    writeFileSync(shell, "#!/bin/sh\nread answer\nsleep 5 &\nexport FROM_CONFIG=yes\neval \"$4\"\n", { mode: 0o755 });
    const inherited = { SHELL: shell, HOME: home, PATH: "/usr/bin:/bin" };
    let started = Date.now();
    expect((await loginEnvironment(inherited)).FROM_CONFIG).toBe("yes");
    expect(Date.now() - started).toBeLessThan(3000);

    const stuck = join(home, "stuck");
    writeFileSync(stuck, "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
    started = Date.now();
    expect((await loginEnvironment({ ...inherited, SHELL: stuck }, 200)).PATH).toContain("/usr/bin");
    expect(Date.now() - started).toBeLessThan(3000);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
