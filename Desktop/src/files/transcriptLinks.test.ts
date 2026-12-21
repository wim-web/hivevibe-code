import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { canonicalWorkspacePath } from "./disk";
import { createFileHost, type FileHostOptions } from "./host";

const image = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j3ioAAAAASUVORK5CYII=", "base64",
);
const threadID = "fixture-thread";
let fixture: string;
let checkout: string;

beforeEach(async () => {
  fixture = canonicalWorkspacePath(await mkdtemp(join(tmpdir(), "hvc-transcript-links-")));
  checkout = join(fixture, "checkout");
  await mkdir(checkout);
});

afterEach(async () => { await rm(fixture, { recursive: true, force: true }); });

function host(options?: Partial<FileHostOptions>) {
  return createFileHost({
    workingDirectory(id) {
      if (id !== threadID) throw new Error("Thread unavailable");
      return checkout;
    },
    analysisWorkerPath: "unused",
    ...options,
  });
}

test("file link clicks prefer the checkout panel and command-click uses the default app", async () => {
  const open = vi.fn();
  const invoke = host({ open });
  await writeFile(join(checkout, "notes.txt"), "notes");
  await writeFile(join(checkout, "note.txt:3"), "literal name");
  const follow = (path: string, external?: boolean) => invoke({ action: "followLink", threadID, path, external });
  expect(await follow("notes.txt#L3C2")).toMatchObject({
    kind: "location", location: { path: "notes.txt", line: 3, column: 2 },
  });
  expect(await follow("note.txt:3")).toMatchObject({ kind: "location", location: { path: "note.txt:3" } });
  expect(open).not.toHaveBeenCalled();
  expect(await follow("notes.txt:3", true)).toEqual({ kind: "ok" });
  expect(open).toHaveBeenCalledExactlyOnceWith(join(checkout, "notes.txt"));
});

test("abbreviated chat links match complete trailing path segments in the current checkout", async () => {
  const open = vi.fn();
  const invoke = host({ open });
  const follow = (path: string, external?: boolean) => invoke({ action: "followLink", threadID, path, external });
  const path = "src/summarization/write.ts";
  await mkdir(join(checkout, "src/summarization"), { recursive: true });
  await writeFile(join(checkout, path), "write");
  await writeFile(join(checkout, "src/rewrite.ts"), "rewrite");
  expect(await follow("write.ts#L9C2")).toMatchObject({ kind: "location", location: { path, line: 9, column: 2 } });
  expect(await follow("summarization/write.ts:4-7")).toMatchObject({ kind: "location", location: { path, line: 4, endLine: 7 } });
  expect(await follow("write.ts", true)).toEqual({ kind: "ok" });
  expect(open).toHaveBeenCalledExactlyOnceWith(join(checkout, path));
  for (const link of ["./write.ts", "other/write.ts", "ization/write.ts", join(checkout, "write.ts")]) {
    expect(await follow(link), link).toMatchObject({ kind: "error" });
  }
  expect(await invoke({ action: "resolve", threadID, path: "write.ts" })).toMatchObject({ kind: "error" });
  await writeFile(join(checkout, "write.ts"), "root");
  expect(await follow("write.ts")).toMatchObject({ kind: "location", location: { path: "write.ts" } });
});

test("ambiguous filenames offer only accessible project files, even on Command-click", async () => {
  execFileSync("git", ["init", "-q"], { cwd: checkout });
  const open = vi.fn();
  const invoke = host({ open });
  await writeFile(join(checkout, ".gitignore"), "dist/\n");
  await writeFile(join(checkout, ".ignore"), "ignored/\n");
  for (const folder of ["src/editions", "src/selection", "dist", "ignored"]) {
    await mkdir(join(checkout, folder), { recursive: true });
    await writeFile(join(checkout, folder, "store.ts"), folder);
  }
  await symlink(join(checkout, "src/editions/store.ts"), join(checkout, "src/store.ts"));
  expect(await invoke({ action: "followLink", threadID, path: "store.ts:12", external: true })).toEqual({
    kind: "linkChoices", locations: [{ path: "src/editions/store.ts", line: 12 }, { path: "src/selection/store.ts", line: 12 }],
  });
  expect(open).not.toHaveBeenCalled();
  expect(await invoke({ action: "followLink", threadID, path: "editions/store.ts" }))
    .toMatchObject({ kind: "location", location: { path: "src/editions/store.ts" } });
  await writeFile(join(checkout, "src/[id].tsx"), "route");
  expect(await invoke({ action: "followLink", threadID, path: "[id].tsx" }))
    .toMatchObject({ kind: "location", location: { path: "src/[id].tsx" } });
});

