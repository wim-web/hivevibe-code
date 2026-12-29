import { build } from "esbuild";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { generateRequestDetails, generateVAPIDKeys, sendNotification, WebPushError } from "web-push";
import type { AppCommand, AppRequest, Outcome } from "../../../Remote/src/shared/protocol";
import type { Snapshot } from "../domain";
import { RemoteAccess, type CloudflareOptions, type RemoteAccessOptions } from "./RemoteAccess";
import { RemoteThreadFeed, buildThreadList } from "./RemoteThreadFeed";
import { rasterSVG } from "./raster";
import { applyRowAction, remoteThread, setShelf, snoozeThread } from "./threadRows";
import { RemoteTailscale, tailscaleServeConfig, tailscaleStatus } from "./RemoteTailscale";
import { CloudflareSetupError, remoteRequest, type RemoteAction } from "./contract";
import { serverEvent } from "./serverEvents";

vi.mock("web-push", async importOriginal => ({
  ...await importOriginal<typeof import("web-push")>(),
  sendNotification: vi.fn(),
}));

const host = "mac.fixture.ts.net";
const origin = `https://${host}`;
const projectID = "988721BD-1030-42C4-A736-B704C3D73C24";
const threadID = "AB854F2F-7ABC-44D0-9729-9572A924863C";
const otherThread = "7F2C1BDB-8156-4378-AD0E-66772062C1F7";
const attachmentID = "7D573CA9-E052-4742-A938-2C4BF3A620D9";
const messageID = "assistant-1";
const created: RemoteAccess[] = [];
const temporary: string[] = [];

test("only accepts HTTP error statuses on offline signaling events", () => {
  const event = { type: "rtcState", state: "offline" };
  for (const httpStatus of [undefined, 400, 500, 599]) {
    expect(serverEvent(JSON.stringify({ ...event, httpStatus }))).toEqual({ ...event, httpStatus });
  }
  for (const httpStatus of [399, 600, 500.5, "500", null]) {
    expect(serverEvent(JSON.stringify({ ...event, httpStatus }))).toBeUndefined();
  }
  for (const state of ["ready", "revoked", "turnFailed"]) {
    expect(serverEvent(JSON.stringify({ ...event, state, httpStatus: 500 }))).toBeUndefined();
  }
});

async function fixture() {
  const folder = await mkdtemp(join(tmpdir(), "hvc-remote-test-"));
  temporary.push(folder);
  return folder;
}

afterEach(async () => {
  await Promise.all(created.splice(0).map((host) => host.terminate()));
  vi.unstubAllGlobals();
});

