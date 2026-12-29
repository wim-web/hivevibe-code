import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { acceptAccessFragment, accessStorageUnavailable, forgetAccess, remember, rememberMacName, savedMacs, selectDevice,
  startAccess, unknownDevice, type Access } from "../src/peer/access";
import { createPhone, phoneChannel, readAccess } from "../src/peer/connection";
import { digest, randomSecret, seal, sealingKey, unseal } from "../src/shared/rtc";
import { MacConnections } from "../src/ui/MacConnections";
import { Attachments } from "../src/ui/attachments";
import { rememberStartingProject, startingProject } from "../src/ui/projects";
import { LanguageProvider } from "../src/ui/text";

const origin = "https://phone.example.test";
const macA = { phone: "a".repeat(64), id: "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa", token: "a".repeat(43) };
const macB = { phone: "b".repeat(64), id: "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb", token: "b".repeat(43) };
const macAAgain = { ...macA, id: "cccccccc-cccc-4ccc-cccc-cccccccccccc", token: "c".repeat(43) };
const invite = (mac: Access) => "#hvc=" + mac.phone + "." + "x".repeat(43);

function memory(): Storage {
  const entries = new Map<string, string>();
  return {
    get length() { return entries.size; },
    key: index => [...entries.keys()][index] ?? null,
    getItem: key => entries.get(key) ?? null,
    setItem: (key, value) => { entries.set(key, value); },
    removeItem: key => { entries.delete(key); },
    clear: () => { entries.clear(); },
  };
}

function open(tab: Storage, path = "/") {
  const url = new URL(path, origin);
  vi.stubGlobal("sessionStorage", tab);
  vi.stubGlobal("location", url);
  vi.stubGlobal("history", {
    state: null,
    replaceState: (_state: unknown, _title: string, path: string) => { url.href = new URL(path, url).href; },
  });
  startAccess();
  return url;
}

function completePairing(mac: Access, name?: string) {
  expect(readAccess()).toMatchObject({ phone: mac.phone, id: "invite" });
  remember(mac, readAccess()!);
  if (name) rememberMacName(mac, name);
  expect(readAccess()).toEqual(mac);
}

function bothMacs() {
  const tab = memory();
  open(tab, "/" + invite(macA));
  completePairing(macA, "Office Mac");
  open(tab, "/" + invite(macB));
  completePairing(macB, "Home Mac");
  return tab;
}

beforeEach(() => vi.stubGlobal("localStorage", memory()));
afterEach(() => vi.unstubAllGlobals());

test("migrates a v1 pairing and keeps it through a v1 or new invitation", () => {
  localStorage.setItem("hvc.webrtc.v1", JSON.stringify(macA));
  const oldTab = memory();
  oldTab.setItem("hvc.webrtc.v1", JSON.stringify({ ...macB, id: "invite" }));
  open(oldTab);
  expect(readAccess()).toMatchObject({ phone: macB.phone, id: "invite" });
  expect(savedMacs()).toMatchObject([{ id: macA.id, active: false }]);
  expect(open(oldTab, "/?return=1" + invite(macA)).href).toBe(origin + "/?return=1");
  expect(readAccess()).toMatchObject({ phone: macA.phone, id: "invite" });

  open(memory());
  expect(readAccess()).toEqual(macA);
  open(oldTab);
  expect(readAccess()).toMatchObject({ phone: macA.phone, id: "invite" });
  selectDevice(macA.id);
  expect(readAccess()).toEqual(macA);
});

test("moves the old project selection and outstanding uploads only to the original Mac", () => {
  const tab = memory();
  localStorage.setItem("hvc.webrtc.v1", JSON.stringify(macA));
  localStorage.setItem("hvc.remote.newThreadProject", JSON.stringify("two"));
  localStorage.setItem("hvc.remote.filter", JSON.stringify(["one"]));
  localStorage.setItem("hvc.remote.collapsed", JSON.stringify(["folder"]));
  tab.setItem("hvc.remote.uploads", JSON.stringify(["old-file"]));
  open(tab, "/" + invite(macB));
  completePairing(macB);
  const list = { projects: ["default", "one", "two"].map(id => ({ id, title: id, monogram: id, threads: [] })),
    snoozed: [], settled: [] };
  expect(startingProject(list)).toBe("default");
  const discard = vi.fn();
  const cleanup = () => {
    const files = new Attachments(tab);
    files.discard = discard;
    files.reclaim();
  };
  cleanup();
  expect(discard).not.toHaveBeenCalled();
  selectDevice(macA.id);
  expect(startingProject(list)).toBe("one");
  expect(localStorage.getItem("hvc.remote.collapsed." + macA.id)).toBe('["folder"]');
  localStorage.removeItem("hvc.remote.filter." + macA.id);
  expect(startingProject(list)).toBe("two");
  cleanup();
  expect(discard).toHaveBeenCalledExactlyOnceWith("old-file");
});

