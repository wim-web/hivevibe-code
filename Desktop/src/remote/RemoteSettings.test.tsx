// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { setLanguage } from "../i18n";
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
    expect(host.textContent).toContain("Cloudflare CLI permission to edit Workers and Realtime");
    expect(host.textContent).toContain("revoke the CLI tokens");
    expect(host.textContent).toContain("Mac token and TURN key");
    expect(host.querySelector('input[type="password"]')).toBeNull();
    await click("Set up Cloudflare");
    expect(invoke).toHaveBeenLastCalledWith({ type: "setupCloudflare", update: false });

    await draw(login);
    expect(host.textContent).toContain("APRV-CODE");
    expect(button("Tailscale")?.disabled).toBe(true);
    expect(button("WebRTC")?.disabled).toBe(true);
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
    expect(host.textContent).toContain("revoke the CLI tokens");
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

const macOrigin = `https://hvc-remote-${"1".repeat(24)}.personal.workers.dev`;
const mac = { id: "a1b2c3d4e5f6" + "0".repeat(52), name: "Office Mac" };
const fingerprint = "A1B2-C3D4-E5F6";
const rtcOff: RemoteResponse = {
  enabled: false, mode: "webrtc", phase: { kind: "off" }, openPages: 0, devices: [], cloudflareAvailable: true, macEnrollmentAvailable: true,
};