describe("Cloudflare setup", () => {
  const config = {
    origin: `https://hvc-remote-${"a".repeat(24)}.account-name.workers.dev`, hostToken: "h".repeat(64), turnID: "fixture-key-id", turnSecret: "t".repeat(64),
  };
  const login = { kind: "login", url: "https://dash.cloudflare.com/oauth2/device", code: "FIXT-URES" } as const;
  const accounts = [{ id: "personal", name: "Personal" }, { id: "company", name: "Company" }];

  async function setupFixture(setupCloudflare: NonNullable<RemoteAccessOptions["setupCloudflare"]>,
    extra?: Partial<Pick<RemoteAccessOptions, "clock" | "nodePath" | "entry" | "peerFactory">>) {
    const root = await fixture();
    const entries = new Map<string, string>();
    const vault = {
      get: async (account: string) => entries.get(account),
      exists: async (account: string) => entries.has(account),
      set: vi.fn(async (account: string, value: string) => { entries.set(account, value); }),
      remove: async (account: string) => { entries.delete(account); },
    };
    const options: RemoteAccessOptions = {
      root, nodePath: "/no-server", entry: "/no-server-entry", snapshot: () => makeSnapshot(root),
      perform: async () => ({ ok: true }), vault, setupCloudflare, peerFactory: () => { throw new Error("Server should be off"); }, ...extra,
    };
    const make = () => {
      const access = new RemoteAccess(options);
      created.push(access);
      return access;
    };
    return { access: make(), entries, make, root, vault };
  }

  test("sets up once, stays off, and updates explicitly without losing the phone pairings", async () => {
    const publish = Promise.withResolvers<void>();
    const setup = vi.fn(async ({ account, choose, previous, progress, vault }: CloudflareOptions) => {
      if (previous) return { ...previous, turnID: "replacement-key-id" };
      progress(login);
      await publish.promise;
      expect(await choose(accounts)).toBe("personal");
      progress({ kind: "turn" });
      await vault.set(account + ".setup", "retry checkpoint");
      return config;
    });
    const { access, root, entries, make } = await setupFixture(setup);
    access.start();
    await access.invoke({ type: "retry" });
    await access.invoke({ type: "startPairing" });
    expect(setup).not.toHaveBeenCalled();
    const initial = await access.invoke({ type: "setupCloudflare", update: false });
    expect(initial.cloudflareSetup?.step.kind).toBe("starting");
    const attempt = initial.cloudflareSetup!.id;
    expect(access.status().cloudflareSetup?.step).toEqual(login);
    await access.invoke({ type: "setEnabled", enabled: true });
    await access.invoke({ type: "saveRtc", config });
    await expect(access.invoke({ type: "setupCloudflare", update: false })).rejects.toThrow("already in progress");
    expect(access.status()).toMatchObject({ enabled: false, mode: "tailscale" });
    expect(entries.size).toBe(0);
    expect(setup).toHaveBeenCalledOnce();
    publish.resolve();
    await vi.waitFor(() => expect(access.status().cloudflareSetup?.step).toEqual({ kind: "account", accounts }));
    await expect(access.invoke({ type: "chooseCloudflareAccount", attempt, id: "../personal" })).rejects.toThrow();
    await expect(access.invoke({ type: "chooseCloudflareAccount", attempt, id: "unknown" })).rejects.toThrow();
    await access.invoke({ type: "chooseCloudflareAccount", attempt, id: "personal" });
    await vi.waitFor(() => expect(access.status().cloudflareSetup).toBeUndefined());
    const account = setup.mock.calls[0]![0].account;
    expect(setup.mock.calls[0]![0].previous).toBeUndefined();
    expect(access.status()).toMatchObject({ enabled: false, mode: "webrtc", rtcOrigin: config.origin, rtcManaged: true });
    expect(JSON.parse(entries.get(account)!)).toEqual(config);
    const path = join(root, "remote-access.json");
    const saved = await readFile(path, "utf8");
    for (const secret of [config.hostToken, config.turnID, config.turnSecret]) {
      expect(saved).not.toContain(secret);
      expect(JSON.stringify(access.status())).not.toContain(secret);
    }

    await access.terminate();
    const device = { id: projectID, name: "Phone", login: "phone", pairedAt: 100, tokenHash: "0".repeat(64), webrtc: true };
    await writeFile(path, JSON.stringify({ ...JSON.parse(saved), devices: [device] }));
    const again = make();
    again.start();
    await again.invoke({ type: "setupCloudflare", update: false });
    expect(setup).toHaveBeenCalledOnce();
    expect(again.status().devices).toMatchObject([{ id: device.id, name: "Phone" }]);
    await again.invoke({ type: "setupCloudflare", update: true });
    await vi.waitFor(() => expect(again.status().cloudflareSetup).toBeUndefined());
    expect(setup.mock.calls[1]![0].previous).toEqual(config);
    expect(JSON.parse(entries.get(account)!)).toEqual({ ...config, turnID: "replacement-key-id" });
    expect(again.status().devices).toMatchObject([{ id: device.id, name: "Phone" }]);
    await again.invoke({ type: "forgetRtc" });
    expect(again.status()).toMatchObject({ rtcManaged: undefined, rtcOrigin: undefined, devices: [] });
    expect(entries.size).toBe(0);
  });

  test("releases account selection on cancel and close and discards a late result", async () => {
    const cancelled = vi.fn();
    const hold = Promise.withResolvers<void>();
    let attempts = 0;
    const setup = vi.fn(async ({ choose, signal }: CloudflareOptions) => {
      const first = ++attempts === 1;
      await choose(accounts).catch(() => { cancelled(signal.aborted); });
      if (first) await hold.promise;
      return config;
    });
    const { access, entries } = await setupFixture(setup);
    const initial = await access.invoke({ type: "setupCloudflare", update: false });
    const attempt = initial.cloudflareSetup!.id;
    expect(access.status().cloudflareSetup?.step.kind).toBe("account");
    expect((await access.invoke({ type: "cancelCloudflare", attempt })).cloudflareSetup?.step.kind).toBe("cancelling");
    await vi.waitFor(() => expect(cancelled).toHaveBeenCalledWith(true));
    await expect(access.invoke({ type: "setupCloudflare", update: false })).rejects.toThrow("already in progress");
    expect(setup).toHaveBeenCalledOnce();
    hold.resolve();
    await vi.waitFor(() => expect(access.status().cloudflareSetup).toBeUndefined());
    expect(access.status().cloudflareError).toBeUndefined();
    expect(entries.size).toBe(0);

    const retry = await access.invoke({ type: "setupCloudflare", update: false });
    expect(retry.cloudflareSetup!.id).not.toBe(attempt);
    await access.invoke({ type: "cancelCloudflare", attempt });
    expect(access.status().cloudflareSetup?.step.kind).toBe("account");
    await access.terminate();
    expect(cancelled).toHaveBeenCalledTimes(2);
    expect(entries.size).toBe(0);
  });

  test.each(["success", "failure", "cancellation"] as const)("shows the revocation warning after %s", async outcome => {
    const { access, entries } = await setupFixture(async ({ choose, onRevokeFailure }) => {
      try {
        if (outcome === "cancellation") await choose(accounts);
        if (outcome === "failure") throw new CloudflareSetupError("Worker deployment failed.");
        return config;
      } finally {
        onRevokeFailure();
      }
    });
    const { cloudflareSetup } = await access.invoke({ type: "setupCloudflare", update: false });
    if (outcome === "cancellation") await access.invoke({ type: "cancelCloudflare", attempt: cloudflareSetup!.id });
    await vi.waitFor(() => expect(access.status().cloudflareSetup).toBeUndefined());
    expect(access.status().cloudflareError).toContain("Cloudflare Profile → Access Management → Connected Applications");
    if (outcome === "failure") expect(access.status().cloudflareError).toContain("Worker deployment failed.");
    if (outcome === "success") {
      expect(access.status().rtcOrigin).toBe(config.origin);
      expect([...entries.values()].map(value => JSON.parse(value))).toEqual([config]);
    } else {
      expect(entries.size).toBe(0);
    }
  });

  test("shows safe feedback and preserves a manual setup", async () => {
    const setup = vi.fn()
      .mockRejectedValueOnce(new Error(config.turnSecret))
      .mockRejectedValueOnce(new CloudflareSetupError("Cloudflare approval expired."))
      .mockResolvedValue(config);
    const { access, vault, entries } = await setupFixture(setup);
    await access.invoke({ type: "setupCloudflare", update: false });
    await vi.waitFor(() => expect(access.status().cloudflareError).toBe("Cloudflare setup could not finish. Try again."));
    await access.invoke({ type: "setupCloudflare", update: false });
    await vi.waitFor(() => expect(access.status().cloudflareError).toBe("Cloudflare approval expired."));
    vault.set.mockRejectedValueOnce(new Error(config.hostToken));
    await access.invoke({ type: "setupCloudflare", update: false });
    await vi.waitFor(() => expect(access.status().cloudflareError).toBe("Check Keychain access."));
    expect(entries.size).toBe(0);
    expect(access.status().rtcOrigin).toBeUndefined();
    await access.invoke({ type: "saveRtc", config });
    await access.invoke({ type: "setupCloudflare", update: false });
    await access.invoke({ type: "setupCloudflare", update: true });
    expect(setup).toHaveBeenCalledTimes(3);
    expect(access.status()).toMatchObject({ rtcOrigin: config.origin, rtcManaged: undefined, cloudflareError: undefined });
  });

  test("both Macs approve exact requests with their own credentials", async () => {
    const managedFixture = await setupFixture(async () => config);
    await managedFixture.access.invoke({ type: "setupCloudflare", update: false });
    await vi.waitFor(() => expect(managedFixture.access.status().rtcManaged).toBe(true));
    const managedPath = join(managedFixture.root, "remote-access.json");
    const savedManaged = JSON.parse(await readFile(managedPath, "utf8"));
    await managedFixture.access.terminate();
    await writeFile(managedPath, JSON.stringify({ ...savedManaged, enabled: true }));
    const managed = managedFixture.make();
    const setup = vi.fn(async () => config);
    const guest = await setupFixture(setup);
    const registration = (await guest.access.invoke({ type: "beginMacEnrollment", origin: config.origin + "/", name: "研究の Mac 🐈" })).macEnrollment!;
    expect(registration).toMatchObject({ origin: config.origin, step: "waiting", registration: { name: "研究の Mac 🐈" } });
    expect(registration.registration.id).toMatch(/^[0-9a-f]{64}$/);
    expect(guest.entries.size).toBe(0);
    expect((await guest.access.invoke({ type: "setEnabled", enabled: true })).enabled).toBe(false);
    const another = config.origin.replace("account-name", "other-account");
    expect((await guest.access.invoke({ type: "beginMacEnrollment", origin: another, name: "Changed" })).macEnrollment).toEqual(registration);

    const other = await setupFixture(async () => config);
    const otherRequest = (await other.access.invoke({ type: "beginMacEnrollment", origin: config.origin, name: "Another Mac" })).macEnrollment!.registration;
    const legacyList = [registration.registration, { id: "b".repeat(64), name: "Unrelated Mac" }];
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ macs: legacyList }))
      .mockResolvedValueOnce(Response.json({ id: registration.registration.id }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ id: otherRequest.id }));
    vi.stubGlobal("fetch", fetcher);
    const finish = { type: "finishMacEnrollment", id: registration.registration.id };
    await guest.access.invoke({ ...finish, id: "d".repeat(64) });
    expect(fetcher).not.toHaveBeenCalled();
    await guest.access.invoke(finish);
    await vi.waitFor(() => expect(guest.access.status().macEnrollmentError).toContain("on a registered Mac"));
    const firstHeaders = new Headers(fetcher.mock.calls[0]![1]!.headers);
    const hostToken = firstHeaders.get("Authorization")!.slice("Bearer ".length);
    const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
    expect(hostToken).toMatch(/^[0-9a-f]{64}$/);
    expect(registration.registration.id).toBe(sha256(sha256(hostToken)));
    expect(fetcher.mock.calls[0]).toEqual([config.origin + "/macs/check", expect.objectContaining({ method: "POST", redirect: "error", credentials: "omit" })]);
    expect(guest.entries.size).toBe(0);
    expect(guest.access.status().macEnrollment).toEqual(registration);

    const approval = await managed.invoke({ type: "approveMac", registration: registration.registration });
    expect(approval.approvedMacID).toBe(registration.registration.id);
    expect(approval).not.toHaveProperty("macs");
    expect(JSON.stringify(approval)).not.toContain("Unrelated Mac");
    const [approvalURL, approvalOptions] = fetcher.mock.calls[1]!;
    expect(approvalURL).toBe(config.origin + "/macs/approve");
    expect(new Headers(approvalOptions!.headers).get("Authorization")).toBe(`Bearer ${config.hostToken}`);
    expect(JSON.parse(String(approvalOptions!.body))).toEqual(registration.registration);
    await guest.access.invoke(finish);
    await vi.waitFor(() => expect(guest.access.status().rtcRole).toBe("member"));
    expect(fetcher.mock.calls[2]).toEqual([config.origin + "/macs/check", expect.objectContaining({ headers: { Authorization: `Bearer ${hostToken}` } })]);
    expect(guest.entries.size).toBe(1);
    expect(JSON.parse([...guest.entries.values()][0]!)).toEqual({ role: "member", origin: config.origin, hostToken });
    expect(guest.access.status()).toMatchObject({ rtcRole: "member", rtcOrigin: config.origin, enabled: false, macEnrollment: undefined, devices: [] });
    const settings = await readFile(join(guest.root, "remote-access.json"), "utf8");
    for (const secret of [hostToken, sha256(hostToken), config.hostToken, config.turnSecret]) {
      expect([settings, JSON.stringify(guest.access.status()), JSON.stringify(registration), JSON.stringify(approval)].join("\n")).not.toContain(secret);
    }

    await guest.access.terminate();
    const reloaded = guest.make();
    reloaded.start();
    expect(reloaded.status()).toMatchObject({ rtcRole: "member", rtcOrigin: config.origin, enabled: false });
    await reloaded.invoke({ type: "setupCloudflare", update: true });
    await reloaded.invoke({ type: "setupCloudflare", update: false });
    expect(setup).not.toHaveBeenCalled();
    for (const mac of [managed, reloaded]) {
      await expect(mac.invoke({ type: "listMacs" })).rejects.toThrow();
      await expect(mac.invoke({ type: "revokeMac", id: registration.registration.id })).rejects.toThrow();
    }
    expect(fetcher).toHaveBeenCalledTimes(3);
    const approveOther = { type: "approveMac", registration: otherRequest };
    await expect(reloaded.invoke(approveOther)).rejects.toThrow("choose Update Worker");
    expect((await reloaded.invoke(approveOther)).approvedMacID).toBe(otherRequest.id);
    for (const [url, options] of fetcher.mock.calls.slice(3)) {
      expect(url).toBe(config.origin + "/macs/approve");
      expect(new Headers(options!.headers).get("Authorization")).toBe(`Bearer ${hostToken}`);
      expect(JSON.parse(String(options!.body))).toEqual(otherRequest);
    }
    expect(managed.status().enabled).toBe(true);
    await reloaded.invoke({ type: "forgetRtc" });
    expect(guest.entries.size).toBe(0);
    expect(reloaded.status()).toMatchObject({ rtcRole: undefined, rtcOrigin: undefined });
  });

  test("rejects malformed requests, cancels late replies, and expires an unsaved key", async () => {
    let now = Date.now();
    const { access, entries } = await setupFixture(async () => config, { clock: () => now });
    const begin = { type: "beginMacEnrollment", origin: config.origin, name: "Guest Mac" };
    for (const origin of [config.origin.replace("https:", "http:"), config.origin.replace("//", "//user@"),
      config.origin + ":443", config.origin + "/path", config.origin + "/?query", config.origin + "#fragment",
      config.origin.replace(".account-name", ".-invalid"), config.origin.replace(".account-name", ".nested.account"), "https://other.workers.dev"]) {
      await expect(access.invoke({ ...begin, origin })).rejects.toThrow();
    }
    for (const name of ["", "  ", "Bad\u2028name", "Invisible\u200Fname", "🐈".repeat(65)]) {
      await expect(access.invoke({ ...begin, name })).rejects.toThrow();
    }
    await expect(access.invoke({ ...begin, hostToken: "untrusted-extra-field" })).rejects.toThrow();
    const response = Promise.withResolvers<Response>();
    const fetcher = vi.fn<typeof fetch>().mockReturnValue(response.promise);
    vi.stubGlobal("fetch", fetcher);
    const first = (await access.invoke(begin)).macEnrollment!;
    await access.invoke({ type: "finishMacEnrollment", id: first.registration.id });
    expect(fetcher).toHaveBeenCalledOnce();
    await access.invoke({ type: "cancelMacEnrollment", id: first.registration.id });
    expect(fetcher.mock.calls[0]![1]!.signal?.aborted).toBe(true);
    expect(access.status().macEnrollment).toBeUndefined();

    const second = (await access.invoke(begin)).macEnrollment!;
    expect(first.registration.id).not.toBe(second.registration.id);
    response.resolve(Response.json({ id: first.registration.id }));
    now = second.expiresAt;
    await access.invoke({ type: "finishMacEnrollment", id: second.registration.id });
    expect(access.status().macEnrollment).toBeUndefined();
    expect(access.status().macEnrollmentError).toContain("expired");
    expect(fetcher).toHaveBeenCalledOnce();
    expect(entries.size).toBe(0);
  });

  test("rejects mismatched or redirected responses and rolls back failed settings saves", async () => {
    const { access, entries, root } = await setupFixture(async () => config);
    const enrollment = (await access.invoke({ type: "beginMacEnrollment", origin: config.origin, name: "Mac" })).macEnrollment!;
    const finish = { type: "finishMacEnrollment", id: enrollment.registration.id };
    const redirected = Object.defineProperty(Response.json({ id: enrollment.registration.id }), "redirected", { value: true });
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(redirected)
      .mockResolvedValueOnce(Response.json({ id: "0".repeat(64) }))
      .mockResolvedValueOnce(Response.json({ id: enrollment.registration.id }));
    vi.stubGlobal("fetch", fetcher);
    for (let attempt = 0; attempt < 2; attempt++) {
      await access.invoke(finish);
      await vi.waitFor(() => expect(access.status().macEnrollmentError).toContain("Could not verify"));
      expect(entries.size).toBe(0);
    }
    await mkdir(join(root, "remote-access.json"));
    await access.invoke(finish);
    await vi.waitFor(() => expect(access.status().macEnrollmentError).toContain("settings folder is writable"));
    expect(access.status()).toMatchObject({ enabled: false, rtcOrigin: undefined, rtcRole: undefined, macEnrollment: enrollment });
    expect(entries.size).toBe(0);
  });

  test("offers a Worker update when approval is unsupported and keeps response errors private", async () => {
    const { access } = await setupFixture(async () => config);
    await access.invoke({ type: "setupCloudflare", update: false });
    await vi.waitFor(() => expect(access.status().rtcManaged).toBe(true));
    const registration = { id: "b".repeat(64), name: "Other Mac" };
    const different = { id: "c".repeat(64), name: "Unrelated Mac" };
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 405 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(config.turnSecret, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ id: different.id }))
      .mockResolvedValueOnce(Response.json({ macs: [different] }))
      .mockResolvedValueOnce(Response.json({ id: registration.id, hostToken: config.hostToken }))
      .mockRejectedValueOnce(new Error(config.hostToken));
    vi.stubGlobal("fetch", fetcher);
    const approve = { type: "approveMac", registration };
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(access.invoke(approve)).rejects.toThrow("choose Update Worker");
    }
    await expect(access.invoke(approve)).rejects.toThrow("Create a new request on the other Mac.");
    for (let attempt = 0; attempt < 4; attempt++) {
      await expect(access.invoke(approve)).rejects.toThrow("Could not approve this registration request. Try again.");
    }
    expect(access.status().approvedMacID).toBeUndefined();
  });

  test("loads the member from Keychain on explicit enable and tears down pairing when access is revoked", async () => {
    const entry = join(await fixture(), "member-rtc.mjs");
    await writeFile(entry, `
      import { createInterface } from "node:readline";
      const lines = createInterface({ input: process.stdin });
      lines.on("line", line => {
        const request = JSON.parse(line);
        if (request.type === "configure" && request.rtc?.role === "member" && !request.rtc.turnID && !request.rtc.turnSecret) {
          console.log(JSON.stringify({ type: "rtcState", state: "ready" }));
        }
        if (request.type === "pairing" && request.invitation?.length === 43) {
          console.log(JSON.stringify({ type: "rtcState", state: "revoked" }));
        }
      });
      lines.on("close", () => process.exit(0));
    `);
    const peer = { close: vi.fn(), send: vi.fn() };
    const { access, make } = await setupFixture(async () => config, { entry, nodePath: process.execPath, peerFactory: () => peer });
    const enrollment = (await access.invoke({ type: "beginMacEnrollment", origin: config.origin, name: "Mac" })).macEnrollment!;
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(Response.json({ id: enrollment.registration.id })));
    await access.invoke({ type: "finishMacEnrollment", id: enrollment.registration.id });
    await vi.waitFor(() => expect(access.status().rtcRole).toBe("member"));
    await access.terminate();
    const reloaded = make();
    reloaded.start();
    expect(reloaded.status().phase).toEqual({ kind: "off" });
    await reloaded.invoke({ type: "setEnabled", enabled: true });
    await vi.waitFor(() => expect(reloaded.status().phase).toEqual({ kind: "ready", address: config.origin }));
    const pairing = (await reloaded.invoke({ type: "startPairing" })).pairing;
    expect(pairing?.code).toMatch(/^\d{8}$/);
    expect(pairing?.address).toMatch(/\/#hvc=[0-9a-f]{64}\.[\w-]{43}$/);
    await vi.waitFor(() => expect(reloaded.status().phase).toEqual({ kind: "problem", problem: { kind: "rtcRevoked" } }));
    expect(reloaded.status()).toMatchObject({ pairing: undefined, openPages: 0 });
    expect(peer.close).toHaveBeenCalledOnce();
  });
});