test("pins a tab across reloads and offline retries while another tab changes the default", async () => {
  const tabB = bothMacs();
  const tabA = memory();
  open(tabA);
  expect(readAccess()).toEqual(macB);
  selectDevice(macA.id);

  open(tabB);
  expect(readAccess()).toEqual(macB);
  open(memory());
  expect(readAccess()).toEqual(macA);
  open(tabB);
  selectDevice(macB.id);

  open(tabA);
  expect(readAccess()).toEqual(macA);
  const connect = vi.fn(async (access: Access) => {
    if (access.phone === macA.phone) throw new Error("offline");
    return { request: async () => Response.json(access.id), close() {} };
  });
  const phone = createPhone(connect);
  await expect(phone.request("/api/events")).rejects.toThrow("offline");
  await expect(phone.request("/api/events")).rejects.toThrow("offline");
  expect(connect.mock.calls.map(([access]) => access.id)).toEqual([macA.id, macA.id]);
  selectDevice(macB.id);
  open(tabA);
  expect(await (await phone.request("/api/events")).json()).toBe(macB.id);
  open(memory());
  expect(readAccess()).toEqual(macB);
});

test("selects the paired device for a notification and fails closed on an unknown device", async () => {
  const tab = bothMacs();
  const thread = "/t/ffffffff-ffff-4fff-ffff-ffffffffffff?message=one";
  const url = open(tab, thread + "#device=" + macA.id.toUpperCase());
  expect(url.href).toBe(origin + thread);
  expect(readAccess()).toEqual(macA);

  const connect = vi.fn(async () => ({ request: async () => Response.json(null), close() {} }));
  const phone = createPhone(connect);
  await phone.request("/api/events");
  url.hash = "#device=forgotten";
  await expect(phone.request("/api/events")).rejects.toThrow();
  expect(acceptAccessFragment(url.hash)).toBe(true);
  expect(url.href).toBe(origin + thread);
  phone.reset();
  expect(unknownDevice()).toBe(true);
  open(tab, thread);
  expect(readAccess()).toBeUndefined();
  await expect(phone.request("/api/events")).rejects.toThrow();
  expect(connect).toHaveBeenCalledTimes(1);
  selectDevice(macB.id);
  expect(readAccess()).toEqual(macB);
});

test("forgets an unreachable Mac locally and ignores stale unpair replies after re-pairing", () => {
  const tab = bothMacs();
  forgetAccess(macB);
  expect(readAccess()).toBeUndefined();
  expect(savedMacs().map(mac => mac.id)).toEqual([macA.id]);
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index)!;
    expect(key + localStorage.getItem(key)).not.toContain(macB.phone);
  }
  open(memory());
  expect(readAccess()).toEqual(macA);
  open(tab);
  expect(readAccess()).toBeUndefined();

  open(tab, "/" + invite(macA));
  completePairing(macAAgain);
  remember(undefined, macA);
  expect(savedMacs()).toMatchObject([{ id: macAAgain.id, name: "Office Mac", active: true }]);
  open(memory(), "/#device=" + macA.id);
  expect(unknownDevice()).toBe(true);
  expect(readAccess()).toBeUndefined();
});

test("switching Macs separates the starting project and cleanup of abandoned uploads", async () => {
  const tab = bothMacs();
  const list = { projects: ["one", "two"].map(id => ({ id, title: id, monogram: id, threads: [] })),
    snoozed: [], settled: [] };
  rememberStartingProject("two");
  const files = new Attachments(tab);
  files.upload = async () => ({ ok: true, id: "from-b" });
  files.add("draft", [new File(["hello"], "test.txt")], en => en);
  await Promise.resolve();
  const discard = vi.fn();
  const next = new Attachments(tab);
  selectDevice(macA.id);
  expect(startingProject(list)).toBe("one");
  next.discard = discard;
  next.reclaim();
  expect(discard).not.toHaveBeenCalled();
  selectDevice(macB.id);
  expect(startingProject(list)).toBe("two");
  const back = new Attachments(tab);
  back.discard = discard;
  back.reclaim();
  expect(discard).toHaveBeenCalledWith("from-b");
});

