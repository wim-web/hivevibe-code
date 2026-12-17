// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { notificationKinds, type Outcome, type PushUpdate } from "../../../Remote/src/shared/protocol";
import { PushNotifications } from "../../../Remote/src/ui/PushNotifications";
import { LanguageProvider } from "../../../Remote/src/ui/text";

test("phone switches save individually without subscribing, revert on failure and allow muting every type", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const requestPermission = vi.fn();
  vi.stubGlobal("Notification", { permission: "default", requestPermission });
  vi.stubGlobal("PushManager", class {});
  const pushManager = { getSubscription: async () => null, subscribe: vi.fn() };
  vi.stubGlobal("navigator", { serviceWorker: { register: async () => {}, ready: Promise.resolve({ pushManager }) } });
  let push = { publicKey: "test", enabled: false, kinds: [...notificationKinds], thisDeviceOnly: false };
  const request = vi.fn(async ({ data }: { data: PushUpdate }): Promise<Outcome> => {
    push = { ...push, ...data };
    return { ok: true, push };
  });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<LanguageProvider value={true}><PushNotifications request={request} /></LanguageProvider>));
    const switches = [...host.querySelectorAll<HTMLButtonElement>('[aria-label="通知の種類"] [role="switch"]')];
    const source = host.querySelector<HTMLButtonElement>('[aria-label="依頼元"] [role="switch"]')!;
    const selected = () => switches.filter(button => button.getAttribute("aria-checked") === "true").map(button => button.textContent);
    const toggle = async (index: number) => act(async () => switches[index]!.click());
    const enable = host.querySelector<HTMLButtonElement>("button")!;
    expect(selected()).toEqual(["作業完了", "エラー", "承認待ち", "エージェントからの質問"]);
    expect(source.textContent).toBe("この端末からの依頼のみ");
    expect(source.getAttribute("aria-checked")).toBe("false");
    await act(async () => source.click());
    expect(request).toHaveBeenLastCalledWith({ data: { thisDeviceOnly: true } });
    expect(source.getAttribute("aria-checked")).toBe("true");
    await toggle(0);
    expect(request).toHaveBeenLastCalledWith({ data: { kinds: ["failed", "approval", "question"] } });
    request.mockResolvedValueOnce({ ok: false, error: "save" });
    await toggle(1);
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    expect(selected()).toEqual(["エラー", "承認待ち", "エージェントからの質問"]);
    for (const index of [1, 2, 3]) await toggle(index);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(request).toHaveBeenLastCalledWith({ data: { kinds: [] } });
    expect(enable.disabled).toBe(true);
    await toggle(2);
    expect(selected()).toEqual(["承認待ち"]);
    expect(enable.disabled).toBe(false);
    request.mockResolvedValueOnce({ ok: false, error: "save" });
    await act(async () => source.click());
    expect(source.getAttribute("aria-checked")).toBe("true");
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    await act(async () => source.click());
    expect(request).toHaveBeenLastCalledWith({ data: { thisDeviceOnly: false } });
    expect(source.getAttribute("aria-checked")).toBe("false");
    expect(selected()).toEqual(["承認待ち"]);
    expect(requestPermission).not.toHaveBeenCalled();
    expect(pushManager.subscribe).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
