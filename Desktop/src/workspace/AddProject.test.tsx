// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { AddProject } from "./AddProject";
import type { ProjectRequest, ProjectResponse } from "./project-contract";

const actEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean };
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  actEnvironment.IS_REACT_ACT_ENVIRONMENT = false;
});

const click = (button: HTMLElement) => act(async () => button.click());
function button(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === label);
  if (!found) throw new Error(`Missing button ${label}.`);
  return found;
}

test("keyboard selects a ghq repository and Browse stays accessible", async () => {
  const close = vi.fn();
  const invoke = vi.fn(async (request: ProjectRequest): Promise<ProjectResponse> => {
    if (request.op === "catalog") return { type: "catalog", catalog: {
      root: "/ghq",
      repositories: ["alpha", "beta"].map((name) => ({
        id: name, name, location: "github.com/fixture", relativePath: "github.com/fixture/" + name,
        path: "/ghq/github.com/fixture/" + name, registered: false,
      })),
    } };
    return { type: "done" };
  });
  await act(async () => root.render(<AddProject invoke={invoke} onClose={close} />));
  const search = document.querySelector<HTMLInputElement>("[role=combobox]")!;
  expect(document.activeElement).toBe(search);
  expect(button("Browse…")).toBeDefined();
  const key = (key: string) => act(async () => {
    search.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });
  await key("ArrowDown");
  expect(document.querySelector("[aria-selected=true]")?.textContent).toContain("beta");
  await key("Enter");
  expect(invoke.mock.calls.filter(([request]) => request.op === "openRepository")).toEqual([[{ op: "openRepository", repositoryID: "beta" }]]);
  expect(close).toHaveBeenCalledOnce();
});

test("Pi discovery from Welcome registers checked projects and opens a transcript", async () => {
  const close = vi.fn();
  let registered = false;
  const invoke = vi.fn(async (request: ProjectRequest): Promise<ProjectResponse> => {
    if (request.op === "scanPi") return {
      type: "pi", skipped: 1, limited: false,
      projects: [{
        id: "folder", title: "Fixture", path: "/fixture", registered,
        sessions: [{ id: "session", title: "Named session", firstMessage: "Example", modified: 0 }],
      }],
    };
    if (request.op === "registerPi") registered = true;
    return { type: "done" };
  });
  await act(async () => root.render(<AddProject invoke={invoke} initialMode="pi" onClose={close} />));
  expect(invoke).toHaveBeenCalledWith({ op: "scanPi" });
  expect(button("Register selected").disabled).toBe(true);
  await click(document.querySelector<HTMLElement>("[role=checkbox]")!);
  await click(button("Register selected"));
  expect(invoke).toHaveBeenCalledWith({ op: "registerPi", candidateIDs: ["folder"] });
  expect(document.querySelector("[role=checkbox]")).toBeNull();
  expect(close).not.toHaveBeenCalled();
  await act(async () => { document.querySelector("details")!.open = true; });
  await click(button("Open transcript"));
  expect(invoke).toHaveBeenLastCalledWith({ op: "openPiSession", candidateID: "folder", sessionID: "session" });
  expect(close).toHaveBeenCalledOnce();
});