test("outside links deliver only regular documents and retain the checkout's read/write boundary", async () => {
  const open = vi.fn();
  const invoke = host({ open });
  const document = join(fixture, "visible note.txt");
  const executable = join(fixture, "exec.txt");
  await writeFile(document, "outside");
  await writeFile(executable, "#!/bin/sh");
  await chmod(executable, 0o700);
  await writeFile(join(fixture, "jump.webloc"), "unsafe");
  await mkdir(join(fixture, "Outside.app"));
  await symlink(document, join(fixture, "alias.txt"));
  await symlink(fixture, join(checkout, "escape"));
  const link = pathToFileURL(document).href + "#L2";
  expect(await invoke({ action: "followLink", threadID, path: link })).toEqual({ kind: "ok" });
  expect(await invoke({ action: "followLink", threadID, path: "../visible%20note.txt:8" })).toEqual({ kind: "ok" });
  for (const path of [
    "../exec.txt", "../jump.webloc", "../Outside.app", "../alias.txt", "escape/visible%20note.txt",
    "javascript:alert(1)", "https://example.test/image.png", "file://example.test/secret.txt", "../missing.txt",
  ]) expect(await invoke({ action: "followLink", threadID, path }), path).toMatchObject({ kind: "error" });
  expect(await invoke({ action: "followLink", threadID: "different", path: link })).toMatchObject({ kind: "error" });
  for (const action of ["preview", "resolve", "open", "reveal", "copyPath"]) {
    expect(await invoke({ action, threadID, path: "../visible note.txt" }), action).toMatchObject({ kind: "error" });
  }
  expect(await invoke({ action: "save", threadID, path: "../visible note.txt", text: "modified", revision: "1".repeat(64) }))
    .toMatchObject({ kind: "error" });
  await expect(invoke({ action: "followLink", threadID, path: document, cwd: fixture })).rejects.toThrow();
  expect(open.mock.calls).toEqual([[document], [document]]);
});

test("image previews return checkout bitmaps and do not fall through to external file opens", async () => {
  const open = vi.fn();
  const requestImage = vi.fn();
  const invoke = host({ open, requestImage });
  const inside = join(checkout, "test plot.png");
  const outside = join(fixture, "outside.png");
  await writeFile(inside, image);
  await writeFile(outside, image);
  await writeFile(join(checkout, "not.png"), "not an image");
  await symlink(outside, join(checkout, "escape.png"));
  for (const href of ["./test%20plot.png", pathToFileURL(inside).href, inside]) {
    const result = await invoke({ action: "markdownImage", threadID, href });
    expect(result, href).toMatchObject({ kind: "markdownImage", mimeType: "image/png" });
  }
  for (const href of [
    "./not.png", "escape.png", "../outside.png", outside, "//server.test/image.png",
    "file://server.test/image.png", "data:image/png;base64,cafe", "https://user:secret@server.test/image.png",
  ]) expect(await invoke({ action: "markdownImage", threadID, href }), href).toMatchObject({ kind: "error" });
  expect(open).not.toHaveBeenCalled();
  expect(requestImage).not.toHaveBeenCalled();
});

test("web images support GitHub raw files, anonymous redirects and explicit failure cases", async () => {
  const requestImage = vi.fn(async (url: URL) => {
    if (url.hostname === "raw.githubusercontent.com") {
      expect(url.href).toBe("https://raw.githubusercontent.com/o/r/main/image.png");
      return new Response(null, { status: 302, headers: { location: "https://cdn.example.test/image.png" } });
    }
    switch (url.pathname) {
      case "/downgrade": return new Response(null, { status: 301, headers: { location: "http://cdn.example.test/image.png" } });
      case "/private": return new Response(null, { status: 302, headers: { location: "https://127.0.0.1/image.png" } });
      case "/credential": return new Response(null, { status: 302, headers: { location: "https://user:secret@cdn.example.test/image.png" } });
      case "/large": return new Response(image, { headers: { "content-type": "image/png", "content-length": "12582913" } });
      case "/html": return new Response("<html>", { headers: { "content-type": "text/html" } });
      default: return new Response(image, { headers: { "content-type": "image/png" } });
    }
  });
  const invoke = host({ requestImage });
  expect(await invoke({ action: "markdownImage", threadID, href: "https://www.github.com/o/r/blob/main/image.png" }))
    .toMatchObject({ kind: "markdownImage", mimeType: "image/png" });
  expect(requestImage.mock.calls.map(([url]) => url.hostname)).toEqual(["raw.githubusercontent.com", "cdn.example.test"]);
  for (const suffix of ["downgrade", "private", "credential", "large", "html"]) {
    requestImage.mockClear();
    expect(await invoke({ action: "markdownImage", threadID, href: "https://cdn.example.test/" + suffix })).toMatchObject({ kind: "error" });
    expect(requestImage).toHaveBeenCalledTimes(1);
  }
  requestImage.mockClear();
  for (const href of ["http://127.1/logo.png", "http://169.254.169.254/latest", "http://[::1]/image", "http://[::ffff:192.168.1.1]/image"]) {
    expect(await invoke({ action: "markdownImage", threadID, href })).toMatchObject({ kind: "error" });
  }
  expect(requestImage).not.toHaveBeenCalled();
});
