import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { crc32, gzipSync } from "node:zlib";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createFileHost, type FileHostOptions } from "./host";
import { canonicalWorkspacePath } from "./disk";
import { textByteLimit, type FilePreview, type FileRequest } from "./contract";
import { appendFileMention, inlineFileLocation, parseFileLink, parseFileMentionDrag, serializeFileMention } from "./links";
import { parseDelimitedTable } from "./delimited";

let workerDirectory: string;
let workerPath: string;
let fixture: string;
let checkout: string;
const id = "thread-fixture";

beforeAll(async () => {
  workerDirectory = await mkdtemp(join(tmpdir(), "hvc-file-worker-"));
  workerPath = join(workerDirectory, "file-analysis.cjs");
  await build({ entryPoints: [fileURLToPath(new URL("./analysis-worker.ts", import.meta.url))],
    bundle: true, platform: "node", format: "cjs", outfile: workerPath });
});
afterAll(async () => { await rm(workerDirectory, { recursive: true, force: true }); });

beforeEach(async () => {
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
  vi.stubEnv("GIT_CONFIG_SYSTEM", "/dev/null");
  fixture = await mkdtemp(join(tmpdir(), "hvc-file-host-"));
  checkout = join(fixture, "checkout");
  await mkdir(checkout);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(fixture, { recursive: true, force: true });
});

function host(options: Partial<FileHostOptions> = {}) {
  return createFileHost({ workingDirectory: (threadID) => {
    expect(threadID).toBe(id);
    return checkout;
  }, ...options, analysisWorkerPath: workerPath });
}

const request = <T extends FileRequest["action"]>(action: T, more: Omit<Extract<FileRequest, { action: T }>, "action" | "threadID">) =>
  ({ action, threadID: id, ...more });
async function textPreview(invoke: ReturnType<typeof host>, path: string): Promise<Extract<FilePreview, { kind: "text" }>> {
  const preview = await invoke(request("preview", { path }));
  expect(preview.kind).toBe("text");
  if (preview.kind !== "text") throw new Error(JSON.stringify(preview));
  return preview;
}