test("a temporary network interruption keeps the same phone connection until WebRTC reports failure", async () => {
  bothMacs();
  const socket = { send: vi.fn(), close: vi.fn(), onmessage: (_event: { data: string }) => {} };
  const peer = {
    close: vi.fn(), connectionState: "connected", iceGatheringState: "complete", localDescription: { sdp: "answer" },
    setRemoteDescription: async () => {}, setLocalDescription: async () => {}, createAnswer: async () => ({}),
    ondatachannel: (_event: { channel: typeof channel }) => {}, onconnectionstatechange: () => {},
  };
  const channel = {
    label: "hvc-v1", readyState: "open", bufferedAmount: 0, onmessage: (_event: { data: string }) => {},
    send(text: string) {
      const { id } = JSON.parse(text);
      channel.onmessage({ data: JSON.stringify({ id, status: 200, type: "text/plain" }) });
      channel.onmessage({ data: JSON.stringify({ id, end: true }) });
    },
  };
  const connect = vi.fn(function () { return socket; });
  vi.stubGlobal("WebSocket", connect);
  vi.stubGlobal("RTCPeerConnection", function () { return peer; });
  const phone = createPhone();
  try {
    const first = phone.request("/api/events");
    const challenge = randomSecret();
    const key = await sealingKey(await digest(macB.token));
    socket.onmessage({ data: challenge });
    await vi.waitFor(() => expect(socket.send).toHaveBeenCalledOnce());
    const nonce = await unseal(key, "hello:" + challenge, socket.send.mock.calls[0]![0].split(":")[1]);
    socket.onmessage({ data: await seal(key, "offer:" + challenge + ":" + nonce, { sdp: "offer", ice: [] }) });
    await vi.waitFor(() => expect(socket.send).toHaveBeenCalledTimes(2));
    peer.ondatachannel({ channel });
    expect((await first).ok).toBe(true);
    expect(socket.close).toHaveBeenCalledOnce();
    vi.useFakeTimers();
    peer.connectionState = "disconnected";
    peer.onconnectionstatechange();
    vi.advanceTimersByTime(5_000);
    expect(peer.close).not.toHaveBeenCalled();
    peer.connectionState = "connected";
    peer.onconnectionstatechange();
    expect((await phone.request("/api/events")).ok).toBe(true);
    expect(connect).toHaveBeenCalledOnce();
    peer.connectionState = "failed";
    peer.onconnectionstatechange();
    expect(peer.close).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
    phone.reset();
  }
});

test("an authenticated channel cannot restore a locally forgotten pairing with its session refresh", async () => {
  bothMacs();
  const save = vi.fn(remember);
  const channel = { bufferedAmount: 0, send() {} } as unknown as RTCDataChannel;
  const link = phoneChannel(channel, macB, save, () => {});
  forgetAccess(macB);
  try {
    const request = link.request("/api/events", {});
    channel.onmessage!.call(channel, new MessageEvent("message", { data: JSON.stringify({
      id: 1, status: 200, type: "application/json", session: { id: macB.id, token: macB.token },
    }) }));
    channel.onmessage!.call(channel, new MessageEvent("message", { data: JSON.stringify({ id: 1, end: true }) }));
    expect((await request).ok).toBe(true);
    expect(readAccess()).toBeUndefined();
    expect(savedMacs().map(mac => mac.id)).toEqual([macA.id]);
  } finally {
    link.close();
  }
});

test("clears a pairing fragment and reports unavailable site storage when storage is disabled", () => {
  const url = open(memory());
  url.hash = invite(macA);
  vi.stubGlobal("localStorage", { getItem() { throw new DOMException("Disabled", "SecurityError"); },
    removeItem() { throw new DOMException("Disabled", "SecurityError"); } });
  startAccess();
  expect(url.hash).toBe("");
  expect(accessStorageUnavailable).toBe(true);
  expect(readAccess()).toBeUndefined();
});

test("the local recovery picker shows paired names, forget and the pairing link in Japanese", () => {
  bothMacs();
  const page = renderToStaticMarkup(<LanguageProvider value>
    <MacConnections unreachable />
  </LanguageProvider>);
  for (const text of ["Office Mac", "Home Mac", "選択中", "この Mac を削除", "別の Mac を追加", "ペアリングリンクを開く"]) {
    expect(page).toContain(text);
  }
  for (const mac of [macA, macB]) {
    expect(page).not.toContain(mac.token);
    expect(page).not.toContain(mac.phone);
  }
});
