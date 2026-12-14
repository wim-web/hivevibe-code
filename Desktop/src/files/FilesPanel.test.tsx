// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLanguage } from "../i18n";
import { WordWrapDefault } from "../settings/wordWrap";
import { sourceSelection } from "./FileSourceEditor";
import { FilesPanel, type FilesPanelProps } from "./FilesPanel";
import { discardFileEdits } from "./drafts";
import type { FileInvoker, FileResponse, TextPreview } from "./contract";

let container: HTMLDivElement;
let root: Root;
const id = "files-panel-fixture";
const source: TextPreview = { kind: "text", text: "one\r\ntwo\r\nthree\r\n", writable: true, revision: "a".repeat(64) };
const tree: FileResponse = { kind: "tree", displayName: "Fixture project", truncated: false, entries: [
  { path: "docs", name: "docs", kind: "directory" },
  { path: "docs/source.md", name: "source.md", kind: "file" },
  { path: "report.csv", name: "report.csv", kind: "file" },
  { path: "link", name: "link", kind: "link" },
] };

beforeEach(() => {
  setLanguage("en");
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  localStorage.clear();
});
afterEach(async () => {
  await act(async () => root.unmount());
  discardFileEdits(id, "docs/source.md");
  discardFileEdits(id, "report.csv");
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function render(invoke: FileInvoker, props: Partial<FilesPanelProps> = {}) {
  await act(async () => root.render(<FilesPanel threadID={id} invoke={invoke} {...props} />));
}
function treeRoot() {
  return container.querySelector("file-tree-container")?.shadowRoot;
}
function button(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll<HTMLButtonElement>("button"), ...treeRoot()?.querySelectorAll<HTMLButtonElement>("button") ?? []].find((item) =>
    item.getAttribute("aria-label") === label || item.textContent?.trim() === label);
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}
function field<T extends HTMLInputElement | HTMLTextAreaElement>(label: string): T {
  const found = container.querySelector<T>(`input[aria-label="${label}"],textarea[aria-label="${label}"]`);
  if (!found) throw new Error(`Missing field: ${label}`);
  return found;
}
async function click(element: HTMLElement) {
  await act(async () => element.click());
}
async function input(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")?.set?.call(element, value);
    element.dispatchEvent(new InputEvent("input", { bubbles: true }));
  });
}
it("converts file locations into editor selections for mixed newlines and clamped columns", () => {
  const path = "src/item.ts";
  const contents = "one\r\ntwo\rthree\n";
  expect(sourceSelection(contents, {path})).toBeUndefined();
  expect(sourceSelection(contents, {path, line: 0})).toBeUndefined();
  expect(sourceSelection(contents, {path, line: 5})).toBeUndefined();
  expect(sourceSelection(contents, {path, line: 2, column: 2, endLine: 3})).toEqual({
    start: {line: 1, character: 1}, end: {line: 2, character: 5}, direction: "forward",
  });
  expect(sourceSelection(contents, {path, line: 2, column: 100, endLine: 20})).toEqual({
    start: {line: 1, character: 3}, end: {line: 3, character: 0}, direction: "forward",
  });
});

it("keeps the open-in choice separate from opening a file", async () => {
  const invoke = invokeFixture();
  const path = "docs/source.md";
  await render(invoke, {threadID: "open-in-fixture", requestedPath: {path}});
  const open = () => click(button("Open file in preferred editor"));
  await open();
  expect(invoke).toHaveBeenCalledWith(expect.objectContaining({action: "open", path}));
  await click(button("Choose editor"));
  const finder = [...document.querySelectorAll<HTMLElement>('[role=menuitem]')].find(item => item.textContent === "Finder");
  expect(finder).toBeDefined();
  await click(finder!);
  expect(invoke.mock.calls.filter(([request]) => request.action === "reveal")).toHaveLength(0);
  await open();
  expect(invoke).toHaveBeenCalledWith(expect.objectContaining({action: "reveal", path}));
});

