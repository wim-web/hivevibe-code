// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Snapshot } from "../domain";
import { type TaskInvoke } from "./TaskEditor";
import SettingsTasks from "./Tasks";

const projectID = "00000000-0000-4000-8000-000000000031";
const snapshot: Snapshot = {
  revision: 0,
  threads: {},
  workspace: {
    automationTasks: [],
    delegatedTasks: [],
    model: { provider: "codex", model: "fixture", endpoint: "", contextWindow: 8192 },
    selectedProject: projectID,
    projects: [{ id: projectID, path: "/fixture", title: "Fixture", conversations: [] }],
  },
};
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

it("uses shared controls in the scheduled task editor without changing its form fields", async () => {
  const invoke = vi.fn<TaskInvoke>(async request => {
    if (request.kind === "errors") return { kind: "errors", errors: {} };
    return { kind: "ok" };
  });
  await act(async () => root.render(<SettingsTasks provider={async () => ({ type: "ok" })} snapshot={snapshot} invoke={invoke} openThread={vi.fn()}/>));
  const create = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "New task");
  expect(create).toBeDefined();
  await act(async () => create?.click());

  const editor = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(editor.querySelector(".tasks-schedule [data-slot=input-control]")).not.toBeNull();
  expect(editor.querySelectorAll(".tasks-schedule [data-slot=textarea-control]")).toHaveLength(2);
  expect(editor.querySelectorAll(".tasks-schedule [data-slot=select-trigger]").length).toBeGreaterThan(1);
  expect(editor.querySelector(".tasks-schedule [data-slot=switch]")).not.toBeNull();
  expect(editor.querySelector(".provider-model-chip")).not.toBeNull();
  expect(editor.textContent).toContain("Prompt");
  expect(editor.textContent).toContain("Fix prompt after approval");
  expect(editor.textContent).toContain("Create task");
});