function storedZip(name: string, bytes: Buffer) {
  const path = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(crc32(bytes), 14);
  local.writeUInt32LE(bytes.length, 18);
  local.writeUInt32LE(bytes.length, 22);
  local.writeUInt16LE(path.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(crc32(bytes), 16);
  central.writeUInt32LE(bytes.length, 20);
  central.writeUInt32LE(bytes.length, 24);
  central.writeUInt16LE(path.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + path.length, 12);
  end.writeUInt32LE(local.length + path.length + bytes.length, 16);
  return Buffer.concat([local, path, bytes, central, path, end]);
}

describe("workspace files host", () => {
  it("browses a checkout without following links or exposing Git internals", async () => {
    const outside = join(fixture, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "private.txt"), "outside");
    await mkdir(join(checkout, "sub"));
    await mkdir(join(checkout, ".git"));
    await writeFile(join(checkout, "sub", "public.txt"), "inside");
    await writeFile(join(checkout, ".git", "config"), "hidden");
    await symlink(outside, join(checkout, "linked"));
    await symlink(join(outside, "private.txt"), join(checkout, "link.txt"));

    const reveal = vi.fn();
    const open = vi.fn();
    const invoke = host({ reveal, open });
    const listing = await invoke(request("tree", {}));
    expect(listing).toEqual({ kind: "tree", displayName: "checkout", truncated: false, entries: [
      { kind: "directory", path: "sub", name: "sub" },
      { kind: "file", path: "sub/public.txt", name: "public.txt" },
      { kind: "link", path: "link.txt", name: "link.txt" },
      { kind: "link", path: "linked", name: "linked" },
    ] });
    for (const path of ["link.txt", "linked/private.txt", "sub/../../outside/private.txt", ".git/config", outside]) {
      expect(await invoke(request("preview", { path }))).toEqual({ kind: "error", code: "unsupportedPath" });
    }
    expect(await invoke(request("reveal", { path: "sub" }))).toEqual({ kind: "ok" });
    expect(reveal).toHaveBeenCalledWith(canonicalWorkspacePath(join(checkout, "sub")));
    expect(await invoke(request("open", { path: "sub/public.txt" }))).toEqual({ kind: "ok" });
    expect(open).toHaveBeenCalledWith(canonicalWorkspacePath(join(checkout, "sub/public.txt")));
    await expect(invoke({ action: "preview", threadID: id, path: "sub/public.txt", cwd: outside })).rejects.toThrow();
  });

  it("rejects a checkout root reached through a symbolic link", async () => {
    const alias = join(fixture, "checkout-alias");
    await symlink(checkout, alias);
    expect(await host({ workingDirectory: () => alias })(request("tree", {})))
      .toEqual({ kind: "error", code: "unsupportedPath" });
  });

  it("links a file at a position and honors exact filenames containing a colon", async () => {
    await mkdir(join(checkout, "docs"));
    await writeFile(join(checkout, "source.txt"), "first\nsecond\n");
    await writeFile(join(checkout, "literal.txt:42"), "exact");
    await writeFile(join(checkout, "docs", "read me.md"), "# guide");
    const invoke = host();
    expect(await invoke(request("resolve", { path: "source.txt:2:3" }))).toMatchObject({
      kind: "location", location: { path: "source.txt", line: 2, column: 3 }, entryKind: "file",
    });
    expect(await invoke(request("resolve", { path: "literal.txt:42" }))).toMatchObject({
      kind: "location", location: { path: "literal.txt:42", line: undefined }, entryKind: "file",
    });
    expect(await invoke(request("resolve", { path: "../source.txt#L2", base: "docs/read me.md" })))
      .toMatchObject({ kind: "location", location: { path: "source.txt", line: 2 } });
    expect(await invoke(request("resolve", { path: `file://${encodeURI(join(checkout, "docs", "read me.md"))}#L12-L15` })))
      .toMatchObject({ kind: "location", location: { path: "docs/read me.md", line: 12, endLine: 15 } });
    expect(await invoke(request("resolve", { path: "https://example.test/read-me" }))).toEqual({ kind: "error", code: "unsupportedPath" });
    expect(await invoke(request("resolve", { path: "../elsewhere" }))).toEqual({ kind: "error", code: "unsupportedPath" });
  });

  it("preserves the BOM and permissions while refusing a changed, replaced, or deleted file", async () => {
    const path = join(checkout, "edit.txt");
    await writeFile(path, "\ufefffirst\r\n", { mode: 0o640 });
    const invoke = host();
    const initial = await textPreview(invoke, "edit.txt");
    expect(initial).toMatchObject({ text: "first\r\n", writable: true });
    await chmod(path, 0o440);
    expect(await invoke(request("save", { path: "edit.txt", text: "second\r\n", revision: initial.revision })))
      .toEqual({ kind: "error", code: "readOnly" });
    await chmod(path, 0o640);
    const saved = await invoke(request("save", { path: "edit.txt", text: "second\r\n", revision: initial.revision }));
    expect(saved.kind).toBe("text");
    expect(await readFile(path, "utf8")).toBe("\ufeffsecond\r\n");
    expect((await stat(path)).mode & 0o777).toBe(0o640);

    const current = await textPreview(invoke, "edit.txt");
    const before = await stat(path);
    await writeFile(path, "\ufeffextern\r\n");
    await utimes(path, before.atime, before.mtime);
    expect(await invoke(request("save", { path: "edit.txt", text: "draft\n", revision: current.revision })))
      .toEqual({ kind: "error", code: "changed" });
    expect(await readFile(path, "utf8")).toBe("\ufeffextern\r\n");
    await rename(path, join(checkout, "old.txt"));
    await writeFile(path, "\ufeffsecond\r\n");
    expect(await invoke(request("save", { path: "edit.txt", text: "draft\n", revision: current.revision })))
      .toEqual({ kind: "error", code: "changed" });
    await rm(path);
    expect(await invoke(request("save", { path: "edit.txt", text: "draft\n", revision: current.revision })))
      .toEqual({ kind: "error", code: "missing" });
    expect(await readdir(checkout)).toEqual(["old.txt"]);
  });

  it("accepts a moved checkout and rejects a replacement or a concurrent stale save", async () => {
    await writeFile(join(checkout, "note"), "base");
    const invoke = host();
    const initial = await textPreview(invoke, "note");
    const moved = join(fixture, "moved");
    await rename(checkout, moved);
    await mkdir(checkout);
    await writeFile(join(checkout, "note"), "base");
    const save = (text: string) => invoke(request("save", { path: "note", text, revision: initial.revision }));
    expect(await save("replacement blocked")).toEqual({ kind: "error", code: "changed" });
    expect(await readFile(join(checkout, "note"), "utf8")).toBe("base");
    checkout = moved;
    const responses = await Promise.all([save("first accepted"), save("other accepted")]);
    expect(responses.map((response) => response.kind).sort()).toEqual(["error", "text"]);
    const winner = responses.find((response) => response.kind === "text");
    expect(await readFile(join(checkout, "note"), "utf8")).toBe(winner?.kind === "text" ? winner.text : "");
    expect(await readdir(checkout)).toEqual(["note"]);
  });

  it("ranks mention paths, respects project ignore rules and searches whole-word contents", async () => {
    execFileSync("git", ["init", "-q"], { cwd: checkout });
    await mkdir(join(checkout, "src"));
    await writeFile(join(checkout, ".gitignore"), "secret.txt\n");
    await writeFile(join(checkout, ".ignore"), "local.txt\n");
    await writeFile(join(checkout, "secret.txt"), "Needle\n");
    await writeFile(join(checkout, "local.txt"), "Needle\n");
    await writeFile(join(checkout, "src", "file.ts"), "needle-\nNeedleWord\nNeedle\nαNeedle\n[\n");
    const invoke = host();
    const matches = await invoke(request("search", { query: "sfi", mode: "path" }));
    expect(matches).toMatchObject({ kind: "search", entries: [{ path: "src/file.ts" }] });
    const folder = await invoke(request("search", { query: "src" }));
    expect(folder).toMatchObject({ kind: "search", entries: [{ path: "src", kind: "directory" }, { path: "src/file.ts" }] });
    const content = await invoke(request("search", { query: "Needle", mode: "content", caseSensitive: true, wholeWord: true }));
    expect(content).toMatchObject({ kind: "search", entries: [{ path: "src/file.ts", line: 3, snippet: "Needle", matchRanges: [{ start: 0, end: 6 }] }] });
    expect(await invoke(request("search", { query: "[", mode: "content", regex: true })))
      .toMatchObject({ kind: "search", invalidRegex: true, entries: [{ path: "src/file.ts", line: 5 }] });
  });

  it("bounds expensive regex searches and allows another search after timeouts", async () => {
    await writeFile(join(checkout, "line.txt"), `${"a".repeat(40_000)}!\nneedle\n`);
    const invoke = host();
    const signal = invoke(request("search", { query: "^(a+)+$", mode: "content", regex: true }));
    expect(await signal).toEqual({ kind: "error", code: "timedOut" });
    const superseded = invoke(request("search", { query: "^(a+)+$", mode: "content", regex: true }));
    expect(await invoke(request("search", { query: "needle", mode: "content" })))
      .toMatchObject({ kind: "search", entries: [{ path: "line.txt", line: 2 }] });
    expect(await superseded).toEqual({ kind: "cancelled" });
  });

  it("pages large text across CRLF and clipped UTF-8 characters and rejects stale paging", async () => {
    const path = join(checkout, "big.txt");
    await writeFile(path, `\ufeff${"prefix\r\n".repeat(31)}\r\n${"a".repeat(16_383)}🌱\r\nend\r\n${"a".repeat(textByteLimit)}`);
    const invoke = host();
    const preview = await invoke(request("preview", { path: "big.txt" }));
    expect(preview.kind).toBe("largeText");
    if (preview.kind !== "largeText") throw new Error(JSON.stringify(preview));
    const page = (line: number) => invoke(request("textPage", { path: "big.txt", revision: preview.revision, line }));
    const first = await page(1);
    expect(first).toMatchObject({ kind: "textPage", firstLine: 1, lines: [...Array(31).fill("prefix"), ""], hasNext: true, clipped: false });
    expect(await page(33)).toMatchObject({ kind: "textPage", firstLine: 33, lines: ["a".repeat(16_383), "end", "a".repeat(16_384)], hasNext: false, clipped: true });
    await writeFile(path, "replacement");
    expect(await page(33)).toEqual({ kind: "error", code: "changed" });
    await writeFile(join(checkout, "opaque"), Buffer.from([0, 255, 32]));
    expect(await invoke(request("preview", { path: "opaque" }))).toEqual({
      kind: "binary", bytes: Uint8Array.from([0, 255, 32]), size: 3,
    });
  });

  it("reads SQLite rows from a standalone snapshot and rejects a journal without modifying the source", async () => {
    const path = join(checkout, "store.db");
    const db = new DatabaseSync(path);
    db.exec('CREATE TABLE "tab""le" (id INTEGER, value BLOB)');
    const write = db.prepare('INSERT INTO "tab""le" VALUES (?, ?)');
    for (let index = 1; index <= 52; index++) write.run(index, Buffer.from("abc"));
    db.close();
    const original = await readFile(path);
    const invoke = host();
    const data = await invoke(request("preview", { path: "store.db" }));
    expect(data).toMatchObject({ kind: "sqlite", tables: [{ name: 'tab"le', rowCount: 52 }] });
    if (data.kind !== "sqlite") throw new Error(JSON.stringify(data));
    expect(await invoke(request("sqlitePage", { path: "store.db", revision: data.revision, table: 0, page: 1 })))
      .toEqual({ kind: "sqlitePage", columns: ["id", "value"], rows: [["51", "[blob: 3 bytes]"], ["52", "[blob: 3 bytes]"]] });
    await writeFile(path + "-wal", "placeholder");
    expect(await invoke(request("preview", { path: "store.db" }))).toEqual({ kind: "error", code: "journaledDatabase" });
    expect(await readFile(path)).toEqual(original);
  });

  it("previews ZIP and GZIP members in memory and rejects a stale archive", async () => {
    await writeFile(join(checkout, "bundle.zip"), storedZip("docs/notes.txt", Buffer.from("archived notes")));
    await writeFile(join(checkout, "notes.txt.gz"), gzipSync(Buffer.from("compressed notes")));
    const tar = Buffer.alloc(2048);
    tar.write("docs/notes.txt", 0);
    tar.write("00000000011", 124);
    tar.fill(32, 148, 156);
    tar.write("0", 156);
    const checksum = tar.subarray(0, 512).reduce((sum, byte) => sum + byte, 0);
    tar.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148);
    tar.write("tar notes", 512);
    await writeFile(join(checkout, "bundle.tgz"), gzipSync(tar));
    const invoke = host();
    for (const [archive, entry, text] of [
      ["bundle.zip", "docs/notes.txt", "archived notes"], ["notes.txt.gz", "notes.txt", "compressed notes"],
      ["bundle.tgz", "docs/notes.txt", "tar notes"],
    ] as const) {
      const preview = await invoke(request("preview", { path: archive }));
      expect(preview).toMatchObject({ kind: "archive", entries: [{ path: entry, kind: "file" }] });
      if (preview.kind !== "archive") throw new Error(JSON.stringify(preview));
      const openMember = () => invoke(request("archiveEntry", { path: archive, revision: preview.revision, index: 0 }));
      expect(await openMember()).toMatchObject({ kind: "text", text, writable: false });
      await writeFile(join(checkout, archive), "changed");
      expect(await openMember()).toMatchObject({ kind: "error", code: "changed" });
    }
    expect((await readdir(checkout)).sort()).toEqual(["bundle.tgz", "bundle.zip", "notes.txt.gz"]);
  });

  it("bounds media, rejects SVG resources, and supports cancellation and PDF saving", async () => {
    const pdf = Buffer.from("%PDF-1.7\nfixture");
    await writeFile(join(checkout, "page.pdf"), pdf);
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j1ioAAAAASUVORK5CYII=", "base64");
    await writeFile(join(checkout, "tiny.png"), png);
    await writeFile(join(checkout, "damaged.png"), "not a png");
    await writeFile(join(checkout, "safe.svg"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><path d="M0 0h10" /></svg>');
    await writeFile(join(checkout, "unsafe.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><image href="file:///private/outside.png"/></svg>');
    const destination = join(fixture, "export.pdf");
    const chooseSavePath = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce(destination);
    const invoke = host({ chooseSavePath });
    expect(await invoke(request("preview", { path: "tiny.png" }))).toMatchObject({
      kind: "image", mimeType: "image/png", width: 1, height: 1,
    });
    expect(await invoke(request("preview", { path: "damaged.png" }))).toEqual({ kind: "error", code: "invalidImage" });
    expect(await invoke(request("preview", { path: "safe.svg" }))).toMatchObject({ kind: "image", mimeType: "image/svg+xml" });
    expect(await invoke(request("preview", { path: "unsafe.svg" }))).toEqual({ kind: "error", code: "unsafeSvg" });
    const result = await invoke(request("preview", { path: "page.pdf" }));
    expect(result.kind).toBe("pdf");
    if (result.kind !== "pdf") throw new Error(JSON.stringify(result));
    const exportPdf = () => invoke(request("exportPdf", { path: "page.pdf", revision: result.revision }));
    expect(await exportPdf()).toEqual({ kind: "cancelled" });
    expect(await exportPdf()).toEqual({ kind: "ok" });
    expect(chooseSavePath).toHaveBeenCalledWith("page.pdf");
    expect(await readFile(destination)).toEqual(pdf);
  });
});

describe("file text utilities", () => {
  it("formats composer paths for Unicode, spaces, and Markdown punctuation", () => {
    expect(serializeFileMention("docs/My File (draft).md")).toBe("[My File (draft).md](docs/My%20File%20%28draft%29.md)");
    expect(serializeFileMention("pkg/__init__.py")).toBe("[\\_\\_init\\_\\_.py](pkg/__init__.py)");
    expect(serializeFileMention("folder\\name.md")).toBe("[name.md](folder%5Cname.md)");
    expect(serializeFileMention("notes/🌱.txt")).toBe("[🌱.txt](./notes/%F0%9F%8C%B1.txt)");
    expect(appendFileMention("inspect", "README")).toBe("inspect [README](README) ");
    expect(parseFileMentionDrag(JSON.stringify({ threadID: "thread-a", path: "README" }), "thread-b")).toBeUndefined();
    expect(parseFileMentionDrag(JSON.stringify({ threadID: "thread-a", path: "../README" }), "thread-a")).toBeUndefined();
    expect(parseFileMentionDrag(JSON.stringify({ threadID: "thread-a", path: "docs/README" }), "thread-a")).toBe("docs/README");
  });

  it("recognizes safe-looking file references and ignores web links and prose fragments", () => {
    expect(parseFileLink("file:///tmp/src.swift#L42C8")).toEqual({ path: "/tmp/src.swift", line: 42, column: 8 });
    expect(parseFileLink("docs/My%20File.md:42-65")).toEqual({ path: "docs/My File.md", line: 42, endLine: 65 });
    expect(parseFileLink("file://host/README")).toBeUndefined();
    expect(parseFileLink("https://example.test/a.md")).toBeUndefined();
    expect(inlineFileLocation("application/json")).toBeUndefined();
    expect(inlineFileLocation("src/…/a.ts")).toBeUndefined();
    expect(inlineFileLocation("a.ts:42")).toEqual({ path: "a.ts", line: 42 });
  });

  it("parses semicolons, escaped quotes and multiline cells, and reports malformed CSV", () => {
    expect(parseDelimitedTable('a;b\n"quoted;value";"line\n2"\n', false)).toEqual({
      kind: "table", rows: [["a", "b"], ["quoted;value", "line\n2"]], columns: 2, clipped: false,
    });
    expect(parseDelimitedTable('column\n"row""value"', false)).toMatchObject({ kind: "table", rows: [["column"], ['row"value']] });
    expect(parseDelimitedTable('a,b\n"no closing', false)).toEqual({ kind: "error", issue: "quote", row: 2 });
    expect(parseDelimitedTable("a\tb\r\nc\td", true)).toMatchObject({ rows: [["a", "b"], ["c", "d"]] });
  });
});
