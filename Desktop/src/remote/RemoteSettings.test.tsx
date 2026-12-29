// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { RemoteRequest, RemoteResponse } from "./contract";
import { RemoteSettings } from "./RemoteSettings";

it("keeps remote access off during mount and uses the same settings controls in each phase", async () => {
  Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const off: RemoteResponse = {enabled: false, openPages: 0, phase: {kind: "off"}, devices: []};
  const invoke = vi.fn(async (_request: RemoteRequest) => off);
  const address = "https://test.invalid";
  const copy = vi.fn();
  const draw = async (response: RemoteResponse) => act(async () => {
    root.render(<RemoteSettings invoke={invoke} response={response} writeClipboard={copy} />);
  });
  const click = async (name: string) => act(async () => {
    const button = Array.from(host.querySelectorAll("button")).find(el => el.textContent === name);
    expect(button?.dataset.slot).toBe("button");
    button!.click();
  });
  try {
    await draw(off);
    const toggle = host.querySelector<HTMLElement>('[role="switch"]')!;
    expect(toggle.dataset.slot).toBe("switch");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(invoke).not.toHaveBeenCalled();
    await act(async () => toggle.click());
    expect(invoke).toHaveBeenCalledWith({type: "setEnabled", enabled: true});
    await draw({ ...off, mode: "webrtc" });
    expect(host.querySelectorAll('input[type="password"]')).toHaveLength(2);
    expect(host.querySelector<HTMLElement>('[role="switch"]')!.hasAttribute("data-disabled")).toBe(true);
    expect(host.textContent).not.toContain("Tailscale Serve");
    await draw({ ...off, mode: "webrtc", rtcOrigin: "https://personal.example.com" });
    expect(host.querySelector<HTMLElement>('[role="switch"]')!.hasAttribute("data-disabled")).toBe(false);
    expect(host.querySelectorAll('input[type="password"]')).toHaveLength(0);
    const ready: RemoteResponse = {...off, enabled: true, phase: {kind: "ready", address},
      devices: [{id: "f0b5cfe2-fdee-4eb1-b372-ad6acd1a6ba5", login: "fixture", name: "Example", pairedAt: 100, notifications: true}]};
    await draw(ready);
    expect(host.textContent).toContain("Notifications on");
    await click("Copy");
    expect(copy).toHaveBeenCalledWith(address);
    await click("Remove");
    await click("Cancel");
    expect(invoke).toHaveBeenCalledTimes(1);
    await draw({...ready, phase: {kind: "problem", problem: {kind: "tailscaleMissing"}}});
    expect(host.textContent).toContain("Tailscale is not installed");
    await click("Try again");
    expect(invoke).toHaveBeenLastCalledWith({type: "retry"});
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
