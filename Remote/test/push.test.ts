import { runInNewContext } from "node:vm";
import { expect, test, vi } from "vitest";
import { enablePush, preparePush } from "../src/ui/PushNotifications";
import { notificationKinds } from "../src/shared/protocol";
import { origin, pair, startHost, threadID } from "./harness";

const endpoint = "https://web.push.apple.com/QWERTY";
const keys = { p256dh: "B" + "a".repeat(86), auth: "a".repeat(22) };
const publicKey = Buffer.alloc(65, 4).toString("base64url");

test("only the paired browser can change its subscription and only at a push service", async () => {
  const server = await startHost({ requestTimeoutMs: 2000 });
  const phone = server.browser();
  const call = (data: unknown) => phone.call("pushSettings", "POST", data);
  expect(await call({})).toEqual({ ok: false, error: "unpaired" });
  const device = await pair(server, phone);
  for (const url of ["https://127.0.0.1/path", "http://web.push.apple.com/token", "https://web.push.apple.com.evil.example/token",
    "https://web.push.apple.com:3000/test", "https://web.push.apple.com@localhost/token"]) {
    await expect(call({ subscription: { keys, endpoint: url } })).rejects.toBeTruthy();
  }
  await expect(call({ subscription: { keys: { ...keys, auth: "short" }, endpoint } })).rejects.toBeTruthy();
  for (const kinds of [["unknown"], ["done", "done"], "all", null]) {
    await expect(call({ kinds })).rejects.toBeTruthy();
  }
  await expect(call({ thisDeviceOnly: "true" })).rejects.toBeTruthy();
  expect(server.heard("push")).toHaveLength(0);
  for (const [subscription, kinds, thisDeviceOnly] of [[undefined, undefined], [{ endpoint, keys }, undefined],
    [undefined, ["question"]], [undefined, []], [null, undefined], [undefined, undefined, true], [undefined, undefined, false]] as const) {
    const pending = call({ subscription, kinds, thisDeviceOnly, device: "another device" });
    await expect.poll(() => server.heard("push").length).toBe(1);
    const event = server.heard("push")[0]!;
    expect(event.device).toBe(device.id);
    expect(event.subscription).toEqual(subscription);
    expect(event.kinds).toEqual(kinds);
    expect(event.thisDeviceOnly).toBe(thisDeviceOnly);
    const push = { publicKey, enabled: Boolean(subscription), kinds: [...kinds ?? notificationKinds], thisDeviceOnly: thisDeviceOnly ?? false };
    server.hub.handle({ type: "result", id: event.id, push });
    expect(await pending).toEqual({ ok: true, push });
    server.events.length = 0;
  }
});

test("asks for permission before subscribing and forwards only the endpoint and browser keys", async () => {
  const requestPermission = vi.fn().mockResolvedValueOnce("denied").mockResolvedValueOnce("granted");
  vi.stubGlobal("Notification", { permission: "default", requestPermission });
  try {
    const subscribe = vi.fn().mockResolvedValue({ endpoint, toJSON: () => ({ endpoint, expirationTime: null, keys }) });
    const save = vi.fn().mockResolvedValue({ publicKey, enabled: true });
    const device = { manager: { subscribe } as unknown as PushManager, publicKey, enabled: false, subscription: null,
      kinds: [...notificationKinds], thisDeviceOnly: false };
    await expect(enablePush(device, save)).rejects.toThrow("permission");
    expect(subscribe).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect((await enablePush(device, save)).enabled).toBe(true);
    expect(subscribe).toHaveBeenCalledWith({ userVisibleOnly: true, applicationServerKey: new Uint8Array(65).fill(4) });
    expect(save).toHaveBeenCalledWith({ endpoint, keys });
  } finally {
    vi.unstubAllGlobals();
  }
});