function macSettingsFixture(invoke: (request: RemoteRequest) => Promise<RemoteResponse>) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const copy = vi.fn();
  const open = vi.fn();
  return {
    host, copy, open,
    draw: (response: RemoteResponse) => act(async () => {
      root.render(<RemoteSettings invoke={invoke} response={response} machineName={mac.name} writeClipboard={copy} openExternal={open} />);
    }),
    button: (name: string) => Array.from(host.querySelectorAll("button")).find(el => el.textContent === name),
    async input(selector: string, value: string) {
      const field = host.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
      const prototype = field.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      await act(async () => {
        Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(field, value);
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
    },
    async clear() {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

it("switches between active transports without asking the user to turn access off", async () => {
  const rtc: RemoteResponse = { ...rtcOff, enabled: true, rtcOrigin: macOrigin, rtcManaged: true,
    phase: { kind: "ready", address: macOrigin }, openPages: 1 };
  const tailnet: RemoteResponse = { ...rtc, mode: "tailscale", phase: { kind: "starting" }, openPages: 0 };
  const switching = Promise.withResolvers<RemoteResponse>();
  const invoke = vi.fn(async (request: RemoteRequest) => request.type === "transport" && request.mode === "webrtc" ? rtc : tailnet)
    .mockReturnValueOnce(switching.promise);
  const { host, draw, button, clear } = macSettingsFixture(invoke);
  const click = (name: string) => act(async () => button(name)!.click());
  try {
    await draw(rtc);
    await click("WebRTC");
    expect(invoke).not.toHaveBeenCalled();
    await click("Tailscale");
    expect(invoke).toHaveBeenCalledExactlyOnceWith({ type: "transport", mode: "tailscale" });
    expect(button("WebRTC")?.disabled).toBe(true);
    expect(host.querySelector('[data-testid="remote-access-address"]')).toBeNull();
    await act(async () => switching.resolve(tailnet));
    await draw(tailnet);
    expect(button("Tailscale")?.getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("true");
    expect(host.textContent).toContain("Setting up Tailscale Serve");
    expect(button("Add a Mac")).toBeDefined();
    await draw({ ...tailnet, phase: { kind: "ready", address: "https://mac.example.ts.net" } });
    expect(host.querySelector('[data-testid="remote-access-address"]')?.textContent).toBe("https://mac.example.ts.net");
    await draw(tailnet);
    await click("WebRTC");
    expect(invoke).toHaveBeenLastCalledWith({ type: "transport", mode: "webrtc" });
    await draw({ ...rtc, phase: { kind: "problem", problem: { kind: "rtcOffline" } } });
    await click("Tailscale");
    expect(invoke).toHaveBeenLastCalledWith({ type: "transport", mode: "tailscale" });
    expect(invoke).toHaveBeenCalledTimes(3);
    await draw({ ...tailnet, rtcManaged: undefined, rtcOrigin: undefined });
    expect(host.textContent).toContain("Selecting WebRTC turns off remote access");
  } finally {
    await clear();
  }
});

it.each([
  [500, /Worker returned HTTP 500.*automatically.*deploy/i, /Worker が HTTP 500.*自動.*公開直後/],
  [401, /refused.*HTTP 401.*automatically/i, /接続を拒否.*HTTP 401.*自動/],
  [403, /refused.*HTTP 403.*automatically/i, /接続を拒否.*HTTP 403.*自動/],
  [404, /Worker returned HTTP 404.*automatically/i, /Worker が HTTP 404.*自動/],
  [undefined, /Worker.*reconnecting automatically/i, /Worker.*自動.*接続/],
] as const)("shows the signaling failure and retry guidance for HTTP %s", async (httpStatus, en, ja) => {
  const { host, draw, clear } = macSettingsFixture(async () => rtcOff);
  try {
    for (const [locale, message] of [["en", en], ["ja", ja]] as const) {
      setLanguage(locale);
      await draw({ ...rtcOff, enabled: true, rtcOrigin: macOrigin,
        phase: { kind: "problem", problem: { kind: "rtcOffline", httpStatus } } });
      const status = host.querySelector('[role="status"]')?.textContent;
      expect(status).toMatch(message);
      expect(status).not.toMatch(/URL|token|トークン/i);
    }
  } finally {
    setLanguage(navigator.language);
    await clear();
  }
});

it("copies a public registration request, waits for approval and leaves access off", async () => {
  const awaiting: RemoteResponse = { ...rtcOff, macEnrollment: { origin: macOrigin, registration: mac, expiresAt: Date.now() + 600_000, step: "waiting" } };
  const member: RemoteResponse = { ...rtcOff, rtcOrigin: macOrigin, rtcRole: "member" };
  const invoke = vi.fn(async (request: RemoteRequest) => request.type === "beginMacEnrollment" ? awaiting : member);
  const { host, copy, open, draw, button, input, clear } = macSettingsFixture(invoke);
  const click = (name: string) => act(async () => button(name)!.click());
  try {
    await draw(rtcOff);
    await click("Register this Mac");
    expect(host.querySelector<HTMLInputElement>('input[autocomplete="off"]:not([type="url"])')?.value).toBe(mac.name);
    await input('input[type="url"]', macOrigin + "/extra");
    expect(button("Create registration request")?.disabled).toBe(true);
    await input('input[type="url"]', macOrigin + "/");
    await click("Create registration request");
    expect(invoke).toHaveBeenLastCalledWith({ type: "beginMacEnrollment", origin: macOrigin, name: mac.name });
    await draw(awaiting);
    expect(host.textContent).toContain(macOrigin);
    expect(host.textContent).toContain(fingerprint);
    expect(host.textContent).toContain("Expires in ");
    expect(host.querySelector('[role="switch"]')?.hasAttribute("data-disabled")).toBe(true);
    expect(button("Set up Cloudflare")).toBeUndefined();
    await click("Copy registration request");
    expect(copy).toHaveBeenCalledExactlyOnceWith(JSON.stringify(mac));
    await click("Finish registration");
    expect(invoke).toHaveBeenLastCalledWith({ type: "finishMacEnrollment", id: mac.id });
    expect(open).not.toHaveBeenCalled();

    await draw(member);
    expect(host.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("false");
    expect(button("Add a Mac")).toBeDefined();
    expect(button("Update Worker")).toBeUndefined();
    expect(button("Advanced settings")).toBeUndefined();
    await click("Remove registration");
    expect(host.textContent).toContain("Remove the keys and phone pairings from this Mac?");
    await click("Remove registration");
    expect(invoke).toHaveBeenLastCalledWith({ type: "forgetRtc" });
  } finally {
    await clear();
  }
});

it.each([
  ["a Mac with the Worker setup", { rtcManaged: true }],
  ["a Mac added to the Worker", { rtcRole: "member" }],
] as const)("lets %s copy the Worker URL and approve the pasted request", async (_label, configuration) => {
  const ready: RemoteResponse = { ...rtcOff, ...configuration, enabled: true, rtcOrigin: macOrigin,
    phase: { kind: "ready", address: macOrigin } };
  const invoke = vi.fn<(request: RemoteRequest) => Promise<RemoteResponse>>()
    .mockResolvedValueOnce(ready)
    .mockResolvedValueOnce({ ...ready, approvedMacID: mac.id });
  const { host, copy, draw, button, input, clear } = macSettingsFixture(invoke);
  const click = (name: string) => act(async () => button(name)!.click());
  try {
    await draw(ready);
    await click("Copy Worker URL");
    expect(copy).toHaveBeenCalledExactlyOnceWith(macOrigin);
    await click("Add a Mac");
    await input("textarea", JSON.stringify({ ...mac, hostToken: "unexpected" }));
    expect(button("Approve Mac")).toBeUndefined();
    await input("textarea", JSON.stringify(mac));
    expect(host.textContent).toContain(fingerprint);
    expect(invoke).not.toHaveBeenCalled();
    await click("Approve Mac");
    expect(invoke).toHaveBeenLastCalledWith({ type: "approveMac", registration: mac });
    expect(host.querySelector("textarea")?.value).toBe(JSON.stringify(mac));
    await click("Approve Mac");
    expect(invoke.mock.calls).toEqual([[{ type: "approveMac", registration: mac }], [{ type: "approveMac", registration: mac }]]);
    expect(button("Approve Mac")).toBeUndefined();
    expect(host.textContent).toContain("Mac approved. Finish registration on the other Mac.");
    expect(button("Revoke")).toBeUndefined();
    expect(button("Refresh Macs")).toBeUndefined();
  } finally {
    await clear();
  }
});

it("shows how to recover when the Worker denies the Mac's saved registration", async () => {
  const { host, draw, button, clear } = macSettingsFixture(async () => rtcOff);
  try {
    await draw({ ...rtcOff, enabled: true, rtcOrigin: macOrigin, rtcRole: "member", phase: { kind: "problem", problem: { kind: "rtcRevoked" } } });
    expect(host.textContent).toContain("The Worker did not accept this Mac’s registration.");
    expect(button("Try again")).toBeUndefined();
    expect(button("Pair a device")?.disabled).toBe(true);
  } finally {
    await clear();
  }
});
