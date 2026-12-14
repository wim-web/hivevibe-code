import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { asset, validBuild } from "./release";
import { offer, Updater } from "./updater";

const build = {version: "2026.12.10-aaaaaaa", commit: "a".repeat(40), time: 1796860800};
const row = (id: string, day: number) => ({
  tag_name: "v2026.12." + day + "-" + id.repeat(7), draft: false, prerelease: false,
  published_at: "2026-12-" + day + "T01:00:00Z", assets: [{name: asset}], body: "- " + id,
});

it("filters unrelated releases and previews and stops at the running commit", () => {
  expect(validBuild(build)).toBe(true);
  expect(validBuild({...build, commit: "b".repeat(40)})).toBe(false);
  expect(offer(build, [row("a", 10), row("b", 11), row("c", 12),
    {...row("f", 15), assets: [{name: "tncode.zip"}]}, {...row("d", 13), draft: true},
    {...row("e", 14), prerelease: true}])).toEqual({
    status: "available", version: "2026.12.12-ccccccc", changes: ["c", "b"], omitted: 0, published: Date.parse("2026-12-12T01:00:00Z"),
  });
  expect(offer(build, [row("a", 10)])).toEqual({status: "current"});
});

it("retries downloads and installs only after confirmation and a successful shutdown", async () => {
  const work = await mkdtemp(join(tmpdir(), "hvc-update-"));
  const launch = vi.fn(() => spawn("/usr/bin/true"));
  const client = {
    releases: async () => [row("c", 12)],
    verify: async () => build,
    download: vi.fn(async (version: string, target: string, progress: (n: number) => void) => {
      progress(53);
      return {app: join(work, "new.app"), work, version, target};
    }).mockRejectedValueOnce(new Error("network")),
    launch,
  };
  const emit = vi.fn();
  const quit = vi.fn();
  try {
    const updater = new Updater(build, "fixture.app", emit, client);
    await updater.run("check");
    await updater.run("download");
    expect(updater.state.status).toBe("error");
    await updater.run("download");
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({percent: 53}));
    expect(updater.state.status).toBe("ready");
    await updater.requestInstall(async () => false, quit);
    expect(quit).not.toHaveBeenCalled();
    await updater.requestInstall(async () => true, quit);
    expect(quit).toHaveBeenCalledTimes(1);
    expect(launch).not.toHaveBeenCalled();
    await updater.close();
    expect(launch).toHaveBeenCalledTimes(1);
    const cancelled = new Updater(build, "test.app", emit, client);
    await cancelled.run("check");
    await cancelled.run("download");
    await cancelled.requestInstall(async () => true, quit);
    cancelled.cancelInstall();
    await cancelled.close();
    expect(launch).toHaveBeenCalledTimes(1);
  } finally { await rm(work, {recursive: true, force: true}); }
});