test("each added Mac uses its own push subscription on the same Worker origin", async () => {
  const primary = { pushManager: { getSubscription: vi.fn(async () => null) } };
  const secondary = { active: {}, pushManager: { getSubscription: vi.fn(async () => null) } };
  const register = vi.fn(async () => secondary);
  vi.stubGlobal("navigator", { serviceWorker: { register, ready: Promise.resolve(primary) } });
  vi.stubGlobal("window", { PushManager: {}, Notification: {} });
  try {
    const settings = { publicKey, enabled: false, kinds: [], thisDeviceOnly: false };
    expect(await preparePush(async () => settings)).toMatchObject({ manager: primary.pushManager });
    expect(await preparePush(async () => ({ ...settings, perMac: true }))).toMatchObject({ manager: secondary.pushManager });
    expect(register).toHaveBeenLastCalledWith("/push.js", { scope: "/push/" + publicKey + "/" });
    expect(primary.pushManager.getSubscription).toHaveBeenCalledOnce();
    expect(secondary.pushManager.getSubscription).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
  }
});

test("the worker uses the project name above the event and opens the paired thread on tap", async () => {
  const server = await startHost();
  const response = await server.browser().request("/push.js");
  expect(response.headers.get("content-type")).toContain("text/javascript");
  expect(response.headers.get("cache-control")).toBe("no-cache");
  const listeners = new Map<string, (event: object) => void>();
  const showNotification = vi.fn().mockResolvedValue(undefined);
  const openWindow = vi.fn();
  const matchAll = vi.fn().mockResolvedValue([]);
  const self = {
    navigator: { language: "ja-JP" }, location: { origin },
    clients: { matchAll, openWindow }, registration: { showNotification },
    addEventListener: (name: string, listener: (event: object) => void) => listeners.set(name, listener),
  };
  runInNewContext(await response.text(), { self, URL });
  const dispatch = (name: string, event: object) => new Promise(resolve => listeners.get(name)!({ ...event, waitUntil: resolve }));
  for (const [kind, text] of [["done", "完了"], ["failed", "エラー"], ["question", "質問"], ["approval", "承認"]]) {
    await dispatch("push", { data: { json: () => ({ projectName: "決済サービス", appName: "HiveVibe Code", kind, threadID, title: "secret" }) } });
    expect(showNotification).toHaveBeenLastCalledWith("決済サービス",
      { body: expect.stringContaining(text!), tag: threadID, renotify: true, data: { threadID }, icon: "/icon-180.png" });
  }
  await dispatch("push", { data: { json: () => ({ kind: "done", threadID, appName: "HiveVibe Code" }) } });
  expect(showNotification).toHaveBeenLastCalledWith("プロジェクトなし", expect.objectContaining({ body: "作業が完了しました。" }));
  await dispatch("push", { data: { json: () => ({ kind: "enabled" }) } });
  expect(showNotification).toHaveBeenLastCalledWith("通知設定", expect.objectContaining({ body: "確認通知です。" }));
  self.navigator.language = "en";
  await dispatch("push", { data: { json: () => ({ kind: "approval", threadID }) } });
  expect(showNotification).toHaveBeenLastCalledWith("No project", expect.objectContaining({ body: "Approval needed." }));
  expect(JSON.stringify(showNotification.mock.calls)).not.toContain("HiveVibe Code");
  expect(JSON.stringify(showNotification.mock.calls)).not.toContain("secret");
  const notification = { close: vi.fn(), data: { threadID } };
  await dispatch("notificationclick", { notification });
  expect(openWindow).toHaveBeenCalledWith(origin + "/t/" + threadID);
  const focus = vi.fn();
  matchAll.mockResolvedValueOnce([{ url: origin + "/t/" + threadID, focus }]);
  await dispatch("notificationclick", { notification });
  expect(focus).toHaveBeenCalledOnce();
  expect(openWindow).toHaveBeenCalledOnce();
  notification.data.threadID = "https://evil.example";
  await dispatch("notificationclick", { notification });
  expect(openWindow).toHaveBeenLastCalledWith(origin + "/");
  const device = crypto.randomUUID();
  await dispatch("push", { data: { json: () => ({ kind: "done", threadID, device }) } });
  const options = showNotification.mock.calls.at(-1)![1];
  expect(options.data).toEqual({ threadID, device });
  expect(options.tag).toBe(device + ":" + threadID);
  await dispatch("notificationclick", { notification: { ...notification, data: options.data } });
  expect(openWindow).toHaveBeenLastCalledWith(origin + "/t/" + threadID + "#device=" + device);
});
