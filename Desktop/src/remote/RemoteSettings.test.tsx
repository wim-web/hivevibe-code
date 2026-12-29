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
    expect(host.querySelectorAll('input[type="password"]')).toHaveLength(0);
    await click("Advanced settings");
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

it("sets up Cloudflare from the off state and guides approval and account selection", async () => {
  Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const attempt = "f0b5cfe2-fdee-4eb1-b372-ad6acd1a6ba5";
  const off: RemoteResponse = { enabled: false, mode: "tailscale", phase: { kind: "off" }, openPages: 0, devices: [], cloudflareAvailable: true };
  const url = "https://dash.cloudflare.com/oauth2/device";
  const login: RemoteResponse = { ...off, cloudflareSetup: { id: attempt, step: { kind: "login", url, code: "APRV-CODE" } } };
  const invoke = vi.fn(async (_request: RemoteRequest) => login);
  const openExternal = vi.fn();
  const draw = (response: RemoteResponse) => act(async () => {
    root.render(<RemoteSettings invoke={invoke} response={response} openExternal={openExternal} />);
  });
  const button = (name: string) => Array.from(host.querySelectorAll("button")).find(el => el.textContent === name);
  const click = (name: string) => act(async () => button(name)!.click());
  try {
    await draw(off);
    expect(invoke).not.toHaveBeenCalled();
    expect(host.textContent).toContain("All phones you pair share this setup.");
    expect(host.textContent).toContain("Cloudflare usage fees may apply.");
    expect(host.querySelector('input[type="password"]')).toBeNull();
    await click("Set up Cloudflare");
    expect(invoke).toHaveBeenLastCalledWith({ type: "setupCloudflare", update: false });

    await draw(login);
    expect(host.textContent).toContain("APRV-CODE");
    expect(openExternal).toHaveBeenCalledExactlyOnceWith(url);
    await draw(login);
    expect(openExternal).toHaveBeenCalledOnce();
    expect(host.querySelector('[role="switch"]')?.hasAttribute("data-disabled")).toBe(true);
    await act(async () => host.querySelector<HTMLAnchorElement>("a")!.click());
    expect(openExternal).toHaveBeenCalledTimes(2);
    await draw({ ...off, cloudflareSetup: { id: attempt, step: {
      kind: "account", accounts: [{ id: "personal", name: "My account" }, { id: "company", name: "Work" }],
    } } });
    await click("Work");
    expect(invoke).toHaveBeenLastCalledWith({ type: "chooseCloudflareAccount", attempt, id: "company" });
    await click("Cancel setup");
    expect(invoke).toHaveBeenLastCalledWith({ type: "cancelCloudflare", attempt });

    const configured: RemoteResponse = { ...off, mode: "webrtc", rtcOrigin: "https://phone.example.workers.dev" };
    await draw(configured);
    expect(button("Update Worker")).toBeUndefined();
    await draw({ ...configured, rtcManaged: true, cloudflareError: "Cloudflare approval expired." });
    expect(host.textContent).toContain("Cloudflare is ready.");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Cloudflare approval expired.");
    expect(host.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("false");
    await click("Update Worker");
    expect(invoke).toHaveBeenLastCalledWith({ type: "setupCloudflare", update: true });
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
  expect(invoke).toHaveBeenLastCalledWith({ type: "cancelCloudflare", attempt });
});
