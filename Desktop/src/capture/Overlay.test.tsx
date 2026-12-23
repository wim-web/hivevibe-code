// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { adjust, cropPixels, type CaptureBridge, type Choices } from "./model";
import { Overlay } from "./Overlay";

test("normalizes reverse draws, clamps moving and resizing, and maps both edges to display pixels", () => {
  const screen = { width: 800, height: 600 };
  const start = { x: 700, y: 500 };
  const initial = { x: 200, y: 100, width: 500, height: 400 };
  expect(adjust({ start, initial, grip: "draw" }, { x: 200, y: 100 }, screen)).toEqual(initial);
  expect(adjust({ start, initial, grip: "move" }, { x: 999, y: -99 }, screen)).toEqual({ ...initial, x: 300, y: 0 });
  expect(adjust({ start, initial, grip: "se" }, { x: 100, y: 700 }, screen)).toEqual({ x: 100, y: 100, width: 100, height: 500 });
  expect(cropPixels(initial, screen, { width: 1200, height: 900 })).toEqual({ x: 300, y: 150, width: 750, height: 600 });
});

async function mount(choices: Choices, take: CaptureBridge["take"]) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  const bridge = {
    load: async () => ({ language: "en", ...choices }), take, close: vi.fn(), drag: vi.fn(),
    allow: vi.fn(async () => ({ name: "Fixture", icon: "data:image/png;base64,icon" })),
  } satisfies CaptureBridge;
  const pointer = (target: Element, type: string, clientX: number, clientY: number) => {
    Object.assign(target, { setPointerCapture() {} });
    act(() => { target.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 5, clientX, clientY })); });
  };
  const key = (key: string) => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key })); });
  await act(async () => root.render(<Overlay bridge={bridge}/>));
  const stage = node.querySelector(".cap-stage")!;
  pointer(stage, "pointerdown", 250, 220);
  pointer(stage, "pointerup", 100, 80);
  return { node, stage, bridge, pointer, key, unmount() { act(() => root.unmount()); node.remove(); } };
}

test("release keeps an adjustable region, choosing a thread doesn't capture, and Enter explicitly confirms", async () => {
  const take = vi.fn(async () => undefined);
  const destination = { windowID: 3, target: { threadID: "other" } };
  const { node, stage, bridge, pointer, key, unmount } = await mount({ starts: [], threads: [
    { ...destination, title: "Graph", project: "orbit", shown: true },
    { windowID: 1, target: { threadID: "hidden" }, title: "Notes", project: "kiln", shown: false },
  ] }, take);
  try {
    pointer(node.querySelector(".cap-region")!, "pointerdown", 120, 100);
    pointer(stage, "pointerup", 145, 110);
    await key("Enter");
    expect([...node.querySelectorAll('[role="option"]')].map(option => option.textContent)).toEqual(["Graphorbit · Window 3", "Noteskiln", "New thread"]);
    await key("Enter");
    expect(take).not.toHaveBeenCalled();
    await key("Enter");
    expect(take).toHaveBeenCalledExactlyOnceWith({ x: 125, y: 90, width: 150, height: 140 }, destination);
    await key("Escape");
    expect(bridge.close).toHaveBeenCalledOnce();
  } finally { unmount(); }
});

test("a single row leads from the threads to the projects where a new one can start", async () => {
  const start = (projectID: string | null, project: string) =>
    ({ windowID: 3, target: { projectID }, title: "New thread", project, shown: false, projectless: !projectID });
  const take = vi.fn(async () => undefined);
  const { node, bridge, key, unmount } = await mount({
    threads: [{ windowID: 3, target: { threadID: "one" }, title: "Graph", project: "orbit", shown: true }],
    starts: [start("orbit", "orbit"), start(null, "No project"), start("kiln", "kiln")],
  }, take);
  const options = () => [...node.querySelectorAll('[role="option"]')].map(option =>
    (option.getAttribute("aria-selected") === "true" ? "> " : "") + option.textContent);
  try {
    await key("Enter");
    expect(options()).toEqual(["> Graphorbit", "New thread"]);
    await key("ArrowDown");
    expect(options()).toEqual(["Graphorbit", "> New thread"]);
    await key("Enter");
    expect(options()).toEqual(["> orbit", "No project", "kiln"]);
    await key("Escape");
    expect(options()).toEqual(["> Graphorbit", "New thread"]);
    expect(bridge.close).not.toHaveBeenCalled();
    await key("ArrowDown");
    await key("Enter");
    await key("ArrowDown");
    await key("ArrowDown");
    await key("ArrowDown");
    await key("Enter");
    expect(node.querySelector(".cap-destination")?.textContent).toBe("kilnNew thread");
    expect(take).not.toHaveBeenCalled();
    await key("Enter");
    expect(take).toHaveBeenCalledExactlyOnceWith(expect.anything(), { windowID: 3, target: { projectID: "kiln" } });
  } finally { unmount(); }
});

test("without threads the menu starts with the projects", async () => {
  const { node, bridge, key, unmount } = await mount({ threads: [], starts: [
    { windowID: 3, target: { threadID: "blank" }, title: "New thread", project: "orbit", shown: false },
    { windowID: 3, target: { projectID: null }, title: "New thread", project: "No project", shown: false, projectless: true },
  ] }, async () => undefined);
  try {
    await key("Enter");
    expect([...node.querySelectorAll('[role="option"]')].map(option => option.textContent)).toEqual(["orbit", "No project"]);
    expect(node.querySelector('[aria-label="Back to threads"]')).toBeNull();
    await key("Escape");
    expect(node.querySelector('[role="listbox"]')).toBeNull();
    expect(bridge.close).not.toHaveBeenCalled();
  } finally { unmount(); }
});

test("without screen access the overlay offers System Settings and then a draggable app icon", async () => {
  const { node, bridge, unmount } = await mount({ threads: [], starts: [] }, async () => ({ kind: "permission" }));
  const button = (text: string) => [...node.querySelectorAll("button")].find(el => el.textContent?.includes(text));
  try {
    expect(button("Open System Settings")).toBeUndefined();
    await act(async () => button("Capture only")!.click());
    expect(bridge.allow).not.toHaveBeenCalled();
    await act(async () => button("Open System Settings")!.click());
    expect(node.textContent).toContain("Turn on Fixture in the list");
    act(() => { node.querySelector("img")!.dispatchEvent(new Event("dragstart", { bubbles: true, cancelable: true })); });
    expect(bridge.drag).toHaveBeenCalledOnce();
  } finally { unmount(); }
});
