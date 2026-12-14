import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { newID } from "../domain";
import { modelSettings } from "../providers/model";
import { defaultDeviceSettings } from "../settings/contract";
import { WorkspaceStore } from "../workspace/store";
import { remoteCommands } from "./remote";
import { WorkspaceState } from "./state";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "hvc-remote-selection-"));
  const store = new WorkspaceStore(root);
  const id = newID();
  const model = modelSettings("codex", "fixture");
  const state = new WorkspaceState(store, {
    projects: [{id: newID(), path: root, title: "Fixture", conversations: [{id, title: "Thread", archived: false}]}],
    model,
  });
  const stop = vi.fn();
  const stopChild = vi.fn<(id: string) => Promise<boolean>>();
  const remote = remoteCommands(state, { chat: vi.fn(), validateMessage: vi.fn(), enqueue: vi.fn(), stop }, {
    cachedLimits: () => [
      { provider: "codex", name: "Codex", windows: [], checkedAt: 0 },
      { provider: "claude", name: "Claude", windows: [], checkedAt: 0 },
    ],
    cachedList: vi.fn(), invoke: vi.fn(), list: vi.fn(), resolveModel: vi.fn(), validateDraft: vi.fn(),
  }, {}, stopChild);
  return { state, id, remote, stop, stopChild, [Symbol.dispose]() {
    store.close();
    rmSync(root, { recursive: true, force: true });
  } };
}

test("publishes only the limits chosen in the workspace's device settings to paired devices", () => {
  using f = fixture();
  const visible = () => f.remote.limits?.().map(({ id }) => id);
  expect(visible()).toEqual(["codex", "claude"]);
  f.state.publish({ deviceSettings: { ...defaultDeviceSettings, sidebarLimits: "claude/weekly,pi:anthropic" } });
  expect(visible()).toEqual(["claude"]);
  f.state.publish({ deviceSettings: { ...defaultDeviceSettings, sidebarLimits: "-" } });
  expect(visible()).toEqual([]);
});

test("uses task cancellation before stopping a regular turn", async () => {
  using f = fixture();
  f.stopChild.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await expect(f.remote.perform({ type: "stop", threadID: f.id })).resolves.toEqual({ ok: true });
  expect(f.stopChild).toHaveBeenCalledWith(f.id);
  expect(f.stop).not.toHaveBeenCalled();
  await expect(f.remote.perform({ type: "stop", threadID: f.id })).resolves.toEqual({ ok: true });
  expect(f.stop).toHaveBeenCalledExactlyOnceWith(f.id);
});
