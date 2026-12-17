import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import type { Snapshot } from "../domain";
import { asset } from "../update/release";
import { Updater } from "../update/updater";
import { serverEvent } from "./serverEvents";
import { RemoteUpdates, updateBlocker } from "./updates";

const build = { version: "2026.12.14-e628552", commit: "e628552".padEnd(40, "0"), time: 1 };
const version = "2026.12.17-3155965";
const install = { action: "install", version, confirmRestart: true } as const;
const folders: string[] = [];
afterEach(async () => {
  await Promise.all(folders.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function fixture() {
  const work = await mkdtemp(join(tmpdir(), "hvc-remote-update-"));
  folders.push(work);
  const workspace = { projects: [], model: { provider: "codex", model: "test", endpoint: "http://localhost", contextWindow: 8192 } };
  const snapshot: Snapshot = { workspace, revision: 0, threads: {} };
  const client = {
    releases: async () => [{ tag_name: "v" + version, draft: false, prerelease: false, assets: [{ name: asset }],
      published_at: "2026-12-17T00:00:00Z", body: "- Phone updates" }],
    download: vi.fn(async (version: string, target: string, progress: (n: number) => void) => {
      progress(43);
      return { version, target, work, app: join(work, "fixture.app") };
    }),
    verify: vi.fn(async () => build),
    launch: vi.fn(() => { throw new Error("Unexpected installer"); }),
  };
  const close = vi.fn();
  const changed = vi.fn();
  const updater = new Updater(build, "fixture.app", changed, client);
  const updates = new RemoteUpdates({ current: build.version, updater, canRestart: () => true, close }, () => updateBlocker(snapshot), changed);
  const available = vi.fn(() => true);
  const run = (request: Parameters<typeof updates.run>[0]) => updates.run(request, available);
  const ready = async () => { await updater.run("check"); await updater.run("download"); };
  return { updater, updates, snapshot, client, close, changed, available, run, ready };
}

test("only accepts a strict version-bound restart through the desktop bridge", () => {
  const event = { type: "appUpdate", device: crypto.randomUUID(), id: crypto.randomUUID(), request: install };
  expect(serverEvent(JSON.stringify(event))).toEqual(event);
  for (const change of [{ version: "latest" }, { confirmRestart: false }, { confirmRestart: undefined }, { path: "/tmp" }]) {
    expect(serverEvent(JSON.stringify({ ...event, request: { ...install, ...change } }))).toBeUndefined();
  }
});

test("shares the Mac's offer and download, refuses stale versions and closes once", async () => {
  const f = await fixture();
  expect(await f.run({ action: "check" })).toEqual({ ok: true });
  expect(f.updates.state()).toMatchObject({ current: build.version, status: "available", version, changes: ["Phone updates"] });
  expect(await f.run({ action: "download", version: build.version })).toEqual({ ok: false, error: "updateChanged" });
  expect(f.client.download).not.toHaveBeenCalled();
  expect(await f.run({ action: "download", version })).toEqual({ ok: true });
  expect(f.changed).toHaveBeenCalledWith(expect.objectContaining({ status: "downloading", percent: 43 }));
  expect(f.updates.state().status).toBe("ready");
  expect(await f.run({ ...install, version: build.version })).toEqual({ ok: false, error: "updateChanged" });
  expect(f.client.verify).not.toHaveBeenCalled();
  expect(await f.run(install)).toEqual({ ok: true });
  expect(f.updates.state().status).toBe("restarting");
  expect(await f.run(install)).toMatchObject({ ok: false });
  expect(f.client.verify).toHaveBeenCalledOnce();
  expect(f.close).toHaveBeenCalledOnce();
  expect(f.updates.finishClose(true)).toBe(true);
});

test("protects active turns, child agents, terminal jobs and work starting during verification", async () => {
  const f = await fixture();
  await f.ready();
  for (const phase of ["starting", "running", "stopping"] as const) {
    f.snapshot.threads.side = { phase, messages: [] };
    expect(f.updates.state().busy).toBe("agent");
    expect(await f.run(install)).toEqual({ ok: false, error: "updateBusy" });
  }
  f.snapshot.threads.side = { phase: "idle", messages: [], runningSubagentCount: 1 };
  expect(updateBlocker(f.snapshot)).toBe("agent");
  f.snapshot.threads = {};
  f.snapshot.terminalJobs = { thread: 1 };
  expect(f.updates.state().busy).toBe("terminal");
  expect(await f.run(install)).toEqual({ ok: false, error: "updateBusy" });
  expect(f.client.verify).not.toHaveBeenCalled();
  f.snapshot.terminalJobs = {};
  f.client.verify.mockImplementationOnce(async () => {
    f.snapshot.threads.new = { phase: "running", messages: [] };
    return build;
  });
  expect(await f.run(install)).toEqual({ ok: false, error: "updateBusy" });
  expect(f.close).not.toHaveBeenCalled();
  await f.updater.close();
  expect(f.client.launch).not.toHaveBeenCalled();
});

test("revocation during signature verification prevents the restart", async () => {
  const f = await fixture();
  await f.ready();
  f.client.verify.mockImplementationOnce(async () => {
    f.available.mockReturnValue(false);
    return build;
  });
  expect(await f.run(install)).toEqual({ ok: false, error: "unpaired" });
  expect(f.close).not.toHaveBeenCalled();
  await f.updater.close();
});

test.each(["save", "busy", "revoked"])("cancels pending install at the window's save boundary (%s)", async reason => {
  const f = await fixture();
  await f.ready();
  expect(await f.run(install)).toEqual({ ok: true });
  if (reason === "busy") f.snapshot.terminalJobs = { terminal: 1 };
  if (reason === "revoked") f.available.mockReturnValue(false);
  expect(f.updates.finishClose(reason !== "save")).toBe(false);
  expect(f.updates.state()).toMatchObject({ status: "ready", cancelled: true });
  await f.updater.close();
  expect(f.client.launch).not.toHaveBeenCalled();
});

test("failed verification never exposes installer paths to the phone", async () => {
  const f = await fixture();
  await f.ready();
  f.client.verify.mockRejectedValueOnce(new Error("/private/fixture.app failed verification"));
  expect(await f.run(install)).toMatchObject({ ok: false });
  expect(f.updates.state().status).toBe("error");
  expect(f.updates.state()).not.toHaveProperty("error");
  expect(f.close).not.toHaveBeenCalled();
});