const invokeFixture = () => vi.fn<FileInvoker>(async (request) => {
  switch (request.action) {
    case "tree": return tree;
    case "preview":
      return request.path === "report.csv" ? { ...source, text: 'Name,Value\nOne,"2,3"\n' } : source;
    case "resolve": return { kind: "location", location: { path: request.path }, entryKind: "file" };
    case "save": return { ...source, text: request.text, revision: "b".repeat(64) };
    default: return { kind: "ok" };
  }
});

describe("Files panel", () => {
  it("expands and filters the tree, selects an incoming line, and restores breadcrumbs", async () => {
    const invoke = invokeFixture();
    await render(invoke);
    expect(button("docs").getAttribute("aria-expanded")).toBe("false");
    expect(button("docs").tabIndex).toBe(0);
    await click(button("docs"));
    expect(button("docs").getAttribute("aria-expanded")).toBe("true");
    expect(button("link").disabled).toBe(true);
    await click(button("link"));
    expect(invoke.mock.calls.some(([request]) => request.action === "preview" && request.path === "link")).toBe(false);
    await input(field("Search Fixture project files"), "source");
    expect(treeRoot()!.querySelector('[data-item-path="report.csv"]')).toBeNull();
    await render(invoke, { requestedPath: { path: "docs/source.md", line: 2, column: 2 } });
    const editor = field<HTMLTextAreaElement>("File Contents");
    expect(editor.value).toBe("one\ntwo\nthree\n");
    expect(editor.value.slice(editor.selectionStart, editor.selectionEnd)).toBe("wo");

    const crumbs = container.querySelector("nav")!;
    await click(crumbs.querySelector<HTMLButtonElement>('button[title="docs"]')!);
    expect(container.querySelector("textarea")).toBeNull();
    expect(crumbs.textContent).toContain("source.md");
    await click(crumbs.querySelector<HTMLButtonElement>('button[title="docs/source.md"]')!);
    expect(field<HTMLTextAreaElement>("File Contents").value).toBe("one\ntwo\nthree\n");
  });

  it("follows the device wrap default until an explicit file preference is saved", async () => {
    const invoke = invokeFixture();
    const show = (wrap: boolean) => act(async () => root.render(
      <WordWrapDefault value={wrap}>
        <FilesPanel threadID={id} invoke={invoke} requestedPath={{ path: "docs/source.md" }} />
      </WordWrapDefault>,
    ));
    await show(false);
    expect(button("Enable word wrap").getAttribute("aria-pressed")).toBe("false");
    await show(true);
    await click(button("Disable word wrap"));
    expect(localStorage.getItem("hvc.files.word-wrap")).toBe("false");
    await act(async () => root.render(null));
    await show(true);
    expect(button("Enable word wrap").getAttribute("aria-pressed")).toBe("false");
  });

  it("opens the breadcrumb sibling menu with the shared menu control", async () => {
    await render(invokeFixture(), { requestedPath: { path: "docs/source.md" } });
    const browse = button("Browse Fixture project");
    await click(browse);
    const menuItem = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-slot="menu-item"]'))
      .find((item) => item.textContent?.trim() === "docs");
    expect(menuItem).toBeDefined();
    await click(menuItem!);
    expect(container.querySelector("textarea")).toBeNull();
    expect(button("docs").tabIndex).toBe(0);
  });

  it("autosaves typed content and keeps line endings across navigation", async () => {
    vi.useFakeTimers();
    const invoke = invokeFixture();
    await render(invoke, { requestedPath: { path: "docs/source.md" } });
    await input(field("File Contents"), "one\nupdated\nthree\n");
    expect(invoke.mock.calls.some(([request]) => request.action === "save")).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(invoke.mock.calls.find(([request]) => request.action === "save")?.[0]).toMatchObject({
      path: "docs/source.md", text: "one\r\nupdated\r\nthree\r\n", revision: source.revision,
    });
    expect(field<HTMLTextAreaElement>("File Contents").value).toBe("one\nupdated\nthree\n");
    expect(container.querySelector('[aria-label="Unsaved Files"]')).toBeNull();
  });

  it("retains an unsaved conflicting edit until the user discards it", async () => {
    vi.useFakeTimers();
    const invoke = vi.fn<FileInvoker>(async (request) => {
      if (request.action === "tree") return tree;
      if (request.action === "save") return { kind: "error", code: "changed" };
      return source;
    });
    await render(invoke, { requestedPath: { path: "docs/source.md" } });
    await input(field("File Contents"), "draft text");
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(container.textContent).toContain("The file changed on disk.");
    expect(field<HTMLTextAreaElement>("File Contents").value).toBe("draft text");

    await act(async () => root.render(null));
    await render(invoke, { requestedPath: { path: "docs/source.md" } });
    expect(field<HTMLTextAreaElement>("File Contents").value).toBe("draft text");
    await click(button("Discard Edits…"));
    await click(button("Discard Edits"));
    expect(field<HTMLTextAreaElement>("File Contents").value).toBe("one\ntwo\nthree\n");
    expect(container.querySelector('[aria-label="Unsaved Files"]')).toBeNull();
  });

  it("reconnects a pending edit when the checkout moves", async () => {
    vi.useFakeTimers();
    let moved = false;
    const invoke = vi.fn<FileInvoker>(async (request) => {
      if (request.action === "tree") return tree;
      if (request.action === "save") return moved
        ? { ...source, text: request.text, revision: "b".repeat(64) }
        : { kind: "error", code: "missing" };
      return source;
    });
    const requestedPath = { path: "docs/source.md" };
    await render(invoke, { requestedPath, workingDirectoryKey: "before-move" });
    await input(field("File Contents"), "pending");
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(container.textContent).toContain("The file or folder is missing.");
    moved = true;
    await render(invoke, { requestedPath, workingDirectoryKey: "after-move" });
    expect(field<HTMLTextAreaElement>("File Contents").value).toBe("pending");
    expect(invoke.mock.calls.filter(([request]) => request.action === "save")).toHaveLength(2);
    expect(container.querySelector('[aria-label="Unsaved Files"]')).toBeNull();
  });

  it("renders delimited files as a table and exposes the original source", async () => {
    const invoke = invokeFixture();
    await render(invoke);
    await click(button("report.csv"));
    expect(container.querySelector("tbody")?.textContent).toBe("NameValueOne2,3");
    await click(button("Show source"));
    expect(field<HTMLTextAreaElement>("File Contents").value).toBe('Name,Value\nOne,"2,3"\n');
  });

  it("opens a palette result at its matched line and sends a verified mention", async () => {
    const invoke = invokeFixture();
    const onMention = vi.fn();
    await render(invoke, {onMention, requestedPath: {path: "docs/source.md", line: 2}});
    const editor = field<HTMLTextAreaElement>("File Contents");
    expect(editor.value.slice(editor.selectionStart, editor.selectionEnd)).toBe("two");
    expect(document.querySelector('[aria-label="Search file contents"]')).toBeNull();
    const row = treeRoot()!.querySelector<HTMLButtonElement>('[data-item-path="docs/source.md"]')!;
    await act(async () => row.dispatchEvent(new MouseEvent("contextmenu", { composed: true, bubbles: true, cancelable: true })));
    await click(button("Mention in composer"));
    expect(onMention).toHaveBeenCalledWith("docs/source.md");
    expect(invoke.mock.calls.some(([request]) => request.action === "resolve" && request.path === "docs/source.md")).toBe(true);
  });

  it("ignores a delayed preview result after changing threads", async () => {
    const delayed = Promise.withResolvers<FileResponse>();
    const invoke = vi.fn<FileInvoker>(async (request) => {
      if (request.action === "tree") return tree;
      if (request.threadID === "other-thread") return { ...source, text: "other checkout" };
      return delayed.promise;
    });
    await render(invoke, { requestedPath: { path: "docs/source.md" } });
    await render(invoke, { threadID: "other-thread", requestedPath: { path: "docs/source.md" } });
    expect(field<HTMLTextAreaElement>("File Contents").value).toBe("other checkout");
    await act(async () => delayed.resolve({ ...source, text: "old checkout" }));
    expect(field<HTMLTextAreaElement>("File Contents").value).toBe("other checkout");
  });
});
