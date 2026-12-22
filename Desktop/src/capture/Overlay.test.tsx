// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { adjust, cropPixels, type CaptureBridge } from "./model";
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

test("release keeps an adjustable region, choosing a thread doesn't capture, and Enter explicitly confirms", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  const take = vi.fn(async () => undefined);
  const destination = { windowID: 3, threadID: "other" };
  const bridge: CaptureBridge = {
    load: async () => ({ language: "en", choices: [{ ...destination, title: "Graph", project: "orbit" }] }),
    take, close: vi.fn(), drag: vi.fn(),
  };
  const pointer = (target: Element, type: string, clientX: number, clientY: number) => {
    Object.assign(target, { setPointerCapture() {} });
    act(() => { target.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 5, clientX, clientY })); });
  };
  const key = (key: string) => act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key })); });
  try {
    await act(async () => root.render(<Overlay bridge={bridge}/>));
    const stage = node.querySelector(".cap-stage")!;
    pointer(stage, "pointerdown", 250, 220);
    pointer(stage, "pointerup", 100, 80);
    pointer(node.querySelector(".cap-region")!, "pointerdown", 120, 100);
    pointer(stage, "pointerup", 145, 110);
    key("Enter");
    expect(node.querySelector('[role="option"]')?.textContent).toContain("Window 3");
    key("Enter");
    expect(take).not.toHaveBeenCalled();
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" })); });
    expect(take).toHaveBeenCalledExactlyOnceWith({ x: 125, y: 90, width: 150, height: 140 }, destination);
    key("Escape");
    expect(bridge.close).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    node.remove();
  }
});