afterAll(async () => {
  await Promise.all(temporary.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

function makeSnapshot(directory: string): Snapshot {
  return {
    revision: 1,
    workspace: {
      model: { provider: "codex", model: "gpt-fixture", endpoint: "http://127.0.0.1:11434/v1", contextWindow: 8192 },
      projects: [{
        id: projectID, title: "Fixture repo", path: directory,
        conversations: [
          { id: threadID, title: "Current thread", archived: false },
          { id: otherThread, title: "Private archive", archived: true },
        ],
        selectedConversation: threadID,
      }],
      selectedProject: projectID,
    },
    threads: {
      [threadID]: {
        phase: "running",
        messages: [
          { id: "user-1", role: "user", text: "Please show an example",
            attachments: [{ id: attachmentID, name: "image.png", mimeType: "image/png", hasImage: true }] },
          { id: messageID, role: "assistant", text: "An example\n\nvisualize{\"path\":\"fixture.html\",\"title\":\"Fixture\"}" },
        ],
        partial: "Hello 👋",
      },
    },
  };
}

function tailscaleFixture(initial: Record<string, unknown> = {}) {
  const calls: string[][] = [];
  const mounts = new Map<number, string>();
  let connected = true;
  const cli = new RemoteTailscale(async (args) => {
    calls.push(args);
    if (args[0] === "status") {
      return JSON.stringify({ BackendState: connected ? "Running" : "Stopped", Self: { DNSName: host.toUpperCase() + "." }, CertDomains: [host] });
    }
    if (args[1] === "status") {
      return JSON.stringify({
        ...initial,
        Web: {
          ...(initial.Web as Record<string, unknown> ?? {}),
          ...Object.fromEntries([...mounts].map(([port, proxy]) => [`${host}:${port}`, { Handlers: { "/": { Proxy: proxy } } }])),
        },
      });
    }
    const port = Number(args.find((arg) => arg.startsWith("--https="))?.slice(8));
    const destination = args.at(-1);
    if (destination === "off") mounts.delete(port);
    else if (destination) mounts.set(port, destination);
    return "";
  });
  return { cli, calls, mounts, disconnect: () => { connected = false; }, connect: () => { connected = true; } };
}

class Browser {
  private cookie?: string;

  constructor(readonly port: number, readonly login = "fixture@example.invalid", readonly domain = host) {}

  async got(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("host", this.domain);
    if (this.login) headers.set("tailscale-user-login", this.login);
    if (this.cookie && !headers.has("cookie")) headers.set("cookie", this.cookie);
    if (init.method === "POST") headers.set("origin", headers.get("origin") ?? origin);
    const response = await new Promise<Response>((resolve, reject) => {
      const request = httpRequest({
        host: "127.0.0.1", port: this.port, path, method: init.method,
        headers: Object.fromEntries(headers), signal: init.signal ?? AbortSignal.timeout(5000),
      }, (incoming) => {
        const headers = new Headers();
        for (let index = 0; index + 1 < incoming.rawHeaders.length; index += 2) {
          headers.append(incoming.rawHeaders[index]!, incoming.rawHeaders[index + 1]!);
        }
        resolve(new Response(Readable.toWeb(incoming) as ReadableStream<Uint8Array>, { status: incoming.statusCode, headers }));
      });
      request.once("error", reject);
      request.end(typeof init.body === "string" ? init.body : undefined);
    });
    const cookie = response.headers.getSetCookie()[0]?.split(";")[0];
    if (cookie) this.cookie = cookie;
    return response;
  }

  async pair(code: string) {
    // The HTTP request can reach the child before it reads the pairing command on stdin.
    await vi.waitFor(async () => {
      const response = await this.got("/fixture-pairing-open");
      expect(await response.json()).toBe(true);
    });
    return await (await this.got("/pair", { method: "POST", body: code })).json();
  }

  async perform(request: AppRequest): Promise<Outcome> {
    return await (await this.got("/perform", { method: "POST", body: JSON.stringify(request) })).json() as Outcome;
  }

  copyCookie(): string { return this.cookie ?? ""; }
}

describe("remote settings validation and Tailscale ownership", () => {
  test("rejects excess renderer fields and parses existing tailnet state", () => {
    expect(remoteRequest.safeParse({ type: "setEnabled", enabled: true, entry: "/some/path" }).success).toBe(false);
    expect(remoteRequest.safeParse({ type: "removeDevice", id: "../devices" }).success).toBe(false);
    expect(tailscaleStatus(JSON.stringify({ BackendState: "Running", Self: { DNSName: host.toUpperCase() + "." },
      CertDomains: [host.toUpperCase()] }))).toEqual({ running: true, dnsName: host, hasCertificate: true });
    const config = tailscaleServeConfig(JSON.stringify({
      TCP: { 443: { HTTPS: true } },
      Web: { [`${host}:8443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:32001" } } } },
      AllowFunnel: { [`${host}:8443`]: true },
      Foreground: { token: { Web: { [`${host}:10000`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:32001" } } } } } },
    }));
    expect(config.usedPorts).toEqual(new Set([443, 8443, 10000]));
    expect(config.proxies.size).toBe(0);
  });

  test("removes only the app's stale mount and leaves another owner's mounts in place", async () => {
    const fake = tailscaleFixture({ Web: { [`${host}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:33000" } } } } });
    const mounted = await fake.cli.serve(32100);
    expect(mounted).toMatchObject({ address: `${origin}:8443`, served: { localPort: 32100, httpsPort: 8443 } });
    await fake.cli.remove({ localPort: 32100, httpsPort: 443 });
    expect(fake.calls.some((args) => args.at(-1) === "off")).toBe(false);
    const moved = await fake.cli.serve(32101, { localPort: 32100, httpsPort: 8443 });
    expect(moved).toMatchObject({ served: { localPort: 32101, httpsPort: 8443 } });
    expect(fake.calls.filter((args) => args.at(-1) === "off")).toEqual([["serve", "--yes", "--https=8443", "off"]]);
  });

  test("does not inspect or start the tailnet on a clean install until the user enables it", async () => {
    const root = await fixture();
    const disabled = new RemoteAccess({
      root, nodePath: "/no-server", entry: "/no-server-entry", snapshot: () => makeSnapshot(root),
      perform: async () => ({ ok: true }),
      findTailscale: () => { throw new Error("Remote access is disabled."); },
    });
    created.push(disabled);
    disabled.start();
    expect(disabled.status()).toMatchObject({ enabled: false, phase: { kind: "off" }, devices: [] });
    await disabled.invoke({ type: "retry" });
    await disabled.invoke({ type: "startPairing" });
    await expect(stat(join(root, "remote-access.json"))).rejects.toThrow();
  });

  test("WebRTC uses only the personal Keychain settings, an expiring invitation and an isolated peer", async () => {
    const root = await fixture();
    const entry = join(root, "fixture.mjs");
    const peerID = "0984EFEE-65C0-4D63-85C2-C6B15E038146";
    await writeFile(entry, `
      import { createInterface } from "node:readline";
      const lines = createInterface({ input: process.stdin });
      lines.on("line", line => {
        const command = JSON.parse(line);
        if (command.type === "configure" && command.rtc && !command.port && command.rtc.turnID === "test-key-id") {
          console.log(JSON.stringify({ type: "rtcState", state: "offline", httpStatus: 500 }));
          console.log(JSON.stringify({ type: "rtcState", state: "ready" }));
        }
        if (command.type === "pairing" && command.invitation?.length === 43) {
          console.log(JSON.stringify({ type: "rtcPeer", id: "${peerID}", packet: { op: "close" } }));
        }
      });
      lines.on("close", () => process.exit(0));
    `);
    let secret: string | undefined;
    const vault = { get: vi.fn(async () => secret), exists: async () => !!secret,
      set: vi.fn(async (_: string, value: string) => { secret = value; }), remove: vi.fn(async () => { secret = undefined; }) };
    const peer = { close: vi.fn(), send: vi.fn() };
    const cli = vi.fn(() => undefined);
    const phases: unknown[] = [];
    function make() {
      const access = new RemoteAccess({
        root, nodePath: process.execPath, entry, snapshot: () => makeSnapshot(root),
        perform: async () => ({ ok: true }), findTailscale: cli, vault, peerFactory: () => peer,
        onChange: () => { phases.push(access.status().phase); },
      });
      created.push(access);
      return access;
    }
    const config = { origin: "https://test.example.com", hostToken: "a".repeat(64), turnID: "test-key-id", turnSecret: "b".repeat(64) };
    const access = make();
    expect(access.status().mode).toBe("tailscale");
    for (const address of ["http://test.example.com", "https://test.example.com/path", "https://name@test.example.com"]) {
      expect(remoteRequest.safeParse({ type: "saveRtc", config: { ...config, origin: address } }).success).toBe(false);
    }
    await access.invoke({ type: "saveRtc", config });
    expect(vault.set).toHaveBeenCalledTimes(1);
    expect(JSON.parse(secret!)).toEqual(config);
    expect(vault.get).not.toHaveBeenCalled();
    await access.invoke({ type: "setEnabled", enabled: true });
    await vi.waitFor(() => expect(access.status().phase).toEqual({ kind: "ready", address: config.origin }));
    expect(phases).toContainEqual({ kind: "problem", problem: { kind: "rtcOffline", httpStatus: 500 } });
    expect((await access.invoke({ type: "transport", mode: "webrtc" })).phase).toEqual({ kind: "ready", address: config.origin });
    const first = await access.invoke({ type: "startPairing" });
    expect(first.pairing?.address).toMatch(/^https:\/\/test.example.com\/#hvc=[a-f0-9]{64}\.[\w-]{43}$/);
    await vi.waitFor(() => expect(peer.send).toHaveBeenCalledWith(peerID, { op: "close" }));
    const persisted = await readFile(join(root, "remote-access.json"), "utf8");
    expect(persisted).not.toContain("#hvc=");
    for (const text of [config.turnID, config.turnSecret, config.hostToken]) {
      expect(persisted).not.toContain(text);
      expect(JSON.stringify(first)).not.toContain(text);
    }
    await access.terminate();
    expect(peer.close).toHaveBeenCalledOnce();
    const again = make();
    again.start();
    await vi.waitFor(() => expect(again.status().phase).toEqual({ kind: "ready", address: config.origin }));
    expect(again.status().pairing).toBeUndefined();
    expect((await again.invoke({ type: "startPairing" })).pairing?.address).not.toBe(first.pairing!.address);
    await again.invoke({ type: "setEnabled", enabled: false });
    await again.invoke({ type: "forgetRtc" });
    expect(secret).toBeUndefined();
    expect(again.status().rtcOrigin).toBeUndefined();
    expect(cli).not.toHaveBeenCalled();
  });

  test("switches live transports, ends pending pairing and restores each network's devices", async () => {
    const root = await fixture();
    const entry = join(root, "transport.mjs");
    await writeFile(entry, `
      import { createInterface } from "node:readline";
      import { rmSync, writeFileSync } from "node:fs";
      let listener;
      createInterface({ input: process.stdin }).on("close", () => {
        if (listener) setTimeout(() => rmSync(listener), 100);
      }).on("line", line => {
        const command = JSON.parse(line);
        if (command.type !== "configure" || !command.devices) return;
        if (!command.rtc) {
          const port = ${JSON.stringify(join(root, "listener-"))} + command.port;
          try {
            writeFileSync(port, "", { flag: "wx" });
            listener = port;
          } catch {
            console.log(JSON.stringify({ type: "failed", code: "portInUse", message: "Port is still in use" }));
            return;
          }
        }
        const ids = command.devices.map(device => device.id);
        if (ids.length !== 1 || ids[0] !== (command.rtc ? "${threadID}" : "${projectID}")) return;
        const event = command.rtc ? { type: "rtcState", state: "ready" } : { type: "listening", port: command.port };
        console.log(JSON.stringify(event));
      });
    `);
    const config = { origin: "https://rtc.example.com", hostToken: "a".repeat(64), turnID: "fixture-key", turnSecret: "b".repeat(64) };
    const phone = { name: "Phone", login: "phone", pairedAt: 100, tokenHash: "0".repeat(64) };
    const path = join(root, "remote-access.json");
    await writeFile(path, JSON.stringify({ mode: "webrtc", enabled: true, rtcOrigin: config.origin, rtcManaged: true, port: 32100,
      devices: [{ ...phone, id: projectID }, { ...phone, id: threadID, webrtc: true }] }));
    const fake = tailscaleFixture();
    const peer = { send: vi.fn(), close: vi.fn() };
    const access = new RemoteAccess({
      root, nodePath: process.execPath, entry, snapshot: () => makeSnapshot(root), perform: async () => ({ ok: true }),
      vault: { get: async () => JSON.stringify(config), exists: async () => true, set: vi.fn(), remove: vi.fn() },
      peerFactory: () => peer, findTailscale: () => fake.cli,
    });
    created.push(access);
    access.start();
    await vi.waitFor(() => expect(access.status().phase).toEqual({ kind: "ready", address: config.origin }));
    const invite = (await access.invoke({ type: "startPairing" })).pairing;
    expect(invite?.address).toBeDefined();
    expect((await access.invoke({ type: "transport", mode: "webrtc" })).pairing).toEqual(invite);
    expect(peer.close).not.toHaveBeenCalled();

    expect(await access.invoke({ type: "transport", mode: "tailscale" })).toMatchObject({
      mode: "tailscale", enabled: true, devices: [{ id: projectID }], pairing: undefined,
    });
    expect(peer.close).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(access.status().phase).toEqual({ kind: "ready", address: origin }));
    expect(fake.mounts.get(443)).toBe("http://127.0.0.1:32100");
    const pin = (await access.invoke({ type: "startPairing" })).pairing;
    expect(pin?.code).toMatch(/^\d{8}$/);
    expect(pin?.address).toBeUndefined();

    const leaving = access.invoke({ type: "transport", mode: "webrtc" });
    await Promise.all([leaving, access.invoke({ type: "transport", mode: "tailscale" })]);
    await vi.waitFor(() => expect(access.status().phase).toEqual({ kind: "ready", address: origin }));
    expect(fake.mounts.get(443)).toBe("http://127.0.0.1:32100");

    expect(await access.invoke({ type: "transport", mode: "webrtc" })).toMatchObject({
      mode: "webrtc", enabled: true, devices: [{ id: threadID }], pairing: undefined,
    });
    await vi.waitFor(() => expect(access.status().phase).toEqual({ kind: "ready", address: config.origin }));
    expect(fake.mounts.size).toBe(0);
    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({
      mode: "webrtc", enabled: true, rtcOrigin: config.origin, rtcManaged: true, port: 32100,
      devices: [{ ...phone, id: projectID }, { ...phone, id: threadID, webrtc: true }],
    });
  });

  async function pendingServe(rtcOrigin?: string) {
    const root = await fixture();
    const entry = join(root, "fixture.mjs");
    await writeFile(entry, `
      import { createInterface } from "node:readline";
      createInterface({ input: process.stdin }).on("line", line => {
        const command = JSON.parse(line);
        if (command.type === "configure" && command.port && !command.origins.length) {
          console.log(JSON.stringify({ type: "listening", port: command.port }));
        }
      });
    `);
    const path = join(root, "remote-access.json");
    if (rtcOrigin) await writeFile(path, JSON.stringify({ rtcOrigin }));
    const fake = tailscaleFixture();
    const resume = Promise.withResolvers<void>();
    const serve = fake.cli.serve.bind(fake.cli);
    const pending = vi.spyOn(fake.cli, "serve").mockImplementationOnce(async (...args) => {
      await resume.promise;
      return serve(...args);
    });
    const access = new RemoteAccess({
      root, nodePath: process.execPath, entry, snapshot: () => makeSnapshot(root),
      perform: async () => ({ ok: true }), findTailscale: () => fake.cli,
    });
    created.push(access);
    await access.invoke({ type: "setEnabled", enabled: true });
    await vi.waitFor(() => expect(pending).toHaveBeenCalledOnce());
    return { access, fake, finish: resume.resolve, path };
  }

  test.each(["disable", "select unconfigured WebRTC"])("%s retires an in-flight Tailscale mount", async action => {
    const { access, fake, finish, path } = await pendingServe();
    const mode = action === "disable" ? "tailscale" : "webrtc";
    const stopped = access.invoke(action === "disable" ? { type: "setEnabled", enabled: false } : { type: "transport", mode });
    const immediate = access.status();
    finish();
    expect(immediate).toMatchObject({ enabled: false, mode, phase: { kind: "off" } });
    expect(await stopped).toMatchObject({ enabled: false, mode, phase: { kind: "off" } });
    expect(fake.mounts.size).toBe(0);
    expect(fake.calls.filter(args => args.at(-1) === "off")).toHaveLength(1);
    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ enabled: false, mode });
  });

  test.each(["disable", "terminate"])("%s during a switch keeps the replacement host off", async action => {
    const { access, fake, finish } = await pendingServe("https://rtc.example.com");
    const switching = access.invoke({ type: "transport", mode: "webrtc" });
    const retry = await access.invoke({ type: "retry" });
    const stopped = action === "disable" ? access.invoke({ type: "setEnabled", enabled: false }) : access.terminate();
    finish();
    await Promise.all([switching, stopped]);
    expect(retry.phase).toEqual({ kind: "starting" });
    expect(access.status()).toMatchObject({ mode: "webrtc", phase: { kind: "off" }, enabled: action === "terminate" });
    expect(fake.mounts.size).toBe(0);
    expect(fake.calls.filter(args => args.at(-1) === "off")).toHaveLength(1);
  });
});

const loopbackAvailable = await new Promise<boolean>((resolve, reject) => {
  const server = createServer();
  server.once("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EPERM" || error.code === "EACCES") resolve(false);
    else reject(error);
  });
  server.listen(0, "127.0.0.1", () => server.close(() => resolve(true)));
});

describe.skipIf(!loopbackAvailable)("existing Remote host and Electron main bridge", () => {
  let entry: string;
  beforeAll(async () => {
    const location = await fixture();
    const main = fileURLToPath(new URL("../../../Remote/src/host/main.ts", import.meta.url));
    const scope = fileURLToPath(new URL("../../../Remote/src/host/scope.ts", import.meta.url));
    const gate = fileURLToPath(new URL("../../../Remote/src/host/gate.ts", import.meta.url));
    entry = join(location, "server", "server.mjs");
    await build({
      bundle: true, platform: "node", format: "esm", outfile: entry,
      stdin: { resolveDir: dirname(main), sourcefile: "fixture.ts", contents: `
        import { startHost } from ${JSON.stringify(main)};
        import { requestScope } from ${JSON.stringify(scope)};
        import { sessionCookie } from ${JSON.stringify(gate)};
        startHost(import.meta.url, async (request) => {
          const { hub, device, login } = requestScope();
          const url = new URL(request.url);
          if (url.pathname === "/fixture-pairing-open") return Response.json(hub.pairingOpen());
          if (url.pathname === "/pair") {
            const pair = hub.pair(login, await request.text(), "iPhone");
            return pair.ok ? Response.json({ok: true}, {headers: {"set-cookie": sessionCookie(pair.token)}}) : Response.json(pair);
          }
          if (url.pathname === "/perform" && device) return Response.json(await hub.request(device, await request.json()));
          if (url.pathname === "/fixture-exit" && device) process.exit(0);
          return Response.json({ok: false, error: "unpaired"}, {status: 401});
        });
      ` },
    });
  });

  async function makeAccess(root: string, { fake = tailscaleFixture(), clock, updates }: {
    fake?: ReturnType<typeof tailscaleFixture>; clock?: () => number; updates?: RemoteAccessOptions["updates"];
  } = {}) {
    const perform = vi.fn(async (_request: RemoteAction): Promise<Outcome> => ({ ok: true }));
    const source = makeSnapshot(root);
    const access = new RemoteAccess({
      root: join(root, "access"), nodePath: process.execPath, entry, snapshot: () => source, perform, clock, updates,
      findTailscale: () => fake.cli, layout: () => ({ grouped: true, machine: { kind: "laptop", label: "Fixture Mac" } }),
      readSentImage: async ({ attachmentID: wanted }) => wanted === attachmentID ? Buffer.from("fixture image") : undefined,
      resizeImage: async (bytes) => bytes,
    });
    created.push(access);
    const port = async () => {
      await vi.waitFor(() => expect(access.status().phase).toMatchObject({ kind: "ready", address: origin }));
      return Number(fake.mounts.get(443)?.split(":").at(-1));
    };
    return { source, access, perform, fake, port };
  }

  test("sends only to opted-in devices without an open page, persists settings and forgets expired subscriptions", async () => {
    const root = await fixture();
    const { access, port, source } = await makeAccess(root);
    await access.invoke({ type: "setEnabled", enabled: true });
    const browser = new Browser(await port());
    await browser.pair((await access.invoke({ type: "startPairing" })).pairing!.code);
    const settings = await browser.perform({ type: "push" });
    const kinds = ["done", "failed", "approval", "question"];
    expect(settings).toEqual({ ok: true, push: { publicKey: expect.any(String), enabled: false, kinds, thisDeviceOnly: false } });
    const subscription = { endpoint: "https://web.push.apple.com/test",
      keys: { p256dh: generateVAPIDKeys().publicKey, auth: Buffer.alloc(16).toString("base64url") } };
    const send = vi.mocked(sendNotification);
    send.mockResolvedValue({ statusCode: 201, headers: {}, body: "" });
    access.notify(threadID, "done");
    expect(send).not.toHaveBeenCalled();
    const enable = { type: "push", subscription } as const;
    send.mockRejectedValueOnce(new Error("private details"));
    expect(await browser.perform(enable)).toEqual({ ok: false, error: "push" });
    expect(access.status().devices[0]?.notifications).toBe(false);
    expect(await browser.perform(enable)).toMatchObject({ ok: true, push: { enabled: true } });
    expect(access.status().devices[0]?.notifications).toBe(true);
    expect(JSON.stringify(access.status())).not.toContain(subscription.endpoint);
    expect(access.status().openPages).toBe(0);
    expect(JSON.parse(String(send.mock.calls.at(-1)?.[1]))).toEqual({ appName: "Notifications", kind: "enabled" });
    send.mockClear();
    access.notify(otherThread, "failed");
    access.notify(threadID, "approval");
    expect(send).toHaveBeenCalledOnce();
    const [target, message, options] = send.mock.calls[0]!;
    expect(target).toEqual(subscription);
    expect(JSON.parse(String(message))).toEqual({ projectName: "Fixture repo", appName: "Fixture repo", kind: "approval", threadID });
    const encrypted = generateRequestDetails(target, String(message), options);
    expect(encrypted.headers["Content-Encoding"]).toBe("aes128gcm");
    expect(encrypted.body.includes(threadID)).toBe(false);
    expect(encrypted.body.includes("Fixture repo")).toBe(false);
    const project = source.workspace.projects[0]!;
    project.title = "  決済\nサービス  ";
    access.notify(threadID, "question");
    expect(JSON.parse(String(send.mock.calls.at(-1)?.[1]))).toMatchObject({ projectName: "決済 サービス" });
    project.kind = "scratch";
    access.notify(threadID, "failed");
    expect(JSON.parse(String(send.mock.calls.at(-1)?.[1]))).toEqual({ appName: "No project", kind: "failed", threadID });
    send.mockClear();
    await access.terminate();
    access.notify(threadID, "done");
    expect(send).not.toHaveBeenCalled();

    const restarted = await makeAccess(root);
    restarted.access.start();
    await restarted.port();
    const current = restarted.access;
    expect(await browser.perform({ type: "push" })).toEqual({ ok: true,
      push: { publicKey: settings.ok && settings.push?.publicKey, enabled: true, kinds, thisDeviceOnly: false } });
    current.notify(threadID, "done");
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[2]?.vapidDetails).toEqual(options?.vapidDetails);
    expect(await browser.perform({ type: "push", subscription: null })).toEqual(settings);
    current.notify(threadID, "failed");
    expect(send).toHaveBeenCalledOnce();
    await browser.perform(enable);
    send.mockRejectedValueOnce(new WebPushError("expired", 410, {}, "", subscription.endpoint));
    current.notify(threadID, "question");
    await vi.waitFor(() => expect(current.status().devices[0]?.notifications).toBe(false));
    await browser.perform(enable);
    const pairedAgain = new Browser(await restarted.port());
    await pairedAgain.pair((await current.invoke({ type: "startPairing" })).pairing!.code);
    await pairedAgain.perform(enable);
    expect(await browser.perform({ type: "push" })).toEqual(settings);
    send.mockClear();
    current.notify(threadID, "done");
    expect(send).toHaveBeenCalledOnce();
    await current.invoke({ type: "removeDevice", id: current.status().devices[1]!.id });
    send.mockClear();
    current.notify(threadID, "done");
    expect(send).not.toHaveBeenCalled();
    expect(await readFile(join(root, "access", "remote-access.json"), "utf8")).not.toContain(subscription.endpoint);
  });

  test("filters notifications per device, keeps preferences when off, and defaults existing subscriptions to all kinds", async () => {
    const root = await fixture();
    const { access, port } = await makeAccess(root);
    await access.invoke({ type: "setEnabled", enabled: true });
    const phone = new Browser(await port());
    const tablet = new Browser(await port());
    const send = vi.mocked(sendNotification);
    send.mockReset().mockResolvedValue({ statusCode: 201, headers: {}, body: "" });
    const subscription = (name: string) => ({ endpoint: "https://web.push.apple.com/" + name,
      keys: { p256dh: generateVAPIDKeys().publicKey, auth: Buffer.alloc(16).toString("base64url") } });
    const first = subscription("phone");
    const second = subscription("tablet");
    for (const browser of [phone, tablet]) {
      const pin = (await access.invoke({ type: "startPairing" })).pairing!;
      expect(await browser.pair(pin.code)).toEqual({ ok: true });
      // The HTTP response can arrive before the desktop clears the used code.
      await vi.waitFor(() => expect(access.status().pairing).toBeUndefined());
    }
    const kinds = ["approval", "question"] as const;
    expect(await phone.perform({ type: "push", kinds: [...kinds] })).toMatchObject({ push: { enabled: false, kinds } });
    expect(send).not.toHaveBeenCalled();
    expect(await phone.perform({ type: "push", subscription: first })).toMatchObject({ push: { enabled: true, kinds } });
    await tablet.perform({ type: "push", subscription: second });
    send.mockClear();
    await tablet.perform({ type: "push", kinds: ["done", "failed"] });
    expect(send).not.toHaveBeenCalled();
    for (const kind of ["done", "failed", "approval", "question"] as const) access.notify(threadID, kind);
    expect(send.mock.calls.map(([target, body]) => [target.endpoint, JSON.parse(String(body)).kind])).toEqual([
      [second.endpoint, "done"], [second.endpoint, "failed"], [first.endpoint, "approval"], [first.endpoint, "question"],
    ]);
    await phone.perform({ type: "push", thisDeviceOnly: true });
    await phone.perform({ type: "push", subscription: null });
    expect(await phone.perform({ type: "push", subscription: first })).toMatchObject({ push: { enabled: true, kinds, thisDeviceOnly: true } });
    await tablet.perform({ type: "push", kinds: [] });
    send.mockClear();
    access.notify(threadID, "done");
    expect(send).not.toHaveBeenCalled();
    expect(access.status().devices[1]?.notifications).toBe(false);
    await access.terminate();
    const file = join(root, "access", "remote-access.json");
    const legacy = JSON.parse(await readFile(file, "utf8"));
    delete legacy.devices[1].pushKinds;
    delete legacy.devices[1].pushThisDeviceOnly;
    await writeFile(file, JSON.stringify(legacy));
    const restarted = await makeAccess(root);
    restarted.access.start();
    await restarted.port();
    expect(await phone.perform({ type: "push" })).toMatchObject({ push: { enabled: true, kinds, thisDeviceOnly: true } });
    expect(await tablet.perform({ type: "push" })).toMatchObject({ push: {
      enabled: true, kinds: ["done", "failed", "approval", "question"], thisDeviceOnly: false,
    } });
    const [phoneDevice, tabletDevice] = restarted.access.status().devices;
    restarted.access.notify(threadID, "question");
    restarted.access.notify(threadID, "approval", tabletDevice!.id);
    restarted.access.notify(threadID, "done", phoneDevice!.id);
    restarted.access.notify(threadID, "question", phoneDevice!.id);
    expect(send.mock.calls.map(([target, body]) => [target.endpoint, JSON.parse(String(body)).kind])).toEqual([
      [second.endpoint, "question"], [second.endpoint, "approval"], [second.endpoint, "done"],
      [first.endpoint, "question"], [second.endpoint, "question"],
    ]);
    expect(JSON.stringify(send.mock.calls)).not.toContain(phoneDevice!.id);
    send.mockClear();
    await phone.perform({ type: "push", thisDeviceOnly: false });
    restarted.access.notify(threadID, "approval");
    expect(send.mock.calls.map(([target]) => target.endpoint)).toEqual([first.endpoint, second.endpoint]);
    send.mockClear();
  });

  test("routes updates separately from thread commands and rechecks the pairing before restart", async () => {
    const current = "2026.12.14-e628552";
    const version = "2026.12.17-3155965";
    const run = vi.fn<NonNullable<RemoteAccessOptions["updates"]>["run"]>().mockResolvedValue({ ok: true });
    const updates = { state: () => ({ status: "ready" as const, current, version }), run };
    const { access, perform, port } = await makeAccess(await fixture(), { updates });
    await access.invoke({ type: "setEnabled", enabled: true });
    const browser = new Browser(await port());
    const request = { action: "install", version, confirmRestart: true } as const;
    expect(await browser.perform({ type: "appUpdate", request })).toEqual({ ok: false, error: "unpaired" });
    const pin = (await access.invoke({ type: "startPairing" })).pairing!;
    expect(await browser.pair(pin.code)).toEqual({ ok: true });
    const stream = await browser.got("/api/events");
    const reader = stream.body!.getReader();
    let received = "";
    while (!received.includes(version)) {
      const { value, done } = await reader.read();
      if (done) break;
      received += Buffer.from(value).toString("utf8");
    }
    expect(received).toContain("event: appUpdate");
    expect(received).toContain(current);
    await reader.cancel();
    expect(await browser.perform({ type: "appUpdate", request })).toEqual({ ok: true });
    expect(perform).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledWith(request, expect.any(Function));
    const available = run.mock.calls[0]![1];
    expect(available()).toBe(true);
    await access.invoke({ type: "removeDevice", id: access.status().devices[0]!.id });
    expect(available()).toBe(false);
  });

  test("pairs, streams scoped changes, stages previews and uploads, revokes the cookie, and persists consent", async () => {
    const root = await fixture();
    const { access, source, perform, port, fake } = await makeAccess(root);
    await writeFile(join(root, "fixture.html"), "<p>Fixture preview</p>");
    expect((await access.invoke({ type: "setEnabled", enabled: true })).enabled).toBe(true);
    const localPort = await port();
    const browser = new Browser(localPort);
    const unpaired = await browser.got("/api/events");
    expect(unpaired.status).toBe(401);
    await unpaired.text();
    const withoutLogin = await new Browser(localPort, "").got("/api/events");
    expect(withoutLogin.status).toBe(403);
    await withoutLogin.text();
    const wrongHost = await new Browser(localPort, "fixture@example.invalid", "not-mine.invalid").got("/api/events");
    expect(wrongHost.status).toBe(421);
    await wrongHost.text();

    const pin = (await access.invoke({ type: "startPairing" })).pairing;
    expect(pin?.code).toMatch(/^\d{8}$/);
    expect(pin!.expiresAt - Date.now()).toBeGreaterThan(295_000);
    const foreign = await browser.got("/pair", { method: "POST", body: pin!.code, headers: { origin: "https://elsewhere.invalid" } });
    expect(foreign.status).toBe(403);
    await foreign.text();
    expect(await browser.pair(pin!.code)).toEqual({ ok: true });
    expect(await browser.perform({ type: "appUpdate", request: { action: "check" } })).toEqual({ ok: false, error: "updateUnavailable" });
    await vi.waitFor(() => expect(access.status()).toMatchObject({ pairing: undefined, devices: [{ name: "iPhone", login: "fixture@example.invalid" }] }));
    const id = access.status().devices[0]!.id;
    expect(access.status().devices[0]).not.toHaveProperty("tokenHash");
    const persisted = join(root, "access", "remote-access.json");
    expect((await stat(persisted)).mode & 0o777).toBe(0o600);
    const pairedJson = await readFile(persisted, "utf8");
    expect(JSON.parse(pairedJson).devices[0].tokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(pairedJson).not.toContain(browser.copyCookie().split("=")[1]);

    const impostor = await new Browser(localPort, "other@example.invalid").got("/api/events", { headers: { cookie: browser.copyCookie() } });
    expect(impostor.status).toBe(401);
    await impostor.text();

    const stream = await browser.got(`/api/events?thread=${threadID.toLowerCase()}`);
    expect(stream.status).toBe(200);
    const reader = stream.body!.getReader();
    const events = async (until: string) => {
      let data = "";
      while (!data.includes(until)) {
        const { value, done } = await reader.read();
        if (done) break;
        data += Buffer.from(value).toString("utf8");
      }
      return data;
    };
    const first = await events("event: threads");
    expect(first).toContain("Current thread");
    expect(first).not.toContain("Private archive");
    await vi.waitFor(() => expect(access.status().openPages).toBe(1));

    expect((await browser.got(`/api/image?threadID=${threadID}&messageID=user-1&attachmentID=${attachmentID}`)).status).toBe(400);
    const image = await browser.got(`/api/image?threadID=${threadID}&messageID=user-1&attachmentID=${attachmentID}&size=thumb`);
    expect(image.headers.get("content-type")).toBe("image/png");
    expect(await image.text()).toBe("fixture image");
    const preview = (line: number) => browser.got(`/api/preview?threadID=${threadID}&messageID=${messageID}&kind=visualization&line=${line}`,
      { headers: { "sec-fetch-site": "same-origin", "sec-fetch-dest": "iframe" } });
    const html = await preview(2);
    expect(html.status).toBe(200);
    expect(await html.text()).toContain("Fixture preview");
    expect(html.headers.get("content-security-policy")).toContain("connect-src 'none'");
    const unreferenced = await preview(0);
    expect(unreferenced.status).toBe(404);
    await unreferenced.text();

    source.threads[threadID] = { ...source.threads[threadID]!, partial: "Hello 👋 world" };
    access.changed();
    const changed = await events(" world");
    expect(changed).toContain('"partialFrom":8');
    const uploaded = await browser.got("/api/upload", { method: "POST", body: "Attachment text",
      headers: { "content-type": "application/octet-stream", "sec-fetch-site": "same-origin" } });
    expect(uploaded.status).toBe(200);
    const { id: uploadID } = await uploaded.json() as { id: string };
    expect(await browser.perform({ type: "send", threadID: threadID.toLowerCase(), text: "  next message  ",
      attachments: [{ id: uploadID, name: "folder/notes.txt" }] })).toEqual({ ok: true });
    expect(perform).toHaveBeenCalledWith({ type: "send", threadID, remoteDeviceID: id, text: "next message", attachments: [
      expect.objectContaining({ name: "notes.txt", payload: { mimeType: "text/plain", data: Buffer.from("Attachment text").toString("base64") } }),
    ] }, expect.any(Function));
    const interruptTurnID = crypto.randomUUID();
    const interrupt = { type: "send", threadID, interruptTurnID, text: "Check now" } as const;
    expect(await browser.perform(interrupt)).toEqual({ ok: true });
    expect(perform).toHaveBeenCalledWith({ ...interrupt, remoteDeviceID: id, attachments: [] }, expect.any(Function));
    const queued = { type: "interruptQueued", threadID, interruptTurnID, queuedID: crypto.randomUUID() } as const;
    expect(await browser.perform(queued)).toEqual({ ok: true });
    expect(perform).toHaveBeenCalledWith(queued);
    const zip = "PK\x03\x04\0data";
    const archive = await browser.got("/api/upload", { method: "POST", body: zip,
      headers: { "content-type": "application/octet-stream", "sec-fetch-site": "same-origin" } });
    const { id: zipID } = await archive.json() as { id: string };
    expect(await browser.perform({ type: "send", threadID, text: "",
      attachments: [{ id: zipID, name: "../report.zip" }] })).toEqual({ ok: true });
    const sent = perform.mock.calls.at(-1)?.[0];
    const file = sent?.type === "send" ? sent.attachments[0] : undefined;
    expect(file).toMatchObject({ name: "report.zip", storedFile: { sizeBytes: zip.length } });
    expect(await readFile(join(root, "access", "attachments", ".draft-" + file!.storedFile!.key), "utf8")).toBe(zip);
    expect(await browser.perform({ type: "stop", threadID: otherThread })).toEqual({ ok: false, error: "This thread is no longer available." });

    await access.invoke({ type: "removeDevice", id });
    const revoked = await browser.got("/api/events");
    expect(revoked.status).toBe(401);
    await revoked.text();
    await reader.cancel();
    expect(access.status().devices).toEqual([]);
    await access.terminate();
    expect(fake.mounts.size).toBe(0);
    expect(JSON.parse(await readFile(persisted, "utf8"))).toMatchObject({ enabled: true, devices: [] });
  }, 10_000);

  test("tries again after Tailscale reconnects and restarts a steady server on its stored port", async () => {
    let milliseconds = Date.now();
    const root = await fixture();
    const fake = tailscaleFixture();
    fake.disconnect();
    const { access, port } = await makeAccess(root, { fake, clock: () => milliseconds });
    await access.invoke({ type: "setEnabled", enabled: true });
    await vi.waitFor(() => expect(access.status().phase).toEqual({ kind: "problem", problem: { kind: "tailscaleStopped" } }));
    expect(fake.mounts.size).toBe(0);
    fake.connect();
    await access.invoke({ type: "retry" });
    const initialPort = await port();
    const browser = new Browser(initialPort);
    const pin = (await access.invoke({ type: "startPairing" })).pairing!;
    expect(await browser.pair(pin.code)).toEqual({ ok: true });
    await vi.waitFor(() => expect(access.status().devices).toHaveLength(1));
    milliseconds += 11_000;
    await expect(browser.got("/fixture-exit")).rejects.toThrow();
    await vi.waitFor(() => expect(fake.calls.filter((args) => args[0] === "status")).toHaveLength(3));
    expect(await port()).toBe(initialPort);
    expect(access.status().devices).toHaveLength(1);
    const stream = await browser.got("/api/events");
    expect(stream.status).toBe(200);
    await stream.body?.cancel();
    await access.invoke({ type: "setEnabled", enabled: false });
    expect(access.status().phase).toEqual({ kind: "off" });
    await vi.waitFor(() => expect(fake.mounts.size).toBe(0));
  }, 10_000);
});

test("the phone targets one queued message without changing its contents", () => {
  const event = { id: projectID, threadID, device: otherThread, type: "queue", queuedID: attachmentID, action: "send" };
  expect(serverEvent(JSON.stringify(event))).toEqual(event);
  expect(serverEvent(JSON.stringify({ ...event, action: "resume" }))).toBeUndefined();
  expect(serverEvent(JSON.stringify({ ...event, text: "replace" }))).toBeUndefined();
});

test("the phone can answer questions but cannot save secrets or supply the turn", () => {
  const event = { id: projectID, threadID, device: otherThread, type: "question", requestID: attachmentID,
    reply: { decision: "answer", answers: [{ questionID: "1", kind: "text", text: "Ocean" }] } };
  expect(serverEvent(JSON.stringify(event))).toEqual(event);
  expect(serverEvent(JSON.stringify({ ...event, turnID: otherThread }))).toBeUndefined();
  expect(serverEvent(JSON.stringify({ ...event, reply: { decision: "save", values: ["private"] } }))).toBeUndefined();
});

test("accepts only the phone's GitHub operations with the displayed revision and no scope overrides", () => {
  const request = { op: "merge", target: "https://github.com/example/repo/pull/12", expectedHeadSha: "a".repeat(40),
    expectedBase: "main", expectedBaseSha: "b".repeat(40), method: "squash" };
  const event = { id: projectID, threadID, device: otherThread, type: "github", request };
  expect(serverEvent(JSON.stringify(event))).toEqual(event);
  const bypass = { ...event, request: { ...request, admin: true } };
  expect(serverEvent(JSON.stringify(bypass))).toEqual(bypass);
  for (const change of [{ admin: "true" }, { op: "review", verdict: "approve", body: "", method: undefined, admin: true },
    { auto: true }, { scope: { projectId: projectID } }, { expectedBaseSha: undefined },
    { op: "lifecycle", action: "deleteBranch" }, { target: "https://other.example/org/repo/pull/12" }]) {
    expect(serverEvent(JSON.stringify({ ...event, request: { ...request, ...change } }))).toBeUndefined();
  }
});

test("publishes linked items, the available parent and only finished fork points to a phone", () => {
  const snapshot = makeSnapshot("/fixture");
  const [thread, parent] = snapshot.workspace.projects[0]!.conversations;
  thread!.forkOrigin = { threadID: otherThread, messageID };
  thread!.linkedPullRequests = [{ reference: "https://github.com/example/repo/pull/12", title: "Search",
    snapshot: { state: "open", checks: "passed", readAt: 0, title: "Search" } }];
  const messages = snapshot.threads[threadID]!.messages;
  messages[1]!.canFork = true;
  messages.push({ id: "progress", role: "assistant", text: "Working", isProgress: true, canFork: true });
  const commands: AppCommand[] = [];
  const links = structuredClone(thread!.linkedPullRequests);
  const feed = new RemoteThreadFeed({ snapshot: () => snapshot, readLinks: () => ({ pullRequests: links, issues: [] }) },
    command => commands.push(command));
  feed.watch(threadID);
  expect(commands[0]).toMatchObject({ type: "thread", forkOrigin: undefined, github: [
    { title: "Search", ref: { kind: "pullRequest", number: 12 }, checks: "passed" },
  ], messages: [{ canFork: undefined }, { canFork: true }, { canFork: undefined }] });
  parent!.archived = false;
  links[0]!.snapshot!.stats = { files: 2, additions: 5, deletions: 1, passing: 3, total: 3 };
  feed.flush();
  expect(commands.at(-1)).toMatchObject({ type: "thread", forkOrigin: otherThread, messages: [],
    github: [{ stats: { passing: 3, total: 3 } }] });
  feed.stop();
});

test("feeds only changed UTF-16 text and reports an archived watch as missing", () => {
  const snapshot = makeSnapshot("/fixture");
  const commands: AppCommand[] = [];
  const hydrate = vi.fn();
  const feed = new RemoteThreadFeed({ snapshot: () => snapshot, watchThread: hydrate }, (command) => commands.push(command));
  feed.watch(threadID.toLowerCase());
  expect(commands[0]).toMatchObject({ type: "thread", threadID, from: 0, partialFrom: 0, partial: "Hello 👋" });
  snapshot.threads[threadID] = { ...snapshot.threads[threadID]!, partial: "Hello 👋 again" };
  feed.flush();
  expect(commands.at(-1)).toMatchObject({ type: "thread", from: 2, messages: [], partialFrom: 8, partial: " again" });
  expect(feed.messageSource(threadID, messageID)?.shown.visualizations).toEqual([{ line: 2, title: "Fixture" }]);
  snapshot.workspace.projects[0]!.conversations[0]!.archived = true;
  feed.flush();
  expect(commands.at(-1)).toMatchObject({ type: "thread", missing: true, from: 0, messages: [], partialFrom: 0, partial: "" });
  expect(feed.messageSource(threadID, messageID)).toBeUndefined();
  feed.stop();
});

test("watches the submitted worktree message before history is ready without opening other drafts or files", () => {
  const snapshot = makeSnapshot("/fixture");
  const thread = snapshot.workspace.projects[0]!.conversations[0]!;
  thread.isDraft = true;
  thread.location = { newWorktree: { branch: "fix/search", base: "main" } };
  thread.composerText = "Private draft";
  thread.composerAttachments = [{ id: attachmentID, name: "image.png", payload: { mimeType: "image/png", data: "YWJj" } }];
  snapshot.threads[threadID] = { phase: "starting", messages: [] };
  const commands: AppCommand[] = [];
  const feed = new RemoteThreadFeed({ snapshot: () => snapshot }, command => commands.push(command));
  feed.watch(threadID);
  expect(commands.at(-1)).toMatchObject({ type: "thread", missing: true });
  thread.worktreeLaunch = { id: "submit", stage: "createCheckout", prompt: "Search", originalDraft: thread.composerText };
  feed.flush();
  expect(commands.at(-1)).toMatchObject({ type: "thread", phase: "connecting", worktree: {
    stage: "createCheckout", branch: "fix/search", message: { text: "Search", attachments: ["image.png"] },
  } });
  expect(JSON.stringify(commands)).not.toMatch(/Private draft|YWJj/);
  expect(remoteThread(snapshot.workspace, threadID)).toBeUndefined();
  expect(buildThreadList(snapshot, 0, {}).active).toEqual([]);

  thread.worktreeLaunch.stage = "sendPrompt";
  snapshot.threads[threadID] = { phase: "running", messages: [{ id: "m", role: "user", text: "Search", submissionID: "submit" }] };
  feed.flush();
  expect(commands.at(-1)).toMatchObject({ worktree: { stage: "sendPrompt", message: undefined }, messages: [{ id: "m" }] });
  thread.worktreeLaunch = undefined;
  thread.isDraft = false;
  feed.flush();
  expect(commands.at(-1)).toMatchObject({ type: "thread", worktree: undefined, from: 1, messages: [] });
  feed.stop();
});

test("puts a snoozed thread back on its shelf when it wakes and orders new pins first", () => {
  const snapshot = makeSnapshot("/fixture");
  const project = snapshot.workspace.projects[0]!;
  project.conversations[1]!.archived = false;
  setShelf(snapshot.workspace, otherThread, "pinned", 10);
  setShelf(snapshot.workspace, threadID, "pinned", 11);
  expect(buildThreadList(snapshot, 12, {}).pinned?.map(({ id }) => id)).toEqual([threadID, otherThread]);
  setShelf(snapshot.workspace, threadID, "active", 13);
  snoozeThread(snapshot, threadID, 300, 100);
  snapshot.threads[threadID]!.phase = "idle";
  expect(buildThreadList(snapshot, 299, { grouped: true }).snoozed[0]).toMatchObject({ id: threadID });
  expect(buildThreadList(snapshot, 300, { grouped: true }).projects[0]?.threads[0]).toMatchObject({ id: threadID, status: "woke" });
  applyRowAction(snapshot.workspace, threadID, "dismissWoke", 300);
  expect(buildThreadList(snapshot, 300, {}).active?.[0]?.status).toBeUndefined();
});

test("rasterizes a bounded SVG and refuses escaped CSS before decoding", async () => {
  const safe = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="240" height="960"><rect width="240" height="960" fill="red"/></svg>');
  const image = Buffer.from(await rasterSVG(safe, 480) ?? []);
  expect(image.readUInt32BE(16)).toBe(120);
  expect(image.readUInt32BE(20)).toBe(480);
  const unsafe = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><style>rect { fill: u\\72l(file:/private/data) }</style></svg>');
  expect(await rasterSVG(unsafe, 480)).toBeUndefined();
});
